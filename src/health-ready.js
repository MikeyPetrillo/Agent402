// Deploy readiness: what the deploy healthcheck waits for before traffic moves
// to a new container. During a deploy overlap the previous container keeps
// serving, so a new one answers not-ready while its router worker loads or its
// seller index and tool directory are still warming (a buyer would otherwise
// be answered "still loading, retry" for the first half minute), each for at
// most its own bound after listen, so a slow warm never fails a deploy.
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

/**
 * What still holds readiness: [] when ready. `sinceListenMs` is the time since
 * the server listened (null before it listened: nothing is held). Each hold
 * lasts only while its own bound has not passed.
 */
export function readinessHolds({ sinceListenMs, routerLoading = false, routerWaitMs = 0, directoryReady = true, directoryWaitMs = 0 } = {}) {
  if (sinceListenMs == null || !(sinceListenMs >= 0)) return [];
  const holds = [];
  if (routerLoading && routerWaitMs > 0 && sinceListenMs < routerWaitMs) holds.push("router");
  if (!directoryReady && directoryWaitMs > 0 && sinceListenMs < directoryWaitMs) holds.push("directory");
  return holds;
}
