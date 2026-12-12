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
/** THE UNREAD SHARE (a narrow named list). A tool here that answers a
 *  partial result books the share it paid for and did not read as owed to the
 *  paying wallet, by the large crawl's own rule: one `<tx>#unread` row a
 *  settlement beside any whole-charge debt of it (src/refund-ledger.js), its
 *  proof the settlement it names (scripts/refund-run.js). Slug -> the note
 *  class its rows carry. src/unread-share.js books them; every other slug's
 *  debts land exactly as before. */
export const UNREAD_SHARE_CLASSES = Object.freeze({
  [CRAWL_LARGE_SLUG]: LARGE_CRAWL_UNREAD,
  "funding-screener": "funding-screener-unread",
  "onchain-sql": "onchain-sql-unread",
  "onchain-sql-v2": "onchain-sql-v2-unread",
});
/** Whether a slug books its unread share under `<tx>#unread`. */
export function isUnreadShareSlug(slug) { return typeof slug === "string" && Object.hasOwn(UNREAD_SHARE_CLASSES, slug); }
/** The note class of a slug's unread-share rows, or null. */
export function unreadClassOf(slug) { return isUnreadShareSlug(slug) ? UNREAD_SHARE_CLASSES[slug] : null; }
/** The key suffix of the one remainder row a settlement can get: the larger
 *  debt's rest when the settlement's first row was already paid out. The
 *  refund pays this key once; the proof reads the settlement it names. */
export const CRAWL_REMAINDER_SUFFIX = "#undelivered";
/** The settlement transaction a crawl remainder row names, or null for any other row. */
export function crawlRemainderBaseOf(row) {
  const ev = String(row?.evidence || "");
  return isUnreadShareSlug(row?.slug) && ev.endsWith(CRAWL_REMAINDER_SUFFIX) && ev.length > CRAWL_REMAINDER_SUFFIX.length ? ev.slice(0, -CRAWL_REMAINDER_SUFFIX.length) : null;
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
  return isUnreadShareSlug(row?.slug) && ev.endsWith(CRAWL_UNREAD_SUFFIX) && ev.length > CRAWL_UNREAD_SUFFIX.length ? ev.slice(0, -CRAWL_UNREAD_SUFFIX.length) : null;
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
