// How long a buyer has to claim an owed Lightning refund. A Lightning payment
// names no payer, so its refund is sent only once the buyer claims it with an
// invoice (src/lightning-refunds.js). /terms states the window: a refund not
// claimed within it is held on our books as unclaimed (status "unclaimed" in
// src/refund-ledger.js) and handled under the unclaimed-property rules
// (src/refund-dormancy.js), never kept. The window ends the wait, not the
// right: a valid claim is accepted until the row is remitted. Leaf module.

/** Days an owed Lightning refund waits on its buyer's claim before it is held as unclaimed. */
export const LIGHTNING_CLAIM_DAYS = 90;
const DAY_MS = 86_400_000;

/** When (ms) the wait for a claim on a refund booked at `createdAt` ends. */
export function lightningClaimBy(createdAt) {
  const at = Number(createdAt);
  return Number.isFinite(at) && at > 0 ? at + LIGHTNING_CLAIM_DAYS * DAY_MS : null;
}
