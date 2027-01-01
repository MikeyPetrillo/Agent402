// Deploy readiness: what the deploy healthcheck waits for before traffic moves
// to a new container. During a deploy overlap the previous container keeps
// serving, so a new one answers not-ready while its router worker loads (at
// most READY_ROUTER_WAIT_MS after listen) or its seller index and tool
// directory are still warming (a buyer would otherwise be answered "still
// loading, retry" for the first half minute). The directory hold is bounded
// by time since PROCESS start, not listen: the healthcheck's timeout runs from
// container start and a boot can spend half a minute before it listens, so the
// hold ends READY_DIRECTORY_WAIT_MS (default 30 s) after start, leaving margin
// under the healthcheck timeout, and never holds at all once that has passed.
// The router hold is counted from listen, so it has a second end counted from
// process start: no hold of any kind lasts past READY_HOLD_MAX_MS. A slow boot
// (32 s to listen, seen when the stores did not answer) followed by a slow
// router otherwise outlasted the healthcheck and failed a good deploy.
// READY_HOLD_MAX_MS is worked out below from the healthcheck's window, with the
// time the platform's clock runs before this process starts taken off it.
//
// A readiness read is /health?ready=1, /health/ready, or any /health read
// Railway's healthcheck makes (it sends Host healthcheck.railway.app). Plain
// /health from anyone else stays liveness for the monitors.

/** The host Railway's deploy healthcheck sends. */
export const RAILWAY_HEALTHCHECK_HOST = "healthcheck.railway.app";

/** Whether this /health read asks for readiness. */
export function isReadinessRead(req) {
  if (req?.query?.ready === "1" || req?.path === "/health/ready") return true;
  const host = String(req?.headers?.host || "").trim().toLowerCase().replace(/:\d+$/, "");
  return host === RAILWAY_HEALTHCHECK_HOST;
}

/** The wait bound in ms from an env value (a default when unset; 0 turns it off). */
export function waitMsFrom(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** The healthcheck window the web service runs with today (its
 *  healthcheckTimeout, 60 s). .railway/railway.ts declares a longer one, but
 *  that file is applied by hand, so the holds are sized for this one. */
export const HEALTHCHECK_WINDOW_MS = 60_000;
/** How long the platform's healthcheck clock has run when this process starts
 *  (image pull, container start, node start). Measured about 10 s on the
 *  deploy of 2026-12-31 01:41Z: "Starting Container" at T+0, process start
 *  near T+10, listening at T+34. */
export const HEALTHCHECK_LEAD_MS = 10_000;
/** The longest wait between a not-ready answer and the healthcheck's next attempt. */
export const HEALTHCHECK_NEXT_ATTEMPT_MS = 10_000;
/** Spare time kept under the window after all of the above: a lead longer
 *  than the one measured, or a slow answer, spends this and not the deploy. */
export const READY_HOLD_MARGIN_MS = 10_000;
/** Every hold's end, in ms after process start, whatever its own setting.
 *  That deploy held until 50 s after process start, which was the 60th second
 *  of the platform's window: it gave up in the same second the hold ended and
 *  a good build was thrown away. So the bound is what is left of the window
 *  after the lead, one more attempt and the margin: 60 - 10 - 10 - 10 = 30 s.
 *  The last not-ready answer is then at most 40 s into the window and the
 *  attempt that reads ready at most 50 s into it. A boot that listens later
 *  than this holds nothing: its first readiness read is answered ready
 *  (scripts/test-health-router-warming.js). */
export const READY_HOLD_MAX_MS = HEALTHCHECK_WINDOW_MS - HEALTHCHECK_LEAD_MS - HEALTHCHECK_NEXT_ATTEMPT_MS - READY_HOLD_MARGIN_MS;
/** Default end of the directory hold, in ms after process start. */
export const READY_DIRECTORY_WAIT_DEFAULT_MS = READY_HOLD_MAX_MS;
/** The most READY_DIRECTORY_WAIT_MS may be: a larger value is held to this, so
 *  no setting can run the hold into the healthcheck timeout. */
export const READY_DIRECTORY_WAIT_MAX_MS = READY_HOLD_MAX_MS;
/** READY_DIRECTORY_WAIT_MS as read: the default when unset or unusable, 0 to
 *  turn the hold off, never above READY_DIRECTORY_WAIT_MAX_MS. */
export function directoryWaitMsFrom(value) {
  return Math.min(READY_DIRECTORY_WAIT_MAX_MS, waitMsFrom(value, READY_DIRECTORY_WAIT_DEFAULT_MS));
}

/**
 * What still holds readiness: [] when ready. `sinceListenMs` is the time since
 * the server listened (null before it listened: nothing is held);
 * `sinceStartMs` the time since the process started. The router hold lasts
 * while routerWaitMs after listen has not passed; the directory hold while
 * directoryWaitMs after process start has not passed. Neither lasts past
 * READY_HOLD_MAX_MS after process start.
 */
export function readinessHolds({ sinceListenMs, sinceStartMs = Infinity, routerLoading = false, routerWaitMs = 0, directoryReady = true, directoryWaitMs = 0 } = {}) {
  if (sinceListenMs == null || !(sinceListenMs >= 0)) return [];
  const holds = [];
  if (!(sinceStartMs < READY_HOLD_MAX_MS)) return holds;
  if (routerLoading && routerWaitMs > 0 && sinceListenMs < routerWaitMs) holds.push("router");
  if (!directoryReady && directoryWaitMs > 0 && sinceStartMs < directoryWaitMs) holds.push("directory");
  return holds;
}

/**
 * What is still loading, whether or not it is held for: the names a hold would
 * carry with no bound. Readiness answered while this is not empty was released
 * by a bound, not by being ready.
 */
export function readinessUnready({ routerLoading = false, routerWaitMs = 0, directoryReady = true, directoryWaitMs = 0 } = {}) {
  const out = [];
  if (routerLoading && routerWaitMs > 0) out.push("router");
  if (!directoryReady && directoryWaitMs > 0) out.push("directory");
  return out;
}

/**
 * The one line logged when readiness is first answered ready with something
 * still loading (null when it was ready in fact). Times are whole seconds.
 */
export function boundReleaseLine({ unready = [], sinceListenMs, sinceStartMs } = {}) {
  if (!unready.length) return null;
  const s = (ms) => (Number.isFinite(ms) ? Math.round(ms / 1000) : "?");
  return `[ready] readiness released by its bound, not by being ready: still loading ${unready.join(" and ")} ${s(sinceStartMs)} s after process start, ${s(sinceListenMs)} s after listen (no hold lasts past ${READY_HOLD_MAX_MS / 1000} s after start); the first requests may be slower or be told to retry`;
}

/** Time since this process started, in ms. */
export function sinceProcessStartMs(now = Date.now()) { return now - performance.timeOrigin; }
