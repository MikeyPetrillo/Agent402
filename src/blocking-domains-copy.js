// What /privacy says about the blocking-domains record (src/blocking-domains.js),
// read from its switch: while BLOCKING_DOMAINS=on the page carries the item
// below and prints the later of its own date and BLOCKING_DOMAINS_TERMS_DATE;
// unset, every function here returns the empty string (or the page as it is)
// and no page names the record.
import { blockingDomainsEnabled, minCallers, BLOCKING_DOMAINS_WINDOW_DAYS } from "./blocking-domains.js";

export const BLOCKING_DOMAINS_TERMS_DATE = "2026-12-11";

/** The /privacy item under "What we process, and why". */
export function blockingDomainsPrivacyItem(env = process.env) {
  if (!blockingDomainsEnabled(env)) return "";
  const n = minCallers(env);
  return `  <li><b>Domains where a page blocks our tools.</b> When one of our page-reading tools reports that a page refused it (an HTTP 401 or 403, a bot check, or the domain's robots.txt), we keep that page's registrable domain, the reason and the first and last day it happened, never the page's path or query or the request; only a caller with a settled paid call on record (a wallet that has settled a payment here, or a credits key that has spent) is counted; to count how many separate callers met the same block we keep, until ${n} have, a one-way salted digest of the caller's payer or credits key, which cannot be reversed, is never published and is deleted when the count is reached or the ${BLOCKING_DOMAINS_WINDOW_DAYS}-day salt rotates; a domain is published at /api/blocking-domains once at least ${n} separate such callers have met its block, as a domain where a page refused our tools, and is deleted ${BLOCKING_DOMAINS_WINDOW_DAYS} days after its last block.</li>
`;
}

const DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
/** A rendered /privacy: while the record is on, its "last updated" date is the later of its own and BLOCKING_DOMAINS_TERMS_DATE (never a date after today). */
export function withBlockingDomainsDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!blockingDomainsEnabled(env)) return String(html);
  return String(html).replace(DATE_LINE, (m, own) => `last updated ${BLOCKING_DOMAINS_TERMS_DATE > own && BLOCKING_DOMAINS_TERMS_DATE <= today ? BLOCKING_DOMAINS_TERMS_DATE : own}.`);
}
