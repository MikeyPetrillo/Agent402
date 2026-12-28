// Deploy readiness: what the deploy healthcheck waits for before traffic moves
// to a new container. During a deploy overlap the previous container keeps
// serving, so a new one answers not-ready while its router worker loads (at
// most READY_ROUTER_WAIT_MS after listen) or its seller index and tool
// directory are still warming (a buyer would otherwise be answered "still
// loading, retry" for the first half minute). The directory hold is bounded
// by time since PROCESS start, not listen: the healthcheck's timeout runs from
// container start and a boot can spend half a minute before it listens, so the
// hold ends READY_DIRECTORY_WAIT_MS (default 40 s) after start, leaving margin
// under the healthcheck timeout, and never holds at all once that has passed.
// The router hold is counted from listen, so it has a second end counted from
// process start: no hold of any kind lasts past READY_HOLD_MAX_MS. A slow boot
// (32 s to listen, seen when the stores did not answer) followed by a slow
// router otherwise outlasted the healthcheck and failed a good deploy.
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

/** Every hold's end, in ms after process start, whatever its own setting: the
 *  healthcheck's window (.railway/railway.ts) is longer than this plus the
 *  wait before its next attempt (scripts/test-health-router-warming.js). */
export const READY_HOLD_MAX_MS = 50_000;
/** Default end of the directory hold, in ms after process start. */
export const READY_DIRECTORY_WAIT_DEFAULT_MS = 40_000;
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

/** Time since this process started, in ms. */
export function sinceProcessStartMs(now = Date.now()) { return now - performance.timeOrigin; }
