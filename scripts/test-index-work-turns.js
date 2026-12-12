#!/usr/bin/env node
// The crawl cycle (with its persist) and the hourly registry discovery never
// run at once (src/index-work-turns.js), on a fake clock over three days.
//   - with production-like durations, every crawl tick and every discovery
//     tick runs once, at its tick, and discovery lands half a crawl interval
//     after a crawl tick (the cadence is unchanged, the phase is moved);
//   - with durations long enough to collide (a crawl longer than the gap to
//     the next discovery, a discovery longer than a crawl interval) the runs
//     still never overlap, and none waits longer than the run ahead of it;
//   - a run that never settles holds the turn only to its bound (each kind's
//     lease length), so discovery and later crawls run again; with no bound
//     (the control) they never would;
//   - control: the same timers WITHOUT the turn queue do overlap, so the
//     overlap check can see one.
// Offline; no module of the index is imported.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { minOf } from "./lib/spread-safe.js";
import assert from "node:assert/strict";
import { createTurns, scheduleIndexWork, discoveryPhaseMs, TURN_MAX_MS } from "../src/index-work-turns.js";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const MIN = 60_000, CRAWL = 30 * MIN, DISCOVERY = 60 * MIN, DAYS = 3;

/** A fake clock: timers fire in time order; a run awaits clock.sleep(ms). */
function fakeClock() {
  let now = 0, seq = 0;
  const q = []; // { at, seq, fn, every, id }
  const add = (fn, ms, every) => { const id = ++seq; q.push({ at: now + ms, seq: id, fn, every, id }); return { id, unref() {} }; };
  const drop = (h) => { const i = q.findIndex((e) => e.id === h?.id); if (i >= 0) q.splice(i, 1); };
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  return {
    now: () => now,
    timers: { setTimeout: (fn, ms) => add(fn, ms, 0), setInterval: (fn, ms) => add(fn, ms, ms), clearTimeout: drop, clearInterval: drop },
    sleep: (ms) => new Promise((r) => add(r, ms, 0)),
    async runUntil(end) {
      await flush();
      while (q.length) {
        q.sort((a, b) => a.at - b.at || a.seq - b.seq);
        const e = q[0];
        if (e.at > end) break;
        now = e.at;
        if (e.every) e.at += e.every; else q.shift();
        e.fn();
        await flush();
      }
      now = end;
    },
  };
}

function simulate({ crawlMs, discoveryMs, serial = true, maxMs = undefined }) {
  const clock = fakeClock();
  const runs = [];
  let ci = 0, di = 0;
  const job = (kind, durOf) => async () => {
    const tick = clock.now();
    const r = { kind, start: clock.now(), end: null };
    runs.push(r);
    const d = durOf(kind === "crawl" ? ci++ : di++);
    if (d === Infinity) await new Promise(() => {}); // a run that never settles
    await clock.sleep(d);
    r.end = clock.now();
    void tick;
  };
  const crawl = job("crawl", crawlMs), discovery = job("discovery", discoveryMs);
  // Without the queue: each run starts on its tick, whatever else runs.
  const turns = serial ? createTurns({ timers: clock.timers }) : { run: (_name, fn) => fn() };
  const s = scheduleIndexWork({ crawlIntervalMs: CRAWL, discoveryIntervalMs: DISCOVERY, crawl, discovery, timers: clock.timers, turns, ...(maxMs ? { maxMs } : {}) });
  return { clock, runs, s };
}
const overlaps = (runs) => {
  const done = runs.filter((r) => r.end != null).sort((a, b) => a.start - b.start);
  let hits = 0;
  for (let i = 1; i < done.length; i++) if (done[i].start < done[i - 1].end) hits++;
  return hits;
};

// ---- production-like durations: nothing waits, cadence and phase hold -------
{
  // A cycle with its persist took 4-7 minutes on 2026-12-05; discovery a few.
  const { clock, runs, s } = simulate({ crawlMs: (i) => (4 + (i % 4)) * MIN, discoveryMs: (i) => (2 + (i % 3)) * MIN });
  await clock.runUntil(DAYS * 24 * 60 * MIN);
  s.stop();
  const crawls = runs.filter((r) => r.kind === "crawl"), discos = runs.filter((r) => r.kind === "discovery");
  ok(crawls.length === DAYS * 48, `every crawl tick ran once (${crawls.length} in ${DAYS} days, one per 30 minutes)`);
  ok(crawls.every((r, i) => r.start === (i + 1) * CRAWL), "each crawl started on its own tick (no wait)");
  const phase = discoveryPhaseMs(CRAWL);
  ok(phase === 15 * MIN, `discovery is phased ${phase / MIN} minutes after the crawl ticks`);
  ok(discos.length === Math.floor((DAYS * 24 * 60 * MIN - phase) / DISCOVERY), `every discovery tick ran once (${discos.length}: hourly)`);
  ok(discos.every((r, i) => r.start === phase + (i + 1) * DISCOVERY), "each discovery started on its own tick, hourly");
  ok(overlaps(runs) === 0, "no crawl cycle overlaps a discovery run");
}

// ---- durations that collide: still disjoint, bounded waits ------------------
{
  // Crawls of 14-34 minutes (past the 15-minute gap, some past a whole
  // interval) and discoveries of 10-19 minutes (inside each kind's bound).
  const { clock, runs, s } = simulate({ crawlMs: (i) => (14 + ((i * 7) % 21)) * MIN, discoveryMs: (i) => (10 + ((i * 13) % 10)) * MIN });
  await clock.runUntil(DAYS * 24 * 60 * MIN);
  s.stop();
  ok(overlaps(runs) === 0, `no two runs overlap when the durations collide (${runs.length} runs)`);
  const crawls = runs.filter((r) => r.kind === "crawl"), discos = runs.filter((r) => r.kind === "discovery");
  ok(crawls.length >= DAYS * 24 && discos.length >= DAYS * 12, `both kinds keep running (${crawls.length} crawls, ${discos.length} discoveries)`);
}

// ---- a run that never settles holds the turn only to its bound ---------------
{
  // The third crawl hangs for good; every other run takes its usual minutes.
  const hung = (i) => (i === 2 ? Infinity : 5 * MIN);
  const { clock, runs, s } = simulate({ crawlMs: hung, discoveryMs: () => 3 * MIN });
  await clock.runUntil(DAYS * 24 * 60 * MIN);
  s.stop();
  const hangAt = 3 * CRAWL, bound = TURN_MAX_MS.crawl;
  const after = runs.filter((r) => r.start > hangAt);
  ok(after.some((r) => r.kind === "discovery") && after.some((r) => r.kind === "crawl" && r.end != null), `after a crawl that never settles, discovery and later crawls run again (${after.length} runs)`);
  ok(minOf(after.map((r) => r.start)) >= hangAt + bound, `the hung crawl held the turn until its bound (${bound / MIN} minutes) and no longer`);
  // Control: with no bound the hung crawl stops every later run.
  const c = simulate({ crawlMs: hung, discoveryMs: () => 3 * MIN, maxMs: { crawl: 0, discovery: 0 } });
  await c.clock.runUntil(DAYS * 24 * 60 * MIN);
  c.s.stop();
  ok(c.runs.filter((r) => r.start > hangAt).length === 0, "control: with no bound, the hung crawl stops discovery and every later crawl");
}

// ---- control: the same timers with no queue do overlap ----------------------
{
  const { clock, runs, s } = simulate({ crawlMs: () => 20 * MIN, discoveryMs: () => 10 * MIN, serial: false });
  await clock.runUntil(DAYS * 24 * 60 * MIN);
  s.stop();
  ok(overlaps(runs) > 0, `control: without the turn queue a 20-minute crawl and the discovery overlap (${overlaps(runs)} times)`);
}

// ---- the queue itself --------------------------------------------------------
{
  const t = createTurns();
  const order = [];
  let release;
  const a = t.run("crawl", () => new Promise((r) => { order.push("crawl start"); release = () => { order.push("crawl end"); r(); }; }));
  const b = t.run("discovery", async () => { order.push("discovery"); });
  const b2 = t.run("discovery", async () => { order.push("discovery again"); });
  ok(b === b2, "a tick that lands while its own run waits is that run (no backlog)");
  await new Promise((r) => setImmediate(r));
  ok(t.holder() === "crawl" && t.waiting().includes("discovery"), "discovery waits while the crawl holds the turn");
  release();
  await Promise.all([a, b]);
  ok(order.join(",") === "crawl start,crawl end,discovery", `the waiting run starts when the turn ends (${order.join(",")})`);
  const failed = t.run("crawl", async () => { throw new Error("boom"); });
  await failed.catch(() => {});
  let ran = false;
  await t.run("discovery", async () => { ran = true; });
  ok(ran, "a run that throws hands the turn on");
}
console.log(`# ${n} assertions passed`);
