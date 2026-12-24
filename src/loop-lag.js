// Event-loop lag monitor, always on.
//
// Built 2026-08-30 to answer one question with evidence instead of a hypothesis:
// seven Solana verifies failed with `fetch failed [UND_ERR_CONNECT_TIMEOUT]`
// while CDP answered from outside in 15-37 ms. A CONNECT timeout means undici's
// timer fired before a TCP connection was established - and that timer is a
// TIMER, so a blocked event loop produces exactly this error with a perfectly
// healthy network. Everything else was ruled out: rate limits return 429 (an
// answer, and their ceiling is 500 writes / 10 s), IPv6 is already forced off
// process-wide, the client uses plain fetch and so inherits that, and CDP was
// reachable throughout.
//
// We only ever instrumented BOOT (boot-profile.js, written after a 15.5 s hold),
// so a stall four hours into a container's life was invisible. This closes that:
// the next CDP timeout either coincides with a logged stall or it does not, and
// one occurrence settles which side the fault is on.
//
// Deliberately cheap: one timer, no sampling profiler, no allocation per tick.
// The measurement is the only honest one available in-process - schedule a timer
// for N ms and see how late it actually fires. Lateness IS the lag.

import { monitorEventLoopDelay, PerformanceObserver, constants as perfConstants } from "node:perf_hooks";
import { jobsDuring, turnsDuring, LONG_RUNNING_MARK } from "./active-jobs.js";

const TICK_MS = Number(process.env.LOOP_LAG_TICK_MS) || 500;
const WARN_MS = Number(process.env.LOOP_LAG_WARN_MS) || 1000;
/** The block length from which a stall is counted (LOOP_LAG_WARN_MS). */
export const stallWarnMs = () => WARN_MS;
// Blocks from this size up are COUNTED (per minute, in the [loop-stats] line)
// even though only blocks over WARN_MS get a line of their own.
const COUNT_MS = Number(process.env.LOOP_LAG_COUNT_MS) || 200;
const STATS_MS = 60_000;
// Optional context for a stall line (the oldest in-flight requests), set by
// the server once its request tracker exists. Must be cheap and never throw.
let stallContext = null;
export function setStallContext(fn) { stallContext = typeof fn === "function" ? fn : null; }
let minute = { blocks200: 0, blockedMs: 0 };
// Smoothed recent lag (EWMA over ticks), read by the load-shedding gate. It
// decays back toward zero as soon as ticks run on time again.
let lagEwma = 0;
let lastLate = 0;
// The last few ticks' lateness, newest last. One stall is one late tick; a
// loop that is saturated runs every tick late.
const RECENT_TICKS = 4;
const recentLate = [];
// Stalls over WARN_MS in the last hour (bounded), for the heartbeat's alarm.
const stallTimes = []; // [at, ms]
// A restart loads its stores and builds its indexes, and holds the loop while
// it does. A stall that ended within BOOT_STALL_MS of the process starting is
// that work: counted apart (bootStallsInWindow), never toward the hourly
// alarm. One that ends later, or one of BOOT_STALL_MAX_MS or more whenever it
// falls, counts as any other: a boot that never settles still alarms.
export const BOOT_STALL_MS = 5 * 60_000;
export const BOOT_STALL_MAX_MS = 30_000;
let processStartedAt = performance.timeOrigin;
/** Test hook: when this process is taken to have started (epoch ms). */
export function __setProcessStartForTest(at) { processStartedAt = at; }
// Two boots that are not normal, whose stalls all count: one whose stalls come
// to BOOT_STALL_TOTAL_MS or more, and one of a process that keeps restarting.
export const BOOT_STALL_TOTAL_MS = 90_000;
export const BOOTS_PER_HOUR_MAX = 6;
let repeatedBoots = false;
const inBoot = (at) => at - processStartedAt <= BOOT_STALL_MS;
export function isBootStall(at, ms) {
  if (repeatedBoots || !inBoot(at) || ms >= BOOT_STALL_MAX_MS) return false;
  let total = 0;
  for (const [t, m] of stallTimes) if (inBoot(t)) total += m;
  return total < BOOT_STALL_TOTAL_MS;
}
/** Count this start among every container's in the last hour (the shared
 *  limits store); from BOOTS_PER_HOUR_MAX on, a boot's stalls are counted like
 *  any other. A store that does not answer changes nothing. */
export async function noteBoot(limits, { now = Date.now(), member = `${process.pid}:${now}` } = {}) {
  try {
    const r = await limits.windowAdd("process-boots", "all", { windowMs: 3600_000, member, now });
    repeatedBoots = r?.ok === true && r.count >= BOOTS_PER_HOUR_MAX;
  } catch { /* the boot is taken as normal */ }
  return repeatedBoots;
}
/** The boot's own stalls in the window, for the operator's read. */
export function bootStallsInWindow(windowMs = 3600_000, now = Date.now()) {
  const rows = stallTimes.filter(([at, ms]) => now - at <= windowMs && isBootStall(at, ms));
  return { count: rows.length, maxMs: rows.reduce((m, [, ms]) => Math.max(m, ms), 0) };
}
export function stallsInWindow(windowMs = 3600_000, now = Date.now()) {
  while (stallTimes.length && now - stallTimes[0][0] > 3600_000) stallTimes.shift();
  const rows = stallTimes.filter(([at, ms]) => now - at <= windowMs && !isBootStall(at, ms));
  return { count: rows.length, maxMs: rows.reduce((m, [, ms]) => Math.max(m, ms), 0) };
}
// The last STALL_RING stalls in full (time, ms, gc ms, in-flight routes with
// their ages, background jobs), newest last, for the operator reads and the
// serving-health culprit names. Route keys are already value-free.
const STALL_RING = 50;
// The named turns a stall keeps: the three longest (turnsDuring) and the
// `gc-marking` name after them, so the marking is never the one cut.
const STALL_TURNS = 4;
const stallRing = [];
/** Record one stall (the monitor calls this; tests feed it directly). */
export function recordStall({ at = Date.now(), ms, gcMs = 0, inFlight = [], jobs = [], turns = [] } = {}) {
  const row = { at: new Date(at).toISOString(), atMs: at, ms: Math.round(Number(ms) || 0), gcMs: Math.round(Number(gcMs) || 0), inFlight: [...inFlight].slice(0, 5).map(String), jobs: [...jobs].slice(0, 5).map(String), turns: [...turns].slice(0, STALL_TURNS).map(String) };
  row.mostlyGc = gcDominated(row);
  stallTimes.push([at, row.ms]); if (stallTimes.length > 1000) stallTimes.shift();
  stallRing.push(row); if (stallRing.length > STALL_RING) stallRing.shift();
  return row;
}
/** A stall that was mostly garbage collection: GC time at least half of it. */
export function gcDominated({ ms, gcMs } = {}) {
  const m = Number(ms) || 0, g = Number(gcMs) || 0;
  return m > 0 && g * 2 >= m;
}
/** Whether any recorded stall's block overlaps [fromMs, toMs] (epoch ms). */
export function stallOverlapping(fromMs, toMs) {
  for (const r of stallRing) if (r.atMs - r.ms <= toMs && r.atMs >= fromMs) return true;
  return false;
}
/** The last stalls, newest first (copies, without the internal epoch field). */
export function recentStalls() {
  return stallRing.slice().reverse().map(({ atMs, ...r }) => ({ ...r, inFlight: [...r.inFlight], jobs: [...r.jobs], turns: [...r.turns] }));
}
/**
 * ALERT_STALL_MS: one stall at least this long in the last hour degrades
 * serving health. Default 5000; "off" (or 0) disables the single-stall alarm.
 */
export function stallAlarmMsFromEnv(raw = process.env.ALERT_STALL_MS) {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "off" || v === "0") return 0;
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? n : 5000;
}
/** One stall's cause word: "gc" when collection paused it for at least half
 *  its length, "gc-marking" when a full collection was marking through it
 *  (the runtime's marking steps run inside our turns and are reported as no
 *  pause), else "code". */
export function stallCauseOf(r) {
  if (r?.mostlyGc) return "gc";
  if (Array.isArray(r?.turns) && r.turns.includes("gc-marking")) return "gc-marking";
  return "code";
}
// The stalls of the ring at or over `minMs` in the window, read for their
// names: routes (keys without their ages), jobs (a long-running one left out:
// it overlaps the stall because it runs for long), named turns (without their
// lengths, the gc-marking name left to the cause) and the cause words, each
// ranked by how many of the stalls name it.
function stallNames(minMs, windowMs, now) {
  const routes = new Map(), jobs = new Map(), turns = new Map(), causes = new Map();
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  let count = 0, gc = 0;
  for (const r of stallRing) {
    if (now - r.atMs > windowMs || r.ms < minMs || isBootStall(r.atMs, r.ms)) continue;
    count++;
    if (r.mostlyGc) gc++;
    bump(causes, stallCauseOf(r));
    for (const k of new Set(r.inFlight.map((f) => f.replace(/\s+\d+ms( done)?$/, "")))) bump(routes, k);
    for (const j of new Set(r.jobs)) if (!j.endsWith(LONG_RUNNING_MARK)) bump(jobs, j);
    for (const t of new Set(r.turns.map((x) => x.replace(/\s+\d+ms$/, "")))) if (t !== "gc-marking") bump(turns, t);
  }
  const ranked = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => k);
  // What the stalls were: the one cause word when every stall had the same
  // one, "mixed" otherwise (null with none). A GC stall still counts: it froze
  // buyers all the same.
  const cause = count === 0 ? null : causes.size === 1 ? causes.keys().next().value : "mixed";
  return { count, gc, cause, causes: Object.fromEntries(causes), culprits: { routes: ranked(routes), jobs: ranked(jobs), turns: ranked(turns) } };
}
/**
 * The single-long-stall verdict over the last `windowMs`: whether any stall
 * reached `thresholdMs`, and the routes and jobs named by those stalls (route
 * keys without their ages), so an alarm says what to look at.
 */
export function longStallVerdict(thresholdMs, windowMs = 3600_000, now = Date.now()) {
  const { maxMs } = stallsInWindow(windowMs, now);
  const on = thresholdMs > 0;
  const named = on ? stallNames(thresholdMs, windowMs, now) : { count: 0, gc: 0, cause: null, culprits: { routes: [], jobs: [], turns: [] } };
  return { degraded: on && maxMs >= thresholdMs, thresholdMs, worstMs: maxMs, longStalls: named.count, gcStalls: named.gc, cause: named.cause, culprits: named.culprits };
}
/**
 * The verdict over every stall the `stalls` reason counts (each block of
 * `warnMs` or more, LOOP_LAG_WARN_MS) in the last `windowMs`: the routes, jobs
 * and turns they name, ranked by how many stalls name each, and their cause
 * word ("gc", "gc-marking", "code" or "mixed"; null with none).
 */
export function stallVerdict(warnMs = WARN_MS, windowMs = 3600_000, now = Date.now()) {
  const named = stallNames(warnMs, windowMs, now);
  return { warnMs, stalls: named.count, cause: named.cause, causes: named.causes, culprits: named.culprits };
}
export function recentLagMs() { return Math.round(lagEwma); }
/** How many of the last RECENT_TICKS ticks ran at least `ms` late. */
export function lateTicksRecent(ms) { return recentLate.filter((x) => x >= ms).length; }
// Garbage-collection pauses, from the runtime's own gc performance entries, so
// a stall line can say whether the time went to collection or to our code.
// Before this a [loop-lag] line could not tell the two apart: an 18.5 s stall
// on 2026-09-30 at no CPU-limit pressure left nothing to read. Kept as a small
// [startEpochMs, durationMs, kind] for the last GC_KEEP_MS, summed over a
// stall's window. Kept by age, not by count: a long block made of many short
// scavenges filled a 256-entry ring, and the next pauses evicted ones inside
// the window, so the stall under-reported its collector share (2026-11-01).
// GC_RING_MAX bounds memory on a pathological pause rate.
const GC_KEEP_MS = 120_000;
const GC_RING_MAX = 8192;
const gcEntries = [];
let gcMinute = { ms: 0, majorMs: 0, count: 0 };
const GC_MAJOR = perfConstants?.NODE_PERFORMANCE_GC_MAJOR ?? 4;
export function noteGcEntry(startEpochMs, durationMs, kind) {
  gcEntries.push([startEpochMs, durationMs, kind]);
  const horizon = Math.max(startEpochMs, Date.now()) - GC_KEEP_MS;
  let drop = 0;
  while (drop < gcEntries.length - 1 && gcEntries[drop][0] + gcEntries[drop][1] < horizon) drop++;
  if (gcEntries.length - drop > GC_RING_MAX) drop = gcEntries.length - GC_RING_MAX;
  if (drop) gcEntries.splice(0, drop);
  gcMinute.ms += durationMs; gcMinute.count++;
  if (kind === GC_MAJOR) gcMinute.majorMs += durationMs;
}
/** GC time whose pause overlaps [fromMs, toMs] (epoch ms): total, major-only, count. */
export function gcDuring(fromMs, toMs) {
  let ms = 0, majorMs = 0, count = 0;
  for (const [at, dur, kind] of gcEntries) {
    const end = at + dur;
    if (end < fromMs || at > toMs) continue;
    const overlap = Math.min(end, toMs) - Math.max(at, fromMs);
    if (overlap <= 0) continue;
    ms += overlap; count++;
    if (kind === GC_MAJOR) majorMs += overlap;
  }
  return { ms: Math.round(ms), majorMs: Math.round(majorMs), count };
}
// MARKING. The pauses above are the ones the runtime reports. While a full
// collection marks (from its start, reported as an entry of the incremental
// kind, to the pause that ends it) the runtime also does marking work on this
// thread inside whichever turn allocates, in steps of a few milliseconds one
// after another, and reports none of it: on a heap of gigabytes a turn of a
// few milliseconds of our code reads as a block of hundreds, with "gc: none"
// and no turn long enough to be named. A stall that overlaps such a window
// says so (`gc-marking` among its turns), so no block is left with no name.
const GC_INCREMENTAL = perfConstants?.NODE_PERFORMANCE_GC_INCREMENTAL ?? 8;
/** Whether a full collection was marking at some point in [fromMs, toMs] (epoch ms). */
export function markingDuring(fromMs, toMs) {
  for (let i = 0; i < gcEntries.length; i++) {
    const [at, , kind] = gcEntries[i];
    if (kind !== GC_INCREMENTAL || at > toMs) continue;
    // The pause that ended this marking: the first major entry after its start.
    let endedAt = Infinity;
    for (let j = i + 1; j < gcEntries.length; j++) if (gcEntries[j][2] === GC_MAJOR && gcEntries[j][0] >= at) { endedAt = gcEntries[j][0] + gcEntries[j][1]; break; }
    if (endedAt >= fromMs) return true;
  }
  return false;
}
/** The stall line's attribution phrase: how much of a `late` ms block was GC. */
export function gcPhrase(late, now = Date.now()) {
  const g = gcDuring(now - late - 50, now);
  if (!g.count) return " gc: none";
  return ` gc: ${g.ms}ms over ${g.count} pause${g.count === 1 ? "" : "s"}${g.majorMs ? ` (major ${g.majorMs}ms)` : ""}`;
}
const state = { worstMs: 0, worstAt: null, worstWindow: null, stalls: 0, lastStallMs: 0, lastStallAt: null, startedAt: null };

/** @returns {{worstMs:number, worstGcMs:number, worstAt:string|null, stalls:number, lastStallMs:number, lastStallAt:string|null, watching:boolean}} */
export function loopLagStatus() {
  // The collector's share of the worst block, summed when read: a gc entry
  // reaches the ring after the tick that measured the block.
  let worstGcMs = 0;
  try { if (state.worstWindow) worstGcMs = Math.min(state.worstMs, gcDuring(state.worstWindow[0], state.worstWindow[1]).ms); } catch { /* attribution is best-effort */ }
  return {
    watching: state.startedAt !== null,
    worstMs: Math.round(state.worstMs),
    worstGcMs: Math.round(worstGcMs),
    worstAt: state.worstAt,
    stalls: state.stalls,
    lastStallMs: Math.round(state.lastStallMs),
    lastStallAt: state.lastStallAt,
    lastMinute: state.lastMinute || null,
  };
}

/** Reset the high-water mark (the operator endpoint offers this; alarms do not). */
export function resetLoopLag() {
  recentLate.length = 0;
  state.worstMs = 0; state.worstAt = null; state.worstWindow = null; state.stalls = 0; state.lastStallMs = 0; state.lastStallAt = null;
}

export function startLoopLagMonitor({ tickMs = TICK_MS, warnMs = WARN_MS, statsMs = STATS_MS, log = console.warn, statsLog = console.log } = {}) {
  if (state.startedAt) return () => {};
  state.startedAt = Date.now();
  // One [loop-stats] line a minute, from this same timer (one timer total):
  // event-loop delay percentiles from the runtime's own histogram, how many
  // blocks passed COUNT_MS and their total, and heap/RSS, so a slow drift is
  // visible as well as a spike.
  let gcObs = null;
  try {
    gcObs = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) noteGcEntry(performance.timeOrigin + e.startTime, e.duration, e.detail?.kind ?? e.kind);
    });
    gcObs.observe({ entryTypes: ["gc"] });
  } catch { gcObs = null; }
  let hist = null;
  try { hist = monitorEventLoopDelay({ resolution: 10 }); hist.enable(); } catch { hist = null; }
  let statsDue = Date.now() + statsMs;
  const emitStats = () => {
    const mem = process.memoryUsage();
    const ms = (ns) => Math.round(ns / 1e6);
    const h = hist ? `p50=${ms(hist.percentile(50))}ms p99=${ms(hist.percentile(99))}ms max=${ms(hist.max)}ms` : "hist=n/a";
    state.lastMinute = { p50: hist ? ms(hist.percentile(50)) : null, p99: hist ? ms(hist.percentile(99)) : null, max: hist ? ms(hist.max) : null, blocks200: minute.blocks200, blockedMs: Math.round(minute.blockedMs), heapMb: Math.round(mem.heapUsed / 1048576), rssMb: Math.round(mem.rss / 1048576), at: new Date().toISOString() };
    statsLog(`[loop-stats] ${h} blocks>=${COUNT_MS}ms=${minute.blocks200} blocked=${Math.round(minute.blockedMs)}ms gc=${Math.round(gcMinute.ms)}ms major=${Math.round(gcMinute.majorMs)}ms heap=${state.lastMinute.heapMb}MB rss=${state.lastMinute.rssMb}MB`);
    minute = { blocks200: 0, blockedMs: 0 };
    gcMinute = { ms: 0, majorMs: 0, count: 0 };
    if (hist) hist.reset();
  };
  let expected = Date.now() + tickMs;
  const timer = setInterval(() => {
    const now = Date.now();
    if (now >= statsDue) { statsDue = now + statsMs; try { emitStats(); } catch { /* stats are best-effort */ } }
    const late = now - expected;          // how much later than scheduled it ran
    expected = now + tickMs;
    lastLate = Math.max(0, late);
    recentLate.push(lastLate); if (recentLate.length > RECENT_TICKS) recentLate.shift();
    lagEwma = lagEwma * 0.6 + lastLate * 0.4;
    if (late <= 0) return;
    if (late > state.worstMs) { state.worstMs = late; state.worstAt = new Date(now).toISOString(); state.worstWindow = [now - late - 50, now]; }
    if (late >= COUNT_MS) { minute.blocks200++; minute.blockedMs += late; }
    if (late >= warnMs) {
      state.stalls++; state.lastStallMs = late; state.lastStallAt = new Date(now).toISOString();
      // One line, with the number, so it can be correlated against a payment
      // failure by timestamp. The in-flight list names what was being served,
      // the jobs list the background work running (or ending) inside the
      // stall; the stall profiler (src/stall-profiler.js) names the code.
      // `turns` names the longest synchronous turns and spans timed inside the
      // window (contained() callbacks, src/active-jobs.js), so a stall with no
      // request and no leased job still says which turn held the thread.
      let inFlight = [], jobs = [], turns = [], gcMs = 0;
      try { const c = stallContext ? stallContext({ fromMs: now - late - 50 }) : null; if (Array.isArray(c)) inFlight = c; } catch { /* context is best-effort */ }
      try { jobs = jobsDuring(now - late - 50, now); } catch { /* context is best-effort */ }
      try { turns = turnsDuring(now - late - 50, now); } catch { /* context is best-effort */ }
      try { if (markingDuring(now - late - 50, now)) turns = [...turns, "gc-marking"]; } catch { /* attribution is best-effort */ }
      let gc = "";
      try { gc = gcPhrase(late, now); gcMs = gcDuring(now - late - 50, now).ms; } catch { /* attribution is best-effort */ }
      try { recordStall({ at: now, ms: late, gcMs, inFlight, jobs, turns }); } catch { stallTimes.push([now, Math.round(late)]); }
      const ctx = `${inFlight.length ? ` in-flight: ${inFlight.join(", ")}` : ""}${jobs.length ? ` jobs: ${jobs.join(", ")}` : ""}${turns.length ? ` turns: ${turns.join(", ")}` : ""}`;
      log(`[loop-lag] event loop blocked ${Math.round(late)}ms (stall #${state.stalls})${gc}${gcDominated({ ms: late, gcMs }) ? " (mostly garbage collection)" : ""} - in-flight sockets can hit connect timeouts while this lasts${ctx}`);
    }
  }, tickMs);
  // Never hold the process open: a diagnostic must not change shutdown.
  if (typeof timer.unref === "function") timer.unref();
  return () => { clearInterval(timer); if (hist) hist.disable(); if (gcObs) gcObs.disconnect(); state.startedAt = null; };
}
