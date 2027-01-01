// MPP (Machine Payments Protocol) dual-stack shim — serve MPP clients from the
// same routes as x402 clients, with @x402/express keeping SOLE settlement
// authority. MPP (tempoxyz/mpp, IETF-track "Payment" HTTP auth scheme,
// paymentauth.org) uses the same 402 lifecycle as x402 with standard headers:
//
//   challenge   WWW-Authenticate: Payment …     (x402: PAYMENT-REQUIRED)
//   credential  Authorization: Payment <b64url> (x402: PAYMENT-SIGNATURE)
//   receipt     Payment-Receipt: <b64url>       (x402: PAYMENT-RESPONSE)
//
// MPP's `evm` method is the same primitive as x402 exact (EIP-3009
// transferWithAuthorization), so this shim is a pure header translation layer:
//
//   OUTBOUND  every paywall 402 that carries PAYMENT-REQUIRED also gains a
//             WWW-Authenticate: Payment challenge per EVM `accepts` entry,
//             HMAC-bound via MPP_SECRET_KEY (spec challenge-id binding). The
//             exact advertised accepts entry rides along in challenge meta
//             (client MUST echo opaque unchanged), so the inbound direction is
//             stateless and byte-exact.
//   INBOUND   Authorization: Payment credentials whose challenge HMAC-verifies
//             are re-encoded as a PAYMENT-SIGNATURE header and fall through to
//             @x402/express untouched — verify + settle happen exactly once,
//             and every paywall invariant (replay guard, payer attribution,
//             settlement ordering, idempotency) keys off the same header it
//             always has. Invalid/expired MPP credentials are simply ignored:
//             the paywall answers with a fresh 402 carrying new challenges.
//   RECEIPT   on a settled 200 for an MPP-credential request, the paywall's
//             PAYMENT-RESPONSE is mirrored as an MPP Payment-Receipt.
//
// EVM stablecoin rails only (eip155:*) — SVM/Stellar/Algorand accepts entries
// are never offered as MPP challenges (their payloads aren't EIP-3009).
// Enabled only when MPP_SECRET_KEY is set (env-gated no-op, like other
// optional rails). mppx is the reference MPP implementation; we use only its
// codec primitives here — its request-guard/settlement path is deliberately
// NOT mounted (double-settle risk vs @x402/express).
import { Challenge, PaymentRequest, Receipt, evm } from "mppx";
// The package root's `x402` re-export is deprecated since mppx 0.25.0 (removed in a later release).
import * as x402 from "mppx/x402";
import { readCredential } from "./mpp-credential.js";
import { mppProblem, markMppProblem } from "./mpp-problem.js";
import { RAILS } from "./rails.js";
import { railDecimals } from "./rail-decimals.js";
import { diagnoseEvmAuthorizationDomain, domainMismatchDetail } from "./mpp-evm-domain.js";
import { evmDomainFallbackEnabled, noteWrongDomainSigner, mppChallengesSuppressed } from "./mpp-fallback.js";
import { capturePostHogVerifyFailed } from "./posthog.js";
import { GATEWAY_KIND_NAME } from "./gateway-wire.js";

/** Replay of the paywall's own header names (see @x402/core http). */
const PAYMENT_REQUIRED_HEADER = "PAYMENT-REQUIRED";
const PAYMENT_SIGNATURE_HEADER = "payment-signature"; // req.headers keys are lowercase
const PAYMENT_RESPONSE_HEADER = "PAYMENT-RESPONSE";

/** Challenge meta key carrying the verbatim advertised x402 accepts entry. */
const META_ACCEPTS_KEY = "x402";

/** The accepts entry as the challenge binds it: the raw advertised object
 *  without `outputSchema` (see challengeHeaderFromPaymentRequired). Exported
 *  for the shim test. */
export function acceptForChallengeMeta(rawAccepts) {
  if (!rawAccepts || typeof rawAccepts !== "object" || !("outputSchema" in rawAccepts)) return rawAccepts;
  const { outputSchema: _carriedByPaymentRequired, ...rest } = rawAccepts;
  return rest;
}

// The accept fields the challenge's own `request` already states (scheme is
// always "exact" here). The meta carries every OTHER field of the accept,
// verbatim; the inbound half rebuilds the accept from the two, both under the
// challenge's HMAC. Carrying the whole accept again in `opaque` (escaped, then
// base64url'd) cost about 300 bytes per challenge of the 402's header budget.
const REQUEST_STATED_FIELDS = new Set(["scheme", "network", "amount", "asset", "payTo"]);

/** The meta value a challenge carries for an accept: JSON of the accept's
 *  fields the request does not state (outputSchema left out as above).
 *  Exported for the shim test. */
export function challengeMetaValue(rawAccepts) {
  const rest = {};
  for (const [k, v] of Object.entries(acceptForChallengeMeta(rawAccepts) || {})) if (!REQUEST_STATED_FIELDS.has(k)) rest[k] = v;
  return JSON.stringify(rest);
}

const sortedKeys = (v) => {
  if (Array.isArray(v)) return v.map(sortedKeys);
  if (!v || typeof v !== "object") return v;
  const out = {};
  for (const k of Object.keys(v).sort()) out[k] = sortedKeys(v[k]);
  return out;
};

/** The advertised accept a challenge binds, rebuilt from its request and its
 *  meta value; null when they do not make one. A meta value that is a whole
 *  accept (it names its scheme) is a challenge minted before the compact
 *  binding and is read as it is. Exported for the shim test. */
export function acceptFromChallenge(challenge, metaValue) {
  let bound;
  try { bound = JSON.parse(metaValue); } catch { return null; }
  if (!bound || typeof bound !== "object" || Array.isArray(bound)) return null;
  if (typeof bound.scheme === "string") return bound;
  const r = challenge?.request || {};
  const chainId = r.methodDetails?.chainId;
  if (!Number.isInteger(chainId) || typeof r.amount !== "string" || typeof r.currency !== "string" || typeof r.recipient !== "string") return null;
  for (const k of Object.keys(bound)) if (REQUEST_STATED_FIELDS.has(k)) return null;
  return { scheme: "exact", network: `eip155:${chainId}`, amount: r.amount, asset: r.currency, payTo: r.recipient, ...bound };
}

// Which EVM chains get an MPP challenge on each 402. A stock mppx client can
// only natively sign assets in its built-in registry (Base + Celo mainnets),
// and every extra challenge adds ~800 bytes to EVERY 402 (a high-volume,
// crawler-swept response) — so the default covers exactly what stock clients
// can pay. MPP_CHALLENGE_NETWORKS overrides: "all" (every eip155 accepts
// entry) or a CSV of chain ids. Call-time read, like other rollout knobs.
//
// VERIFIED against the installed mppx@0.8.17 source (2026-08-16; re-checked
// on mppx@0.11.0 2026-09-24, Chains/Assets unchanged; previously
// an unconfirmed in-code claim): `mppx/evm`'s Chains.ts defines exactly four
// chain ids (base 8453, baseSepolia 84532, celo 42220, celoSepolia
// 11142220), and Assets.ts's known-USDC registry covers only those same four
// - a stock client's Charge.ts resolves an accepted currency via
// Assets.matches() against ONLY this registry, so a challenge for any other
// chain has nothing for it to auto-sign without the caller manually passing
// a raw address + explicit network override. Mainnets only, hence {8453,
// 42220}. scripts/test-mpp-shim-mppx-registry.js locks this against the
// installed package so a future mppx bump that adds a mainnet fails loudly
// here instead of silently leaving that chain's challenge unoffered.
const DEFAULT_CHALLENGE_CHAIN_IDS = new Set([8453, 42220]);

/** @param {number} chainId */
export function challengeEnabledForChain(chainId) {
  const raw = (process.env.MPP_CHALLENGE_NETWORKS || "").trim();
  if (!raw) return DEFAULT_CHALLENGE_CHAIN_IDS.has(chainId);
  if (raw.toLowerCase() === "all") return true;
  return raw.split(",").some((s) => Number(s.trim()) === chainId);
}

/** Whether the shim itself is actually mounted — MPP_SECRET_KEY presence is
 *  the rollout switch (see createMppShim below). Call-time read, like every
 *  other rollout knob here — never cached at module load. */
export function mppShimEnabled() {
  return !!process.env.MPP_SECRET_KEY;
}

/** RAILS entries we currently issue an MPP challenge for on OUR OWN paywall —
 *  derived live from challengeEnabledForChain() (and gated on the shim
 *  actually being mounted) so this can never drift from the real gate.
 *  Distinct from the x402 marketplace's "by chain" seller breakdown: that's
 *  a directory of what OTHER sellers accept, this is what WE accept. Empty
 *  when the shim isn't mounted — never a stale/fabricated chain list. */
export function mppChallengeRails() {
  if (!mppShimEnabled()) return [];
  return RAILS.filter((r) => typeof r.chainId === "number" && challengeEnabledForChain(r.chainId));
}

// The token each default MPP chain's evm challenge names: the same asset the
// x402 accepts entry carries (src/payments.js; Celo's is env-overridable
// there, so it is here too). Only chains in a stock mppx client's registry.
const EVM_CHALLENGE_ASSETS = {
  8453: { key: "base", currency: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  42220: { key: "celo", currency: () => (process.env.CELO_USDC_ADDRESS || "0xcebA9300f2b948710d2653dD7B07f33A8B32118C").trim() },
};

/** EVM rails the 402's evm challenges cover, in accepts order (primary NETWORK
 *  first, then PAYMENT_NETWORKS order): challenge-enabled AND accepted. For
 *  discovery documents (src/mpp-offers.js); empty when the shim is off. */
export function mppEvmDiscoveryRails() {
  const byChain = new Map(mppChallengeRails().map((r) => [r.chainId, r]));
  const primary = (process.env.NETWORK || "base").trim().toLowerCase();
  const names = [primary, ...(process.env.PAYMENT_NETWORKS || primary).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)];
  const out = [];
  const seen = new Set();
  for (const n of names) {
    const chainId = Number(Object.keys(EVM_CHALLENGE_ASSETS).find((id) => EVM_CHALLENGE_ASSETS[id].key === n));
    const rail = byChain.get(chainId);
    if (!rail || seen.has(chainId)) continue;
    seen.add(chainId);
    const a = EVM_CHALLENGE_ASSETS[chainId];
    out.push({ name: rail.name, chainId, asset: rail.asset, currency: typeof a.currency === "function" ? a.currency() : a.currency });
  }
  return out;
}

/**
 * Builds the Express middleware. Returns null when no secret is configured —
 * caller mounts nothing and the server stays pure-x402.
 *
 * @param {object} opts
 * @param {string} opts.secretKey - HMAC secret binding challenge ids (MPP_SECRET_KEY).
 * @param {string} opts.realm - Protection-space identifier (our hostname).
 * @returns {import("express").RequestHandler|null}
 */
export function createMppShim({ secretKey, realm }) {
  if (!secretKey) return null;

  return function mppShim(req, res, next) {
    // ---- OUTBOUND: append WWW-Authenticate on 402s, Payment-Receipt on 200s ----
    // Installed first so it is in place however the inbound half below
    // resolves (it reads req at writeHead time, long after either path).
    const origWriteHead = res.writeHead;
    res.writeHead = function mppWriteHead(...args) {
      try {
        if (res.statusCode === 402 && !res.getHeader("WWW-Authenticate")) {
          // A client that has proven it signs EIP-3009 under the wrong token
          // domain gets NO challenge: its MPP path cannot settle here, and a
          // manager that prefers MPP only falls back to x402 when there is
          // nothing to select. See src/mpp-fallback.js.
          const pr = mppChallengesSuppressed(req) ? null : res.getHeader(PAYMENT_REQUIRED_HEADER);
          if (pr) {
            const header = challengeHeaderFromPaymentRequired(String(pr), { secretKey, realm });
            if (header) res.setHeader("WWW-Authenticate", header);
          }
        } else if (res.statusCode === 200 && req.mppCredential) {
          const settle = res.getHeader(PAYMENT_RESPONSE_HEADER);
          if (settle) {
            const receipt = receiptFromPaymentResponse(String(settle));
            if (receipt) res.setHeader("Payment-Receipt", receipt);
          }
        }
      } catch {
        // Translation is strictly additive — never let it break the response.
      }
      return origWriteHead.apply(this, args);
    };

    // ---- INBOUND: Authorization: Payment → PAYMENT-SIGNATURE ----
    // Never touch a request that already speaks x402 (incl. mppx clients using
    // their bare-x402 protocol path) — pass-through is the no-regression rule.
    const auth = req.headers.authorization;
    if (
      !(
        typeof auth === "string" &&
        /^payment\s/i.test(auth) &&
        !req.headers[PAYMENT_SIGNATURE_HEADER] &&
        !req.headers["x-payment"]
      )
    ) {
      return next();
    }

    const t = translateCredentialDetailed(auth, { secretKey });
    if (!t.paymentSignature) {
      if (t.reject && t.reject.kind !== "method-unsupported") {
        // Invalid evm credential: fall through untranslated - the paywall
        // re-issues a 402 whose outbound hook above mints fresh MPP
        // challenges - and that 402's body becomes RFC 9457 problem+json
        // naming WHY (spec shape; mppx's own server does the same).
        // "method-unsupported" here means "not evm/charge" - most likely a
        // tempo credential the tempo gate (mounted after us) will judge, so
        // we leave the verdict to it.
        markMppProblem(req, res, mppProblem(t.reject.kind, t.reject.detail));
      }
      return next();
    }

    // The credential is ours, unexpired and well-shaped. One last LOCAL check
    // before the paywall spends a facilitator round trip on it: was it signed
    // under this token's own EIP-712 domain name? A credential signed under a
    // different known name can never verify here or on chain, and the client
    // that does it has a working x402 path we can steer it to instead.
    const accept = () => {
      req.headers[PAYMENT_SIGNATURE_HEADER] = t.paymentSignature;
      // The scheme is consumed; leaving it would only invite double-reads.
      delete req.headers.authorization;
      req.mppCredential = true;
    };
    if (!evmDomainFallbackEnabled()) {
      accept();
      return next();
    }
    diagnoseEvmAuthorizationDomain({ accepted: t.accepted, authorization: t.authorization, signature: t.signature })
      .then((d) => {
        if (d.verdict !== "domain-mismatch") {
          // "matches" is the healthy path; "unknown" is an ordinary bad
          // signature, and the facilitator is the settlement authority that
          // gets to say so - not us.
          accept();
          return;
        }
        noteWrongDomainSigner(req);
        markMppProblem(req, res, mppProblem("verification-failed", domainMismatchDetail(d)));
        try {
          capturePostHogVerifyFailed({
            network: `eip155:${d.chainId}`,
            scheme: "mpp-evm",
            // req.path, never originalUrl: a relative originalUrl keeps its
            // query string through posthog's URL parse, and tool inputs ride
            // there. The route is all this event needs.
            resource: req.path || req.url,
            errorReason: `mpp_evm_domain_mismatch signed=${d.signedName} expected=${d.expectedName}`,
          });
        } catch {
          // Telemetry is never load-bearing for a payment path.
        }
      })
      .catch(() => {
        // Fail OPEN: an unreadable diagnosis must never cost a good buyer
        // their purchase. Hand it to the facilitator exactly as before.
        accept();
      })
      .finally(() => next());
  };
}

/**
 * OUTBOUND half: decode our own PAYMENT-REQUIRED header and mint one
 * HMAC-bound MPP challenge per EVM accepts entry.
 *
 * @param {string} paymentRequiredHeader - Encoded PAYMENT-REQUIRED value.
 * @param {{secretKey: string, realm: string}} opts
 * @returns {string|null} WWW-Authenticate header value, or null when no entry qualifies.
 */
export function challengeHeaderFromPaymentRequired(paymentRequiredHeader, { secretKey, realm }) {
  // Envelope decode, not the strict schema: our accepts list also carries
  // non-EVM rails (solana:/stellar:/algorand:) that mppx's eip155-typed
  // PaymentRequirementsSchema rejects — filter per entry like mppx's own
  // client protocol does.
  const paymentRequired = x402.Header.decodePaymentRequiredEnvelope(paymentRequiredHeader);
  const challenges = [];
  for (const rawAccepts of paymentRequired.accepts) {
    const parsed = x402.PaymentRequirementsSchema.safeParse(rawAccepts);
    if (!parsed.success) continue;
    const accepts = parsed.data;
    if (accepts.scheme !== "exact") continue;
    if (typeof accepts.network !== "string" || !accepts.network.startsWith("eip155:")) continue;
    const chainId = Number(accepts.network.slice("eip155:".length));
    if (!Number.isInteger(chainId)) continue;
    if (!challengeEnabledForChain(chainId)) continue;
    // A Circle Gateway batched accept signs under the GatewayWalletBatched
    // domain, which an MPP evm credential (signed under the token's own
    // domain) can never satisfy: its challenge could not be paid, so none is
    // minted. The plain exact accept on the same chain keeps its challenge.
    if (rawAccepts.extra && typeof rawAccepts.extra === "object" && rawAccepts.extra.name === GATEWAY_KIND_NAME) continue;
    const request = {
      amount: accepts.amount,
      currency: accepts.asset,
      recipient: accepts.payTo,
      methodDetails: {
        chainId,
        credentialTypes: ["authorization"],
        decimals: railDecimals(accepts.network),
      },
    };
    // The compact binding only where it rebuilds the advertised accept
    // exactly; otherwise the whole accept, as before.
    const compact = challengeMetaValue(rawAccepts);
    const rebuilt = acceptFromChallenge({ request }, compact);
    const metaValue = rebuilt && JSON.stringify(sortedKeys(rebuilt)) === JSON.stringify(sortedKeys(acceptForChallengeMeta(rawAccepts)))
      ? compact
      : JSON.stringify(acceptForChallengeMeta(rawAccepts));
    challenges.push(
      Challenge.from({
        realm,
        method: "evm",
        intent: "charge",
        // Native MPP clients sign validBefore = expires; keep it inside the
        // advertised x402 window so facilitator timeout semantics match.
        expires: new Date(Date.now() + accepts.maxTimeoutSeconds * 1000),
        request,
        // The verbatim accepts entry (RAW, not schema-parsed — parsing strips
        // unknown fields and the paywall's requirement matching deep-equals the
        // full advertised object), HMAC-bound via the challenge id (meta folds
        // into `opaque`, slot 6 of the id binding) and echoed back by the
        // client — inbound rebuilds `accepted` stateless. One field is left
        // out: `outputSchema` (src/accept-output-schema.js). It is already in
        // PAYMENT-REQUIRED, escaped and base64'd again here it cost ~700 bytes
        // of the 402's shared header budget, and the paywall's match seam
        // restores the advertised schema onto an echoed accept that carries
        // none (restoreOutputSchemaOnAccepted), the path every strict-codec
        // x402 client already takes. Every other field stays byte-exact.
        // The fields `request` already states (scheme, network, amount,
        // asset, payTo) are not repeated: the meta holds the rest
        // (challengeMetaValue) and the inbound half rebuilds the accept.
        meta: { [META_ACCEPTS_KEY]: metaValue },
        secretKey,
      })
    );
  }
  if (challenges.length === 0) return null;
  return challenges.map((c) => Challenge.serialize(c)).join(", ");
}

/**
 * INBOUND half: MPP credential → encoded x402 PAYMENT-SIGNATURE value.
 * Returns null for anything that isn't a valid, unexpired, HMAC-bound
 * evm/charge credential of ours — callers fall through to the plain paywall.
 *
 * @param {string} authorizationHeader - Full `Payment <b64url>` header value.
 * @param {{secretKey: string}} opts
 * @returns {string|null}
 */
export function translateCredential(authorizationHeader, { secretKey }) {
  return translateCredentialDetailed(authorizationHeader, { secretKey }).paymentSignature || null;
}

/** Same as translateCredential but says WHY it refused, as an RFC 9457 kind
 *  + buyer-safe detail: {paymentSignature} on success, {reject:{kind,detail}}
 *  otherwise. Exported for the shim test. */
export function translateCredentialDetailed(authorizationHeader, { secretKey }) {
  const reject = (kind, detail) => ({ reject: { kind, detail } });
  let credential;
  try {
    credential = readCredential(authorizationHeader);
  } catch {
    return reject("malformed-credential", "Credential is malformed: the Authorization: Payment value does not decode.");
  }
  const challenge = credential.challenge;
  if (challenge.method !== "evm" || challenge.intent !== "charge") return reject("method-unsupported", `Challenge method ${JSON.stringify(challenge.method)}/${JSON.stringify(challenge.intent)} is not evm/charge.`);
  // HMAC binding (spec: servers MUST bind ids to challenge params). This also
  // proves the echoed accepts entry in meta is ours and untampered.
  if (!Challenge.verify(challenge, { secretKey })) return reject("invalid-challenge", `Challenge "${challenge.id}" is invalid: not issued by this server or tampered.`);
  if (challenge.expires && Date.parse(challenge.expires) < Date.now()) return reject("invalid-challenge", `Challenge "${challenge.id}" is invalid: expired at ${challenge.expires}. Request the resource again for a fresh challenge.`);
  // Deserialized challenges keep the wire-shaped `opaque` (base64url JCS)
  // rather than a decoded `meta` — accept either.
  let meta = challenge.meta;
  if (!meta && challenge.opaque) {
    try {
      meta = PaymentRequest.deserialize(challenge.opaque);
    } catch {
      return reject("invalid-challenge", `Challenge "${challenge.id}" is invalid: opaque data does not decode.`);
    }
  }
  const acceptedJson = meta?.[META_ACCEPTS_KEY];
  if (!acceptedJson) return reject("invalid-challenge", `Challenge "${challenge.id}" is invalid: missing the x402 accepts binding.`);
  const accepted = acceptFromChallenge(challenge, acceptedJson);
  if (!accepted) return reject("invalid-challenge", `Challenge "${challenge.id}" is invalid: accepts binding does not decode.`);
  const payload = evm.AuthorizationPayloadSchema.safeParse(credential.payload);
  if (!payload.success) return reject("invalid-payload", "Credential payload does not match the evm/charge schema (from, to, value, validAfter, validBefore, nonce, signature).");
  const { from, to, value, validAfter, validBefore, nonce, signature } = payload.data;
  const authorization = { from, to, value, validAfter, validBefore, nonce };
  // mppx's encoder runs the payload through ITS zod schema, which STRIPS every
  // field its eip155-typed PaymentRequirements does not declare - and our
  // first accept declares `outputSchema` (src/accept-output-schema.js), which
  // the paywall deep-equals against the echoed `accepted`. So: validate the
  // shape through mppx exactly as before (a malformed payload still throws
  // here), then emit the same base64-JSON wire with the accept RAW - the
  // HMAC-bound bytes the client echoed, what the paywall advertised less the
  // `outputSchema` the meta leaves out (the match seam restores it). Found
  // 2026-09-02 by test-mpp-shim's native buy: the schema strip turned every
  // MPP payment into "no matching requirements".
  const validated = x402.Header.encodePaymentSignature({
    x402Version: 2,
    accepted,
    payload: { authorization, signature },
  });
  const canonical = JSON.parse(Buffer.from(validated, "base64").toString("utf8"));
  return {
    paymentSignature: Buffer.from(JSON.stringify({ ...canonical, accepted }), "utf8").toString("base64"),
    // Returned so the caller can run the EIP-712 domain diagnosis without
    // decoding the credential a second time (src/mpp-evm-domain.js).
    accepted,
    authorization,
    signature,
  };
}

/**
 * RECEIPT half: settled PAYMENT-RESPONSE → MPP Payment-Receipt value.
 *
 * @param {string} paymentResponseHeader - Encoded PAYMENT-RESPONSE value.
 * @returns {string|null}
 */
export function receiptFromPaymentResponse(paymentResponseHeader) {
  const settle = x402.Header.decodePaymentResponse(paymentResponseHeader);
  if (!settle.success) return null;
  return Receipt.serialize({
    method: "evm",
    status: "success",
    reference: settle.transaction,
    timestamp: new Date().toISOString(),
  });
}
