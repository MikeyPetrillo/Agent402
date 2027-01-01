// A router worker runs one query of its own before it takes a buyer's
// (src/router-pool.js, the warm-up).
//
// Right after a restart the first route queries a fresh worker took ran past
// the query deadline and each buyer was answered 503: the worker's index was
// built, but it had never scored a query, and what the main index took in
// while the worker synced was indexed on that first query's clock. What this
// file pins:
//   (a) a worker with a built index is `warming`, not `loaded`: a buyer's
//       query meanwhile runs on this thread, and the worker has served none;
//   (b) the warm-up waits for the main index's warm start, ships what moved
//       meanwhile, runs the caller's query once, and only then is the worker
//       loaded (the worker holds the late seller before its first query);
//   (c) a warm-up past ROUTER_WARMUP_MS is reported as timed out, so readiness
//       stops waiting, while the worker still takes no query until its own
//       has answered;
//   (d) a worker whose warm-up query never answers is replaced;
//   (e) with no warm-up query (or ROUTER_WARMUP_MS=0) a worker is loaded as
//       soon as its index is built, as before;
//   (f) a worker started ahead of the pool (prestartRouterWorkers, before the
//       server listens) only imports: it is sent nothing and serves nothing
//       until startRouterPool, which keeps it and starts no second one.
// Offline: a small fixture, nothing leaves the machine.
//
//   node scripts/test-router-warmup.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.X402_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "1";
process.env.ROUTER_WORKER_TEST_HOOKS = "1";
import assert from "node:assert/strict";
import { buildRoutePerfFixture } from "./lib/route-perf-fixture.js";
import { waitUntil } from "./lib/wait-until.js";

const xi = await import("../src/x402-index.js");
const pool = await import("../src/router-pool.js");
const { routeQuery, routeQueryAsync, _cacheForTests, _setBazaarQualityForTest, warmRouteIndex, _routeIndexSettledForTest } = xi;
const { startRouterPool, prestartRouterWorkers, stopRouterPool, routerPoolStatus, routerPoolLoaded, ROUTER_WARM_QUERY, _routerPoolForTest: hooks } = pool;

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const LOAD_WAIT_MS = 60_000;
const stateOf = () => routerPoolStatus().workers[0]?.state;

const cache = _cacheForTests();
const { ctx } = buildRoutePerfFixture({ cache, setBazaarQuality: _setBazaarQualityForTest, sellers: 120, toolsTarget: 2400, filler: 60, localTools: 40 });
warmRouteIndex(); await _routeIndexSettledForTest();
const warmArgs = () => ({ query: ROUTER_WARM_QUERY, top: 10, include: "all", ...ctx });

// ------------------------------------------------------------- (a) (b) warming, then loaded
{
  let ready = false, asked = 0;
  startRouterPool({ warmQuery: () => { asked++; return warmArgs(); }, warmReady: () => ready });
  await waitUntil(() => stateOf() === "warming", { deadlineMs: LOAD_WAIT_MS, stepMs: 20 });
  const st = routerPoolStatus();
  ok(stateOf() === "warming" && st.loaded === false && st.warmupTimedOut === false && asked === 0, `a worker whose index is built is warming, not loaded, while the main index is in its warm start (${stateOf()})`);
  const a = routeQuery({ query: "json to csv", top: 5, include: "external", ...ctx });
  const b = await routeQueryAsync({ query: "json to csv", top: 5, include: "external", ...ctx });
  const mid = routerPoolStatus();
  ok(same(a, b) && mid.served.worker === 0 && mid.served.inThread >= 1 && mid.workers[0].served === 0, `a buyer's query meanwhile runs on this thread, and the worker has served none (inThread ${mid.served.inThread})`);
  // A seller the main index takes in while the worker waits (a warm start that
  // finishes after the resync): the copy of an existing entry under a new origin.
  const [, sample] = [...cache.entries()].find(([, v]) => Array.isArray(v?.tools) && v.tools.length > 0);
  cache.set("https://late-seller.example", JSON.parse(JSON.stringify(sample)));
  ready = true;
  await Promise.race([routerPoolLoaded(), sleep(LOAD_WAIT_MS)]);
  const after = routerPoolStatus();
  ok(after.loaded && asked === 1 && after.warmups.done === 1 && after.warmups.timedOut === 0, `once the warm start ends the warm-up query runs once and the worker is loaded (asked ${asked}, done ${after.warmups.done}, ${after.warmups.lastMs} ms)`);
  ok(after.served.worker === 0 && after.workers[0].served === 0, "the warm-up query is no buyer's query: it is not counted as served");
  const wst = await hooks.workerStats();
  ok(wst && wst.cacheSize === cache.size, `the worker held the seller that arrived meanwhile before its first query (${wst?.cacheSize} of ${cache.size})`);
  const c = await routeQueryAsync({ query: "json to csv", top: 5, include: "external", ...ctx });
  ok(same(c, routeQuery({ query: "json to csv", top: 5, include: "external", ...ctx })) && routerPoolStatus().served.worker === 1, "the loaded worker serves the next query, with the in-thread answer");
  await stopRouterPool();
}

// ------------------------------------------------------------- (c) a warm-up past its bound
{
  hooks.setWarmupMs(400);
  const t0 = Date.now();
  startRouterPool({ warmQuery: () => ({ ...warmArgs(), __testHangMs: 2500 }) });
  await waitUntil(() => routerPoolStatus().warmupTimedOut === true, { deadlineMs: LOAD_WAIT_MS, stepMs: 20 });
  const st = routerPoolStatus();
  ok(st.warmupTimedOut === true && st.loaded === false && stateOf() === "warming" && st.warmups.timedOut === 1, `a warm-up past its bound is reported as timed out while the worker is still not loaded (${stateOf()})`);
  const before = st.served.inThread;
  await routeQueryAsync({ query: "qr code", top: 5, include: "external", ...ctx });
  ok(routerPoolStatus().served.inThread === before + 1, "a query during a timed-out warm-up still runs on this thread");
  await stopRouterPool();
  ok(Date.now() - t0 < LOAD_WAIT_MS && routerPoolStatus().workers.length === 0, "stopping during a warm-up leaves no worker");
}
{
  // The query answers after the bound and inside three of them: the worker is loaded then.
  hooks.setWarmupMs(600);
  startRouterPool({ warmQuery: () => ({ ...warmArgs(), __testHangMs: 1000 }) });
  await waitUntil(() => routerPoolStatus().warmupTimedOut === true, { deadlineMs: LOAD_WAIT_MS, stepMs: 20 });
  const timedOut = routerPoolStatus().warmupTimedOut;
  await Promise.race([routerPoolLoaded(), sleep(LOAD_WAIT_MS)]);
  const st = routerPoolStatus();
  ok(timedOut && st.loaded && st.warmupTimedOut === false && st.restarts === 0, `a warm-up query that answers after its bound loads the worker, with no restart (restarts ${st.restarts})`);
  await stopRouterPool();
}

// ------------------------------------------------------------- (d) a warm-up query that never answers
{
  hooks.setWarmupMs(300);
  const r0 = routerPoolStatus().restarts;
  startRouterPool({ warmQuery: () => ({ ...warmArgs(), __testHangMs: 30_000 }) });
  await waitUntil(() => routerPoolStatus().restarts > r0, { deadlineMs: LOAD_WAIT_MS, stepMs: 50 });
  const st = routerPoolStatus();
  ok(st.restarts > r0 && st.loaded === false, `a worker whose warm-up query never answers is replaced (restarts ${st.restarts - r0})`);
  await stopRouterPool();
}

// ------------------------------------------------------------- (e) no warm-up
{
  hooks.setWarmupMs(15_000);
  const d0 = routerPoolStatus().warmups.done;
  startRouterPool();
  await Promise.race([routerPoolLoaded(), sleep(LOAD_WAIT_MS)]);
  ok(routerPoolStatus().loaded && routerPoolStatus().warmups.done === d0, "with no warm-up query a worker is loaded once its index is built");
  await stopRouterPool();
  hooks.setWarmupMs(0);
  let asked = 0;
  startRouterPool({ warmQuery: () => { asked++; return warmArgs(); } });
  await Promise.race([routerPoolLoaded(), sleep(LOAD_WAIT_MS)]);
  ok(routerPoolStatus().loaded && asked === 0, "ROUTER_WARMUP_MS=0 turns the warm-up off");
  await stopRouterPool();
}

// ------------------------------------------------------------- (f) started ahead of the pool
{
  hooks.setWarmupMs(15_000);
  const r0 = routerPoolStatus().restarts;
  ok(prestartRouterWorkers() === 1 && prestartRouterWorkers() === 0 && hooks.workers().length === 1, "a worker is started ahead of the pool, once");
  const early = hooks.workers()[0];
  await waitUntil(() => early.readyEarly === true, { deadlineMs: LOAD_WAIT_MS, stepMs: 20 });
  const st = routerPoolStatus();
  ok(early.readyEarly === true && early.state === "starting" && early.seq === 0 && st.enabled === false && st.loaded === false, `it has imported and waits: nothing was sent to it and the pool is not on (state ${early.state}, ${early.seq} messages)`);
  const a = routeQuery({ query: "json to csv", top: 5, include: "external", ...ctx });
  const b = await routeQueryAsync({ query: "json to csv", top: 5, include: "external", ...ctx });
  ok(same(a, b) && early.served === 0, "a query before the pool starts runs on this thread");
  let asked = 0;
  startRouterPool({ warmQuery: () => { asked++; return warmArgs(); } });
  await Promise.race([routerPoolLoaded(), sleep(LOAD_WAIT_MS)]);
  const after = routerPoolStatus();
  ok(after.loaded && hooks.workers().length === 1 && hooks.workers()[0] === early && early.state === "loaded" && asked === 1 && after.restarts === r0, `startRouterPool keeps that worker, syncs it and runs its warm-up query: no second worker (${hooks.workers().length} worker, asked ${asked})`);
  const viaWorker = await routeQueryAsync({ query: "json to csv", top: 5, include: "external", ...ctx });
  ok(same(viaWorker, a) && early.served === 1, "and it then answers a buyer's query as the main thread does");
  await stopRouterPool();
  // One still importing when the pool starts is synced when it reports ready.
  prestartRouterWorkers();
  const late = hooks.workers()[0];
  startRouterPool();
  await Promise.race([routerPoolLoaded(), sleep(LOAD_WAIT_MS)]);
  ok(routerPoolStatus().loaded && hooks.workers().length === 1 && hooks.workers()[0] === late, "a worker still importing when the pool starts is the one that loads");
  await stopRouterPool();
}

console.log(`\ntest-router-warmup: ${n} passed`);
process.exit(0);
