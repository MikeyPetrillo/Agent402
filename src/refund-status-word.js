// The one word a refund row's status is shown as, wherever an answer names it.
//
// The refund ledger keeps a row held as blocked property as `blocked`; every
// public reader (the refund lookup, a refused resend's `refund.status`, the
// settle-first resend limit) names it `held`. The lookup, which is handed the
// whole row, also names `held` the one class of owed row that is held for a
// person's review (publicRefundStatusOf). An answer that refuses a
// refunded payment shows `owed`, `sending`, `paid`, `held` or `remitted` (an
// owed amount reported and paid to the state's unclaimed property program),
// and reads any other status as `owed`, so it never says less than the
// lookup it links to.
// scripts/test-refund-status-word.js fails a reader that maps the words on
// its own.
import { isHostedService } from "./operator-identity.js";

/** A row status as the refund lookup names it: `blocked` reads `held`. */
export function publicRefundStatus(status) {
  // A Lightning refund past its claim window (`unclaimed`) is still owed on
  // our books (held as unclaimed property), so every public reader reads owed;
  // the Lightning claim route says unclaimed where the buyer claims.
  return status === "blocked" ? "held" : status === "unclaimed" ? "owed" : status;
}

/** The ledger reason (`hangupReason`) of the one class of debt that is booked
 *  as `owed` and yet promised to nobody until a person has reviewed it: a
 *  kept answer lost before its window ended (KEPT_LOST_REASON in
 *  src/idempotency-files.js; scripts/test-refund-lookup.js holds the two
 *  equal). Its first send may have reached the buyer, so its 409 says
 *  "recorded and held for review, and has not been paid" and no more. */
export const REVIEW_HELD_REASON = "kept answer lost";

/**
 * A ROW as the refund lookup names it. As publicRefundStatus, and a row of
 * the class above reads `held` while it is `owed`, so the lookup says no more
 * than the 409 that booked it (`owed` reads "sent to the paying wallet").
 *
 * Only the public word changes. The row stays `owed` on the ledger: the
 * operator's owed list shows it, the refunds-owed alarm counts it, and the
 * refund run holds it by its note until a reviewer includes review holds
 * (scripts/refund-run.js isReviewHold). It is NOT stored as `blocked`: that
 * status is blocked property (a payee on a sanctions list), which is never
 * sent. Read from the row's class, never its note: once the refund run has
 * claimed it the word is `sending`, then `paid`, or `void` when the answer
 * was served after all.
 */
export function publicRefundStatusOf(row) {
  if (row && row.status === "owed" && row.hangupReason === REVIEW_HELD_REASON) return "held";
  return publicRefundStatus(row?.status);
}

const ANSWER_WORDS = new Set(["owed", "sending", "paid", "held", "remitted"]);

/** The `refund.status` a refused payment's answer carries: owed, sending,
 *  paid, held or remitted, anything else owed. */
export function refundAnswerStatus(status) {
  const w = publicRefundStatus(status);
  return ANSWER_WORDS.has(w) ? w : "owed";
}

/** The sentence every refused payment's answer gives for a `remitted` row:
 *  the amount is no longer ours to pay; the state program holds it. */
export const REMITTED_ANSWER = `Its refund went unclaimed for three years and was reported and paid to ${isHostedService() ? "the North Carolina" : "a state's"} unclaimed property program, where the owner can claim it; it is no longer paid by us.`;

// The row an answer leads with: the one furthest from repaid, so a
// transaction with a debt still owed never reads as settled.
export const REFUND_LEAD_ORDER = Object.freeze(["owed", "sending", "blocked", "remitted", "paid", "void"]);
/** Every status a lookup answer can carry for a recorded refund, as the
 *  answer names it (`none` aside): the list every published surface gives
 *  (the FAQ, /openapi.json, /llms-full.txt). */
export const PUBLIC_REFUND_STATUSES = Object.freeze(REFUND_LEAD_ORDER.map(publicRefundStatus));
