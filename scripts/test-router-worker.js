// Router worker pool (src/router-pool.js, src/router-worker-thread.js).
//
// A route query holds the thread for its whole CPU cost even when sliced,
// and a burst of them takes turns at the slice boundaries, so every other
// request waits behind the burst (prod read "[loop-lag] event loop blocked
// 1388ms"). The pool scores in a worker thread that imports the index module
// and holds a replica of the stores a query reads. What this file pins:
//   (a) the worker's answer is byte-identical to the in-thread answer, on the
//       prod-sized fixture, for every include mode, a network filter, a
//       shared scored memo and a catalog, and the busy time is reported;
//   (b) on a booted server, a burst of 20 concurrent uncached router queries
//       leaves /health answering fast and the main loop unblocked, with the
//       in-thread boot measured beside it for the report;
//   (c) a crashed worker falls back to this thread and is replaced;
//   (d) a query past its deadline fails clearly and the worker is recycled;
//   (e) an index change (set, replace, delete, Bazaar quality) reaches the
//       worker before the next query;
//   (f) with no worker, a burst over the index's backlog takes turns: the
//       backlog is scanned a few times, not once per query, and the in-thread
//       boot answers its burst in turn (the rest the honest busy 503).
// Offline: the server boots warm-started from the fixture with the crawler's
// first cycle deferred, so nothing leaves the machine.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf, minOf } from "./lib/spread-safe.js";
process.env.X402_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "1";
process.env.ROUTER_WORKER_TEST_HOOKS = "1";
process.env.ROUTER_WORKER_HEAP_MB = "1024"; // every worker here runs under a heap cap (section d2)
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { buildRoutePerfFixture, GOLDEN_QUERIES } from "./lib/route-perf-fixture.js";
import { waitUntil } from "./lib/wait-until.js";

const xi = await import("../src/x402-index.js");
const pool = await import("../src/router-pool.js");
const { routeQuery, routeQueryAsync, routeQueryAsyncInThread, _routeCandidateYieldsForTest, _routeQueryStepsForTest, _verdictsReadForTest, _routeIndexStatsForTest, _cacheForTests, _setBazaarQualityForTest, warmRouteIndex, _routeIndexSettledForTest } = xi;
const { startRouterPool, stopRouterPool, routerPoolStatus, routerPoolLoaded, _routerPoolForTest: hooks } = pool;

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };

// ------------------------------------------------------------- (a) identical answers
const cache = _cacheForTests();
const { ctx } = buildRoutePerfFixture({ cache, setBazaarQuality: _setBazaarQualityForTest });
warmRouteIndex(); await _routeIndexSettledForTest();
const t0 = performance.now();
startRouterPool();
await routerPoolLoaded();
const loadMs = Math.round(performance.now() - t0);
// A replacement worker does the same load as this first one (import, resync,
// warm the index), so its wait is scaled from this load on this machine, not
// a fixed 30 s: a loaded CI runner (the weekly sweep, three suites at once)
// took close to 30 s for a load that takes 8 s idle, and both loads move
// together (measured six at once: first 15.3 to 16.1 s, replacement 14.8 to
// 15.1 s, clock shifted or not). A worker that never loads still fails it.
const RELOAD_WAIT_MS = Math.max(30_000, 3 * loadMs);
const st0 = routerPoolStatus();
ok(st0.loaded && st0.workers.length === 1, `one worker loaded with the ${cache.size}-seller fixture in ${loadMs} ms (resync ${st0.lastResyncMs} ms, ${st0.cloneMs} ms of main-thread cloning)`);
// Every copy to the worker is bounded: at most 200 sellers and 20,000 tools
// a message (one seller's tools go whole), so no clone holds this thread for
// the whole fixture at once, on any machine.
let biggestSeller = 0;
for (const v of cache.values()) biggestSeller = Math.max(biggestSeller, Array.isArray(v?.tools) ? v.tools.length : 0);
const toolCap = Math.max(20_000, biggestSeller);
ok(st0.largestStoreMessage.entries <= 200 && st0.largestStoreMessage.tools <= toolCap, `the largest copy to the worker held ${st0.largestStoreMessage.entries} sellers and ${st0.largestStoreMessage.tools} tools (at most 200 and ${toolCap})`);
const wst = await hooks.workerStats();
ok(wst && wst.cacheSize === cache.size && wst.routeIndex.indexedTools > 100_000, `the worker holds every seller (${wst?.cacheSize}) and indexed ${wst?.routeIndex?.indexedTools} tools (worker heap ${wst?.heapUsedMb} MB)`);

const HEAVY = "get the price of a token and the data for a wallet in usdc on base";
const queries = [...GOLDEN_QUERIES, HEAVY, "the and for a of on with to", "ip", "wallet balance usdc"];
let compared = 0, mismatched = [];
let busyTotal = 0, busyCalls = 0;
for (const q of queries) {
  for (const include of ["external", "all", "local"]) {
    const a = routeQuery({ query: q, top: 25, include, ...ctx });
    const b = await routeQueryAsync({ query: q, top: 25, include, ...ctx }, { onBusy: (ms) => { busyTotal += ms; busyCalls++; } });
    compared++;
    if (!same(a, b)) mismatched.push(`${q}/${include}`);
  }
}
ok(mismatched.length === 0, `worker and in-thread answers identical on ${compared} query/include pairs${mismatched.length ? ` (differ: ${mismatched.join(", ")})` : ""}`);
ok(routerPoolStatus().served.worker >= compared, `every async query was served by the worker (${routerPoolStatus().served.worker})`);
ok(busyCalls === compared && busyTotal > 0, `onBusy reported the worker's CPU for each query (${busyCalls} calls, ${Math.round(busyTotal)} ms total)`);
{
  // A loaded worker answers its first query of a row as fast as its next: its
  // warm build read every row's injection verdict (src/x402-index.js
  // INLINE_DEFERS_VERDICTS). Left for the first query, the verdicts made the
  // pass above cost 3 to 5 times this second one, and a cold worker's burst
  // queued past the query deadline (CI, 2.28.5). A ratio, so a slow runner
  // slows both passes alike.
  let again = 0;
  for (const q of queries) for (const include of ["external", "all", "local"]) await routeQueryAsync({ query: q, top: 25, include, ...ctx }, { onBusy: (ms) => { again += ms; } });
  ok(busyTotal <= 2 * again, `a loaded worker's first pass costs at most twice its second (${Math.round(busyTotal)} ms then ${Math.round(again)} ms)`);
}
{
  const args = { query: "chat completions", top: 20, include: "external", networkFilter: "solana", strictNetwork: true, ...ctx };
  ok(same(routeQuery(args), await routeQueryAsync(args)), "a network filter with strictNetwork gives the same answer from the worker");
  const args2 = { query: "chat completions", top: 20, include: "external", networkFilter: "base", ...ctx };
  ok(same(routeQuery(args2), await routeQueryAsync(args2)), "a Base network filter gives the same answer from the worker");
}
{
  // One memo across two calls (the /api/route page and its shortlist).
  const m1 = {}, m2 = {};
  const a1 = routeQuery({ query: "json to csv", top: 5, include: "all", scoredMemo: m1, ...ctx });
  const a2 = routeQuery({ query: "json to csv", top: 25, include: "all", scoredMemo: m1, ...ctx });
  const b1 = await routeQueryAsync({ query: "json to csv", top: 5, include: "all", scoredMemo: m2, ...ctx });
  const b2 = await routeQueryAsync({ query: "json to csv", top: 25, include: "all", scoredMemo: m2, ...ctx });
  ok(same(a1, b1) && same(a2, b2), "a scored memo shared by two calls gives the same two answers from the worker");
}
{
  // An empty query and a query with no terms take the same envelope.
  ok(same(routeQuery({ query: "", top: 5, include: "all", ...ctx }), await routeQueryAsync({ query: "", top: 5, include: "all", ...ctx })), "the empty-query envelope is the same from the worker");
}

// ------------------------------------------------------------- (e) refresh reaches the worker
{
  const origin = "https://fresh-seller.example";
  const entry = (tools) => ({ manifest: { name: "fresh", homepage: origin }, tools: tools.map((t) => ({ seller: origin, method: "POST", route: `/api/${(t.sellerProvided?.slug ?? t.slug)}`, category: "data", tags: [], price: 0.002, networks: ["eip155:8453"], description: "", ...t })), fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
  const find = async (q) => (await routeQueryAsync({ query: q, top: 10, include: "external", ...ctx })).results.map((r) => `${r.seller}|${(r.sellerProvided?.slug ?? r.slug)}`);
  ok(!(await find("kumquats")).length, "before the set, nothing answers the new word");
  cache.set(origin, entry([{ slug: "kumquat-finder", name: "Kumquat finder", description: "Finds kumquats.", tags: ["fruit", "citrus"] }]));
  ok((await find("kumquats")).includes(`${origin}|kumquat-finder`), "a seller set on the main thread is routed by the worker on the very next query");
  const tagged = (await routeQueryAsync({ query: "kumquats", top: 10, include: "external", ...ctx })).results.find((r) => r.seller === origin);
  ok(tagged && same(tagged.sellerProvided?.tags, ["fruit", "citrus"]), `a row's tags survive the trip to the worker, in its envelope (${JSON.stringify(tagged?.sellerProvided?.tags)})`);
  cache.set(origin, entry([{ slug: "quince-finder", name: "Quince finder", description: "Finds quinces now." }]));
  const after = await find("kumquats");
  ok(!after.length && (await find("quinces")).includes(`${origin}|quince-finder`), "a replaced entry's new rows are found and its old rows are gone");
  _setBazaarQualityForTest(origin, { calls30d: 5, payers30d: 7, lastCalledAt: null });
  const row = (await routeQueryAsync({ query: "quinces", top: 10, include: "external", ...ctx })).results.find((r) => r.seller === origin);
  ok(row && row.why.bazaarPayers30d === 7, `a Bazaar quality change reaches the worker (payers30d ${row?.why?.bazaarPayers30d})`);
  // The per-wallet split rides along (it is non-enumerable on the main
  // thread): a count measured at a circular wallet breaks no tie in the
  // worker either, the in-thread answer.
  {
    const { _setLeaderboardSnapshotForTests, _resetLeaderboardCacheForTests } = await import("../src/leaderboard.js");
    const WC = "0x" + "c1".repeat(20), WO = "0x" + "c2".repeat(20);
    const folded = new Map();
    xi.foldBazaarQuality(folded, origin, { l30DaysTotalCalls: 50, l30DaysUniquePayers: 9 }, WC);
    xi.foldBazaarQuality(folded, origin, { l30DaysTotalCalls: 5, l30DaysUniquePayers: 2 }, WO);
    _setLeaderboardSnapshotForTests({ asOf: new Date().toISOString(), leaderboard: [], walletEvidence: { [WC]: { circular: true, callsSettled: 0, uniqueBuyers: 0 } } });
    _setBazaarQualityForTest(origin, folded.get(origin));
    const ask = { query: "quinces", top: 10, include: "external", ...ctx };
    const here = routeQuery(ask).results.find((r) => r.seller === origin);
    const there = (await routeQueryAsync(ask)).results.find((r) => r.seller === origin);
    ok(here?.why?.bazaarPayers30d === 2, `in-thread: the circular wallet's payers are not read for the tie (payers30d ${here?.why?.bazaarPayers30d})`);
    ok(there?.why?.bazaarPayers30d === 2, `the worker reads the same split and the same circular set (payers30d ${there?.why?.bazaarPayers30d})`);
    ok(!("byPayTo" in (there?.bazaar || {})) && !("payersOffBase" in (there?.bazaar || {})), "the split stays off the served bazaar object");
    _resetLeaderboardCacheForTests();
  }
  cache.delete(origin);
  _setBazaarQualityForTest(origin, null);
  ok(!(await find("quinces")).length, "a deleted seller is gone from the worker's answers");
  ok(routerPoolStatus().served.inThread === 0 && routerPoolStatus().fallbacks === 0, "all of that was served by the worker, none fell back");
}

// ------------------------------------------------------------- (c) crash falls back and recovers
{
  const before = routerPoolStatus();
  ok(hooks.crashWorker(), "the worker is told to crash");
  // Give the crash a moment to land, then query: the answer comes from this thread.
  await sleep(300);
  const a = routeQuery({ query: HEAVY, top: 10, include: "external", ...ctx });
  const b = await routeQueryAsync({ query: HEAVY, top: 10, include: "external", ...ctx });
  const mid = routerPoolStatus();
  ok(same(a, b), "a query while no worker is loaded answers identically from this thread");
  ok(mid.crashes === before.crashes + 1 && !mid.loaded && mid.served.inThread >= 1, `the crash was counted and the query ran in-thread (crashes ${mid.crashes}, inThread ${mid.served.inThread})`);
  const t1 = performance.now();
  await Promise.race([routerPoolLoaded(), sleep(RELOAD_WAIT_MS)]);
  const after = routerPoolStatus();
  ok(after.loaded && after.restarts >= 1, `a replacement worker loaded in ${Math.round(performance.now() - t1)} ms (restarts ${after.restarts})`);
  const served = after.served.worker;
  const c = await routeQueryAsync({ query: HEAVY, top: 10, include: "external", ...ctx });
  ok(same(a, c) && routerPoolStatus().served.worker === served + 1, "the replacement worker serves the same answer");
}

// ------------------------------------------------------------- (d) deadline
{
  // A second for the worker to take the query up: a worker that shows nothing
  // for a whole deadline is replaced before its query starts (onDeadline's
  // no-progress path), which a 300 ms deadline met on a starved CPU (seven
  // busy cores of eight), so the query fell back and no deadline was read.
  hooks.setDeadlineMs(1000);
  const before = routerPoolStatus();
  const hung = hooks.hangQuery(3000, { query: "ip", top: 5, include: "external", ...ctx });
  const behind = routeQueryAsync({ query: "json to csv", top: 5, include: "external", ...ctx });
  let err = null;
  try { await hung; } catch (e) { err = e; }
  ok(err && err.code === "router_query_deadline" && /deadline/.test(err.message) && err.statusCode === 503, `the hung query fails with a clear deadline error (${err?.message})`);
  const b = await behind;
  ok(same(b, routeQuery({ query: "json to csv", top: 5, include: "external", ...ctx })), "the query queued behind it answers identically from this thread");
  const mid = routerPoolStatus();
  ok(mid.deadlines === before.deadlines + 1 && mid.fallbacks >= before.fallbacks + 1, `the deadline was counted and the queued query fell back (deadlines ${mid.deadlines}, fallbacks ${mid.fallbacks})`);
  hooks.setDeadlineMs(10_000);
  await Promise.race([routerPoolLoaded(), sleep(RELOAD_WAIT_MS)]);
  ok(routerPoolStatus().loaded, "a fresh worker is loaded after the recycle");
  // The deadline times a query's own run, not its wait in the queue: two
  // 700 ms queries posted together under a 1,000 ms deadline both answer (the
  // second ends about 1,400 ms after it was posted), and nothing is recycled.
  hooks.setDeadlineMs(1000);
  const q0 = routerPoolStatus();
  const pair = await Promise.allSettled([700, 700].map((ms) => hooks.hangQuery(ms, { query: "ip", top: 5, include: "external", ...ctx })));
  const q1 = routerPoolStatus();
  hooks.setDeadlineMs(10_000);
  ok(pair.every((r) => r.status === "fulfilled") && q1.deadlines === q0.deadlines && q1.restarts === q0.restarts, `a query queued behind another is timed from its own start (${pair.map((r) => r.status).join(", ")}; deadlines ${q0.deadlines} -> ${q1.deadlines})`);
  // Late timers (a loaded runner): this thread is held past the running
  // query's deadline, so the queued query's no-progress check and the running
  // query's deadline fire in one late turn, the queued one first. The running
  // query still fails with the deadline error; it is not handed to this thread
  // as if its worker had hung between queries (the weekly sweep read
  // "(undefined)" above once).
  hooks.setDeadlineMs(1000);
  const l0 = routerPoolStatus();
  const lw = hooks.workers().find((w) => w.state === "loaded");
  const hung2 = hooks.hangQuery(3000, { query: "ip", top: 5, include: "external", ...ctx });
  const behind2 = routeQueryAsync({ query: "json to csv", top: 5, include: "external", ...ctx });
  await waitUntil(() => [...lw.inflight.values()].some((j) => j.started), { deadlineMs: 900, stepMs: 1 });
  const startedSeen = [...lw.inflight.values()].some((j) => j.started);
  while (Date.now() - lw.lastProgressAt < 1100) { /* this thread held past both timers */ }
  let err2 = null;
  try { await hung2; } catch (e) { err2 = e; }
  await behind2;
  const l1 = routerPoolStatus();
  hooks.setDeadlineMs(10_000);
  ok(startedSeen && err2?.code === "router_query_deadline" && l1.deadlines === l0.deadlines + 1, `with this thread late past both timers, the running query still fails with the deadline error (${err2?.message}; started ${startedSeen})`);
  await Promise.race([routerPoolLoaded(), sleep(RELOAD_WAIT_MS)]);
}
// ------------------------------------------------------------- (d2) a worker that reaches its heap cap
// ROUTER_WORKER_HEAP_MB caps a worker's heap. Reaching it must never fail a
// buyer's query: the query the worker held is answered from this thread, the
// exit is counted, and a replacement loads under the same cap.
{
  const { routerWorkerHeapMb } = pool;
  ok(routerWorkerHeapMb({}) === 0 && routerWorkerHeapMb({ ROUTER_WORKER_HEAP_MB: "0" }) === 0 && routerWorkerHeapMb({ ROUTER_WORKER_HEAP_MB: "12" }) === 0 && routerWorkerHeapMb({ ROUTER_WORKER_HEAP_MB: "3072" }) === 3072, "no cap unless ROUTER_WORKER_HEAP_MB names one of 64 MB or more");
  // Every worker of this suite was started under the cap set at the top.
  const before = routerPoolStatus();
  ok(before.loaded && process.env.ROUTER_WORKER_HEAP_MB === "1024", `a worker is loaded under a 1024 MB cap (heap ${(await hooks.workerStats())?.heapUsedMb} MB)`);
  const want = routeQuery({ query: HEAVY, top: 10, include: "external", ...ctx });
  let got = null, err = null;
  try { got = await hooks.fillHeapQuery({ query: HEAVY, top: 10, include: "external", ...ctx }); } catch (e) { err = e; }
  const mid = routerPoolStatus();
  ok(!err && same(got, want), `the query a worker held when it reached its heap cap is answered from this thread, the same answer (${err?.message || "answered"})`);
  ok(mid.heapCapExits === before.heapCapExits + 1 && mid.crashes === before.crashes + 1 && mid.fallbacks >= before.fallbacks + 1 && mid.deadlines === before.deadlines, `the exit is counted as a heap cap exit and a fallback, not a deadline (heapCapExits ${mid.heapCapExits}, fallbacks ${mid.fallbacks})`);
  // A replacement loads as after any crash (section c); until then queries run here.
  ok(same(await routeQueryAsync({ query: HEAVY, top: 10, include: "external", ...ctx }), want), "a query with no worker loaded answers from this thread");
}
await stopRouterPool();
ok(routerPoolStatus().workers.length === 0, "stopRouterPool leaves no worker");

// ------------------------------------------------------------- (b) a booted server under a burst
// The fixture, written in the warm-start NDJSON format (as test-perf-budget.js).
const TOKEN = "router-worker-operator-token-0123456789";
const dir = mkdtempSync(join(tmpdir(), "a402-router-worker-"));
const file = join(dir, "x402-index-cache.json");
{
  const lines = [];
  const now = Date.now();
  buildRoutePerfFixture({ cache: { set: (o, e) => lines.push(JSON.stringify([o, { ...e, fetchedAt: now, source: "manifest" }])) } });
  writeFileSync(join(dir, "x402-index-cache.ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: lines.length }), ...lines].join("\n") + "\n");
}
const BURST = 20;
const HOT = ["price", "token", "wallet", "data", "api", "list", "fetch", "get", "chain", "base", "usdc", "balance", "transaction", "block", "quote", "rate", "search", "web", "json", "convert"];
const burstQueries = Array.from({ length: BURST }, (_, k) => `get the ${HOT[k % HOT.length]} of a ${HOT[(k + 3) % HOT.length]} and the ${HOT[(k + 7) % HOT.length]} for a ${HOT[(k + 11) % HOT.length]} on ${HOT[(k + 13) % HOT.length]} ${k}`);

// ------------------------------------------------------------- (f) a burst over a backlog, in this thread
// Entries the index does not hold yet are scanned whole by each query that
// reads them. A burst of 20 did that scan side by side (19 times the backlog's
// rows between them) and every query ended together, past the discovery
// deadline on a boot (0 of 20 answered). They now take turns in arrival order
// (src/x402-index.js backlogTurn): each takes its view when the one before
// ends, with the drain further on, so the rows tested stay a few times the
// backlog and the first query answers first. Counts and a ratio, so a slow
// runner moves neither.
{
  const { totalRemoteTools: backlogRows } = buildRoutePerfFixture({ cache, sellers: 1000, toolsTarget: 33000 });
  const pending = _routeIndexStatsForTest().pending;
  const y0 = _routeCandidateYieldsForTest();
  const t0b = performance.now();
  const ends = await Promise.all(burstQueries.map((q) => routeQueryAsyncInThread({ query: q, top: 25, include: "external", ...ctx }).then((r) => ({ ms: performance.now() - t0b, rows: r.results.length }))));
  const tested = (_routeCandidateYieldsForTest() - y0) * 16; // a yield every 16 rows tested (ROUTE_CANDIDATE_YIELD_MASK)
  const first = minOf(ends.map((e) => e.ms)), last = maxOf(ends.map((e) => e.ms));
  ok(pending >= 900 && ends.every((e) => e.rows > 0), `a burst over a backlog of ${pending} entries answers every query with rows`);
  ok(tested <= 8 * backlogRows, `the burst tested ${tested} unindexed rows, ${(tested / backlogRows).toFixed(1)} times the backlog's ${backlogRows} (at most 8)`);
  ok(first <= 0.6 * last, `the first query of the burst answers first (${Math.round(first)} ms, the last ${Math.round(last)} ms)`);
}
{
  // A call whose scored memo already holds its ranking (the /api/route
  // shortlist after its page) scans nothing, so it never waits for a turn:
  // queued behind every page call of a burst, each request's shortlist ended
  // with the burst's last query.
  // A backlog of text no screen has read, which only the page's query names:
  // the page passes over it quickly while the drain is still screening it.
  for (let i = 0; i < 2000; i++) {
    const origin = `https://later${i}.example`;
    const tools = Array.from({ length: 30 }, (_, j) => ({ seller: origin, method: "GET", route: `/api/later-${i}-${j}`, slug: `later-${i}-${j}`, name: `later tool ${i} ${j}`, description: `holds the later${i}y record ${j}`, category: "data", tags: [`l${i}`], price: 0.01, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0x" + String(20000 + i).padStart(40, "0") } }));
    cache.set(origin, { manifest: { name: `later${i}`, homepage: origin }, tools, fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
  }
  const memo = {};
  const page = routeQueryAsyncInThread({ query: "later5y", top: 5, include: "external", scoredMemo: memo, ...ctx });
  let behindAt = null, shortlistAt = null;
  const behind = routeQueryAsyncInThread({ query: burstQueries[1], top: 25, include: "external", ...ctx }).then(() => { behindAt = performance.now(); });
  await page;
  const backlogThen = _routeIndexStatsForTest().pending;
  const shortlist = await routeQueryAsyncInThread({ query: "later5y", top: 25, include: "external", scoredMemo: memo, ...ctx }).then((r) => { shortlistAt = performance.now(); return r; });
  await behind;
  ok(backlogThen > 0 && shortlist.results.length > 0 && shortlistAt < behindAt, `a shortlist call over its page's memo is not queued behind another query's turn (backlog ${backlogThen} entries; shortlist ${Math.round(behindAt - shortlistAt)} ms before the query queued ahead of it)`);
}
{
  // A query whose caller stopped waiting before its turn (the server's busy
  // answer already sent, its signal aborted) scans nothing and passes the turn
  // on; the query holding a turn reports it (onTurn), which is how the
  // server's busy limit leaves the turn out of its count.
  buildRoutePerfFixture({ cache, sellers: 400, toolsTarget: 13000 });
  const turns = [];
  const holder = routeQueryAsyncInThread({ query: burstQueries[2], top: 5, include: "external", ...ctx }, { onTurn: (on) => turns.push(on) });
  const gaveUp = new AbortController();
  const queued = routeQueryAsyncInThread({ query: burstQueries[3], top: 5, include: "external", ...ctx }, { signal: gaveUp.signal, onTurn: () => turns.push("queued") });
  gaveUp.abort();
  const [h, qd] = await Promise.allSettled([holder, queued]);
  ok(h.status === "fulfilled" && h.value.results.length > 0 && turns.join(",") === "true,false", `the query holding the backlog turn answers and reports its turn (${turns.join(",")})`);
  ok(qd.status === "rejected" && qd.reason?.code === "router_query_abandoned" && qd.reason?.statusCode === 503, `a queued query whose caller gave up scans nothing (${qd.status}: ${qd.reason?.code})`);
}
{
  // A query whose caller stops waiting while it holds a backlog turn (the
  // server's turn bound, DISCOVERY_TURN_MAX_MS, or its busy limit) ends at its
  // next slice and passes the turn on: the query queued behind it answers.
  buildRoutePerfFixture({ cache, sellers: 400, toolsTarget: 13000 });
  const turns = [];
  const stop = new AbortController();
  let slices = 0;
  const holder = routeQueryAsyncInThread({ query: burstQueries[4], top: 5, include: "external", ...ctx }, { signal: stop.signal, onTurn: (on) => turns.push(on), onBusy: () => { if (++slices === 2) stop.abort(); } });
  const next = routeQueryAsyncInThread({ query: burstQueries[5], top: 5, include: "external", ...ctx });
  const [h, nx] = await Promise.allSettled([holder, next]);
  ok(h.status === "rejected" && h.reason?.code === "router_query_abandoned" && /during its run/.test(h.reason?.message) && turns.join(",") === "true,false" && slices <= 3,
    `a query told to stop while it holds the turn ends at its next slice and ends its turn (${h.status}: ${h.reason?.message}; turns ${turns.join(",")}; ${slices} slices)`);
  ok(nx.status === "fulfilled" && nx.value.results.length > 0, `the query queued behind it gets the turn and answers (${nx.status})`);
  // Control: the same query with no signal runs to its answer.
  buildRoutePerfFixture({ cache, sellers: 400, toolsTarget: 13000 });
  const whole = await routeQueryAsyncInThread({ query: burstQueries[4], top: 5, include: "external", ...ctx }, { onBusy: () => {} });
  ok(whole.results.length > 0, "control: with no signal the query runs to its answer");
}
{
  // A query's scan of the backlog decides a row is a candidate by its text:
  // the category verdict (a screen of every row, a fifth of a cold query's
  // time) is read for the rows that score, not for every row it tests; the
  // injection verdict is read for every row (the served screen reads its
  // kept answers). Rows of text no screen has read yet, one query driven to its end in
  // this turn, so the drain reads none of them in between.
  const origins = [];
  for (let i = 0; i < 100; i++) {
    const origin = `https://fresh${i}.example`;
    origins.push(origin);
    const tools = Array.from({ length: 30 }, (_, j) => ({ seller: origin, method: "GET", route: `/api/fresh-${i}-${j}`, slug: `fresh-${i}-${j}`, name: `fresh tool ${i} ${j}`, description: `reads the kind${i}x record number ${j} as json`, category: "data", tags: [`f${i}`], price: 0.01, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0x" + String(9000 + i).padStart(40, "0") } }));
    cache.set(origin, { manifest: { name: `fresh${i}`, homepage: origin }, tools, fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
  }
  const { steps } = _routeQueryStepsForTest({ query: "kind7x", top: 5, include: "external", ...ctx });
  let r = steps.next();
  while (!r.done) r = steps.next();
  const read = origins.map(_verdictsReadForTest).filter(Boolean).reduce((a, x) => ({ rows: a.rows + x.rows, injected: a.injected + x.injected, excluded: a.excluded + x.excluded }), { rows: 0, injected: 0, excluded: 0 });
  ok(r.value.results.length > 0 && read.rows === 3000, `one query scanned the fresh backlog and answered (${read.rows} rows, ${r.value.results.length} answered)`);
  ok(read.injected === read.rows && read.excluded <= read.rows / 4, `the scan read the category verdicts of the rows that score only (category ${read.excluded}, injection ${read.injected} of ${read.rows})`);
}

async function bootAndBurst(routerWorkers) {
  let srv = null;
  const log = () => (srv?.log() || "").split("\n").filter((l) => l.trim()).map((l) => l.slice(0, 300));
  const bootOpts = {
    stores: `router-worker-${routerWorkers}`,
    timeoutMs: 60_000,
    env: { FREE_MODE: "true", INDEX_CACHE_FILE: file, INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", AGENT402_OPERATOR_TOKEN: TOKEN, ROUTE_INDEX_WARM_DELAY_MS: "500", X402_INDEX_CRAWL: "on", ROUTER_WORKERS: String(routerWorkers), ROUTER_WORKER_TEST_HOOKS: "", LOOP_LAG_WARN_MS: "250",
      // In-thread, a busy limit shorter than any machine's first scan of the
      // warm start's backlog, so the boot below reads what a slow runner reads.
      ...(routerWorkers === 0 ? { DISCOVERY_COMPUTE_DEADLINE_MS: "2000" } : {}) },
  };
  let base = "";
  const op = (q = "") => fetch(`${base}/__operator/perf.json${q}`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.json());
  try {
    srv = await bootServer(bootOpts).catch((e) => { assert.fail(`server booted (ROUTER_WORKERS=${routerWorkers}): ${e.message}`); });
    base = srv.url;
    let sellers = 0;
    await waitUntil(async () => {
      try { sellers = (await (await fetch(`${base}/api/index?limit=1`)).json()).sellerCount || 0; } catch { /* warming */ }
      return sellers >= 2900;
    }, { stepMs: 500 });
    assert.ok(sellers >= 2900, `the index warm-started at production size inside the 60 s deadline (${sellers} sellers)`);
    // The route index builds off the query path; with workers, wait for one.
    let perf = null;
    await waitUntil(async () => {
      perf = await op();
      return routerWorkers === 0 || Boolean(perf.routerPool?.loaded);
    }, { stepMs: 250 });
    assert.ok(routerWorkers === 0 || perf.routerPool?.loaded, `a router worker loaded on the server inside the 60 s deadline (${JSON.stringify(perf.routerPool)})`);
    await sleep(1500);
    await op("?reset=1");
    // The burst: 20 distinct uncached heavy queries at once, from loopback (no
    // per-client budget), with /health probed back to back beside them.
    const health = [];
    let burstDone = false;
    const tb = performance.now();
    const burst = Promise.all(burstQueries.map((q) => fetch(`${base}/api/route?q=${encodeURIComponent(q)}&top=25&include=external`, { signal: AbortSignal.timeout(60_000) }).then(async (r) => ({ status: r.status, body: await r.json() })).catch((e) => ({ status: 0, error: String(e) })))).then((r) => { burstDone = true; return r; });
    while (!burstDone) {
      const t = performance.now();
      try { await (await fetch(`${base}/health`, { signal: AbortSignal.timeout(30_000) })).arrayBuffer(); health.push(performance.now() - t); }
      catch { health.push(30_000); }
      await sleep(10);
    }
    const results = await burst;
    const burstMs = Math.round(performance.now() - tb);
    const after = await op();
    const answered = results.filter((r) => r.status === 200 && Array.isArray(r.body?.results) && r.body.results.length > 0).length;
    const missed = results.filter((r) => !(r.status === 200 && Array.isArray(r.body?.results) && r.body.results.length > 0)).map((r) => `${r.status}${r.body?.error ? ` ${String(r.body.error).slice(0, 60)}` : r.error ? ` ${r.error.slice(0, 60)}` : ""}`);
    // A query that is not answered is told so honestly: the busy 503 with its Retry-After.
    const dishonest = results.filter((r) => !(r.status === 200 && Array.isArray(r.body?.results) && r.body.results.length > 0) && !(r.status === 503 && /busy/.test(String(r.body?.error)) && Number(r.body?.retryAfterSeconds) > 0)).map((r) => `${r.status} ${String(r.body?.error || r.error || "").slice(0, 60)}`);
    const stallLines = log().filter((l) => l.includes("[loop-lag]")).length;
    return { answered, missed, dishonest, burstMs, healthN: health.length, p50: Math.round(pct(health, 0.5)), p95: Math.round(pct(health, 0.95)), max: Math.round(maxOf(health)), worstMs: after.loop.worstMs, stalls: after.loop.stalls, stallLines, routerPool: after.routerPool, lastMinute: after.loop.lastMinute };
  } finally {
    srv?.child.kill("SIGKILL");
  }
}

const inThread = await bootAndBurst(0);
console.log(`# in-thread (ROUTER_WORKERS=0): burst of ${BURST} answered ${inThread.answered} in ${inThread.burstMs} ms; /health n=${inThread.healthN} p50=${inThread.p50}ms p95=${inThread.p95}ms max=${inThread.max}ms; main-loop worst hold ${inThread.worstMs} ms, stalls>=250ms ${inThread.stalls}`);
// The burst lands while the warm start's backlog is still being indexed. In
// arrival order (backlogTurn), the queries answer one after another. The busy
// limit counts a query's wait for its turn and not the turn itself, so the
// query holding the turn answers however long this machine takes to scan the
// backlog (a CI runner took longer than the limit and none answered); one the
// limit reaches while it waits is the honest busy 503 and gives up its place.
// With no turns, every query scanned the whole backlog side by side and none
// answered (0/20 at 2.28.5). The boot's busy limit is 2 s, under the first
// scan on any machine, and the checks are properties, so a slow runner moves
// no bound.
ok(inThread.answered >= 1 && inThread.dishonest.length === 0, `the in-thread boot answers the burst in turn (${inThread.answered}/${BURST} with rows; the rest the busy 503${inThread.dishonest.length ? `; not honest: ${inThread.dishonest.join("; ")}` : ""})`);
const worker = await bootAndBurst(1);
console.log(`# worker (ROUTER_WORKERS=1): burst of ${BURST} answered ${worker.answered} in ${worker.burstMs} ms; /health n=${worker.healthN} p50=${worker.p50}ms p95=${worker.p95}ms max=${worker.max}ms; main-loop worst hold ${worker.worstMs} ms, stalls>=250ms ${worker.stalls}; pool ${JSON.stringify(worker.routerPool)}`);
ok(worker.answered === BURST, `every query of the burst answered 200 with rows on the worker boot (${worker.answered}/${BURST}${worker.missed.length ? `; missed: ${worker.missed.join("; ")}` : ""})`);
ok(worker.routerPool.served.worker >= BURST, `the burst was served by the worker (${worker.routerPool.served.worker} worker-served, ${worker.routerPool.served.inThread} in-thread)`);
// The bound. With the scoring in the worker, a /health probe waits only for
// this thread's own work per answer (a message post, the dispatch-field
// projection and the JSON of a 25-row page), tens of milliseconds at most on
// a slow runner; 200 ms leaves that room four times over and sits under the
// loop monitor's 500 ms tick, while a regression to in-thread scoring (0.5-3 s
// holds, measured on prod and reproduced by the in-thread boot above) cannot
// pass it. The worst main-loop hold bound is the same number for the same
// reason: the loop monitor's lateness IS the longest hold.
const HEALTH_P95_MS = Number(process.env.ROUTER_WORKER_HEALTH_P95_MS || 200);
ok(worker.p95 <= HEALTH_P95_MS, `/health p95 ${worker.p95} ms <= ${HEALTH_P95_MS} ms during the burst on the worker boot`);
ok(worker.worstMs <= HEALTH_P95_MS, `the main loop's worst hold ${worker.worstMs} ms <= ${HEALTH_P95_MS} ms during the burst on the worker boot`);
ok(worker.stalls === 0, `no main-loop stall over 250 ms during the burst on the worker boot (${worker.stalls})`);
const bootBig = worker.routerPool.largestStoreMessage || { entries: Infinity, tools: Infinity };
ok(bootBig.entries <= 200 && bootBig.tools <= toolCap, `on the booted server the largest copy to the worker held ${bootBig.entries} sellers and ${bootBig.tools} tools (the warm start's changes go across turns)`);
console.log(`test-router-worker: ${n} passed`);
