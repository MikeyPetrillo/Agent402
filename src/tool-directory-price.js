// What the tool directory knows of one row's price, as one number: 0 for a
// route the seller marks free or prices at exactly zero, the dollar figure
// when it is above zero, null when no price is held (priceKnown false, or no
// figure at all). The page's price cell
// (src/index-tools-page.js priceLabel), the directory's price filter and its
// price sort (src/x402-index.js, src/index-listings-pg.js) all read it, so a
// row filtered as free is the row labeled free. No imports.
const FIGURE = /\d+(?:\.\d+)?(?:e-?\d+)?/i;
export function directoryPriceOf(t) {
  if (!t || typeof t !== "object") return null;
  if (t.freeObserved === true || t.paid === false) return 0;
  // A row whose price could not be read carries priceUsd 0 with priceKnown
  // false (src/x402-index.js priceKnownProjection): that 0 is no price.
  if (t.priceKnown === false) return null;
  const raw = t.priceUsd ?? t.price;
  let n = null;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string") { const m = FIGURE.exec(raw); n = m ? Number(m[0]) : null; }
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}
/** The price filter's values and the sort's. Anything else reads as none. */
export const DIRECTORY_PRICE_FILTERS = Object.freeze(["free", "paid", "unknown"]);
export const DIRECTORY_SORTS = Object.freeze(["price-asc", "price-desc"]);
export const directoryPriceFilter = (v) => { const s = String(v || "").trim().toLowerCase(); return DIRECTORY_PRICE_FILTERS.includes(s) ? s : ""; };
export const directorySort = (v) => { const s = String(v || "").trim().toLowerCase(); return DIRECTORY_SORTS.includes(s) ? s : ""; };
/** Does a row pass the price filter? */
export function priceFilterKeeps(filter, t) {
  if (!filter) return true;
  const p = directoryPriceOf(t);
  return filter === "free" ? p === 0 : filter === "paid" ? p > 0 : p === null;
}
/** Rows in price order, a row with no price last either way; ties keep the directory's order. */
export function sortByPrice(rows, sort) {
  if (!DIRECTORY_SORTS.includes(sort)) return rows;
  const keyed = rows.map((t, i) => [directoryPriceOf(t), i, t]);
  const dir = sort === "price-desc" ? -1 : 1;
  keyed.sort((a, b) => (a[0] === null ? (b[0] === null ? a[1] - b[1] : 1) : b[0] === null ? -1 : (a[0] - b[0]) * dir || a[1] - b[1]));
  return keyed.map((k) => k[2]);
}
