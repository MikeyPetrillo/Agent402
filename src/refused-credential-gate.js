// Refused payment credentials on the priced routes, without limiting a buyer.
//
// A request carrying something that decodes as a payment is not a price
// check, so the unpaid price-check budget never counts it, and each one may
// cost a facilitator verify. This gate reads an x402 payment here first, with
// no network call, and sorts it three ways:
//
//   invalid    an EVM `exact` authorization (EIP-3009 TransferWithAuthorization
//              under the token's own domain, a 65-byte signature) that fails a
//              local check: its fields, the payee (the accept's payTo and the
//              route's own, payToForRoute), the amount against its accept, the
//              validity window, or the signature, which must recover to
//              `authorization.from`. It could not be a real payment: its
//              headers are removed before any gate reads them, so the paywall
//              answers its ordinary 402 (with the reason as the hint) and no
//              facilitator is asked. It is counted against the client address,
//              and past that address's budget such a header reads 429.
//   valid      an authorization that passes every local check. The address
//              count never refuses it. When the payment is then refused (a
//              final 401 or 402: the facilitator would not verify or settle
//              it) it is counted against the PAYER (`authorization.from`, which
//              only its key can sign for), and past that wallet's budget its
//              next payment reads 429: one wallet's unfunded retries are slowed
//              and nobody else's.
//   unchecked  every other credential: rails with no local signature check
//              here (Solana, Algorand, Stellar and Lightning payments, MPP
//              `Payment` credentials, credits keys), EVM payments outside the
//              shape above (permit2, `upto`, the Circle Gateway batched accept,
//              a compact or contract-wallet signature, an accept with no token
//              domain), and an x402 version 1 payload. They keep the behavior
//              from before this gate: on the metered tier (`legacyAddressCount`)
//              the address count as it was; elsewhere nothing.
//
// PAYMENT_LOCAL_SIGNATURE_CHECK (on unless `off`): with `off` the signature
// is not recovered here, and a payment that passes the other checks reads
// `unchecked` (the behavior before this gate), never `valid`: a payer named by
// an unproven signature is never counted. The suites whose stub facilitator
// accepts made-up signatures run with it off (scripts/lib/local-signature-check.js);
// scripts/test-refused-credential-throttle.js runs it on.
//
// No address is ever stored; the counters are src/rate-limit.js limiters
// (an IPv6 address by its /64).
import { decodeB64Json } from "./payment-reject.js";
import { x402PaymentNetwork } from "./payment-attempt.js";
import { provenX402Signer } from "./gateway-cache-scope.js";
import { markPaymentRefusal } from "./refusal-mark.js";
import { rememberHint } from "./verify-hint.js";
import { responseOnce } from "./response-events.js";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const SIG65 = /^0x[0-9a-fA-F]{130}$/;
const UINT = /^\d{1,78}$/;
const CANONICAL_EVM_NETWORK = /^eip155:[1-9]\d{0,11}$/;
const GATEWAY_BATCHED = "GatewayWalletBatched";
// A validAfter this far ahead of our clock is still read as valid (clock skew).
export const VALID_AFTER_SLACK_SEC = 60;
// An authorization is read as expired only this long after its validBefore:
// a payment sent again shortly after it expired may still be answered from a
// kept answer (src/idempotency.js keeps one at most 15 minutes past it), so
// such a re-send reaches the gates that serve it.
export const EXPIRED_GRACE_SEC = 20 * 60;
const X402_HEADERS = ["payment-signature", "x-payment"];
/** Whether a payment's signature is recovered here (PAYMENT_LOCAL_SIGNATURE_CHECK, on unless `off`). */
export function localSignatureCheckOn(env = process.env) {
  return !/^(0|off|false|no)$/i.test(String(env.PAYMENT_LOCAL_SIGNATURE_CHECK ?? "").trim());
}

const HINTS = {
  invalid_exact_evm_payload_authorization: "The payment's authorization is malformed: from, to and nonce must be addresses and a 32-byte value, and value, validAfter and validBefore whole numbers. Sign a fresh authorization from this 402's accept.",
  invalid_exact_evm_payload_recipient_mismatch: "The payment pays another address than this route's accept names. Sign a fresh authorization to the payTo in this 402's accept.",
  invalid_exact_evm_payload_authorization_value: "The authorization's value differs from the amount its accept names. Sign a fresh authorization for the amount in this 402's accept.",
  invalid_exact_evm_payload_authorization_valid_before: "The authorization expired a while ago (its validBefore has long passed). Sign a fresh authorization.",
  invalid_exact_evm_payload_authorization_valid_after: "The authorization is not valid yet (its validAfter is ahead of now). Sign a fresh authorization valid from now.",
  invalid_exact_evm_payload_signature: "The signature does not recover to authorization.from under the token's EIP-712 domain the accept names. Sign a fresh authorization with the paying wallet's own key.",
};

/**
 * Read one x402 header value. `payToFor(network)` is the route's payee on a
 * network (null when unknown). Returns { kind: "unchecked" } |
 * { kind: "invalid", reason, payload } | { kind: "valid", payer }. Never throws.
 */
export async function classifyX402Payment(value, opts = {}) {
  const c = readX402Payment(value, opts);
  if (c.kind !== "signature") return c;
  try {
    const signer = await provenX402Signer(value, { payTo: c.ours, anyTime: true });
    if (!signer) return { kind: "invalid", reason: "invalid_exact_evm_payload_signature", payload: c.payload };
    return { kind: "valid", payer: signer };
  } catch {
    return { kind: "unchecked" };
  }
}

/**
 * Every check of classifyX402Payment but the signature, with no await, so a
 * request it does not need to hold is passed on in the same turn. Returns
 * classifyX402Payment's kinds, or { kind: "signature", ours, payload } when
 * only the signature is left to read.
 */
export function readX402Payment(value, { payToFor, nowSec = Math.floor(Date.now() / 1000), checkSignature = true } = {}) {
  const unchecked = { kind: "unchecked" };
  try {
    if (typeof value !== "string" || !value || x402PaymentNetwork(value) === null) return unchecked;
    const p = decodeB64Json(value);
    if (!p || p.x402Version !== 2) return unchecked;
    const accepted = p.accepted, inner = p.payload;
    if (!accepted || typeof accepted !== "object" || accepted.scheme !== "exact") return unchecked;
    const network = String(accepted.network || "");
    if (!CANONICAL_EVM_NETWORK.test(network)) return unchecked;
    if (!inner || typeof inner !== "object" || inner.permit2Authorization) return unchecked;
    const auth = inner.authorization, signature = inner.signature;
    if (!auth || typeof auth !== "object" || typeof signature !== "string" || !SIG65.test(signature)) return unchecked;
    const extra = accepted.extra;
    if (!extra || typeof extra !== "object" || extra.name === GATEWAY_BATCHED || extra.verifyingContract) return unchecked;
    if (typeof extra.name !== "string" || !extra.name || typeof extra.version !== "string" || !extra.version) return unchecked;
    if (!ADDR.test(String(accepted.asset || ""))) return unchecked;
    const ours = typeof payToFor === "function" ? payToFor(network) : null;
    if (typeof ours !== "string" || !ADDR.test(ours)) return unchecked;
    const invalid = (reason) => ({ kind: "invalid", reason, payload: p });
    const { from, to, value: amount, validAfter, validBefore, nonce } = auth;
    // A nonce in another spelling is answered by the nonce-shape check with its
    // own reason (invalid_payment_nonce), so it is left to that check here.
    if (!HEX32.test(String(nonce))) return unchecked;
    if (!ADDR.test(String(from)) || !ADDR.test(String(to)) || ![amount, validAfter, validBefore].every((v) => UINT.test(String(v)))) return invalid("invalid_exact_evm_payload_authorization");
    const lc = (a) => String(a).toLowerCase();
    if (lc(to) !== lc(ours) || lc(accepted.payTo) !== lc(ours)) return invalid("invalid_exact_evm_payload_recipient_mismatch");
    // Only a lone v2 `amount` is judged here: a v1 `maxAmountRequired` (alone or
    // beside it) is read by intake's own alias rule, so it is never refused here.
    if (accepted.amount == null || accepted.maxAmountRequired != null) return unchecked;
    if (String(amount) !== String(accepted.amount)) return invalid("invalid_exact_evm_payload_authorization_value");
    const now = BigInt(nowSec);
    if (BigInt(validBefore) + BigInt(EXPIRED_GRACE_SEC) <= now) return invalid("invalid_exact_evm_payload_authorization_valid_before");
    if (BigInt(validAfter) > now + BigInt(VALID_AFTER_SLACK_SEC)) return invalid("invalid_exact_evm_payload_authorization_valid_after");
    if (!checkSignature) return unchecked;
    return { kind: "signature", ours, payload: p };
  } catch {
    return unchecked;
  }
}

/** The 429 bodies. */
const ADDRESS_BUSY = { error: "Too many refused payment credentials from this address; send a payment that verifies, or slow down.", retryAfterSeconds: 60 };
const PAYER_BUSY = { error: "Too many refused payments from this wallet; fund it or sign a payment that verifies, then retry.", reason: "payer_refused_payments", retryAfterSeconds: 60 };

/**
 * @param {object} o
 * @param {{peek, check}} o.addressLimiter  keyed on the client address
 * @param {{peek, check}} o.payerLimiter    keyed on the payer wallet (lower case)
 * @param {(req) => string} o.clientIp
 * @param {(headers) => boolean} o.looksLikePayment
 * @param {(req, network) => string|null} o.payToFor  the route's payee on a network
 * @param {boolean} [o.checkSignature]  recover the signature here (PAYMENT_LOCAL_SIGNATURE_CHECK)
 */
export function createRefusedCredentialGate({ addressLimiter, payerLimiter, clientIp, looksLikePayment, payToFor, checkSignature = localSignatureCheckOn() }) {
  const busy = (res, body) => { res.set("Retry-After", "60"); return res.status(429).json(body); };
  const countOnRefusal = (res, fn) => responseOnce(res, "finish", () => { if (res.statusCode === 401 || res.statusCode === 402) fn(); });
  /** Read the request's x402 header, when it carries one: a result, or a promise of one when its signature is left to read. */
  function classify(req) {
    const name = X402_HEADERS.find((n) => typeof req.headers[n] === "string" && req.headers[n]);
    if (!name) return { kind: "unchecked" };
    const c = readX402Payment(req.headers[name], { payToFor: (network) => payToFor(req, network), checkSignature });
    if (c.kind !== "signature") return { ...c, name };
    return classifyX402Payment(req.headers[name], { payToFor: (network) => payToFor(req, network), checkSignature }).then((r) => ({ ...r, name }));
  }
  /** Remove a locally invalid payment, so the paywall answers its 402 with no verify. */
  function dropInvalid(req, c) {
    const asSent = req.headers[c.name];
    for (const n of X402_HEADERS) delete req.headers[n];
    Object.defineProperty(req, "__paymentHeaderAsSent", { value: String(asSent), configurable: true, enumerable: false, writable: true });
    Object.defineProperty(req, "__paymentHeaderAsSentName", { value: c.name, configurable: true, enumerable: false, writable: true });
    req.__droppedPaymentAttempt = true;
    markPaymentRefusal(req, c.reason);
    rememberHint(c.payload, { hint: HINTS[c.reason] || HINTS.invalid_exact_evm_payload_authorization, retry: "fresh-authorization", reason: c.reason });
  }
  /**
   * Express middleware for priced routes. `legacyAddressCount(req)`: an
   * unchecked credential keeps the address count it had before (the metered tier).
   */
  function middleware({ isPriced, legacyAddressCount = () => false }) {
    return (req, res, next) => {
      if (!looksLikePayment(req.headers) || !isPriced(req)) return next();
      const ip = clientIp(req);
      const decide = (c) => {
        if (c.kind === "invalid") {
          if (addressLimiter.peek(ip).limited) return busy(res, ADDRESS_BUSY);
          dropInvalid(req, c);
          req.__a402RefusedCredentialWatched = true;
          countOnRefusal(res, () => addressLimiter.check(ip));
          return next();
        }
        if (c.kind === "valid") {
          if (payerLimiter.peek(c.payer).limited) return busy(res, PAYER_BUSY);
          req.__a402RefusedCredentialWatched = true;
          countOnRefusal(res, () => payerLimiter.check(c.payer));
          return next();
        }
        if (legacyAddressCount(req)) {
          if (addressLimiter.peek(ip).limited) return busy(res, ADDRESS_BUSY);
          req.__a402RefusedCredentialWatched = true;
          countOnRefusal(res, () => addressLimiter.check(ip));
        }
        return next();
      };
      let c;
      try { c = classify(req); } catch { return next(); }
      if (c && typeof c.then === "function") return void c.then(decide, () => next());
      return decide(c);
    };
  }
  return { middleware, classifyX402Payment };
}
