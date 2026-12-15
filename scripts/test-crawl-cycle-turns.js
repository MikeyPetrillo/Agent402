#!/usr/bin/env node
// A crawl cycle on a production-sized index holds no long turn. Long turns
// while the x402 crawl, its discovery and the MPP crawl run, with little
// garbage collection in them and no named turn to account for them, came not
// from one slow function but from many in one loop iteration:
//   - the manifest crawl's merge passes, its quote carry-forward and its store
//     ran as each crawl's continuation, so the 25 crawls whose reads landed in
//     one poll ran their derivations back to back in that iteration (measured
//     here: 25 stores in one iteration);
//   - a crawl's zlib starts (packing the manifest, unpacking it on a 304) and
//     its JSON parse of the unpacked body did the same.
// Each now takes a crawl-lane turn (one crawl's step per loop iteration), and
// the crawl's synchronous steps are spans named for the [loop-lag] line
// (src/active-jobs.js). Pinned here: no loop iteration stores more than two
// crawls' entries (counted per iteration, so the machine's speed does not
// decide it), and no turn of the runs passes a bound on the ours clock.
//
// Driven through the real code: a Bazaar-shaped discovery pass, two crawl
// cycles (src/x402-index.js runCrawl: every origin read, then every origin
// read again with changed documents), and an MPP crawl over dual-stack
// origins (src/mpp-index.js runMppCrawl), all over stub reads that answer in
// batches. The longest turn is read on the ours clock
// (scripts/lib/ours-clock.js gapMeter), less the collector's pauses inside it,
// and judged against the larger of the process's bound and the same bound on a
// baseline timed as the run ends (freshBound), so a busy host does not fail
// it: a loaded host moves the thread to slower cores and stretches the
// collector's pauses (sixteen spinning processes beside this one read a 177 ms
// turn holding a 576 ms collector pause), neither of which is the crawl's own
// work. The collector's pauses are reported beside each run.
// A long manifest catalogue is read in lane slices too (crawl-walk
// manifest-rows): read whole, the thousand entries a seller1-sized manifest
// gives allocated about 6 MB in one turn, the longest crawl-manifest-passes
// span of a cycle, and a full collection marking meanwhile ran its steps in
// that turn (a 235 ms turn on CI with a 28 ms collector pause inside it).
// Pinned by count: the crawl of that seller takes at least one lane slice per
// hundred entries, and no step of the reading reads more than a hundred.
// Mutation-checked: the passes or the store off the lane, the catalogue read
// whole in the crawl, or the reading's entry steps taken out each fail it.
// Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/loopback-only-preload.js"; // nothing here reaches a real host
import "./lib/guard-dns-offline.js"; // the MPP probe's name checks answer from this process
import { maxOf } from "./lib/spread-safe.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { PerformanceObserver } from "node:perf_hooks";
import { ownStoreEnv } from "./lib/own-stores.js";
import { bound, freshBound, gapMeter, OURS_READING } from "./lib/ours-clock.js";
import { buildRoutePerfFixture } from "./lib/route-perf-fixture.js";
import { indexSource } from "./lib/server-source.js";

Object.assign(process.env, ownStoreEnv("crawl-cycle-turns"));
process.env.X402_INDEX_CRAWL = "off";
process.env.MPP_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
const SELLERS = Number(process.env.CRAWL_TURNS_SELLERS || 3000);
const origins = Array.from({ length: SELLERS }, (_, i) => `https://seller${i}.example`);
process.env.X402_INDEX_SEEDS = origins.join(",");
const dir = mkdtempSync(join(tmpdir(), "crawl-cycle-turns-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
process.env.INDEX_CACHE_FILE = join(dir, "x402-index-cache.json");
process.env.MPP_INDEX_CACHE_FILE = join(dir, "mpp-index-cache.json");

// One line per learned quote is the crawl's own log; thousands of them here.
const log = console.log;
console.log = (...a) => { if (!/^\[(x402-index|mpp-index)\] (live-402 quote|cycle|persisted)/.test(String(a[0]))) log(...a); };
const idx = await import("../src/x402-index.js");
const mpp = await import("../src/mpp-index.js");
const { turnsDuring, _resetTurnsForTest } = await import("../src/active-jobs.js");

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const LIMIT = bound(Number(process.env.CRAWL_TURN_MS || 150), 6);
console.log(`# ${SELLERS} sellers; ${LIMIT.note}`);

// ---- the index: the router perf pin's prod-sized fixture, with production's
// heavier rows: one seller in five writes long descriptions (2 KB, as OpenAPI
// summaries with parameter prose do), and a few list thousands of tools.
const toolsOf = new Map();
buildRoutePerfFixture({ sellers: SELLERS, toolsTarget: SELLERS * 33, cache: { set: (o, e) => toolsOf.set(o, e.tools) } });
const LONG_EVERY = Number(process.env.CRAWL_TURNS_LONG_EVERY || 2), LONG_BYTES = Number(process.env.CRAWL_TURNS_LONG_BYTES || 4096);
let k = 0;
for (const ts of toolsOf.values()) {
  if (k++ % LONG_EVERY) continue;
  for (const t of ts) { let d = t.description; while (d.length < LONG_BYTES) d += ` ${t.description} param${d.length} returns json`; t.description = d; }
}
for (let b = 0; b < 4; b++) {
  const o = origins[b * 7 + 1], t = toolsOf.get(o), big = [];
  for (let j = 0; j < 4500; j++) big.push({ ...t[j % t.length], route: `/api/big-${j}`, slug: `big-${j}` });
  toolsOf.set(o, big);
}
const cache = idx._cacheForTests();
const now = Date.now();
for (const o of origins) cache.set(o, { manifest: { name: o, homepage: o }, tools: toolsOf.get(o), fetchedAt: now - 3_600_000, error: null, history: [1, 1, 1], source: "manifest" });
// The warm start's indexing is done before anything is measured.
while (idx._routeIndexStatsForTest().pending || idx._routeIndexStatsForTest().partial) await new Promise((r) => setImmediate(r));
await idx._routeIndexSettledForTest();
const total = [...toolsOf.values()].reduce((a, t) => a + t.length, 0);
ok(cache.size === SELLERS && total > 100_000, `control: a production-sized index (${cache.size} sellers, ${total} tools)`);

// ---- stub reads: each origin's manifest lists its tools, a changed version
// each cycle (so every origin is read and derived again), answered later.
const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
let ver = 0;
// Each read's document is built before its read lands, one document per
// loop iteration. Built in the stub after the landing, every landed read's
// body (a JSON.stringify of up to 4500 rows) was built in that one iteration,
// and the turn measured here held the stub's own work, which a body from the
// network does not cost; built ahead for every origin, the cycle ran on a
// heap holding every document at once.
let building = Promise.resolve();
const bodyFor = (o) => {
  const v = ver;
  const p = building.then(() => new Promise((r) => setImmediate(r))).then(() => JSON.stringify({ x402Version: 2, name: new URL(o).host, resources: toolsOf.get(o).map((t) => ({ resource: `${o}${t.route}`, method: t.method, description: `${t.description} v${v}`, price: "$0.005", accepts })) }));
  building = p.then(() => {}, () => {});
  return p;
};
// Reads answer together, a batch every 15 ms, as a busy network hands one
// poll phase every crawl whose response arrived meanwhile: the condition that
// stacked 25 crawls' synchronous work into one loop iteration.
let landing = [];
const lander = setInterval(() => { const go = landing; landing = []; for (const r of go) r(); }, 15);
const landTogether = () => new Promise((r) => landing.push(r));
idx.__setCrawlFetchForTest(async (url, opts) => {
  const u = new URL(url);
  const etag = `"m-${u.host}-${ver}"`;
  const manifest = u.pathname === "/.well-known/x402", same = opts?.allowNotModified && opts?.validators?.etag === etag;
  const html = manifest && !same ? await bodyFor(u.origin) : null;
  await landTogether();
  // Every crawl also asks for /openapi.json, and the 404s land together too.
  if (!manifest) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  if (same) return { notModified: true, finalUrl: url, validators: { etag } };
  return { html, finalUrl: url, validators: { etag } };
});
// The unpaid quote and paywall probes answer in the same batches.
// Each answer counts the loop iteration its 402 header is read in.
const PAY = Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64");
const answersIn = new Map();
let iterationNow = () => 0;
idx.__setProbeFetchForTest(async () => {
  await landTogether();
  const res = new Response("{}", { status: 402, headers: { "payment-required": PAY } });
  const h = res.headers, get = h.get.bind(h);
  h.get = (k) => { if (String(k).toLowerCase() === "payment-required") { const it = iterationNow(); answersIn.set(it, (answersIn.get(it) || 0) + 1); } return get(k); };
  return res;
});
const ITEMS = 60_000;
idx.__setDiscoveryFetchForTest(async (url) => {
  await new Promise((r) => setTimeout(r, 2));
  const q = new URL(url).searchParams, limit = Number(q.get("limit") || 1000), offset = Number(q.get("offset") || 0);
  const items = [];
  for (let i = offset; i < Math.min(ITEMS, offset + limit); i++) {
    const o = origins[i % SELLERS];
    items.push({ resource: `${o}/api/r${i}`, type: "http", x402Version: 2, accepts: [{ ...accepts[0], resource: `${o}/api/r${i}`, description: `resource ${i} weather json` }], quality: { calls30d: i % 50, payers30d: i % 7 } });
  }
  return { items, pagination: { total: ITEMS, limit, offset } };
});

// ---- the measured runs ------------------------------------------------------
const results = [];
// The collector's pauses, so a long turn no span names is read as one or not.
const gcPauses = [];
new PerformanceObserver((list) => { for (const e of list.getEntries()) gcPauses.push(e.duration); }).observe({ entryTypes: ["gc"] });
async function measured(label, fn) {
  _resetTurnsForTest();
  const meter = gapMeter(2, { lessCollector: true });
  const t0 = Date.now(), g0 = gcPauses.length;
  const value = await fn();
  const { worst: withCollector, worstWall, worstLessCollector: worst, collectorInWorst } = meter.stop();
  // The bound beside this run: the host as it was when the run ended.
  const limitMs = Math.max(LIMIT.ms, freshBound(Number(process.env.CRAWL_TURN_MS || 150), 6).ms);
  // The turns the [loop-lag] line would name for this run's window.
  const named = turnsDuring(t0, Date.now(), 3);
  results.push({ label, worst, limitMs });
  const pauses = gcPauses.slice(g0);
  console.log(`# ${label}: longest turn ${worst.toFixed(0)} ms (${OURS_READING} less the collector's pauses, ${collectorInWorst.toFixed(0)} ms in it; ${withCollector.toFixed(0)} ms with them; wall ${worstWall.toFixed(0)} ms; bound ${limitMs} ms); longest named: ${named.join(", ") || "none over 20 ms"}; longest collector pause ${pauses.reduce((m, d) => Math.max(m, d), 0).toFixed(0)} ms (${pauses.filter((d) => d >= 80).length} of 80 ms or more)`);
  return value;
}
// One crawl's store per loop iteration: an iteration counter (a setImmediate
// chain runs once per check phase) beside the cache's own store, so the
// count does not depend on the machine's speed.
let iteration = 0, counting = true;
const nextIteration = () => { iteration++; if (counting) setImmediate(nextIteration); };
setImmediate(nextIteration);
iterationNow = () => iteration;
const storesIn = new Map();
// A crawled document's hash takes a lane turn as its parse does: the hashes
// of a document (64 KB or more) counted per loop iteration, through the
// crypto module every hash is made with.
const crypto = createRequire(import.meta.url)("node:crypto");
const realCreateHash = crypto.createHash;
const hashesIn = new Map();
crypto.createHash = function createHash(...a) {
  const h = realCreateHash.apply(this, a), update = h.update;
  h.update = function (data, ...r) { if (data?.length >= 65536) hashesIn.set(iteration, (hashesIn.get(iteration) || 0) + 1); return update.call(this, data, ...r); };
  return h;
};
syncBuiltinESMExports();
const realSet = cache.set;
cache.set = function set(origin, v) { storesIn.set(iteration, (storesIn.get(iteration) || 0) + 1); return realSet.call(this, origin, v); };
await measured("discovery pass", () => idx.__discoverSourceForTest({ name: "Coinbase CDP Bazaar", url: "https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources" }));
const c1 = await measured("crawl cycle 1", () => idx.__runCrawlCycleForTest());
ok(c1.crawled >= SELLERS, `control: the first cycle read every origin (${c1.crawled})`);
ver++;
// Past every revisit wait, so the second cycle reads (and derives) every origin again.
const realNow = Date.now;
Date.now = () => realNow() + 25 * 3_600_000;
const c2 = await measured("crawl cycle 2", () => idx.__runCrawlCycleForTest());
Date.now = realNow;
counting = false;
cache.set = realSet;
crypto.createHash = realCreateHash;
syncBuiltinESMExports();
const mostStores = maxOf(storesIn.values());
ok([...storesIn.values()].reduce((a, b) => a + b, 0) >= 2 * SELLERS, `control: both cycles stored their origins (${[...storesIn.values()].reduce((a, b) => a + b, 0)} stores over ${storesIn.size} loop iterations)`);
ok(mostStores <= 2, `no loop iteration stored more than two crawls' entries (most ${mostStores}): each crawl's derivation and store take a crawl-lane turn`);
const docHashes = [...hashesIn.values()].reduce((a, b) => a + b, 0), mostHashes = Math.max(0, maxOf(hashesIn.values()));
ok(docHashes >= SELLERS, `control: the cycles hashed the documents they read (${docHashes})`);
const answers = [...answersIn.values()].reduce((a, b) => a + b, 0), mostAnswers = Math.max(0, maxOf(answersIn.values()));
ok(answers >= SELLERS, `control: the cycles read the probes' 402 answers (${answers})`);
ok(mostAnswers <= 2, `no loop iteration read more than two probe answers (most ${mostAnswers}): each answer takes a crawl-lane turn`);
ok(mostHashes <= 2, `no loop iteration hashed more than two documents (most ${mostHashes}): each hash takes a crawl-lane turn`);
ok(c2.crawled >= SELLERS, `control: the second cycle read every origin again (${c2.crawled})`);
ok(idx._cacheForTests().get(origins[3]).tools.some((t) => / v1$/.test(t.description)), "control: the second cycle stored the changed documents");
// The longest manifest (origins[1], 4500 resources, the catalogue read cap of
// 1000 taken) is read in lane slices: crawled with every step its own slice,
// its manifest reading is a laned walk of at least one slice per hundred entries.
{
  const was = idx.__setCrawlWalkSliceForTest(0);
  const docs = [];
  let slices = 0;
  idx.__setCrawlWalkObserverForTest((name, from) => { if (name === "manifest-rows" && from?.origin === origins[1]) { slices++; docs.push(from.doc); } });
  try { await idx.__crawlSellerForTest(origins[1]); }
  finally { idx.__setCrawlWalkObserverForTest(null); idx.__setCrawlWalkSliceForTest(was); }
  ok(idx._cacheForTests().get(origins[1])?.tools?.length >= 1000, `control: the long manifest was crawled and stored (${idx._cacheForTests().get(origins[1])?.tools?.length} rows)`);
  ok(slices >= 10 && docs[0] === "1000-entries", `the long manifest's catalogue is read in lane slices (crawl-walk manifest-rows, ${slices} slices over ${docs[0]})`);
}
mpp.seedFromOrigins(origins.slice(0, 300), "x402-crawl");
const mppSeeds = mpp.mppIndexSnapshot().discoveredTotal;
await measured("MPP crawl", () => mpp.runMppCrawl());
ok(mppSeeds >= 300, `control: the MPP crawl had the dual-stack origins to probe (${mppSeeds})`);
// The save is reported, not bounded here: its slicing has its own suites
// (test-index-persist-slices-pg.js), and its turns are mostly the collector's.
await measured("index save", () => idx.persistIndexCacheAsync());
clearInterval(lander);

for (const r of results.filter((x) => x.label !== "index save")) ok(r.worst <= r.limitMs, `${r.label}: no turn held the loop past ${r.limitMs} ms of its own work (longest ${r.worst.toFixed(0)} ms)`);

// A long document is hashed a slice per lane turn, to the digest one hash
// gives: a surrogate pair across a slice edge, a long Buffer, a short body.
{
  const { bodyHash } = await import("../src/seller-load.js");
  const edge = (1 << 20) - 1;
  const paired = "a".repeat(edge) + "\u{1F600}" + "b\u00e9".repeat(900_000) + "\u{1F600}";
  const docs = [paired, Buffer.from(paired), "x".repeat(3 << 20), "short \u00e9"];
  let same = 0;
  for (const d of docs) if ((await idx._crawlBodyHashForTest(d)) === bodyHash(d)) same++;
  ok(same === docs.length, `the sliced crawl hash is the document's bodyHash (${same} of ${docs.length})`);
}
// No step of a manifest reading reads more than a hundred catalogue entries:
// each entry is watched, and every property read is counted against the step
// it happens in. A long catalogue read whole read all 1000 in one step.
{
  const o = "https://steps.example";
  const reads = new Map();
  let step = 0;
  const watched = (raw, i) => new Proxy(raw, { get(t, k, r) { let set = reads.get(step); if (!set) reads.set(step, set = new Set()); set.add(i); return Reflect.get(t, k, r); } });
  const entries = Array.from({ length: 1000 }, (_, i) => watched({ resource: `${o}/api/e${i}`, method: i % 3 ? "GET" : "POST", description: `entry ${i}`, price: "$0.005", accepts }, i));
  const manifest = { x402Version: 2, resources: entries };
  const gen = idx._normaliseManifestToolsStepsForTest(manifest, o, { examples: new Map() });
  let r = gen.next();
  while (!r.done) { step++; r = gen.next(); }
  const most = Math.max(0, maxOf([...reads.values()].map((x) => x.size)));
  const whole = idx.normaliseManifestTools({ x402Version: 2, resources: entries }, o, { examples: new Map() });
  ok(r.value.length === 1000 && JSON.stringify(r.value) === JSON.stringify(whole), `control: the reading in steps gives the rows one call gives (${r.value.length})`);
  ok(most > 0 && most <= 100, `no step of a manifest reading reads more than 100 catalogue entries (most ${most}, over ${step} steps)`);
}
// The crawl's steps are named spans: a stall inside one says which.
const src = indexSource();
ok(/const manifestPass = async \(fn\) => \{ await crawlLaneTurn\(\); return laneSpan\(passSpan, fn\); \};/.test(src), "each manifest pass takes a crawl-lane turn and is a named span");
ok(/return laneSpan\("crawl-parse", \(\) => JSON\.parse\(text\)\);/.test(src), "a crawl's parse is a named span in its lane turn");

idx.stopCrawler?.();
mpp.stopMppCrawler?.();
console.log(`test-crawl-cycle-turns: ${n} passed`);
process.exit(0);
