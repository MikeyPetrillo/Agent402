// The presence check's fallback schedule (.github/workflows/bazaar-presence.yml).
//
// GitHub starts a scheduled run late, or not at all, when its queue is full:
// the four-hourly cron ran two or three times a day in 2026-11 and 2026-12.
// A second, hourly cron (FALLBACK_CRON) starts the workflow, and its run goes
// on to the check only when no run of this workflow has checked within
// FALLBACK_MAX_AGE_HOURS: a run that is still going, or one whose presence job
// ran (any conclusion but skipped), counts as a check. A run on the main cron
// or dispatched by hand always checks. Pure; the CLI is
// scripts/bazaar-presence-due.js.

/** The hourly fallback cron, at a minute clear of the main cron and the keep-alive starts. */
export const FALLBACK_CRON = "43 * * * *";
/** Hours since the last check after which a fallback run checks. */
export const FALLBACK_MAX_AGE_HOURS = 5;

/**
 * Whether this run goes on to the check.
 * @param {object} o
 * @param {string} o.event - github.event_name
 * @param {string} o.schedule - github.event.schedule ("" when not scheduled)
 * @param {number|string} o.currentId - this run's id, left out of `runs`
 * @param {Array<{id:number|string, createdAt:string, status:string, presenceRan:boolean|null}>} o.runs
 *   recent runs of this workflow; `presenceRan` null when its jobs were not read
 * @param {number} [o.now]
 * @returns {{ due: boolean, reason: string }}
 */
export function fallbackDue({ event, schedule, currentId, runs, now = Date.now(), maxAgeHours = FALLBACK_MAX_AGE_HOURS } = {}) {
  if (event !== "schedule" || String(schedule || "").trim() !== FALLBACK_CRON) return { due: true, reason: "not the fallback schedule" };
  if (!Array.isArray(runs)) return { due: true, reason: "the earlier runs could not be read" };
  const since = now - maxAgeHours * 3600_000;
  for (const r of runs) {
    if (!r || String(r.id) === String(currentId)) continue;
    const at = Date.parse(r.createdAt);
    if (!Number.isFinite(at) || at < since || at > now) continue;
    if (r.status !== "completed") return { due: false, reason: `run ${r.id} is still going` };
    if (r.presenceRan === true) return { due: false, reason: `run ${r.id} checked within ${maxAgeHours} hours` };
  }
  return { due: true, reason: `no check within ${maxAgeHours} hours` };
}
