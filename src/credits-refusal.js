// A credits key that is real and cannot pay for this call right now (its
// balance or one of its limits is too low) may still be owed an answer it has
// already paid for: the same call sent again under its Idempotency-Key. The
// credits gate (src/credits.js) sets its refusal aside here instead of sending
// it, and the kept-answer store (src/idempotency.js), which runs before any
// handler, sends the kept answer or that refusal. Nothing runs on such a
// request either way, and it is never marked as paid.
const refusals = new WeakMap(); // request -> () => sends the refusal

/** The refusals a kept answer is looked up before: what is short is money, a
 *  rule the holder set refuses the call ("category_blocked", or
 *  "approval_required": the holder is asked only once no kept answer is found), or the key's
 *  balance was combined into another ("combined"), so a call it paid for just
 *  before still gives its answer to the same request. */
export const REPLAYABLE_REFUSALS = Object.freeze(["combined", "insufficient", "daily_cap", "over_call_limit", "over_daily_limit", "category_blocked", "approval_required"]);

/** Set `refuse` aside for a request that names an Idempotency-Key. False: send it now. */
export function setCreditsRefusalAside(req, reason, refuse) {
  const key = req?.headers?.["idempotency-key"];
  if (!REPLAYABLE_REFUSALS.includes(reason) || typeof key !== "string" || !key) return false;
  refusals.set(req, refuse);
  return true;
}
/** The refusal set aside for this request, or null. */
export const creditsRefusalOf = (req) => (req && typeof req === "object" ? refusals.get(req) : null) || null;
