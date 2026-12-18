// The MPP `lightning` charge method, pinned to draft-lightning-charge-00:
//   challenge  method="lightning", intent="charge", request = { amount: "<whole
//              sats>", currency: "sat", recipient: <the invoice's payee node
//              key, when read from it>, methodDetails: { invoice, paymentHash,
//              network } }, expires no later than the invoice; the id is our
//              HMAC (MPP_SECRET_KEY) over the challenge, so the invoice inside
//              it is authoritative.
//   credential payload = { preimage: "<64 hex>" }.
//   receipt    Payment-Receipt { method: "lightning", reference: <payment hash> }.
// Written on our own mppx (Challenge, Credential, Receipt); the invoice and
// its claim are the rail's (src/lightning-rail.js).
import { Challenge } from "mppx";
import { readCredential } from "./mpp-credential.js";
import { receiptHeader } from "./mpp-receipt.js";
import { mppProblem, sendMppProblem, markMppProblem } from "./mpp-problem.js";
import { mppChallengesSuppressed } from "./mpp-fallback.js";
import { mppLightningEnabled } from "./lightning-config.js";

export const LIGHTNING_METHOD = "lightning";
export const LIGHTNING_DRAFT = "draft-lightning-charge-00";

/** The invoice's payee as the draft's optional `recipient` (method-native: the
 *  node's compressed public key, 66 hex): the key mintLightningOffer read from
 *  the invoice itself (src/bolt11.js recovers it from the invoice signature
 *  and refuses an invoice whose `n` field names another key). Null when the
 *  offer carries no such key, and the challenge then names no recipient: it
 *  is never a key other than the invoice's payee. */
export function payeeOf(offer) {
  const k = String(offer?.payee || "");
  return /^0[23][0-9a-f]{64}$/.test(k) ? k : null;
}

/** The serialized challenge for an offer. */
export function lightningChallengeFor(offer, { realm, secretKey, network }) {
  const challenge = Challenge.from({
    realm,
    method: LIGHTNING_METHOD,
    intent: "charge",
    request: { amount: String(offer.sats), currency: "sat", ...(payeeOf(offer) ? { recipient: payeeOf(offer) } : {}), methodDetails: { invoice: offer.invoice, paymentHash: offer.paymentHash, network } },
    expires: new Date(offer.expiresAt).toISOString(),
    secretKey,
  });
  return { id: challenge.id, header: Challenge.serialize(challenge) };
}

/** True when the Authorization header is a Payment credential for this method. */
export function isLightningCredential(auth) {
  if (!auth || !/^Payment\s/i.test(String(auth))) return false;
  try { const c = readCredential(String(auth)); return c?.challenge?.method === LIGHTNING_METHOD; } catch { return false; }
}

/**
 * Read a lightning credential: { ok, challenge, preimage, paymentHash } or
 * { ok: false, kind, detail }. Checks our HMAC, realm, method, intent and
 * shape; the invoice itself is checked against the store by the rail.
 */
export function readLightningCredential(auth, { secretKey, realm }) {
  let c;
  try { c = readCredential(String(auth)); } catch { return { ok: false, kind: "malformed-credential", detail: "Credential is malformed: the Authorization: Payment value does not decode." }; }
  const ch = c?.challenge;
  if (!ch || ch.method !== LIGHTNING_METHOD || (ch.intent || "charge") !== "charge") return { ok: false, kind: "method-unsupported", detail: "Not a lightning/charge credential." };
  let verified = false;
  try { verified = Challenge.verify(ch, { secretKey }); } catch { verified = false; }
  if (!verified) return { ok: false, kind: "invalid-challenge", detail: "Challenge is invalid: it was not issued by this server. Request the resource again for a fresh challenge." };
  if (realm && ch.realm !== realm) return { ok: false, kind: "invalid-challenge", detail: "Challenge is invalid: another realm's challenge." };
  const r = ch.request || {};
  const md = r.methodDetails || {};
  if (String(r.currency) !== "sat" || !/^[1-9][0-9]{0,15}$/.test(String(r.amount)) || !/^[0-9a-f]{64}$/.test(String(md.paymentHash || ""))) return { ok: false, kind: "invalid-challenge", detail: "Challenge is invalid: not a lightning/charge request." };
  const preimage = c?.payload?.preimage;
  if (typeof preimage !== "string" || !/^[0-9a-f]{64}$/.test(preimage)) return { ok: false, kind: "invalid-payload", detail: "The credential's payload.preimage must be 64 lowercase hexadecimal characters." };
  return { ok: true, challenge: ch, preimage, paymentHash: md.paymentHash, amountSats: Number(r.amount), invoice: md.invoice };
}

/** The MPP surface for the rail. */
export function createMppLightningSurface({ realm, secretKey, network }) {
  return {
    name: "mpp",
    enabled: () => mppLightningEnabled(),
    bind(_req, offer) {
      const { id, header } = lightningChallengeFor(offer, { realm, secretKey, network });
      offer.__mppHeader = header;
      return { challengeId: id };
    },
    // Appended at writeHead on a 402 (src/lightning-rail.js appender), after the other MPP challenges.
    onWriteHead(req, res, offer) {
      if (mppChallengesSuppressed(req) || !offer.__mppHeader) return;
      const existing = res.getHeader("WWW-Authenticate");
      res.setHeader("WWW-Authenticate", existing ? `${existing}, ${offer.__mppHeader}` : offer.__mppHeader);
    },
    receiptHeaders(row) {
      const h = receiptHeader({ method: LIGHTNING_METHOD, status: "success", timestamp: new Date().toISOString(), reference: row.paymentHash });
      return h ? { "Payment-Receipt": h } : {};
    },
  };
}

/** The inbound gate: a lightning credential is admitted (and the invoice spent) before the handler. */
export function createMppLightningGate({ rail, realm, secretKey }) {
  return async function mppLightningGate(req, res, next) {
    const auth = req.headers.authorization;
    if (!isLightningCredential(auth)) return next();
    const c = readLightningCredential(auth, { secretKey, realm });
    if (!c.ok) {
      // Fall through: the paywall's 402 carries fresh challenges and this problem as its body.
      markMppProblem(req, res, mppProblem(c.kind, c.detail));
      delete req.headers.authorization;
      return next();
    }
    let a;
    try {
      a = await rail.admit(req, res, {
        surface: "mpp",
        preimage: c.preimage,
        expectedHash: c.paymentHash,
        bindingCheck: (row) => (row.challengeId === c.challenge.id && row.sats === c.amountSats && row.invoice === c.invoice
          ? { ok: true }
          : { ok: false, kind: "invalid-challenge", detail: "This proof answers a challenge that did not offer this invoice." }),
      });
    } catch {
      return sendMppProblem(res, mppProblem("internal-payment-error", "The Lightning payment could not be checked right now; nothing was spent. Retry in a few seconds.", { status: 503 }));
    }
    if (!a.ok) {
      const p = a.problem;
      if (p.status === 503) res.setHeader("Retry-After", "5");
      // A spent-and-refused proof (expired) answers directly; the rest fall
      // through so the paywall's 402 carries fresh challenges.
      if (p.details?.charged === true || p.status === 503) return sendMppProblem(res, mppProblem(p.kind, p.detail, { status: p.status, details: p.details }));
      markMppProblem(req, res, mppProblem(p.kind, p.detail, { details: p.details }));
      delete req.headers.authorization;
      return next();
    }
    return next();
  };
}
