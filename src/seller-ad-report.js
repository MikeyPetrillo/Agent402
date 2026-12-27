// What a seller ad's counts come to (src/seller-ads.js keeps them, src/seller-ads-copy.js
// says them): the open rate and the best day. No imports: the page texts read it
// without loading the store.
/** Fewer showings than this say nothing of a rate. */
export const OPEN_RATE_MIN_SHOWN = 100;
/** Opened per hundred shown, to two decimals, or null while too few were shown. Opens from the list of running ads are left out: its showings are not counted. It can pass 100: a link can be opened more than once. */
export const openRateOf = ({ shown, opened, openedFrom }) => (shown >= OPEN_RATE_MIN_SHOWN ? Math.round(((opened - (openedFrom?.list || 0)) / shown) * 10_000) / 100 : null);
/** The day that did best: the most opens, then the most showings, then the first. Null when nothing was shown. */
export function bestDayOf(days) {
  const [day, n] = Object.entries(days || {}).sort(([a, x], [b, y]) => y.opened - x.opened || y.shown - x.shown || a.localeCompare(b))[0] || [];
  return n && n.shown + n.opened > 0 ? { day, ...n } : null;
}
