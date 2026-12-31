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
// Gaps closed: a failed manifest read carries the stamps forward, and a row
// stored before the stamp whose path the OpenAPI still lists is withdrawn on
// evidence (its manifest source tag, or the previous manifest's paths held in
// this process) and kept without it.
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
  { const e = cache.get(O); cache.set(O, { ...e, tools: e.tools.map((t) => { const c = { ...t }; delete c.manifestListed; return c; }) }); }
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
  // As a warm start holds it: a new entry object, so no held manifest paths.
  { const e = cache.get(Q); cache.set(Q, { ...e, tools: e.tools.map((t) => { const c = { ...t }; delete c.manifestListed; return c; }) }); }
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

// ---- 5. a path removed while the manifest could not be read -------------------
{
  const O = "https://withdraw-across-failure.example";
  serveManifest(O, manifest(O, ["/api/a", "/api/b"]));
  idx.__testSetBazaarTools(O, [registryRow(O, "/api/b"), registryRow(O, "/api/c")]);
  await read(O);
  docs.delete(`${O}/.well-known/x402`);
  await read(O);
  ok(same(routes(O), ["/api/b", "/api/c"]) && cache.get(O).discoveryPath !== "/.well-known/x402", `a failed manifest read falls back to the registry rows (${routes(O)})`);
  const marks = Object.fromEntries(cache.get(O).tools.map((t) => [t.route, t.manifestListed]));
  ok(marks["/api/b"] === true && marks["/api/c"] === undefined, `the fallback carries the manifest-listed stamp and adds none (${JSON.stringify(marks)})`);
  docs.set(`${O}/.well-known/x402`, { error: () => Object.assign(new Error(`Upstream returned HTTP 500 for ${O}`), { statusCode: 502, upstreamStatus: 500 }) });
  await read(O);
  ok(cache.get(O).tools.find((t) => t.route === "/api/b")?.manifestListed === true, "a second failed read in a row still carries it");
  ok(idx.withdrawnMark(O, "/api/b") == null, "and the failed reads withdraw nothing");
  serveManifest(O, manifest(O, ["/api/a"]));
  await read(O);
  ok(same(routes(O), ["/api/a", "/api/c"]), `the next whole read withdraws the path removed meanwhile; the registry-only path stays (${routes(O)})`);

  // CONTROL: the same failure and return with the path still listed keeps it.
  const P = "https://keep-across-failure.example";
  serveManifest(P, manifest(P, ["/api/a", "/api/b"]));
  idx.__testSetBazaarTools(P, [registryRow(P, "/api/b"), registryRow(P, "/api/c")]);
  await read(P);
  docs.delete(`${P}/.well-known/x402`);
  await read(P);
  serveManifest(P, manifest(P, ["/api/a", "/api/b"]));
  await read(P);
  ok(same(routes(P), ["/api/a", "/api/b", "/api/c"]) && idx.withdrawnMark(P, "/api/b") == null, `CONTROL: a path still listed after the failure stays (${routes(P)})`);
}

// ---- 6. legacy rows whose path the OpenAPI still lists ----------------------------
{
  // A stored entry with no stamps and no derivation memo: what a deploy's
  // warm start holds (the copy is a new entry object).
  const legacy = (o) => {
    const e = cache.get(o);
    cache.set(o, { ...e, tools: e.tools.map((t) => { const c = { ...t }; delete c.manifestListed; return c; }) });
  };
  const setup = async (o, manifestRoutes, api) => {
    serveManifest(o, manifest(o, manifestRoutes));
    serveOpenapi(o, openapi(api));
    idx.__testSetBazaarTools(o, [registryRow(o, "/api/b")]);
    await read(o);
  };
  // No evidence: kept.
  const N = "https://legacy-no-evidence.example";
  await setup(N, ["/api/a", "/api/b"], ["/api/a", "/api/b", "/api/d"]);
  legacy(N);
  serveManifest(N, manifest(N, ["/api/a"]));
  await read(N);
  ok(same(routes(N), ["/api/a", "/api/b", "/api/d"]), `a legacy row the OpenAPI still lists, with no evidence the manifest named it, is kept (${routes(N)})`);
  ok(cache.get(N).tools.find((t) => t.route === "/api/b")?.manifestListed === false, "and is stamped as the OpenAPI's from now on");

  // The row's source tag says it was read from the manifest: withdrawn.
  const T = "https://legacy-tagged.example";
  await setup(T, ["/api/a", "/api/b"], ["/api/a", "/api/b", "/api/d"]);
  legacy(T);
  cache.get(T).tools.find((t) => t.route === "/api/b").provenance = "manifest";
  serveManifest(T, manifest(T, ["/api/a"]));
  await read(T);
  ok(same(routes(T), ["/api/a", "/api/d"]), `a legacy row tagged as read from the manifest is withdrawn though the OpenAPI lists it; the OpenAPI-only /api/d stays (${routes(T)})`);

  // The previous derivation's manifest paths are held in this process: withdrawn.
  const H = "https://legacy-held.example";
  await setup(H, ["/api/a", "/api/b"], ["/api/a", "/api/b", "/api/d"]);
  for (const t of cache.get(H).tools) delete t.manifestListed; // the same entry object: its memo stands
  serveManifest(H, manifest(H, ["/api/a"]));
  await read(H);
  ok(same(routes(H), ["/api/a", "/api/d"]), `a legacy row on a path the held previous manifest listed is withdrawn though the OpenAPI lists it; /api/d stays (${routes(H)})`);

  // CONTROL: the held paths never named /api/d, the OpenAPI drops it, the
  // manifest never named it: the registry-free OpenAPI-only row simply leaves
  // with the OpenAPI and no mark is written for it.
  ok(idx.withdrawnMark(H, "/api/d") == null && idx.withdrawnMark(T, "/api/d") == null, "CONTROL: no OpenAPI-only path is ever marked withdrawn");
}

// ---- 7. unit: completeness ----------------------------------------------------
ok(idx.manifestReadComplete({ resources: [] }) && !idx.manifestReadComplete(null) && !idx.manifestReadComplete([]) && !idx.manifestReadComplete({ tools: new Array(1001).fill("x") }) && idx.manifestReadComplete({ tools: new Array(1000).fill("x") }),
  "manifestReadComplete reads the reader's cap exactly");

// ---- 8. unit: the per-origin withdrawn count and the cap's eviction order ----------
{
  idx._resetGoneRoutes();
  const W = "https://count-w.example", N = "https://count-none.example";
  const t0 = Date.now();
  idx.markRouteGone(W, "*", "/api/a", { kind: "withdrawn", at: t0 });
  idx.markRouteGone(W, "*", "/api/b", { kind: "withdrawn", at: t0 });
  idx.markRouteGone(W, "*", "/api/b", { kind: "withdrawn", at: t0 }); // a replace counts once
  idx.markRouteGone(N, "GET", "/api/x", { kind: "410", at: t0 });
  ok(idx._withdrawnCount(W) === 2 && idx._withdrawnCount(N) === 0, `add: the origin's count is its withdrawn marks (${idx._withdrawnCount(W)}, ${idx._withdrawnCount(N)})`);
  // An origin that holds no withdrawn mark reads no withdrawn lookup, for any row.
  const before = idx._withdrawnLookups();
  const rows = Array.from({ length: 500 }, (_, i) => ({ route: `/api/r${i}`, method: "GET", declared: true }));
  const n = idx.dropGoneRoutes(rows, N);
  ok(n === 0 && rows.length === 500 && idx._withdrawnLookups() === before, `an origin with no withdrawn mark: no lookup on any of its rows (${idx._withdrawnLookups() - before})`);
  // CONTROL: an origin that holds one is looked up, and its withdrawn row still leaves.
  const wrows = [{ route: "/api/a", method: "GET" }, { route: "/api/a?x=1", method: "POST" }, { route: "/api/c", method: "GET" }];
  idx.dropGoneRoutes(wrows, W);
  ok(idx._withdrawnLookups() > before && wrows.map((t) => t.route).join() === "/api/c", `CONTROL: an origin with withdrawn marks is looked up and its withdrawn rows leave (${wrows.map((t) => t.route)})`);
  // A re-registration keeps the withdrawn marks and their count; the 410 leaves.
  idx.clearGoneMarks(W); idx.clearGoneMarks(N);
  ok(idx._withdrawnCount(W) === 2 && idx.goneMark(N, "GET", "/api/x") == null, "clear: a re-registration leaves the withdrawn count as it was");
  // Expiry: the gone marks' clock removes a 410, never a withdrawn mark.
  idx.markRouteGone(W, "GET", "/api/z", { kind: "410", at: t0 });
  ok(idx.goneMark(W, "GET", "/api/z", t0 + idx.GONE_ROUTE_TTL_MS + 1) == null && idx._withdrawnCount(W) === 2 && idx.withdrawnMark(W, "/api/a") != null, "expire: a lapsed 410 leaves; the withdrawn count stands");
  // The cap: fill it with withdrawn marks first, then expiring ones; every
  // later mark evicts the oldest EXPIRING mark, never a withdrawn one.
  idx._resetGoneRoutes();
  ok(idx._withdrawnCount(W) === 0, "reset: the count is cleared with the marks");
  const { max } = idx._goneMarksSize();
  const C = "https://cap.example";
  const keepW = 1000;
  for (let i = 0; i < keepW; i++) idx._setGoneMarkForTest(C, "*", `/w${i}`, t0, "withdrawn");
  for (let i = 0; i < max - keepW; i++) idx._setGoneMarkForTest(C, "GET", `/m${i}`, t0, i % 2 ? "miss" : "410");
  ok(idx._goneMarksSize().size === max && idx._withdrawnCount(C) === keepW, `the cap is full (${idx._goneMarksSize().size} of ${max})`);
  for (let i = 0; i < 1500; i++) idx._setGoneMarkForTest(C, "GET", `/late${i}`, t0, "410");
  idx.markRouteGone(C, "GET", "/last", { kind: "pending", at: t0 }); // the saving path evicts the same way
  let survived = 0;
  for (let i = 0; i < keepW; i++) if (idx.withdrawnMark(C, `/w${i}`)) survived++;
  ok(survived === keepW && idx._withdrawnCount(C) === keepW, `evict: every withdrawn mark survives the cap (${survived} of ${keepW})`);
  ok(idx.goneMark(C, "GET", "/m0") == null && idx.goneMark(C, "GET", "/m1500") == null && idx.goneMark(C, "GET", "/m1501") != null && idx.goneMark(C, "GET", "/last") != null, "evict: the oldest expiring marks leave first, oldest first");
  ok(idx._goneMarksSize().size === max, `evict: the cap holds (${idx._goneMarksSize().size})`);
  // With only withdrawn marks held, the oldest withdrawn mark is what the cap evicts.
  idx._resetGoneRoutes();
  const per = idx.GONE_WITHDRAWN_PER_PARTY_MAX, total = idx.GONE_WITHDRAWN_TOTAL_MAX;
  const { SELLER_TOOL_CAP } = await import("../src/seller-tool-cap.js");
  ok(total === Math.floor(max / 2) && per >= 1 && per <= SELLER_TOOL_CAP && per <= Math.floor(max / 10), `withdrawn marks stop at half the store (${total} of ${max}), and at ${per} per party (the per-seller tool cap and a tenth of the store)`);
  // Party = registrable domain: subdomains and ports of one domain are one party.
  for (let i = 0; i < 3; i++) idx._setGoneMarkForTest(`https://s${i}.one.example:${8000 + i}`, "*", `/p${i}`, t0, "withdrawn");
  ok(idx._withdrawnPartyCount("https://one.example") === 3 && idx._withdrawnPartyCount("https://other.example") === 0, "origins on one registrable domain (any subdomain or port) are one party");
  idx._resetGoneRoutes();
  // One party floods from many origins on its own domain: it keeps its
  // newest marks at the per-party bound; nothing is refused.
  const V2 = "https://victim2.example";
  for (let i = 0; i < 50; i++) idx._setGoneMarkForTest(V2, "GET", `/v${i}`, t0, "410");
  for (let o = 0; o < 10; o++) for (let i = 0; i < per; i++) idx._setGoneMarkForTest(`https://a${o}.flood.example`, "*", `/w${i}`, t0, "withdrawn");
  let alive = 0;
  for (let i = 0; i < 50; i++) if (idx.goneMark(V2, "GET", `/v${i}`, t0 + 1)) alive++;
  ok(idx._withdrawnPartyCount("https://flood.example") === per && idx.withdrawnMark("https://a9.flood.example", `/w${per - 1}`) != null && idx.withdrawnMark("https://a0.flood.example", "/w0") == null && alive === 50,
    `10 origins of one party hold ${idx._withdrawnPartyCount("https://flood.example")} withdrawn marks, its newest; another seller's 410 marks all survive (${alive} of 50)`);
  // A victim's withdrawal of 3 is still marked, 3 of 3.
  const VW = "https://honest.example";
  for (let i = 0; i < 3; i++) idx._setGoneMarkForTest(VW, "*", `/gone${i}`, t0, "withdrawn");
  ok([0, 1, 2].every((i) => idx.withdrawnMark(VW, `/gone${i}`) != null), "an honest seller's withdrawal of 3 is marked 3 of 3 beside the flood");
  idx._resetGoneRoutes();
  // Many parties fill the store's withdrawn half: a new withdrawal still
  // lands, and the party holding the most gives up its oldest mark.
  for (let i = 0; i < 50; i++) idx._setGoneMarkForTest(V2, "GET", `/v${i}`, t0, "410");
  const parties = Math.ceil(total / per) + 2;
  for (let o = 0; o < parties; o++) for (let i = 0; i < per; i++) idx._setGoneMarkForTest(`https://p${o}.example`, "*", `/w${i}`, t0, "withdrawn");
  let held = 0;
  for (let o = 0; o < parties; o++) held += idx._withdrawnPartyCount(`https://p${o}.example`);
  for (let i = 0; i < 3; i++) idx._setGoneMarkForTest(VW, "*", `/gone${i}`, t0, "withdrawn");
  let held2 = 0;
  for (let o = 0; o < parties; o++) held2 += idx._withdrawnPartyCount(`https://p${o}.example`);
  alive = 0;
  for (let i = 0; i < 50; i++) if (idx.goneMark(V2, "GET", `/v${i}`, t0 + 1)) alive++;
  ok(held === total && [0, 1, 2].every((i) => idx.withdrawnMark(VW, `/gone${i}`) != null) && held2 === total - 3 && alive === 50,
    `${parties} parties fill the withdrawn half (${held}); an honest withdrawal of 3 is still marked 3 of 3, the largest parties giving up their oldest; other sellers' 410 marks survive (${alive} of 50)`);
  // The other half is the expiring marks': filling it evicts expiring marks
  // oldest first, never a withdrawn one.
  for (let i = 0; i < max - total; i++) idx._setGoneMarkForTest("https://busy.example", "GET", `/m${i}`, t0, "410");
  ok(idx._goneMarksSize().size === max && idx.withdrawnMark(VW, "/gone0") != null && idx.goneMark(V2, "GET", "/v0", t0 + 1) == null, "evict: with the store full the oldest expiring marks leave first and the withdrawn half stays");
  idx._resetGoneRoutes();
  const F = "https://flood2.example";
  for (let i = 0; i < per; i++) idx._setGoneMarkForTest(F, "*", `/f${i}`, t0, "withdrawn");
  idx._setGoneMarkForTest(F, "*", "/f0", t0 + 5, "withdrawn");
  ok(idx._withdrawnPartyCount(F) === per && idx.withdrawnMark(F, "/f0")?.at === t0 + 5, "control: a full party's existing withdrawn mark is replaced in place");
  idx._setGoneMarkForTest(F, "GET", "/f-410", t0, "410");
  ok(idx.goneMark(F, "GET", "/f-410", t0 + 1) != null, "control: a full party still takes an expiring mark");
  // A merge-time load that turns a 410 key into a withdrawn mark takes the
  // same capped path: the full party gives up its oldest, never grows past.
  idx._setGoneMarkForTest(F, "*", "/turned", t0, "410");
  idx._applyGoneRoutesForTest({ [`${F} * /turned`]: { at: t0 + 9, kind: "withdrawn" } });
  ok(idx._withdrawnPartyCount(F) === per && idx.withdrawnMark(F, "/turned") != null, `a merged 410 key turned withdrawn keeps the party at its bound (${idx._withdrawnPartyCount(F)} of ${per})`);
  idx._resetGoneRoutes();
  // Tenants of a shared host the suffix list does not name are one party,
  // yet one never evicts another's marks: a party at its bound takes room
  // from the adding origin's own oldest first.
  for (const host of ["loca.lt", "ngrok.io", "vercel.app"]) {
    const Hn = `https://honest.${host}`, At = `https://evil.${host}`;
    for (let i = 0; i < 50; i++) idx._setGoneMarkForTest(Hn, "*", `/h${i}`, t0, "withdrawn");
    for (let i = 0; i < per; i++) idx._setGoneMarkForTest(At, "*", `/a${i}`, t0, "withdrawn");
    let kept = 0;
    for (let i = 0; i < 50; i++) if (idx.withdrawnMark(Hn, `/h${i}`)) kept++;
    ok(kept === 50, `${host}: one tenant withdrawing ${per} routes leaves another tenant's withdrawn marks alone (${kept} of 50)`);
    idx._resetGoneRoutes();
  }
  {
    const Hn = "https://honest-shop.example", At = "https://evil-shop.example";
    for (let i = 0; i < 50; i++) idx._setGoneMarkForTest(Hn, "*", `/h${i}`, t0, "withdrawn");
    for (let i = 0; i < per; i++) idx._setGoneMarkForTest(At, "*", `/a${i}`, t0, "withdrawn");
    let kept = 0;
    for (let i = 0; i < 50; i++) if (idx.withdrawnMark(Hn, `/h${i}`)) kept++;
    ok(kept === 50, `control: separate domains keep their own marks (${kept} of 50)`);
    idx._resetGoneRoutes();
  }
  // At the store's withdrawn total, the party holding the most gives up its
  // oldest mark: parties of unequal size, the largest one's oldest leaves.
  {
    const sizes = [per, per - 1, per - 2, per - 3, per - 4];
    sizes.forEach((n, j) => { for (let i = 0; i < n; i++) idx._setGoneMarkForTest(`https://u${j}.example`, "*", `/m${i}`, t0, "withdrawn"); });
    const filler = total - sizes.reduce((a, b) => a + b, 0);
    for (let i = 0; i < filler; i++) idx._setGoneMarkForTest(`https://small${i}.example`, "*", "/x", t0, "withdrawn");
    const before = sizes.map((_, j) => idx._withdrawnPartyCount(`https://u${j}.example`));
    idx._setGoneMarkForTest("https://newcomer.example", "*", "/n", t0, "withdrawn");
    const after = sizes.map((_, j) => idx._withdrawnPartyCount(`https://u${j}.example`));
    ok(after[0] === before[0] - 1 && idx.withdrawnMark("https://u0.example", "/m0") == null && after.slice(1).every((n, j) => n === before[j + 1]) && idx.withdrawnMark("https://newcomer.example", "/n") != null,
      `with the total full the largest party (${before[0]}) gives up its oldest mark, and no smaller party does (${after.join(", ")})`);
    idx._resetGoneRoutes();
  }
  // The biggest holder is found without a walk over every party: with the
  // withdrawn half full across one-mark parties, a 5000-route manifest
  // withdrawal's longest step stays under 50 ms of this thread's time.
  {
    const { oursMs, OURS_READING } = await import("./lib/ours-clock.js");
    for (let i = 0; i < total; i++) idx._setGoneMarkForTest(`https://p${i}.example`, "*", "/r", t0, "withdrawn");
    const O = "https://big-seller.example";
    const rows = Array.from({ length: 5000 }, (_, i) => ({ route: `${O}/w${i}`, method: "GET", manifestListed: true }));
    const gen = idx.manifestWithdrawalSteps(O, { tools: rows }, [{ route: `${O}/keep` }], null, { withdraw: true, current: rows });
    let longest = 0, all = 0, res;
    for (;;) { const t = oursMs(); const r = gen.next(); const d = oursMs() - t; all += d; if (d > longest) longest = d; if (r.done) { res = r.value; break; } }
    ok(res?.withdrawn === 5000 && longest < 50, `a 5000-route withdrawal against ${total} parties: longest step ${longest.toFixed(1)} ms (${OURS_READING}), under 50`);
    // The whole run costs about what the same withdrawal costs in a store
    // with nothing to evict: no work grows with the number of parties.
    idx._resetGoneRoutes();
    const O2 = "https://big-seller2.example";
    const rows2 = rows.map((r) => ({ ...r, route: r.route.replace(O, O2) }));
    const g2 = idx.manifestWithdrawalSteps(O2, { tools: rows2 }, [{ route: `${O2}/keep` }], null, { withdraw: true, current: rows2 });
    let base = 0;
    for (;;) { const t = oursMs(); const r = g2.next(); base += oursMs() - t; if (r.done) break; }
    ok(all < 4 * base + 40, `the full store's withdrawal costs ${all.toFixed(1)} ms against ${base.toFixed(1)} ms with nothing to evict (no walk over the parties)`);
    idx._resetGoneRoutes();
  }
}

// The per-origin change counts behind withdrawnChanges are bounded: past the
// bound they start over under a new generation, so no value handed out before
// can read as unchanged afterwards, and the map never holds every origin ever marked.
{
  const marks = idx.__testNewGoneMarks(), MAX = idx.WITHDRAWN_CHANGES_MAX, key = (i) => `https://bound${i}.example GET /a`;
  ok(Number.isInteger(MAX) && MAX >= 1000, `the change counts have a bound (${MAX})`);
  marks.set(key(0), { kind: "withdrawn" }); marks.set(key(1), { kind: "withdrawn" });
  const first = marks.withdrawnChanges("https://bound0.example"), other = marks.withdrawnChanges("https://bound1.example");
  marks.set("https://bound1.example GET /b", { kind: "withdrawn" });
  ok(marks.withdrawnChanges("https://bound0.example") === first && marks.withdrawnChanges("https://bound1.example") !== other, "control: under the bound an origin's value stands while another origin's marks change, and moves with its own");
  let most = 0;
  for (let i = 2; i < (MAX || 0) + 50; i++) { marks.set(key(i), { kind: "withdrawn" }); marks.delete(key(i)); most = Math.max(most, marks.withdrawnChangesByOrigin.size); }
  ok(most <= MAX && marks.withdrawnChangesByOrigin.size < 100, `marks set and removed on ${MAX + 48} origins never hold more than the bound of counts (${most}; ${marks.withdrawnChangesByOrigin.size} after starting over)`);
  ok(marks.withdrawnChanges("https://bound0.example") !== first && marks.originCount("https://bound0.example") === 1 && marks.has(key(0)), "after starting over, a value handed out before no longer reads as unchanged, and the marks themselves are untouched");
}

Date.now = realNow;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
