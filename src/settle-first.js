// Settle-first: a paid run whose payment is settled BEFORE its upstream work.
//
// Every x402 payment here is settled after its handler answered (CLAUDE.md,
// "x402 settlement ordering"), so a handler run whose settlement then fails is
// upstream spend with nothing paid. For the buyers the settle breaker names
// (src/gateway-settle-breaker.js gatewaySettleFirstDue: a wallet with no paid
// sale on the books, and a wallet or an authorization holding served runs that
// did not settle) the order is reversed on the routes the server arms: the
// payment is settled at the SETTLE POINT, the moment the handler is about to
// make its first paid upstream call, and the run goes on only when the
// settlement succeeded. Nobody is refused by this: a buyer whose payment
// settles is served, exactly once, for exactly what the payment was signed for.
//
// THE SETTLE POINT. The handler's own checks run first, as they always did
// (the breaker consult, input validation, the model and size refusals, a cache
// hit): each ends the call before any payment is taken. The upstream helpers
// (fetchOpenRouter and the kits' direct upstream calls) await
// settleBeforeUpstream() as their first statement; for a request the server
// armed, the first such call settles the payment and every later one awaits
// the same outcome. A request that is not armed pays nothing here: the call is
// a property read. A handler that answers without reaching the point (a cache
// hit) is settled after its answer, as every call is today.
//
// WHAT CAN FOLLOW A SETTLEMENT. Only a failure of ours or of the upstream:
// the settled charge then rides the final response as its PAYMENT-RESPONSE
// receipt (success: true), and the server books it as owed on the refund
// ledger under the class SETTLE_FIRST_FAILED (server.js, the charged-failure
// and hang-up recorders). A buyer who leaves after the settlement is owed the
// same way; a hang-up ticket never forgives a charge already taken
// (src/hangup-settlement.js chargeCancelledForClientGone).
//
// The request's state is an own, non-enumerable property. An upstream helper
// that takes no request argument reads the armed request from the ambient
// reader the server registers (setSettleFirstAmbient: the request's own
// scope). The server disarms the request when its handler ends, so a timer
// or a shared read that inherited that scope can never settle a finished
// request. A process that registers no reader (one that serves no paywall)
// has no ambient request, and every settle point there returns at once.

import { refundAnswerStatus, REMITTED_ANSWER } from "./refund-status-word.js";

const STATE = Symbol("a402.settleFirst");
const FINAL = Symbol("a402.finalBeforeHandler");
let ambient = null;
/** The server: how a settle point finds the armed request of the call it runs in. */
export function setSettleFirstAmbient(fn) { ambient = typeof fn === "function" ? fn : null; }

/** The refund-ledger class of a charge settled before a run that then failed
 *  or was not delivered: the row's note starts with it. */
export const SETTLE_FIRST_FAILED = "settle-first-failed";
/** The note such a row carries: the class, then how the run ended. */
export function settleFirstFailedNote(status) {
  const st = Number(status);
  return `${SETTLE_FIRST_FAILED}: ${st === 499 ? "answer not delivered" : `answer http ${Number.isInteger(st) ? st : "?"}`}`;
}
/** Is this refund row a settle-first charge whose run failed? */
export function isSettleFirstFailedRefund(row) {
  return typeof row?.note === "string" && row.note.startsWith(SETTLE_FIRST_FAILED);
}

function stateOf(req) {
  return req && typeof req === "object" && Object.hasOwn(req, STATE) ? req[STATE] : null;
}

let paidAmbient = null;
/** The server: whether the call running now belongs to a request whose
 *  payment is final before its run (its settle point returned success, it is
 *  the resend of a payment settled first, or it was final before the handler). */
export function setPaidBeforeRunAmbient(fn) { paidAmbient = typeof fn === "function" ? fn : null; }
/** Mark a request's scope: its payment was final before its handler ran (a
 *  Tempo push transfer, on chain before the request arrived), so a refusal
 *  of our own making inside the run would be a charged failure. */
export function markFinalBeforeHandler(scope, req = null) {
  if (scope && typeof scope === "object") scope.finalBeforeHandler = true;
  if (req && typeof req === "object") { try { Object.defineProperty(req, FINAL, { value: true, enumerable: false, configurable: true }); } catch { /* the scope's mark stands */ } }
}
/** True when this request's payment was final before its handler ran. */
export function finalBeforeHandler(req) { return Boolean(req && typeof req === "object" && Object.hasOwn(req, FINAL) && req[FINAL] === true); }
/** What the server's reader answers from a request's scope: paid before its
 *  run when the payment is FINAL: it was final before the handler, it is the
 *  resend of a payment settled first, or its settle point returned success.
 *  A settlement still in flight is not a payment yet, and one that failed
 *  never was: a call running beside the settle point (a second leg of the
 *  same run) reads unpaid until the settlement succeeds. */
export function scopePaidBeforeRun(scope) {
  return !!scope && typeof scope === "object" && (scope.finalBeforeHandler === true || scope.settledFirstResend === true || settleFirstSucceeded(scope.settleFirstRequest));
}
/** True when the run this call belongs to is already paid for, so a refusal
 *  of our own making here would be a charged failure (src/tools/sec-rate.js
 *  never refuses such a read for its pace). False with no reader registered. */
export function paidBeforeRunHere() {
  if (!paidAmbient) return false;
  try { return paidAmbient() === true; } catch { return false; }
}

/** Arm a request: its payment is settled by `run()` at the settle point.
 *  `run` resolves once the payment settled and throws the refusal otherwise.
 *  `reason` is why the run settles first. Returns the state, or null when the
 *  request cannot carry one. */
export function armSettleFirst(req, { run, reason = null } = {}) {
  if (!req || typeof req !== "object" || typeof run !== "function") return null;
  const state = { armed: true, reason, run, promise: null, succeeded: false, failed: false, settled: null, refusal: null, holds: new Map() };
  try { Object.defineProperty(req, STATE, { value: state, enumerable: false, configurable: true }); } catch { return null; }
  return state;
}

/** The request can no longer start a settlement here (its handler ended). A
 *  settlement already started keeps its outcome. */
export function disarmSettleFirst(req) {
  const s = stateOf(req);
  if (!s) return;
  s.armed = false;
  // A unit the settle point held and no call used is given back.
  for (const name of [...s.holds.keys()]) giveBackHeldUnit(s, name);
}

/** Why this request was armed, or null when it was not. */
export function settleFirstReasonOf(req) { return stateOf(req)?.reason ?? null; }
/** True when this request was armed and its settle point was reached. */
export function settleFirstStarted(req) { return !!stateOf(req)?.promise; }
/** True only once this request's settle point returned success: false while
 *  the settlement is in flight and after it failed. */
export function settleFirstSucceeded(req) { return stateOf(req)?.succeeded === true; }
/** The settlement the run this call belongs to has in flight: a promise that
 *  ends when its outcome is known and never rejects, or null when the run has
 *  none (not armed, settle point not reached, or the outcome already known).
 *  A refusal of our own making is held until it ends: answered while the
 *  payment is still being taken, it would be a charged failure if the
 *  settlement then succeeds (src/tools/sec-rate.js waits on it). */
export function settleInFlightHere() {
  let r = null;
  if (ambient) { try { r = ambient(); } catch { r = null; } }
  const s = stateOf(r);
  if (!s || !s.promise || s.succeeded || s.failed) return null;
  return s.promise.then(() => {}, () => {});
}

/** True while the run this call belongs to is armed and has not reached its
 *  settle point: the server armed it from a verified payment, its handler is
 *  still running, and its first paid upstream call will settle that payment.
 *  False for every other run (never armed, the settle point reached, or the
 *  handler ended). A refusal of our own making answered to one leg of such a
 *  run would be a charged failure if another leg then settles, so the pace
 *  holds it (src/tools/sec-rate.js). False with no reader registered. */
export function settleArmedHere() {
  let r = null;
  if (ambient) { try { r = ambient(); } catch { r = null; } }
  const s = stateOf(r);
  return !!s && s.armed === true && !s.promise;
}

/** True while this request is armed and its settle point not reached: its
 *  next settleBeforeUpstream(req) takes the payment. */
export function settleFirstWaiting(req) { const s = stateOf(req); return !!s && s.armed === true && !s.promise; }

/** Record the settlement this request's settle point made. */
export function markSettledFirst(req, info) {
  const s = stateOf(req);
  if (s && info && typeof info === "object") s.settled = info;
}
/** The settlement made before this request's run (`{ result, requirements,
 *  paymentPayload, at }`), or null. Own state only: a polluted prototype must
 *  never make a request read as paid. */
export function settledFirstOf(req) { return stateOf(req)?.settled ?? null; }

/** Was this request's money taken at a settle point: its own run's, or the
 *  first run's when this is the resend? A refusal then is owed back, never
 *  "not charged" (src/not-charged.js). */
export function settledBeforeRun(req) { return Boolean(settledFirstOf(req) || settledFirstResendOf(req)); }

/**
 * Does the payment's own expiry still bound this request's run? The one
 * answer every reader of an expiry asks (src/evm-validity.js: the header's
 * validBefore, and a window presented from a payment's expiry; so the validity
 * guards, the run's ceiling, the report deadline and every handler's budget).
 * An expiry matters only while the settlement is still to come after the work:
 *   - money already taken: this request settled at its settle point, is the
 *     resend of a payment settled first, or carries a payment that was final
 *     before its handler: false;
 *   - an armed run whose settlement has not ended: false too, because its
 *     payment is settled before its first paid upstream call, and one that
 *     expired by then is refused there with no call made;
 *   - every other request, an armed run that settled nothing at its settle
 *     point included (it is settled after the handler): true.
 */
export function paymentExpiryBinds(req) {
  if (!req || typeof req !== "object") return true;
  if (Object.hasOwn(req, FINAL) || settledBeforeRun(req)) return false;
  const s = stateOf(req);
  return !(s && !s.succeeded && !s.failed && (s.armed || s.promise));
}

/**
 * THE SETTLE POINT. Awaited by an upstream helper before its paid call. For a
 * request that is not armed it returns undefined at once. For an armed one
 * the first call starts the settlement and every call awaits that one
 * outcome: it resolves when the payment settled, and rejects with the refusal
 * (isSettleFirstRefusal) when it did not, so no upstream call is made.
 */
export function settleBeforeUpstream(req = null) {
  let r = req;
  if (!r && ambient) { try { r = ambient(); } catch { r = null; } }
  const s = stateOf(r);
  if (!s) return undefined;
  if (s.promise) return s.promise;
  if (!s.armed) return undefined;
  s.promise = (async () => s.run())();
  // The refusal is read by the helper that awaits it; a second reader (a
  // later upstream call) reads the same one. Never an unhandled rejection.
  s.promise.then(() => { s.succeeded = true; }, (e) => { s.refusal = e; s.failed = true; });
  return s.promise;
}

/**
 * The settle point with one check of ours made first: for an armed request
 * whose settlement has not started, `refusal()` is called and, when it
 * returns an error (a daily usage ceiling already reached, say), that error
 * is thrown BEFORE any payment is taken, so a refusal of ours is never a
 * charge booked as owed. Any other request: exactly settleBeforeUpstream().
 */
export function settleBeforeUpstreamUnless(refusal, req = null) {
  let r = req;
  if (!r && ambient) { try { r = ambient(); } catch { r = null; } }
  const s = stateOf(r);
  if (s && s.armed && !s.promise && typeof refusal === "function") {
    let e = null;
    try { e = refusal(); } catch { e = null; }
    if (e) throw e;
  }
  return settleBeforeUpstream(r);
}

/**
 * The settle point with one unit of a daily usage ceiling TAKEN first, not
 * read. For an armed request whose settlement has not started, `take()` is
 * called: false (the ceiling is reached) throws `refusal()` BEFORE any payment
 * is taken. A unit taken is held by the request: the first call in its run
 * that would take a unit of `name` uses it instead (useHeldUnit), a payment
 * that does not settle gives it back (`release(takenAt)`), and so does the
 * handler's end with the unit unused (disarmSettleFirst). The check and the
 * take are one synchronous step, so runs that reach their settle points
 * together cannot all pass a check that leaves room for one, and settle a
 * charge whose call the ceiling then refuses. A take that throws holds
 * nothing and refuses nothing. Any other request: exactly settleBeforeUpstream().
 */
export function settleBeforeUpstreamHolding({ name, take, release, refusal }, req = null) {
  let r = req;
  if (!r && ambient) { try { r = ambient(); } catch { r = null; } }
  const s = stateOf(r);
  if (s && s.armed && !s.promise && typeof take === "function" && typeof name === "string" && !s.holds.has(name)) {
    let took = null;
    const takenAt = Date.now();
    try { took = take(); } catch { took = null; }
    if (took === false) throw (typeof refusal === "function" ? refusal() : new Error("usage limit reached"));
    if (took === true) s.holds.set(name, { release, takenAt });
    const p = settleBeforeUpstream(r);
    if (p && typeof p.then === "function") p.catch(() => giveBackHeldUnit(s, name));
    return p;
  }
  return settleBeforeUpstream(r);
}
function giveBackHeldUnit(s, name) {
  const h = s?.holds?.get(name);
  if (!h) return;
  s.holds.delete(name);
  try { if (typeof h.release === "function") h.release(h.takenAt); } catch { /* the count stays: never more than the ceiling */ }
}
/**
 * The unit of `name` the settle point of this call's request holds, used by
 * the caller about to take one: true when one was held (it is now spent, and
 * the caller takes no other); false otherwise. Reads the ambient request when
 * none is given.
 */
export function useHeldUnit(name, req = null) {
  let r = req;
  if (!r && ambient) { try { r = ambient(); } catch { r = null; } }
  const s = stateOf(r);
  if (!s || !s.holds.has(name)) return false;
  s.holds.delete(name);
  return true;
}

/** The error a settle point throws when the payment did not settle: `response`
 *  is the settle-failure answer to send (status, headers, body). */
export function settleFirstRefusal(response, message = "The payment did not settle, so the call was not run.") {
  // Always 402 as an error (a chain walker walks on 502/503/504 only, so no
  // fallback model is tried for a payment that did not settle); the answer
  // to send carries its own status.
  return Object.assign(new Error(message), { statusCode: 402, settleFirstRefused: true, response: response || null });
}
/** True for an error made by settleFirstRefusal(). */
export function isSettleFirstRefusal(err) {
  return !!err && typeof err === "object" && err.settleFirstRefused === true;
}
/** The refusal this request's settle point ended with, or null. A handler may
 *  wrap or replace the error it caught; the server reads it here. */
export function settleFirstRefusalOf(req) {
  const e = stateOf(req)?.refusal;
  return isSettleFirstRefusal(e) ? e : null;
}

// ---- a payment that cannot settle first (option A) ----------------------------
// An `upto` payment (its amount is named after the handler) or a Circle Gateway
// batched payment (settled off chain by its own client) cannot be settled
// before the run. While settle first applies to the wallet that sent one, on
// a route that settles first, the run is not started: the answer is the
// route's own 402 with the exact accepts listed first (server.js), nothing is
// charged, and the breaker counts nothing for it.
const EXACT_REQUIRED = Symbol("a402.exactRequired");
/** Mark this request as answered with a request for an exact payment. */
export function markExactRequired(req, kind) {
  try { if (req && typeof req === "object") Object.defineProperty(req, EXACT_REQUIRED, { value: String(kind || "other"), enumerable: false, configurable: true }); } catch { /* unmarked: counted as before */ }
}
/** The kind ("upto", "gateway") of payment this request was asked to replace, or null. */
export function exactRequiredOf(req) {
  return req && typeof req === "object" && Object.hasOwn(req, EXACT_REQUIRED) ? req[EXACT_REQUIRED] : null;
}

// ---- the same payment sent again after a failed settle-first run --------------
// A payment settled at its run's settle point whose run then failed is owed
// back (the refund ledger, class SETTLE_FIRST_FAILED). The SAME payment sent
// again to the same route with the same body is a paid call: it is run once
// more without asking for any settlement (the payment is already taken), and
// when it is served the debt is voided, so the buyer is served once and never
// both served and refunded (src/idempotency.js keeps the credit, server.js
// runs it). The request of such a resend carries this mark (own,
// non-enumerable): { tx, network, wire, held, note }.
//
// THE RESEND BOUND. One payment runs again at most SETTLE_FIRST_MAX_RESENDS
// times after its settle-first run failed: each resend is a run with no new
// payment, so one that is not served is counted like a run that did not
// settle (src/gateway-settle-breaker.js: toward settling the wallet's next
// runs first, and its upstream cost on the budget meter; never toward
// refusing the wallet). A further resend of that payment runs nothing and is
// charged nothing: it is answered with the debt's refund status (the debt
// stays owed and is repaid after on-chain proof), and a fresh payment makes
// the call. src/idempotency.js keeps the count with the payment's credit; a
// resend refused before anything ran (resendRanNothing) is not counted.
export const SETTLE_FIRST_MAX_RESENDS = 2;
const timesWord = (n) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
/**
 * The answer to a resend past the bound: nothing runs and nothing MORE is
 * charged. The payment was taken once (charged: true, as every settled-first
 * answer says); refundOwed until its refund is paid, and a paid refund is
 * said to be refunded. `status` is the debt's (owed, sending, paid; a row
 * held as blocked reads `held`, as the refund lookup names it, and one paid
 * to the state as unclaimed property reads `remitted`; anything else reads
 * as owed).
 */
export function resendSpentBody({ status, tx, baseUrl = "" } = {}) {
  const st = refundAnswerStatus(status);
  const where = st === "paid"
    ? "The payment was refunded to the paying wallet (refund.lookup shows the refund transaction)."
    : st === "held"
      ? "A refund of the payment is recorded and held for review; it has not been paid (refund.lookup shows where it stands)."
      : st === "remitted"
        ? `${REMITTED_ANSWER} (refund.lookup shows where it stands).`
        : "The payment is owed back to the paying wallet and is repaid after on-chain proof (refund.lookup shows where it stands).";
  return {
    error: "resend_limit_reached",
    charged: true,
    refundOwed: st !== "paid" && st !== "held" && st !== "remitted",
    resends: { max: SETTLE_FIRST_MAX_RESENDS },
    hint: `This payment already ran again ${timesWord(SETTLE_FIRST_MAX_RESENDS)} after its call failed, the most one payment runs again. Nothing ran and nothing more is charged. ${where} Request the resource again with a fresh payment.`,
    refund: { status: st, lookup: `${baseUrl}/api/refunds/lookup?tx=${encodeURIComponent(String(tx ?? ""))}` },
  };
}
const RESEND = Symbol("a402.settledFirstResend");
/** Mark a request as the resend of a payment already settled first. */
export function markSettledFirstResend(req, info) {
  if (!req || typeof req !== "object" || !info || typeof info !== "object") return false;
  try { Object.defineProperty(req, RESEND, { value: Object.freeze({ ...info }), enumerable: false, configurable: true }); return true; } catch { return false; }
}
/** The resend mark of this request, or null. Own state only. */
export function settledFirstResendOf(req) {
  return req && typeof req === "object" && Object.hasOwn(req, RESEND) ? req[RESEND] : null;
}
// A resend a limit of ours refused before anything ran: it is not one of the
// two reruns its payment has (src/idempotency.js gives the count back).
const RAN_NOTHING = new WeakSet();
export function markResendRanNothing(req) { if (settledFirstResendOf(req)) RAN_NOTHING.add(req); }
export const resendRanNothing = (req) => RAN_NOTHING.has(req);
// What a resend's response end did to its held debt (server.js
// settledFirstResend: the served renote, or the reopen), so a booking that
// reads the row after it (a stream our own limit cut: the undelivered part)
// waits for it. A promise of the note change's verdict.
const RESEND_ENDED = new WeakMap();
/** Record the promise of a resend's end-of-response note change. */
export function markResendEnded(req, done) {
  if (!req || typeof req !== "object") return false;
  RESEND_ENDED.set(req, Promise.resolve(done).then((v) => v === true, () => false));
  return true;
}
/** The promise markResendEnded recorded for this request, or null. */
export function resendEndedOf(req) {
  return req && typeof req === "object" ? RESEND_ENDED.get(req) ?? null : null;
}
/** The note a debt's hold carries while the same payment's resend runs
 *  (after the row's own note and before the attempt mark). */
export const SETTLE_FIRST_RESEND_HOLD = "resend of the same payment: running";
/** A void row held by such a resend: the row's note before the hold, or null. */
export function settleFirstResendHeldFrom(row) {
  const m = typeof row?.note === "string" ? /^(.*); resend of the same payment: running \[attempt [0-9a-f]{8}\]$/.exec(row.note) : null;
  return m && row.status === "void" && isSettleFirstFailedRefund({ note: m[1] }) ? m[1] : null;
}
