// A finding that is only an outside copy or a supplier's release running ahead
// of (or behind) ours waits here before it pages: it usually settles by itself,
// it costs no money and no buyer is charged more than they were shown. It
// pages once it has been read for LAG_WAIT_MS.
//
// `since` maps a finding's key to the time it was first read. The caller keeps
// it in the state file its workflow already carries in the Actions cache. A
// key with no usable time (first read now, a lost or damaged state, a time in
// the future) starts its wait now, so a lost state hides a finding for at
// most one more wait. A key not read this time is dropped.
const DAY = 86_400_000;
export const LAG_WAIT_DAYS = 7;
/** Half a day short of the 7 days, so a daily run that starts a little early
 *  on the seventh day still counts. */
export const LAG_WAIT_MS = LAG_WAIT_DAYS * DAY - DAY / 2;

/** Pure. Returns { since, due, waiting }: `due` the keys read for waitMs or
 *  more, `waiting` the others as [{ key, since }]. */
export function lagWait(previous, keys, { now = Date.now(), waitMs = LAG_WAIT_MS } = {}) {
  const prev = previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {};
  const since = {}, due = [], waiting = [];
  for (const key of [...new Set(keys)].sort()) {
    const kept = Object.hasOwn(prev, key) && typeof prev[key] === "string" ? Date.parse(prev[key]) : NaN;
    const at = Number.isFinite(kept) && kept <= now ? kept : now;
    since[key] = new Date(at).toISOString();
    if (now - at >= waitMs) due.push(key); else waiting.push({ key, since: since[key] });
  }
  return { since, due, waiting };
}

/** The run summary's lines for what is waiting ("" when nothing is). */
export function waitingSummary(waiting) {
  if (!waiting.length) return "";
  return [
    `Waiting, no issue yet (each opens one if it is still there ${LAG_WAIT_DAYS} days after it was first read):`,
    "",
    ...waiting.map((w) => `- ${String(w.text || w.key).replace(/[\r\n`<>|]/g, " ").slice(0, 300)} (first read ${w.since.slice(0, 10)})`),
    "",
  ].join("\n") + "\n";
}
