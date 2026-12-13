#!/usr/bin/env node
// A crawl cycle allocates within a bound per stored row, and the sites that
// filled the young generation each cycle stay cut.
//
// Issue #2077 (serving stalls from collections): a crawl cycle on the
// production-sized fixture ran 200 to 280 young collections, 12 to 15 GB of
// short-lived allocation, measured with --trace-gc-nvp (each collection's
// `allocated=`, summed between a phase's start and its end; a full collection
// at each end counts the tail). Sampled by the allocation profiler, the
// largest sites were: the OpenAPI reference resolver copying every node of
// every operation twice (resolveLocalRefs, 1.9 GB), the personal-data
// classifier allocating a regular expression per character and a string per
// character (pairedBrackets and bracketReadings, 1.4 GB), a second whole
// reading of each manifest for its route list (0.8 GB), the quote passes
// building a route-execute quote per row to test it for null, an entry pair
// per key in the seller payTo folds, a set per row and an id array per list in
// the route index, and the classifier run again for every unchanged row in a
// new object. Each is cut (see the sites) with the same answers; the route
// index's answers over the golden corpus are byte-identical
// (scripts/test-route-index-packed.js).
//
// This suite pins, by the quantities the machine's speed does not decide:
//   1. a crawl cycle on a fixture of every document shape (manifests with
//      long descriptions, dense OpenAPI documents, long operation lists)
//      allocates under CYCLE_KB_PER_ROW per stored row when every document
//      changed, and the readers a cycle invalidates under READERS_KB_PER_ROW;
//   2. the classifier allocates under CLASSIFY_KB_PER_ROW on a 1 KB
//      description that passes its gates (253 KB before);
//   3. the reference resolver hands back a ref-free operation as itself and
//      allocates nothing per node of it, and resolves a local ref as before;
//   4. a row whose classified fields did not change is not classified again
//      in a new object (the excluded-category verdict is kept by its fields);
//   5. the route index heap figure counts a posting at its 4-byte id.
// Mutation-checked in a git-archive copy: the regex literal put back in the
// per-character loop and the resolver's copy of every node each fail it.
// Offline.
import "./lib/offline-stores.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childJson } from "./lib/child-json.js";

const CYCLE_KB_PER_ROW = Number(process.env.CRAWL_ALLOC_CYCLE_KB || 48);
// The readers' phase counts the directory rebuild a stale read starts (it is
// awaited inside the phase). This was a measurement change, not a looser
// bound: the bound was 5.8 KB a row while that rebuild ran on past the phase's
// end and was mostly not counted (the merge head read 123 MB, 2.7 KB a row,
// and 404 MB once its readers took more turns, only because more of the same
// rebuild fell inside the window). Counted whole, on the same 45,806 rows:
// the merge head (a5b4d25df) 1,218 MB, 27 KB a row; the tree 1,297 MB, 29 KB a
// row (every row's serve screen reads its sentences since the timing merge).
const READERS_KB_PER_ROW = Number(process.env.CRAWL_ALLOC_READERS_KB || 34);
const CLASSIFY_KB_PER_ROW = Number(process.env.CRAWL_ALLOC_CLASSIFY_KB || 90);

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };

// ---- the parent: the measured run is a child with --trace-gc-nvp ------------
if (process.env.CRAWL_ALLOC_CHILD !== "1") {
  const flags = ["--expose-gc", "--trace-gc-nvp", "--max-semi-space-size=64", "--max-old-space-size=4096"];
  const child = spawn(process.execPath, [...flags, fileURLToPath(import.meta.url)], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, CRAWL_ALLOC_CHILD: "1", NODE_OPTIONS: "" } });
  let buf = "", out = "", phase = null;
  const phases = {};
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = /^@@PHASE (start|end) (.*)$/.exec(line);
      if (m) { if (m[1] === "start") { phase = m[2]; phases[phase] = { bytes: 0, young: 0 }; } else phase = null; continue; }
      if (/ pause=/.test(line)) {
        if (!phase) continue;
        phases[phase].bytes += Number(/\ballocated=(\d+)/.exec(line)?.[1] || 0);
        if (/\bgc=(s|ms|mmc)\b/.test(line)) phases[phase].young++;
        continue;
      }
      out += `${line}\n`;
    }
  });
  const code = await new Promise((r) => child.on("exit", (c, sig) => r(sig ? 1 : c)));
  out += buf;
  process.stdout.write(out.split("\n").filter((l) => !/^\{/.test(l)).join("\n"));
  if (code !== 0) { console.error(`not ok - the measured child exited ${code}`); process.exit(1); }
  const r = childJson(out);
  const kb = (b) => b / 1024;
  const MB = 1048576;
  for (const [k, p] of Object.entries(phases)) console.log(`# ${k}: ${(p.bytes / MB).toFixed(0)} MB allocated, ${p.young} young collections`);
  const changed = phases["cycle (every document changed)"], readers = phases["readers after the cycle"];
  ok(changed && changed.bytes > 0 && r.rows > 20_000, `control: the changed cycle was measured (${r.rows} stored rows)`);
  ok(kb(changed.bytes) / r.rows < CYCLE_KB_PER_ROW, `a crawl cycle whose every document changed allocates under ${CYCLE_KB_PER_ROW} KB a stored row (${(kb(changed.bytes) / r.rows).toFixed(1)} KB, ${changed.young} young collections)`);
  ok(kb(readers.bytes) / r.rows < READERS_KB_PER_ROW, `the readers a cycle invalidates allocate under ${READERS_KB_PER_ROW} KB a stored row (${(kb(readers.bytes) / r.rows).toFixed(1)} KB)`);
  ok(r.classifyKbPerRow < CLASSIFY_KB_PER_ROW, `the classifier allocates under ${CLASSIFY_KB_PER_ROW} KB on a 1 KB description that passes its gates (${r.classifyKbPerRow.toFixed(1)} KB)`);
  ok(r.derefSame && r.derefKbPerOp < 1, `a ref-free operation is its own resolution and allocates nothing per node (${r.derefKbPerOp.toFixed(2)} KB an operation of ${r.derefNodes} nodes)`);
  ok(r.derefResolved, "a local ref is still resolved, a reserved key still dropped, and the input never written");
  ok(r.reclassified === 0 && r.classifiedFirst > 0, `a row in a new object with its classified fields unchanged is not classified again (${r.classifiedFirst} classified once, ${r.reclassified} again)`);
  ok(r.exclusionSame, "the kept excluded-category verdicts answer what the classifier answers, for excluded and kept rows alike");
  ok(r.postingBytes === r.idCapacityBytes && r.postingBytes <= r.postingRefs * 5 + r.tokens * 16, `the route index figure counts a posting at its 4-byte id (${r.postingBytes} bytes for ${r.postingRefs} postings)`);
  console.log(`test-crawl-cycle-alloc: ${n} passed`);
  process.exit(0);
}

// ---- the child ---------------------------------------------------------------
const { ownStoreEnv } = await import("./lib/own-stores.js");
await import("./lib/loopback-only-preload.js");
await import("./lib/guard-dns-offline.js");
Object.assign(process.env, ownStoreEnv("crawl-cycle-alloc"));
process.env.X402_INDEX_CRAWL = "off"; process.env.MPP_INDEX_CRAWL = "off"; process.env.ROUTER_WORKERS = "0"; process.env.SELLER_PROBE_DAILY_BUDGET = "off";
delete process.env.CRAWL_PARSE_WORKER;
const SELLERS = 900;
const origins = Array.from({ length: SELLERS }, (_, i) => `https://seller${i}.example`);
process.env.X402_INDEX_SEEDS = origins.join(",");
const dir = mkdtempSync(join(tmpdir(), "crawl-cycle-alloc-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
process.env.INDEX_CACHE_FILE = join(dir, "x402-index-cache.json");
process.env.MPP_INDEX_CACHE_FILE = join(dir, "mpp-index-cache.json");
const say = console.log;
console.log = () => {}; console.warn = () => {};
const idx = await import("../src/x402-index.js");
const rc = await import("../src/route-category.js");
const { resolveLocalRefs } = await import("../src/openapi-deref.js");
const { runAsJob } = await import("../src/active-jobs.js");
const { memoryStoreFigures } = await import("../src/memory-stores.js");
const { buildRoutePerfFixture } = await import("./lib/route-perf-fixture.js");
const { Session } = await import("node:inspector/promises");
const nextTurn = () => new Promise((r) => setImmediate(r));
const MB = 1048576;

// Bytes one call allocates, by the sampling allocation profiler with the
// collected objects counted (its sample total tracks the collector's own
// count within a few per cent at this interval).
const session = new Session(); session.connect(); await session.post("HeapProfiler.enable");
async function allocated(fn) {
  globalThis.gc();
  await session.post("HeapProfiler.startSampling", { samplingInterval: 512, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  fn();
  const { profile } = await session.post("HeapProfiler.stopSampling");
  let total = 0;
  const walk = (nd) => { total += nd.selfSize; for (const c of nd.children) walk(c); };
  walk(profile.head);
  return total;
}
const result = {};

// 2. the classifier on a long description that passes its gates.
{
  const text = "weather json convert to csv (the price) of email phone lookup user data. ".repeat(14);
  const rows = Array.from({ length: 300 }, (_, i) => ({ route: `/api/email-phone-${i}`, slug: "email-phone", name: "email phone wx", description: `${text}${i}`, tags: ["a", "b", "email"] }));
  rc.routeExcludedCategory(rows[0]);
  result.classifyKbPerRow = (await allocated(() => { for (const r of rows) rc.routeExcludedCategory(r); })) / rows.length / 1024;
}
// 3. the reference resolver.
{
  const ops = [];
  for (let i = 0; i < 200; i++) {
    const props = {};
    for (let j = 0; j < 24; j++) props[`f${j}`] = { type: "string", description: `field ${j}`, enum: ["a", "b"] };
    ops.push({ operationId: `op${i}`, requestBody: { content: { "application/json": { schema: { type: "object", properties: props, required: ["f1"] } } } }, responses: { 200: { description: "ok" } } });
  }
  const doc = { components: {} };
  let same = true;
  resolveLocalRefs(ops[0], doc);
  const bytes = await allocated(() => { for (const op of ops) if (resolveLocalRefs(op, doc) !== op) same = false; });
  result.derefSame = same; result.derefNodes = 24 * 5 + 10; result.derefKbPerOp = bytes / ops.length / 1024;
  const withRef = { a: { $ref: "#/components/schemas/A" }, b: [1, { $ref: "#/components/schemas/A" }], c: { x: 1 } };
  const docR = { components: { schemas: { A: { type: "object", properties: { q: { type: "string" } } } } } };
  const before = JSON.stringify(withRef);
  const out = resolveLocalRefs(withRef, docR);
  const proto = resolveLocalRefs(JSON.parse('{"type":"object","__proto__":{"x":1},"z":2}'), {});
  result.derefResolved = out !== withRef && out.a.properties.q.type === "string" && out.b[1].type === "object" && out.b[0] === 1 && out.c === withRef.c
    && JSON.stringify(withRef) === before && !Object.hasOwn(proto, "__proto__") && proto.z === 2 && Object.keys(proto).join() === "type,z";
}
// 4. a row in a new object, its classified fields unchanged, is not classified again.
{
  const rows = Array.from({ length: 50 }, (_, i) => ({ seller: "https://kept.example", method: "GET", route: i % 2 ? `/api/people-search-${i}` : `/api/weather-${i}`, slug: i % 2 ? `people-search-${i}` : `weather-${i}`, name: i % 2 ? "People search API" : "Weather now", description: i % 2 ? "Find a person by name." : "Current weather json.", tags: ["x"], price: "$0.01" }));
  const before = (idx._keptAnswersStatsForTest().exclusion?.runs ?? NaN);
  const first = rows.map((r) => idx._computeToolStaticsForTest(r).excluded);
  const mid = (idx._keptAnswersStatsForTest().exclusion?.runs ?? NaN);
  const again = rows.map((r) => idx._computeToolStaticsForTest({ ...r, price: "$0.02" }).excluded);
  result.classifiedFirst = mid - before;
  result.reclassified = (idx._keptAnswersStatsForTest().exclusion?.runs ?? NaN) - mid;
  result.exclusionSame = first.every((x, i) => x === again[i] && x === (rc.routeExcludedCategory(rows[i]) !== null)) && first.some(Boolean) && first.some((x) => !x);
}

// 1. the crawl cycle.
const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
function denseOpenapi(bytes) {
  const parts = ['{"openapi":"3.1.0","info":{"title":"Stub","version":"1"},"paths":{'];
  let len = parts[0].length, i = 0;
  while (len < bytes - 2048) {
    const u = i.toString(36);
    let props = "";
    for (let j = 0; j < 24; j++) props += `${j ? "," : ""}"f${u}_${j}":{"type":"string","x${u}${j}":${j}}`;
    const op = `${i ? "," : ""}"/api/tool-${i}":{"post":{"operationId":"tool${i}","summary":"Tool ${i}","description":"Rows for query ${i}.","x-payment-info":{"price":"0.01","currency":"USDC","network":"base"},"requestBody":{"content":{"application/json":{"schema":{"type":"object","properties":{${props}}},"example":{"q":"alpha ${i}"}}}},"responses":{"200":{"description":"ok"},"402":{"description":"Payment Required"}}}}`;
    parts.push(op); len += op.length; i++;
  }
  parts.push("}}");
  return parts.join("");
}
function manyOperations(count) {
  const parts = [];
  for (let i = 0; i < count; i++) parts.push(`"/p/${i}":{"${i % 2 ? "post" : "get"}":{"summary":"P ${i}","x-payment-info":{"price":"0.01","currency":"USDC","network":"base"}}}`);
  return `{"openapi":"3.1.0","info":{"title":"Stub","version":"1"},"paths":{${parts.join(",")}}}`;
}
const toolsOf = new Map();
buildRoutePerfFixture({ sellers: SELLERS, toolsTarget: SELLERS * 33, cache: { set: (o, e) => toolsOf.set(o, e.tools) } });
{
  let k = 0;
  for (const ts of toolsOf.values()) {
    if (k++ % 3) continue;
    for (const t of ts) { let d = t.description; while (d.length < 1024) d += ` ${t.description} param${d.length} returns json`; t.description = d; }
  }
}
const manifestBody = new Map();
for (const o of origins) {
  const host = new URL(o).host;
  const doc = (ver) => JSON.stringify({ x402Version: 2, name: host, resources: toolsOf.get(o).map((t) => ({ resource: `${o}${t.route}`, method: t.method, description: ver ? `${t.description} v${ver}` : t.description, price: "$0.005", accepts })) });
  manifestBody.set(o, [doc(0), doc(1)]);
}
const openapiBody = new Map([[origins[5], denseOpenapi(2 * MB)], [origins[12], manyOperations(12_000)]]);
for (let i = 40; i < SELLERS; i += 37) openapiBody.set(origins[i], manyOperations(40 + (i % 400)));
const revised = (text, ver) => (ver ? `{"x-rev":${ver},${text.slice(1)}` : text);
const cache = idx._cacheForTests();
for (const o of origins) cache.set(o, { manifest: { name: o, homepage: o }, tools: toolsOf.get(o), fetchedAt: Date.now() - 3_600_000, error: null, history: [1, 1, 1], source: "manifest" });
while (idx._routeIndexStatsForTest().pending || idx._routeIndexStatsForTest().partial) await nextTurn();
await idx._routeIndexSettledForTest();
let ver = 0;
idx.__setCrawlFetchForTest(async (url) => {
  const u = new URL(url);
  await nextTurn();
  const etag = `"d-${u.host}${u.pathname}-${ver}"`;
  let body;
  if (u.pathname === "/.well-known/x402") body = manifestBody.get(u.origin)?.[ver % 2];
  else if (u.pathname === "/openapi.json") { const t = openapiBody.get(u.origin); body = t ? revised(t, ver) : undefined; }
  if (body === undefined) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  return { html: body, finalUrl: url, validators: { etag } };
});
idx.__setProbeFetchForTest(async () => { await nextTurn(); return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64") } }); });
let shift = 0;
const realNow = Date.now;
Date.now = () => realNow() + shift;
async function measured(label, fn) {
  globalThis.gc(); await nextTurn();
  say(`@@PHASE start ${label}`);
  const v = await fn();
  globalThis.gc();
  say(`@@PHASE end ${label}`);
  return v;
}
const readerCtx = { baseUrl: "https://self.example", catalog: {}, prices: {}, network: "eip155:8453", toolCount: 0, walletName: "self" };
const readers = async () => {
  await idx._routeIndexSettledForTest();
  await idx.indexSnapshotAsync(readerCtx); await idx.warmRoutableSellerSummaries();
  await idx.indexRowsReady({}); await idx._indexRowsSettledForTest();
  await idx.allIndexedToolsAsync({}); await idx.indexedToolCategoriesAsync(""); await idx.allPayToOriginsAsync(); await idx.allPayToPricesAsync(); await idx.ecosystemMarket({});
  for (const q of ["weather forecast json", "convert csv to json", "token price quote"]) await idx.routeQueryAsyncInThread({ ...readerCtx, query: q });
  // The directory rebuild a stale read starts in the background is counted
  // whole: ended inside the phase, not wherever the phase's length cut it.
  await idx._indexRowsSettledForTest();
};
// The first read and its readers fill the kept answers as a running server holds them.
await runAsJob("x402-index-crawl", () => idx.__runCrawlCycleForTest());
await readers();
shift += 25 * 3_600_000; ver = 1;
await measured("cycle (every document changed)", () => runAsJob("x402-index-crawl", () => idx.__runCrawlCycleForTest()));
await measured("readers after the cycle", readers);
result.rows = [...cache.values()].reduce((a, e) => a + (e?.tools?.length || 0), 0);
Date.now = realNow;
// 5. the route index heap figure.
{
  const fig = memoryStoreFigures({ budgetMs: Infinity }).stores["x402-index.routeIndex"];
  const d = fig?.detail || {};
  const lists = idx._routeIndexPostingListsForTest?.() ?? [];
  result.postingBytes = d.postingBytes; result.postingRefs = d.postingRefs; result.tokens = d.tokens;
  result.idCapacityBytes = lists.reduce((a, l) => a + l.ids.length * 4, 0);
}
say(JSON.stringify(result));
process.exit(0);
