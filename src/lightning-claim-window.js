// How long a buyer has to claim an owed Lightning refund. A Lightning payment
// names no payer, so its refund is sent only once the buyer claims it with an
// invoice (src/lightning-refunds.js). /terms states the window: a refund not
// claimed within it is held on our books as unclaimed (status "unclaimed" in
// src/refund-ledger.js) and handled under the unclaimed-property rules
// (src/refund-dormancy.js), never kept. Leaf module: no imports.

/** Days a buyer has to claim an owed Lightning refund, from when it is booked. */
export const LIGHTNING_CLAIM_DAYS = 90;
const DAY_MS = 86_400_000;

/** The last moment (ms) a refund booked at `createdAt` may be claimed. */
export function lightningClaimBy(createdAt) {
  const at = Number(createdAt);
  return Number.isFinite(at) && at > 0 ? at + LIGHTNING_CLAIM_DAYS * DAY_MS : null;
}
