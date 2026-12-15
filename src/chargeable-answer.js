// The one rule for whether a final answer is charged: a success, any status
// from 200 to 399. It is the rule the installed x402 middleware settles by
// (@x402/express settles every handler answer under 400 and cancels the rest),
// so every other rail that decides a charge from the answer reads it here and
// charges the same answers: the credits debit (src/credits.js), the Tempo
// pull broadcast (src/mpp-tempo.js), the card capture (src/mpp-stripe.js) and
// the debt a charge already taken books when the answer is an error
// (server.js).
//
// One rail keeps a narrower rule: an MPP session hold (src/mpp-sessions.js) is
// kept only on a final 200 (isBookedAnswer). A kept session call is booked as
// a sale only by the server's sale booking, which reads a final 200, and it
// carries no settle receipt from which a debt could be booked; a session call
// kept on a 3xx would be a charge no book reads. Any other answer gives the
// hold back to the channel, so the buyer is never charged for an unbooked
// answer.
//
// Why not "exactly 200": x402 settles any success, so a rail that read only
// 200 would serve free whatever success x402 charges (a credits hold was left
// to the abandoned-hold sweep, a session hold was credited back). No paid
// route answers another success today: the dispatcher answers 200, the
// conditional and range headers are removed before any gate
// (src/full-answer.js), and the async front's 202 comes before every gate.
// The rule keeps every rail charging the answers x402 charges if that ever
// changes, in the direction that never serves a paid success free.
//
// The readers that BOOK or KEEP a served answer (the idempotency store, the
// receipt signer, the composite guard's settled outcome) still key on a 200:
// they record, they do not charge. A request answered before any gate (the
// async front's 202, a CORS preflight's 204) never reaches this rule.
// scripts/test-chargeable-answer.js holds every reader to this module.

/** The least and the first status past the chargeable range. */
export const CHARGEABLE_MIN = 200;
export const CHARGEABLE_END = 400;

/** The one status the sale booking (server.js, on the settle outcome) books
 *  as a sale. */
export const BOOKED_STATUS = 200;

/** True when a final answer with this status is booked as a sale: exactly
 *  200. The MPP session hold is kept on it only (see above). */
export function isBookedAnswer(status) {
  return Number(status) === BOOKED_STATUS;
}

/** True when a final answer with this status is charged. */
export function isChargeableAnswer(status) {
  const s = Number(status);
  return Number.isInteger(s) && s >= CHARGEABLE_MIN && s < CHARGEABLE_END;
}

/** How public copy names a charged answer, on every rail: a rail that charges
 *  fewer answers than this module's range (exactly 200) is still described
 *  truly by it, and no surface promises "only on a 200" that x402 does not keep. */
export const SUCCESS_ANSWER = "a successful answer";
