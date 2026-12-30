#!/usr/bin/env node
// A packed document the index keeps between crawls holds its own bytes and no
// more, and keeping it that way changes no answer.
//
// Before:
// each seller's packed manifest body and packed OpenAPI rows came out of
// Buffer.concat, which cuts any buffer under half of Buffer.poolSize (64 KB on
// this runtime) from the shared allocation pool. A kept body is long-lived and
// the pool's other users are not, so one kept body of a few kilobytes held its
// whole 64 KB slab. The packed bytes now sit in a buffer of their own exact
// length (gzipLaned in src/x402-index.js).
//
// Pinned here, on the same synthetic index built both ways (a child each, the
// pooled way through a test seam):
//   1. every kept packed buffer is the whole of its own backing store;
//   2. control: built the pooled way, the kept buffers hold more than their
//      bytes (the measurement sees what it is meant to);
//   3. the packed bytes are the same both ways, and are what one gzip call gives;
//   4. after a crawl pass answered 304 (the pass that reads the packed copies
//      back), the stored rows and the answers to 320 route queries and the
//      directory searches are byte-identical both ways.
// Offline: every fetch is a stub.
import "./lib/offline-stores.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childJson } from "./lib/child-json.js";

const MODE = process.env.PACKED_EXACT_CHILD;
if (!MODE) {
  let pass = 0, fail = 0;
  const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
  const run = (mode) => new Promise((resolve) => {
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url)], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, PACKED_EXACT_CHILD: mode, NODE_OPTIONS: "" } });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.on("exit", (code, sig) => resolve({ code: sig ? 1 : code, out }));
  });
  const [a, b] = await Promise.all([run("exact"), run("pooled")]);
  ok(a.code === 0 && b.code === 0, `both builds ran (exit ${a.code}, ${b.code})`);
  if (a.code !== 0 || b.code !== 0) { console.log(`test-packed-body-exact: ${pass} passed, ${fail + 1} failed`); process.exit(1); }
  const exact = childJson(a.out), pooled = childJson(b.out);
  const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
  ok(exact.kept > 150 && exact.small > 100, `control: the index keeps packed documents, most of them under half the pool (${exact.kept} kept, ${exact.small} small, ${kb(exact.bytes)})`);
  ok(exact.notExact === 0 && exact.backingBytes === exact.bytes, `every kept packed buffer is the whole of its own backing store (${exact.notExact} of ${exact.kept} are not; ${kb(exact.backingBytes)} held for ${kb(exact.bytes)})`);
  ok(pooled.seam === true && pooled.notExact > 100 && pooled.backingBytes > exact.bytes * 1.5, `control: built the pooled way, the kept buffers hold more than their bytes (${pooled.notExact} cut from a shared slab; ${kb(pooled.backingBytes)} held for ${kb(pooled.bytes)})`);
  ok(exact.packedDigest === pooled.packedDigest && exact.bytes === pooled.bytes, "the packed bytes are the same both ways");
  ok(exact.gzipSame === true && exact.roundTrip === true, "a packed text is what one gzip call gives, and reads back as the text");
  ok(exact.notModified > 100 && exact.notModified === pooled.notModified && exact.parses === pooled.parses && exact.parses > 0, `a pass answered 304 read the packed copies back, the same reads both ways (${exact.notModified} 304s, ${exact.parses} parses)`);
  ok(exact.rows > 2000 && exact.rowsDigest === pooled.rowsDigest, `the stored rows are byte-identical both ways (${exact.rows} rows)`);
  ok(exact.queries >= 320 && exact.answered > 100 && exact.queryDigest === pooled.queryDigest, `the answers to ${exact.queries} route queries are byte-identical both ways (${exact.answered} with results)`);
  ok(exact.directoryRows > 2000 && exact.directoryDigest === pooled.directoryDigest, `the directory and its searches are byte-identical both ways (${exact.directoryRows} rows)`);
  console.log(`test-packed-body-exact: ${pass} passed${fail ? `, ${fail} failed` : ""}`);
  process.exit(fail ? 1 : 0);
}

// ---- the child: one build of the index, one way ------------------------------
const say = (s) => process.stdout.write(`${s}\n`);
const { ownStoreEnv } = await import("./lib/own-stores.js");
await import("./lib/loopback-only-preload.js");
await import("./lib/guard-dns-offline.js");
Object.assign(process.env, ownStoreEnv("packed-body-exact"));
process.env.X402_INDEX_CRAWL = "off"; process.env.MPP_INDEX_CRAWL = "off"; process.env.ROUTER_WORKERS = "0"; process.env.SELLER_PROBE_DAILY_BUDGET = "off";
delete process.env.CRAWL_PARSE_WORKER;
const { buildMemFixture, probeQueries } = await import("./lib/mem-probe-n21-fixture.js");
const fx = buildMemFixture({ sellers: 240 });
process.env.X402_INDEX_SEEDS = fx.origins.join(",");
const dir = mkdtempSync(join(tmpdir(), "packed-body-exact-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
process.env.INDEX_CACHE_FILE = join(dir, "x402-index-cache.json");
process.env.MPP_INDEX_CACHE_FILE = join(dir, "mpp-index-cache.json");
console.log = () => {}; console.warn = () => {};
// One clock for both builds: every stamp a row or an answer carries is the same.
const BASE = Date.UTC(2026, 10, 1);
let shift = 0;
Date.now = () => BASE + shift;
const idx = await import("../src/x402-index.js");
const { runAsJob } = await import("../src/active-jobs.js");
const nextTurn = () => new Promise((r) => setImmediate(r));
const result = { seam: false };
if (MODE === "pooled") result.seam = idx.__setPackExactForTest?.(false) === true;

const iOf = new Map(fx.origins.map((o, i) => [o, i]));
let notModified = 0;
idx.__setCrawlFetchForTest(async (url, opts = {}) => {
  const u = new URL(url);
  await nextTurn();
  // The pool's other users: short-lived buffers cut from the same slabs.
  Buffer.allocUnsafe(1500).fill(1);
  const i = iOf.get(u.origin);
  let body;
  if (i !== undefined && u.pathname === "/.well-known/x402") body = fx.docs(i, 0).manifest;
  else if (i !== undefined && u.pathname === "/openapi.json") body = fx.docs(i, 0).openapi ?? undefined;
  if (body === undefined) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  const etag = `"d-${u.host}${u.pathname}"`;
  if (opts?.validators?.etag === etag) { notModified++; return { notModified: true, finalUrl: url, validators: { etag } }; }
  return { html: body, finalUrl: url, validators: { etag } };
});
idx.__setProbeFetchForTest(async (url) => {
  await nextTurn();
  const i = iOf.get(new URL(url).origin) ?? 0;
  return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts: fx.accepts402(i) })).toString("base64") } });
});
const settle = async () => {
  while (idx._routeIndexStatsForTest().pending || idx._routeIndexStatsForTest().partial) await nextTurn();
  await idx._routeIndexSettledForTest(); await idx._internSettledForTests();
};
const cycle = () => runAsJob("x402-index-crawl", () => idx.__runCrawlCycleForTest());
await cycle(); await settle();
const d0 = idx.crawlDerivationStats();
// The second pass derives in full, so the 304s unpack the kept copies (a read
// from the kept document rows, scripts/test-crawl-reuse-from-base.js, would not).
idx.__setReuseFromBaseForTest(false);
shift += 25 * 3_600_000;
await cycle(); await settle();
result.notModified = notModified;
result.parses = idx.crawlDerivationStats().parses - d0.parses;

// What the index keeps packed.
const cache = idx._cacheForTests();
const packed = createHash("sha256"), rowsHash = createHash("sha256");
const stores = new Set();
let kept = 0, small = 0, bytes = 0, notExact = 0, rows = 0;
for (const o of fx.origins) {
  const e = cache.get(o);
  if (!e) continue;
  for (const b of [e.manifestBody, e.openapiPacked]) {
    if (!Buffer.isBuffer(b)) continue;
    kept++; bytes += b.length; if (b.length < Buffer.poolSize >>> 1) small++;
    if (b.byteOffset !== 0 || b.buffer.byteLength !== b.length) notExact++;
    stores.add(b.buffer);
    packed.update(b);
  }
  rows += e.tools.length;
  // The paywall verdict by its answer only: its `ms` is the probe's own wall
  // time, `via` and `url` which of two probes answered first: none a function of the build.
  rowsHash.update(JSON.stringify([o, e.tools, e.manifest, e.openapiSummary ?? null, e.paywall ? [e.paywall.ok, e.paywall.status] : null]));
}
Object.assign(result, { kept, small, bytes, notExact, rows, backingBytes: [...stores].reduce((a, ab) => a + ab.byteLength, 0), packedDigest: packed.digest("hex"), rowsDigest: rowsHash.digest("hex") });
{
  const text = fx.docs(7, 0).manifest;
  const buf = await idx._packTextForTest(text);
  result.gzipSame = buf.equals(gzipSync(Buffer.from(text, "utf8"))) && gunzipSync(buf).toString("utf8") === text;
  result.roundTrip = (await idx._gunzipTextLanedForTest(buf)) === text;
}

// The answers.
const ctx = { baseUrl: "https://self.example", catalog: {}, prices: {}, network: "eip155:8453", toolCount: 0, walletName: "self" };
await idx.indexSnapshotAsync(ctx); await idx.warmRoutableSellerSummaries();
const qHash = createHash("sha256");
let answered = 0;
const queries = probeQueries(fx.words, 320);
for (const q of queries) {
  const r = await idx.routeQueryAsyncInThread({ ...ctx, query: q });
  const text = JSON.stringify(r);
  if (/"seller":"https:\/\/mp/.test(text)) answered++;
  qHash.update(text); qHash.update("\n");
}
Object.assign(result, { queries: queries.length, answered, queryDigest: qHash.digest("hex") });
await idx.indexRowsReady({}); await idx._indexRowsSettledForTest();
const dHash = createHash("sha256");
const all = await idx.allIndexedToolsAsync({ limit: 500 });
dHash.update(JSON.stringify(all));
for (const q of queries.slice(0, 40)) dHash.update(JSON.stringify(await idx.allIndexedToolsAsync({ search: q, source: "third-party", limit: 50 })));
dHash.update(JSON.stringify(await idx.indexedToolCategoriesAsync("")));
Object.assign(result, { directoryRows: idx._flatRowsForTest().length, directoryDigest: dHash.digest("hex") });
say(JSON.stringify(result));
process.exit(0);
