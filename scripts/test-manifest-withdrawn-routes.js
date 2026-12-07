#!/usr/bin/env node
// A route a seller's own manifest takes back leaves the index
// (src/x402-index.js, manifestWithdrawalSteps), driven through the real crawl
// (crawlSeller -> probePath -> the manifest branch) with stub documents and a
// stub registry:
//   * a path the manifest listed and a complete read no longer lists leaves the
//     listing though a registry row or the seller's OpenAPI still carries it,
//     on every reader (the stored rows, ?seller= detail, the route index), and
//     stays out across reads, a re-registration and the gone marks' clock;
//   * the manifest listing the path again brings it back;
//   * an entry stored before the stamp existed is read by its declared rows,
//     only when the OpenAPI read was the seller's own answer;
//   * the stamp and the stored rows persist with the entry (the withdrawn
//     mark's round trip through the state database, and its two-container
//     merge, is in test-index-side-stores-pg.js).
// Controls, each answered exactly as before: a route the manifest never named
// (registry-only, OpenAPI-only) stays; a manifest read that failed (404, 500,
// a timeout, an oversized body) or was read in part (a catalogue past the
// reader's cap, a next-page marker), a manifest that lists no route, and a
// manifest served from another origin withdraw nothing; a 410 mark still
// lapses on its clock and a re-registration still clears it.
// Mutation-checked: the fallback drop ignoring the mark, every read withdrawing,
// a re-registration clearing the mark, the mark lapsing on the clock, a legacy
// row withdrawn on a failed OpenAPI read, a partial read dropping the stamps,
// and the lift removed each fail it.
// Offline: no network, no server.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("manifest-withdrawn"));
process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
process.env.ROUTE_PROBE_MIN_INTERVAL_DAYS = "off";
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.REMOVED_ORIGINS_FILE = join(mkdtempSync(join(tmpdir(), "manifest-withdrawn-")), "removed-origins.json");
}
const idx = await import("../src/x402-index.js");
// Loaded as the server's boot loads it, so a save is written, not held.
await idx.loadGoneRoutes();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;

const PAY = "0x000000000000000000000000000000000000dEaD";
const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
const entry = (o, r) => ({ resource: `${o}${r}`, method: "GET", description: `converts json for ${r}`, price: "$0.005", accepts });
const manifest = (o, routes, extra = {}) => ({ x402Version: 2, name: "Seller", resources: routes.map((r) => entry(o, r)), ...extra });
const openapi = (routes) => ({ openapi: "3.1.0", info: { title: "Seller" }, paths: Object.fromEntries(routes.map((r) => [r, { get: { operationId: r.replace(/\W/g, "_"), summary: `json route ${r}`, "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.005" } } } }])) });
const registryRow = (o, r) => ({ seller: o, method: "GET", route: r, slug: r.slice(1).replace(/\W/g, "-"), name: `registry ${r}`, description: `registry json ${r}`, price: 0.005, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": PAY }, provenance: "bazaar" });

// Documents per URL: { body } or { error } (thrown as the fetch would).
const docs = new Map();
idx.__setCrawlFetchForTest(async (url) => {
  const d = docs.get(url);
  if (!d) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  if (d.error) throw d.error();
  return { html: d.body, finalUrl: d.finalUrl || url, validators: null };
});
idx.__setProbeFetchForTest(async () => new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64") } }));
const serveManifest = (o, m) => docs.set(`${o}/.well-known/x402`, { body: typeof m === "string" ? m : JSON.stringify(m) });
const serveOpenapi = (o, api) => { if (api) docs.set(`${o}/openapi.json`, { body: JSON.stringify(api) }); else docs.delete(`${o}/openapi.json`); };
const cache = idx._cacheForTests();
const read = (o, opts = {}) => idx.__crawlSellerForTest(o, { scheduled: false, ...opts });
const routes = (o) => (cache.get(o)?.tools || []).map((t) => t.route).sort();
const detailRoutes = (o) => (idx.sellerDetail(o)?.tools || []).map((t) => t.route).sort();
const ctx = { baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "w" };
async function routeIndexSettled() {
  await new Promise((r) => setTimeout(r, 5));
  for (let i = 0; i < 20000; i++) {
    await new Promise((r) => setImmediate(r));
    const s = idx._routeIndexStatsForTest();
    if (!s.pending && !s.partial && !s.rebuilding) return;
  }
}
const routerFinds = async (o, route, q) => {
  await routeIndexSettled();
  return idx.routeQuery({ query: q, top: 50, include: "external", ...ctx }).results.some((r) => r.seller === o && String(r.url || r.route || "").includes(route));
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- 1. a registry-carried route the manifest took back --------------------
{
  const O = "https://withdraw-registry.example";
  serveManifest(O, manifest(O, ["/api/a", "/api/b"]));
  idx.__testSetBazaarTools(O, [registryRow(O, "/api/b"), registryRow(O, "/api/c")]);
  await read(O);
  ok(same(routes(O), ["/api/a", "/api/b", "/api/c"]), `listed from the manifest and the registry (${routes(O)})`);
  const stamped = Object.fromEntries((cache.get(O)?.tools || []).map((t) => [t.route, t.manifestListed]));
  ok(stamped["/api/a"] === true && stamped["/api/b"] === true && stamped["/api/c"] === undefined, `the manifest's paths carry the stamp, a registry-only path none (${JSON.stringify(stamped)})`);
  ok(await routerFinds(O, "/api/b", "registry json /api/b"), "the router finds the registry-carried route before the change");

  serveManifest(O, manifest(O, ["/api/a"]));
  await read(O);
  ok(same(routes(O), ["/api/a", "/api/c"]), `a complete read without /api/b drops it though the registry carries it; the registry-only /api/c stays (${routes(O)})`);
  ok(same(detailRoutes(O), ["/api/a", "/api/c"]), "?seller= detail agrees");
  ok(!(await routerFinds(O, "/api/b", "registry json /api/b")), "the router no longer finds /api/b");
  ok(await routerFinds(O, "/api/c", "registry json /api/c"), "CONTROL: the router still finds the registry-only /api/c");
  ok(idx.withdrawnMark(O, "/api/b")?.kind === "withdrawn" && idx.withdrawnMark(O, "/api/c") == null, "the path is marked withdrawn; the registry-only path is not");

  await read(O);
  await read(O, { scheduled: true });
  ok(same(routes(O), ["/api/a", "/api/c"]), "later reads (scheduled and not) keep it out");

  // A re-registration clears every other mark and keeps this one.
  idx.markRouteGone(O, "GET", "/api/c", { kind: "410" });
  idx.clearGoneMarks(O);
  ok(idx.withdrawnMark(O, "/api/b")?.kind === "withdrawn", "a re-registration keeps the withdrawn mark");
  ok(idx.goneMark(O, "GET", "/api/c") == null, "CONTROL: a re-registration still clears a 410 mark");
  await read(O, { forcePaywall: true });
  ok(same(routes(O), ["/api/a", "/api/c"]), "and the registration's read leaves the path out");

  // The gone marks' clock: a 410 mark lapses, a withdrawn mark does not.
  idx.markRouteGone(O, "GET", "/api/zz", { kind: "410" });
  offset += idx.GONE_ROUTE_TTL_MS + 60_000;
  ok(idx.goneMark(O, "GET", "/api/zz") == null, "CONTROL: a 410 mark still lapses after GONE_ROUTE_TTL_MS");
  ok(idx.withdrawnMark(O, "/api/b")?.kind === "withdrawn" && idx.goneMark(O, "*", "/api/b")?.kind === "withdrawn", "a withdrawn mark outlives that clock");
  await read(O);
  ok(same(routes(O), ["/api/a", "/api/c"]), "and the path stays out after it");

  // The manifest read fails (the fallback rebuilds from the registry): the
  // withdrawn path stays out there too.
  docs.delete(`${O}/.well-known/x402`);
  await read(O);
  ok(!routes(O).includes("/api/b") && routes(O).includes("/api/c"), `a fallback read keeps the withdrawn path out and the registry-only path in (${routes(O)})`);
  serveManifest(O, manifest(O, ["/api/a"]));
  await read(O);

  // Persisted: the stored rows, and the mark across a reload of the store.
  const line = JSON.parse(idx._persistedLineForTest(O));
  ok(same(line[1].tools.map((t) => t.route).sort(), ["/api/a", "/api/c"]) && line[1].tools.find((t) => t.route === "/api/a")?.manifestListed === true,
    "the persisted entry holds the kept rows with their stamp");
  // The seller lists it again: it returns, and the mark is lifted.
  serveManifest(O, manifest(O, ["/api/a", "/api/b"]));
  await read(O);
  ok(same(routes(O), ["/api/a", "/api/b", "/api/c"]), `listing the path again brings it back (${routes(O)})`);
  ok(idx.withdrawnMark(O, "/api/b") == null, "and lifts the mark");
}

// ---- 2. an OpenAPI-carried route the manifest took back ----------------------
{
  const O = "https://withdraw-openapi.example";
  serveManifest(O, manifest(O, ["/api/a", "/api/b"]));
  serveOpenapi(O, openapi(["/api/a", "/api/b", "/api/d"]));
  await read(O);
  ok(same(routes(O), ["/api/a", "/api/b", "/api/d"]), `listed (${routes(O)})`);
  ok(cache.get(O).tools.find((t) => t.route === "/api/d")?.manifestListed === false, "an OpenAPI-only declared row is stamped false");
  serveManifest(O, manifest(O, ["/api/a"]));
  await read(O);
  ok(same(routes(O), ["/api/a", "/api/d"]), `the manifest's /api/b leaves though the OpenAPI lists it; the OpenAPI-only /api/d stays (${routes(O)})`);
}

// ---- 3. an entry stored before the stamp existed -----------------------------
{
  const strip = (o) => { const e = cache.get(o); for (const t of e.tools) delete t.manifestListed; };
  // No OpenAPI: a declared row was the manifest's.
  const O = "https://withdraw-legacy.example";
  serveManifest(O, manifest(O, ["/api/a", "/api/b"]));
  idx.__testSetBazaarTools(O, [registryRow(O, "/api/b")]);
  await read(O);
  strip(O);
  serveManifest(O, manifest(O, ["/api/a"]));
  await read(O);
  ok(same(routes(O), ["/api/a"]), `a legacy row the seller's documents no longer declare leaves (${routes(O)})`);

  // With an OpenAPI that still declares the row: it stays.
  const P = "https://withdraw-legacy-openapi.example";
  serveManifest(P, manifest(P, ["/api/a", "/api/b"]));
  serveOpenapi(P, openapi(["/api/a", "/api/e"]));
  idx.__testSetBazaarTools(P, [registryRow(P, "/api/b")]);
  await read(P);
  strip(P);
  serveManifest(P, manifest(P, ["/api/a"]));
  await read(P);
  ok(same(routes(P), ["/api/a", "/api/e"]), `CONTROL: a legacy OpenAPI-declared row stays while the OpenAPI declares it, the legacy manifest row leaves (${routes(P)})`);

  // The OpenAPI read failed on our side: a legacy row is not withdrawn.
  const Q = "https://withdraw-legacy-ours.example";
  serveManifest(Q, manifest(Q, ["/api/a", "/api/b"]));
  serveOpenapi(Q, openapi(["/api/a", "/api/b"]));
  idx.__testSetBazaarTools(Q, [registryRow(Q, "/api/b")]);
  await read(Q);
  strip(Q);
  serveManifest(Q, manifest(Q, ["/api/a"]));
  docs.set(`${Q}/openapi.json`, { error: () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }) });
  await read(Q);
  ok(routes(Q).includes("/api/b") && idx.withdrawnMark(Q, "/api/b") == null, `CONTROL: with the OpenAPI read failed on our side, a legacy row stays (${routes(Q)})`);
}

// ---- 4. reads that withdraw nothing -------------------------------------------
{
  const cases = [
    ["a 404", (o) => docs.delete(`${o}/.well-known/x402`)],
    ["a 500", (o) => docs.set(`${o}/.well-known/x402`, { error: () => Object.assign(new Error(`Upstream returned HTTP 500 for ${o}`), { statusCode: 502, upstreamStatus: 500 }) })],
    ["a timeout", (o) => docs.set(`${o}/.well-known/x402`, { error: () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }) })],
    ["an oversized body", (o) => docs.set(`${o}/.well-known/x402`, { error: () => Object.assign(new Error("response exceeds the byte cap"), { statusCode: 413, code: "too_large" }) })],
    ["a body that does not parse", (o) => serveManifest(o, "{\"x402Version\": 2, \"resources\": [")],
    ["a catalogue past the reader's cap", (o) => serveManifest(o, manifest(o, Array.from({ length: 1001 }, (_, i) => `/api/n${i}`).concat(["/api/a"])))],
    ["a next-page marker", (o) => serveManifest(o, manifest(o, ["/api/a"], { next: `${o}/.well-known/x402?page=2` }))],
    ["a pagination block", (o) => serveManifest(o, manifest(o, ["/api/a"], { pagination: { hasMore: true } }))],
    ["no route at all", (o) => serveManifest(o, { x402Version: 2, name: "Seller", resources: [] })],
    ["a manifest served from another origin", (o) => docs.set(`${o}/.well-known/x402`, { body: JSON.stringify(manifest("https://elsewhere.example", ["/api/a"])), finalUrl: "https://elsewhere.example/.well-known/x402" })],
  ];
  let n = 0;
  for (const [label, breakIt] of cases) {
    const O = `https://keep-${++n}.example`;
    serveManifest(O, manifest(O, ["/api/a", "/api/b"]));
    idx.__testSetBazaarTools(O, [registryRow(O, "/api/b")]);
    await read(O);
    const before = routes(O);
    breakIt(O);
    await read(O);
    const after = routes(O);
    ok(after.includes("/api/b") && idx.withdrawnMark(O, "/api/b") == null, `${label} withdraws nothing (${before.length} rows -> ${after.length}, /api/b ${after.includes("/api/b") ? "kept" : "dropped"})`);
  }
  // A whole read after a partial one still withdraws: the stamp survived it.
  const O = "https://keep-then-drop.example";
  serveManifest(O, manifest(O, ["/api/a", "/api/b"]));
  idx.__testSetBazaarTools(O, [registryRow(O, "/api/b")]);
  await read(O);
  serveManifest(O, manifest(O, ["/api/a"], { next: "x" }));
  await read(O);
  ok(routes(O).includes("/api/b"), "a read in part keeps the path");
  serveManifest(O, manifest(O, ["/api/a"]));
  await read(O);
  ok(!routes(O).includes("/api/b"), "the next whole read withdraws it");
  // A partial read still lifts a mark on a path it lists.
  serveManifest(O, manifest(O, ["/api/a", "/api/b"], { next: "x" }));
  await read(O);
  ok(routes(O).includes("/api/b") && idx.withdrawnMark(O, "/api/b") == null, "a read in part that lists the path again lifts its mark");
}

// ---- 5. unit: completeness ----------------------------------------------------
ok(idx.manifestReadComplete({ resources: [] }) && !idx.manifestReadComplete(null) && !idx.manifestReadComplete([]) && !idx.manifestReadComplete({ tools: new Array(1001).fill("x") }) && idx.manifestReadComplete({ tools: new Array(1000).fill("x") }),
  "manifestReadComplete reads the reader's cap exactly");

Date.now = realNow;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
