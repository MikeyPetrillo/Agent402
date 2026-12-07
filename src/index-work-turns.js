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

/**
 * A turn queue: `run(name, fn, maxMs)` runs fn when no earlier run holds the
 * turn. Returns fn's promise; a duplicate of a waiting run gets the waiting
 * run's. A run holds the turn at most `maxMs` (0: no bound): past it the turn
 * passes on while the run itself goes on, so one run that never settles (a
 * hung read, a store that never answers) cannot stop the other kind for good.
 * `timers` is injectable (a test's fake clock).
 */
export function createTurns({ timers = globalThis } = {}) {
  let tail = Promise.resolve();
  const waiting = new Map(); // name -> promise of the run not yet started
  let holder = null, released = 0;
  return {
    run(name, fn, maxMs = 0) {
      if (waiting.has(name)) return waiting.get(name);
      let job;
      const started = tail.then(() => {
        waiting.delete(name);
        holder = name;
        job = Promise.resolve().then(fn);
        return job;
      });
      // The turn ends when the run settles or its bound passes, whichever is first.
      const turn = tail.then(() => new Promise((resolve) => {
        let timer = null;
        const done = () => { if (timer) timers.clearTimeout(timer); timer = null; if (holder === name) holder = null; resolve(); };
        if (maxMs > 0) {
          timer = timers.setTimeout(() => { timer = null; released++; done(); }, maxMs);
          if (timer && typeof timer.unref === "function") timer.unref();
        }
        started.then(done, done);
      }));
      waiting.set(name, started);
      tail = turn;
      return started;
    },
    holder: () => holder,
    waiting: () => [...waiting.keys()],
    /** How many runs passed the turn on at their bound. */
    released: () => released,
  };
}

// Each kind's bound: the lease its run holds (src/x402-index.js: the crawl's
// 60 minutes, discovery's 20), so the turn passes on when the lease would.
export const TURN_MAX_MS = { crawl: 60 * 60_000, discovery: 20 * 60_000, "first-crawl": 80 * 60_000 };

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
export function scheduleIndexWork({ crawlIntervalMs, discoveryIntervalMs, crawl, discovery, wrap = (_name, fn) => fn, timers = globalThis, turns = createTurns({ timers }), maxMs = TURN_MAX_MS }) {
  const handles = [];
  const unref = (h) => { if (h && typeof h.unref === "function") h.unref(); return h; };
  handles.push(unref(timers.setInterval(wrap("index-crawl-cycle", () => { turns.run("crawl", crawl, maxMs.crawl).catch(() => {}); }), crawlIntervalMs)));
  const startDiscovery = () => {
    handles.push(unref(timers.setInterval(wrap("index-discovery", () => { turns.run("discovery", discovery, maxMs.discovery).catch(() => {}); }), discoveryIntervalMs)));
  };
  const phase = discoveryPhaseMs(crawlIntervalMs);
  if (phase > 0) handles.push(unref(timers.setTimeout(startDiscovery, phase)));
  else startDiscovery();
  return {
    turns,
    stop() { for (const h of handles) { timers.clearInterval?.(h); timers.clearTimeout?.(h); } handles.length = 0; },
  };
}
