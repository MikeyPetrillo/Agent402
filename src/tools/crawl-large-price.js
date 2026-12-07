// The large site crawl's price and bounds, in a module with no imports so the
// human-run refund job (scripts/refund-run.js) reads the same figures the
// tool quotes: its per-class refund cap is the crawl's largest quote.

/** The price of one page, in USD. */
export const PER_PAGE_USD = 0.002;
/** The fewest and most pages one call may quote. */
export const MIN_PAGES = 10;
export const MAX_PAGES = 500;
/** The largest quote a call can carry: MAX_PAGES at the page price. */
export const CRAWL_LARGE_MAX_QUOTE_USD = Math.round(MAX_PAGES * PER_PAGE_USD * 1e6) / 1e6;
/** The tool's slug. */
export const CRAWL_LARGE_SLUG = "site-crawl-large";
/** The note class of a refund row for pages an exact payment paid for and the
 *  crawl never requested; owed and repaid like every other owed row. */
export const LARGE_CRAWL_UNREAD = "site-crawl-large-unread";
/** The key suffix of the one remainder row a settlement can get: the larger
 *  debt's rest when the settlement's first row was already paid out. The
 *  refund pays this key once; the proof reads the settlement it names. */
export const CRAWL_REMAINDER_SUFFIX = "#undelivered";
/** The settlement transaction a crawl remainder row names, or null for any other row. */
export function crawlRemainderBaseOf(row) {
  const ev = String(row?.evidence || "");
  return row?.slug === CRAWL_LARGE_SLUG && ev.endsWith(CRAWL_REMAINDER_SUFFIX) && ev.length > CRAWL_REMAINDER_SUFFIX.length ? ev.slice(0, -CRAWL_REMAINDER_SUFFIX.length) : null;
}
/** The key suffix of a settlement's unread-pages row: the pages an exact
 *  payment paid for and the crawl never requested, booked apart from any
 *  debt for the whole charge (an answer lost or left unread), so a resend
 *  that serves the stored answer voids only that debt, never this one. At most
 *  one a settlement; its proof reads the settlement it names. */
export const CRAWL_UNREAD_SUFFIX = "#unread";
/** The settlement transaction a crawl unread-pages row names, or null for any other row. */
export function crawlUnreadBaseOf(row) {
  const ev = String(row?.evidence || "");
  return row?.slug === CRAWL_LARGE_SLUG && ev.endsWith(CRAWL_UNREAD_SUFFIX) && ev.length > CRAWL_UNREAD_SUFFIX.length ? ev.slice(0, -CRAWL_UNREAD_SUFFIX.length) : null;
}
/** The settlement a crawl row keyed under a suffix proves on chain (a
 *  remainder or an unread-pages row), or null for any other row. */
export function crawlProofBaseOf(row) {
  return crawlRemainderBaseOf(row) ?? crawlUnreadBaseOf(row);
}
/** True for a refund row of that class (its slug and its note's class). */
export function isLargeCrawlUnreadRefund(row) {
  return row?.slug === CRAWL_LARGE_SLUG && typeof row?.note === "string" && row.note.startsWith(`${LARGE_CRAWL_UNREAD}: `);
}
