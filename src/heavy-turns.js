// Heavy runs that allocate across the whole index take turns in this process:
// the crawl cycle's persist, the decide export, the Solana, Base and MPP board
// scans and the registry discovery walk. Measured on production 2026-12-11:
// the stalls clustered where two of them ran at once (the persist beside the
// decide export at the end of each crawl cycle, the Solana scan beside the
// crawl and the discovery walk); each allocates hundreds of megabytes, and
// together they drove the collector's long marking steps that hold the loop.
//
// The rules:
//   - A run marks itself while it runs (`holdHeavy`, or `runHeavy` around a
//     function). Before it starts it waits (`heavyIdle`, polled every
//     POLL_MS) while another kind holds a mark, or while another kind has
//     waited longer than it has (first come, first served: a waiter is never
//     passed over by a later one), up to its own bound; past it, it answers
//     false and the caller decides (the persist and the scans go on, the
//     export answers 503 with a retry).
//   - A long run that can pause gives way at its yield points
//     (`heavyCheckpoint`: a board scan before each payTo or log range, the
//     discovery walk before each page): when another kind is waiting, it
//     releases its mark, waits its turn behind that waiter (bounded by
//     YIELD_WAIT_MS) and takes its mark back. So a short run never waits out a
//     long one, and a long one resumes as soon as the short one ends.
// Nothing waits unbounded and no run is ever refused for good. State is per
// process (each replica's heap is its own).
import { AsyncLocalStorage } from "node:async_hooks";

let POLL_MS = 250;
/** How long a run that gave way at a yield point waits before it goes on anyway. */
export const YIELD_WAIT_MS = 10 * 60_000;
const held = new Map(); // name -> count of runs of that kind holding a mark
const waiters = new Map(); // ticket -> { name, since }
let ticketSeq = 0;
const current = new AsyncLocalStorage();
const stats = { yields: 0, waitedMs: 0, timedOut: 0 };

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

/** The kinds other than `name` holding a mark now. */
export function heavyOthers(name) {
  return [...held.keys()].filter((k) => k !== name);
}
/** Whether a run of a kind other than `name` is waiting for its turn. */
export function heavyWaitersOtherThan(name) {
  for (const w of waiters.values()) if (w.name !== name) return true;
  return false;
}

/** Wait for the turn: no other kind holds a mark and no other kind has waited
 *  longer. Answers true when it was given within `maxMs`, false when the bound
 *  passed first. With `take`, the mark is taken in the same turn the wait
 *  ends (so two waiters never both read the turn free); `onTimeout: "take"`
 *  takes it past the bound too (a run that goes on anyway). `out.release`
 *  is the taken mark's release. */
// A poll's pause, cut short when `signal` aborts.
function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal?.removeEventListener?.("abort", done); resolve(); }
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

export async function heavyIdle(name, maxMs, { pollMs = POLL_MS, take = false, onTimeout = "none", out = null, signal = null } = {}) {
  const t0 = Date.now();
  const until = t0 + Math.max(0, Number(maxMs) || 0);
  const ticket = ++ticketSeq;
  waiters.set(ticket, { name, since: ticket });
  const olderOther = () => { for (const [t, w] of waiters) if (t < ticket && w.name !== name) return true; return false; };
  try {
    while (heavyOthers(name).length || olderOther()) {
      // An aborted run stops waiting and takes no mark: it is ending.
      if (signal?.aborted) return false;
      if (Date.now() >= until) {
        stats.timedOut++;
        if (take && onTimeout === "take" && out) out.release = beginHeavy(name);
        return false;
      }
      await pause(pollMs, signal);
    }
    if (take && out) out.release = beginHeavy(name);
    return true;
  } finally {
    waiters.delete(ticket);
    stats.waitedMs += Date.now() - t0;
  }
}
/** Wait for the turn and take it: the mark's release, or null when the bound
 *  passed first (with `goOn`, the mark is taken then too). */
export async function acquireHeavy(name, maxMs, { goOn = false } = {}) {
  const out = { release: null };
  await heavyIdle(name, maxMs, { take: true, onTimeout: goOn ? "take" : "none", out });
  return out.release;
}

/** A mark held for `name` now: `{ name, release() }`; `withHeavy` runs code as its holder. */
export function holdHeavy(name, rel = beginHeavy(name)) {
  const h = { name, done: false, rel, yielding: null };
  h.release = () => { h.done = true; h.rel(); };
  return h;
}
/** Run `fn` as the holder of `handle` (its yield points give way through it). */
export function withHeavy(handle, fn) {
  return current.run(handle, fn);
}
/** Wait for the turn (up to `waitMs`, then go on anyway), hold a mark for
 *  `name` while `fn` runs, and let its yield points give way. */
export async function runHeavy(name, fn, { waitMs = YIELD_WAIT_MS } = {}) {
  const h = holdHeavy(name, await acquireHeavy(name, waitMs, { goOn: true }));
  try { return await withHeavy(h, fn); }
  finally { h.release(); }
}
/** A yield point of the run in progress (a no-op outside a heavy run): when
 *  another kind is waiting, give the turn to it and take it back after. */
//
// One yield is in flight per handle: yield points of one run reached at once
// (the discovery walk's sources in parallel) share it, so the run gives back
// and takes back exactly one mark. `signal` is the run's abort signal: an
// aborted run stops waiting at once and takes no mark back.
export async function heavyCheckpoint({ maxWaitMs = YIELD_WAIT_MS, pollMs = POLL_MS, signal = null } = {}) {
  const h = current.getStore();
  if (!h || h.done) return false;
  if (h.yielding) { await h.yielding; return true; }
  if (!heavyWaitersOtherThan(h.name)) return false;
  stats.yields++;
  h.yielding = (async () => {
    h.rel();
    h.rel = () => {};
    const out = { release: null };
    await heavyIdle(h.name, maxWaitMs, { pollMs, take: true, onTimeout: "take", out, signal });
    if (h.done) { out.release?.(); return; } // the run ended while it waited: nothing to hold
    h.rel = out.release || (() => {});
  })();
  try { await h.yielding; } finally { h.yielding = null; }
  return true;
}

/** Counts: yields given, total ms waited, waits that reached their bound. */
export function heavyStats() { return { ...stats, held: Object.fromEntries(held), waiting: waiters.size }; }
/** Test hook: the poll interval (ms). */
export function _setHeavyPollForTest(ms) { POLL_MS = ms; }
/** Test hook: forget every mark and waiter. */
export function _resetHeavyForTest() { held.clear(); waiters.clear(); stats.yields = 0; stats.waitedMs = 0; stats.timedOut = 0; }
