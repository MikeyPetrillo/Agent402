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
/** True for a refund row of that class (its slug and its note's class). */
export function isLargeCrawlUnreadRefund(row) {
  return row?.slug === CRAWL_LARGE_SLUG && typeof row?.note === "string" && row.note.startsWith(`${LARGE_CRAWL_UNREAD}: `);
}
