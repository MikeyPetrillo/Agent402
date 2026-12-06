// The index's two heavy scheduled runs take turns: a crawl cycle (with its
// persist) and the hourly registry discovery never run at the same time.
//
// Measured on production 2026-12-05: 86% of the event loop's blocked time fell
// inside the crawl cycles' windows, and the worst three minutes of every hour
// were the ones where the cycle's end and its persist overlapped the hourly
// discovery run. Both allocate heavily on the one heap, so together they drive
// the long collector marking steps that hold the loop.
//
// Two rules:
//   - discovery is phased half a crawl interval after the crawl's ticks
//     (`discoveryPhaseMs`), so on the usual cadence it lands in the quiet
//     middle of the crawl's 30 minutes and waits for nothing;
//   - whatever the cadence, the runs are serialized through one turn queue:
//     a run that comes due while the other holds the turn starts when it ends.
//     A run already waiting for the turn is not queued twice (a tick that
//     lands while its own run waits is that run), so a long run never piles
//     up a backlog: each kind runs at most once per turn it waits for.
// The cadences are otherwise unchanged: every crawl tick and every discovery
// tick still runs once.

/** A turn queue: `run(name, fn)` runs fn when no earlier run holds the turn.
 *  Returns fn's promise; a duplicate of a waiting run gets the waiting run's. */
export function createTurns() {
  let tail = Promise.resolve();
  const waiting = new Map(); // name -> promise of the run not yet started
  let holder = null;
  return {
    run(name, fn) {
      if (waiting.has(name)) return waiting.get(name);
      const p = tail.then(async () => {
        waiting.delete(name);
        holder = name;
        try { return await fn(); } finally { holder = null; }
      });
      waiting.set(name, p);
      tail = p.catch(() => {});
      return p;
    },
    holder: () => holder,
    waiting: () => [...waiting.keys()],
  };
}

/** The phase of the discovery ticks after the crawl's: half a crawl interval. */
export function discoveryPhaseMs(crawlIntervalMs) {
  const n = Number(crawlIntervalMs);
  return Number.isFinite(n) && n > 0 ? Math.floor(n / 2) : 0;
}

/**
 * Start the two timers over one turn queue. `timers` is injectable (a test's
 * fake clock): { setTimeout, setInterval } returning handles with unref.
 * Returns { stop, turns }.
 */
export function scheduleIndexWork({ crawlIntervalMs, discoveryIntervalMs, crawl, discovery, wrap = (_name, fn) => fn, timers = globalThis, turns = createTurns() }) {
  const handles = [];
  const unref = (h) => { if (h && typeof h.unref === "function") h.unref(); return h; };
  handles.push(unref(timers.setInterval(wrap("index-crawl-cycle", () => { turns.run("crawl", crawl).catch(() => {}); }), crawlIntervalMs)));
  const startDiscovery = () => {
    handles.push(unref(timers.setInterval(wrap("index-discovery", () => { turns.run("discovery", discovery).catch(() => {}); }), discoveryIntervalMs)));
  };
  const phase = discoveryPhaseMs(crawlIntervalMs);
  if (phase > 0) handles.push(unref(timers.setTimeout(startDiscovery, phase)));
  else startDiscovery();
  return {
    turns,
    stop() { for (const h of handles) { timers.clearInterval?.(h); timers.clearTimeout?.(h); } handles.length = 0; },
  };
}
