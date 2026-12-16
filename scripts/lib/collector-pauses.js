// The collector's time on this thread, read as the pauses V8 reports, for a
// suite that bounds its own work less the collector's.
//
// Two rules, kept here once:
//   1. markInPauses(): every collection of this process marks inside one
//      reported pause, never in incremental steps. A step (up to 5 ms) runs
//      inside whatever turn allocates and no gc entry names it; on a host whose
//      cores are busy the concurrent markers wait and this thread takes the
//      marking. Traced with 6 of 8 cores held busy: one full collection ran
//      63.4 ms of steps on this thread in a 132 ms window, and one row's
//      posting in the route index drain read 20 ms of thread CPU inside it
//      (scripts/test-index-injection-offload.js). Call it before the heap the
//      suite measures is built.
//   2. pauseLog(): the pauses are read once the measured run has ended. The
//      observer hands its entries over in a later turn, so a turn's own pause
//      is not yet listed when the turn after it is read: read then, a 90 ms
//      pause counted as ours.
// A pause's wall length is what is subtracted: the thread runs none of our
// code while the collector holds it.
import { setFlagsFromString } from "node:v8";
import { PerformanceObserver } from "node:perf_hooks";

/** Every collection of this process from now on marks inside a reported pause. */
export function markInPauses() {
  setFlagsFromString("--no-incremental-marking");
}

/** The collector's own default from now on: marking in incremental steps and
 *  concurrently, as production runs. For a window that bounds the thread CPU
 *  of a whole job rather than one turn: with marking held to pauses the job's
 *  own code reads dearer outside them (scripts/test-readers-turns.js). */
export function markIncrementally() {
  setFlagsFromString("--incremental-marking");
}

/** A log of the collector's reported pauses from now on: `stop()` ends it and
 *  takes the entries not yet handed over; `pausedIn(from, to)` is the pause
 *  time inside [from, to] (performance.now()). */
export function pauseLog() {
  const pauses = []; // [start, end] of each pause
  const add = (e) => pauses.push([e.startTime, e.startTime + e.duration]);
  const observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) add(e); });
  observer.observe({ entryTypes: ["gc"] });
  let open = true;
  return {
    pauses,
    stop() {
      if (open) { for (const e of observer.takeRecords()) add(e); observer.disconnect(); open = false; }
      return this;
    },
    pausedIn(from, to) {
      let t = 0;
      for (const [p, q] of pauses) if (q > from && p < to) t += Math.min(to, q) - Math.max(from, p);
      return t;
    },
  };
}
