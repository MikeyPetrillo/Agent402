// Where the credits checkouts do not offer the stablecoin (USDC) method.
//
// The method list of a checkout is fixed when the server creates the session,
// before the buyer types a billing address, so the decision reads only what
// the server holds at that moment:
//   - the visitor's network location, from the CDN's region header on a
//     request the CDN carried (src/buyer-location.js saleLocationOf: read
//     only when req.viaCdn, never a header a client chose);
//   - for a top-up, the billing location on the balance's own record (its
//     state, or the state its US ZIP code is in, src/us-zip-state.js).
// Either one naming a listed region withholds the method for that checkout.
// The card and every other method stay; nothing is refused, capped or
// delayed. A location that is unknown (no CDN header, no billing on record)
// withholds nothing: the checkout is the one every other buyer gets.
//
// One named list, ISO 3166-2 codes. It applies only while CREDITS_CRYPTO
// offers the method at all (src/credits-sales.js creditsCheckoutMethodFields).
import { cleanBuyerRegion, saleLocationOf, billingLocationOf } from "./buyer-location.js";

export const CRYPTO_WITHHELD_REGIONS = Object.freeze(["US-NY"]);
const WITHHELD = new Set(CRYPTO_WITHHELD_REGIONS);

/** Whether a region code ("US-NY") is one where the method is withheld. */
export const cryptoWithheldRegion = (region) => WITHHELD.has(cleanBuyerRegion(region) || "");

/**
 * Whether a checkout withholds the stablecoin method: `region` is the
 * visitor's proven region (or null), `billing` a billing location on record
 * ({ country, state, postal }, or null).
 */
export function cryptoWithheldFor({ region = null, billing = null } = {}) {
  if (cryptoWithheldRegion(region)) return true;
  return billing && typeof billing === "object" ? cryptoWithheldRegion(billingLocationOf(billing).buyerRegion) : false;
}

/** The same decision for the visitor a request came from (its network location only). */
export const cryptoWithheldForRequest = (req) => cryptoWithheldFor({ region: saleLocationOf(req).buyerRegion });
