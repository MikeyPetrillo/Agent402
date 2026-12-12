// CI performance gate: paid calls keep flowing while free search is flooded.
//
// On 2026-09-25 a local load test with a production-sized index showed 50
// addresses sending uncached /api/route searches pushing a paid-path probe to
// a 10 s median, a quarter of it timing out. This boots a server warm-started
// from a production-sized synthetic index (the same deterministic fixture the
// router perf pin uses, 3,000 sellers / 100k+ tools), floods uncached searches
// from 50 addresses, and runs a steady paid-path probe beside it. Fails when:
//   - any paid-path call does not answer 200,
//   - the paid-path p95 passes PERF_PAID_P95_MS (default 600; CI runners are
//     slower than a laptop; without the CPU budget the p95 measured 3.4 s),
//     or, on a host that already answers the same probe slowly with no flood
//     at all, PERF_PAID_FLOOD_RATIO (default 25) times that probe's p95,
//   - one turn of the server's event loop holds its thread over 1 s during the
//     flood.
//
// Both are read so the host does not decide them. A buyer waits on the wall
// clock, so the p95 stays a wall-clock latency, but a host busy with other
// work (a CI runner shared with other jobs, a laptop running other suites)
// stretches every wake-up of the server and this client: under sixteen spinning
// processes on an eight-core laptop the same probe read about twenty times its
// idle p95 with nothing in the server changed. The probe is therefore first run
// alone against the same server, in the same run, and the flood's p95 is
// judged against the larger of the fixed budget and a multiple of that one:
// on an idle host the fixed budget decides (the probe alone reads a few ms),
// and a flood that starves the paid path (seconds, hundreds of times the probe
// alone) fails on any host. The stall is read inside the server on the ours
// clock (scripts/lib/loop-gap-preload.js, scripts/lib/ours-clock.js): the
// longest turn the server's own work held its thread, not how long the host
// kept a runnable thread waiting.
//
// The flood starts only once the router worker reports loaded. Until then
// route queries run on the main thread by design (src/router-pool.js), and a
// fixed sleep was not long enough on a slow runner: the flood then measured
// that boot window, not steady state.
//
// The probe is a separate client with its own keep-alive connections, opened
// before the flood, the way a buyer's own client (or the edge proxy in front
// of the server) holds a connection. On the flood's shared fetch pool the
// probe opened a fresh connection whenever the 50 flood loops held every
// socket, and a fresh connection waits in the kernel accept queue behind every
// connection opened before it: Node accepts one connection per event-loop
// turn, so a probe opened beside the flood's 50 connections waited one loaded
// turn per connection ahead of it, while its handler took 2 ms and no single
// turn was long enough to read as a stall.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { bootServer } from "./lib/boot-server.js";
import { buildRoutePerfFixture } from "./lib/route-perf-fixture.js";
import { waitUntil } from "./lib/wait-until.js";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const TOKEN = "perf-budget-operator-token-0123456789";
const FLOOD_MS = Number(process.env.PERF_FLOOD_MS || 8000);
const ALONE_MS = 4000;
const PAID_P95_MS = Number(process.env.PERF_PAID_P95_MS || 600);
const FLOOD_RATIO = Number(process.env.PERF_PAID_FLOOD_RATIO || 25);
const STALL_MS = 1000;

// --- the fixture, written in the warm-start NDJSON format
const dir = mkdtempSync(join(tmpdir(), "a402-perf-"));
const file = join(dir, "x402-index-cache.json");
const lines = [];
const now = Date.now();
buildRoutePerfFixture({ cache: { set: (o, e) => lines.push(JSON.stringify([o, { ...e, fetchedAt: now, source: "manifest" }])) } });
writeFileSync(join(dir, "x402-index-cache.ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: lines.length }), ...lines].join("\n") + "\n");
ok(lines.length >= 2900, `fixture written (${lines.length} sellers)`);

const srv = await bootServer({
  stores: "perf-budget",
  ipc: true, args: ["--import", "./scripts/lib/loop-gap-preload.js"],
  env: { TRUST_PROXY_HOPS: "1", FREE_MODE: "true", INDEX_CACHE_FILE: file, INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_INDEX_CRAWL: "on", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", AGENT402_OPERATOR_TOKEN: TOKEN },
}).catch((e) => { console.error(e.message); return null; });
const base = srv?.url;
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
try {
  ok(Boolean(srv), "server booted");
  let sellers = 0;
  await waitUntil(async () => {
    try { sellers = (await (await fetch(`${base}/api/index?limit=1`)).json()).sellerCount || 0; } catch { /* warming */ }
    return sellers >= 2900;
  }, { stepMs: 500 });
  ok(sellers >= 2900, `the index warm-started at production size inside the 60 s deadline (${sellers} sellers)`);
  const operator = { headers: { authorization: `Bearer ${TOKEN}` } };
  let pool = null;
  await waitUntil(async () => {
    try { pool = (await (await fetch(`${base}/__operator/perf.json`, operator)).json()).routerPool; } catch { /* warming */ }
    return pool?.loaded === true;
  }, { stepMs: 500 });
  ok(pool?.loaded === true, `a router worker is loaded before the flood, inside the 60 s deadline (${JSON.stringify(pool?.workers || [])})`);

  // The paid probe: its own client and keep-alive connections, opened now.
  const probeAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  const paidCall = (text) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ text });
    const req = http.request(`${base}/api/hash`, { method: "POST", agent: probeAgent, timeout: 20_000, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "payment-signature": "perf-budget-paid-probe".padEnd(48, "x") } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, reused: req.reusedSocket }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("probe timed out"), { name: "TimeoutError" })));
    req.on("error", reject);
    req.end(body);
  });
  const warm = await Promise.all(Array.from({ length: 4 }, (_, k) => paidCall(`warm ${k}`)));
  ok(warm.every((r) => r.status === 200), "the paid probe's connections are open before the flood");

  // The same probe, at the same pace, against the same server with no flood:
  // what this host gives the paid path on its own, read in this run.
  const alone = [];
  for (const until = Date.now() + ALONE_MS; Date.now() < until;) {
    const t0 = performance.now();
    const r = await paidCall(`alone ${t0}`).catch((e) => ({ status: e?.name || "error" }));
    if (r.status === 200) alone.push(performance.now() - t0);
    await new Promise((res) => setTimeout(res, 100));
  }
  const aloneP95 = pct(alone, 0.95);
  ok(alone.length >= ALONE_MS / 300, `the probe alone, no flood: ${alone.length} calls, p95 ${aloneP95?.toFixed(1)} ms`);

  // The server's own turns, read inside it on the ours clock.
  const gapWaits = new Map();
  srv.child.on("message", (m) => { const w = m && gapWaits.get(`${m.loopGap}:${m.id}`); if (w) { gapWaits.delete(`${m.loopGap}:${m.id}`); w(m); } });
  const loopGap = (verb) => new Promise((resolve, reject) => {
    const id = `${verb}-${Date.now()}`;
    const t = setTimeout(() => reject(new Error(`the server's loop meter did not answer ${verb}`)), 30_000);
    gapWaits.set(`${verb === "start" ? "started" : "result"}:${id}`, (m) => { clearTimeout(t); resolve(m); });
    srv.child.send({ loopGap: verb, id });
  });
  await fetch(`${base}/__operator/perf.json?reset=1`, operator);
  await loopGap("start");

  // This process drives the flood too; its own loop delay is time a probe
  // spends waiting here, after the server has answered.
  const clientLag = monitorEventLoopDelay({ resolution: 10 });
  clientLag.enable();
  const until = Date.now() + FLOOD_MS;
  const words = ["json", "csv", "weather", "price", "token", "pdf", "image", "hash", "dns", "email", "wallet", "stock", "search", "crypto", "qr", "uuid"];
  let i = 0;
  const flood = Promise.all(Array.from({ length: 50 }, async () => {
    while (Date.now() < until) {
      const k = i++;
      const q = `${words[k % 16]} ${words[(k * 7) % 16]} ${words[(k * 11) % 16]} ${k}`;
      try { const r = await fetch(`${base}/api/route?q=${encodeURIComponent(q)}`, { headers: { "x-forwarded-for": `198.51.100.${k % 50}` }, signal: AbortSignal.timeout(20_000) }); await r.arrayBuffer(); } catch { /* the flood's own fate is not asserted */ }
    }
  }));
  const paid = [], paidStatus = {};
  const probes = [];
  let fresh = 0; // probe calls that had to open a new connection mid-flood
  while (Date.now() < until) {
    const t0 = performance.now();
    probes.push(paidCall(String(t0))
      .then((r) => { paid.push(performance.now() - t0); if (!r.reused) fresh++; paidStatus[r.status] = (paidStatus[r.status] || 0) + 1; })
      .catch((e) => { paid.push(performance.now() - t0); paidStatus[e?.name || "error"] = (paidStatus[e?.name || "error"] || 0) + 1; }));
    await new Promise((r) => setTimeout(r, 100));
  }
  await Promise.all([flood, ...probes]);
  const gap = await loopGap("stop");
  clientLag.disable();
  probeAgent.destroy();
  const perf = await (await fetch(`${base}/__operator/perf.json?top=200&min=1`, operator)).json();
  const hashRow = (perf.routes || []).find((r) => /\/api\/hash\b/.test(r.route));
  console.log(`# attribution: server ${hashRow ? `${hashRow.route} total p50=${hashRow.totalMs.p50}ms p95=${hashRow.totalMs.p95}ms n=${hashRow.window}` : "no /api/hash row"}; client loop delay p50=${Math.round(clientLag.percentile(50) / 1e6)}ms p99=${Math.round(clientLag.percentile(99) / 1e6)}ms max=${Math.round(clientLag.max / 1e6)}ms; probe calls on a new connection=${fresh}; router served ${JSON.stringify(perf.routerPool?.served || {})}`);
  const p95 = Math.round(pct(paid, 0.95));
  const p95Bound = Math.max(PAID_P95_MS, Math.round(FLOOD_RATIO * aloneP95));
  console.log(`# server loop during the flood: longest turn ${gap.worst.toFixed(0)} ms (${gap.reading}; wall ${gap.worstWall.toFixed(0)} ms); p95 bound ${p95Bound} ms: ${PAID_P95_MS} ms or ${FLOOD_RATIO}x the probe alone (${aloneP95.toFixed(1)} ms)`);
  console.log(`# paid-path: n=${paid.length} p50=${Math.round(pct(paid, 0.5))}ms p95=${p95}ms max=${Math.round(maxOf(paid))}ms statuses=${JSON.stringify(paidStatus)}; flood searches=${i}; shed=${JSON.stringify(perf.shed)}; stalls=${perf.loop.stalls} worst=${perf.loop.worstMs}ms`);
  ok(paid.length >= FLOOD_MS / 150 && Object.keys(paidStatus).every((k) => k === "200"), `every paid-path call answered 200 during the flood (${JSON.stringify(paidStatus)})`);
  ok(p95 <= p95Bound, `paid-path p95 ${p95} ms <= ${p95Bound} ms (${PAID_P95_MS} ms, or ${FLOOD_RATIO}x the same probe with no flood: ${aloneP95.toFixed(1)} ms) while 50 addresses flood uncached search`);
  ok(gap.worst >= 0 && gap.worst <= STALL_MS, `no event-loop stall over 1 s during the flood: the server's longest turn held its thread ${gap.worst.toFixed(0)} ms on the ${gap.reading} clock (wall ${gap.worstWall.toFixed(0)} ms; server's wall-clock stalls ${perf.loop.stalls || 0}, worst ${perf.loop.worstMs} ms)`);
} finally {
  srv?.child.kill("SIGKILL");
}
console.log(`test-perf-budget: ${n} passed`);
