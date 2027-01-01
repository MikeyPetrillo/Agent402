// /health?ready=1 (the deploy healthcheck) answers not-ready right after listen until the router worker has
// loaded, so a container in a deploy overlap takes no traffic while route
// queries would run on its main thread; and never longer than
// READY_ROUTER_WAIT_MS, so a worker that will not load cannot fail a deploy.
// With ROUTER_WORKERS=0 there is no worker to wait for and readiness answers
// 200 at once.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import http from "node:http";
import { readFileSync } from "node:fs";
import { isReadinessRead, readinessHolds, waitMsFrom, RAILWAY_HEALTHCHECK_HOST, READY_DIRECTORY_WAIT_DEFAULT_MS, READY_DIRECTORY_WAIT_MAX_MS, READY_HOLD_MAX_MS, HEALTHCHECK_WINDOW_MS, HEALTHCHECK_LEAD_MS, HEALTHCHECK_NEXT_ATTEMPT_MS, READY_HOLD_MARGIN_MS, readinessUnready, boundReleaseLine, directoryWaitMsFrom } from "../src/health-ready.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// A read with Railway's healthcheck Host (fetch does not let a caller set Host).
const railwayRead = (port) => new Promise((resolve, reject) => {
  const r = http.get({ host: "127.0.0.1", port, path: "/health", headers: { host: RAILWAY_HEALTHCHECK_HOST }, timeout: 2000 }, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode, warming: res.headers["retry-after"] || null })); });
  r.on("error", reject); r.on("timeout", () => r.destroy(new Error("timeout")));
});

// --- the decision (src/health-ready.js) -------------------------------------
{
  ok(isReadinessRead({ query: { ready: "1" }, path: "/health", headers: {} }) && isReadinessRead({ query: {}, path: "/health/ready", headers: {} }) && isReadinessRead({ query: {}, path: "/health", headers: { host: "HealthCheck.Railway.App:8080" } }), "readiness reads: ?ready=1, /health/ready, and Railway's healthcheck host on /health");
  ok(!isReadinessRead({ query: {}, path: "/health", headers: { host: "agent402.tools" } }) && !isReadinessRead({ query: {}, path: "/health", headers: {} }), "plain /health from anyone else is liveness");
  const D = { routerWaitMs: 30_000, directoryWaitMs: READY_DIRECTORY_WAIT_DEFAULT_MS };
  ok(READY_DIRECTORY_WAIT_DEFAULT_MS === 30_000, "the directory hold ends 30 s after process start by default, under the healthcheck timeout");
  ok(JSON.stringify(readinessHolds({ ...D, sinceListenMs: 1000, sinceStartMs: 20_000, directoryReady: false })) === '["directory"]', "a directory still warming holds readiness");
  ok(readinessHolds({ ...D, sinceListenMs: 1000, sinceStartMs: 29_999, directoryReady: false }).length === 1 && readinessHolds({ ...D, sinceListenMs: 1000, sinceStartMs: 30_000, directoryReady: false }).length === 0, "and releases 30 s after process start, ready or not, however recently it listened");
  ok(readinessHolds({ ...D, sinceListenMs: 0, sinceStartMs: 45_000, directoryReady: false }).length === 0, "a boot that listens past the bound never holds for the directory");
  ok(readinessHolds({ ...D, sinceListenMs: 1000, sinceStartMs: 5_000, directoryReady: true }).length === 0, "a warmed directory holds nothing");
  ok(JSON.stringify(readinessHolds({ ...D, sinceListenMs: 1000, sinceStartMs: 5_000, routerLoading: true, directoryReady: false })) === '["router","directory"]' && readinessHolds({ ...D, routerWaitMs: 10_000, sinceListenMs: 11_000, sinceStartMs: 20_000, routerLoading: true, directoryReady: false }).join() === "directory", "the router and the directory are held each to its own bound");
  ok(readinessHolds({ ...D, sinceListenMs: null, sinceStartMs: 1, directoryReady: false }).length === 0 && readinessHolds({ routerWaitMs: 0, directoryWaitMs: 0, sinceListenMs: 1, sinceStartMs: 1, routerLoading: true, directoryReady: false }).length === 0, "nothing is held before listen or with both bounds off");
  ok(READY_DIRECTORY_WAIT_MAX_MS === 30_000 && directoryWaitMsFrom("120000") === 30_000 && directoryWaitMsFrom("30001") === 30_000 && directoryWaitMsFrom("20000") === 20_000 && directoryWaitMsFrom(undefined) === 30_000 && directoryWaitMsFrom("bad") === 30_000 && directoryWaitMsFrom("0") === 0, "READY_DIRECTORY_WAIT_MS is held to at most 30000, so no setting runs the hold into the 60 s healthcheck timeout");
  // The worst case against the healthcheck's window, read from the file that
  // declares it. The window runs from container start; the last not-ready answer
  // is at READY_HOLD_MAX_MS after process start, or at listen when that is
  // later, and the next attempt can be a while after it.
  const web = /const webConfig[^]*?healthcheckTimeout:\s*(\d+)/.exec(readFileSync(new URL("../.railway/railway.ts", import.meta.url), "utf8"));
  const windowMs = Number(web?.[1]) * 1000, NEXT_ATTEMPT_MS = 10_000, SLOW_LISTEN_MS = 32_000;
  // The end of every hold for a boot that listens at `listen` with a router and a directory that never load, at the longest settings.
  const holdsEnd = (listen, routerWaitMs = 600_000) => {
    let end = listen;
    for (let t = listen; t <= listen + 700_000; t += 500) if (readinessHolds({ sinceListenMs: t - listen, sinceStartMs: t, routerLoading: true, routerWaitMs, directoryReady: false, directoryWaitMs: directoryWaitMsFrom("999999") }).length) end = t + 500;
    return end;
  };
  const worst = [0, 5_000, SLOW_LISTEN_MS, 45_000, 60_000, 120_000].map((l) => [l, holdsEnd(l)]);
  ok(worst.every(([l, end]) => end <= Math.max(l, READY_HOLD_MAX_MS)), `whatever the settings, no hold lasts past ${READY_HOLD_MAX_MS / 1000} s after process start, and a later listen is ready at once (${worst.map(([l, e]) => `${l / 1000}->${e / 1000}`).join(", ")} s)`);
  ok(windowMs >= 3 * READY_HOLD_MAX_MS && worst.every(([, end]) => end + NEXT_ATTEMPT_MS < windowMs), `the declared healthcheck window (${windowMs / 1000} s) holds the worst case with an attempt to spare, even for a listen at 120 s`);
  // The window the service runs with (60 s); the file above is applied by hand,
  // so the bound must fit this one too. The platform's clock starts before the
  // process does, so every time below is moved by that lead: the bound is the
  // window less the lead, one more attempt and a margin, as a tested sum.
  ok(HEALTHCHECK_WINDOW_MS === 60_000 && HEALTHCHECK_LEAD_MS >= 10_000 && HEALTHCHECK_NEXT_ATTEMPT_MS >= NEXT_ATTEMPT_MS && READY_HOLD_MARGIN_MS >= 10_000, `the bound is sized for a 60 s window, a lead of at least the 10 s measured, a 10 s wait for the next attempt and at least 10 s to spare (${HEALTHCHECK_LEAD_MS / 1000}, ${HEALTHCHECK_NEXT_ATTEMPT_MS / 1000}, ${READY_HOLD_MARGIN_MS / 1000} s)`);
  ok(READY_HOLD_MAX_MS === 30_000 && HEALTHCHECK_LEAD_MS + READY_HOLD_MAX_MS + HEALTHCHECK_NEXT_ATTEMPT_MS + READY_HOLD_MARGIN_MS === HEALTHCHECK_WINDOW_MS, `lead + longest hold + next attempt + margin is the whole window: ${HEALTHCHECK_LEAD_MS / 1000} + ${READY_HOLD_MAX_MS / 1000} + ${HEALTHCHECK_NEXT_ATTEMPT_MS / 1000} + ${READY_HOLD_MARGIN_MS / 1000} = ${HEALTHCHECK_WINDOW_MS / 1000} s`);
  // The time, on the platform's clock, of the attempt that reads ready.
  const readyAttemptAt = (listen, routerWaitMs) => HEALTHCHECK_LEAD_MS + holdsEnd(listen, routerWaitMs) + HEALTHCHECK_NEXT_ATTEMPT_MS;
  const early = [0, 5_000, 15_000, 24_000, 29_500];
  ok(early.every((l) => readyAttemptAt(l) + READY_HOLD_MARGIN_MS <= HEALTHCHECK_WINDOW_MS), `a boot that listens inside the bound is read ready with the margin left, whatever its settings (${early.map((l) => `${l / 1000}->${readyAttemptAt(l) / 1000}`).join(", ")} s into the window)`);
  // The deploy of 2026-12-31: process start 10 s into the window, listening 24 s
  // later, a router that had not loaded, a 30 s router wait.
  const INCIDENT_LISTEN_MS = 24_000;
  ok(readyAttemptAt(INCIDENT_LISTEN_MS, 30_000) === 50_000, `the boot that lost the race (listening 24 s after process start, 34 s into the window) is now read ready by ${readyAttemptAt(INCIDENT_LISTEN_MS, 30_000) / 1000} s into the window`);
  // Control: the bound that deploy ran with ended its hold in the window's last second.
  ok(HEALTHCHECK_LEAD_MS + 50_000 >= HEALTHCHECK_WINDOW_MS, "control: with the 50 s bound it ran with, the hold ended 60 s into a 60 s window, so the sum above would fail on it");
  // A boot that listens after the bound holds nothing: its first read is ready.
  ok([READY_HOLD_MAX_MS, SLOW_LISTEN_MS, 45_000, 55_000].every((l) => holdsEnd(l) === l), "a listen at or past the bound is never held: the first readiness read after it is answered ready");
  ok(JSON.stringify(readinessHolds({ ...D, sinceListenMs: 17_000, sinceStartMs: 29_000, routerLoading: true })) === '["router"]' && readinessHolds({ ...D, sinceListenMs: 18_000, sinceStartMs: 30_000, routerLoading: true }).length === 0, "the router hold still holds until that bound, and not past it");
  // What a bound released, and the one line that says so.
  ok(readinessUnready({ ...D, routerLoading: true, directoryReady: false }).join() === "router,directory" && readinessUnready({ ...D }).length === 0 && readinessUnready({ routerWaitMs: 0, directoryWaitMs: 0, routerLoading: true, directoryReady: false }).length === 0, "what is still loading is named whether or not it is held for; a wait turned off names nothing");
  const line = boundReleaseLine({ unready: ["router", "directory"], sinceListenMs: 6_000, sinceStartMs: 30_000 });
  ok(typeof line === "string" && /^\[ready\] readiness released by its bound/.test(line) && line.includes("router and directory") && line.includes("30 s after process start") && line.includes("6 s after listen") && !line.includes("\n") && boundReleaseLine({ unready: [] }) === null, `a release by the bound is one line naming what was still loading and when; a real ready is no line (${line})`);
  ok(waitMsFrom(undefined, 45_000) === 45_000 && waitMsFrom("0", 45_000) === 0 && waitMsFrom("bad", 45_000) === 45_000 && waitMsFrom("2500", 1) === 2500, "the bound reads its variable, 0 turns it off");
}

const releasedByBound = (log) => (log.match(/\[ready\] readiness released by its bound/g) || []).length;
async function boot(env) {
  // The listening line is enough: the samples below start right after listen,
  // before /health?ready=1 turns 200.
  const t0 = Date.now();
  const srv = await bootServer({
    stores: false,
    readyPath: null,
    timeoutMs: 90_000,
    env: { FREE_MODE: "true", ROUTER_WORKERS: "1", ROUTER_WORKER_TEST_HOOKS: "1", X402_INDEX_CRAWL: "off", ...env },
  });
  const port = srv.port;
  const seen = [];
  let listenAt = 0;
  while (Date.now() - t0 < 90_000) {
    try {
      // Read the log BEFORE the request: a sample is "loaded" only when the
      // worker had loaded when the server answered it, never when it loaded
      // between the answer and this read.
      const loadedBefore = /worker \d+ loaded/.test(srv.log());
      const r = await fetch(`http://127.0.0.1:${port}/health?ready=1`, { signal: AbortSignal.timeout(2000) });
      const live = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
      const path = await fetch(`http://127.0.0.1:${port}/health/ready`, { signal: AbortSignal.timeout(2000) });
      const rw = await railwayRead(port);
      if (!listenAt) listenAt = Date.now();
      seen.push({ at: Date.now() - listenAt, fromSpawn: Date.now() - t0, status: r.status, path: path.status, railway: rw.status, retryAfter: rw.warming, live: live.status, loaded: loadedBefore, loadedAfter: /worker \d+ loaded/.test(srv.log()) });
      if (r.status === 200) break;
    } catch { /* not listening yet */ }
    await wait(150);
  }
  const log = srv.log();
  await srv.stop();
  return { seen, log };
}

{
  const { seen, log } = await boot({ ROUTER_WORKER_TEST_WARM_DELAY_MS: "4000", READY_ROUTER_WAIT_MS: "30000" });
  const first = seen[0], last = seen[seen.length - 1];
  // "Loaded" is after the worker's own warm-up query (src/router-pool.js,
  // scripts/test-router-warmup.js), so readiness waited for that query too.
  ok(/worker \d+ loaded: [^\n]*warm-up query answered/.test(log), "the booted server's worker ran its warm-up query before it was loaded");
  ok(first?.status === 503 && first.loaded === false, `right after listen, with the worker still loading, /health is 503 (${JSON.stringify(first)})`);
  ok(last?.status === 200 && last.loadedAfter === true, `it turns 200 once the worker has loaded (${JSON.stringify(last)})`);
  ok(seen.filter((s) => s.status === 503).every((s) => !s.loaded || s.at < 1000), "it never stays 503 after the worker loaded");
  ok(seen.every((s) => s.live === 200), "plain /health (liveness, the monitors) answers 200 throughout");
  ok(seen[seen.length - 1].path === 200, "/health/ready turns 200 with /health?ready=1 (the path form Railway's setting accepts)");
  ok(seen.some((s) => s.path === 503), "/health/ready is 503 while the worker loads");
  ok(seen.some((s) => s.railway === 503 && s.retryAfter) && last.railway === 200, "Railway's healthcheck host on plain /health reads readiness too: 503 with Retry-After while held, then 200");
  ok(releasedByBound(log) === 0, "a boot released by being ready logs no bound-release line");
}
{
  const { seen, log } = await boot({ ROUTER_WORKER_TEST_WARM_DELAY_MS: "60000", READY_ROUTER_WAIT_MS: "3000" });
  const last = seen[seen.length - 1];
  ok(releasedByBound(log) === 1 && /released by its bound[^\n]*still loading router /.test(log), `a worker that never loaded: the release is logged once, naming the router (${releasedByBound(log)} line(s))`);
  ok(last?.status === 200 && last.loaded === false && last.at >= 2500 && last.at < 8000, `a worker that will not load holds /health only for READY_ROUTER_WAIT_MS (${JSON.stringify(last)})`);
}
{
  const { seen } = await boot({ ROUTER_WORKER_TEST_WARM_DELAY_MS: "60000", READY_ROUTER_WAIT_MS: "0" });
  ok(seen[0]?.status === 200, `READY_ROUTER_WAIT_MS=0 turns the wait off (${JSON.stringify(seen[0])})`);
}

{
  const { seen } = await boot({ ROUTER_WORKERS: "0", READY_ROUTER_WAIT_MS: "60000" });
  ok(seen[0]?.status === 200 && seen[0]?.path === 200, `ROUTER_WORKERS=0: readiness does not wait for a worker (${JSON.stringify(seen[0])})`);
}
// A real boot whose directory reads as still warming (the READY_TEST_HOOKS seam):
// /health/ready and Railway's healthcheck host answer 503 until the bound
// after PROCESS start, then 200; a bound already past at listen holds nothing.
{
  // The boot waits 8 s more before it listens (the seam), so a hold timed
  // from listen would end near listen + 20 s (about 29 s after spawn) and one
  // timed from process start near 20 s: the window below tells them apart.
  const { seen, log } = await boot({ ROUTER_WORKERS: "0", READY_TEST_HOOKS: "1", READY_TEST_DIRECTORY_COLD: "1", READY_DIRECTORY_WAIT_MS: "20000", READY_TEST_LISTEN_DELAY_MS: "8000" });
  const first = seen[0], last = seen[seen.length - 1];
  ok(releasedByBound(log) === 1 && /released by its bound[^\n]*still loading directory /.test(log), `a directory still cold at its bound: the release is logged once though four reads were answered ready (${releasedByBound(log)} line(s))`);
  ok(first?.status === 503 && first.path === 503 && first.railway === 503 && first.live === 200 && first.fromSpawn >= 8_000, `a cold directory holds readiness (and only readiness) after a late listen (${JSON.stringify(first)})`);
  ok(last?.status === 200 && last.path === 200 && last.fromSpawn >= 19_000 && last.fromSpawn < first.fromSpawn + 20_000 - 3_000, `it is released at the bound after process start, well before listen + the bound (${JSON.stringify({ firstFromSpawn: first?.fromSpawn, last })})`);
}
{
  const { seen } = await boot({ ROUTER_WORKERS: "0", READY_TEST_HOOKS: "1", READY_TEST_DIRECTORY_COLD: "1", READY_DIRECTORY_WAIT_MS: "1" });
  ok(seen[0]?.status === 200 && seen[0]?.railway === 200, `a bound that passed before listen holds nothing (${JSON.stringify(seen[0])})`);
}
{
  const { seen } = await boot({ ROUTER_WORKERS: "0", READY_TEST_DIRECTORY_COLD: "1", READY_DIRECTORY_WAIT_MS: "60000" });
  ok(seen[0]?.status === 200, `the cold seam is inert without READY_TEST_HOOKS=1 (${JSON.stringify(seen[0])})`);
}
console.log(`\ntest-health-router-warming: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
