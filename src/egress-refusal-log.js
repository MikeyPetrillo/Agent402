// One log line when the address guard (src/tools/fetch-guard.js) or the
// browser's egress proxy (worker/egress-proxy.js) refuses a destination, so an
// attempt to reach the cloud metadata service, a private range, an internal
// host name or a loopback port is on the record, not only answered 400.
//
// The line names the CLASS of destination and the path that refused it,
// nothing else: never the URL, its host, its query or the caller.
//
//   [egress-refused] class=metadata via=fetch
//
// Bounded: at most LINES_PER_CLASS_PER_MINUTE lines per class in a fixed
// one-minute window; the refusals past that are counted, and the window's
// count is said once on the next line of that class. The per-class totals
// since start stay in memory (one number per class), read on
// /__operator/egress.json as `refusals`.
export const EGRESS_REFUSAL_TAG = "[egress-refused]";
export const DESTINATION_CLASSES = Object.freeze(["metadata", "loopback", "link-local", "private", "internal-host", "unresolved"]);
export const REFUSAL_PATHS = Object.freeze(["fetch", "connect", "render", "proxy"]);
export const LINES_PER_CLASS_PER_MINUTE = 30;
const WINDOW_MS = 60_000;

const CLASSES = new Set(DESTINATION_CLASSES);
const PATHS = new Set(REFUSAL_PATHS);
const totals = new Map();
const windows = new Map(); // class -> { start, lines, suppressed }

/**
 * Record one refused destination. `cls` is one of DESTINATION_CLASSES and
 * `via` one of REFUSAL_PATHS; anything else is recorded as "private" / "fetch",
 * so a caller can never put its own text in the line. `log` is the writer
 * (console.warn unless a suite passes its own). Never throws.
 */
export function noteEgressRefusal(cls, via, { now = Date.now(), log = console.warn } = {}) {
  try {
    const c = CLASSES.has(cls) ? cls : "private";
    const v = PATHS.has(via) ? via : "fetch";
    totals.set(c, (totals.get(c) || 0) + 1);
    let w = windows.get(c);
    if (!w || now - w.start >= WINDOW_MS) {
      const carried = w ? w.suppressed : 0;
      w = { start: now, lines: 0, suppressed: 0, carried };
      windows.set(c, w);
    }
    if (w.lines >= LINES_PER_CLASS_PER_MINUTE) { w.suppressed++; return; }
    w.lines++;
    const more = w.carried ? ` suppressedLastWindow=${w.carried}` : "";
    w.carried = 0;
    log(`${EGRESS_REFUSAL_TAG} class=${c} via=${v}${more}`);
  } catch { /* a log line never breaks a refusal */ }
}

/** Refusals per destination class since this process started. */
export function egressRefusalCounts() {
  return Object.fromEntries(DESTINATION_CLASSES.map((c) => [c, totals.get(c) || 0]));
}
