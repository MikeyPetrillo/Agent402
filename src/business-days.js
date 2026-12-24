// Business days, for every time we name in them (src/seller-ads-copy.js): the
// texts a seller reads, our own due dates and the mails all count them here.
// Monday to Friday, less the US federal holidays (5 U.S.C. 6103), in UTC. A
// holiday on a Sunday is kept on the Monday; one on a Saturday moves nothing,
// as banks keep it (federalreserve.gov/aboutthefed/k8.htm).

const DAY_MS = 86_400_000;
const key = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
/** The nth `weekday` (0 Sunday) of a month; n -1: the last. */
const nth = (y, m, weekday, n) => {
  if (n < 0) { const last = new Date(Date.UTC(y, m + 1, 0)); return key(y, m, last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7)); }
  return key(y, m, 1 + ((weekday - new Date(Date.UTC(y, m, 1)).getUTCDay() + 7) % 7) + (n - 1) * 7);
};
const fixed = (y, m, d) => key(y, m, new Date(Date.UTC(y, m, d)).getUTCDay() === 0 ? d + 1 : d);
const years = new Map();
/** The holidays of a year, as YYYY-MM-DD. */
export function federalHolidays(y) {
  if (!years.has(y)) {
    years.set(y, new Set([
      fixed(y, 0, 1), nth(y, 0, 1, 3), nth(y, 1, 1, 3), nth(y, 4, 1, -1), fixed(y, 5, 19), fixed(y, 6, 4),
      nth(y, 8, 1, 1), nth(y, 9, 1, 2), fixed(y, 10, 11), nth(y, 10, 4, 4), fixed(y, 11, 25),
    ]));
  }
  return years.get(y);
}
export function isBusinessDay(ms) {
  const d = new Date(ms), w = d.getUTCDay();
  return w !== 0 && w !== 6 && !federalHolidays(d.getUTCFullYear()).has(d.toISOString().slice(0, 10));
}
/** The same time of day, `n` business days after `ms`. */
export function addBusinessDays(ms, n) {
  let t = ms;
  for (let left = n; left > 0;) { t += DAY_MS; if (isBusinessDay(t)) left--; }
  return t;
}
/** What a business day is, as the terms say it. */
export const BUSINESS_DAYS_LINE = "Business days are Monday to Friday, except US federal holidays.";
