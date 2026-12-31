#!/usr/bin/env node
// A scheduled read of a seller whose documents did not change derives nothing
// (src/x402-index.js, "unchanged documents"), driven through the real crawl
// (crawlSeller -> probePath -> the manifest branch) with stub documents:
//   * a manifest and OpenAPI answering 304 parse no document and run no
//     derivation, keep the stored rows (the same row objects) and still
//     advance the read's time and history;
//   * the same bodies answered 200 (no validator) do the same;
//   * a changed body parses and derives once; a seller that changed between
//     two reads is updated while its unchanged neighbor is not derived;
//   * the router's view of an unchanged seller (sellerDetail's rows and
//     labels) is the same before and after, and the route index keeps each
//     kept row's decorated copy without building one (a row written in place
//     is decorated again);
//   * new registry rows, an unscheduled read,
//     and a row a gone mark dropped each derive in full; after a refusal hold
//     past the longest hold, or a read whose probe wrote a row, the stored
//     rows do not stand and the read is made from the derivation's kept
//     document rows (scripts/test-crawl-reuse-from-base.js); and a probe on a
//     kept read writes a copy, never a stored row.
// Mutation-checked: the reuse removed (parses on 304), the registry hash
// left out of the check, the clock guard removed, the derivation-time check
// ignored, a probe's write kept as reusable and the copy-on-write removed
// each fail it. Offline: no network, no server.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("crawl-unchanged-reuse"));
process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
// No per-route interval: a route a probe may ask is asked on each read, so a
// kept read meets a probe (the hold below is the clock this suite moves).
process.env.ROUTE_PROBE_MIN_INTERVAL_DAYS = "off";
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.REMOVED_ORIGINS_FILE = join(mkdtempSync(join(tmpdir(), "crawl-unchanged-reuse-")), "removed-origins.json");
}
const idx = await import("../src/x402-index.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const DAY = 86_400_000;

const PAY = "0x000000000000000000000000000000000000dEaD";
const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
const manifest = (o, desc = "A thing.") => ({ x402Version: 2, name: "Seller", resources: [
  { resource: `${o}/api/thing`, method: "GET", description: desc, price: "$0.005", accepts },
  { resource: `${o}/api/other`, method: "GET", description: "Another thing.", price: "$0.01", accepts },
] });
const openapi = (o) => ({ openapi: "3.1.0", info: { title: "Seller" }, servers: [{ url: o }], paths: {
  "/api/thing": { get: { operationId: "thing", summary: "A thing", "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.005" } } } },
  "/api/other": { get: { operationId: "other", summary: "Another thing", "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.01" } } } },
} });

// Documents per URL; `etag` null = the origin sends no validator (every read is a 200).
const docs = new Map();
idx.__setCrawlFetchForTest(async (url, opts) => {
  const d = docs.get(url);
  if (!d) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  if (d.etag && opts?.allowNotModified && opts?.validators?.etag === d.etag) return { notModified: true, finalUrl: url, validators: { etag: d.etag } };
  return { html: d.body, finalUrl: url, validators: d.etag ? { etag: d.etag } : null };
});
let probeStatus = 402;
const probed = [];
const routeStatus = new Map(); // url path -> status, over probeStatus
const probeExtensions = new Map(); // host -> the 402's extensions
idx.__setProbeFetchForTest(async (url) => {
  probed.push(url);
  const st = routeStatus.get(new URL(url).pathname);
  if (st) return new Response("gone", { status: st });
  if (probeStatus !== 402) return new Response("oops", { status: probeStatus });
  // A seller whose 402 declares x402 extensions (keyed by its host).
  const extensions = probeExtensions.get(new URL(url).host);
  return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts, ...(extensions ? { extensions } : {}) })).toString("base64") } });
});
let etagN = 0;
function serve(o, { m = manifest(o), api = openapi(o), validators = true } = {}) {
  docs.set(`${o}/.well-known/x402`, { body: JSON.stringify(m), etag: validators ? `"m${++etagN}"` : null });
  docs.set(`${o}/openapi.json`, { body: JSON.stringify(api), etag: validators ? `"o${++etagN}"` : null });
}
const cache = idx._cacheForTests();
const stats = () => idx.crawlDerivationStats();
const read = (o, opts = {}) => idx.__crawlSellerForTest(o, { scheduled: true, ...opts });
// What the router and /api/index read of a seller: its served rows and labels,
// without the read's own record (its time, its history, and the paywall
// probe's time and measured duration, which every read writes: `ms` is how
// long the probe's answer took, 0 on one read and 1 on the next on a loaded
// host).
const view = (o) => {
  const d = idx.sellerDetail(o);
  if (!Array.isArray(d?.tools) || !d.tools.length) return `no rows for ${o}`;
  return JSON.stringify(d, (k, v) => (/^(fetchedAt|lastCrawled|lastCrawledAt|crawledAt|lastSeen|lastSeenAt|ageSeconds|checkedAt|history|at)$/.test(k) || (k === "ms" && typeof v === "number") ? undefined : v));
};
// Reads until the entry stands on a derivation it may reuse (a probe's
// first write is followed by one more full derivation).
async function settle(o) {
  for (let i = 0; i < 4; i++) {
    const before = stats();
    await read(o);
    if (stats().reused > before.reused) return true;
    offset += 60_000;
  }
  return false;
}

// ---- 304s: no parse, no derivation, rows kept, time advanced -----------------
{
  const O = "https://steady.example";
  serve(O);
  const s0 = stats();
  await read(O);
  const s1 = stats();
  ok(s1.derived === s0.derived + 1 && s1.parses >= s0.parses + 2, `the first read parses and derives (${s1.parses - s0.parses} parses)`);
  ok(cache.get(O)?.tools?.length === 2 && !cache.get(O).error, "the seller is listed with both routes");
  ok(await settle(O), "a later read of the same documents stands on the derivation");
  const entry = cache.get(O);
  const rows = entry.tools;
  const labels = view(O);
  offset += 30 * 60_000;
  const s2 = stats();
  await read(O);
  const s3 = stats();
  const after = cache.get(O);
  ok(s3.parses === s2.parses, `a 304 read parses no document (${s3.parses - s2.parses})`);
  ok(s3.derived === s2.derived && s3.reused === s2.reused + 1, "a 304 read runs no derivation");
  ok(after !== entry && after.tools === rows, "the stored row list is kept as it was (the same rows)");
  ok(after.fetchedAt > entry.fetchedAt, "the read's time advances");
  ok((after.history?.length || 0) >= (entry.history?.length || 0) && after.history !== entry.history, "the read is recorded in the seller's history");
  ok(view(O) === labels, "the router's view of the seller is the same before and after");
  ok(Buffer.isBuffer(after.manifestBody) && after.manifestBody === entry.manifestBody, "the packed manifest is kept for a later 304");
}

// ---- the same bodies answered 200 --------------------------------------------
{
  const O = "https://novalidators.example";
  serve(O, { validators: false });
  await read(O);
  ok(await settle(O), "a seller with no validators stands on its derivation when its bodies repeat");
  const rows = cache.get(O).tools;
  const labels = view(O);
  offset += 30 * 60_000;
  const s0 = stats();
  await read(O);
  const s1 = stats();
  ok(s1.parses === s0.parses && s1.derived === s0.derived && s1.reused === s0.reused + 1, "identical 200 bodies parse nothing and derive nothing");
  ok(cache.get(O).tools === rows && view(O) === labels, "its rows and labels are the same");
  // A changed body: parsed and derived once.
  serve(O, { m: manifest(O, "A changed thing."), validators: false });
  const s2 = stats();
  await read(O);
  const s3 = stats();
  ok(s3.derived === s2.derived + 1 && s3.parses > s2.parses, "a changed body is parsed and derived");
  ok(cache.get(O).tools.some((t) => /changed thing/i.test(String(t.description || ""))), "the changed description is listed");
}

// ---- a seller that changed between two reads beside one that did not ---------
{
  const A = "https://same-a.example", B = "https://moves-b.example";
  serve(A); serve(B);
  await read(A); await read(B);
  ok(await settle(A) && await settle(B), "both sellers stand on their derivations");
  const aRows = cache.get(A).tools, aLabels = view(A);
  serve(B, { m: manifest(B, "Moved on.") });
  const s0 = stats();
  await read(A); await read(B);
  const s1 = stats();
  ok(s1.derived === s0.derived + 1 && s1.reused === s0.reused + 1, "only the changed seller is derived");
  ok(cache.get(A).tools === aRows && view(A) === aLabels, "the unchanged seller keeps its rows and labels");
  ok(cache.get(B).tools.some((t) => /moved on/i.test(String(t.description || ""))), "the changed seller is updated");
}

// ---- what still derives in full ----------------------------------------------
{
  const O = "https://registry.example";
  serve(O);
  await read(O);
  ok(await settle(O), "settled");
  idx.__testSetBazaarTools(O, [{ seller: O, route: "/api/registry-only", method: "GET", name: "registry-only", slug: "registry-only", description: "Listed by a registry.", price: "0.005", paid: true, networks: ["eip155:8453"], provenance: "bazaar" }]);
  const s0 = stats();
  await read(O);
  ok(stats().derived === s0.derived + 1, "new registry rows derive the listing again");
  // The same registry rows in a new list (a registry pass swaps lists in).
  ok(await settle(O), "settled on the registry rows");
  idx.__testSetBazaarTools(O, [{ seller: O, route: "/api/registry-only", method: "GET", name: "registry-only", slug: "registry-only", description: "Listed by a registry.", price: "0.005", paid: true, networks: ["eip155:8453"], provenance: "bazaar" }]);
  const s1 = stats();
  await read(O);
  ok(stats().reused === s1.reused + 1, "the same registry rows in a new list derive nothing");
  const s2 = stats();
  await read(O, { scheduled: false });
  ok(stats().derived === s2.derived + 1, "an unscheduled read (a registration) derives in full");
}
{
  // A route that refused the probe (a 400 of its own) is held; past the
  // longest hold a derivation no longer carries it, so the read derives.
  const O = "https://clock.example";
  serve(O);
  probeStatus = 400;
  await read(O);
  ok(await settle(O), "settled");
  const held = cache.get(O).tools.filter((t) => Number(t.quoteRefusedUntil) > 0).length;
  ok(held > 0, `the fixture's rows carry a refusal hold (${held})`);
  offset += 20 * DAY;
  const s0 = stats();
  await read(O);
  // The stored rows do not stand (a derivation would not carry the hold):
  // the kept document rows are carried again, and no document is parsed
  // (scripts/test-crawl-reuse-from-base.js compares that with a full derivation).
  ok(stats().reused === s0.reused && stats().fromBase === s0.fromBase + 1 && stats().derived === s0.derived && stats().parses === s0.parses,
    "a hold past the longest hold: the stored rows do not stand, and the read is made from the kept document rows");
  probeStatus = 402;
}
{
  // A held route is asked again once its hold ends: that probe on a kept
  // read writes a copy of its row, the stored rows read the same after the
  // read as before it, and the next read derives.
  const O = "https://probed.example";
  serve(O);
  probeStatus = 400;
  await read(O);
  ok(await settle(O), "settled");
  let wroteOnKept = false;
  for (let i = 0; i < 8 && !wroteOnKept; i++) {
    offset += DAY;
    const entry = cache.get(O);
    const held = JSON.stringify(entry.tools);
    const before = stats();
    await read(O);
    if (stats().reused > before.reused && cache.get(O).tools !== entry.tools) {
      wroteOnKept = true;
      ok(JSON.stringify(entry.tools) === held, "the stored rows read the same after the kept read wrote");
      ok(cache.get(O).discoveryPath === "/.well-known/x402" && !cache.get(O).error, "the kept read is a manifest read");
      ok(cache.get(O).tools.some((t, j) => t !== entry.tools[j] && Number(t.quoteRefusals) > Number(entry.tools[j]?.quoteRefusals || 0)), "the probe's write is on a copy that carries the new hold");
      const s = stats();
      offset += 60_000;
      await read(O);
      ok(stats().reused === s.reused && stats().fromBase === s.fromBase + 1 && stats().derived === s.derived && stats().parses === s.parses,
        "a read whose probe wrote a row is followed by a read from the kept document rows, not by the stored rows standing");
    }
  }
  ok(wroteOnKept, "a probe on a kept read wrote a copy of its row, never a stored row");
  probeStatus = 402;
}

{
  // A route that answered 410 is dropped by its gone mark. The stored rows
  // then lack a row the documents list, so they do not stand for a
  // derivation: once the mark ends, the next read lists the route again.
  const O = "https://gone.example";
  serve(O);
  routeStatus.set("/api/other", 410);
  await read(O);
  offset += 60_000;
  await read(O);
  ok(!cache.get(O).tools.some((t) => t.route === "/api/other"), "the route that answered 410 is dropped");
  routeStatus.delete("/api/other");
  offset += 31 * DAY;
  await read(O);
  ok(cache.get(O).tools.some((t) => t.route === "/api/other"), "after its gone mark ends the route is listed again");
}

{
  // The route index on a kept read: each row the store kept (the same
  // object) keeps its decorated copy, with no fresh copy built to compare;
  // a row written in place since is decorated again and served as written.
  const O = "https://decorated.example";
  serve(O);
  await read(O);
  ok(await settle(O), "settled");
  const ctx = { baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "w" };
  const query = () => idx.routeQuery({ query: "thing", top: 20, include: "external", ...ctx }).results.filter((r) => r.seller === O);
  const drain = async () => {
    // Bounded by the clock, not a count of turns (scripts/lib/route-index-settle.js).
    { const r = await (await import("./lib/route-index-settle.js")).routeIndexSettled(idx); if (!r.settled) throw new Error(`the route index did not settle in ${r.ms.toFixed(0)} ms: ${JSON.stringify(r.stats)}`); }
  };
  query(); await drain();
  const paid = cache.get(O).tools.filter((t) => t.paid !== false).length;
  offset += 30 * 60_000;
  const r0 = idx._rowReuseStatsForTest(), s0 = stats();
  await read(O);
  ok(stats().reused === s0.reused + 1, "a kept read");
  const hits = query(); await drain();
  const r1 = idx._rowReuseStatsForTest();
  ok(hits.length > 0, "the seller is found by a route query");
  ok(r1.decorationsKeptUnbuilt - r0.decorationsKeptUnbuilt === paid && r1.rowsDecorated === r0.rowsDecorated,
    `every kept row keeps its decorated copy with none built (${r1.decorationsKeptUnbuilt - r0.decorationsKeptUnbuilt} of ${paid}, ${r1.rowsDecorated - r0.rowsDecorated} built)`);
  // A row written in place (as a re-price writes the stored rows), then a new entry.
  const row = cache.get(O).tools.find((t) => t.route === "/api/thing");
  row.description = "A thing rewritten in place.";
  cache.set(O, { ...cache.get(O) });
  const after = query(); await drain();
  const r2 = idx._rowReuseStatsForTest();
  ok(r2.rowsDecorated > r1.rowsDecorated, "a row written in place is decorated again");
  ok(idx.routeQuery({ query: "rewritten", top: 20, include: "external", ...ctx }).results.some((r) => r.seller === O && /rewritten/.test(String(r.sellerProvided?.description || ""))) || after.some((r) => /rewritten/.test(String(r.sellerProvided?.description || ""))), "and served as written");
}

// ---- the fallback branch: an OpenAPI or /agents.json seller with no manifest --
{
  for (const [O, path] of [["https://openapi-only.example", "/openapi.json"], ["https://agents-only.example", "/agents.json"]]) {
    docs.set(`${O}${path}`, { body: JSON.stringify(openapi(O)), etag: null });
    await read(O);
    const e0 = cache.get(O);
    ok(e0?.source === "openapi-fallback" && e0.discoveryPath === path && e0.tools.length === 2, `${path} seller is listed from its document`);
    ok(await settle(O), `${path} seller stands on its derivation when its document repeats`);
    const rows = cache.get(O).tools, labels = view(O), at = cache.get(O).fetchedAt;
    offset += 30 * 60_000;
    const s0 = stats();
    await read(O);
    const s1 = stats();
    ok(s1.parses === s0.parses && s1.derived === s0.derived && s1.reused === s0.reused + 1, `${path}: the same bytes parse nothing and derive nothing`);
    ok(cache.get(O).tools === rows && view(O) === labels && cache.get(O).fetchedAt > at, `${path}: rows and labels kept, the read's time advanced`);
    ok(cache.get(O).source === "openapi-fallback" && cache.get(O).discoveryPath === path, `${path}: the entry still names the surface it was read from`);
  }
  // One request per document per read: the reuse check's /agents.json read is the read.
  const A = "https://agents-only.example";
  let agentsReads = 0;
  idx.__setCrawlFetchForTest(async (url, opts) => {
    if (url === `${A}/agents.json`) agentsReads++;
    const d = docs.get(url);
    if (!d) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
    if (d.etag && opts?.allowNotModified && opts?.validators?.etag === d.etag) return { notModified: true, finalUrl: url, validators: { etag: d.etag } };
    return { html: d.body, finalUrl: url, validators: d.etag ? { etag: d.etag } : null };
  });
  offset += 30 * 60_000;
  await read(A);
  ok(agentsReads === 1, `a kept /agents.json read requests the document once (${agentsReads})`);
  // A changed document derives once and lists the change.
  const changedApi = openapi(A);
  changedApi.paths["/api/thing"].get.summary = "A changed fallback thing";
  docs.set(`${A}/agents.json`, { body: JSON.stringify(changedApi), etag: null });
  agentsReads = 0;
  const s2 = stats();
  await read(A);
  ok(stats().derived === s2.derived + 1 && stats().parses > s2.parses && agentsReads === 1, `a changed /agents.json is parsed and derived once (${agentsReads} read)`);
  ok(cache.get(A).tools.some((t) => /changed fallback thing/i.test(JSON.stringify(t))), "the change is listed");
  // New registry rows derive the OpenAPI seller again.
  const O = "https://openapi-only.example";
  idx.__testSetBazaarTools(O, [{ seller: O, route: "/api/thing", method: "GET", name: "thing", slug: "thing", description: "Listed by a registry.", price: "0.005", paid: true, networks: ["eip155:8453"], provenance: "bazaar" }]);
  const s3 = stats();
  await read(O);
  ok(stats().derived === s3.derived + 1, "new registry rows derive a fallback seller again");
  // A hold past the longest hold derives in full; a probe on a kept read writes a copy.
  ok(await settle(O), "settled on the registry rows");
  probeStatus = 400;
  let held = false;
  for (let i = 0; i < 4 && !held; i++) { offset += 4 * DAY; await read(O); held = cache.get(O).tools.some((t) => Number(t.quoteRefusedUntil) > 0); }
  ok(held, "a fallback row carries a refusal hold");
  let wroteOnKept = false;
  for (let i = 0; i < 10 && !wroteOnKept; i++) {
    offset += DAY;
    const entry = cache.get(O);
    const snap = JSON.stringify(entry.tools);
    const before = stats();
    await read(O);
    if (stats().reused > before.reused && cache.get(O).tools !== entry.tools) {
      wroteOnKept = true;
      ok(JSON.stringify(entry.tools) === snap, "a fallback kept read's probe writes a copy, never a stored row");
      const s = stats();
      offset += 60_000;
      await read(O);
      ok(stats().derived === s.derived + 1, "and the next fallback read derives in full");
    }
  }
  ok(wroteOnKept, "a probe on a fallback kept read wrote a row");
  ok(await settle(O), "settled after the probe's write");
  offset += 20 * DAY;
  const s4 = stats();
  await read(O);
  ok(stats().derived === s4.derived + 1, "a fallback hold past the longest hold derives in full");
  probeStatus = 402;
}

{
  // The derivation-time check on the fallback branch: a row a gone mark
  // dropped comes back once the mark ends.
  const O = "https://gone-fallback.example";
  docs.set(`${O}/openapi.json`, { body: JSON.stringify(openapi(O)), etag: null });
  routeStatus.set("/api/other", 410);
  await read(O);
  offset += 60_000;
  await read(O);
  ok(cache.get(O)?.source === "openapi-fallback" && !cache.get(O).tools.some((t) => t.route === "/api/other"), "a fallback route that answered 410 is dropped");
  routeStatus.delete("/api/other");
  offset += 31 * DAY;
  await read(O);
  ok(cache.get(O).tools.some((t) => t.route === "/api/other"), "after its gone mark ends the fallback route is listed again");
}

// ---- a registry-only seller: no document, rows from the registry alone ---------
{
  const O = "https://registry-only.example";
  const rows = (desc = "Listed by a registry.") => [
    { seller: O, route: "/api/a", method: "GET", name: "a", slug: "a", description: desc, price: "0.005", paid: true, networks: ["eip155:8453"], provenance: "bazaar" },
    { seller: O, route: "/api/b", method: "GET", name: "b", slug: "b", description: "Another registry row.", price: "0.005", paid: true, networks: ["eip155:8453"], provenance: "bazaar" },
  ];
  idx.__testSetBazaarTools(O, rows());
  await read(O);
  const e0 = cache.get(O);
  ok(e0?.source === "bazaar-fallback" && e0.tools.length === 2 && e0.originResponded === false, "a registry-only seller is listed from its registry rows");
  ok(await settle(O), "a registry-only seller stands on its derivation when its rows repeat");
  // The same rows in a new list, as a registry pass swaps lists in.
  idx.__testSetBazaarTools(O, rows());
  const kept = cache.get(O), labels = view(O);
  offset += 30 * 60_000;
  const s0 = stats();
  await read(O);
  const s1 = stats();
  const now = cache.get(O);
  ok(s1.derived === s0.derived && s1.reused === s0.reused + 1, "the same registry rows run no pass");
  ok(now.tools === kept.tools && view(O) === labels && now.fetchedAt > kept.fetchedAt, "rows and labels kept, the read's time advanced");
  ok(now.source === "bazaar-fallback" && now.originResponded === false && Array.isArray(now.fallbackErrors) && now.fallbackErrors.length > 0
    && now.history.length >= kept.history.length && now.history.at(-1) === kept.history.at(-1), "the entry still says the origin served nothing, with this read's reasons and a failed read in its history");
  // Changed rows derive once and list the change.
  idx.__testSetBazaarTools(O, rows("A changed registry row."));
  const s2 = stats();
  await read(O);
  ok(stats().derived === s2.derived + 1 && cache.get(O).tools.some((t) => /changed registry row/i.test(t.description)), "changed registry rows derive once and list the change");
  // An unscheduled read derives in full.
  ok(await settle(O), "settled on the changed rows");
  const s3 = stats();
  await read(O, { scheduled: false });
  ok(stats().derived === s3.derived + 1, "an unscheduled read of a registry-only seller derives in full");
  // A document appearing ends the reuse: the seller is read from it.
  ok(await settle(O), "settled again");
  docs.set(`${O}/openapi.json`, { body: JSON.stringify(openapi(O)), etag: null });
  // Past the per-path back-off its 404s earned, so the document is asked for.
  offset += 7 * 3_600_000;
  await read(O);
  ok(cache.get(O).source === "openapi-fallback", "a document that appears is read, not passed over");
  docs.delete(`${O}/openapi.json`);
}
{
  // Probes on a kept registry-only read write copies; a hold past the
  // longest hold and a gone mark that ended derive in full.
  const O = "https://registry-probed.example";
  const rows = () => [
    { seller: O, route: "/api/a", method: "GET", name: "a", slug: "a", description: "Row a.", price: "0.005", paid: true, networks: ["eip155:8453"], provenance: "bazaar" },
    { seller: O, route: "/api/b", method: "GET", name: "b", slug: "b", description: "Row b.", price: "0.005", paid: true, networks: ["eip155:8453"], provenance: "bazaar" },
  ];
  idx.__testSetBazaarTools(O, rows());
  probeStatus = 400;
  await read(O);
  ok(await settle(O), "settled");
  let wroteOnKept = false;
  for (let i = 0; i < 10 && !wroteOnKept; i++) {
    offset += DAY;
    const entry = cache.get(O);
    const snap = JSON.stringify(entry.tools);
    const before = stats();
    await read(O);
    if (stats().reused > before.reused && cache.get(O).tools !== entry.tools) {
      wroteOnKept = true;
      ok(JSON.stringify(entry.tools) === snap, "a registry-only kept read's probe writes a copy, never a stored row");
      const s = stats();
      offset += 60_000;
      await read(O);
      ok(stats().derived === s.derived + 1, "and the next registry-only read derives in full");
    }
  }
  ok(wroteOnKept, "a probe on a registry-only kept read wrote a row");
  ok(await settle(O), "settled after the probe's write");
  offset += 20 * DAY;
  const s4 = stats();
  await read(O);
  ok(stats().derived === s4.derived + 1, "a registry-only hold past the longest hold derives in full");
  probeStatus = 402;
  const G = "https://registry-gone.example";
  idx.__testSetBazaarTools(G, [
    { seller: G, route: "/api/a", method: "GET", name: "a", slug: "a", description: "Row a.", price: "0.005", paid: true, networks: ["eip155:8453"], provenance: "bazaar" },
    { seller: G, route: "/api/other", method: "GET", name: "o", slug: "o", description: "Row o.", price: "0.005", paid: true, networks: ["eip155:8453"], provenance: "bazaar", declared: false },
  ]);
  routeStatus.set("/api/other", 410);
  await read(G);
  offset += 60_000;
  await read(G);
  ok(cache.get(G)?.source === "bazaar-fallback" && !cache.get(G).tools.some((t) => t.route === "/api/other"), "a registry route that answered 410 is dropped");
  routeStatus.delete("/api/other");
  offset += 31 * DAY;
  await read(G);
  ok(cache.get(G).tools.some((t) => t.route === "/api/other"), "after its gone mark ends the registry route is listed again");
}

// ---- an /llms.txt seller: no manifest, OpenAPI or /agents.json ---------------
{
  const O = "https://llms-only.example";
  // Priced as the probe stub quotes, so a probe confirms the page.
  const llms = (extra = "") => [
    "# Seller", "", "## Tools",
    `- [Allowance check](${O}/api/allowance): read-only, $0.005 per call${extra}`,
    `- [Simulate tx](${O}/api/simulate): decoded revert reason, $0.005`,
  ].join("\n");
  docs.set(`${O}/llms.txt`, { body: llms(), etag: null });
  const counted = new Map();
  idx.__setCrawlFetchForTest(async (url, opts) => {
    counted.set(url, (counted.get(url) || 0) + 1);
    const d = docs.get(url);
    if (d?.throw) throw d.throw;
    if (!d) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
    return { html: d.body, finalUrl: url, validators: null };
  });
  await read(O);
  const e0 = cache.get(O);
  ok(e0?.source === "openapi-fallback" && e0.discoveryPath === "/llms.txt" && e0.tools.length === 2, "an /llms.txt seller is listed from its page");
  ok(await settle(O), "an /llms.txt seller stands on its derivation when its page repeats");
  const rows = cache.get(O).tools, labels = view(O), at = cache.get(O).fetchedAt;
  // Past the per-path back-off the other surfaces' 404s earned, so each is asked.
  offset += 7 * 3_600_000;
  counted.clear();
  const s0 = stats();
  await read(O);
  const s1 = stats();
  ok(s1.derived === s0.derived && s1.reused === s0.reused + 1, "the same page runs no derivation");
  ok(cache.get(O).tools === rows && view(O) === labels && cache.get(O).fetchedAt > at && cache.get(O).discoveryPath === "/llms.txt", "rows and labels kept, the read's time advanced");
  ok(counted.get(`${O}/llms.txt`) === 1 && counted.get(`${O}/agents.json`) === 1, `a kept read requests /llms.txt and /agents.json once each (${counted.get(`${O}/llms.txt`)}, ${counted.get(`${O}/agents.json`)})`);
  // A changed page derives once.
  docs.set(`${O}/llms.txt`, { body: llms(" (now faster)"), etag: null });
  offset += 7 * 3_600_000;
  counted.clear();
  const s2 = stats();
  await read(O);
  ok(stats().derived === s2.derived + 1 && counted.get(`${O}/llms.txt`) === 1, "a changed page derives once, with one request");
  // An /agents.json read of ours that did not complete decides nothing: derive.
  ok(await settle(O), "settled on the changed page");
  docs.set(`${O}/agents.json`, { throw: Object.assign(new Error("timed out"), { name: "TimeoutError" }) });
  offset += 7 * 3_600_000;
  const s3 = stats();
  await read(O);
  ok(stats().derived === s3.derived + 1 && stats().reused === s3.reused, "a read of ours that did not complete derives in full");
  docs.delete(`${O}/agents.json`);
  // A document that appears on an earlier surface is read and lists the seller.
  ok(await settle(O), "settled again");
  docs.set(`${O}/agents.json`, { body: JSON.stringify(openapi(O)), etag: null });
  offset += 7 * 3_600_000;
  await read(O);
  ok(cache.get(O).discoveryPath === "/agents.json", "an /agents.json that appears is read, not passed over");
}

// ---- a required extension the router's buyer cannot fill -------------------
// The live 402 records it on the row; an unchanged read keeps it on the kept
// rows; a changed document derives in full and the carry keeps it; a seller
// whose declaration is optional, or fillable, gets no field.
{
  const O = "https://unfillable.example";
  // A schema whose id bounds exclude every id the buyer makes.
  probeExtensions.set("unfillable.example", { "payment-identifier": { info: { required: true }, schema: { type: "object", properties: { id: { type: "string", maxLength: 8 } }, required: ["id"] } } });
  serve(O);
  await read(O);
  const marked = (rows) => Array.isArray(rows) && rows.length === 2 && rows.every((t) => t.unfillableExtension?.extension === "payment-identifier" && typeof t.unfillableExtension.reason === "string");
  ok(marked(cache.get(O)?.tools), `the live 402's unfillable required declaration is recorded on each probed row (${JSON.stringify(cache.get(O)?.tools?.map((t) => t.unfillableExtension))})`);
  ok(await settle(O), "a seller with the field stands on its derivation (the carry gives the row back)");
  const rows = cache.get(O).tools;
  offset += 30 * 60_000;
  const s0 = stats();
  await read(O);
  ok(stats().reused === s0.reused + 1 && cache.get(O).tools === rows && marked(cache.get(O).tools), "an unchanged read keeps the kept rows, field included");
  // A changed manifest derives in full: the rebuilt rows carry the field.
  serve(O, { m: manifest(O, "A changed thing.") });
  offset += 30 * 60_000;
  const s1 = stats();
  await read(O);
  ok(stats().derived === s1.derived + 1 && marked(cache.get(O).tools), `a full derivation carries the field onto the rebuilt rows (${JSON.stringify(cache.get(O).tools.map((t) => t.unfillableExtension || null))})`);
  ok(idx.sellerDetail(O)?.tools?.every((t) => t.unfillableExtension?.extension === "payment-identifier"), "the seller's served rows (what /api/index?seller= labels) carry the field");
  // Optional and fillable declarations: nothing recorded.
  for (const [host, ext] of [["optional.example", { info: { required: false }, schema: { type: "object", properties: { id: { type: "string", maxLength: 8 } } } }], ["fillable.example", { info: { required: true }, schema: { type: "object", properties: { id: { type: "string", minLength: 16, maxLength: 128 } }, required: ["id"] } }]]) {
    probeExtensions.set(host, { "payment-identifier": ext });
    const o = `https://${host}`;
    serve(o);
    await read(o);
    ok(cache.get(o)?.tools?.length === 2 && cache.get(o).tools.every((t) => !("unfillableExtension" in t)), `${host.split(".")[0]} declaration: no row carries the field`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
