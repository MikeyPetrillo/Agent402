// The one rule for whether a final answer is charged: its status is exactly
// 200. Every rail that decides a charge from the answer reads it here: the
// credits debit (src/credits.js), the MPP session hold (src/mpp-sessions.js),
// the Tempo pull broadcast (src/mpp-tempo.js), the card capture
// (src/mpp-stripe.js), the debt a charge already taken books when the answer
// is not chargeable (server.js), and x402, whose installed middleware settles
// any answer under 400: a beforeSettle hook (src/payments.js,
// registerChargeableAnswerSettleHook) cancels the settle of an answer from
// 201 to 399 (the middleware then answers its 402), so such an answer is
// charged on no rail.
//
// Why exactly 200 and not "under 400": every reader that books or keeps a
// paid answer keys on a final 200 (the idempotency store commits only a
// settled 200, the push transfer's debt is voided only on a served 200, the
// composite guard and the settle breaker count a 200 as the settled outcome,
// a session hold is kept only on a 200). Charging a 201-399 answer would
// charge an answer none of them records as served. No paid route answers
// one today; if one ever does, it is never charged unrecorded.
// scripts/test-chargeable-answer.js holds every reader to this module.

/** The one chargeable status. */
export const CHARGEABLE_STATUS = 200;

/** True when a final answer with this status is charged. */
export function isChargeableAnswer(status) {
  return Number(status) === CHARGEABLE_STATUS;
}
