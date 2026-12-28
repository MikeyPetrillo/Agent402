// The stall sources the production profiler named on 2026-09-25, each moved
// off a single synchronous turn. Offline.
//   1. The tool directory (/marketplace/tools, /api/index/tools) on a
//      production-sized index: a stale directory is served at once and rebuilt
//      in the background without holding the loop, and the rebuilt rows are
//      identical to a synchronous build.
//   2. The /revenue series is built across turns and its buyer figures share
//      one read of the payment history (source pins: the ledger needs a
//      populated database).
//   3. The per-page chain strip is memoized on its inputs (source pin).
// And the holds a production-sized crawl cycle showed locally (2026-11-04),
// each now taken in steps with the one-pass answer: the payTo scans the
// boards refresh (1d), one large seller's listing row, routable summary,
// service key and template matching (1e), the Base board's registry walk
// (1f), and the cache files written without a state database (1g).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { oursMs, leastOurs, timeOurs, OURS_READING, gapMeter } from "./lib/ours-clock.js";
import "./lib/uncapped-sellers.js"; // seeds a 30,000-tool seller past the per-seller cap
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { serverSource, indexSource } from "./lib/server-source.js";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
// A Solana address that decodes to 32 bytes (a payee is kept only then,
// src/payee-address.js), one per tag and number.
const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const solAddr = (tag, i) => {
  const bytes = [...createHash("sha256").update(`${tag}${i}`).digest()];
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex")), out = "";
  while (n > 0n) { out = B58_ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
};
// Addresses that decode with their checksums (the all-zero key of each family).
const XLM_ZERO = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", ALGO_ZERO = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ";
// Loop gaps below are read on the ours clock (scripts/lib/ours-clock.js): the
// smaller of a gap's wall length and the time the thread had a core inside
// it. A host busy with other suites deschedules the thread mid-turn, and that
// wait is not a hold by this code.
const GAP_MS = Number(process.env.OFFLOAD_GAP_MS || 120);
// How many event-loop turns a piece of work advanced in: `counter` is the
// work's own step count, sampled once a turn until `work` settles. A pass
// taken in one turn advances in one, however many steps it counts.
async function turnsAdvancing(counter, start) {
  let done = false, turns = 0, seen = counter();
  const p = Promise.resolve(start()).finally(() => { done = true; });
  // The turn that started the work counts as one if it advanced it.
  if (counter() !== seen) { turns++; seen = counter(); }
  while (!done) {
    await new Promise((r) => setImmediate(r));
    const now = counter();
    if (now !== seen) { turns++; seen = now; }
  }
  return { turns, value: await p };
}

process.env.X402_INDEX_CRAWL = "off";
// The heap before the index module is imported: the test's own modules. The
// retained heap ceiling below (1b) bounds what the index adds over it (its
// modules, its import-time state, and the fixture's rows), per stored tool
// plus a fixed allowance. Read before the import, so a block the index
// allocates at import, as on its first store, is counted.
const heapBeforeFixtureMb = await (async () => {
  const v8 = await import("node:v8"); const vm = await import("node:vm");
  v8.setFlagsFromString("--expose-gc");
  const gc = globalThis.gc || vm.runInNewContext("gc");
  globalThis.gc ||= gc;
  gc(); gc();
  return process.memoryUsage().heapUsed / 1048576;
})();
const x = await import("../src/x402-index.js");
// And after it: the index module's own import-time state, before the fixture.
const heapAfterImportMb = (() => { const gc = globalThis.gc; gc(); gc(); return process.memoryUsage().heapUsed / 1048576; })();
const { buildRoutePerfFixture } = await import("./lib/route-perf-fixture.js");
const { servePayeeFields } = await import("../src/payee-proof.js");
const cache = x._cacheForTests();
const { ctx: routeCtx } = buildRoutePerfFixture({ cache: { set: (o, e) => cache.set(o, { ...e, fetchedAt: 1, history: [1] }) } });
const digest = (r) => createHash("sha256").update(JSON.stringify([r.total, r.matched, r.results])).digest("hex");

// --- 1. the directory
{
  const first = x.allIndexedTools({ limit: 200, offset: 5000 });
  ok(first.total > 100_000, `the directory is production-sized (${first.total} rows)`);
  // Replace one seller's entry: the memo is now stale.
  const [origin, v] = [...cache.entries()].find(([, e]) => (e.tools || []).length > 3);
  const renamed = { ...v, tools: v.tools.map((t, i) => (i === 0 ? { ...t, name: "offload-stalls-marker", description: "offload stalls marker row for the test" } : t)) };
  cache.set(origin, renamed);
  // Timed on a plain page read: a search read first builds each row's search
  // text, which is its own cost (asserted below) and not what this measures.
  // An inline rebuild of this directory is 160 ms+ locally; the stale read is
  // a slice of the rows already built.
  // Synchronous, so read as the time the thread had a core, least of three
  // reads (each is the stale slice again; the rebuild runs on later turns).
  const staleMs = leastOurs(() => x.allIndexedTools({ limit: 100, offset: 1000 })).ms;
  const stale = x.allIndexedTools({ search: "offload-stalls-marker", limit: 5 });
  let worst = 0, last = performance.now(), lastOurs = oursMs();
  const iv = setInterval(() => { const now = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(now - last, c - lastOurs)); last = now; lastOurs = c; }, 1);
  ok(stale.matched === 0, "the stale directory is served while the rebuild runs (the change is not in it yet)");
  ok(staleMs < 150, `serving it does not wait on a rebuild (${Math.round(staleMs)} ms)`);
  await x._indexRowsSettledForTest();
  clearInterval(iv);
  ok(worst < GAP_MS, `the background rebuild never held the loop past ${GAP_MS} ms (worst ${Math.round(worst)} ms)`);
  const fresh = x.allIndexedTools({ search: "offload-stalls-marker", limit: 5 });
  ok(fresh.matched === 1, "the rebuilt directory carries the change");
  // Judged by work, not wall time: a shared runner's clock is not a measure.
  const builds0 = x._directoryHayBuildsForTest();
  x.allIndexedTools({ search: "offload-stalls-marker", limit: 5 });
  const rebuilt = x._directoryHayBuildsForTest() - builds0;
  ok(rebuilt === 0, `a repeat directory search reuses each row's search text (${rebuilt} rebuilt)`);
  // The background rows equal a synchronous build of the same cache.
  const bg = digest(x.allIndexedTools({ limit: 300, offset: 40_000 }));
  x._resetFlatCacheForTest(); x._resetIndexRowsForTest();
  const sync = digest(x.allIndexedTools({ limit: 300, offset: 40_000 }));
  ok(bg === sync, "background and synchronous builds produce the same rows in the same order");
  (() => {
    // The rebuild's join of our rows to the outside rows and its count of our
    // rows each walk the whole directory: a step at a time, never one step the
    // directory's size (each was, behind the interleave). In a function of its
    // own: a block's locals in this module's body stay in its suspended frame
    // until the heap reading below (4 MB of rows and source text).
    const ours = Array.from({ length: 300 }, (_, i) => ({ ours: true, i })), outside = Array.from({ length: 40_000 }, (_, i) => ({ ours: i % 1000 === 0, i }));
    let steps = 0, r;
    const join = x._joinedRowsStepsForTest(ours, outside);
    while (!(r = join.next()).done) steps++;
    ok(steps >= 2 && r.value.length === ours.length + outside.length && r.value[0] === ours[0] && r.value[300] === outside[0] && r.value.at(-1) === outside.at(-1), `the rebuild joins our rows and the outside rows a step at a time (${steps} steps, order kept)`);
    let countSteps = 0;
    const count = x._oursCountStepsForTest(r.value);
    while (!(r = count.next()).done) countSteps++;
    ok(countSteps >= 2 && r.value === 340, `and counts our rows a step at a time (${countSteps} steps, ${r.value} rows)`);
    const src = indexSource();
    const build = src.slice(src.indexOf("function startIndexRowsBuild("), src.indexOf("function indexRowsFresh("));
    ok(/runSlicedAsync\(joinedRowsSteps\(ourTools, flat\)\)/.test(build) && /runSlicedAsync\(oursCountSteps\(rows\)\)/.test(build) && !/\[\.\.\.ourTools/.test(build) && !/rows\.filter\(/.test(build), "the background rebuild runs the join and the count through the sliced runner");
  })();
  // (An outside row's category is the one the index assigns.)
  // A search is one pass over every row: the routes run it in slices, with
  // the same answer as the whole pass.
  for (const args of [{ search: "json", limit: 50, offset: 20 }, { category: "other", limit: 100 }, { source: "third-party", search: "price", limit: 10, offset: 300 }]) {
    const whole = x.allIndexedTools(args);
    const sliced = await x.allIndexedToolsAsync(args);
    ok(isDeepStrictEqual(sliced, whole) && whole.matched > 0, `the sliced search answers as the whole pass (${JSON.stringify(args)}: ${whole.matched} matched)`);
  }
  {
    // Counted from the rows themselves, not from the pass under test.
    const narrow = await x.allIndexedToolsAsync({ search: "offload-stalls-marker", limit: 500 });
    ok(narrow.matched === narrow.results.length && narrow.results.every((t) => /offload-stalls-marker/i.test(`${t.sellerProvided?.name ?? t.name} ${t.sellerProvided?.description ?? t.description}`)), `a search keeps only matching rows (${narrow.matched})`);
    ok(narrow.described === narrow.results.filter((t) => t.described).length, `described counts the matched rows that carry a description (${narrow.described})`);
  }
  {
    // The caller path: both directory routes await the sliced search.
    const srv = serverSource();
    const route = (p) => srv.slice(srv.indexOf(`app.get("${p}"`), srv.indexOf(`app.get("${p}"`) + 900);
    ok(["/marketplace/tools", "/api/index/tools"].every((p) => /await allIndexedToolsAsync\(\{/.test(route(p))) && !/[^.\w]allIndexedTools\(/.test(srv), "the directory routes run the search in slices, never the whole pass");
  }
}

// --- 1b. the router's per-tool records stay hidden, and the heap stays bounded
{
  x.warmRouteIndex();
  const rq = x.routeQuery ? null : null; void rq;
  const v = [...cache.values()].find((e) => (e.tools || []).length > 3);
  const snapshot = JSON.stringify(v.tools[0]);
  // The router's per-tool records live on its decorated copies, never on the
  // crawled objects. A memo src/key-memo.js keeps on a crawled row (its
  // served screen) is hidden: not enumerable, so no spread, JSON or field
  // comparison sees it.
  const syms = Object.getOwnPropertySymbols(v.tools[0]);
  ok(!/toolStatics|routeHome/.test(snapshot) && !syms.some((s) => /toolStatics|routeHome/.test(String(s.description))) && syms.every((s) => !Object.prototype.propertyIsEnumerable.call(v.tools[0], s)), `the crawled tool objects are untouched by the router (hidden memos only: ${syms.map((s) => s.description).join(", ") || "none"})`);
  const figs = x.indexMemoryFigures();
  ok(figs.routeIndexedTools > 100_000 && figs.internedTokens > 0 && figs.internedTokens < figs.routeIndexedTools, `name tokens are interned (${figs.internedTokens} distinct across ${figs.routeIndexedTools} tools)`);
  {
    // The operator heap read's byte estimate: sampled, so it stays cheap at
    // production scale, and close to the whole cache serialized.
    // Timed against serializing every entry's tools on the same machine, so a
    // slow runner slows both: the sampled read must stay a small fraction of
    // the whole, under a generous absolute cap. A read that walked every entry
    // would take about all of it.
    // Each read is timed beside a whole serialize, three pairs across one
    // stretch, on the ours clock (scripts/lib/ours-clock.js): three reads back
    // to back last about as long as one serialize, so one burst from the host
    // or the collector covered all three while the serializes, timed after
    // it, ran clear, and the fastest read was compared with a baseline taken
    // under other conditions. The fastest read against the median serialize.
    let sampled = null, readMs = Infinity, whole = 0;
    const wholeRuns = [];
    for (let k = 0; k < 3; k++) {
      const r = timeOurs(() => x.indexMemoryFigures({ sampleBytes: true }));
      if (r.ms < readMs) { readMs = r.ms; sampled = r.value; }
      const w = timeOurs(() => { let bytes = 0; for (const e of cache.values()) bytes += JSON.stringify(e.tools || []).length; return bytes; });
      whole = w.value; wholeRuns.push(w.ms);
    }
    const wholeMs = wholeRuns.sort((a, b) => a - b)[1];
    const readBound = Math.min(500, Math.max(20, wholeMs * 0.4));
    const wholeMb = whole / 1048576, est = sampled.jsonMbEstimate;
    ok(est && est.sampledEntries > 50 && est.sampledEntries <= 2 * 120 && readMs < readBound, `the sampled heap read reads ${est?.sampledEntries} entries in ${readMs.toFixed(1)} ms (whole serialize ${wholeMs.toFixed(1)} ms; bound ${Math.round(readBound)} ms: 40% of it, under 500 ms; read as ${OURS_READING})`);
    ok(Math.abs(est.tools - wholeMb) <= Math.max(2, wholeMb * 0.25), `...and its tool-row estimate (${est.tools} MB) is within 25% of the whole serialized (${wholeMb.toFixed(1)} MB)`);
    ok(sampled.routeIndex?.tokens > 0 && sampled.routeIndex.postingRefs >= sampled.routeIndex.tokens, `...and it counts the route index (${sampled.routeIndex?.tokens} tokens, ${sampled.routeIndex?.postingRefs} postings)`);
    ok(!("jsonMbEstimate" in figs), "the plain read stays counts only");
  }
  {
    // CI runs without --expose-gc; enable it here so the ceiling is never skipped.
    const v8 = await import("node:v8"); const vm = await import("node:vm");
    v8.setFlagsFromString("--expose-gc");
    const gc = globalThis.gc || vm.runInNewContext("gc");
    // Read once the warm start's background passes have settled (the row
    // text sharing and the serve prewarm), so the figure is what the process
    // retains, not what a pass still holds. Two bounds, each on its own part:
    //   import   what importing the index adds (its modules and import-time
    //            state, the warm passes' stores included), fixed: IMPORT_MB.
    //   fixture  what storing the fixture adds over that, per stored tool
    //            plus a fixed allowance, so a fixture that grows moves the
    //            bound with it while a structure holding more per row fails.
    // Measured 2026-12-12: import 107 MB; the fixture 392 MB for 112,860
    // tools (3.56 KB a tool), then 370 MB (3.36 KB a tool) once the route
    // index's postings were packed into row ids (PostingList). The
    // kept-answer stores' key lists of 2.28.0 (removed: src/x402-index.js
    // keptAnswers) were allocated at import and read 119 MB there; a planted
    // 150 bytes a tool reads 403 MB of fixture, and the unpacked postings 392.
    // Measured 2026-12-17: import 116.6 MB here, 2.1 MB over the release before
    // (1.0 MB the listing rules' compiled expressions, 0.7 MB source text) and no
    // store made at import; a block like the 2.28.0 one (12 MB) still fails.
    // Measured 2026-12-27: 2.29.16 was at the 120 MB bound itself, and 2.29.17 adds
    // 0.2 MB over it (no store made at import), so the bound is 122.
    await x._internSettledForTests(); await x.servePrewarmIdle();
    gc(); gc();
    const heapMb = process.memoryUsage().heapUsed / 1048576;
    const { tools } = x.indexMemoryFigures();
    const importMb = heapAfterImportMb - heapBeforeFixtureMb, fixtureMb = heapMb - heapAfterImportMb;
    const IMPORT_MB = Number(process.env.OFFLOAD_IMPORT_MB || 122);
    const PER_TOOL_KB = Number(process.env.OFFLOAD_PER_TOOL_KB || 3.35), ALLOWANCE_MB = 12;
    const boundMb = (tools * PER_TOOL_KB) / 1024 + ALLOWANCE_MB;
    ok(importMb < IMPORT_MB, `importing the index adds ${importMb.toFixed(0)} MB (its modules and import-time state), under ${IMPORT_MB} MB`);
    ok(tools > 100_000 && fixtureMb < boundMb, `the production-sized index, router and directory, settled after the warm start, add ${fixtureMb.toFixed(0)} MB over the imported module (${heapMb.toFixed(0)} MB in all), under ${boundMb.toFixed(0)} MB: ${PER_TOOL_KB} KB a tool for ${tools} tools plus ${ALLOWANCE_MB} MB`);
  }
}

// --- 1c. a route query meets an index backlog (a peer pull or a crawl burst
// replaced half the entries) and answers in slices: it never indexes the
// backlog inline (that held the loop 5.4 s on prod, 2026-10-23), it scans the
// pending entries whole, and its answer equals the one once they are indexed.
{
  const { PerformanceObserver } = await import("node:perf_hooks");
  const gcs = [];
  const obs = new PerformanceObserver((l) => { for (const e of l.getEntries()) gcs.push([e.startTime, e.startTime + e.duration]); });
  obs.observe({ entryTypes: ["gc"] });
  const Q = "pdf extract text";
  // The burst changed every row it stored (a row equal to the one it replaces
  // is kept, and its entry indexes in a moment: no backlog to meet).
  let i = 0;
  for (const [o, v] of [...cache]) if (i++ % 2 === 0) cache.set(o, { ...v, tools: v.tools.map((t) => ({ ...t, description: `${t.description} burst` })) });
  const pendingBefore = x._routeIndexStatsForTest().pending;
  await new Promise((r) => setTimeout(r, 20));
  const gaps = [];
  let last = performance.now(), lastOurs = oursMs();
  const timer = setInterval(() => { const t = performance.now(), c = oursMs(); gaps.push([last, t, c - lastOurs]); last = t; lastOurs = c; }, 1);
  gcs.length = 0;
  // Rows the query scans whole: the entries still pending as it starts, at
  // the index's mean catalogue size.
  const pendingTools = Math.round(x._routeIndexStatsForTest().pending * [...cache.values()].reduce((s, v) => s + (v.tools || []).length, 0) / cache.size);
  const y0 = x._routeCandidateYieldsForTest();
  const sliced = await x.routeQueryAsyncInThread({ query: Q, top: 25, ...routeCtx });
  const candidateYields = x._routeCandidateYieldsForTest() - y0;
  await new Promise((r) => setTimeout(r, 50));
  clearInterval(timer);
  obs.disconnect();
  let worst = 0;
  for (const [a, b, ours] of gaps) {
    let inGc = 0;
    for (const [s0, e0] of gcs) inGc += Math.max(0, Math.min(b, e0) - Math.max(a, s0));
    worst = Math.max(worst, Math.min(b - a, ours) - inGc);
  }
  while (x._routeIndexStatsForTest().pending || x._routeIndexStatsForTest().partial) await new Promise((r) => setImmediate(r));
  const drained = x.routeQuery({ query: Q, top: 25, ...routeCtx });
  // Same-machine baseline: the synchronous query (the worker-thread path)
  // indexes a backlog of the same size inline, the cost the sliced query
  // avoids. A slow runner slows both, so the bound is a share of it (a query
  // that drained inline again would hold about all of it), under a ceiling
  // that only a runner several times slower than usual reaches.
  i = 0;
  for (const [o, v] of [...cache]) if (i++ % 2 === 0) cache.set(o, { ...v, tools: v.tools.map((t) => ({ ...t, description: `${t.description} again` })) });
  const t0 = oursMs();
  x.routeQuery({ query: Q, top: 25, ...routeCtx });
  const inlineMs = oursMs() - t0;
  const bound = Math.min(1000, Math.max(GAP_MS, inlineMs * 0.4));
  ok(pendingBefore > 1000 && worst < bound, `a route query over a ${pendingBefore}-entry index backlog never holds the loop long (worst ${Math.round(worst)} ms, collector subtracted; bound ${Math.round(bound)} ms: ${GAP_MS} ms or 40% of the ${Math.round(inlineMs)} ms inline drain, under 1000 ms)`);
  // A row's first statics run the listing screen: the scan of a pending
  // entry offers a yield every 16 rows (every 256 held a slice past 100 ms).
  ok(candidateYields >= pendingTools / 16 / 2, `the scan of pending rows offers a yield every 16 rows (${candidateYields} for about ${pendingTools} rows)`);
  // A mismatch names its first differing row, so a failure says what moved.
  const firstDiff = () => {
    if (sliced.count !== drained.count || sliced.sellersMatched !== drained.sellersMatched) return `; count ${sliced.count} vs ${drained.count}, sellers ${sliced.sellersMatched} vs ${drained.sellersMatched}`;
    const k = sliced.results.findIndex((r, j) => JSON.stringify(r) !== JSON.stringify(drained.results[j]));
    return k < 0 ? "" : `; row ${k}: ${JSON.stringify(sliced.results[k]).slice(0, 300)} vs ${JSON.stringify(drained.results[k]).slice(0, 300)}`;
  };
  ok(sliced.count > 0 && JSON.stringify([sliced.count, sliced.sellersMatched, sliced.results]) === JSON.stringify([drained.count, drained.sellersMatched, drained.results]), `...and its answer equals the answer once the backlog is indexed (${sliced.count} rows${firstDiff()})`);
  // A free search (`partialOk`) over a large backlog answers from the rows
  // indexed so far, marked, at once: twenty together never queue for a turn.
  {
    i = 0;
    for (const [o, v] of [...cache]) if (i++ % 2 === 0) cache.set(o, { ...v, tools: v.tools.map((t) => ({ ...t, description: `${t.description} more` })) });
    const before = x._routeIndexStatsForTest().pending;
    const at = performance.now();
    const many = await Promise.all(Array.from({ length: 20 }, () => x.routeQueryAsyncInThread({ query: Q, top: 25, ...routeCtx }, { partialOk: true })));
    const took = performance.now() - at;
    const whole = await x.routeQueryAsyncInThread({ query: Q, top: 25, ...routeCtx });
    ok(before > 300 && many.every((m) => m.partialIndex === true && m.count > 0) && whole.partialIndex === undefined, `twenty free searches over a ${before}-entry backlog answer from what is indexed, marked (${Math.round(took)} ms); a query without partialOk still reads every seller`);
    while (x._routeIndexStatsForTest().pending || x._routeIndexStatsForTest().partial) await new Promise((r) => setImmediate(r));
    const done = await x.routeQueryAsyncInThread({ query: Q, top: 25, ...routeCtx }, { partialOk: true });
    ok(done.partialIndex === undefined && JSON.stringify(done.results) === JSON.stringify(x.routeQuery({ query: Q, top: 25, ...routeCtx }).results), "once the backlog is indexed a free search is the full answer, unmarked");
  }
  // A pending row is a candidate by the index's own rule: a row that shares
  // only a non-selecting word ("to", "the") with the query is not one, so a
  // query whose one real word matches nothing answers nothing, backlog or not.
  i = 0;
  for (const [o, v] of [...cache]) if (i++ % 2 === 0) cache.set(o, { ...v, tools: v.tools.map((t) => ({ ...t })) });
  // Read before the query: the background drain keeps indexing while the
  // query yields, so the backlog can be gone by the time it answers.
  const pendingAtQuery = x._routeIndexStatsForTest().pending > 0 || !!x._routeIndexStatsForTest().partial;
  const none = await x.routeQueryAsyncInThread({ query: "to the zzqqnomatch", top: 25, include: "external", ...routeCtx });
  ok(pendingAtQuery, "the backlog is pending when that query starts");
  ok(none.count === 0, `a pending row sharing only "to"/"the" with the query is not a candidate (${none.count} rows)`);
}

// --- 1d. the payTo scans the board refreshes read (every tool row the index
// holds, once per chain per refresh) run in steps of a bounded number of rows,
// and the sliced Map equals the one-pass Map exactly.
{
  const SOL = "solana:5eykT4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const bazaar = [];
  for (let i = 0; i < 400; i++) {
    const origin = `https://bazaar${i % 120}.example`;
    bazaar.push([origin, Array.from({ length: 5 }, (_, j) => ({ route: `${origin}/r${i}-${j}`, price: (j + 1) / 1000, payToByNetwork: { "eip155:8453": `0x${String(9000 + i).padStart(40, "a")}`, [SOL]: solAddr("So1", i) } }))]);
  }
  const byOrigin = new Map();
  for (const [o, rows] of bazaar) byOrigin.set(o, [...(byOrigin.get(o) || []), ...rows]);
  for (const [o, rows] of byOrigin) x.__testSetBazaarTools(o, rows);
  // A few crawled rows carry a Solana payTo and a free or unpriced route.
  let k = 0;
  for (const [o, v] of [...cache]) {
    if (k++ % 40 !== 0) continue;
    cache.set(o, { ...v, tools: v.tools.map((t, j) => (j % 3 === 0 ? { ...t, payToByNetwork: { ...t.payToByNetwork, solana: solAddr("Sol", j) } } : j % 3 === 1 ? { ...t, paid: false } : { ...t, price: null })) });
  }
  // The one-pass reference, written out here: the loops the scans ran before
  // they were sliced, over the same cache and registry rows.
  const add = (out, k2, origin) => { let s = out.get(k2); if (!s) { s = new Set(); out.set(k2, s); } s.add(origin); };
  const crawled = [...cache.entries()];
  const regs = [...byOrigin.entries()];
  const refOrigins = (net) => {
    const out = new Map();
    for (const [o, v] of crawled) for (const t of v?.tools || []) { const a = t?.payToByNetwork?.[net]; if (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)) add(out, a.toLowerCase(), o); }
    for (const [o, arr] of regs) for (const t of arr) { const a = t?.payToByNetwork?.[net]; if (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)) add(out, a.toLowerCase(), o); }
    return out;
  };
  const { priceToMicroUsd } = x;
  const refPrices = (net) => {
    const out = new Map();
    for (const [, v] of crawled) for (const t of v?.tools || []) {
      const a = t?.payToByNetwork?.[net];
      if (typeof a !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a) || t.paid === false) continue;
      const micro = priceToMicroUsd(t.price);
      if (micro > 0) add(out, a.toLowerCase(), micro);
    }
    return out;
  };
  const refSolana = () => {
    const out = new Map();
    const from = (t, o) => { for (const [net, a] of Object.entries(t?.payToByNetwork || {})) if (x.SOLANA_MAINNET_LABELS.has(String(net).toLowerCase()) && typeof a === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) add(out, a, o); };
    for (const [o, v] of crawled) for (const t of v?.tools || []) from(t, o);
    for (const [o, arr] of regs) for (const t of arr) from(t, o);
    return out;
  };
  const rows = crawled.reduce((n, [, v]) => n + (v.tools || []).length, 0);
  for (const [kind, net, ref, sync, sliced] of [
    ["origins", "eip155:8453", refOrigins, () => x.allPayToOrigins("eip155:8453"), () => x.allPayToOriginsAsync("eip155:8453")],
    ["prices", "eip155:8453", refPrices, () => x.allPayToPrices("eip155:8453"), () => x.allPayToPricesAsync("eip155:8453")],
    ["solana", null, refSolana, () => x.allSolanaPayToOrigins(), () => x.allSolanaPayToOriginsAsync()],
  ]) {
    // Rows read per step, counted by the scan itself: one step per pass is
    // the one-turn walk this replaced.
    const gen = x._payToScanStepsForTest(kind, net);
    let steps = 0, maxRows = 0, before = x._payToScanRowsForTest(), r;
    do { r = gen.next(); const now = x._payToScanRowsForTest(); maxRows = Math.max(maxRows, now - before); before = now; steps++; } while (!r.done);
    ok(steps > 20 && maxRows <= 2000, `the ${kind} payTo scan reads at most ${maxRows} of ${rows}+ rows per step (${steps} steps)`);
    let worst = 0, last = performance.now(), lastOurs = oursMs();
    const iv = setInterval(() => { const t = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(t - last, c - lastOurs)); last = t; lastOurs = c; }, 1);
    const { turns, value: got } = await turnsAdvancing(() => x._payToScanRowsForTest(), sliced);
    clearInterval(iv);
    const want = ref(net);
    // On a clock that moves 50 ms per read, every slice ends after one step,
    // so the turn count no longer depends on the machine: a pass taken in one
    // turn still advances in one.
    const real = performance.now;
    let fake = real.call(performance);
    performance.now = () => (fake += 50);
    let stepped;
    try { stepped = await turnsAdvancing(() => x._payToScanRowsForTest(), sliced); } finally { performance.now = real; }
    ok(turns >= 1 && stepped.turns >= 20 && isDeepStrictEqual(stepped.value, ref(net)), `...and the sliced scan yields after each step (${stepped.turns} turns on a stepping clock, ${turns} on the real one)`);
    ok(want.size > 50 && isDeepStrictEqual(got, want) && isDeepStrictEqual(sync(), want), `...and its sliced and one-turn Maps equal the one-pass Map (${want.size} wallets)`);
    ok(worst < GAP_MS, `...and the sliced scan never held the loop past ${GAP_MS} ms (worst ${Math.round(worst)} ms)`);
  }
  for (const [o] of byOrigin) x.__testSetBazaarTools(o, null);
  // The caller path: the board refreshes take the sliced forms.
  const srv = serverSource();
  ok(/crawledWallets: \(chain\) => allPayToOriginsAsync\(/.test(srv) && /crawledPrices: \(chain\) => allPayToPricesAsync\(/.test(srv) && /\.allSolanaPayToOriginsAsync\(\)/.test(srv) && /knownPayToOrigins: await allPayToOriginsAsync\(/.test(srv), "the Base and Solana boards and the discovery-gap read take the sliced scans");
  const lb = readFileSync(new URL("../src/leaderboard.js", import.meta.url), "utf8");
  ok(/await opts\.crawledWallets\(chain\)/.test(lb) && /await opts\.crawledPrices\(chain\)/.test(lb), "and the Base board awaits them");
}

// --- 1e. one seller listing tens of thousands of tools: the per-seller work
// the crawl and the readers do on it runs in steps (its listing row, its
// routable summary, its service key) or reads only the templates of a row's
// own length (the crawl's template matching), and each answer is the one the
// one-pass code gives.
{
  const BIG = "https://big-catalog.example";
  const N = 30_000;
  const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const tools = Array.from({ length: N }, (_, i) => ({
    seller: BIG, method: i % 3 ? "GET" : "POST", route: `/v1/item/${i % 5 ? i : `{id}`}/${i % 7}`, slug: `item-${i}`, name: `item ${i}`,
    description: "catalog row", price: (i % 9) / 1000, networks: i % 4 ? ["eip155:8453"] : ["eip155:8453", SOL],
    payToByNetwork: { "eip155:8453": `0x${String(i % 300).padStart(40, "b")}`, ...(i % 4 ? {} : { [SOL]: solAddr("Big", i % 50) }) },
    ...(i % 11 === 0 ? { payToSourceByNetwork: { "eip155:8453": "registry" } } : {}),
    ...(i % 13 === 0 ? { evmDomainByNetwork: { "eip155:8453": { asset: `0x${"c".repeat(40)}`, name: `USD Coin ${i % 2}` } } } : {}),
    ...(i === 777 ? { stellarPayTo: XLM_ZERO } : {}),
    ...(i === 999 ? { algorandPayTo: ALGO_ZERO } : {}),
    ...(i % 17 === 0 ? { paid: false } : i % 19 === 0 ? { paid: true } : {}),
  }));
  const bazaarRows = Array.from({ length: 3000 }, (_, i) => ({ route: `${BIG}/v1/reg/${i}`, networks: ["eip155:137"], payToByNetwork: { "eip155:137": `0x${String(i % 40).padStart(40, "d")}`, "eip155:8453": `0x${String(i % 30).padStart(40, "e")}` }, ...(i === 5 ? { stellarPayTo: `G${"B".repeat(55)}` } : {}) }));
  x.__testSetBazaarTools(BIG, bazaarRows);
  // Nothing else pending, so what the drain does next is this entry alone.
  const drained = async () => { while (x._routeIndexStatsForTest().pending || x._routeIndexStatsForTest().partial) await new Promise((r) => setImmediate(r)); };
  await drained();
  const steppingClock = async (fn) => {
    const real = performance.now;
    let fake = real.call(performance);
    performance.now = () => (fake += 3);
    try { return await fn(); } finally { performance.now = real; }
  };
  cache.set(BIG, { manifest: { name: "big", homepage: BIG }, tools, fetchedAt: 1_700_000_100_000, error: null, history: [1, 1, 1] });
  const v = cache.get(BIG);

  // The service key: the one-pass build, written out here as it ran.
  const refKey = (() => {
    const payees = Object.entries(x.allPayTosByNetwork(v.tools)).sort(([a], [b]) => a.localeCompare(b)).map(([net, vals]) => [net, [...vals].map((s) => String(s).toLowerCase()).sort()]);
    const contracts = v.tools.map((t) => [String(t.method || "GET").toUpperCase(), String(t.route || ""), String(t.slug || ""), String(t.price ?? ""), t.paid === false ? "free" : "paid-or-unknown", [...(t.networks || [])].map(String).sort()])
      .map((c) => [JSON.stringify(c), c]).sort((a, b) => a[0].localeCompare(b[0])).map((p) => p[1]);
    return JSON.stringify({ payees, contracts });
  })();
  {
    // Primed by the route index drain, inside its slices. On a clock that
    // moves 3 ms per read every 8 ms background slice ends after a few reads, so the
    // turn count is the build's own: one turn is a key built in one call.
    const steps0 = x._serviceKeyStepsForTest();
    const { turns } = await steppingClock(() => turnsAdvancing(() => x._serviceKeyStepsForTest(), drained));
    const steps = x._serviceKeyStepsForTest() - steps0;
    ok(steps >= N / 1024 && turns >= 50, `the ${N}-tool entry's service key is built in ${steps} steps of at most 1024 tools or comparisons, across ${turns} turns of the drain`);
    ok(x._memoizedServiceKeyForTest(v) === refKey, "...and the key the drain primed is the one-pass key, character for character");
    // On the real clock, a copy of the entry (a re-crawl) is primed the same way.
    const again = { ...v };
    let worst = 0, last = performance.now(), lastOurs = oursMs();
    const iv = setInterval(() => { const t = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(t - last, c - lastOurs)); last = t; lastOurs = c; }, 1);
    cache.set(BIG, again);
    await drained();
    clearInterval(iv);
    ok(x._memoizedServiceKeyForTest(again) === refKey, "...and so is a re-crawled copy's, on the real clock");
    ok(worst < GAP_MS, `...and the drain that built it never held the loop past ${GAP_MS} ms (worst ${Math.round(worst)} ms)`);
    cache.set(BIG, v);
    await drained();
    // A key on a copy of the entry, built in one call, reads the same.
    const copy = { ...v };
    ok(x._exactServiceKeyForTest(copy) === refKey, "the one-call build gives the same key");
  }

  // The listing row and the routable summary: the one-pass fields, written out,
  // as a public answer serves them (src/payee-proof.js: a Solana payee the board
  // never saw settle rides in sellerProvided.payees, not the visible maps).
  const refRaw = (origin, e) => {
    const reg = origin === BIG ? bazaarRows : [];
    const both = [...reg, ...(e.tools || [])];
    return {
      // As a public answer serves them: networks and payees by structure.
      networks: [...new Set([...(e.tools || []).flatMap((t) => t.networks || []), ...reg.flatMap((t) => t.networks || [])])].filter(x.servableNetwork),
      stellarWallet: [...(e.tools || []), ...reg].map((t) => t.stellarPayTo).find((w) => x.payeeAddressOk("stellar:pubnet", w)) || null,
      algorandWallet: [...(e.tools || []), ...reg].map((t) => t.algorandPayTo).find((w) => x.payeeAddressOk("algorand:mainnet", w)) || null,
      payToByNetwork: x.sellerPayToByNetwork(both),
      payTosByNetwork: x.servedPayTosByNetwork(x.allPayTosByNetwork(both)),
      ...(e.tools?.some((t) => t.paid !== undefined) ? { paidToolCount: e.tools.filter((t) => t.paid !== false).length } : {}),
    };
  };
  const refRow = (origin, e) => { const { sellerProvided: _env, ...served } = servePayeeFields(refRaw(origin, e)); return served; };
  {
    // Read less the collector's pauses (gapMeter lessCollector): by this
    // point the suite holds a production-sized directory, route index and
    // backlog (0.8 to 1 GB of heap), and a full collection the build's
    // allocation happens to start marks all of it. Traced 2026-12-11 with
    // --trace-gc beside eight spinning processes: full collections of that
    // heap paused 234 and 318 ms while the build's own longest turn read
    // 28 ms; CI run 48687374014 read 278 ms in this window. The pause is the
    // heap's, not the build's slicing, and is printed beside the reading.
    const meter = gapMeter(1, { lessCollector: true });
    const steps0 = x._sellerFieldStepsForTest();
    const { turns, value: snap } = await turnsAdvancing(() => x._sellerFieldStepsForTest(), () => x.indexSnapshotAsync(routeCtx));
    const { worst: worstWithCollector, worstLessCollector: worst, collectorInWorst } = meter.stop();
    const steps = x._sellerFieldStepsForTest() - steps0;
    ok(steps >= (2 * N) / 2000 && turns >= 2, `the listing build walks the ${N}-tool seller in ${steps} steps of at most 2000 rows, across ${turns} turns`);
    ok(worst < GAP_MS, `...and the sliced listing build never held the loop past ${GAP_MS} ms (worst ${Math.round(worst)} ms, collector subtracted; ${Math.round(collectorInWorst)} ms of collector in that gap, ${Math.round(worstWithCollector)} ms with it)`);
    const pick = (s) => ({ networks: s.networks, stellarWallet: s.stellarWallet, algorandWallet: s.algorandWallet, payToByNetwork: s.payToByNetwork, payTosByNetwork: s.payTosByNetwork, ...(s.paidToolCount !== undefined ? { paidToolCount: s.paidToolCount } : {}) });
    const remote = snap.sellers.filter((s) => !s.local);
    const bad = remote.filter((s) => !isDeepStrictEqual(pick(s), refRow(s.origin, cache.get(s.origin))));
    const big = remote.find((s) => s.origin === BIG);
    // Control: the served form moved a payee, it did not lose one. A seller whose
    // raw fold names an unsettled Solana payee carries it in its envelope.
    const moved = remote.find((s) => refRaw(s.origin, cache.get(s.origin)).payToByNetwork?.solana);
    const movedAddr = moved && refRaw(moved.origin, cache.get(moved.origin)).payToByNetwork.solana;
    ok(moved && !moved.payToByNetwork?.solana && (moved.sellerProvided?.payees || []).some((p) => p.network === "solana" && p.payTo === movedAddr), `control: an unsettled Solana payee is served in sellerProvided.payees, not dropped (${moved?.origin || "none in the fixture"})`);
    ok(big && big.stellarWallet && big.algorandWallet && big.paidToolCount < N && Object.keys(refRaw(BIG, cache.get(BIG)).payToByNetwork).length === 3 && Object.keys(big.payToByNetwork).length === 2 && (big.sellerProvided?.payees || []).some((p) => p.network === SOL) && bad.length === 0, `...and every seller's tool-derived fields equal the one-pass fields (${remote.length} sellers, ${bad.length} differ${bad[0] ? `: ${bad[0].origin}` : ""})`);
    ok(isDeepStrictEqual(big.evmDomainByNetwork, { "eip155:8453": { asset: `0x${"c".repeat(40)}`, name: "USD Coin 0" } }), "...and the EIP-712 domain is the first one listed");
    // The clock fields aside (asOf, and our own entry's fetchedAt, stamped now).
    const unclocked = (sn) => ({ ...sn, asOf: 0, sellers: sn.sellers.map((s) => (s.local ? { ...s, fetchedAt: 0 } : s)) });
    ok(isDeepStrictEqual(unclocked(snap), unclocked(x.indexSnapshot(routeCtx))), "the sliced and one-turn listings are the same");
  }
  {
    // A store queues the seller's detail prewarm (src/x402-index.js,
    // prewarmSellerServe): its pass over the 30000 rows runs in slices, and
    // never builds the whole detail (whose seller-wide fields walk every row)
    // in one turn. A re-crawled copy is stored, then the entry put back.
    await x.servePrewarmIdle();
    let worst = 0, last = performance.now(), lastOurs = oursMs();
    const iv = setInterval(() => { const t = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(t - last, c - lastOurs)); last = t; lastOurs = c; }, 1);
    cache.set(BIG, { ...v });
    await x.servePrewarmIdle();
    clearInterval(iv);
    cache.set(BIG, v);
    await drained();
    await x.servePrewarmIdle();
    ok(worst < GAP_MS, `the store-time detail prewarm of the ${N}-tool seller never held the loop past ${GAP_MS} ms (worst ${Math.round(worst)} ms)`);
    const idx = indexSource();
    const pass = idx.slice(idx.indexOf("async function prewarmSellerServe("), idx.indexOf("export function servePrewarmIdle("));
    ok(pass.length > 0 && !/sellerDetail\(/.test(pass) && /detailRowText\(t\)/.test(pass) && /detailRowText\(t\)/.test(idx.slice(idx.indexOf("export function sellerDetail("))), "...and reads each served row's text (detailRowText, as sellerDetail serves it), never the whole detail in one call");
  }
  // Rows read per step of a builder, counted by the walks themselves: the big
  // seller's 66k rows in one step is the one-turn row build this replaced.
  const maxRowsPerStep = (gen) => {
    let most = 0, before = x._sellerFieldRowsForTest(), r;
    do { r = gen.next(); const now = x._sellerFieldRowsForTest(); most = Math.max(most, now - before); before = now; } while (!r.done);
    return most;
  };
  {
    const most = maxRowsPerStep(x._indexSnapshotStepsForTest(routeCtx));
    ok(most > 0 && most <= 10_000, `no step of the listing build reads more than ${most} tool rows (the big seller alone has ${2 * (N + 3000)})`);
  }
  {
    const steps0 = x._sellerFieldStepsForTest();
    const { turns } = await turnsAdvancing(() => x._sellerFieldStepsForTest(), () => x.warmRoutableSellerSummaries());
    ok(turns >= 2, `the routable summary's walk of it advances across ${turns} turns`);
    const rows = x.routableSellerSummaries();
    const row = rows.find((r) => r.origin === BIG);
    const want = { payToByNetwork: x.sellerPayToByNetwork(v.tools), payTosByNetwork: x.servedPayTosByNetwork(x.allPayTosByNetwork(v.tools)) };
    ok(row && x._sellerFieldStepsForTest() - steps0 >= N / 2000 && isDeepStrictEqual({ payToByNetwork: row.payToByNetwork, payTosByNetwork: row.payTosByNetwork }, want), `the routable summary walks it in steps too, with the one-pass payTo fields`);
    // A fresh copy of the entry, so its summary row is built again.
    cache.set(BIG, { ...v });
    const most = maxRowsPerStep(x._routableSummaryStepsForTest());
    ok(most > 0 && most <= 10_000, `no step of the routable summary build reads more than ${most} tool rows (the big seller alone has ${N})`);
    cache.set(BIG, v);
  }
  {
    // The crawl's template matching: each row compared only with the
    // templates of its own length, with the answer of a filter over all.
    const naive = (tpl, concrete) => {
      if (typeof tpl !== "string" || !tpl.includes("{")) return false;
      const t = tpl.split("/"), c = String(concrete || "").split("/");
      if (t.length !== c.length) return false;
      for (let i = 0; i < t.length; i++) { if (/^\{.+\}$/.test(t[i])) { if (!c[i]) return false; } else if (t[i] !== c[i]) return false; }
      return true;
    };
    const cands = [];
    for (let i = 0; i < 400; i++) cands.push({ method: i % 2 ? "GET" : "POST", route: ["/a/{id}", `/a/{id}/s${i % 20}`, `/b/${i % 9}/{x}/c`, `/c/{p}/{q}/{r}/${i % 3}`, "/plain/route", "/{all}"][i % 6] });
    const rowsIn = [];
    for (let i = 0; i < 3000; i++) rowsIn.push({ method: i % 2 ? "GET" : "POST", methodInferred: i % 5 === 0, route: [`/a/${i}`, `/a/${i}/s${i % 25}`, `/b/${i % 9}/${i}/c`, `/c/${i}/x/y/${i % 3}`, "/a//s1", `/z${i}`, "", null][i % 8] });
    const c0 = x._templateComparesForTest();
    let same = 0;
    for (const b of rowsIn) {
      const fits = cands.filter((o) => naive(o.route, b.route) && (b.methodInferred || o.method === b.method));
      const want = fits.length === 1 ? fits[0] : null;
      if (x._templateMatchForTest(b, cands) === want) same++;
    }
    const compares = x._templateComparesForTest() - c0;
    ok(same === rowsIn.length, `the indexed template match answers as the filter over every template (${same} of ${rowsIn.length} rows)`);
    ok(compares > 0 && compares < (rowsIn.length * cands.length) / 2, `...comparing ${compares} templates, under half of the ${rowsIn.length * cands.length} a filter over all of them reads`);
    // stampDeclared on the big catalog, against its templates.
    const declared = [{ route: "/v1/item/{id}/3" }, { route: "/v1/item/{id}/{n}" }, { route: "/v1/item/5/5" }, { route: "/v1/other/{id}/1" }];
    const rowsCopy = tools.slice(0, 5000).map((t) => ({ route: t.route }));
    x.stampDeclared(rowsCopy, declared);
    const exact = new Set(declared.map((d) => d.route.split("?")[0]));
    const tpls = [...exact].filter((r) => r.includes("{"));
    ok(rowsCopy.every((t) => t.declared === (exact.has(t.route) || tpls.some((tpl) => naive(tpl, t.route)))), "stampDeclared marks each row as the template filter does");
  }
  cache.delete(BIG);
  x.__testSetBazaarTools(BIG, null);
}

// --- 1f. the Base board's registry walk (tens of thousands of listings) runs
// in steps, with the rows of the one-turn walk.
{
  const lb = await import("../src/leaderboard.js");
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const items = Array.from({ length: 40_000 }, (_, i) => ({
    resource: `https://reg${i % 900}.example/r/${i}`, serviceName: i % 3 ? `svc ${i % 900}` : `svc ${i % 900}.example`,
    accepts: [{ network: "eip155:8453", scheme: "exact", asset: USDC, payTo: `0x${String(i % 1200).padStart(40, "f")}`, maxAmountRequired: String(1000 * (1 + (i % 7))) }],
  }));
  const steps0 = lb._extractStepsForTest();
  let worst = 0, last = performance.now(), lastOurs = oursMs();
  const iv = setInterval(() => { const t = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(t - last, c - lastOurs)); last = t; lastOurs = c; }, 1);
  const { turns, value: sliced } = await turnsAdvancing(() => lb._extractStepsForTest(), () => lb.extractWalletsFromBazaarAsync({ items }));
  clearInterval(iv);
  const steps = lb._extractStepsForTest() - steps0;
  ok(turns >= 2, `the registry walk advances across ${turns} event-loop turns`);
  const whole = lb.extractWalletsFromBazaar({ items });
  ok(steps >= items.length / 500 - 1, `the registry walk reads ${items.length} listings in ${steps} steps of 500`);
  ok(whole.length > 1000 && isDeepStrictEqual(sliced, whole), `...and the sliced walk's rows equal the one-turn rows (${whole.length} wallets)`);
  ok(worst < GAP_MS, `...and it never held the loop past ${GAP_MS} ms (worst ${Math.round(worst)} ms)`);
  const src = readFileSync(new URL("../src/leaderboard.js", import.meta.url), "utf8");
  ok(/let sellers = await extractWalletsFromBazaarAsync\(\{ items \}, chain\)/.test(src), "and the board's refresh takes the sliced walk");
}

// --- 1g. the cache files (no state database) are written in pieces, with the
// bytes of the one joined write, a long line and a surrogate pair at a cut too.
{
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "a402-pieces-"));
  const PIECE = x._WRITE_PIECE_CHARS_FOR_TEST;
  const first = "[\"https://one.example\",{}]";
  for (const [head, sep, tail] of [["{\"savedAt\":1,\"entries\":[", ",", "]}"], ["{\"savedAt\":1}\n", "\n", "\n"]]) {
    // The long line's first pair sits exactly across the first piece's end
    // (after the head, the first line and a separator), and its second pair
    // across the next one, so a writer that cut there would split both.
    const before = PIECE - head.length - first.length - sep.length - 1;
    const big = "a".repeat(before) + "\u{1F600}" + "b".repeat(PIECE - 2) + "\u{1F601}" + "c".repeat(1000);
    const lines = [first, big, "x".repeat(PIECE - 2), "\u{1F602}tail", ""];
    const file = join(dir, "f");
    const p0 = x._cacheWritePiecesForTest();
    let worst = 0, last = performance.now(), lastOurs = oursMs();
    const iv = setInterval(() => { const t = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(t - last, c - lastOurs)); last = t; lastOurs = c; }, 1);
    const { turns } = await turnsAdvancing(() => x._cacheWritePiecesForTest(), () => x._writeJoinedInPiecesForTest(file, head, lines, sep, tail));
    clearInterval(iv);
    ok(turns >= 2, `a cache write advances across ${turns} event-loop turns`);
    const pieces = x._cacheWritePiecesForTest() - p0;
    ok(pieces >= 4 && readFileSync(file).equals(Buffer.from(head + lines.join(sep) + tail, "utf8")), `a cache file is written in ${pieces} pieces, byte for byte the joined write (${JSON.stringify(sep)} between lines)`);
    ok(worst < GAP_MS, `...and the write never held the loop past ${GAP_MS} ms (worst ${Math.round(worst)} ms)`);
  }
  rmSync(dir, { recursive: true, force: true });
  const idx = indexSource();
  const fn = idx.slice(idx.indexOf("const writeFiles = async () => {"), idx.indexOf("if (stateDbEnabled()) {", idx.indexOf("const writeFiles = async () => {")));
  ok((fn.match(/await writeJoinedInPieces\(/g) || []).length === 2 && !/lines\.join\(/.test(fn), "both cache files are written through the piece writer");
}

// --- 1g2. a save of the cache files: the bytes of the one-call write, a
// second save of an unchanged index writes nothing, and a reader between the
// turns of a save only ever reads a whole file (the old one or the new one).
{
  const { mkdtempSync, rmSync, statSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "a402-save-"));
  const file = join(dir, "cache.json"), ndFile = join(dir, "cache.ndjson"), oneCall = join(dir, "one-call.json");
  // What the files must hold: the one-call writer's JSON (persistIndexCache)
  // under the save's own savedAt, and the NDJSON form of the same lines.
  const expected = (savedAt) => {
    x.persistIndexCache(oneCall);
    const text = readFileSync(oneCall, "utf8").replace(/^\{"savedAt":\d+,/, `{"savedAt":${savedAt},`);
    const entries = JSON.parse(text).entries;
    return { json: text, nd: `${JSON.stringify({ savedAt, format: "ndjson-v1", origins: entries.length })}\n${entries.map((e) => JSON.stringify(e)).join("\n")}\n` };
  };
  const savedAtOf = () => JSON.parse(readFileSync(file, "utf8")).savedAt;
  const marks = () => [file, ndFile].map((f) => { const st = statSync(f); return `${st.ino}:${st.size}:${st.mtimeMs}`; }).join(" ");
  ok(await x.persistIndexCacheAsync(file), "control: the first save writes the cache files");
  {
    const want = expected(savedAtOf());
    ok(readFileSync(file, "utf8") === want.json && readFileSync(ndFile, "utf8") === want.nd && !existsSync(`${file}.tmp`) && !existsSync(`${ndFile}.tmp`), `both files hold, byte for byte, what the one-call writes give (${(statSync(file).size / 1048576).toFixed(1)} MB, ${cache.size} origins), and no temporary file is left`);
  }
  const before = marks(), pieces0 = x._cacheWritePiecesForTest(), skipped0 = x._cacheFilesSkippedForTest();
  ok(await x.persistIndexCacheAsync(file), "control: the second save of the unchanged index reports success");
  ok(x._cacheFilesSkippedForTest() === skipped0 + 1 && x._cacheWritePiecesForTest() === pieces0 && marks() === before, "a second save of an unchanged index writes neither file (no piece written; each file the same inode, size and modification time)");
  // A changed entry is written; a reader polling every turn of the save reads
  // a whole file each time: before the rename the old one, after it the new.
  const origin = [...cache.keys()].find((o) => (cache.get(o)?.tools || []).length > 0 && (cache.get(o)?.tools || []).length < 50);
  const oldJson = readFileSync(file, "utf8"), oldNd = readFileSync(ndFile, "utf8");
  const cur = cache.get(origin);
  cache.set(origin, { ...cur, tools: cur.tools.map((t, i) => (i ? t : { ...t, description: `${t.description || ""} changed \u{1F600}` })) });
  let reads = 0, oldSeen = 0, newSeen = 0, half = null, done = false;
  const seenJson = new Set(), seenNd = new Set();
  // Read when a piece was written since the last read (a read per turn of a
  // save of tens of megabytes would be most of the run), at most 60 times.
  let lastPieces = -1;
  const reader = () => {
    if (done) return;
    if (x._cacheWritePiecesForTest() === lastPieces || reads >= 60) { setImmediate(reader); return; }
    lastPieces = x._cacheWritePiecesForTest();
    reads++;
    const j = readFileSync(file, "utf8"), nd = readFileSync(ndFile, "utf8");
    seenJson.add(j); seenNd.add(nd);
    try { JSON.parse(j); } catch { half ||= `JSON file of ${j.length} characters does not parse`; }
    const ndLines = nd.split("\n");
    try { const h = JSON.parse(ndLines[0]); if (!nd.endsWith("\n") || ndLines.length !== h.origins + 2) half ||= `NDJSON file holds ${ndLines.length - 2} of ${h.origins} lines`; } catch { half ||= "NDJSON header does not parse"; }
    setImmediate(reader);
  };
  const pieces1 = x._cacheWritePiecesForTest();
  setImmediate(reader);
  ok(await x.persistIndexCacheAsync(file), "control: the save after a change reports success");
  done = true;
  const want = expected(savedAtOf());
  for (const j of seenJson) { if (j === oldJson) oldSeen++; else if (j === want.json) newSeen++; else half ||= "a JSON file that is neither the old nor the new one"; }
  for (const nd of seenNd) if (nd !== oldNd && nd !== want.nd) half ||= "an NDJSON file that is neither the old nor the new one";
  ok(x._cacheWritePiecesForTest() - pieces1 >= 4 && readFileSync(file, "utf8") === want.json && readFileSync(ndFile, "utf8") === want.nd && want.json !== oldJson, `the save after a change writes both files again (${x._cacheWritePiecesForTest() - pieces1} pieces), byte for byte the one-call writes`);
  ok(reads > 4 && oldSeen === 1 && half === null, `a reader between the turns of the save read only whole files (${reads} reads; ${half || "each the old file or the new"})`);
  // The files moved under the process: the next save writes them again.
  rmSync(ndFile);
  const pieces2 = x._cacheWritePiecesForTest();
  ok(await x.persistIndexCacheAsync(file) && existsSync(ndFile) && x._cacheWritePiecesForTest() > pieces2 && readFileSync(ndFile, "utf8") === expected(savedAtOf()).nd, "a file removed since the last save is written again by the next save, unchanged index or not");
  cache.set(origin, cur);
  rmSync(dir, { recursive: true, force: true });
}

// --- 1g3. a kept packed text (a manifest body, an OpenAPI seller's rows) is
// read back for a 304 across turns, decoded a chunk per lane turn, and is the
// text toString("utf8") of the whole inflated buffer gives (a character cut
// between chunks included); a corrupt buffer is refused as gunzip refuses it.
{
  const { gzipSync } = await import("node:zlib");
  const CHUNK = 256 * 1024;
  // A four-byte character and a three-byte one across the first two chunk
  // ends, two-byte text between, and a long tail.
  const text = "a".repeat(CHUNK - 2) + "\u{1F600}" + "\u00e9".repeat(CHUNK / 2 - 3) + "\u20ac" + "z".repeat(3 * CHUNK) + "\u{1F601}end";
  const packed = gzipSync(Buffer.from(text, "utf8"));
  let turns = 0;
  const turnCounter = setInterval(() => { turns++; }, 1);
  const meter = gapMeter(1);
  const back = await x._gunzipTextLanedForTest(packed);
  clearInterval(turnCounter);
  const worst = meter.stop().worst;
  ok(back === text && back === Buffer.from(text, "utf8").toString("utf8"), `a kept packed text reads back as the one-call decode gives (${(text.length / 1048576).toFixed(1)}M characters, characters cut between chunks kept whole)`);
  ok(turns >= 2, `...across turns (${turns} timer turns ran meanwhile; worst gap ${Math.round(worst)} ms)`);
  let refused = null;
  try { await x._gunzipTextLanedForTest(Buffer.concat([packed.subarray(0, 100), Buffer.from("not gzip")])); } catch (e) { refused = e; }
  ok(refused !== null, "a corrupt packed text is refused, as the one-call gunzip refuses it");
  const idx = indexSource();
  const kept = ["async function previousOpenapiRows(", "async function previousManifestDoc("].map((h) => idx.slice(idx.indexOf(h), idx.indexOf("\n}\n", idx.indexOf(h))));
  ok(kept.every((f) => /await gunzipTextLaned\(/.test(f) && !/toString\("utf8"\)/.test(f)), "the 304 path reads both kept texts through the laned reader, never one decode of the whole");
}

// --- 1g4. a kept text is packed the same way: written a piece per lane turn
// into a streaming gzip and only the compressed output joined, and the bytes
// are the ones one gzip call over the whole input gives (a surrogate pair at
// a piece's end kept whole); a piece zlib refuses rejects the pack.
{
  const { gzipSync, gunzipSync } = await import("node:zlib");
  const PIECE = 256 * 1024;
  const step = Math.floor(PIECE / 3);
  // A four-byte character across the first text piece's end, multi-byte text
  // throughout, and a tail past several pieces.
  const text = "a".repeat(step - 1) + "\u{1F600}" + "\u00e9\u6f22".repeat(PIECE) + "\u20ac" + "z".repeat(3 * PIECE) + "\u{1F601}end";
  let turns = 0;
  const turnCounter = setInterval(() => { turns++; }, 1);
  const meter = gapMeter(1);
  const packed = await x._packTextForTest(text);
  clearInterval(turnCounter);
  const worst = meter.stop().worst;
  ok(Buffer.isBuffer(packed) && packed.equals(gzipSync(Buffer.from(text, "utf8"))), `a kept text packs to the bytes one gzip call over the whole text gives (${(text.length / 1048576).toFixed(1)}M characters, a pair at a piece's end kept whole)`);
  ok(turns >= 2, `...across turns (${turns} timer turns ran meanwhile; worst gap ${Math.round(worst)} ms)`);
  ok(gunzipSync(packed).toString("utf8") === text && (await x._gunzipTextLanedForTest(packed)) === text, "...and reads back as the text it packed");
  // Row pieces (an OpenAPI seller's rows) of mixed sizes, joined as the crawl joined them.
  const rows = Array.from({ length: 3000 }, (_, i) => Buffer.from(JSON.stringify({ route: `/r/${i}`, d: "\u00fc".repeat(i % 97) }) + ",", "utf8"));
  const rowsPacked = await x._gzipLanedForTest(rows);
  ok(rowsPacked.equals(gzipSync(Buffer.concat(rows))), `row pieces pack to the bytes one gzip call over their join gives (${rows.length} pieces)`);
  // A pack that waits on the stream many times leaves no listener behind.
  const warned = [];
  const onWarn = (w) => warned.push(w.name);
  process.on("warning", onWarn);
  const many = Array.from({ length: 64 }, (_, i) => Buffer.alloc(PIECE, 97 + (i % 26)));
  const manyPacked = await x._gzipLanedForTest(many);
  await new Promise((r) => setImmediate(r));
  process.off("warning", onWarn);
  ok(manyPacked.equals(gzipSync(Buffer.concat(many))) && !warned.includes("MaxListenersExceededWarning"), `a pack that waited on the stream ${many.length} times matches one gzip call and leaves no listener behind (${warned.join(", ") || "no warning"})`);
  ok((await x._gzipLanedForTest([])).equals(gzipSync(Buffer.alloc(0))), "no pieces pack as an empty input does");
  let refused = null;
  try { await x._gzipLanedForTest([Buffer.from("ok"), 42]); } catch (e) { refused = e; }
  ok(refused !== null, "a piece zlib refuses rejects the pack");
  const idx = indexSource();
  const packs = ["async function packManifestBody(", "async function packOpenapiRows("].map((h) => idx.slice(idx.indexOf(h), idx.indexOf("\n}\n", idx.indexOf(h))));
  ok(packs.every((f) => /gzipLaned\(/.test(f) && !/Buffer\.concat\(|Buffer\.from\(body/.test(f)), "both kept texts are packed through the laned writer, never one buffer of the whole input");
  ok(!/\bgzip(Sync)?\(|promisify\(gzip/.test(idx), "no one-call gzip is left in the index module");
}

// --- 1h. a row too large for a batch reaches the state database as UTF-8
// bytes built in pieces across turns, the bytes of the cleaned text the one
// text parameter sent (the clean and the driver's encode were each one call
// over the whole body: 0.6-1 s on an 84 MB row); a body cleaning could change
// keeps the text path.
{
  const { cleanPgText } = await import("../src/state-db.js");
  const PIECE = 1_048_576;
  const origin = "https://big.example";
  const from = JSON.stringify(origin).length + 2;
  // An entry whose text puts a surrogate pair across the first piece's end
  // (the entry text opens with the six characters {"k":", and the first piece
  // ends PIECE characters into it) and multi-byte text throughout.
  const pad = "a".repeat(PIECE - 7);
  const entryText = JSON.stringify({ k: pad + "\u{1F600}" + "é漢".repeat(600_000) + "\u{1F601}", tools: [{ d: "ü" }] });
  const line = `[${JSON.stringify(origin)},${entryText}]`;
  const hash = "AbC+/=hash";
  const expected = Buffer.from(cleanPgText(`${entryText.slice(0, -1)},"contentHash":${JSON.stringify(hash)}}`), "utf8");
  const tick = async () => { await new Promise((r) => setImmediate(r)); };
  const p0 = x._rowBytesPiecesForTest();
  let worst = 0, last = performance.now(), lastOurs = oursMs();
  const iv = setInterval(() => { const t = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(t - last, c - lastOurs)); last = t; lastOurs = c; }, 1);
  const { turns, value: bytes } = await turnsAdvancing(() => x._rowBytesPiecesForTest(), () => x._rowBodyBytesForTest(line, from, hash, tick));
  clearInterval(iv);
  const pieces = x._rowBytesPiecesForTest() - p0;
  ok(Buffer.isBuffer(bytes) && bytes.equals(expected), `a large row's bytes equal the cleaned text's UTF-8 (${expected.length} bytes)`);
  ok(pieces >= Math.ceil((line.length - from) / PIECE) && turns >= pieces, `...encoded in ${pieces} pieces across ${turns} turns`);
  ok(worst < GAP_MS, `...and the encode never held the loop past ${GAP_MS} ms (worst ${Math.round(worst)} ms)`);
  const noHash = await x._rowBodyBytesForTest(line, from, null);
  ok(noHash?.equals(Buffer.from(entryText, "utf8")), "without a hash the bytes are the entry text alone");
  // An escaped NUL or lone surrogate is what cleaning rewrites: that body
  // keeps the text path, even with the escape across a piece's end.
  for (const at of [10, PIECE - 9]) { // the second escape starts three characters before the cut
    const t = JSON.stringify({ k: "a".repeat(at) + "\u0000" + "b".repeat(PIECE) });
    ok(await x._rowBodyBytesForTest(`[${JSON.stringify(origin)},${t}]`, from, hash) === null, `a body holding an escaped NUL (at ${at}) keeps the text path`);
  }
  ok(await x._rowBodyBytesForTest(`[${JSON.stringify(origin)},${JSON.stringify({ k: "\ud800" + "b".repeat(PIECE) })}]`, from, hash) === null, "a body holding an escaped lone surrogate keeps the text path");
  const idx = indexSource();
  const fn = idx.slice(idx.indexOf("async function persistIndexCacheToStateDb("), idx.indexOf("async function importIndexCacheFile("));
  ok(/await rowBodyBytes\(lines\[indexOf\.get\(ids\[0\]\)\]/.test(fn) && /convert_from\(\$3::bytea, 'UTF8'\)::jsonb/.test(fn), "the single-row upsert sends the piecewise bytes");
  // The boot's warm start holds each row's hash: taken in pieces (the largest
  // seller's took 0.7 s in one call), the hash the pull takes the same way.
  const warmAt = idx.indexOf("async function warmStartIndexOnce(");
  const warm = idx.slice(warmAt, idx.indexOf("  warmStartLastCount = n;\n", warmAt));
  ok(/const h = capped || !folded \? null : await persistedHashSliced\(id, folded, tick\);\s*pgOriginHashes\.set\(id, h\);/.test(warm) && /const capped = noteCapOnFold\(id, body\);/.test(warm) && !/persistedHashOf\(/.test(warm), "the warm start hashes each row in pieces");
}

// --- 1i. a chain page (/base lists thousands of sellers) is built in steps:
// the async build yields inside its seller walks, each seller's leaderboard
// stat is joined once rather than per sort comparison, and every byte equals
// the one-pass build.
{
  const mp = await import("../src/market-page.js");
  const snap = x.indexSnapshot(routeCtx);
  const wallets = snap.sellers.map((s) => Object.values(s.payToByNetwork || {})[0]).filter(Boolean);
  const board = { leaderboard: Array.from({ length: 300 }, (_, i) => ({ wallet: wallets[2 * i], wallets: [wallets[2 * i], wallets[2 * i + 1]], callsSettled: 500 - (i % 41), totalUsd: i, uniqueBuyers: 1 })), windowLabel: "30 days" };
  const base = mp.marketSellers("base", snap).length;
  for (const all of [false, true]) {
    const opts = { snapshot: snap, leaderboardSnap: board, all };
    const one = mp.marketPage("base", "https://agent402.tools", opts);
    const sliced = await mp.marketPageAsync("base", "https://agent402.tools", opts);
    let steps = 0, longest = 0;
    const g = mp._marketPageChainStepsForTest("base", "https://agent402.tools", opts);
    let t = oursMs(), r = g.next();
    while (!r.done) { const now = oursMs(); longest = Math.max(longest, now - t); steps++; t = oursMs(); r = g.next(); }
    longest = Math.max(longest, oursMs() - t);
    ok(base > 1000 && one === sliced && r.value === one, `the /base page${all ? " (?all=1)" : ""} built in steps equals the one-pass build (${base} sellers, ${one.length} bytes)`);
    ok(steps >= Math.floor(base / 250) * 3, `...in ${steps} steps (at least three per 250 sellers: the count, the stat join and the roster walk)`);
    ok(longest < GAP_MS, `...none longer than ${GAP_MS} ms (longest ${Math.round(longest)} ms)`);
  }
  // The sort reads a memo: one payTo read per seller, not per comparison.
  let reads = 0;
  const counted = { sellers: snap.sellers.map((s) => (s.local ? s : new Proxy(s, { get(o, k) { if (k === "payToByNetwork") reads++; return o[k]; } }))) };
  mp.marketPage("base", "https://agent402.tools", { snapshot: counted, leaderboardSnap: board });
  const onBase = mp.marketSellers("base", counted).filter((s) => !s.local).length;
  ok(reads > 0 && reads <= onBase * 3, `a chain page reads each seller's payTo a bounded number of times (${reads} reads for ${onBase} sellers)`);
  const srv = serverSource();
  ok(/return marketPageAsync\(chainKey, BASE_URL, \{ snapshot: labelled, rail,/.test(srv), "the chain page route builds through the sliced builder");
}

// --- 2 + 3. source pins
{
  const srv = serverSource();
  const fn = srv.slice(srv.indexOf("async function buildRevenueDaily()"), srv.indexOf("// Daily revenue series for the /revenue chart"));
  ok((fn.match(/await revenueTurn\(\)/g) || []).length >= 5, "the /revenue series yields the event loop between each figure");
  ok(/memoSurfaceAsync\("revenue:daily"/.test(srv), "the /revenue series is served stale while it rebuilds");
  ok(/const events = await externalPaymentEventsForAsync\(w\)/.test(fn) && (fn.match(/\{ events \}/g) || []).length === 6, "the six buyer figures share one read of the payment history");
  ok(/app\.get\("\/__operator\/heap\.json"[\s\S]{0,120}operatorAuthed\(req\)/.test(srv), "the heap read is operator-authed");
  const idx = indexSource();
  ok(/enumerable: false/.test(idx) && !/toolHome: new WeakMap/.test(idx), "per-tool router records are hidden properties, not WeakMap entries");
  ok(/navChainsMemo\.snapshot === snapshot && navChainsMemo\.board === navBoardKey\(board\)/.test(srv), "the chain strip is memoized on the index snapshot and the leaderboard rows");
  // The warming placeholder is a fresh empty list per read: every empty list
  // is one key, or each page rebuilt the strip (6 s of CPU in a crawl cycle,
  // 2026-11-04) until the first scan landed.
  const keySrc = srv.match(/const navBoardKey = (\(board\) => \{[^\n]*\});/);
  const navBoardKey = keySrc ? (0, eval)(keySrc[1]) : null;
  const rows = [{ wallet: "0x1" }];
  ok(navBoardKey && navBoardKey({ leaderboard: [] }) === navBoardKey({ leaderboard: [] }) && navBoardKey({ leaderboard: [] }) === navBoardKey(null) && navBoardKey({ leaderboard: rows }) === rows, "every empty leaderboard is one strip key; a filled one is its own rows");
}

console.log(`test-offload-stalls: ${n} passed`);
process.exit(0);
