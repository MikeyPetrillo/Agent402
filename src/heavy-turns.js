// Heavy runs that allocate across the whole index take turns in this process:
// the crawl cycle's persist and the decide export. Measured on production
// 2026-12-11: the stalls clustered at the end of each crawl cycle, where the
// persist ran beside the decide service's export of the whole index; each
// allocates hundreds of megabytes, and together they drove the collector's
// long marking steps that hold the loop.
//
// A run marks itself while it runs (`begin(name)` returns its release); a run
// about to start waits while another kind holds a mark (`idle(name, maxMs)`,
// polled every POLL_MS), up to its own bound: past it, it answers false and
// the caller decides (the persist goes on, the export answers 503 with a
// retry). No run is ever refused for good, and nothing waits unbounded.
// State is per process (each replica's heap is its own).

const POLL_MS = 250;
const held = new Map(); // name -> count of runs of that kind in flight

/** Mark a run of `name` as running; call the returned function when it ends (idempotent). */
export function beginHeavy(name) {
  held.set(name, (held.get(name) || 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (held.get(name) || 1) - 1;
    if (n > 0) held.set(name, n); else held.delete(name);
  };
}

/** The kinds other than `name` running now. */
export function heavyOthers(name) {
  return [...held.keys()].filter((k) => k !== name);
}

/** Resolves true once no other kind is running, or false when `maxMs` passes first. */
export async function heavyIdle(name, maxMs, { pollMs = POLL_MS } = {}) {
  const until = Date.now() + Math.max(0, Number(maxMs) || 0);
  while (heavyOthers(name).length) {
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return true;
}

/** Test hook: forget every mark. */
export function _resetHeavyForTest() { held.clear(); }
