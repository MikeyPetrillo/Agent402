// Refused payment credentials on the priced routes, without limiting a buyer.
//
// A request carrying something that decodes as a payment is not a price
// check, so the unpaid price-check budget never counts it, and each one may
// cost a facilitator verify. This gate reads an x402 payment here first, with
// no network call, and sorts it three ways:
//
//   invalid    an EVM `exact` authorization (EIP-3009 TransferWithAuthorization
//              under the token's own domain, a 65-byte signature) that no
//              facilitator could settle, for a reason the buyer caused: its
//              fields, the payee (the accept's payTo and the route's own,
//              payToForRoute), the amount against its accept (as numbers), or
//              a validAfter still ahead of now. Its headers are removed before
//              any gate reads them, so the paywall answers its ordinary 402
//              (with the reason as the hint) and no facilitator is asked. It
//              is counted against the client address, and past that address's
//              budget such a header reads 429. The signature is never a reason
//              to refuse: one that does not recover to `authorization.from` is
//              `foreign` (below). Nor is an expired window: a settle-first
//              payment sent again is answered from its held credit for a day,
//              before any verify, so it is never counted. An expired payment
//              is sorted by its signature like any other, so one that does
//              reach verify is counted as below.
//   valid      an authorization that passes every local check and whose
//              signature recovers to `authorization.from`. The address count
//              of refused credentials never refuses it. When the facilitator then refuses it at
//              verify for a reason the buyer caused (buyerCausedRefusal: a bad
//              signature, too little balance, a nonce already used, a window
//              that closed, a payee or amount that differs) it is counted
//              against the PAYER (`authorization.from`, which only its key can
//              sign for), and past that wallet's budget its next payment reads
//              429: one wallet's unfunded retries are slowed and nobody
//              else's. A key costs nothing to make, so the same refusal is
//              also counted against the client address, under a budget of its
//              own and a higher one (signedAddressLimiter); past it a signed
//              payment from that address reads 429 unless its payer settled
//              here within the last hour. A settle that failed, a facilitator that did not answer
//              or answered an error, our own hooks, the settle-first answers
//              and any reason not named there are never counted.
//   foreign    an authorization that passes every local check but whose
//              signature does not recover to `authorization.from`. It may be a
//              contract wallet's (EIP-1271, such as a one-owner Safe whose
//              owner signs), which a facilitator verifies against the wallet's
//              code, so it goes on to verify. Anyone can name any `from`, so
//              it is never counted against that wallet: when the facilitator
//              refuses it for a reason the buyer caused (buyerCausedRefusal)
//              it is counted against the CLIENT ADDRESS, and past that
//              address's budget such a header reads 429. A contract wallet
//              that verifies and settles is never counted, and neither is an
//              outage. On the metered tier it keeps that tier's address count.
//              A `from` that settled a payment here within the last hour (a
//              final 200 with a settlement receipt, the facilitator having
//              verified it against the wallet's code) is never refused by the
//              address count, so a contract-wallet buyer behind a shared
//              address (NAT, a shared egress) is not held up by other
//              people's junk. Anyone can name a settled `from`, so the
//              exemption has a budget of its own keyed on that wallet: a
//              header naming it that verify refuses for a reason the buyer
//              caused is counted there, and past that budget the address
//              count applies to it again. A forged header therefore reaches
//              verify at most that budget's times per settled wallet, and the
//              settled wallets held are bounded (SETTLED_PAYERS_MAX).
// A count made when a refusal is answered says nothing about the requests
// still at verify, so each budget also counts those: a request whose key
// already has as many in flight as its budget has room for reads 429
// (inFlight), and its place is given back when its payment verifies, or else
// when its answer ends: a run that is paid for holds none.
//
//   unchecked  every other credential: rails with no local signature check
//              here (Solana, Algorand, Stellar and Lightning payments, MPP
//              `Payment` credentials, credits keys), EVM payments outside the
//              shape above (permit2, `upto`, the Circle Gateway batched accept,
//              a compact signature, an accept with no token domain), and an
//              x402 version 1 payload. They keep the
//              behavior from before this gate: on the metered tier
//              (`legacyAddressCount`) the address count as it was; elsewhere
//              nothing.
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
import { markPaymentRefusal, paymentRefusalMarkOf } from "./refusal-mark.js";
import { rememberHint } from "./verify-hint.js";
import { responseOnce } from "./response-events.js";
import { onPaymentVerified } from "./verified-payment.js";
import { limiterKey } from "./rate-limit.js";
import { isBuyerSettleVerdict } from "./settle-verdict.js";
import { settleFirstRefusalOf, exactRequiredOf, settledFirstResendOf } from "./settle-first.js";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const SIG65 = /^0x[0-9a-fA-F]{130}$/;
const UINT = /^\d{1,78}$/;
const CANONICAL_EVM_NETWORK = /^eip155:[1-9]\d{0,11}$/;
const GATEWAY_BATCHED = "GatewayWalletBatched";
// A validAfter this far ahead of our clock is still read as valid (clock skew).
export const VALID_AFTER_SLACK_SEC = 60;
const X402_HEADERS = ["payment-signature", "x-payment"];
/** Whether a payment's signature is recovered here (PAYMENT_LOCAL_SIGNATURE_CHECK, on unless `off`). */
export function localSignatureCheckOn(env = process.env) {
  return !/^(0|off|false|no)$/i.test(String(env.PAYMENT_LOCAL_SIGNATURE_CHECK ?? "").trim());
}

const HINTS = {
  invalid_exact_evm_payload_authorization: "The payment's authorization is malformed: from, to and nonce must be addresses and a 32-byte value, and value, validAfter and validBefore whole numbers. Sign a fresh authorization from this 402's accept.",
  invalid_exact_evm_payload_recipient_mismatch: "The payment pays another address than this route's accept names. Sign a fresh authorization to the payTo in this 402's accept.",
  invalid_exact_evm_payload_authorization_value: "The authorization's value differs from the amount its accept names. Sign a fresh authorization for the amount in this 402's accept.",
  invalid_exact_evm_payload_authorization_valid_after: "The authorization is not valid yet (its validAfter is ahead of now). Sign a fresh authorization valid from now.",
};

/**
 * Read one x402 header value. `payToFor(network)` is the route's payee on a
 * network (null when unknown). Returns { kind: "unchecked" } |
 * { kind: "invalid", reason, payload } | { kind: "valid", payer } |
 * { kind: "foreign", from } (`from` in lower case). Never throws.
 */
export async function classifyX402Payment(value, opts = {}) {
  const c = readX402Payment(value, opts);
  if (c.kind !== "signature") return c;
  try {
    // A signature that does not recover to `from` may be a contract
    // wallet's (EIP-1271): the facilitator reads it, never this gate.
    const signer = await provenX402Signer(value, { payTo: c.ours, anyTime: true });
    return signer ? { kind: "valid", payer: signer } : { kind: "foreign", from: String(c.payload.payload.authorization.from).toLowerCase() };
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
    // Compared as numbers: "010000" and "10000" are one amount.
    if (!UINT.test(String(accepted.amount))) return unchecked;
    if (BigInt(amount) !== BigInt(accepted.amount)) return invalid("invalid_exact_evm_payload_authorization_value");
    const now = BigInt(nowSec);
    // An expired authorization is not refused here: the same payment sent
    // again after a settle-first run is answered from its held credit
    // (src/idempotency.js keeps it a day), before any facilitator is asked.
    // Its signature is read like any other's, so what verify refuses is counted.
    if (BigInt(validAfter) > now + BigInt(VALID_AFTER_SLACK_SEC)) return invalid("invalid_exact_evm_payload_authorization_valid_after");
    if (!checkSignature) return unchecked;
    return { kind: "signature", ours, payload: p };
  } catch {
    return unchecked;
  }
}

// Our own claim store's words for an authorization already in flight on
// another request (src/settlement-claims.js): not a facilitator's refusal of
// the payment, so never counted against the payer here.
const IN_FLIGHT_CLAIM = /^(?:duplicate_authorization|transaction_served_elsewhere)$/;
const CODE_HEAD = /^([a-z][a-z0-9_]{0,95})(?::|$)/;
/** True when a verify refusal's reason code is one the buyer caused: the
 *  settle breaker's buyer verdicts (src/settle-verdict.js isBuyerSettleVerdict:
 *  a bad signature, too little balance, a nonce already used, a window that
 *  closed, a payee or amount that differs), less our claim store's in-flight
 *  words. Pure. */
export function buyerCausedRefusalCode(code) {
  const c = String(code ?? "").trim();
  return Boolean(c) && !IN_FLIGHT_CLAIM.test(c) && isBuyerSettleVerdict(c);
}
/**
 * True when a finished 401 or 402 is a facilitator's verify refusal the buyer
 * caused, read from the PAYMENT-REQUIRED header the paywall answered with (its
 * `error` is the verify's invalidReason, or the VerifyError's
 * "reason: message"). Never for a settle stage (a settle receipt on the
 * response), a settle-first answer or resend, a gate's own mark, or a reason
 * that is not a buyer verdict code (a facilitator that did not answer, an HTTP
 * error, our hooks). Never throws.
 */
export function buyerCausedRefusal(req, res) {
  try {
    if (paymentRefusalMarkOf(req) || settleFirstRefusalOf(req) || exactRequiredOf(req) || settledFirstResendOf(req)) return false;
    if (res.getHeader("payment-response") || res.getHeader("x-payment-response")) return false;
    const h = res.getHeader("payment-required");
    if (typeof h !== "string" || !h || h.length > 65536) return false;
    const error = JSON.parse(Buffer.from(h, "base64").toString("utf8"))?.error;
    const m = typeof error === "string" ? CODE_HEAD.exec(error.trim()) : null;
    return Boolean(m) && buyerCausedRefusalCode(m[1]);
  } catch { return false; }
}

/** How long a `from` that settled stays exempt from the address count, and
 *  the most wallets held at once (the oldest is dropped first). */
export const SETTLED_PAYER_TTL_MS = 60 * 60 * 1000;
export const SETTLED_PAYERS_MAX = 10_000;
/** The wallets (lower case) that settled a payment within `ttlMs`, at most
 *  `max` of them, in this process (as the limiters are). Written only on a
 *  final 200 that carries a settlement receipt. */
export function createSettledPayers({ ttlMs = SETTLED_PAYER_TTL_MS, max = SETTLED_PAYERS_MAX, now = () => Date.now() } = {}) {
  const at = new Map();
  return {
    has(addr) {
      const k = String(addr || "").toLowerCase();
      const t = at.get(k);
      if (t === undefined) return false;
      if (now() - t >= ttlMs) { at.delete(k); return false; }
      return true;
    },
    add(addr) {
      const k = String(addr || "").toLowerCase();
      if (!ADDR.test(k)) return;
      at.delete(k);
      at.set(k, now());
      while (at.size > max) at.delete(at.keys().next().value);
    },
    get size() { return at.size; },
  };
}
const settledHere = (res) => Boolean(res.getHeader("payment-response") || res.getHeader("x-payment-response"));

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
 * @param {{peek, check}} [o.settledExemptAddressLimiter]  the same exemption's budget per sending address
 *   (exempt refusals only), so it is bounded per address as well as per wallet.
 * @param {{peek, check}} [o.settledPayerLimiter]  the settled-payer exemption's own budget, keyed on
 *   `from` (lower case); without it no `from` is exempt from the address count
 * @param {{peek, check}} [o.signedAddressLimiter]  keyed on the client address: verify refusals of payments
 *   signed by the wallet they name, under a higher budget than addressLimiter's
 * @param {{has, add}} [o.settledPayers]  the wallets that settled recently (createSettledPayers)
 */
export function createRefusedCredentialGate({ addressLimiter, payerLimiter, clientIp, looksLikePayment, payToFor, checkSignature = localSignatureCheckOn(), settledPayerLimiter = null, settledExemptAddressLimiter = null, signedAddressLimiter = null, settledPayers = createSettledPayers() }) {
  // Requests past a budget's check and not yet answered, per budget and key.
  const atVerify = new Map();
  /** Whether `key` has room in `limiter` for one more request, the ones in flight counted. */
  const hasRoom = (limiter, key) => {
    const r = limiter.peek(key);
    return !r.limited && !(Number.isFinite(r.remaining) && (atVerify.get(limiter)?.get(limiterKey(key)) || 0) >= r.remaining);
  };
  /** Count this request in flight under `key` in `limiter` until its answer ends. */
  const inFlight = (req, res, limiter, rawKey) => {
    const key = limiterKey(rawKey);
    let m = atVerify.get(limiter);
    if (!m) atVerify.set(limiter, (m = new Map()));
    m.set(key, (m.get(key) || 0) + 1);
    let done = false;
    const end = () => { if (done) return; done = true; const n = (m.get(key) || 1) - 1; if (n > 0) m.set(key, n); else m.delete(key); };
    // After the count a refusal makes on "finish" (registered later), so a
    // place is never given back before its refusal is counted.
    onPaymentVerified(req, end);
    responseOnce(res, "finish", () => queueMicrotask(end));
    responseOnce(res, "close", () => queueMicrotask(end));
  };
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
          // Its own signature proves the payer, so one that settled here is never held by its address.
          const bound = signedAddressLimiter && !settledPayers.has(c.payer);
          if (bound && !hasRoom(signedAddressLimiter, ip)) return busy(res, ADDRESS_BUSY);
          req.__a402RefusedCredentialWatched = true;
          if (bound) inFlight(req, res, signedAddressLimiter, ip);
          responseOnce(res, "finish", () => {
            if (res.statusCode === 200 && settledHere(res)) { settledPayers.add(c.payer); return; }
            if ((res.statusCode !== 401 && res.statusCode !== 402) || !buyerCausedRefusal(req, res)) return;
            payerLimiter.check(c.payer);
            signedAddressLimiter?.check(ip);
          });
          return next();
        }
        // A `from` that settled here recently is not refused by the address
        // count while its own exemption budget holds (see the header).
        const named = c.kind === "foreign" && settledPayerLimiter && settledPayers.has(c.from);
        // The exemption is also bounded per sending address, so many settled
        // wallets behind one address do not multiply its verifies.
        const exempt = named && hasRoom(settledPayerLimiter, c.from)
          && !(settledExemptAddressLimiter && !hasRoom(settledExemptAddressLimiter, ip));
        const holdForeign = () => {
          if (!exempt) return inFlight(req, res, addressLimiter, ip);
          inFlight(req, res, settledPayerLimiter, c.from);
          if (settledExemptAddressLimiter) inFlight(req, res, settledExemptAddressLimiter, ip);
        };
        const watchForeign = (counts) => responseOnce(res, "finish", () => {
          if (res.statusCode === 200 && settledHere(res)) { if (settledPayerLimiter) settledPayers.add(c.from); return; }
          if (res.statusCode !== 401 && res.statusCode !== 402) return;
          const buyers = buyerCausedRefusal(req, res);
          if (counts(buyers)) addressLimiter.check(ip);
          if (named && buyers) { settledPayerLimiter.check(c.from); if (exempt && settledExemptAddressLimiter) settledExemptAddressLimiter.check(ip); }
        });
        if (c.kind === "foreign" && !legacyAddressCount(req)) {
          // Counted against the sender's address, never `from`, and only on a
          // refusal the buyer caused: a wallet that settles is never counted.
          if (!exempt && !hasRoom(addressLimiter, ip)) return busy(res, ADDRESS_BUSY);
          req.__a402RefusedCredentialWatched = true;
          watchForeign((buyers) => buyers);
          holdForeign();
          return next();
        }
        if (legacyAddressCount(req)) {
          if (!exempt && (c.kind === "foreign" ? !hasRoom(addressLimiter, ip) : addressLimiter.peek(ip).limited)) return busy(res, ADDRESS_BUSY);
          req.__a402RefusedCredentialWatched = true;
          if (c.kind === "foreign") { watchForeign(() => true); holdForeign(); }
          else countOnRefusal(res, () => addressLimiter.check(ip));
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
