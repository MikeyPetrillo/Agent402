#!/usr/bin/env node
// The readers a crawl cycle invalidates (the listing snapshot, the routable
// summaries, the directory rows, the tool list, the categories, the payee
// maps, the market picture and route queries) rebuild without a long turn of
// our own work.
//
// After the timing merge, the "readers after the cycle" stage of
// scripts/test-crawl-cycle-heap-turns.js read turns of 31 to 137 ms of our own
// work: the categories reader flattened the whole directory in one turn when it
// held no fresh rows (every row screened for serving, screenToolForServe), the
// market rebuild classified in slices of its own 20 ms, the snapshot and
// directory builds in 8 ms slices of their own and a route query in its own
// 8 ms, all queued in the same turn, and the seller payee folds stepped every
// 2,000 rows. Each now takes its slices from the shared background turn
// (sharedSliceUntil, src/x402-index.js), the categories reader awaits the
// sliced flatten and counts in slices, and the payee folds step every 256
// rows. This suite stores a production-shaped index with all-new rows (as a
// cycle of changed documents leaves it), runs every reader at once, and pins:
//   1. no turn holds more than the bound of our own work: each turn read on the
//      ours clock (gapMeter, scripts/lib/ours-clock.js) less the collector's
//      reported pauses inside it, every collection marking inside one
//      (scripts/lib/collector-pauses.js), so neither a loaded host nor a full
//      collection's marking, which no pause entry would report as steps,
//      reads as our work. The pass is taken up to three times, each over
//      all-new rows, and stops at the first under the bound: a hold that is
//      in the code is in all three (the control puts one in each and every
//      one reads over the bound), a turn a loaded shared runner stretched
//      is not (19.1 ms once against 14 ms, the same code under it twice);
//   2. the categories the sliced reader answers are the one-turn reader's, in
//      the same order, and the tool list and snapshot answer as before.
// Mutation-checked: the categories reader put back on the one-turn flatten
// fails (5); the readers' shared-turn slicing reverted (9d9dfd500's
// source, with the route query's own post-sort and ordering steps run whole)
// fails (1); a flatten slice of 6 ms fails (4). Offline.
import "./lib/offline-stores.js";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { cpus } from "node:os";
import { threadCpuMs, baselineMs, bound, gapMeter, offCpuShare, oursMs, OURS_READING } from "./lib/ours-clock.js";
import { markInPauses, pauseLog } from "./lib/collector-pauses.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The directory build's per-row cost (section 3) is read in a child process
// of its own that never changes the collector's flags: a flag set at run time
// is not undone by setting it back, and the build is judged as production
// runs it, under V8's default collector. The child runs the same fixture and
// readers, judges section 3 alone and exits.
const ROWS_CHILD = process.env.READERS_TURNS_ROWS_CHILD === "1";
// Set before the fixture is built: the collector marks in reported pauses only.
if (!ROWS_CHILD) markInPauses();

process.env.X402_INDEX_CRAWL = "off";
process.env.MPP_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
process.env.INDEX_INJECTION_OFFLOAD = "off";
let n = 0;
let judging = !ROWS_CHILD; // the child judges section 3 only
const ok = (c, m) => { if (!judging) return; n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const idx = await import("../src/x402-index.js");
const { buildRoutePerfFixture } = await import("./lib/route-perf-fixture.js");
const cache = idx._cacheForTests();
const SELLERS = Number(process.env.READERS_TURNS_SELLERS || 2000);
const base = new Map();
buildRoutePerfFixture({ sellers: SELLERS, toolsTarget: SELLERS * 33, cache: { set: (o, e) => base.set(o, e.tools) } });
{
  let k = 0;
  for (const ts of base.values()) {
    if (k++ % 3) continue;
    for (const t of ts) { let d = t.description; while (d.length < 400) d += ` ${t.description} returns json. Use it for ${t.name}.`; t.description = d; }
  }
}
const settle = async () => {
  for (;;) { const s = idx._routeIndexStatsForTest(); if (!s.pending && !s.partial) break; await new Promise((r) => setImmediate(r)); }
  await idx._internSettledForTests(); await idx.servePrewarmIdle(); await idx._routeIndexSettledForTest();
};
const storeAll = (tag) => { for (const [o, ts] of base) cache.set(o, { manifest: { name: `Seller ${o.slice(8, 20)}`, homepage: o }, tools: ts.map((t) => ({ ...t, description: `${t.description} ${tag}` })), fetchedAt: Date.now(), error: null, history: [1, 1, 1] }); };
// The host's idle and total core time, summed over its cores (offCpuShare's input).
const idleCores = () => { let i = 0, t = 0; for (const c of cpus()) { const x = c.times; i += x.idle; t += x.idle + x.user + x.sys + x.nice + x.irq; } return { i, t }; };
const ctx = { baseUrl: "https://self.example", catalog: {}, prices: {}, network: "eip155:8453", toolCount: 0, walletName: "self" };
const readers = async () => {
  const out = {};
  await idx.indexSnapshotAsync(ctx).then((s) => { out.sellers = s.sellers.length; });
  await idx.warmRoutableSellerSummaries();
  await idx.indexRowsReady({}); await idx._indexRowsSettledForTest();
  out.tools = (await idx.allIndexedToolsAsync({ limit: 50 })).tools?.length ?? null;
  out.categories = await idx.indexedToolCategoriesAsync("");
  await idx.allPayToOriginsAsync(); await idx.allPayToPricesAsync();
  out.market = await idx.ecosystemMarket({});
  out.queries = [];
  for (const q of ["weather forecast json", "convert csv to json", "token price quote"]) out.queries.push((await idx.routeQueryAsyncInThread({ ...ctx, query: q })).results?.length ?? null);
  return out;
};

// A first store and its readers (as a server that has served before), then
// all-new rows: the measured pass.
storeAll("a"); await settle(); await readers();
storeAll("b"); await settle();
// READERS_TURNS_PROFILE=1 prints the functions that filled the longest turns.
let session = null;
if (process.env.READERS_TURNS_PROFILE === "1") {
  const { Session } = await import("node:inspector/promises");
  session = new Session(); session.connect(); await session.post("Profiler.enable"); await session.post("Profiler.setSamplingInterval", { interval: 250 }); await session.post("Profiler.start");
}
const LIMIT = bound(12, 0.8);
// One measured pass of every reader: its answers and its turns. `holdMs`
// (the control) blocks one turn inside the pass for that long.
const measuredPass = async ({ holdMs = 0 } = {}) => {
  let held = false;
  const meter = gapMeter(1, { lessCollector: true });
  if (holdMs) setImmediate(() => { held = true; const until = oursMs() + holdMs; let spun = 0; while (oursMs() < until) { for (let k = 0; k < 200_000; k++) spun += k & 1; } });
  const got = await readers();
  const gaps = meter.stop();
  return { got, gaps, held, own: gaps.worstLessCollector, collector: gaps.collectorInWorst };
};
// Up to three passes, each over all-new rows (the first's are stored above),
// stopping at the first whose worst turn is under the bound. With the
// profiler on, one pass: its turns are the ones printed. The child that
// judges section 3 takes one pass too: it judges no turn.
const passes = [];
for (const tag of ["b", "b2", "b3"]) {
  if (passes.length) { storeAll(tag); await settle(); }
  passes.push(await measuredPass());
  if (session || ROWS_CHILD || passes.at(-1).own <= LIMIT.ms) break;
}
const last = passes.at(-1), best = passes.reduce((x, y) => (y.own < x.own ? y : x));
const { got, gaps } = last;
const worst = { own: best.own, collector: best.collector };
const readings = passes.map((p) => `${p.own.toFixed(1)} ms`).join("; ");
if (session) {
  const b = performance.now(); const { profile: p } = await session.post("Profiler.stop"); const a = performance.now();
  const offset = p.endTime / 1000 - (a + b) / 2;
  const nodes = new Map(p.nodes.map((x) => [x.id, x])), parent = new Map();
  for (const x of p.nodes) for (const c of x.children || []) parent.set(c, x.id);
  const fr = (x) => `${x.callFrame.functionName || "(anon)"} ${x.callFrame.url.split("/").pop()}:${x.callFrame.lineNumber + 1}`;
  let t = p.startTime; const at = p.samples.map((_, i) => (t += p.timeDeltas[i]) / 1000 - offset);
  for (const [from, to, reading] of [...gaps.long].sort((x, y) => y[2] - x[2]).slice(0, 4)) {
    const turn = { from, to, own: reading };
    const m = new Map();
    for (let i = 0; i < at.length; i++) {
      if (at[i] < turn.from || at[i] > turn.to) continue;
      const chain = []; let id = p.samples[i];
      while (id != null) { const x = nodes.get(id); if (/\/src\//.test(x.callFrame.url)) chain.push(fr(x)); id = parent.get(id); }
      const k = chain.reverse().slice(0, 5).join(" > ") || fr(nodes.get(p.samples[i])); m.set(k, (m.get(k) || 0) + 1);
    }
    console.log(`# turn ${turn.own.toFixed(1)} ms: ${[...m].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, c]) => `${c}x ${k}`).join(" || ")}`);
  }
}
console.log(`# readers after all-new rows: ${gaps.long.length} turns of 5 ms or more; worst ${worst.own.toFixed(1)} ms of our own work (${(worst.own + worst.collector).toFixed(1)} ms with the collector's ${worst.collector.toFixed(1)} ms of reported pauses in it; worst turn ${gaps.worst.toFixed(1)} ms with them; ${gaps.worstWall.toFixed(1)} ms wall)`);
ok(got.sellers > SELLERS * 0.9 && got.categories.length > 5 && got.queries.every((x) => x > 0), `control: every reader answered (${got.sellers} sellers, ${got.categories.length} categories, ${got.queries.join("/")} query results)`);
ok(worst.own <= LIMIT.ms, `no turn of the readers holds ${LIMIT.ms} ms of our own work, the collector's reported pauses aside, in one of up to three passes over all-new rows (worst ${readings}; ${LIMIT.note})`);
// CONTROL: three passes do not hide a hold that is in the code. A turn that
// blocks for 8 ms more than the bound, put inside each of three passes, reads
// over the bound in every one, so the same best of three fails on it.
if (!ROWS_CHILD) {
  const HOLD_MS = LIMIT.ms + 8;
  const held = [];
  for (let k = 0; k < 3; k++) held.push(await measuredPass({ holdMs: HOLD_MS }));
  ok(held.every((p) => p.held && p.own > LIMIT.ms && p.own >= HOLD_MS - 2), `control: a turn that blocks for ${HOLD_MS} ms inside the pass reads over the ${LIMIT.ms} ms bound in each of three passes (${held.map((p) => `${p.own.toFixed(1)} ms`).join("; ")}), so the best of three above would fail on one`);
}
// The same answers: the sliced categories reader against the one-turn one.
ok(isDeepStrictEqual(got.categories, idx.indexedToolCategories("")), "the sliced categories reader answers the one-turn reader's counts, in the same order");
// 3. The directory build's CPU per row. Its work is sliced, so no turn bound
// sees a costlier row: this reads the build's whole thread CPU over all-new
// rows. A listing's name compiled into a pattern per row (descriptiveSentences
// reading the name as the listing) cost about a millisecond a row and took a
// 33,858-row build from 3.8 s to 25 s; a pattern is now built only when the
// description holds the name, and kept by name. Judged on Linux with
// schedstat (CI); printed, not judged, on macOS; READERS_TURNS_JUDGE_ROWS=1
// judges it on any host.
if (!ROWS_CHILD) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, READERS_TURNS_ROWS_CHILD: "1" }, encoding: "utf8", maxBuffer: 1 << 24 });
  process.stdout.write(child.stdout || "");
  process.stderr.write(child.stderr || "");
  ok(child.status === 0, `the directory build's per-row cost, read in a process under the collector's default, holds its bound (child exit ${child.status})`);
} else {
  judging = true;
  // From the store of all-new rows to the directory rebuilt over them: the
  // route index, the store-time screen prewarm and the directory build.
  // The readers pass above can leave a directory rebuild in flight (a reader
  // that finds the directory large and stale serves it and rebuilds in the
  // background): it ends before the window opens, so the window reads this
  // build's work alone, not the tail of a rebuild over the previous rows.
  await idx._indexRowsSettledForTest();
  // This process never set a collector flag: the build is read under V8's
  // default, as production runs it. Reported pauses are still taken out.
  const pauses = pauseLog();
  const c0 = threadCpuMs(), idle0 = idleCores(), s0 = idx._serveScreenRunsForTest(), w0 = performance.now();
  storeAll("c"); await settle();
  idx._resetFlatCacheForTest?.();
  await idx.allIndexedToolsAsync({ limit: 1 }); await idx._indexRowsSettledForTest();
  const cpu = threadCpuMs() - c0, w1 = performance.now(), share = offCpuShare(idleCores(), idle0) ?? 0;
  const paused = pauses.stop().pausedIn(w0, w1);
  const ms = cpu - paused; // the build's own CPU: less the collector's reported pauses
  const rows = [...cache.values()].reduce((a, e) => a + (e.tools?.length || 0), 0);
  // Serve screens across the window (rows, and one seller name a seller): each
  // stored row once. A window that also held the previous rows' rebuild, or a
  // walk over replaced rows, reads about two a row.
  const screens = idx._serveScreenRunsForTest() - s0;
  ok(screens >= rows && screens <= rows + cache.size + 64, `the build screens each stored row once (${screens} serve screens for ${rows} rows and ${cache.size} sellers)`);
  const perRowUs = (ms * 1000) / rows;
  // ms a row: 250 us, or 1.5% of the baseline job. Not bound(), which rounds
  // to whole milliseconds: a sub-millisecond bound read 0.25 ms on every host,
  // a slower runner's baseline never moving it.
  const rowBase = baselineMs();
  const ROW = { ms: Math.max(0.25, 0.015 * rowBase), note: `bound ${Math.round(Math.max(0.25, 0.015 * rowBase) * 1000)} us: 250 us or 0.015x the ${rowBase.toFixed(1)} ms baseline, the build read on the thread's CPU clock` };
  console.log(`# store, index, prewarm and directory build over all-new rows: ${ms.toFixed(0)} ms of thread CPU for ${rows} rows (${perRowUs.toFixed(0)} us a row; ${paused.toFixed(0)} ms of reported pauses taken out of ${cpu.toFixed(0)} ms; ${share.toFixed(2)} of two cores idle across it)`);
  // Where it is judged: on Linux with schedstat (CI, which requires it) the
  // bound above (250 us a row, or 0.015x the baseline where that is more) is
  // judged on every run; on macOS the reading is printed and not judged;
  // READERS_TURNS_JUDGE_ROWS=1 judges it on any host. On macOS thread CPU is
  // not a measure of this build's work, whatever the cores' idle reading
  // says: the same build, with the same work counted (3,767,491 postings, one compaction pass walking
  // 3,640,290 ids, read at two slice lengths), read 146 to 578 us a row of
  // thread CPU, almost all of it user time, with the collector's reported
  // pauses 0.2 to 0.6 s and its sampled share 1.4% of the window. It grows with
  // how often the host preempts the thread (65,000 to 189,000 involuntary
  // switches across the window on a host other processes kept loaded, two
  // cores' idle reading 1.00 across 270 and 293 us builds), and a small job on
  // the same thread in the same window (the baseline job, or the serve screen
  // over 60 rows) read 0.9 to 1.3 times its quiet cost: the build's working
  // set is refilled after each preemption and a small one is not.
  const judged = OURS_READING.startsWith("wall") || process.env.READERS_TURNS_JUDGE_ROWS === "1";
  ok(rows > 50_000, `control: the build covers every stored row (${rows} rows)`);
  if (judged) ok(perRowUs <= ROW.ms * 1000, `the directory build over all-new rows costs at most ${(ROW.ms * 1000).toFixed(0)} us of thread CPU a row (${perRowUs.toFixed(0)} us; ${ROW.note})`);
  else console.log(`# not judged: printed only on macOS (judged on Linux with schedstat, or with READERS_TURNS_JUDGE_ROWS=1); ${share.toFixed(2)} of two cores idle across it`);
  process.exit(0);
}
// 4. The directory flatten's own share of a turn: each of its slices holds at
// most FLATTEN_SLICE_MS (4 ms) of thread CPU plus the one step (a row) it was
// in when the clock ran out, so a query or a reader queued in the same turn
// keeps room in the shared 6 ms. Read per slice on the thread's CPU clock
// through the flatten's slice seam, with each step's cost in the same pass on
// the same clock, so the bound is as fast or slow as this runner is:
//   - a slice's work before its last step began is under the 4 ms (the clock
//     was read under the bound there, and thread CPU never runs ahead of the
//     wall clock the slice reads);
//   - a whole slice is at most 4 ms plus 1.5 times the flatten's
//     fifth-longest step (each slice overruns by its own last step).
// A flatten that took the whole 6 ms turn holds about 6 ms before its last step
// (and its slices about 6 ms plus a step).
{
  const slices = [], before = [], steps = [], beforeWall = [];
  let at = null, last = null, stepStart = null, atW = null, lastW = null, stepStartW = null;
  idx.__setFlattenSliceObserverForTest((edge) => {
    const c = threadCpuMs(), w = performance.now();
    if (edge === "start") { at = last = c; atW = lastW = w; stepStart = stepStartW = null; return; }
    if (edge === "step") { if (last !== null) { steps.push(c - last); stepStart = last; stepStartW = lastW; } last = c; lastW = w; return; }
    if (at !== null) { slices.push(c - at); before.push(stepStart === null ? 0 : stepStart - at); beforeWall.push(stepStartW === null ? 0 : stepStartW - atW); at = last = stepStart = atW = lastW = stepStartW = null; }
  });
  storeAll("d"); await settle();
  idx._resetFlatCacheForTest?.();
  await idx.allIndexedToolsAsync({ limit: 1 }); await idx._indexRowsSettledForTest();
  idx.__setFlattenSliceObserverForTest(null);
  const SHARE_MS = 4, CLOCK_READ_MS = 0.05; // two readings of the thread clock
  // The worst few slices may hold a collection; each bound reads the fifth longest.
  const fifthOf = (xs) => [...xs].sort((a, b) => b - a)[Math.min(4, xs.length - 1)] ?? 0;
  const top = (xs, d) => [...xs].sort((a, b) => b - a).slice(0, 6).map((x) => x.toFixed(d)).join(", ");
  const fifth = fifthOf(slices), fifthBefore = fifthOf(before), fifthStep = fifthOf(steps);
  const limit = SHARE_MS + 1.5 * fifthStep;
  console.log(`# directory flatten: ${slices.length} slices; longest ${top(slices, 1)} ms of thread CPU (before the last step ${top(before, 2)} ms); ${steps.length} steps, longest ${top(steps, 2)} ms`);
  ok(steps.length > slices.length * 10 && fifthStep > 0 && before.length === slices.length, `control: the flatten's steps are read on the same clock (${steps.length} steps over ${slices.length} slices, fifth-longest step ${fifthStep.toFixed(2)} ms)`);
  // Whether a slice stops at the first step past its share is a fact about the
  // clock the slice reads (performance.now), so it is judged on that clock:
  // a step begins only after a reading under the bound, every slice, with no
  // allowance for a collection. Thread CPU (getrusage on Linux, which lags the
  // running thread's last tick) bounds the whole slice above, not this edge.
  const maxBeforeWall = beforeWall.reduce((m, x) => Math.max(m, x), 0);
  ok(slices.length > 20 && beforeWall.length === slices.length && maxBeforeWall < SHARE_MS + CLOCK_READ_MS, `the directory flatten's slices each stop at the first step past its 4 ms share (longest wall time before the last step ${maxBeforeWall.toFixed(2)} ms; thread CPU fifth-longest ${fifthBefore.toFixed(2)} ms, not judged)`);
  ok(slices.length > 20 && fifth <= limit, `the directory flatten holds at most its 4 ms share of a turn, plus 1.5 times its fifth-longest step (fifth-longest of ${slices.length} slices ${fifth.toFixed(1)} ms, bound ${limit.toFixed(2)} ms)`);
}
// 5. The categories reader itself yields: over a cold directory it awaits the
// sliced flatten and counts in slices, so other turns run while it works.
// Counted directly (a turn counter on setImmediate), not through the turn
// bound above, which a one-turn categories pass can stay under on this
// fixture.
{
  storeAll("e"); await settle();
  idx._resetFlatCacheForTest?.();
  let turns = 0, running = true;
  const tick = () => { if (!running) return; turns++; setImmediate(tick); };
  setImmediate(tick);
  const cats = await idx.indexedToolCategoriesAsync("");
  running = false;
  ok(cats.length > 5 && turns >= 10, `the categories reader runs across turns over a cold directory (${turns} other turns ran while it worked)`);
  ok(isDeepStrictEqual(cats, idx.indexedToolCategories("")), "control: its counts are the one-turn reader's");
}
console.log(`test-readers-turns: ${n} passed`);
process.exit(0);
