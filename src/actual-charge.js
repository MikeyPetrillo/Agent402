// Settling only what a run spent, on the x402 `upto` scheme.
//
// A handler whose cost is known only after it ran (decide-execute: its budget
// is a ceiling and the outside sellers it buys from set what it spends) puts
// the amount on its result with setActualCharge. The route binder calls
// applyActualCharge before the body is sent: on an `upto` payment the
// settlement override names that amount, so the buyer is charged what was
// spent and never more than the ceiling they signed. An `exact` payment fixed
// its amount at the 402, so nothing is overridden there; the handler books
// the difference as a refund owed instead (see decide-kit's execute handler).
// With `credits: true` (image-describe) a prepaid-credits call is debited the
// named amount too: the credits gate reads X-Charged-Usd when the answer ends.
//
// The amount rides the paying request itself when the handler holds it as a
// route call (a step of another answer is handed no request, or runs inside
// runAsStep, and sets none), so no wrapper that copies the answer between the
// handler and the binder can drop it. It also rides the answer as a
// non-enumerable property (never in the buyer's JSON; every answer copier keeps
// it, src/answer-charges.js) for an in-process caller that reads it there. The
// binder removes both before anything else can fail.
import { paymentSchemeOf } from "./payer.js";
import { isRouteCall } from "./not-charged.js";

const REQ_KEY = "__actualChargeUsd";
const ON_CREDITS = "__actualChargeOnCredits";

export function setActualCharge(result, usd, req = null, { credits = false } = {}) {
  if (!result || typeof result !== "object" || !(Number(usd) >= 0)) return result;
  Object.defineProperty(result, "__actualChargeUsd", { value: Number(usd), enumerable: false, configurable: true, writable: true });
  if (isRouteCall(req)) {
    try {
      Object.defineProperty(req, REQ_KEY, { value: Number(usd), enumerable: false, configurable: true, writable: true });
      if (credits) Object.defineProperty(req, ON_CREDITS, { value: true, enumerable: false, configurable: true });
    } catch { /* a frozen request keeps the answer's copy */ }
  }
  return result;
}

/** The actual charge a run named (the request's copy first, then the
 *  answer's), with both removed; undefined when none was named. */
function takeActualCharge(result, req) {
  let usd;
  if (req && typeof req === "object" && typeof req[REQ_KEY] !== "undefined") { usd = req[REQ_KEY]; try { delete req[REQ_KEY]; } catch { /* frozen */ } }
  if (result && typeof result === "object" && typeof result.__actualChargeUsd !== "undefined") {
    if (typeof usd === "undefined") usd = result.__actualChargeUsd;
    try { delete result.__actualChargeUsd; } catch { /* frozen */ }
  }
  return usd;
}

// THE PART OF A PAYMENT A RUN KEEPS. An `exact` payment settles the whole
// quote, and a run that spent less books the rest as owed back on the same
// 200 (decide-execute's unspent budget): what the service keeps of that
// payment is the charge the run named, not the amount that settled. The run
// notes it on the paying request, where it stays for the life of the request
// (the binder takes only the settlement's copy above), and the rule that lets
// a covered router purchase leave a chain wallet's daily ceiling reads it
// (src/spend-paid-back.js): unspent budget on its way back to the buyer
// covers no purchase.
const KEPT_KEY = "__keptChargeUsd";

/** Note what a route call's run keeps of its payment, in USD. */
export function noteKeptCharge(req, usd) {
  if (!isRouteCall(req) || !(Number(usd) >= 0)) return;
  try { Object.defineProperty(req, KEPT_KEY, { value: Number(usd), enumerable: false, configurable: true, writable: true }); } catch { /* a frozen request names none */ }
}

/** What the run on this request said it keeps of its payment, or null when it named nothing. */
export function keptChargeUsdOf(req) {
  const usd = req && typeof req === "object" ? req[KEPT_KEY] : undefined;
  return typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/** True when this request's payment lets the server name the settled amount. */
export function chargesActualSpend(req) {
  try { return paymentSchemeOf(req) === "upto"; } catch { return false; }
}

/**
 * Apply a handler's actual charge to an `upto` settlement. Returns the amount
 * set, or null (not upto or a credits call that asked for it, no amount, headers already sent, nothing to lower).
 * The amount is never above the quote the buyer authorized and never under
 * the settlement floor ($0.001).
 */
export function applyActualCharge({ result, req, res, setOverrides, log = console.warn }) {
  const named = takeActualCharge(result, req);
  if (typeof named === "undefined") return null;
  const usd = Number(named);
  try {
    const credits = req?.creditsSettled === true && req[ON_CREDITS] === true;
    if ((!credits && !chargesActualSpend(req)) || res?.headersSent || typeof setOverrides !== "function") return null;
    const quoted = Number(credits ? req.creditsPriceUsd : req?.__meteredQuoteUsd);
    const ceiling = Number.isFinite(quoted) && quoted > 0 ? quoted : Infinity;
    const amount = Math.max(0.001, Math.min(usd, ceiling));
    if (!(amount < ceiling)) return null;
    const rounded = Math.ceil(amount * 1e6 - 1e-9) / 1e6;
    if (!credits) setOverrides(res, { amount: `$${rounded.toFixed(6)}` });
    res.setHeader("X-Charged-Usd", rounded.toFixed(6));
    return rounded;
  } catch (e) {
    log(`[actual-charge] not applied (${String(e?.message || e).slice(0, 120)}); settling at the quote`);
    return null;
  }
}
