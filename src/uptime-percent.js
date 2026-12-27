// An uptime share as the pages print it (/status, the home page's proof row).
//
// "100%" says no check failed, so it is printed only when none did. A share
// under 100 is rounded as usual (three places from 99.9 up, two below) and
// then held under 100: 28,329 of 28,330 checks reads 99.996%, and a window so
// long that one failure rounds to 100 reads 99.999%.

/**
 * @param {number|null|undefined} pct  the share, 0 to 100
 * @param {{ down?: number|null }} [opts]  `down`, the failed checks in the
 *   window, when the caller holds it: with it, any failure keeps the text
 *   under 100 even where `pct` was stored already rounded to 100.
 * @returns {string} "100%", "99.996%", "98.21%", or "n/a" for no reading
 */
export function uptimePercentText(pct, { down = null } = {}) {
  if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) return "n/a";
  const v = Number(pct);
  const failed = down === null || down === undefined ? v < 100 : Number(down) > 0 || v < 100;
  if (!failed) return "100%";
  const places = v >= 99.9 ? 3 : 2;
  const most = 100 - 10 ** -places; // 99.999: the highest text a failed window takes
  return `${Math.min(Number(v.toFixed(places)), most).toFixed(places)}%`;
}
