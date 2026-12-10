// A sponsored first call on a rail that charges after the handler (a Tempo
// pull credential, a credits key): the rail asks here at the point where it
// would broadcast or debit, beside its gateway-cache-hit branch, and takes
// nothing when this answers true. The grant is the one src/sponsored-listing.js
// holds on the request (the first-call allowance's state, kind "sponsored",
// `waive` set); a 200 turns it served, so every reader that skips an allowance
// grant (the sale booking, the idempotency cache, the settle outcome) skips it.
// Imports only the allowance state.
import { allowanceOf } from "./allowance-state.js";

export const OFFER_HEADER = "X-Agent402-Offer";
export const OFFER_HEADER_VALUE = "sponsored-first-call";

/** True when this request's charge is waived: a held sponsored first call on
 *  a waiving rail whose answer is a 200. Marks it served the first time. */
export function chargeWaived(req) {
  const a = allowanceOf(req);
  if (!a || a.kind !== "sponsored" || a.waive !== true) return false;
  if (a.state === "claimed" && req?.res?.statusCode === 200) {
    a.state = "served";
    try { req.res.setHeader("X-Agent402-Allowance", "first-call"); req.res.setHeader(OFFER_HEADER, OFFER_HEADER_VALUE); } catch { /* headers out: the body field says so */ }
  }
  return a.state === "served";
}
