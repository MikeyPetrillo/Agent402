// Where the credits checkouts do not offer the stablecoin (USDC) method.
//
// The method list of a checkout is fixed when the server creates the session,
// before the buyer types a billing address, so the decision reads only what
// the server holds at that moment:
//   - the visitor's network location, from the CDN's region header on a
//     request the CDN carried (src/buyer-location.js saleLocationOf: read
//     only when req.viaCdn, never a header a client chose);
//   - the billing locations on record for the signed-in account: the one a
//     balance was bought with (its state, the state spelled out, or the
//     state its US ZIP code is in, src/us-zip-state.js), and the mark a
//     top-up billed in a listed region leaves on the balance it loaded
//     (`cryptoWithheld` on the key's record, src/credits.js topUp), since a
//     top-up's own billing location is kept nowhere else on the key.
// Any one of them naming a listed region withholds the method for that
// checkout, a new balance and a top-up alike. The card and every other method
// stay; nothing is refused, capped or delayed. A location that is unknown (no
// CDN header, no billing on record) withholds nothing: the checkout is the
// one every other buyer gets.
//
// One named list, ISO 3166-2 codes. It applies only while CREDITS_CRYPTO
// offers the method at all (src/credits-sales.js creditsCheckoutMethodFields).
import { cleanBuyerCountry, cleanBuyerRegion, saleLocationOf, billingLocationOf } from "./buyer-location.js";
import { stateOfUsZip } from "./us-zip-state.js";

export const CRYPTO_WITHHELD_REGIONS = Object.freeze(["US-NY"]);
const WITHHELD = new Set(CRYPTO_WITHHELD_REGIONS);
// A billing address can carry its state spelled out instead of the code.
const REGION_NAMES = Object.freeze({ "US-NY": Object.freeze(["NEW YORK", "NEW YORK STATE", "STATE OF NEW YORK"]) });

/** Whether a region code ("US-NY") is one where the method is withheld. */
export const cryptoWithheldRegion = (region) => WITHHELD.has(cleanBuyerRegion(region) || "");

/**
 * The listed region a billing location ({ country, state, postal }, or a
 * Stripe address) is in, or null. Any one reading names it: the state's
 * code, the state spelled out, or the state a US ZIP code is in (so a state
 * typed one way and a ZIP in a listed state still reads as that state).
 */
export function cryptoWithheldRegionOfBilling(billing) {
  if (!billing || typeof billing !== "object") return null;
  const byCode = billingLocationOf(billing).buyerRegion;
  if (cryptoWithheldRegion(byCode)) return byCode;
  const country = cleanBuyerCountry(billing.country);
  if (!country) return null;
  const name = typeof billing.state === "string" ? billing.state.trim().toUpperCase().replace(/[.,]/g, "").replace(/\s+/g, " ") : "";
  if (name) for (const code of CRYPTO_WITHHELD_REGIONS) if (code.startsWith(`${country}-`) && (REGION_NAMES[code] || []).includes(name)) return code;
  if (country === "US") {
    const st = stateOfUsZip(billing.postal ?? billing.postal_code ?? null);
    if (st && WITHHELD.has(`US-${st}`)) return `US-${st}`;
  }
  return null;
}

/**
 * Whether a checkout withholds the stablecoin method: `region` is the
 * visitor's proven region (or null), `billing` a billing location on record
 * ({ country, state, postal }, or null), `mark` the region a top-up left on a
 * balance's record (or null).
 */
export function cryptoWithheldFor({ region = null, billing = null, mark = null } = {}) {
  return cryptoWithheldRegion(region) || cryptoWithheldRegion(mark) || cryptoWithheldRegionOfBilling(billing) !== null;
}

/** The same decision for one balance's record: its own billing location and its top-up mark. */
export const cryptoWithheldForBalance = (rec) => Boolean(rec && typeof rec === "object") && cryptoWithheldFor({ billing: rec.billing, mark: rec.cryptoWithheld });

/** The same decision for the visitor a request came from (its network location only). */
export const cryptoWithheldForRequest = (req) => cryptoWithheldFor({ region: saleLocationOf(req).buyerRegion });
