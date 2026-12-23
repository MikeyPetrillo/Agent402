// Whether a call's final outcome lets what it paid outside sellers leave the
// chain wallet's daily ceiling (src/external-spend-guard.js spendPaidBack; off
// unless SOR_WALLET_DAILY_PAID_BACK=on).
//
// A spend leaves the ceiling only for a payment the service keeps. One rule,
// read once per call in the settlement-outcome hook (src/server.js), and every
// branch that does not hold leaves the spend counted:
//   - the answer is a 200 written in full to a buyer who was still there
//     (`outcome.via` is "finish"). A buyer gone before the first byte is
//     charged all the same on a route that buys from an outside seller (no
//     forgiveness ticket) and the charge is booked as owed back; a body cut
//     part way stays counted too;
//   - no charge of this call is booked as owed (the hang-up recorder's mark),
//     and the connector that replayed it had not stopped waiting;
//   - the payment settled on a chain: settle evidence (paidAndSettled), never
//     a handler's success. A credits debit stays counted until a rule covers a
//     balance loaded free or at a discount, as does a card charged for the one
//     call, a proof-of-work or trial call and a first-call allowance;
//   - the payer is not this service: a call of our own (a signed probe, one of
//     our wallets) moves money between our own accounts.
// THE AMOUNT THAT COVERS is the part of the payment the service keeps, never
// more than what settled. A decide-execute run settles its whole budget on an
// `exact` payment and books the unspent rest as owed back on the same 200, a
// debt the hang-up recorder never sees: the run names what it keeps
// (keptChargeUsdOf, src/actual-charge.js) and only that part covers a
// purchase. A call whose run names nothing keeps all that settled.
// A charge booked as owed AFTER this ran (the connector stopped waiting for an
// answer already written) puts the spend back: owedBackSpends below, called
// where the debt is booked.

import { paidAndSettled } from "./paid-quote-trust.js";
import { paidBackOn, spendPaidBack, spendOwedBack } from "./external-spend-guard.js";
import { keptChargeUsdOf } from "./actual-charge.js";

const header = (res, name) => { try { return String(res?.getHeader?.(name) ?? ""); } catch { return ""; } };

/**
 * Clear this call's spends from the ceiling when its outcome shows a kept
 * payment that covers them. Returns whether the guard was asked.
 *
 * @param {object} req      the request (`__externalSpends`: the guard's handles)
 * @param {object} res      the final response
 * @param {{via?: string, forgiven?: boolean, allowance?: boolean}} outcome  from onSettleOutcome
 * @param {object} o
 * @param {boolean} o.freeMode       FREE_MODE: nothing is paid
 * @param {string|null} o.settleReceipt  the x402 settle receipt header, when there is one
 * @param {boolean} o.ours           the caller is this service (probe or own wallet)
 * @param {boolean} o.cut            the connector's replay of this call stopped waiting
 * @param {() => number} o.paidUsd   what the buyer's payment settled for, read only when everything else holds;
 *                                   a run that named what it keeps of it (keptChargeUsdOf) covers with that part
 */
export function callSpendsPaidBack(req, res, outcome, { freeMode = false, settleReceipt = null, ours = false, cut = false, paidUsd } = {}) {
  const handles = req?.__externalSpends;
  if (!Array.isArray(handles) || !handles.length || !paidBackOn()) return false;
  if (freeMode || res?.statusCode !== 200) return false;
  if (outcome?.via !== "finish" || outcome.forgiven === true || outcome.allowance === true) return false;
  if (cut || ours) return false;
  if (req.__a402HangupDebt) return false;
  if (req.creditsSettled === true || req.creditsStarter === true || req.stripeSettled === true) return false;
  if (header(res, "X-Pow-Accepted") === "true" || header(res, "X-Trial-Accepted") === "true") return false;
  if (!paidAndSettled(req, res, { settleReceipt })) return false;
  const settled = typeof paidUsd === "function" ? Number(paidUsd()) : NaN;
  if (!Number.isFinite(settled) || settled <= 0) return false;
  const kept = keptChargeUsdOf(req);
  const usd = kept === null ? settled : Math.min(settled, kept);
  if (!(usd > 0)) return false;
  spendPaidBack(handles, usd);
  return true;
}

/** This call's charge is booked as owed back: its spends count, cleared or not. */
export function owedBackSpends(req) {
  const handles = req?.__externalSpends;
  if (!Array.isArray(handles) || !handles.length) return false;
  return spendOwedBack(handles);
}
