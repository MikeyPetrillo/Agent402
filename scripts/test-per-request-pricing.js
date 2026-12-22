#!/usr/bin/env node
// A route the seller prices per request is listed as such. The seller's own
// manifest entry carries `accepts: []` (no fixed price) and each request's 402
// names its own amount; the index lists the route with `pricing: "per-request"`,
// `price` = the latest live quote and `priceObservedAt` = when it was read, on
// the seller view (?seller=), the route rows, the directory rows and the
// directory page, with the route-execute tier marked the same way.
//
// Real crawls through the crawl and probe seams (no network): a stub seller
// whose manifest lists a per-request POST (its 402 quotes 0.01 USDC), a fixed
// GET (0.003) and an entry that writes `accepts: []` beside a price of its own;
// a second seller with no manifest entry at all (OpenAPI only).
//
// Controls: the fixed route and the OpenAPI-only seller carry no new field, and
// their whole served answers are byte for byte what a copy of the module tree
// with the rule and its projection removed serves (the copy runs this file
// with PER_REQUEST_CHILD=1 and prints its answers).
//
//   node scripts/test-per-request-pricing.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.X402_INDEX_CRAWL = "off";
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join, dirname } = await import("node:path");
const { fileURLToPath } = await import("node:url");
const { execFileSync } = await import("node:child_process");
const TMP = mkdtempSync(join(tmpdir(), "per-request-pricing-"));
process.env.REMOVED_ORIGINS_FILE = join(TMP, "removed-origins.json");
process.env.INDEX_CACHE_FILE = join(TMP, "x402-index-cache.json");
const idx = await import("../src/x402-index.js");
const { __setCrawlFetchForTest, __setProbeFetchForTest, __crawlSellerForTest, __resetRobotsCacheForTest, _cacheForTests,
  sellerDetail, routeQuery, allIndexedTools, normaliseManifestTools, declaredPriceRangeOf, _resetFlatCacheForTest, _resetIndexRowsForTest } = idx;
const { indexToolsPage } = await import("../src/index-tools-page.js");

const CHILD = process.env.PER_REQUEST_CHILD === "1";
let pass = 0, fail = 0;
const say = (line) => process.stdout.write(`${line}\n`);
const ok = (c, m) => { if (c) { pass++; say(`ok - ${m}`); } else { fail++; say(`FAIL - ${m}`); } };

const A = "https://per-request-seller.example";
const B = "https://plain-seller.example";
const PAY_TO = "0x" + "c3".repeat(20);
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const accept = (amount) => ({ scheme: "exact", network: "eip155:8453", amount: String(amount), asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } });
// What each route's 402 quotes, in USDC base units (6 decimals).
const QUOTES = { [`${A} POST /v1/task`]: 10000, [`${A} GET /v1/fixed`]: 3000, [`${A} POST /v1/declared`]: 20000, [`${B} GET /v1/plain`]: 3000 };
const hits = new Map();
__setProbeFetchForTest(async (url, opts = {}) => {
  const u = new URL(url);
  const method = String(opts.method || "GET").toUpperCase();
  const k = `${u.origin} ${method} ${u.pathname}`;
  hits.set(k, (hits.get(k) || 0) + 1);
  const amount = QUOTES[k];
  if (amount == null) return new Response(JSON.stringify({ error: "no" }), { status: u.pathname.startsWith("/v1/") ? 405 : 404, headers: { "content-type": "application/json" } });
  const header = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [accept(amount)] })).toString("base64");
  return new Response("{}", { status: 402, headers: { "content-type": "application/json", "payment-required": header } });
});
const MANIFEST_A = { x402Version: 2, name: "Per request seller", resources: [
  { resource: `${A}/v1/task`, method: "POST", description: "Runs a task; POST it for a live quote.", accepts: [] },
  { resource: `${A}/v1/fixed`, method: "GET", description: "A fixed price read.", accepts: [accept(3000)] },
  { resource: `${A}/v1/declared`, method: "POST", description: "Empty accepts beside a written price.", accepts: [], price: "$0.02" },
] };
const OPENAPI_B = { openapi: "3.1.0", info: { title: "plain", version: "1" }, paths: {
  "/v1/plain": { get: { summary: "A plain paid read.", "x-payment-required": true, responses: { 200: { description: "ok" } } } },
} };
const served = new Map([[`${A}/.well-known/x402`, MANIFEST_A], [`${B}/openapi.json`, OPENAPI_B]]);
__setCrawlFetchForTest(async (url) => {
  if (url.endsWith("/robots.txt")) return { html: "User-agent: *\nAllow: /\n", finalUrl: url, validators: null };
  const hit = served.get(url);
  if (!hit) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422 });
  return { html: JSON.stringify(hit), finalUrl: url, validators: null };
});
const silence = { log: console.log, warn: console.warn, info: console.info };
const crawl = async (origin) => {
  for (const k of Object.keys(silence)) console[k] = () => {};
  try { __resetRobotsCacheForTest(); await __crawlSellerForTest(origin); } finally { for (const k of Object.keys(silence)) console[k] = silence[k]; }
  return _cacheForTests().get(origin);
};
const CTX = { baseUrl: "https://agent402.test", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "" };

await crawl(A);
await crawl(B);
const detailA = sellerDetail(A), detailB = sellerDetail(B);
const dRow = (d, route) => d?.tools?.find((t) => t.route === route);
const routeRows = routeQuery({ query: "task fixed read plain", top: 20, include: "external", ...CTX }).results;
const rRow = (origin, route) => routeRows.find((r) => r.seller === origin && r.route === route);
const flat = allIndexedTools({ ourTools: [], excludeOrigin: "https://agent402.test", limit: 50 }).results;
const fRow = (origin, route) => flat.find((r) => r.seller === origin && r.route === route);

// The control answers: every served row of the fixed routes, and the whole seller view of B.
const controls = {
  detailFixed: dRow(detailA, "/v1/fixed"),
  detailDeclared: dRow(detailA, "/v1/declared"),
  detailB,
  routeFixed: rRow(A, "/v1/fixed"),
  routePlain: rRow(B, "/v1/plain"),
  flatFixed: fRow(A, "/v1/fixed"),
  flatPlain: fRow(B, "/v1/plain"),
};
// Time and run-specific values are not the subject: blanked on both sides.
// That is the clock's readings (epoch ms, ISO dates) and a measured duration
// (`ms`, how long the paywall probe's answer took): a loaded host reads 1 ms
// where an idle one reads 0, so a duration is masked to its type, a number.
const normalized = (v) => JSON.stringify(v, (k, x) => (k === "ms" && typeof x === "number" ? "<duration>" : typeof x === "number" && x > 1e12 && x < 1e14 ? "<ms>" : x))
  .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<iso>");
if (CHILD) { process.stdout.write(`CONTROLS ${normalized(controls)}\n`); rmSync(TMP, { recursive: true, force: true }); process.exit(0); }

// --------------------------------------------------------------- the rule
{
  const rows = normaliseManifestTools(MANIFEST_A, A);
  const by = (route) => rows.find((t) => t.route === route);
  ok(by("/v1/task")?.pricing === "per-request" && by("/v1/task")?.price == null, `the empty-accepts entry is marked per request with no fixed price (${by("/v1/task")?.pricing}, ${by("/v1/task")?.price})`);
  ok(!("pricing" in (by("/v1/fixed") || {})), "an entry with its own accepts is not marked");
  ok(!("pricing" in (by("/v1/declared") || {})) && by("/v1/declared")?.price === "$0.02", "empty accepts beside a written price is not marked (the entry names its price)");
  const blockPriced = normaliseManifestTools({ resources: [{ resource: `${A}/v1/x`, method: "POST", accepts: [], payment: { network: "base", amount: "0.01" } }] }, A);
  ok(!("pricing" in (blockPriced[0] || {})), "empty accepts beside a payment block that names an amount is not marked");
  const serviceWide = normaliseManifestTools({ payment: accept(5000), resources: [{ resource: `${A}/v1/x`, method: "POST", accepts: [] }] }, A);
  ok(serviceWide[0] && !("pricing" in serviceWide[0]) && serviceWide[0].price != null, `a row that reads a price from the service-wide terms is not marked (${serviceWide[0]?.price})`);
  const absent = normaliseManifestTools({ resources: [{ resource: `${A}/v1/x`, method: "POST" }] }, A);
  ok(absent[0] && !("pricing" in absent[0]), "an entry with no accepts key at all is not marked");
}

// --------------------------------------------------------------- the per-request route
{
  const raw = _cacheForTests().get(A).tools.find((t) => t.route === "/v1/task");
  ok(raw?.pricing === "per-request" && raw?.quoteSource === "live-402" && raw?.price === 0.01, `the crawl keeps the mark and the live quote on the row (${raw?.pricing}, ${raw?.quoteSource}, ${raw?.price})`);
  ok((hits.get(`${A} POST /v1/task`) || 0) >= 1, "the quote came from the route's own 402");
  const d = dRow(detailA, "/v1/task");
  ok(d?.pricing === "per-request", `?seller= row: pricing per-request (${d?.pricing})`);
  ok(d?.price === 0.01 && d?.priceKnown === true, `?seller= row: price is the latest live quote, 0.01 (${d?.price})`);
  ok(typeof d?.priceObservedAt === "string" && d.priceObservedAt === new Date(raw.quoteObservedAt).toISOString(), `?seller= row: priceObservedAt is the quote's time (${d?.priceObservedAt})`);
  ok(d?.executeVia?.pricing === "per-request" && d?.executeVia?.underlyingPriceUsd === 0.01, `?seller= row: the route-execute tier is marked per request on the latest quote (${JSON.stringify(d?.executeVia)})`);
  ok(typeof detailA.pricingLegend === "string" && /per-request/.test(detailA.pricingLegend) && /priceObservedAt/.test(detailA.pricingLegend), "the seller view's legend says what per-request means");
  const r = rRow(A, "/v1/task");
  ok(r?.pricing === "per-request" && r?.price === 0.01 && r?.priceObservedAt === d.priceObservedAt, `route row: pricing per-request at the latest quote (${r?.pricing}, ${r?.price}, ${r?.priceObservedAt})`);
  ok(r?.executeVia === undefined || r.executeVia.pricing === "per-request", "route row: an execute tier, when present, is marked per request");
  const f = fRow(A, "/v1/task");
  ok(f?.pricing === "per-request" && f?.priceUsd === 0.01 && f?.priceObservedAt === d.priceObservedAt, `directory row: pricing per-request at the latest quote (${f?.pricing}, ${f?.priceUsd})`);
  const page = indexToolsPage("https://agent402.test", { results: [f, fRow(A, "/v1/fixed")], total: 2, ours: 0, offset: 0, limit: 50 }, [], {});
  ok((page.match(/quoted per request/g) || []).length === 1, "directory page: the per-request row alone reads quoted per request");
}

// --------------------------------------------------------------- the range the seller's own OpenAPI declares
{
  const op = (price) => ({ "x-payment-info": { price } });
  const D = { mode: "dynamic", currency: "USD" };
  ok(JSON.stringify(declaredPriceRangeOf(op({ ...D, min: "0.300000", max: "2.750000" }))) === "[300000,2750000]", "a dynamic dollar range is read, in micro-dollars");
  const refused = { fixed: { mode: "fixed", currency: "USD", amount: "0.3" }, "another currency": { ...D, currency: "EUR", min: "1", max: "2" }, "no currency": { mode: "dynamic", min: "1", max: "2" }, "max under min": { ...D, min: "2", max: "1" }, "no max": { ...D, min: "1" }, "a zero min": { ...D, min: "0", max: "1" }, "not a number": { ...D, min: "1", max: "lots" }, "past the dollar ceiling": { ...D, min: "1", max: "5000000" }, "a list": { ...D, min: ["1"], max: ["2"] } };
  for (const [why, price] of Object.entries(refused)) ok(declaredPriceRangeOf(op(price)) === null, `no range is read from ${why}`);
  ok([null, {}, { "x-payment-info": null }, { "x-payment-info": "x" }].every((o) => declaredPriceRangeOf(o) === null), "an operation with no payment object has no range");
  const C = "https://range-seller.example";
  QUOTES[`${C} POST /v1/batch`] = 300000; QUOTES[`${C} POST /v1/one`] = 300000;
  served.set(`${C}/.well-known/x402`, { x402Version: 2, name: "Range", resources: [{ resource: `${C}/v1/batch`, method: "POST", accepts: [] }, { resource: `${C}/v1/one`, method: "POST", accepts: [accept(300000)] }, { resource: `${C}/v1/backtest`, method: "POST", price: "$0.02", accepts: [accept(20000)] }] });
  served.set(`${C}/openapi.json`, { openapi: "3.1.0", info: { title: "r", version: "1" }, paths: {
    "/v1/batch": { post: { summary: "Batch", "x-payment-info": { price: { ...D, min: "0.300000", max: "2.750000" }, protocols: [{ x402: {} }] }, responses: { 200: { description: "ok" } } } },
    "/v1/backtest": { post: { summary: "Backtest", "x-payment-info": { price: { ...D, min: "0.02", max: "14.62" }, protocols: [{ x402: {} }] }, responses: { 200: { description: "ok" } } } },
    "/v1/one": { post: { summary: "One", "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.300000" }, protocols: [{ x402: {} }] }, responses: { 200: { description: "ok" } } } },
  } });
  await crawl(C);
  const d = sellerDetail(C), batch = dRow(d, "/v1/batch"), one = dRow(d, "/v1/one");
  ok(batch?.pricing === "per-request" && JSON.stringify(batch?.declaredPriceRangeUsd) === '{"min":0.3,"max":2.75}', `?seller= row: the declared range beside the latest quote (${JSON.stringify(batch?.declaredPriceRangeUsd)})`);
  ok(one && !("declaredPriceRangeUsd" in one), "a fixed-price route carries no range");
  const back = dRow(d, "/v1/backtest");
  ok(back && JSON.stringify(back.declaredPriceRangeUsd) === '{"min":0.02,"max":14.62}' && !("priceObservedAt" in back), `a route listed at its lowest price carries the range its seller declares (${JSON.stringify([back?.price, back?.pricing, back?.declaredPriceRangeUsd])})`);
  ok(/declaredPriceRangeUsd/.test(d.pricingLegend), "the legend says what the range is");
  _resetFlatCacheForTest(); _resetIndexRowsForTest();
  const f = allIndexedTools({ ourTools: [], excludeOrigin: "https://agent402.test", limit: 50 }).results.find((r) => r.seller === C && r.route === "/v1/batch");
  ok(f?.declaredPriceRangeUsd?.max === 2.75, "directory row: the same range");
  const page = indexToolsPage("https://agent402.test", { results: [f], total: 1, ours: 0, offset: 0, limit: 50 }, [], {});
  ok(/quoted per request, up to \$2\.75/.test(page), "directory page: quoted per request, up to the declared maximum");
  const fb = allIndexedTools({ ourTools: [], excludeOrigin: "https://agent402.test", limit: 50 }).results.find((r) => r.seller === C && r.route === "/v1/backtest");
  ok(/up to \$14\.62/.test(indexToolsPage("https://agent402.test", { results: [fb], total: 1, ours: 0, offset: 0, limit: 50 }, [], {})), "directory page: a price that depends on the request shows its declared maximum");
}

// --------------------------------------------------------------- a later quote replaces it
{
  for (const t of _cacheForTests().get(A).tools) if (t.route === "/v1/task") { t.quoteObservedAt = Date.now() - 9 * 86_400_000; t.unpaidAskedAt = Date.now() - 9 * 86_400_000; t.networksVerifiedAt = Date.now() - 9 * 86_400_000; }
  QUOTES[`${A} POST /v1/task`] = 12000;
  const before = hits.get(`${A} POST /v1/task`) || 0;
  await crawl(A);
  const d = dRow(sellerDetail(A), "/v1/task");
  ok((hits.get(`${A} POST /v1/task`) || 0) > before, "a stale quote is read again");
  ok(d?.pricing === "per-request" && d?.price === 0.012 && Date.now() - Date.parse(d?.priceObservedAt) < 60_000, `the newer quote is the price, at its own time (${d?.price}, ${d?.priceObservedAt})`);
}

// --------------------------------------------------------------- controls
{
  for (const [name, v] of Object.entries(controls)) {
    ok(v != null, `control ${name} is served`);
    const text = JSON.stringify(v ?? {});
    ok(!/"pricing"|"priceObservedAt"|"pricingLegend"/.test(text), `control ${name} carries no per-request field`);
  }
  ok(controls.detailFixed?.price === "$0.003" && controls.detailFixed?.executeVia && !("pricing" in controls.detailFixed.executeVia), `the fixed route keeps its price and a plain execute tier (${controls.detailFixed?.price}, ${JSON.stringify(controls.detailFixed?.executeVia)})`);
  // Byte for byte: a copy of the tree with the rule and its projection taken
  // out serves the same control answers.
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { copyModuleTree } = await import("./lib/tree-copy.js");
  const copy = copyModuleTree(root, join(TMP, "tree"));
  const file = join(copy, "src", "x402-index.js");
  let src = readFileSync(file, "utf8");
  const cuts = [
    ["export function entryDeclaresPerRequest(raw) {", "export function entryDeclaresPerRequest(raw) { return false;"],
    ["...(isObservedFree(t) ? { freeObserved: true } : {}), ...perRequestProjection(t) };", "...(isObservedFree(t) ? { freeObserved: true } : {}) };"],
    ["return isPricedPerRequest(t) ? { ...hint, pricing: PRICING_PER_REQUEST } : hint;", "return hint;"],
    ["if (detail.tools.some((t) => t.pricing === PRICING_PER_REQUEST || t.declaredPriceRangeUsd)) detail.pricingLegend = PER_REQUEST_LEGEND;", ""],
  ];
  for (const [from, to] of cuts) {
    ok(src.includes(from), `the copy's cut applies: ${from.slice(0, 60)}`);
    src = src.replace(from, to);
  }
  writeFileSync(file, src);
  let out = "";
  try {
    out = execFileSync(process.execPath, [join(copy, "scripts", "test-per-request-pricing.js")], { env: { ...process.env, PER_REQUEST_CHILD: "1" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (e) { out = String(e.stdout || ""); say(String(e.stderr || "").slice(0, 2000)); }
  const line = out.split("\n").find((l) => l.startsWith("CONTROLS "));
  ok(Boolean(line), "the copy without the rule served its control answers");
  const theirs = line ? line.slice("CONTROLS ".length) : "";
  const ours = normalized(controls);
  ok(theirs === ours, `the control answers are byte for byte the copy's (${ours.length} and ${theirs.length} bytes)`);
  if (theirs !== ours) {
    let i = 0; while (i < ours.length && ours[i] === theirs[i]) i++;
    say(`  first difference at ${i}: ours ${ours.slice(i - 80, i + 80)}\n  theirs ${theirs.slice(i - 80, i + 80)}`);
  }
  rmSync(TMP, { recursive: true, force: true });
}

say(`test-per-request-pricing: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
