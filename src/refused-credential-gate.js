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
//              against the client address, under a budget of its own and a
//              higher one (signedAddressLimiter), and against the PAYER only
//              when the header shows that wallet made it for now: a signature
//              says who signed, not who sent it, and a settled payment's is
//              public in its transaction, so an authorization that expired,
//              was already used or was refused here before counts against the
//              address alone (noteRefused). Neither count refuses a funded
//              payment: past either, a live, unused authorization goes on when
//              its wallet's balance covers it (coversPayment, read one at a
//              time per address) and reads 429 when it does not. So one
//              wallet's unfunded retries are slowed and nobody else's, a
//              made-up wallet holds nothing, and neither a neighbor nor a
//              stranger re-sending a wallet's old payments can hold it up. A
//              payer that settled here within the last hour is not held by its
//              address at all, under an exemption budget of that address's own.
//              A settle that failed, a facilitator that did not answer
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
//              A `from` that settled a payment here within the last hour (an
//              answer with a successful settlement's receipt, the facilitator
//              having verified it against the wallet's code) is never refused by the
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
// already has as many at verify as its budget has room for waits its turn
// (enter), and is refused only if the budget is then spent. A place is given
// back when its payment verifies, or else when its answer ends, so a run that
// is paid for holds none. A wait past PLACE_WAIT_MS answers 503 with a short
// Retry-After: nothing was refused and nothing counted.
//
//   unchecked  every other credential: rails with no local signature check
//              here (Solana, Algorand, Stellar and Lightning payments, MPP
//              `Payment` credentials, credits keys), EVM payments outside the
//              shape above (permit2, `upto`, the Circle Gateway batched accept,
//              an accept with no token domain), and an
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
import { responseOnce, responseOff } from "./response-events.js";
import { onResponseEnd } from "./hangup-settlement.js";
import { onPaymentVerified } from "./verified-payment.js";
import { limiterKey } from "./rate-limit.js";
import { isBuyerSettleVerdict, isUsedAuthorizationReason } from "./settle-verdict.js";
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
    if (!auth || typeof auth !== "object") return unchecked;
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
    // Nothing more of it can be read here, nor of a signature of another
    // length (a contract wallet's may be any): `foreign`, so what verify
    // refuses is counted.
    const foreign = { kind: "foreign", from: lc(from) };
    if (!checkSignature) { if (accepted.amount == null || accepted.maxAmountRequired != null || !UINT.test(String(accepted.amount))) return unchecked; }
    else if (accepted.amount == null || accepted.maxAmountRequired != null || !UINT.test(String(accepted.amount))) return foreign;
    // Compared as numbers: "010000" and "10000" are one amount.
    if (BigInt(amount) !== BigInt(accepted.amount)) return invalid("invalid_exact_evm_payload_authorization_value");
    const now = BigInt(nowSec);
    // An expired authorization is not refused here: the same payment sent
    // again after a settle-first run is answered from its held credit
    // (src/idempotency.js keeps it a day), before any facilitator is asked.
    // Its signature is read like any other's, so what verify refuses is counted.
    if (BigInt(validAfter) > now + BigInt(VALID_AFTER_SLACK_SEC)) return invalid("invalid_exact_evm_payload_authorization_valid_after");
    if (!checkSignature) return unchecked;
    if (typeof signature !== "string" || !SIG65.test(signature)) return foreign;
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
export function buyerCausedRefusal(req, res) { return buyerCausedRefusalOf(req, res) !== null; }
/** The reason code of such a refusal, or null. Never throws. */
export function buyerCausedRefusalOf(req, res) {
  try {
    if (paymentRefusalMarkOf(req) || settleFirstRefusalOf(req) || exactRequiredOf(req) || settledFirstResendOf(req)) return null;
    if (res.getHeader("payment-response") || res.getHeader("x-payment-response")) return null;
    const h = res.getHeader("payment-required");
    if (typeof h !== "string" || !h || h.length > 65536) return null;
    const error = JSON.parse(Buffer.from(h, "base64").toString("utf8"))?.error;
    const m = typeof error === "string" ? CODE_HEAD.exec(error.trim()) : null;
    return m && buyerCausedRefusalCode(m[1]) ? m[1] : null;
  } catch { return null; }
}

/** How long a `from` that settled stays exempt from the address count, and
 *  the most wallets held at once (the oldest is dropped first). */
export const SETTLED_PAYER_TTL_MS = 60 * 60 * 1000;
export const SETTLED_PAYERS_MAX = 10_000;
/** The most refused authorizations remembered (the oldest is dropped first). */
export const REFUSED_NONCES_MAX = 20_000;
/** The wallets (lower case) that settled a payment within `ttlMs`, at most
 *  `max` of them, in this process (as the limiters are). Written only on
 *  an answer that carries a successful settlement's receipt. */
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
const tokenOf = (terms) => `${String(terms?.network ?? "").toLowerCase()}|${String(terms?.asset ?? "").toLowerCase()}`;
/** Whether this response carries the receipt of a settlement that went through,
 *  whatever its status: a run paid for first and then failed was paid for too. */
const settledHere = (res) => {
  const h = res.getHeader("payment-response") || res.getHeader("x-payment-response");
  if (typeof h !== "string" || !h) return false;
  try { const r = JSON.parse(Buffer.from(h, "base64").toString("utf8")); return r?.success === true; } catch { return false; }
};

/** The longest a request waits in all for a place at verify, whatever number of
 *  budgets it waits on, and the most that wait under one key. */
export const PLACE_WAIT_MS = 5_000;
/** A funded wallet that settled here recently goes past its full places, up to
 *  this many more at verify at once. */
export const SETTLED_BURST_PLACES = 300;
// What a request whose allowance is spent still waits for the balance read that may serve it.
const LAST_READ_WAIT_MS = 2_000;
export const PLACE_WAITING_MAX = 2_000;
/** The longest one place is held, whatever becomes of its request. */
export const PLACE_HELD_MAX_MS = 5 * 60_000;
/** How long a wallet whose balance covered a payment is not read again for one of the same token and no larger amount. */
export const COVERED_PAYER_TTL_MS = 60_000;
/** How long a wallet whose balance did not cover a payment is not read again, per address and token. */
export const NOT_COVERED_TTL_MS = 5_000;
const CHECKS_BUSY = { error: "Many payments from this address are being checked right now. Nothing was refused or charged; send this one again shortly.", reason: "payment_checks_busy", retryAfterSeconds: 5 };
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
 * @param {(terms) => Promise<boolean|"used"|null>} [o.coversPayment]  whether the balance of `payer` covers `amount` of
 *   `asset` on `network` and the authorization `nonce` is unused (null: not read; "used" for a used one); asked only past a budget
 * @param {number} [o.placeWaitMs]  the longest a request waits for a place at verify
 * @param {(req) => Promise<boolean>} [o.takenOf]  whether this request's payment was taken for an earlier
 *   run whose credit is kept (src/idempotency.js onCreditReader)
 * @param {{has, add}} [o.settledPayers]  the wallets that settled recently (createSettledPayers)
 */
export function createRefusedCredentialGate({ addressLimiter, payerLimiter, clientIp, looksLikePayment, payToFor, checkSignature = localSignatureCheckOn(), settledPayerLimiter = null, settledExemptAddressLimiter = null, signedAddressLimiter = null, coversPayment = null, placeWaitMs = PLACE_WAIT_MS, settledPayers = createSettledPayers(), takenOf = async () => false }) {
  // Requests at verify, and those waiting for a place there, per budget and key.
  const atVerify = new Map(), waiting = new Map();
  const mapOf = (root, limiter) => { let m = root.get(limiter); if (!m) root.set(limiter, (m = new Map())); return m; };
  /** "room", "full" (every place it has left is taken) or "over" (its budget is spent). */
  const stateOf = (limiter, key, slot = key) => {
    const r = limiter.peek(key);
    if (r.limited) return "over";
    return Number.isFinite(r.remaining) && (atVerify.get(limiter)?.get(slot) || 0) >= r.remaining ? "full" : "room";
  };
  const hasRoom = (limiter, key) => stateOf(limiter, limiterKey(key)) === "room";
  // `slot` is what the places are counted under when it is not the budget's key.
  /** The requests waiting on `slot` look again, in order, while there is room (or all of them once the budget is spent). */
  const wake = (limiter, key, slot = key) => {
    const m = waiting.get(limiter), q = m?.get(slot);
    while (q?.length) {
      const st = stateOf(limiter, key, slot);
      if (st === "full") return;
      const w = q.shift();
      if (!q.length) m.delete(slot);
      w(st); // takes its place in this turn, so the next look counts it
    }
  };
  /** Take a place under `rawKey` in `limiter` until the payment verifies or the answer ends; answers the function that gives it back. */
  const inFlight = (req, res, limiter, rawKey, slot = limiterKey(rawKey)) => {
    const key = limiterKey(rawKey), m = mapOf(atVerify, limiter);
    m.set(slot, (m.get(slot) || 0) + 1);
    let done = false;
    const end = () => { if (done) return; done = true; const n = (m.get(slot) || 1) - 1; if (n > 0) m.set(slot, n); else m.delete(slot); wake(limiter, key, slot); };
    // After the count its refusal makes (a microtask later), so a place is
    // never given back before its refusal is counted. A caller that hangs up
    // keeps its place until the paywall has answered, as one that stays does.
    onPaymentVerified(req, end);
    onResponseEnd(req, res, () => queueMicrotask(end));
    setTimeout(end, PLACE_HELD_MAX_MS).unref?.();
    return end;
  };
  /**
   * A place under `rawKey` in `limiter`: at once when there is room (no
   * promise), else when one frees. Answers { end } once taken, "over" when the
   * budget is spent, "busy" when none freed in time, "gone" when the caller left.
   */
  const enter = (req, res, limiter, rawKey, slot = limiterKey(rawKey), waitMs = placeWaitMs) => {
    const key = limiterKey(rawKey), st = stateOf(limiter, key, slot);
    if (st === "over") return "over";
    const m = mapOf(waiting, limiter);
    if (st === "room" && !m.has(slot)) return { end: inFlight(req, res, limiter, rawKey, slot) };
    const q = m.get(slot) || [];
    if (q.length >= PLACE_WAITING_MAX || !(waitMs > 0)) return "busy";
    m.set(slot, q);
    return new Promise((resolve) => {
      let timer = null;
      const settle = (v) => { clearTimeout(timer); responseOff(res, "close", left); resolve(v); };
      const w = (state) => settle(state === "room" ? { end: inFlight(req, res, limiter, rawKey, slot) } : "over");
      const drop = (v) => { const i = q.indexOf(w); if (i < 0) return; q.splice(i, 1); if (!q.length && m.get(slot) === q) m.delete(slot); settle(v); };
      const left = () => drop("gone");
      timer = setTimeout(() => drop("busy"), waitMs);
      timer.unref?.();
      responseOnce(res, "close", left);
      q.push(w);
      wake(limiter, key, slot);
    });
  };
  // One balance read at a time per address past its signed count.
  const settledBurst = { peek: () => ({ limited: false, remaining: SETTLED_BURST_PLACES }) };
  const oneAtATime = { peek: () => ({ limited: false, remaining: 1 }) };
  // payer and address -> the one payment its balance was read to cover. The
  // terms are the sender's own words, so they vouch for a payment of the same
  // token and no more than that amount, never for the wallet: a balance of one
  // unit read against a one-unit offer says nothing about the route's price.
  // (Terms that are not the route's own match none of its accepts, so the
  // paywall answers them with no facilitator call.)
  const covered = new Map();
  const pairOf = (payer, ip) => `${payer}|${limiterKey(ip)}`;
  const coveredFor = (pair, terms) => {
    const c = covered.get(pair);
    if (!c) return false;
    if (Date.now() - c.at >= COVERED_PAYER_TTL_MS) { covered.delete(pair); return false; }
    return c.token === tokenOf(terms) && UINT.test(String(terms?.amount)) && BigInt(terms.amount) <= c.amount;
  };
  const noteCovered = (pair, terms) => {
    if (!UINT.test(String(terms?.amount))) return;
    covered.delete(pair);
    covered.set(pair, { at: Date.now(), token: tokenOf(terms), amount: BigInt(terms.amount) });
    while (covered.size > SETTLED_PAYERS_MAX) covered.delete(covered.keys().next().value);
  };
  // What a read said no to, so a retry that nothing has changed for costs no
  // read: a balance under an amount for a few seconds (a wallet funded since is
  // served on its next try after them), a used authorization for good.
  const notCovered = new Map(); // key -> { until, amount }
  const usedKey = (payer, terms) => `${payer}|used|${String(terms?.nonce).toLowerCase()}`;
  const notCoveredFor = (pair, payer, terms) => {
    const now = Date.now();
    if ((notCovered.get(usedKey(payer, terms))?.until || 0) > now) return true;
    const c = notCovered.get(`${pair}|${tokenOf(terms)}`);
    return Boolean(c) && c.until > now && UINT.test(String(terms?.amount)) && BigInt(terms.amount) >= c.amount;
  };
  const noteNotCovered = (pair, payer, terms, covers) => {
    const put = (key, v) => { notCovered.delete(key); notCovered.set(key, v); while (notCovered.size > SETTLED_PAYERS_MAX) notCovered.delete(notCovered.keys().next().value); };
    if (covers === "used") return put(usedKey(payer, terms), { until: Date.now() + SETTLED_PAYER_TTL_MS });
    if (UINT.test(String(terms?.amount)) && BigInt(terms.amount) > 0n) put(`${pair}|${tokenOf(terms)}`, { until: Date.now() + NOT_COVERED_TTL_MS, amount: BigInt(terms.amount) });
  };
  // Authorizations (payer and nonce) the facilitator refused here: one sent
  // again proves nothing about what its wallet is doing now.
  const refusedNonces = new Map();
  const seenRefused = (payer, nonce) => {
    const k = `${payer}|${String(nonce ?? "").toLowerCase()}`, at = refusedNonces.get(k);
    refusedNonces.delete(k);
    refusedNonces.set(k, Date.now());
    while (refusedNonces.size > REFUSED_NONCES_MAX) refusedNonces.delete(refusedNonces.keys().next().value);
    return at !== undefined && Date.now() - at < SETTLED_PAYER_TTL_MS;
  };
  const expiredNow = (validBefore) => UINT.test(String(validBefore)) && BigInt(validBefore) <= BigInt(Math.floor(Date.now() / 1000));
  /**
   * Count a verify refusal the buyer caused (`code`) of a payment `payer`
   * signed, sent from `ip`. A signature does not say when it was sent or by
   * whom: a settled payment's is public in its transaction, and anyone can
   * send it here again. So the refusal counts against the wallet only when the
   * header shows the wallet made it for now: not expired, not already used,
   * and not one refused here before. Every refusal counts against the address.
   */
  function noteRefused(ip, { payer, nonce, validBefore, code }) {
    signedAddressLimiter?.check(ip);
    if (settledPayers.has(payer)) settledExemptAddressLimiter?.check(ip);
    const again = seenRefused(payer, nonce);
    if (again || expiredNow(validBefore) || isUsedAuthorizationReason(code)) { covered.delete(pairOf(payer, ip)); return; }
    payerLimiter.check(payer);
  }
  const mayBeTaken = new WeakSet();
  const deferred = new WeakMap(); // req -> the refusal to answer if nothing is kept for its payment
  /**
   * A 429 for a payment that carries a signature, unless its money may have
   * been taken already: a payment settled before (used, or expired, or with a
   * credit kept) is answered from its kept answer or credit further down the
   * chain, so its refusal is put off until that lookup (refuseDeferred), which
   * runs before the paywall: no facilitator is asked either way.
   */
  async function refuseSigned(req, res, next, body, { maybe = false } = {}) {
    let taken = maybe || mayBeTaken.has(req);
    if (!taken) { try { taken = (await takenOf(req)) === true; } catch { taken = false; } }
    if (!taken) return busy(res, body);
    deferred.set(req, body);
    return next();
  }
  /** Mounted after the kept answers (src/idempotency.js) and before the paywall. */
  function refuseDeferred(req, res, next) {
    const body = deferred.get(req);
    if (!body) return next();
    deferred.delete(req);
    // Run again under its credit, or paid another way since (its x402 header taken off).
    if (settledFirstResendOf(req) || !X402_HEADERS.some((n) => req.headers[n])) return next();
    return busy(res, body);
  }
  /**
   * Whether a payment signed by `payer` (lower case) may go on to verify from
   * `ip`: true, or "payer", "over", "busy" or "gone". `terms`: { network,
   * asset, amount, nonce, validBefore }. Neither count refuses by itself: past
   * the wallet's or the address's, a live authorization goes on when the
   * wallet's balance covers it (one read at a time per address), so earlier
   * refusals naming a wallet never refuse its own funded payment.
   */
  function admitSigned(req, res, ip, payer, terms) {
    const then = (r, f) => (r && typeof r.then === "function" ? r.then(f) : f(r));
    const pair = pairOf(payer, ip);
    // Every wait of this request is taken from one allowance.
    const until = Date.now() + placeWaitMs;
    const left = () => until - Date.now();
    const past = async (refusal) => {
      // It may have been taken already (a resend is answered from what is kept
      // for it, by whoever holds it): such a refusal waits for that lookup.
      if (expiredNow(terms?.validBefore)) { mayBeTaken.add(req); return refusal; }
      const known = () => {
        if (coveredFor(pair, terms)) return true;
        if (!notCoveredFor(pair, payer, terms)) return null;
        if (notCovered.has(usedKey(payer, terms))) mayBeTaken.add(req);
        return refusal;
      };
      { const k = known(); if (k !== null) return k; }
      if (typeof coversPayment !== "function") return refusal;
      const lane = await enter(req, res, oneAtATime, ip, undefined, Math.max(left(), LAST_READ_WAIT_MS));
      if (typeof lane === "string") return lane;
      // The read before this one may have answered it.
      { const k = known(); if (k !== null) { lane.end(); return k; } }
      let covers = null;
      try { covers = await coversPayment({ ...terms, payer }); } catch { covers = null; }
      // Not read: on to verify, holding the one place until the facilitator answers.
      if (covers === null) return true;
      lane.end();
      if (covers !== true) { if (covers === "used") mayBeTaken.add(req); noteNotCovered(pair, payer, terms, covers); return refusal; }
      notCovered.delete(`${pair}|${tokenOf(terms)}`);
      noteCovered(pair, terms);
      return true;
    };
    const byAddress = () => {
      // Its own signature proves the payer, so one that settled here is not
      // held by its address, while that exemption's own budget there lasts.
      if (!signedAddressLimiter || (settledPayers.has(payer) && !settledExemptAddressLimiter?.peek(ip).limited)) return true;
      return then(enter(req, res, signedAddressLimiter, ip, undefined, left()), (p) => (p === "over" || p === "busy" ? past(p) : typeof p === "string" ? p : true));
    };
    // A wallet that settled here recently does not wait behind its own payments
    // at verify: with its places full, one its balance covers goes on beside them.
    const ownPlace = () => {
      const wait = () => enter(req, res, payerLimiter, payer, pair, left());
      if (!settledPayers.has(payer) || stateOf(payerLimiter, limiterKey(payer), pair) !== "full") return wait();
      return past("full").then((r) => (r === true ? enter(req, res, settledBurst, payer, pair, left()) : r === "full" || r === "busy" ? wait() : r));
    };
    // The wallet's own budget counts its payments at verify too, apart per
    // address: copies of its payments sent from elsewhere take none of its places.
    return then(ownPlace(), (own) => {
      if (own === "over") return past("payer");
      if (own === "busy") return past("busy");
      if (typeof own === "string") return own;
      // Gone while it waited behind its address: no answer will end, so its own place is given back here.
      return then(byAddress(), (r) => { if (r === "gone") own.end(); return r; });
    });
  }
  const busy = (res, body) => { res.set("Retry-After", "60"); return res.status(429).json(body); };
  // Counted when the paywall answers, whether or not the caller stayed for it.
  const countOnRefusal = (req, res, fn) => onResponseEnd(req, res, () => { if (res.statusCode === 401 || res.statusCode === 402) fn(); });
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
      let maybeTaken = false;
      // On with the request once its place is taken, or its refusal.
      const goOn = (r) => {
        if (r && typeof r.then === "function") return void r.then(goOn, () => next());
        if (r === "gone") return undefined;
        if (r === "busy") { res.set("Retry-After", String(CHECKS_BUSY.retryAfterSeconds)); return res.status(503).json(CHECKS_BUSY); }
        if (r === "payer") return void refuseSigned(req, res, next, PAYER_BUSY);
        return r === "over" ? void refuseSigned(req, res, next, ADDRESS_BUSY, { maybe: maybeTaken }) : next();
      };
      const decide = (c) => {
        if (c.kind === "invalid") {
          if (addressLimiter.peek(ip).limited) return busy(res, ADDRESS_BUSY);
          dropInvalid(req, c);
          req.__a402RefusedCredentialWatched = true;
          countOnRefusal(req, res, () => addressLimiter.check(ip));
          return next();
        }
        if (c.kind === "valid") {
          req.__a402RefusedCredentialWatched = true;
          let sent = null;
          try { sent = decodeB64Json(String(req.headers[c.name])); } catch { /* no terms: the balance reads as not read */ }
          const terms = sent?.accepted, auth = sent?.payload?.authorization;
          onResponseEnd(req, res, () => {
            if (settledHere(res)) { settledPayers.add(c.payer); return; }
            if (res.statusCode !== 401 && res.statusCode !== 402) return;
            const code = buyerCausedRefusalOf(req, res);
            if (code) noteRefused(ip, { payer: c.payer, nonce: auth?.nonce, validBefore: auth?.validBefore, code });
          });
          return goOn(admitSigned(req, res, ip, c.payer, { network: terms?.network, asset: terms?.asset, amount: terms?.amount, nonce: auth?.nonce, validBefore: auth?.validBefore }));
        }
        // A `from` that settled here recently is not refused by the address
        // count while its own exemption budget holds (see the header).
        const named = c.kind === "foreign" && settledPayerLimiter && settledPayers.has(c.from);
        maybeTaken = Boolean(named);
        // The exemption is also bounded per sending address, so many settled
        // wallets behind one address do not multiply its verifies.
        const exempt = named && hasRoom(settledPayerLimiter, c.from)
          && !(settledExemptAddressLimiter && !hasRoom(settledExemptAddressLimiter, ip));
        const holdForeign = () => {
          if (!exempt) return enter(req, res, addressLimiter, ip);
          inFlight(req, res, settledPayerLimiter, c.from);
          if (settledExemptAddressLimiter) inFlight(req, res, settledExemptAddressLimiter, ip);
          return true;
        };
        const watchForeign = (counts) => onResponseEnd(req, res, () => {
          if (settledHere(res)) { if (settledPayerLimiter) settledPayers.add(c.from); return; }
          if (res.statusCode !== 401 && res.statusCode !== 402) return;
          const buyers = buyerCausedRefusal(req, res);
          if (counts(buyers)) addressLimiter.check(ip);
          if (named && buyers) { settledPayerLimiter.check(c.from); if (exempt && settledExemptAddressLimiter) settledExemptAddressLimiter.check(ip); }
        });
        if (c.kind === "foreign" && !legacyAddressCount(req)) {
          // Counted against the sender's address, never `from`, and only on a
          // refusal the buyer caused: a wallet that settles is never counted.
          if (!exempt && addressLimiter.peek(ip).limited) return goOn("over");
          req.__a402RefusedCredentialWatched = true;
          watchForeign((buyers) => buyers);
          return goOn(holdForeign());
        }
        if (legacyAddressCount(req)) {
          if (!exempt && addressLimiter.peek(ip).limited) return c.kind === "foreign" ? goOn("over") : busy(res, ADDRESS_BUSY);
          req.__a402RefusedCredentialWatched = true;
          if (c.kind === "foreign") { watchForeign(() => true); return goOn(holdForeign()); }
          countOnRefusal(req, res, () => addressLimiter.check(ip));
        }
        return next();
      };
      let c;
      try { c = classify(req); } catch { return next(); }
      if (c && typeof c.then === "function") return void c.then(decide, () => next());
      return decide(c);
    };
  }
  return { middleware, classifyX402Payment, admitSigned, noteRefused, refuseDeferred };
}
