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
// One named list, ISO 3166-2 codes. The decision is read only while
// CREDITS_CRYPTO offers the method at all (src/credits-sales.js
// creditsCheckoutMethodFields). The top-up mark is written whatever the
// switch reads, by a top-up that lands and by one that is refused and
// refunded, so a balance topped up while the method was off is still read
// once it is on. No answer to a buyer carries the mark, and the record a
// key is reduced to at the end of its retention drops it
// (reducedCreditRecord, src/credits.js).
import { cleanBuyerCountry, cleanBuyerRegion, saleLocationOf, billingLocationOf } from "./buyer-location.js";
import { stateOfUsZip } from "./us-zip-state.js";

export const CRYPTO_WITHHELD_REGIONS = Object.freeze(["US-NY"]);
const WITHHELD = new Set(CRYPTO_WITHHELD_REGIONS);
// A billing address can carry its state spelled out instead of the code.
const REGION_NAMES = Object.freeze({ "US-NY": Object.freeze(["NEW YORK", "NEW YORK STATE", "STATE OF NEW YORK"]) });
// US ZIP codes in a listed state whose three-digit prefix belongs to another
// state's range, so the prefix table (src/us-zip-state.js) reads them as that
// other state: 06390 is Fishers Island, New York, inside Connecticut's range.
const ZIP_REGIONS = Object.freeze({ "06390": "US-NY" });

/** Whether a region code ("US-NY") is one where the method is withheld. */
export const cryptoWithheldRegion = (region) => WITHHELD.has(cleanBuyerRegion(region) || "");

/**
 * The listed region a billing location ({ country, state, postal }, or a
 * Stripe address) is in, or null. Any one reading names it: the state's
 * code (typed with periods or spaces too, "N.Y."), the state spelled out, or
 * the state a US ZIP code is in (so a state typed one way and a ZIP in a
 * listed state still reads as that state).
 */
export function cryptoWithheldRegionOfBilling(billing) {
  if (!billing || typeof billing !== "object") return null;
  const byCode = billingLocationOf(billing).buyerRegion;
  if (cryptoWithheldRegion(byCode)) return byCode;
  const country = cleanBuyerCountry(billing.country);
  if (!country) return null;
  const name = typeof billing.state === "string" ? billing.state.trim().toUpperCase().replace(/[.,]/g, "").replace(/\s+/g, " ") : "";
  if (name) for (const code of CRYPTO_WITHHELD_REGIONS) if (code.startsWith(`${country}-`) && ((REGION_NAMES[code] || []).includes(name) || code === `${country}-${name.replace(/ /g, "")}`)) return code;
  if (country === "US") {
    const postal = billing.postal ?? billing.postal_code ?? null;
    // The same reading of a ZIP code as stateOfUsZip: five digits, with or without the +4.
    const zip5 = (/^(\d{5})(?:-?\d{4})?$/.exec(typeof postal === "string" ? postal.trim() : typeof postal === "number" ? String(postal).padStart(5, "0") : "") || [])[1] || "";
    const byZip = Object.hasOwn(ZIP_REGIONS, zip5) ? ZIP_REGIONS[zip5] : null;
    if (byZip && WITHHELD.has(byZip)) return byZip;
    const st = stateOfUsZip(postal);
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
