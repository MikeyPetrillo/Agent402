// A clock for timing bounds that a loaded host does not inflate.
//
// Wall time measures the machine, not the code: on a host running other
// suites the thread sits runnable on the scheduler's queue in the middle of a
// turn, so a query that does 40 ms of work reads 400 ms and a "never holds the
// loop" bound fails with none of our work in the gap. A bound here reads the
// time that was ours: wall time less the run-queue wait, from the thread's
// schedstat (Linux, where CI runs), or this thread's CPU time where that file
// is missing (a blocking wait then reads as 0, so under CI on Linux the file
// is required). The same reading as scripts/test-stall-routes.js.
//
// A fixed bound still assumes a machine; `bound(floor, k)` is the larger of a
// floor (what a laptop reads, with room) and k times a same-machine baseline
// job timed on this clock, so a runner several times slower gets a bound
// several times wider while a hold that is a multiple of the work still fails.
import { readFileSync } from "node:fs";
import { PerformanceObserver, constants } from "node:perf_hooks";

export const threadCpuMs = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };
const SCHEDSTAT = (() => { const p = `/proc/self/task/${process.pid}/schedstat`; try { return /^\d+ \d+ \d+/.test(readFileSync(p, "utf8")) ? p : null; } catch { return null; } })();
const queuedMs = () => Number(readFileSync(SCHEDSTAT, "utf8").split(" ")[1]) / 1e6;
export const oursMs = SCHEDSTAT ? () => performance.now() - queuedMs() : threadCpuMs;
export const OURS_READING = SCHEDSTAT ? "wall time less run-queue wait" : "thread CPU";
/** Whether a run must have schedstat: under CI on Linux, where CI runs and
 *  the file exists. A host with no such file (macOS, with CI set by a local
 *  run of the gate) reads thread CPU, as it does with CI unset. */
export function schedstatRequired({ ci = process.env.CI, platform = process.platform } = {}) {
  return Boolean(ci) && platform === "linux";
}
if (schedstatRequired() && !SCHEDSTAT) throw new Error("ours-clock: under CI the main thread's schedstat must be readable, so a blocking wait is measured");

// Objects built, serialized, parsed, sorted: the fastest of three runs, so one
// collector pause does not decide it. About 16 ms on a laptop.
const baselineJob = () => {
  const t0 = oursMs();
  const rows = []; for (let i = 0; i < 36_000; i++) rows.push({ i, s: "k" + (i % 977), v: i * 1.5, t: [i, i + 1] });
  JSON.parse(JSON.stringify(rows)).sort((a, b) => (a.s < b.s ? -1 : a.s > b.s ? 1 : a.i - b.i));
  return oursMs() - t0;
};
let baseline = null;
export function baselineMs() {
  if (baseline != null) return baseline;
  baseline = Math.min(baselineJob(), baselineJob(), baselineJob());
  return baseline;
}

export function bound(floor, k) {
  const b = baselineMs();
  const ms = Math.max(floor, Math.round(k * b));
  return { ms, note: `bound ${ms} ms: ${floor} ms or ${k}x the ${b.toFixed(1)} ms baseline, read as ${OURS_READING}` };
}

// The same bound on a baseline timed NOW, not once per process. Where the
// ours clock reads thread CPU (no schedstat: macOS), one piece of work costs
// more CPU time on a slower core, or beside work that shares the core's
// caches, and a loaded host moves the thread between them during a run: a
// reading taken minutes after the process's baseline is judged against a
// different machine. Timed beside the reading, the baseline is the same host
// at the same moment, so the bound reads how much more work the reading was,
// whatever the host did to both. The fastest of three runs, as above; the
// floor moves with it too, by how much slower the job runs now than it did
// when the process first timed it.
export function freshBound(floor, k) {
  const b = Math.min(baselineJob(), baselineJob(), baselineJob());
  return { ms: Math.max(Math.round(floor * Math.max(1, b / baselineMs())), Math.round(k * b)), baselineMs: b };
}

// The time fn() held this thread, on the ours clock.
export function timeOurs(fn) {
  const t0 = oursMs();
  const value = fn();
  return { value, ms: oursMs() - t0 };
}

// The longest event-loop gap while it runs, each gap read as the smaller of its
// wall length and the ours-clock advance inside it: a gap stretched by the
// scheduler is not a hold, a gap our code filled is.
//
// With `lessCollector`, each gap is also read less the collector's pauses
// inside it (`worstLessCollector`): the main thread's collector runs on this
// clock too, and how long it pauses depends on the heap's state and on what
// else the host does to memory, not on the turn's own work (sixteen spinning
// processes beside this one read a 576 ms pause on a turn whose own work was
// a few tens of ms). A pause's wall length is subtracted, never more than the
// gap's reading; the pauses themselves are the caller's to report.
//
// With `markingApart` as well, a gap inside a full collection's marking
// window is listed apart (`markingGaps`) and left out of `worstLessCollector`
// (read then over our own gaps only, `worstOutsideMarking` the same figure).
// While a full collection marks (from its first incremental gc entry to the
// major pause that ends it), V8 runs marking steps on this thread inside
// whatever turn allocates, and no gc entry reports them: a 187 ms gap read
// here with 35 ms of reported pauses had 94% of its profile samples in the
// collector. The rule is the crawl heap suite's
// (scripts/test-crawl-cycle-heap-turns.js). `readings` and `readingsInMarking`
// count every reading, so a caller can fail when the windows covered all of
// them and the bound read nothing.
export function gapMeter(everyMs = 2, { lessCollector = false, markingApart = false } = {}) {
  let worst = 0, worstWall = 0, last = performance.now(), lastOurs = oursMs();
  const long = []; // [start, end, reading] of each gap of LONG_GAP_MS or more
  const pauses = []; // [start, end, kind] of each collector entry
  const all = markingApart ? [] : null; // [start, end] of every reading
  const LONG_GAP_MS = 5;
  const observer = lessCollector ? new PerformanceObserver((list) => { for (const e of list.getEntries()) pauses.push([e.startTime, e.startTime + e.duration, e.detail?.kind]); }) : null;
  observer?.observe({ entryTypes: ["gc"] });
  const iv = setInterval(() => {
    const now = performance.now(), c = oursMs();
    worstWall = Math.max(worstWall, now - last);
    const reading = Math.min(now - last, c - lastOurs);
    worst = Math.max(worst, reading);
    if (lessCollector && reading >= LONG_GAP_MS) long.push([last, now, reading]);
    all?.push(last, now);
    last = now; lastOurs = c;
  }, everyMs);
  return {
    stop() {
      clearInterval(iv);
      if (!observer) return { worst, worstWall };
      for (const e of observer.takeRecords()) pauses.push([e.startTime, e.startTime + e.duration, e.detail?.kind]);
      observer.disconnect();
      const marking = []; // [from, to] of each full collection's marking
      if (markingApart) {
        let open = null;
        for (const [p, q, kind] of [...pauses].sort((x, y) => x[0] - y[0])) {
          if (kind === constants.NODE_PERFORMANCE_GC_INCREMENTAL) { if (open === null) open = p; }
          else if (kind === constants.NODE_PERFORMANCE_GC_MAJOR) { marking.push([open ?? p, q]); open = null; }
        }
        if (open !== null) marking.push([open, Infinity]); // still marking when the meter stopped
      }
      const inMarking = (a, b) => marking.some(([from, to]) => b >= from && a <= to);
      let worstLessCollector = 0, collectorInWorst = 0;
      const markingGaps = [];
      for (const [a, b, reading] of long) {
        let inGap = 0;
        for (const [p, q] of pauses) if (q > a && p < b) inGap += Math.min(b, q) - Math.max(a, p);
        const own = Math.max(0, reading - inGap);
        if (markingApart && inMarking(a, b)) { markingGaps.push({ ms: reading, collector: inGap }); continue; }
        if (own > worstLessCollector) { worstLessCollector = own; collectorInWorst = inGap; }
      }
      if (!markingApart) return { worst, worstWall, worstLessCollector, collectorInWorst };
      let readingsInMarking = 0;
      for (let i = 0; i < all.length; i += 2) if (inMarking(all[i], all[i + 1])) readingsInMarking++;
      markingGaps.sort((x, y) => y.ms - x.ms);
      return { worst, worstWall, worstLessCollector, collectorInWorst, worstOutsideMarking: worstLessCollector, markingGaps, markingWindows: marking.length, readings: all.length / 2, readingsInMarking };
    },
  };
}

// The least of `attempts` ours-clock timings of a synchronous fn(): what the
// work costs this thread. One reading carries whatever else the host did to
// the thread in that moment (a cold cache, a slower core); code that went
// quadratic is slow on every reading. Stops early once a reading is under
// `enough` (a bound already met needs no second run) or past `giveUp` (a
// regression fails in one run, not three).
export function leastOurs(fn, { attempts = 3, enough = 0, giveUp = Infinity } = {}) {
  let ms = Infinity, value;
  for (let k = 0; k < attempts; k++) {
    const t0 = oursMs();
    value = fn();
    const took = oursMs() - t0;
    ms = Math.min(ms, took);
    if (ms < enough || took > giveUp) break;
  }
  return { value, ms };
}

// The same for work that awaits, on the wall clock: a wait is not CPU time,
// so the ours clock reads it as nothing where there is no schedstat. A host
// busy with other work stretches one reading; code that waits where it
// should not waits on every reading.
export async function leastWall(fn, { attempts = 3, enough = 0, giveUp = Infinity } = {}) {
  let ms = Infinity, value;
  for (let k = 0; k < attempts; k++) {
    const t0 = performance.now();
    value = await fn();
    const took = performance.now() - t0;
    ms = Math.min(ms, took);
    if (ms < enough || took > giveUp) break;
  }
  return { value, ms };
}
