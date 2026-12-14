// A clock for timing bounds that a loaded host does not inflate.
//
// Wall time measures the machine, not the code: on a host running other
// suites the thread sits runnable on the scheduler's queue in the middle of a
// turn, so a query that does 40 ms of work reads 400 ms and a "never holds the
// loop" bound fails with none of our work in the gap. A bound here reads the
// time that was ours: wall time less the run-queue wait, from the thread's
// schedstat (Linux, where CI runs; the same reading as
// scripts/test-stall-routes.js). Where that file is missing (macOS) it is this
// thread's CPU time plus its time off the CPU weighted by the share of the
// host's cores that sat idle meanwhile (offCpuShare, below): a thread that
// waits while cores are idle was not waiting for a core, so a blocking wait
// (Atomics.wait, a synchronous sleep or read) still reads as held, and a
// thread descheduled on a saturated host reads as its CPU time alone. Under
// CI on Linux the schedstat file is required.
//
// A fixed bound still assumes a machine; `bound(floor, k)` is the larger of a
// floor (what a laptop reads, with room) and k times a same-machine baseline
// job timed on this clock, so a runner several times slower gets a bound
// several times wider while a hold that is a multiple of the work still fails.
import { readFileSync } from "node:fs";
import { cpus } from "node:os";
import { PerformanceObserver, constants } from "node:perf_hooks";

export const threadCpuMs = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };
const SCHEDSTAT = (() => { const p = `/proc/self/task/${process.pid}/schedstat`; try { return /^\d+ \d+ \d+/.test(readFileSync(p, "utf8")) ? p : null; } catch { return null; } })();
const queuedMs = () => Number(readFileSync(SCHEDSTAT, "utf8").split(" ")[1]) / 1e6;
// The host's idle core time and total core time, summed over its cores
// (os.cpus(), which reads ticks of about 10 ms on macOS).
const idleTicks = () => { let i = 0, t = 0; for (const c of cpus()) { const x = c.times; i += x.idle; t += x.idle + x.user + x.sys + x.nice + x.irq; } return { i, t }; };
// The clock without schedstat: thread CPU plus time off the CPU weighted by
// how idle the host's cores were across it: all of it while two or more
// cores' worth of time sat idle (a scheduler does not keep a runnable thread
// waiting beside idle cores, so the thread was blocked), none of it on a
// saturated host (it may have waited for a core), in proportion between. One
// accumulator per thread, so it is monotone and any two readings subtract.
// The core counters are read at most every 2 ms (each read costs a few
// microseconds), so an interval's idle share is read from at most 2 ms before
// it starts; an interval under 5 ms holds at most that much time off the CPU
// and reuses the last weight. The weight starts at 0, the reading that counts
// nothing unknown as held.
const CORES = Math.max(1, cpus().length);
let heldAcc = 0, heldWall = performance.now(), heldCpu = threadCpuMs(), heldTicks = null, heldTicksAt = 0, heldShare = 0;
export function offCpuShare(idleNow, idleThen, cores = CORES) {
  const dt = idleNow.t - idleThen.t;
  return dt > 0 ? Math.min(1, Math.max(0, ((idleNow.i - idleThen.i) / dt) * cores / 2)) : null;
}
function heldOnCpuMs() {
  const w = performance.now(), c = threadCpuMs();
  const dw = w - heldWall, dc = c - heldCpu;
  if (dw >= 5 && heldTicks) { const s = offCpuShare(idleTicks(), heldTicks); if (s !== null) heldShare = s; }
  heldAcc += Math.max(0, dc) + Math.max(0, dw - dc) * heldShare;
  if (w - heldTicksAt >= 2 || !heldTicks) { heldTicks = idleTicks(); heldTicksAt = w; }
  heldWall = w; heldCpu = c;
  return heldAcc;
}
export const oursMs = SCHEDSTAT ? () => performance.now() - queuedMs() : heldOnCpuMs;
export const OURS_READING = SCHEDSTAT ? "wall time less run-queue wait" : "thread CPU plus off-CPU time while cores sat idle";
/** Whether a run must have schedstat: under CI on Linux, where CI runs and
 *  the file exists. A host with no such file (macOS, with CI set by a local
 *  run of the gate) reads the idle-weighted clock above, as it does with CI unset. */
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
// ours clock reads CPU time (no schedstat: macOS), one piece of work costs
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

// Every event-loop turn while `fn`'s promise runs (a setImmediate beat between
// turns), read two ways, on every platform:
//   hold    the turn's own CPU: the lesser of its wall time and this thread's
//           CPU time across it. A host that deschedules the thread, or the
//           main thread waiting for the collector's helper threads, is not
//           counted, so a loaded runner does not read as a long turn.
//   offCpu  the turn's time off the CPU that was not run-queue wait: on Linux,
//           wall time less run-queue wait (schedstat) less thread CPU, which is
//           exactly the time the thread slept inside the turn; elsewhere
//           (macOS, no schedstat) wall time less thread CPU, which also holds
//           any preemption, so a caller judges it on the best of several runs.
// A blocking wait inside a turn (Atomics.wait, a synchronous sleep or read)
// reads as offCpu and not as hold; a busy turn reads as hold. A check that
// bounds both catches either, on both platforms. Returns the worst of each,
// with the turn count.
export async function watchTurns(fn) {
  let hold = 0, offCpu = 0, turns = 0, on = true;
  let last = performance.now(), lastCpu = threadCpuMs(), lastQ = SCHEDSTAT ? queuedMs() : 0;
  const beat = () => {
    const now = performance.now(), cpu = threadCpuMs(), q = SCHEDSTAT ? queuedMs() : 0;
    const wall = now - last, used = cpu - lastCpu, queued = q - lastQ;
    turns++;
    hold = Math.max(hold, Math.min(wall, used));
    offCpu = Math.max(offCpu, Math.max(0, wall - queued - used));
    last = now; lastCpu = cpu; lastQ = q;
    if (on) setImmediate(beat);
  };
  setImmediate(beat);
  try { await fn(); } finally { on = false; }
  return { hold, offCpu, turns, offCpuReading: SCHEDSTAT ? "wall time less run-queue wait less thread CPU" : "wall time less thread CPU" };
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
// gap's reading; the pauses themselves are the caller's to report. `long`
// lists each gap of 5 ms or more as [start, end, reading], for a reading less
// the sampled collector (`worstLessSampled`, below).
export function gapMeter(everyMs = 2, { lessCollector = false } = {}) {
  let worst = 0, worstWall = 0, last = performance.now(), lastOurs = oursMs();
  const long = []; // [start, end, reading] of each gap of LONG_GAP_MS or more
  const pauses = []; // [start, end] of each collector pause
  const LONG_GAP_MS = 5;
  const observer = lessCollector ? new PerformanceObserver((list) => { for (const e of list.getEntries()) pauses.push([e.startTime, e.startTime + e.duration]); }) : null;
  observer?.observe({ entryTypes: ["gc"] });
  const iv = setInterval(() => {
    const now = performance.now(), c = oursMs();
    worstWall = Math.max(worstWall, now - last);
    const reading = Math.min(now - last, c - lastOurs);
    worst = Math.max(worst, reading);
    if (lessCollector && reading >= LONG_GAP_MS) long.push([last, now, reading]);
    last = now; lastOurs = c;
  }, everyMs);
  return {
    stop() {
      clearInterval(iv);
      if (!observer) return { worst, worstWall };
      for (const e of observer.takeRecords()) pauses.push([e.startTime, e.startTime + e.duration]);
      observer.disconnect();
      let worstLessCollector = 0, collectorInWorst = 0;
      for (const [a, b, reading] of long) {
        let inGap = 0;
        for (const [p, q] of pauses) if (q > a && p < b) inGap += Math.min(b, q) - Math.max(a, p);
        const own = Math.max(0, reading - inGap);
        if (own > worstLessCollector) { worstLessCollector = own; collectorInWorst = inGap; }
      }
      return { worst, worstWall, worstLessCollector, collectorInWorst, long };
    },
  };
}

// The collector's share of a turn, sampled. The gc entries above report the
// collector's pauses, but not the marking steps a full collection runs on
// this thread while it marks: those land inside whichever turn allocates, a
// few milliseconds each, and no entry names them (a 187 ms gap of a warm
// start read 35 ms of reported pauses and 94% collector samples). Excusing a
// whole turn because a collection was marking somewhere in it would excuse a
// real hold that happened to land there too, so the share is measured
// instead: a CPU sampling profiler (node:inspector) runs while the caller
// measures, and a turn's collector time is its reading times the share of
// the samples inside it whose frame is "(garbage collector)". A busy loop of
// our own samples as our code, whatever the heap is doing, so a hold inside
// a marking window still reads as ours. The share, not each sample's own
// interval, because the sampler's ticks drift from the asked interval with
// the host's load (1.5 ms apart on a laptop asked for 1 ms), and a tick that
// came late says nothing more about the time before it. A turn with fewer
// samples than one per MIN_SAMPLE_SPACING intervals of its reading (the
// sampler starved) reads no collector time at all: the stricter reading,
// never a guess that could excuse a hold. The profile's clock is mapped to
// performance.now() by the profile's end time, read beside the stop.
//
// start() and stop() may be called around each measured phase; the samples
// accumulate. The gc entries are kept too, so a caller can still report the
// marking windows (from an incremental entry to the full pause that ends it)
// for diagnosis; they excuse nothing.
const MIN_SAMPLE_SPACING = 4;
export function collectorMeter({ intervalUs = 1000 } = {}) {
  const intervalMs = intervalUs / 1000;
  const at = []; // each sample's time on performance.now(), ascending
  const gc = []; // 1 where that sample's frame is the collector
  const entries = []; // { at, ms, kind } of each gc entry while started
  let session = null, observer = null, running = false, collectorSamples = 0;
  const firstAtOrAfter = (t) => { let lo = 0, hi = at.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (at[mid] < t) lo = mid + 1; else hi = mid; } return lo; };
  return {
    intervalUs,
    async start() {
      if (running) return;
      if (!session) {
        const { Session } = await import("node:inspector/promises");
        session = new Session();
        session.connect();
        await session.post("Profiler.enable");
        await session.post("Profiler.setSamplingInterval", { interval: intervalUs });
      }
      observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) entries.push({ at: e.startTime, ms: e.duration, kind: e.detail?.kind }); });
      observer.observe({ entryTypes: ["gc"] });
      await session.post("Profiler.start");
      running = true;
    },
    async stop() {
      if (!running) return;
      running = false;
      const before = performance.now();
      const { profile } = await session.post("Profiler.stop");
      const after = performance.now();
      for (const e of observer.takeRecords()) entries.push({ at: e.startTime, ms: e.duration, kind: e.detail?.kind });
      observer.disconnect();
      // The profile's clock mapped to performance.now() by the profile's own
      // end, read beside the stop: process.hrtime is not the profiler's clock
      // everywhere (on macOS the profiler counts time asleep and hrtime does
      // not, so after a sleep the two drift apart by minutes and no sample
      // lands in any turn).
      const offset = profile.endTime / 1000 - (before + after) / 2;
      const gcIds = new Set(profile.nodes.filter((nd) => nd.callFrame.functionName === "(garbage collector)").map((nd) => nd.id));
      let ts = profile.startTime;
      for (let i = 0; i < profile.samples.length; i++) {
        ts += profile.timeDeltas[i];
        const isGc = gcIds.has(profile.samples[i]) ? 1 : 0;
        at.push(ts / 1000 - offset); gc.push(isGc); collectorSamples += isGc;
      }
    },
    async close() { await this.stop(); session?.disconnect(); session = null; },
    /** The collector's sampled share of a turn [from, to] (performance.now())
     *  whose reading is `reading` ms: { ms, samples, collectorSamples }. */
    share(from, to, reading = to - from) {
      const i0 = firstAtOrAfter(from), i1 = firstAtOrAfter(to + 1e-9);
      let c = 0;
      for (let i = i0; i < i1; i++) c += gc[i];
      const n = i1 - i0;
      const enough = n >= reading / (MIN_SAMPLE_SPACING * intervalMs);
      return { ms: n && enough ? (reading * c) / n : 0, samples: n, collectorSamples: c, starved: !enough };
    },
    /** Full collections' marking windows, [from, to], for the log only. */
    markingWindows() {
      const out = [];
      let open = null;
      for (const g of [...entries].sort((x, y) => x.at - y.at)) {
        if (g.kind === constants.NODE_PERFORMANCE_GC_INCREMENTAL) { if (open === null) open = g.at; }
        else if (g.kind === constants.NODE_PERFORMANCE_GC_MAJOR) { out.push([open ?? g.at, g.at + g.ms]); open = null; }
      }
      if (open !== null) out.push([open, Infinity]);
      return out;
    },
    stats: () => ({ samples: at.length, collectorSamples }),
  };
}

// Each long gap of a gapMeter (its `long` list) read less the collector's
// sampled share of it: the worst such reading, with the gap's own figures,
// and every gap that fell in a marking window, for the log.
export function worstLessSampled(long, meter) {
  const windows = meter.markingWindows();
  let worst = { own: 0, reading: 0, collector: 0, samples: 0, marking: false };
  const inMarking = [];
  for (const [a, b, reading] of long) {
    const s = meter.share(a, b, reading);
    const marking = windows.some(([p, q]) => b >= p && a <= q);
    const g = { own: reading - s.ms, reading, collector: s.ms, samples: s.samples, starved: s.starved, marking, from: a };
    if (marking) inMarking.push(g);
    if (g.own > worst.own) worst = g;
  }
  return { worst, inMarking, windows };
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
// so where there is no schedstat the ours clock reads it only in proportion
// to the cores that sat idle meanwhile. A host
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

// Whether the ours clock reads a blocking wait on this host right now: always
// with schedstat; elsewhere only while the host has idle cores (see oursMs),
// so a control that proves a blocking wait fails a bound runs when this holds
// and says why it did not otherwise. Probed with a real wait of `ms`.
export function blockingWaitVisible(ms = 40) {
  if (SCHEDSTAT) return true;
  const t = oursMs();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  return oursMs() - t >= ms / 2;
}
