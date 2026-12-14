#!/usr/bin/env node
// The counts-only memory read (/__operator/memory.json, src/process-memory.js):
// where the process's memory sits, cheap enough to take on production after a
// deploy. Pinned here:
//   - it reports the process and V8 figures, every registered store by its
//     entry count, the pool workers' heaps and child processes' RSS;
//   - a store that only has a sampling figure is never sized by it (its figure
//     throws here and the read still answers);
//   - no code on the read's path takes a heap snapshot, starts a profiler or
//     walks a store's members (a source scan, plus a run with the snapshot
//     APIs replaced by ones that count calls);
//   - on a production-sized index its synchronous part costs under
//     READ_CPU_MS of thread CPU;
//   - the child-process walk reads a /proc tree correctly (a fixture tree);
//   - the route answers 404 without the operator token, 200 private no-store
//     with it (scripts/test-operator-routes-refuse.js also lists it).
// Offline; boots a free-mode server.
import "./lib/offline-stores.js";
import { minOf } from "./lib/spread-safe.js";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import v8 from "node:v8";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const READ_CPU_MS = 60;

// --- 1. no heap walk, snapshot or profiler on the read's path (source)
{
  const src = readFileSync(new URL("../src/process-memory.js", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const stores = readFileSync(new URL("../src/memory-stores.js", import.meta.url), "utf8");
  const countsFn = stores.slice(stores.indexOf("function countOf("), stores.indexOf("/**\n * Size every registered store within"));
  const ops = readFileSync(new URL("../src/server/operator-ops.js", import.meta.url), "utf8");
  const route = ops.slice(ops.indexOf('app.get("/__operator/memory.json"'), ops.indexOf("\n});", ops.indexOf('app.get("/__operator/memory.json"')) + 4);
  const BANNED = /writeHeapSnapshot|getHeapSnapshot|HeapProfiler|startSampling|getSamplingProfile|node:inspector|Session\(|approx\(|approxBytes|sampledSum|sampleBytes|\.figure\(|s\.read\(\)\s*\|\|\s*\{\}/;
  ok(src.length > 500 && !BANNED.test(src), "src/process-memory.js calls no heap snapshot, profiler or sampler");
  ok(countsFn.length > 300 && !/approx\(|sampledSum|samplePositions|kind === "figure" \?/.test(countsFn) && /countsOnly/.test(countsFn), "memoryStoreCounts reads sizes and counts only: no sampler, and a figure-only store is listed without its figure");
  ok(route.length > 100 && !BANNED.test(route) && /indexMemoryFigures\(\)/.test(route) && /private, no-store/.test(route), "the route reads the index's counts without its sampled bytes, and answers private, no-store");
  ok(BANNED.test("v8.writeHeapSnapshot()") && BANNED.test("indexMemoryFigures({ sampleBytes: true })"), "control: the scan catches a snapshot call and the index's sampled read");
}

// --- 2. the read itself (offline)
const ms = await import("../src/memory-stores.js");
const pm = await import("../src/process-memory.js");
{
  ms._resetMemoryStoresForTest();
  let figureCalls = 0;
  ms.registerMemoryStore("t.map", () => new Map([[1, 1], [2, 2], [3, 3]]), { note: "a map" });
  ms.registerMemoryStore("t.sampledOnly", null, { note: "figure only", figure: () => { figureCalls++; throw new Error("sampled"); } });
  ms.registerMemoryStore("t.counted", null, { note: "counted", figure: () => { figureCalls++; return {}; }, count: () => ({ entries: 1000, bytesPerEntry: 1048.576 }) });
  const w = ms.trackWorker("t.pool", new Worker("setInterval(() => {}, 1000)", { eval: true }));
  await new Promise((res) => w.once("online", res));
  const r = await pm.processMemoryRead({ extra: { index: { entries: 0 } } });
  await w.terminate();
  ok(r.process.rssMb > 0 && r.process.heapUsedMb > 0 && r.heap.limitMb > 0 && Array.isArray(r.heap.spaces) && r.heap.spaces.length > 3, `process and V8 figures (rss ${r.process.rssMb} MB, heap ${r.process.heapUsedMb} MB, ${r.heap.spaces.length} spaces)`);
  ok(r.stores["t.map"].entries === 3 && r.stores["t.counted"].entries === 1000 && r.stores["t.counted"].approxMb === 1, `stores by entry count, with a store's own per-entry estimate (${JSON.stringify(r.stores["t.counted"])})`);
  ok(figureCalls === 0 && r.stores["t.sampledOnly"].entries === null && /heap\.json/.test(r.stores["t.sampledOnly"].countsOnly), "a figure-only store is listed without running its sampler");
  ok(r.workers.length === 1 && r.workers[0].name === "t.pool" && r.workers[0].usedMb > 0, `a tracked pool worker reports its own heap (${JSON.stringify(r.workers[0])})`);
  await new Promise((res) => setTimeout(res, 50));
  ok(ms.trackedWorkers().length === 0, "a worker that exits leaves the list");
  ok(r.index && ["ok", "unavailable"].includes(r.children.status), `children read (${r.children.status}) and the extra figures are carried`);
  ms._resetMemoryStoresForTest();
}

// --- 3. the child-process walk over a /proc tree (fixture)
{
  const root = mkdtempSync(join(tmpdir(), "procfix-"));
  const proc = (pid, { children = {}, rssKb = 0, name = "x" }) => {
    for (const [tid, kids] of Object.entries(children)) { mkdirSync(join(root, String(pid), "task", tid), { recursive: true }); writeFileSync(join(root, String(pid), "task", tid, "children"), kids.join(" ") + (kids.length ? " " : "")); }
    if (!Object.keys(children).length) mkdirSync(join(root, String(pid), "task", String(pid)), { recursive: true });
    writeFileSync(join(root, String(pid), "status"), `Name:\t${name}\nVmRSS:\t   ${rssKb} kB\n`);
    writeFileSync(join(root, String(pid), "comm"), `${name}\n`);
  };
  proc(100, { children: { 100: [200], 101: [300] }, rssKb: 999999, name: "node" });
  proc(200, { children: { 200: [201, 202] }, rssKb: 102400, name: "chrome" });
  proc(201, { rssKb: 204800, name: "chrome-render" });
  proc(202, { rssKb: 51200, name: "chrome-gpu" });
  proc(300, { rssKb: 10240, name: "ffmpeg" });
  const c = pm.childProcessMemory({ procRoot: root, pid: 100 });
  ok(c.status === "ok" && c.count === 4 && c.totalRssMb === 360 && c.processes[0].name === "chrome-render" && c.processes.find((p) => p.name === "ffmpeg")?.depth === 1 && c.processes.find((p) => p.pid === 201)?.depth === 2, `children and their descendants by RSS, from /proc (${c.count} processes, ${c.totalRssMb} MB; ${c.processes.map((p) => `${p.name}:${p.rssMb}`).join(" ")})`);
  const capped = pm.childProcessMemory({ procRoot: root, pid: 100, max: 2 });
  ok(capped.count === 2 && capped.truncated === true, "the walk stops at its process cap and says so");
  ok(pm.childProcessMemory({ procRoot: join(root, "none"), pid: 100 }).status === "unavailable", "no /proc reads as unavailable");
  rmSync(root, { recursive: true, force: true });
}

// --- 4. bounded CPU on a production-sized index, with the snapshot APIs counted
{
  process.env.X402_INDEX_CRAWL = "off";
  const x = await import("../src/x402-index.js");
  const { buildRoutePerfFixture } = await import("./lib/route-perf-fixture.js");
  const cache = x._cacheForTests();
  buildRoutePerfFixture({ cache: { set: (o, e) => cache.set(o, { ...e, fetchedAt: 1, history: [1] }) } });
  x.warmRouteIndex();
  await x._internSettledForTests(); await x.servePrewarmIdle();
  let snapshots = 0;
  const realW = v8.writeHeapSnapshot, realG = v8.getHeapSnapshot;
  v8.writeHeapSnapshot = () => { snapshots++; return ""; }; v8.getHeapSnapshot = () => { snapshots++; return null; };
  const reads = [];
  try {
    for (let k = 0; k < 3; k++) reads.push(await pm.processMemoryRead({ extra: () => ({ index: x.indexMemoryFigures() }) }));
  } finally { v8.writeHeapSnapshot = realW; v8.getHeapSnapshot = realG; }
  const best = minOf(reads.map((r) => r.readCpuMs));
  const r = reads[0];
  const kept = Object.keys(r.stores).filter((n) => /^x402-index\.(listingVerdicts|pathLabels|toolLabels|categoryVerdicts|injectionVerdicts)$/.test(n));
  ok(r.index.tools > 100_000 && r.stores["x402-index.routeIndex"]?.entries > 100_000 && r.stores["x402-index.routeIndex"].detail?.postingRefs > 0, `the production-sized index reads by count (${r.index.tools} tools; route index ${r.stores["x402-index.routeIndex"]?.entries} rows, ${r.stores["x402-index.routeIndex"]?.detail?.postingRefs} postings)`);
  ok(kept.length === 5 && kept.every((n) => r.stores[n].entries > 0 && r.stores[n].approxMb >= 0), `the kept-answer stores are listed by count (${kept.map((n) => `${n.split(".")[1]}:${r.stores[n].entries}`).join(" ")})`);
  ok(best < READ_CPU_MS, `the read's synchronous part costs ${best} ms of thread CPU on a production-sized index (best of 3; under ${READ_CPU_MS})`);
  ok(snapshots === 0, "no heap snapshot API was called");
}

// --- 5. the route
{
  const dir = mkdtempSync(join(tmpdir(), "procmem-"));
  const TOKEN = "op-test-token-memory";
  const srv = await bootServer({ stores: "procmem", env: { FREE_MODE: "true", INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", ROUTER_WORKERS: "0", AGENT402_OPERATOR_TOKEN: TOKEN, LOAD_SHED: "off" } }).catch((e) => { console.error(e.message); return null; });
  try {
    ok(Boolean(srv), "the free-mode server booted");
    const anon = await fetch(`${srv.url}/__operator/memory.json`);
    ok(anon.status === 404, `memory.json without the operator token is 404 (${anon.status})`);
    const res = await fetch(`${srv.url}/__operator/memory.json`, { headers: { "x-operator-token": TOKEN } });
    const body = await res.json();
    const stores = Object.keys(body.stores || {});
    ok(res.status === 200 && /private/.test(res.headers.get("cache-control") || "") && /no-store/.test(res.headers.get("cache-control") || ""), `with the token: 200, ${res.headers.get("cache-control")}`);
    ok(body.process?.rssMb > 0 && stores.length > 40 && stores.includes("x402-index.routeIndex") && body.index && Array.isArray(body.workers) && body.children, `the server's read lists ${stores.length} stores, the index counts, workers and children`);
    const errs = Object.entries(body.stores).filter(([, s]) => s.error).map(([n, s]) => `${n}: ${s.error}`);
    ok(errs.length === 0, `no store count errors (${errs.join("; ") || "none"})`);
  } finally { await srv?.stop?.(); rmSync(dir, { recursive: true, force: true }); }
}

console.log(`\ntest-process-memory: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
