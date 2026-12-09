// The one sentence family about calls paid before they run (src/settle-first.js),
// the exception to "a failed call is not charged on x402" (CLAUDE.md,
// "x402 settlement ordering"). Every copy surface that says a failed call is
// not charged (scoped to x402 or not) carries one of these after the claim,
// which keeps its own scoped wording: by interpolation in a module, word for
// word in markdown (scripts/test-copy-absolutes.js finds the claims and checks).
//
// A served surface prints the sentence only while runs can settle first:
// GATEWAY_SETTLE_FIRST=off (no run settles first, src/gateway-settle-breaker.js
// settleFirstEnabled) makes both exports empty, read once at import like the
// other switches. No module under src/ types the words itself.

/** The days within which an owed refund is reviewed: the promise the sentences
 *  make. The refundsOwed word on /api/gateway-status reads overdue before it
 *  passes (src/refunds-owed-word.js OWED_REFUND_OVERDUE_DAYS). */
export const OWED_REFUND_REVIEW_DAYS = 7;
const REVIEW_PROMISE = `An owed refund is reviewed within ${OWED_REFUND_REVIEW_DAYS} days.`;
/** The approved words, whatever the switch (the guard and the markdown copies read these). */
export const FAILED_CALL_TEXT = `Some calls are paid before they run. If one fails, send the same payment again to retry it free, or it is owed and refunded after review. ${REVIEW_PROMISE}`;
export const SETTLE_FIRST_TEXT = `Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. ${REVIEW_PROMISE}`;
/** The short form as the dated 2026-11-22 changelog entry prints it, frozen:
 *  a history line keeps the words it was written with whatever the live
 *  sentences become (src/changelog.js shows it under its own switch). */
export const SETTLE_FIRST_HISTORY_2026_11_22 = "some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.";
/** The words every member of the family shares (what the guard reads for). */
export const SETTLE_FIRST_MARK = "paid before they run";

/** GATEWAY_SETTLE_FIRST=off turns settle-first off; anything else leaves it on. */
export function settleFirstCopyOn(env = process.env) { return String(env.GATEWAY_SETTLE_FIRST || "").trim().toLowerCase() !== "off"; }
const ON = settleFirstCopyOn();

/** The full sentence, where a page states the rule itself ("" when settle-first is off). */
export const FAILED_CALL_SENTENCE = ON ? FAILED_CALL_TEXT : "";
/** The short form, beside a claim worded another way ("" when settle-first is off). */
export const SETTLE_FIRST_SENTENCE = ON ? SETTLE_FIRST_TEXT : "";

/** " " + the short form on a route that may settle first (`def.settlesFirst`,
 *  which server.js sets from the settle-first slugs), "" otherwise: appended
 *  after a per-route sentence that says the payment settles only on the answer. */
export function settleFirstClause(def) {
  return def && def.settlesFirst === true && SETTLE_FIRST_SENTENCE ? ` ${SETTLE_FIRST_SENTENCE}` : "";
}
