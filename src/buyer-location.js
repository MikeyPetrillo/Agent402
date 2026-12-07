// The buyer's country and first-level region a sale keeps, for tax records
// (the sales ledger's buyer_country and buyer_region columns).
//
// A wallet sale: only Cloudflare's own headers, and only on a request the CDN
// resolver proved came through Cloudflare (req.viaCdn, src/cdn-client-ip.js).
// From any other peer the headers are the client's own words and are never
// read, so the ledger never stores a location a caller chose.
//   - CF-IPCountry: ISO 3166-1 alpha-2 (XX unknown and T1 Tor are not a
//     country and are not kept).
//   - cf-region-code: the subdivision part ("NC"), sent only while the zone's
//     visitor location headers are on; kept as the ISO 3166-2 code ("US-NC").
// A header that arrived twice, joined or malformed proves nothing and is not
// kept. No city, postal code, coordinate or IP is ever read here.
//
// A card or credits sale: the billing location the checkout collected (the
// country, and the state its US ZIP code is in, src/us-zip-state.js), which
// is the better evidence for those rails.
//
// Private: no public reader selects the columns; the operator's tax reports
// read them (src/nc-sales-tax.js).

import { billingStateOf } from "./us-zip-state.js";

const COUNTRY_RE = /^[A-Z]{2}$/;
const REGION_PART_RE = /^[A-Z0-9]{1,3}$/;
const REGION_RE = /^[A-Z]{2}-[A-Z0-9]{1,3}$/;
const NOT_A_COUNTRY = new Set(["XX", "T1"]);

/** A country code safe to store (ISO 3166-1 alpha-2, upper case), else null. */
export const cleanBuyerCountry = (v) => {
  const s = typeof v === "string" ? v.trim().toUpperCase() : "";
  return COUNTRY_RE.test(s) && !NOT_A_COUNTRY.has(s) ? s : null;
};
/** A region code safe to store (ISO 3166-2, "US-NC"), else null. */
export const cleanBuyerRegion = (v) => {
  const s = typeof v === "string" ? v.trim().toUpperCase() : "";
  return REGION_RE.test(s) ? s : null;
};

function oneValue(req, name) {
  const raw = req?.headers?.[name];
  if (typeof raw !== "string") return null; // absent, or repeated (an array)
  const s = raw.trim();
  if (!s || s.length > 8 || s.includes(",")) return null;
  return s.toUpperCase();
}

function regionOf(country, part) {
  if (!country || !part) return null;
  const p = part.startsWith(`${country}-`) ? part.slice(country.length + 1) : part;
  return REGION_PART_RE.test(p) ? cleanBuyerRegion(`${country}-${p}`) : null;
}

/**
 * { buyerCountry, buyerRegion } for a wallet sale made on `req`, each null
 * when unproven. Reads the location headers only when the request came
 * through the CDN (`trusted`, default req.viaCdn === true).
 */
export function saleLocationOf(req, { trusted = req?.viaCdn === true } = {}) {
  if (!trusted) return { buyerCountry: null, buyerRegion: null };
  const buyerCountry = cleanBuyerCountry(oneValue(req, "cf-ipcountry"));
  return { buyerCountry, buyerRegion: regionOf(buyerCountry, oneValue(req, "cf-region-code")) };
}

/** { buyerCountry, buyerRegion } from a billing location ({ country, state, postal } or a Stripe address). */
export function billingLocationOf(billing) {
  const buyerCountry = cleanBuyerCountry(billing?.country);
  return { buyerCountry, buyerRegion: regionOf(buyerCountry, buyerCountry ? billingStateOf({ ...billing, country: buyerCountry }) : null) };
}
