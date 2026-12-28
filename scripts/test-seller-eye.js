#!/usr/bin/env node
// The seller's-eye check (src/seller-eye.js): a seller's record as the seller
// is served it, against what the crawl already holds of the seller's own
// documents, with no request to any seller.
//
// What is pinned:
//   * THE PAST REPORTS. Each fixture is a seller report from the last two
//     months, its documents written into the REAL crawl (crawlSeller, through
//     the crawl and probe seams, offline). For each, the record the seller was
//     served at the time (the row the report describes) fails the check under
//     the named rule, and the record today's code serves from the same
//     documents passes it:
//       #1642  a route listed on a testnet only; the manifest names Base     network-missing
//       #1966  the OpenAPI operation's documentation link dropped             docs-dropped
//       #2055  settled history read at a wallet the scan never covered        verdict-payto-unmeasured
//       11-29  a declared price missing from the row                          price-differs
//       11-29  a per-request route shown at a fixed price                     pricing-per-request
//       12-05  probe_malformed without the seller's example; recheck measured paywall-example-unsent,
//                                                                             recheck-measured-without-verdict
//       12-07  a route the seller withdrew still listed                       route-withdrawn-listed, declared-unbacked
//       12-08  the free GET carrying the POST's price                         price-borrowed
//       #2152  a template route listed again under its escaped path           route-escaped-template, route-duplicate
//       #2058  (a further report) a /[object Object] route                    route-malformed, text-garbage
//     Two reports of the eleven are not provable from stored documents and are
//     not claimed: #1952 (a cross-host 308 the crawler did not follow: the old
//     crawl stored no document to compare) and 11-30 (a route classified into
//     an excluded category: that needs a labeled corpus, not the seller's
//     documents).
//   * CONTROLS: a live 402 price newer than the document, a capped or
//     truncated record, a gone mark, a concrete route under a declared
//     template, a seller with no stored document, a measured payTo mismatch,
//     an equal MPP offer list: none is flagged.
//   * THE PASS: slices of the shared turn (a 600-row seller read a part per
//     turn, no slice over its bound by much), the CPU budget stops a run and
//     the next resumes after it, the word reads attention only on two checks
//     of one seller in a row, a muted rule is counted and not paged, the
//     public status is one word, the legend names the field and its words.
// Offline: no network, no server.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { serverSource } from "./lib/server-source.js";
import { maxOf } from "./lib/spread-safe.js";
import { oursMs } from "./lib/ours-clock.js";
Object.assign(process.env, ownStoreEnv("seller-eye"));
process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
process.env.ROUTE_PROBE_MIN_INTERVAL_DAYS = "off";
process.env.X402_PAYWALL_PROBES_PER_CYCLE = "1";
process.env.X402_PAYWALL_RECHECKS_PER_CYCLE = "2";
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.REMOVED_ORIGINS_FILE = join(mkdtempSync(join(tmpdir(), "seller-eye-")), "removed-origins.json");
}
const idx = await import("../src/x402-index.js");
const eye = await import("../src/seller-eye.js");
const { dispatchEligibility } = await import("../src/dispatch-eligibility.js");
const { priceUsdOf } = await import("../src/price-usd.js");
const legend = await import("../src/gateway-status-legend.js");
await idx.loadGoneRoutes();
const { checkSellerView, checkMppSeller, createSellerEye, SELLER_EYE_RULES } = eye;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const rules = (found) => [...new Set(found.map((f) => f.rule))].sort();
const has = (found, rule) => found.some((f) => f.rule === rule);

// ---------------------------------------------------------------- the crawl, offline
const docs = new Map();
const noValidator = new Set(); // hosts that send no validator: the entry keeps no manifest
idx.__setCrawlFetchForTest(async (url) => {
  if (url.endsWith("/robots.txt")) return { html: "User-agent: *\nAllow: /\n", finalUrl: url, validators: null };
  const d = docs.get(url);
  if (!d) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  // A validator, so the entry keeps the packed manifest (what the check reads).
  return { html: JSON.stringify(d), finalUrl: url, validators: noValidator.has(new URL(url).hostname) ? null : { etag: `"${url.length}"` } };
});
// Probes: per host, (method, path, query) -> status. Unset: a 400 (the
// route checks its input), so no quote changes a row.
const behavior = new Map();
idx.__setProbeFetchForTest(async (url, opts) => {
  const u = new URL(url);
  if (!u.hostname.endsWith(".example.test")) throw Object.assign(new Error(`left the test hosts: ${url}`), { code: "ENOTFOUND" });
  const fn = behavior.get(u.hostname);
  const status = fn ? fn(String(opts?.method || "GET").toUpperCase(), u.pathname, u.searchParams) : 400;
  return new Response(JSON.stringify(status === 402 ? { error: "payment required" } : { error: "bad input" }), { status, headers: { "content-type": "application/json" } });
});
idx.__testResetSubmitted();
const cache = idx._cacheForTests();
const crawl = async (o) => { idx.__resetRobotsCacheForTest(); idx.__resetPaywallProbeForTest({ cursor: 1 }); await idx.__crawlSellerForTest(o, { forcePaywall: true, scheduled: false }); return cache.get(o); };
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAYTO = "0x" + "c3".repeat(20);
const acceptsAt = (amount, network = "eip155:8453", payTo = PAYTO) => [{ scheme: "exact", network, amount, asset: BASE_USDC, payTo, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
const seller = (name, manifest, openapi = null) => {
  const o = `https://${name}.example.test`;
  docs.set(`${o}/.well-known/x402`, manifest(o));
  if (openapi) docs.set(`${o}/openapi.json`, openapi(o)); else docs.delete(`${o}/openapi.json`);
  return o;
};

// The record as served: the ?seller= detail (a head with no rows, then its
// rows), each row with its route verdict (the router's own rule), screened as
// the answer is. The server composes it the same way (sellerRecordAsServed).
function viewOf(detail, binding = null) {
  const tools = (detail.tools || []).map((t) => {
    const networks = Array.isArray(t.networks) && t.networks.length ? t.networks : detail.networks;
    const usd = priceUsdOf(t.price);
    const v = dispatchEligibility({
      routable: detail.routable, networks, settled: binding?.settled || 0, payers: binding?.payers,
      priceUsd: usd != null && usd > 0 ? usd : null, urlTemplate: idx.isUrlTemplateRoute(t.route), routeText: { ...t, seller: detail.origin },
      spendChains: ["base"], evidence: binding, livePayTo: detail.payToByNetwork?.["eip155:8453"] ?? null, seller: detail.origin,
    });
    return { ...t, networks, routerDispatchEligible: v.eligible, routerDispatchReason: v.reason, routerDispatchByChain: v.chains };
  });
  return idx.screenSellerDetailForServe({ ...detail, tools });
}
async function eyeOf(o, { binding = null } = {}) {
  const evidence = await idx.sellerEyeEvidence(o);
  const head = idx.sellerDetailRange(o, 0, 0);
  const part = idx.sellerDetailRange(o, 0, idx.SELLER_TOOLS_CAP, { only: true });
  const view = viewOf({ ...head, tools: part.tools }, binding);
  return { evidence, view, found: checkSellerView({ view, evidence, binding }) };
}
const served = (view, pick) => view.tools.find(pick);
const withRow = (view, pick, change) => ({ ...view, tools: view.tools.map((t) => (pick(t) ? change(t) : t)) });

// ---------------------------------------------------------------- 0. the record reads alike
{
  const o = seller("alike", (o) => ({ x402Version: 2, name: "Alike", resources: [
    { resource: `${o}/v1/a`, method: "POST", description: "A.", price: "$0.01", accepts: acceptsAt("10000") },
    { resource: `${o}/v1/b`, method: "GET", description: "B.", price: "$0.02", accepts: acceptsAt("20000") },
  ] }));
  await crawl(o);
  const whole = idx.sellerDetail(o);
  const head = idx.sellerDetailRange(o, 0, 0);
  const parts = [...idx.sellerDetailRange(o, 0, 1, { only: true }).tools, ...idx.sellerDetailRange(o, 1, 2, { only: true }).tools];
  ok(JSON.stringify(parts) === JSON.stringify(whole.tools), "the record read a part at a time is the record sellerDetail serves");
  ok(head.tools.length === 0 && head.toolsReturned === 2 && head.origin === o, "the head carries the seller's fields and no rows");
  ok(Object.keys(idx.sellerDetailRange(o, 0, 1, { only: true })).sort().join() === "origin,tools", "a part answers its rows alone");
  const { found, evidence } = await eyeOf(o);
  ok(evidence?.manifestRows?.length === 2 && evidence.documentsHeld === true, `the packed manifest is read back and derived again (${evidence?.manifestRows?.length})`);
  ok(found.length === 0, `CONTROL: a seller served as its documents say reads clean (${JSON.stringify(found)})`);
}

// ---------------------------------------------------------------- 1. the past reports
const corpus = [];
// #1642: the manifest names a parameterized route on Base; the record listed it on Base Sepolia only.
{
  const o = seller("r1642-wallet", (o) => ({ x402Version: 2, name: "Wallet reads", resources: [
    { resource: `${o}/wallet/{address}`, method: "GET", description: "Wallet summary for an address.", price: "$0.01", accepts: acceptsAt("10000") },
  ] }));
  await crawl(o);
  const now = await eyeOf(o);
  const pick = (t) => t.method === "GET" && String(t.route).startsWith("/wallet/");
  const old = withRow(now.view, pick, (t) => ({ ...t, networks: ["eip155:84532"] }));
  corpus.push(["#1642 testnet-only row", now, checkSellerView({ view: old, evidence: now.evidence }), ["network-missing"]]);
  // CONTROL: a concrete route under the declared template is the declared route.
  const concrete = withRow(now.view, pick, (t) => ({ ...t, route: "/wallet/0xabc" }));
  const c = checkSellerView({ view: concrete, evidence: now.evidence });
  ok(!has(c, "route-missing") && !has(c, "network-missing"), `CONTROL: a concrete route under the declared template is that route (${rules(c)})`);
}
// #1966: the OpenAPI operation's externalDocs link was dropped from the row.
{
  const o = seller("r1966-docs", (o) => ({ x402Version: 2, name: "Docs seller", resources: [
    { resource: `${o}/v1/convert`, method: "POST", description: "Convert a unit.", price: "$0.01", accepts: acceptsAt("10000") },
  ] }), (o) => ({ openapi: "3.1.0", info: { title: "Docs", version: "1" }, servers: [{ url: o }], paths: {
    "/v1/convert": { post: { summary: "Convert a unit.", externalDocs: { url: `${o}/docs/convert` }, "x-payment-info": { price: "0.01", currency: "USDC", network: "base" }, responses: { 402: { description: "pay" } } } },
  } }));
  await crawl(o);
  const now = await eyeOf(o);
  const pick = (t) => t.route === "/v1/convert";
  ok(served(now.view, pick)?.sellerDocsUrl === `${o}/docs/convert`, "the record today carries the documentation link");
  const old = withRow(now.view, pick, (t) => { const { sellerDocsUrl, ...rest } = t; void sellerDocsUrl; return rest; });
  corpus.push(["#1966 documentation link dropped", now, checkSellerView({ view: old, evidence: now.evidence }), ["docs-dropped"]]);
}
// #2055: 145 settled calls read as evidence_payto_mismatch: the scan held a
// figure for another wallet and never read the one the seller's 402 names.
{
  const o = seller("r2055-trust", (o) => ({ x402Version: 2, name: "Settled seller", resources: [
    { resource: `${o}/v1/score`, method: "POST", description: "Score a thing.", price: "$0.01", accepts: acceptsAt("10000") },
  ] }));
  await crawl(o);
  const OTHER = "0x" + "d4".repeat(20);
  const before = { settled: 145, payers: 9, byWallet: new Map([[OTHER, { settled: 145, payers: 9 }]]) };
  const after = { settled: 145, payers: 9, byWallet: new Map([[PAYTO, { settled: 145, payers: 9 }]]) };
  const old = await eyeOf(o, { binding: before });
  ok(old.view.tools[0]?.routerDispatchByChain?.base?.detail === "evidence_payto_mismatch", `the old evidence reads evidence_payto_mismatch (${JSON.stringify(old.view.tools[0]?.routerDispatchByChain)})`);
  const now = await eyeOf(o, { binding: after });
  corpus.push(["#2055 settled history at an unmeasured wallet", now, old.found, ["verdict-payto-unmeasured"]]);
  // CONTROL: the 402's wallet WAS measured (a few calls), the history is another's: a true verdict.
  const measured = await eyeOf(o, { binding: { settled: 145, payers: 9, byWallet: new Map([[OTHER, { settled: 145, payers: 9 }], [PAYTO, { settled: 2, payers: 1 }]]) } });
  ok(!has(measured.found, "verdict-payto-unmeasured"), `CONTROL: a mismatch at a measured wallet is not flagged (${rules(measured.found)})`);
}
// 11-29 (mail): a route's price missing until it was read again by hand.
{
  const o = seller("r1129-price", (o) => ({ x402Version: 2, name: "Priced seller", resources: [
    { resource: `${o}/v1/trace`, method: "POST", description: "Trace a route.", price: "$0.02", accepts: acceptsAt("20000") },
  ] }));
  await crawl(o);
  const now = await eyeOf(o);
  const old = withRow(now.view, (t) => t.route === "/v1/trace", (t) => ({ ...t, price: null, priceKnown: false }));
  corpus.push(["11-29 declared price missing", now, checkSellerView({ view: old, evidence: now.evidence }), ["price-differs"]]);
}
// 11-29..11-30 (mail): a route the seller prices per request shown at a stale fixed price.
{
  const o = seller("r1130-perrequest", (o) => ({ x402Version: 2, name: "Per-request seller", resources: [
    { resource: `${o}/v1/one-call`, method: "POST", description: "One call, quoted per request.", accepts: [] },
    { resource: `${o}/v1/fixed`, method: "POST", description: "A fixed route.", price: "$0.01", accepts: acceptsAt("10000") },
  ] }));
  await crawl(o);
  const now = await eyeOf(o);
  ok(served(now.view, (t) => t.route === "/v1/one-call")?.pricing === "per-request", "the record today marks the route per request");
  const old = withRow(now.view, (t) => t.route === "/v1/one-call", (t) => { const { pricing, priceObservedAt, ...rest } = t; void pricing; void priceObservedAt; return { ...rest, price: "$0.019", priceKnown: true }; });
  corpus.push(["11-30 per-request route shown fixed", now, checkSellerView({ view: old, evidence: now.evidence }), ["pricing-per-request"]]);
}
// 12-05 (mail): a GET that validates its input before its paywall read
// probe_malformed from a bare request although the seller publishes its
// example; and the re-check read measured with no paywall verdict taken.
{
  const EX = { region: "eu", limit: 5 };
  const o = seller("r1205-example", (o) => ({ x402Version: 2, name: "Validating seller", resources: [
    { resource: `${o}/v1/ads`, method: "GET", description: "Ad slots.", price: "$0.01", accepts: acceptsAt("10000"),
      extensions: { bazaar: { info: { input: { type: "http", method: "GET", queryParams: EX } } } } },
  ] }));
  behavior.set("r1205-example.example.test", (method, path, q) => (path === "/v1/ads" && method === "GET" ? (q.has("region") && q.has("limit") ? 402 : 400) : 404));
  const v = await crawl(o);
  ok(v?.paywall?.ok === true, `today the probe sends the example and reads the 402 (${JSON.stringify(v?.paywall)})`);
  const now = await eyeOf(o);
  const oldPaywall = { ok: null, unknown: true, status: 400, url: `${o}/v1/ads`, at: Date.now(), reason: "probe_malformed",
    error: "our unpaid probe was not a well-formed request for this route (HTTP 400 to a request without parameters); no paywall verdict" };
  const oldView = { ...now.view, reputation: { ...(now.view.reputation || {}), recheck: { status: "measured" }, metrics: { ...(now.view.reputation?.metrics || {}), paywallUptime: { status: "not-enough-data", level: null, lastMeasuredAt: null } } } };
  corpus.push(["12-05 probe without the published example; recheck measured", now,
    checkSellerView({ view: oldView, evidence: { ...now.evidence, paywall: oldPaywall } }), ["paywall-example-unsent", "recheck-measured-without-verdict"]]);
  // CONTROL: the same reading from the example itself is a true probe_malformed.
  const fromExample = { ...oldPaywall, error: "our unpaid probe was not a well-formed request for this route (HTTP 400 to the route's own declared example); no paywall verdict" };
  ok(!has(checkSellerView({ view: now.view, evidence: { ...now.evidence, paywall: fromExample } }), "paywall-example-unsent"), "CONTROL: probe_malformed from the declared example is not flagged");
}
// 12-07 (mail): the seller withdrew one route of six from its manifest; it stayed listed.
{
  const six = (o) => ["a", "b", "c", "d", "e", "paused"].map((r) => ({ resource: `${o}/v1/${r}`, method: "POST", description: `Route ${r}.`, price: "$0.01", accepts: acceptsAt("10000") }));
  const o = seller("r1207-withdrawn", (o) => ({ x402Version: 2, name: "Six routes", resources: six(o) }));
  // A registry row also lists the route (a settled payment minted it), so the
  // withdrawal is a mark, not only a rebuild without the row.
  idx.__testSetBazaarTools(o, [idx.bazaarItemToTool({ resource: `${o}/v1/paused`, method: "POST", accepts: acceptsAt("10000") }, o)]);
  await crawl(o);
  const listedBefore = await eyeOf(o);
  docs.set(`${o}/.well-known/x402`, { x402Version: 2, name: "Six routes", resources: six(o).filter((r) => !r.resource.endsWith("/paused")) });
  await crawl(o);
  const now = await eyeOf(o);
  ok(!now.view.tools.some((t) => t.route === "/v1/paused"), `today the withdrawn route leaves the record (${now.view.tools.map((t) => t.route)})`);
  const pausedRow = listedBefore.view.tools.find((t) => t.route === "/v1/paused");
  const old = { ...now.view, tools: [...now.view.tools, pausedRow] };
  corpus.push(["12-07 withdrawn route still listed", now, checkSellerView({ view: old, evidence: now.evidence }), ["declared-unbacked", "route-withdrawn-listed"]]);
}
// 12-08 (mail): a free GET (discovery) carried the POST's $0.001.
{
  const o = seller("r1208-verbs", (o) => ({ x402Version: 2, name: "Two verbs", resources: [
    { resource: `${o}/v1/mirror`, method: "GET", description: "Discover the mirror (free)." },
    { resource: `${o}/v1/mirror`, method: "POST", description: "Ask the mirror.", price: "$0.001", accepts: acceptsAt("1000") },
  ] }));
  await crawl(o);
  const now = await eyeOf(o);
  const getRow = served(now.view, (t) => t.method === "GET" && t.route === "/v1/mirror");
  ok(getRow && getRow.price == null, `today the free GET carries no price (${getRow?.price})`);
  const old = withRow(now.view, (t) => t.method === "GET" && t.route === "/v1/mirror", (t) => ({ ...t, price: "$0.001", priceKnown: true }));
  corpus.push(["12-08 free GET carries the POST's price", now, checkSellerView({ view: old, evidence: now.evidence }), ["price-borrowed"]]);
}
// #2152: the manifest's template route listed under its escaped path beside the OpenAPI's row.
{
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/template-route-seller.json", import.meta.url), "utf8"));
  const rehost = (v, O) => JSON.parse(JSON.stringify(v).split("https://seller.example").join(O));
  const o = seller("r2152-template", (O) => rehost(fixture.manifest, O), (O) => rehost(fixture.openapi, O));
  await crawl(o);
  const now = await eyeOf(o);
  const pay = served(now.view, (t) => t.method === "POST" && t.route === "/v1/orders/{order_id}/pay");
  ok(Boolean(pay), "today one POST row on the template");
  const old = { ...now.view, tools: [...now.view.tools, { ...pay, route: "/v1/orders/%7Border_id%7D/pay" }] };
  corpus.push(["#2152 template listed twice", now, checkSellerView({ view: old, evidence: now.evidence }), ["route-duplicate", "route-escaped-template"]]);
}
// #2058: a manifest's object-form `resource` produced a /[object%20Object] row.
{
  const o = seller("r2058-object", (o) => ({ x402Version: 2, name: "Object resources", resources: [
    { resource: { url: `${o}/v1/quote`, description: "A quote." }, method: "POST", price: "$1", accepts: acceptsAt("1000000") },
  ] }));
  await crawl(o);
  const now = await eyeOf(o);
  ok(now.view.tools.some((t) => t.route === "/v1/quote"), `today the object form is read as its URL (${now.view.tools.map((t) => t.route)})`);
  const old = { ...now.view, tools: [...now.view.tools.filter((t) => t.route !== "/v1/quote"), { method: "POST", route: "/[object%20Object]", name: "[object Object]", price: "$1", declared: true }] };
  corpus.push(["#2058 [object Object] route", now, checkSellerView({ view: old, evidence: now.evidence }), ["route-malformed", "route-missing", "text-garbage"]]);
}
for (const [name, now, oldFound, want] of corpus) {
  ok(now.evidence?.manifestRows?.length > 0 && now.view.tools.length > 0, `${name}: the check read the stored manifest and the served rows (${now.evidence?.manifestRows?.length} declared, ${now.view.tools.length} served)`);
  ok(now.found.length === 0, `${name}: the record today passes (${JSON.stringify(now.found)})`);
  const got = rules(oldFound);
  ok(want.every((r) => got.includes(r)), `${name}: the record the seller was served fails under ${want.join(", ")} (got ${got.join(", ") || "none"})`);
}
ok(corpus.length === 10, `ten reports in the corpus (${corpus.length})`);

// ---------------------------------------------------------------- 2. controls on the rules
{
  const ev = (over = {}) => ({ manifestRows: [{ method: "POST", route: "/v1/x", micro: 10000, perRequest: false, paidFalse: false, networks: ["eip155:8453"], docsUrl: null, source: "manifest" }], manifestComplete: true, openapiRows: null, openapiRoutes: null, documentsHeld: true, redirected: false, stored: [{ method: "POST", route: "/v1/x", micro: 10000, live: false, networks: ["eip155:8453"], payToBase: PAYTO, texts: ["X."] }], paywall: null, hasExample: () => false, leaves: () => false, ...over });
  const row = (over = {}) => ({ method: "POST", route: "/v1/x", name: "X", price: "$0.01", networks: ["eip155:8453"], declared: true, ...over });
  const view = (tools, over = {}) => ({ origin: "https://c.example.test", tools, ...over });
  ok(checkSellerView({ view: view([row()]), evidence: ev() }).length === 0, "CONTROL: the plain case reads clean");
  // A live 402 newer than the document is the seller's own word on the price.
  const live = ev({ stored: [{ method: "POST", route: "/v1/x", micro: 15000, live: true, networks: ["eip155:8453"], payToBase: PAYTO, texts: [] }] });
  ok(!has(checkSellerView({ view: view([row({ price: "$0.015" })]), evidence: live }), "price-differs"), "CONTROL: a price a live 402 set is not a mismatch");
  ok(has(checkSellerView({ view: view([row({ price: "$0.02" })]), evidence: live }), "price-differs"), "and a price that is neither the document's nor the 402's is");
  ok(!has(checkSellerView({ view: view([row({ price: "$0.02", priceConflict: true })]), evidence: ev() }), "price-differs"), "CONTROL: a row that publishes its price conflict is not flagged");
  // Missing routes: a truncated or capped record, a gone mark, a redirected seller.
  const two = ev({ manifestRows: [...ev().manifestRows, { method: "GET", route: "/v1/y", micro: 10000, perRequest: false, paidFalse: false, networks: [], docsUrl: null, source: "manifest" }] });
  ok(has(checkSellerView({ view: view([row()]), evidence: two }), "route-missing"), "a declared route the record lacks is missing");
  ok(!has(checkSellerView({ view: view([row()], { toolsTruncated: true }), evidence: two }), "route-missing"), "CONTROL: not on a truncated record");
  ok(!has(checkSellerView({ view: view([row()], { toolsCapped: true }), evidence: two }), "route-missing"), "CONTROL: not on a capped record");
  ok(!has(checkSellerView({ view: view([row()]), evidence: { ...two, leaves: (m, r) => r === "/v1/y" } }), "route-missing"), "CONTROL: not where a gone or withdrawn mark takes the route out");
  ok(!has(checkSellerView({ view: view([row()]), evidence: { ...two, redirected: true } }), "route-missing"), "CONTROL: not for a redirected seller");
  // No stored document: only the record's own shape is read.
  const bare = checkSellerView({ view: view([row({ price: "$9" })]), evidence: null });
  ok(bare.length === 0, `CONTROL: a seller with no stored document is read for shape only (${rules(bare)})`);
  ok(has(checkSellerView({ view: view([row({ route: "/v1/%7Bid%7D" })]), evidence: null }), "route-escaped-template"), "the shape rules run without a document");
  // Declared, but undeclared documents not all held: not flagged.
  ok(!has(checkSellerView({ view: view([row(), row({ route: "/v1/z" })]), evidence: ev({ documentsHeld: false }) }), "declared-unbacked"), "CONTROL: declared-unbacked only when every declaring document is held");
  ok(has(checkSellerView({ view: view([row(), row({ route: "/v1/z" })]), evidence: ev() }), "declared-unbacked"), "and flagged when they are");
  ok(!has(checkSellerView({ view: view([row(), row({ route: "/v1/z", declared: false })]), evidence: ev() }), "declared-unbacked"), "CONTROL: a row that says undeclared is not");
  // Text: the seller's own words are its own.
  const own = ev({ stored: [{ method: "POST", route: "/v1/x", micro: 10000, live: false, networks: [], payToBase: null, texts: ["null"] }] });
  ok(!has(checkSellerView({ view: view([row({ name: "null" })]), evidence: own }), "text-garbage"), "CONTROL: a seller that names its route \"null\" is served its own text");
  ok(has(checkSellerView({ view: view([row({ name: "null" })]), evidence: ev() }), "text-garbage"), "and the same text we made is flagged");
  ok(!has(checkSellerView({ view: view([row({ name: "Nullify a field" })]), evidence: ev() }), "text-garbage"), "CONTROL: a word that holds null is not garbage");
  // Networks: a superset served is fine.
  ok(!has(checkSellerView({ view: view([row({ networks: ["eip155:8453", "eip155:137"] })]), evidence: ev() }), "network-missing"), "CONTROL: more served networks than declared is not a mismatch");
  ok(has(checkSellerView({ view: view([row({ routerDispatchReason: "network_unknown", networks: [] })]), evidence: ev() }), "verdict-network-unknown"), "network_unknown beside declared networks is flagged");
  // Borrowed price needs the other verb's figure and a declared own verb.
  const verbs = ev({ manifestRows: [
    { method: "GET", route: "/v1/x", micro: null, perRequest: false, paidFalse: false, networks: [], docsUrl: null, source: "manifest" },
    { method: "POST", route: "/v1/x", micro: 1000, perRequest: false, paidFalse: false, networks: [], docsUrl: null, source: "manifest" }] });
  ok(!has(checkSellerView({ view: view([row({ method: "GET", price: "$0.002" }), row({ price: "$0.001" })]), evidence: verbs }), "price-borrowed"), "CONTROL: a GET price that is not the POST's figure is not borrowed");
  // MPP: the offers read from the challenge are the offers served.
  const offers = [{ method: "tempo", intent: "charge", amount: "1000", chainId: 4217, currency: "0xabc", recipient: "0x01" }];
  ok(checkMppSeller({ stored: { offers, name: "m" }, served: { offers: [...offers], name: "m" } }).length === 0, "CONTROL: an MPP seller served its read offers is clean");
  ok(has(checkMppSeller({ stored: { offers }, served: { offers: [{ ...offers[0], amount: "2000" }] } }), "mpp-offers-differ"), "an MPP offer served at another amount is flagged");
  ok(has(checkMppSeller({ stored: { offers, name: "Shop" }, served: { offers, name: "[object Object]" } }), "text-garbage"), "and garbage MPP text is flagged");
  // Lookups are indexed: a large seller is read in linear time.
  const { KeyIndex, routeKey } = eye;
  const ki = new KeyIndex();
  ki.add(routeKey("/v1/orders/{id}/pay"), "t"); ki.add(routeKey("/v1/plain"), "p");
  ok(ki.has(routeKey("/v1/orders/42/pay")) && ki.has(routeKey("/v1/orders/%7Border_id%7D/pay")) && ki.has(routeKey("/v1/orders/:oid/pay")) && ki.has(routeKey("/v1/plain/")),
    "a template meets a concrete route, its escaped and colon spellings, and a trailing slash");
  ok(!ki.has(routeKey("/v1/orders/42")) && !ki.has(routeKey("/v1/plainer")), "CONTROL: another length or another word does not");
  const many = 5000;
  const bigEv = ev({ manifestRows: Array.from({ length: many }, (_, i) => ({ method: "POST", route: `/v1/r${i}`, micro: 10000, perRequest: false, paidFalse: false, networks: ["eip155:8453"], docsUrl: null, source: "manifest" })), stored: [] });
  const bigView = view(Array.from({ length: 500 }, (_, i) => row({ route: `/v1/r${i}` })), { toolsTruncated: true });
  const t0 = oursMs();
  const bigFound = checkSellerView({ view: bigView, evidence: bigEv });
  const bigMs = oursMs() - t0;
  ok(bigFound.length === 0 && bigMs < 100, `500 served rows against ${many} declared are read in ${bigMs.toFixed(1)} ms, clean`);
  ok(Object.keys(SELLER_EYE_RULES).every((r) => typeof SELLER_EYE_RULES[r] === "string" && SELLER_EYE_RULES[r].length > 20), "every rule carries its sentence");
  // One endpoint, several offers: each registry row with its own price or words.
  const d = (over = {}) => ({ method: "POST", route: "/v1/x", micro: 10000, perRequest: false, paidFalse: false, networks: [], docsUrl: null, source: "manifest", ...over });
  const offer = (price, description) => row({ source: "registry", price, sellerProvided: { description } });
  const dup = (rows, evidence = ev()) => checkSellerView({ view: view(rows), evidence }).filter((f) => f.rule === "route-duplicate").length;
  ok(dup([offer(0.02, "One."), offer(0.03, "Two."), offer(0.03, "Three."), row()]) === 0, "CONTROL: several tools a registry records on one endpoint are no duplicates");
  ok(!has(checkSellerView({ view: view([offer(0.02, "One."), offer(0.03, "Two."), row()]), evidence: ev() }), "price-differs"), "CONTROL: nor does each differ from the endpoint's own price");
  ok(dup([offer(0.02, "One."), offer(0.02, "One."), offer(0.03, "Two.")]) === 1, "the same offer listed twice is a duplicate");
  ok(dup([offer(0.014, "Watch."), row({ price: "$0.015" })]) === 1, "one route at a registry's price and at the seller's is a duplicate");
  ok(dup([row({ route: "/v1/b/{id}" }), row({ route: "/v1/b/:id" })]) === 1 && dup([row({ route: "/v1/b/{id}" }), row({ route: "/v1/b/%7Bid%7D" })]) === 1, "two spellings of one template are a duplicate");
  ok(dup([row({ route: "/v1/x?plan=a" }), row({ route: "/v1/x?plan=b" })]) === 0, "CONTROL: two queries are two products");
  ok(dup([row(), row({ price: "$0.05" })]) === 1, "one route at two prices no single document states is a duplicate");
  ok(dup([row(), row({ price: "$0.05" })], ev({ manifestRows: [d(), d({ micro: 50000 })] })) === 0, "CONTROL: two prices the seller's own document gives one route are two offers");
  // Price: the entry for this query, then the path's; any of the seller's documents.
  const priced = (rows, declared, more = {}) => has(checkSellerView({ view: view(rows), evidence: ev({ manifestRows: declared, ...more }) }), "price-differs");
  const plans = [d({ route: "/v1/x?plan=a", micro: 20000 }), d({ route: "/v1/x?plan=b", micro: 30000 }), d()];
  ok(!priced([row({ route: "/v1/x?plan=a", price: "$0.02" }), row({ route: "/v1/x?plan=b", price: "$0.03" }), row()], plans), "CONTROL: each query is compared with its own entry");
  ok(priced([row({ route: "/v1/x?plan=a", price: "$0.03" })], plans), "and a query served at another query's price is flagged");
  ok(!priced([row({ price: "$0.02" })], [d()], { openapiRows: [d({ micro: 20000, source: "openapi" })] }), "CONTROL: a price one of the seller's two documents states is the seller's");
  ok(priced([row({ source: "registry", price: 0.05 })], [d()]), "a registry's price served over the seller's, with no conflict mark, is flagged");
  ok(priced([row({ price: null, paid: false })], [d()]), "a route the seller prices, served free, is flagged");
  // Borrowed: another verb's price on a verb the seller prices nowhere.
  const lent = { manifestRows: [d(), d({ method: "GET", micro: null })] };
  const get = row({ method: "GET" });
  const borrowed = (evidence) => has(checkSellerView({ view: view([get, row()]), evidence: ev(evidence) }), "price-borrowed");
  ok(borrowed(lent), "a price taken from another verb is flagged");
  ok(!borrowed({ ...lent, registryRows: [d({ method: "GET", source: "registry" })] }), "CONTROL: not a price the registry records for this verb");
  ok(borrowed({ ...lent, registryRows: [d({ method: "GET", micro: 20000, source: "registry" })] }), "but another price there does not excuse it");
  ok(!borrowed({ manifestRows: [d({ verbInferred: true }), d({ method: "GET", micro: null })] }), "CONTROL: nor one from an entry that names no verb");
  // Networks: what this verb's own live 402 offered is newer than the document.
  const nets = ev({ manifestRows: [d({ networks: ["eip155:8453", "eip155:137"] })] });
  const readRow = { method: "POST", route: "/v1/x", micro: 10000, live: false, networksRead: true, networks: ["eip155:8453"], payToBase: PAYTO, texts: [] };
  ok(has(checkSellerView({ view: view([row()]), evidence: nets }), "network-missing"), "a declared network the row lacks is missing");
  ok(!has(checkSellerView({ view: view([row()]), evidence: { ...nets, stored: [readRow] } }), "network-missing"), "CONTROL: not when the verb's live 402 did not offer it");
  // Escapes: only what the readers would read back.
  ok(!has(checkSellerView({ view: view([row({ route: "/v1/%7Bid%7D.json" })]), evidence: null }), "route-escaped-template"), "CONTROL: a part of a segment stays as the seller wrote it");
  // The payee: one the settlement scan read and found unpaid was measured.
  const mismatch = view([row({ routerDispatchByChain: { base: { detail: "evidence_payto_mismatch" } } })], { payToByNetwork: { "eip155:8453": PAYTO } });
  const verdict = (measured) => has(checkSellerView({ view: mismatch, evidence: ev(), binding: { byWallet: new Map() }, measured }), "verdict-payto-unmeasured");
  ok(verdict(() => false) && verdict(null), "a payee nothing measured is flagged");
  ok(!verdict((w) => w === PAYTO.toLowerCase()), "CONTROL: a payee the scan read and found unpaid is not");
}

// The evidence holds only what the listing's own rules would list: service
// paths, the seller's free endpoints and testnet-only rows are not missing.
{
  const o = seller("service-paths", (o) => ({ x402Version: 2, name: "Service", free_endpoints: ["/v1/sample"], resources: [
    { resource: `${o}/v1/a`, method: "GET", description: "A.", price: "$0.01", accepts: acceptsAt("10000") },
    { resource: `${o}/v1/register`, method: "POST", description: "Free sign-up.", price: "$0" },
    { resource: `${o}/v1/test`, method: "GET", description: "Testnet.", price: "$0.01", accepts: acceptsAt("10000", "eip155:84532") },
  ] }), () => ({ openapi: "3.0.0", info: { title: "S", version: "1" }, paths: Object.fromEntries([["/v1/a", "get"], ["/readyz", "get"], ["/health", "get"], ["/docs", "get"], ["/webhooks", "post"], ["/v1/sample", "get"], ["/v1/register", "post"]]
    .map(([p, verb]) => [p, { [verb]: { summary: p, responses: { 200: { description: "ok" } }, ...(p === "/v1/a" ? { "x-payment-info": { price: "0.01" } } : {}) } }])) }));
  await crawl(o);
  const { found, view, evidence } = await eyeOf(o);
  ok(view.tools.map((t) => t.route).join() === "/v1/a" && found.length === 0, `service paths the listing leaves out are not missing (${view.tools.map((t) => t.route)}; ${JSON.stringify(found)})`);
  const lost = checkSellerView({ view: { ...view, tools: [] }, evidence });
  ok(lost.some((f) => f.rule === "route-missing" && f.route === "/v1/a") && !lost.some((f) => f.route !== "/v1/a"), `and the paid route alone would be (${JSON.stringify(lost)})`);
}

// ---------------------------------------------------------------- 3. the pass
{
  // Three sellers; one of 600 rows, read a part per turn; one with a mismatch.
  const big = Array.from({ length: 600 }, (_, i) => ({ method: "POST", route: `/v1/r${i}`, name: `R${i}`, price: "$0.01", networks: ["eip155:8453"] }));
  const sellers = {
    "https://a.example.test": [{ method: "POST", route: "/v1/a", name: "A", price: "$0.01" }],
    "https://big.example.test": big,
    "https://bad.example.test": [{ method: "POST", route: "/v1/%7Bid%7D", name: "Bad", price: "$0.01" }],
  };
  let bad = true;
  const viewed = [];
  const deps = {
    origins: () => Object.keys(sellers),
    evidence: async () => null,
    head: (o) => ({ origin: o, toolsReturned: Math.min(500, sellers[o].length), toolsTruncated: sellers[o].length > 500, tools: [] }),
    rows: (o, from, to) => ({ origin: o, tools: sellers[o].slice(from, to).map((t) => (o.includes("bad") && !bad ? { ...t, route: "/v1/{id}" } : t)) }),
    view: (d) => { viewed.push(d.tools.length); return { ...d, tools: d.tools.map((t) => ({ ...t })) }; },
    sliceUntil: () => performance.now() + 2,
  };
  const logs = [];
  const run = createSellerEye(deps, { cpuBudgetMs: 60_000, log: (m) => logs.push(m) });
  ok(run.word() === "idle", "idle before the first check");
  await run.runOnce();
  ok(maxOf(viewed) <= eye.SELLER_EYE_CHUNK_ROWS, `a record is read a part per turn (largest part ${maxOf(viewed)} rows)`);
  ok(run.state.longestSliceMs < 50, `no slice held the loop long (${run.state.longestSliceMs} ms)`);
  ok(run.word() === "ok", `one check with a mismatch is not yet attention (${run.word()})`);
  ok(run.report().sellers["https://bad.example.test"]?.mismatches?.["route-escaped-template"] === 1, "the operator report counts the seller's mismatch");
  ok(/^\[seller-eye\] run: checked=3 /.test(logs.at(-1) || ""), `one log line per run, no seller in it (${logs.at(-1)})`);
  await run.runOnce();
  ok(run.word() === "attention", "the same seller's mismatch on its next check reads attention");
  // A per-seller acknowledgement: that seller leaves the word while its
  // findings stay the ones acknowledged; a change brings it back.
  ok(run.acknowledge("https://bad.example.test", "").ok === false && run.word() === "attention", "an acknowledgement needs a note");
  ok(run.acknowledge("https://nobody.example.test", "read it").ok === false, "control: a seller with no findings cannot be acknowledged");
  ok(run.acknowledge("https://bad.example.test", "seller's own template, reported to them").ok === true && run.word() === "ok", `an acknowledged seller leaves the word (${run.word()})`);
  ok(run.report().sellers["https://bad.example.test"]?.acknowledged?.note === "seller's own template, reported to them" && run.summary().sellersRepeating === 0, "the report keeps the seller's findings and names the acknowledgement");
  await run.runOnce();
  ok(run.word() === "ok", "the same findings on the next check stay acknowledged");
  const realRecord = run._bySeller.get("https://bad.example.test");
  run._bySeller.set("https://second.example.test", { ...realRecord, streak: 2 });
  ok(run.word() === "attention", "control: another seller's repeated findings still page");
  run._bySeller.delete("https://second.example.test");
  realRecord.counts = { ...realRecord.counts, "route-escaped-template": 2 };
  ok(run.word() === "attention" && !run.report().sellers["https://bad.example.test"].acknowledged, "a change in the seller's findings reads attention again");
  await run.runOnce();
  run.acknowledge("https://bad.example.test", "checked again");
  ok(run.word() === "ok", "acknowledged again");
  bad = false;
  await run.runOnce();
  ok(run.word() === "ok" && !run.report().sellers["https://bad.example.test"], "a fixed seller clears the word and leaves the report");
  // A muted rule is counted and does not page.
  bad = true;
  const mutedRun = createSellerEye(deps, { muted: new Set(["route-escaped-template"]), log: () => {} });
  await mutedRun.runOnce(); await mutedRun.runOnce();
  ok(mutedRun.word() === "ok" && mutedRun.report().sellers["https://bad.example.test"]?.mismatches?.["route-escaped-template"] === 1, "a muted rule is counted on the report and leaves the word ok");
  // The budget stops a run; the next starts where it stopped.
  const seenOrigins = [];
  const slow = createSellerEye({ ...deps, head: (o) => { seenOrigins.push(o); const t = performance.now(); while (performance.now() - t < 3); return deps.head(o); } }, { cpuBudgetMs: 1, log: () => {} });
  await slow.runOnce();
  const firstRun = seenOrigins.length;
  await slow.runOnce();
  ok(firstRun === 1 && seenOrigins.length === 2 && seenOrigins[0] !== seenOrigins[1], `the budget stops a run after one seller, and the next run reads the next (${seenOrigins.join(", ")})`);
  // A seller that throws is skipped, the rest are read.
  const throwing = createSellerEye({ ...deps, head: (o) => { if (o.includes("big")) throw new Error("boom"); return deps.head(o); } }, { log: () => {} });
  await throwing.runOnce();
  ok(throwing.summary().sellersChecked === 2, "a seller whose read throws is skipped and the pass goes on");
}

// The pass on real records: every crawled seller above, and a 600-route
// seller, read with the index's own evidence, head and rows on the shared turn.
{
  const o = seller("big-real", (o) => ({ x402Version: 2, name: "Many routes", resources: Array.from({ length: 600 }, (_, i) => (
    { resource: `${o}/v1/r${i}`, method: "POST", description: `Route ${i}.`, price: "$0.01", accepts: acceptsAt("10000") })) }));
  await crawl(o);
  const logs = [];
  const real = createSellerEye({
    origins: () => [o, ...corpus.map(([, now]) => now.view.origin)],
    evidence: (x) => idx.sellerEyeEvidence(x),
    head: (x) => idx.sellerDetailRange(x, 0, 0),
    rows: (x, from, to) => idx.sellerDetailRange(x, from, to, { only: true }),
    view: (d) => viewOf(d, d.origin.includes("r2055") ? { settled: 145, payers: 9, byWallet: new Map([[PAYTO, { settled: 145, payers: 9 }]]) } : null),
    sliceUntil: () => idx.backgroundSliceUntil(),
  }, { log: (m) => logs.push(m) });
  await real.runOnce();
  const rep = real.report();
  ok(rep.lastRunSellers === corpus.length + 1 && rep.sellersFlagged === 0, `the pass reads every crawled seller and finds today's records clean (${rep.lastRunSellers} read, ${JSON.stringify(rep.sellers)})`);
  ok(rep.withManifest === corpus.length + 1, `each was checked against its stored manifest (${rep.withManifest})`);
  // The engine tiers the listing screen's patterns up once per process, on
  // whichever call crosses its count (a cost every ?seller= answer shares);
  // the bound is read on the next run, the steady state.
  await real.runOnce();
  ok(real.report().sellersFlagged === 0 && real.state.longestSliceMs < 40, `the longest slice of a pass on real records is short (${real.state.longestSliceMs} ms)`);
}

// ---------------------------------------------------------------- 4. the surfaces
{
  eye._resetSellerEyeForTest();
  ok(JSON.stringify(eye.sellerEyeStatus()) === JSON.stringify({ status: "off" }), "off before it is started");
  eye.startSellerEye({ enabled: false });
  ok(eye.sellerEyeStatus().status === "off" && eye.sellerEyeReport().status === "off", "off when switched off");
  eye._resetSellerEyeForTest();
  const inst = eye.startSellerEye({ enabled: true, origins: () => ["https://x.example.test"], evidence: async () => null,
    head: (o) => ({ origin: o, toolsReturned: 1, tools: [] }), rows: (o) => ({ tools: [{ method: "GET", route: "/v1/%7Bq%7D" }] }), view: (d) => d });
  eye.stopSellerEye();
  await inst.runOnce(); await inst.runOnce();
  const pub = eye.sellerEyeStatus();
  ok(JSON.stringify(pub) === JSON.stringify({ status: "attention" }), `the public status is the word alone (${JSON.stringify(pub)})`);
  const full = eye.sellerEyeStatus({ full: true });
  ok(full.sellersRepeating === 1 && !/https?:\/\//.test(JSON.stringify(full)), `the operator status carries counts, never a seller (${JSON.stringify(full)})`);
  ok(eye.sellerEyeReport().sellers["https://x.example.test"]?.examples?.[0]?.route === "/v1/%7Bq%7D", "the operator report names the seller and the route");
  eye._resetSellerEyeForTest();
  const words = legend.STATUS_FIELD_WORDS.sellerEye?.status || [];
  ok(["ok", "attention", "idle", "off", "unknown"].every((w) => words.includes(w)), `the legend lists sellerEye's words (${words})`);
  ok(words.every((w) => Object.hasOwn(legend.STATUS_WORD_LEGEND, w)), "and each has its sentence");
  ok(typeof legend.FIELD_WORD_LEGEND.sellerEye?.attention === "string", "attention has the field's own line");
  const lg = legend.legendFor({ sellerEye: { status: "attention" } });
  ok(typeof lg["sellerEye.attention"] === "string" && !/\d/.test(lg["sellerEye.attention"]), "the legend line carries no figure");
  // The server reads a seller's record through the one composition the route serves.
  const server = serverSource();
  ok(/json\(\{\s*\.\.\.sellerRecordAsServed\(detail\),/.test(server) && /view: \(detail\) => sellerRecordAsServed\(detail\)/.test(server), "the ?seller= route and the check share sellerRecordAsServed");
  ok(/app\.get\("\/__operator\/seller-eye\.json", \(req, res\) => \{\n\s+if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(server), "the operator route is token-only, registered on the app");
  ok(/sellerEye: statusWord\(sellerEyeStatus, \{ full \}\)/.test(server), "gateway-status carries the word");
}

// ---------------------------------------------------------------- one very large seller
// The comparison runs in steps, with a bound per seller.
{
  const N = 6000, rows = [], decl = [];
  for (let i = 0; i < N; i++) for (const name of ["a", "b"]) {
    rows.push({ method: "GET", route: `/v1/r${i}/{${name}}`, price: "$0.01", networks: ["eip155:8453"], declared: true, source: "openapi" });
    decl.push({ method: "GET", route: `/v1/r${i}/{${name}}`, micro: 10000, networks: [], source: "openapi" });
  }
  const evidence = { manifestRows: [], openapiRows: decl, openapiRoutes: decl.map((d) => d.route), registryRows: [], stored: [], documentsHeld: true, leaves: () => false };
  const steps = eye.checkSellerSteps({ view: { tools: rows }, evidence });
  let worst = 0, n = 0, total = 0, r;
  const until = oursMs() + 4_000;
  do { const t = oursMs(); r = steps.next(); const d = oursMs() - t; worst = Math.max(worst, d); total += d; n++; } while (!r.done && oursMs() < until);
  ok(n > 100 && worst < 60, `the comparison runs in short steps (${n} steps, worst ${worst.toFixed(1)} ms of ${total.toFixed(0)})`);
  // Through the run: the seller past its bound is left, and the next is checked.
  const logs = [];
  const small = { tools: [{ method: "GET", route: "/v1/x", price: "$0.01", networks: ["eip155:8453"], source: "manifest" }] };
  const lookup = { "https://big.example.test": { rows, evidence }, "https://small.example.test": { rows: small.tools, evidence: null } };
  const e = createSellerEye({
    origins: () => Object.keys(lookup), evidence: async (o) => lookup[o].evidence, head: (o) => ({ origin: o, toolsReturned: lookup[o].rows.length }),
    rows: (o, from, to) => ({ tools: lookup[o].rows.slice(from, to) }), view: (d) => d,
  }, { log: (m) => logs.push(m) });
  const t0 = oursMs();
  await e.runOnce();
  const rep = e.report();
  ok(oursMs() - t0 < 3 * eye.SELLER_EYE_SELLER_CPU_MS + 2_000 && rep.sellersChecked >= 1 && rep.sellersChecked + rep.notChecked === 2 && rep.longestSliceMs < 250, `a run gives each seller its share and goes on (${rep.sellersChecked} checked, longest slice ${rep.longestSliceMs} ms)`);
}

// ---------------------------------------------------------------- one route, two placeholder names
{
  const get = (summary, price) => ({ get: { summary, "x-payment-info": { price }, parameters: [], responses: { 200: { description: "ok" }, 402: { description: "pay" } } } });
  const row = (o, path, price, description) => ({ resource: `${o}${path}`, method: "GET", description, price, accepts: acceptsAt(String(Math.round(Number(price.slice(1)) * 1e6))) });
  const asked = [];
  const o = seller("twonames", (o) => ({ x402Version: 2, name: "Two names", resources: [
    row(o, "/v2/accounts/{id}", "$0.01", "One account."), row(o, "/v2/accounts/{id}/assets/{n}", "$0.02", "One asset."),
    row(o, "/v1/lookup/{wallet}", "$0.01", "Wallet history."), row(o, "/v1/lookup/{ticker}", "$0.01", "Stock quote."),
    row(o, "/v1/files/{path*}", "$0.01", "Any depth."),
  ] }), () => ({ openapi: "3.1.0", info: { title: "Two names", version: "1" }, paths: {
    "/v2/accounts/{account-id}": get("An account", "0.01"), "/v2/accounts/{account-id}/assets/{index}": get("An asset", "0.02"),
    "/v1/lookup/{key}": get("Lookup", "0.01"), "/v1/files/{name}": get("One file", "0.03"),
  } }));
  behavior.set(new URL(o).hostname, (method, path) => { asked.push(`${method} ${path}`); return 400; });
  await crawl(o);
  const r = await eyeOf(o), list = cache.get(o).tools.map((t) => t.route).sort();
  ok(list.filter((x) => x.startsWith("/v2/")).join() === "/v2/accounts/{account-id},/v2/accounts/{account-id}/assets/{index}", `a route the manifest and the OpenAPI name differently is listed once, under the OpenAPI's name (${list.filter((x) => x.startsWith("/v2/"))})`);
  ok(cache.get(o).tools.filter((t) => t.route.startsWith("/v2/")).every((t) => priceUsdOf(t.price) > 0 && t.networks?.includes("eip155:8453")), "and carries the manifest's price and network");
  ok(["/v1/lookup/{wallet}", "/v1/lookup/{ticker}"].every((x) => list.includes(x)), `two routes ONE document names stay two listings (${list.filter((x) => x.startsWith("/v1/lookup"))})`);
  ok(list.some((x) => x.includes("path*")) && list.includes("/v1/files/{name}"), "a wildcard is not the single segment beside it");
  ok(!r.found.some((f) => f.route?.startsWith("/v2/")), `the check reads no mismatch on them (${JSON.stringify(r.found)})`);
  const first = asked.length;
  for (let i = 0; i < 3; i++) await crawl(o);
  const again = asked.slice(first).filter((x) => x.includes("/v2/")).length;
  ok(again <= 2 * 3, `the joined routes are not asked again and again on later crawls (${again} asks in three)`);
}
{
  // The merge joins rows by path, so a name is shared only between operations
  // both documents declare: a paid POST beside a free GET stays its own row.
  const op = (price) => ({ summary: "User", ...(price ? { "x-payment-info": { price } } : {}), responses: { 200: { description: "ok" }, ...(price ? { 402: { description: "pay" } } : {}) } });
  const item = (o, method, path, price, description) => ({ resource: `${o}${path}`, method, description, price, accepts: acceptsAt(String(Math.round(Number(price.slice(1)) * 1e6))) });
  const listed = async (name, resources, paths) => {
    const o = seller(name, (o) => ({ x402Version: 2, name, resources: resources(o) }), () => ({ openapi: "3.1.0", info: { title: name, version: "1" }, paths }));
    await crawl(o);
    return cache.get(o).tools.map((t) => `${t.method} ${t.route} ${priceUsdOf(t.price) ?? "-"}`).sort().join(" | ");
  };
  for (const [name, price] of [["verbs-free", null], ["verbs-paid", "0.01"]]) {
    const got = await listed(name, (o) => [item(o, "POST", "/u/{id}", "$0.02", "Create a user.")], { "/u/{user}": { get: op(price) } });
    ok(got.includes("POST /u/{id} 0.02") && got.includes(`GET /u/{user} ${price ?? "-"}`), `a paid POST keeps its row and price beside the other document's GET (${got})`);
  }
  const two = await listed("two-prices", (o) => [item(o, "GET", "/v1/lookup/{wallet}", "$0.50", "Wallet history.")], { "/v1/lookup/{ticker}": { get: op("0.01") } });
  ok(two.includes("{wallet} 0.5") && two.includes("{ticker} 0.01"), `two documents that state two prices keep both (${two})`);
}

// ---------------------------------------------------------------- routes left out on purpose
// A seller that sends no validator: its manifest is not held, so what it said
// of its free endpoints is known only to the crawl that read it (2026-12-21:
// one seller's own free_endpoints read as a missing route twice).
{
  const op = (summary) => ({ get: { summary, responses: { 200: { description: "ok" } } } });
  const o = seller("freelist", (o) => ({ x402Version: 2, name: "Free list", free_endpoints: [`${o}/api/audit/preview`], resources: [{ resource: `${o}/v1/a`, method: "POST", description: "A.", price: "$0.01", accepts: acceptsAt("10000") }] }),
    () => ({ openapi: "3.1.0", info: { title: "Free list", version: "1" }, paths: { "/api/audit/preview": op("Preview"), "/api/plain": op("A free lookup"), "/v1/a": { post: { summary: "A.", "x-payment-info": { price: "0.01" }, responses: { 200: { description: "ok" }, 402: { description: "pay" } } } } } }));
  noValidator.add(new URL(o).hostname);
  const e = await crawl(o);
  const r = await eyeOf(o);
  ok(r.evidence.manifestRows === null && r.evidence.openapiRows?.some((d) => d.route === "/api/audit/preview"), "control: the manifest is not held, and the OpenAPI declares the seller's free endpoint");
  ok(!e.tools.some((t) => t.route === "/api/audit/preview") && JSON.stringify(e.leftOut) === '["GET /api/audit/preview"]', `the crawl keeps the name of the route it left out (${JSON.stringify(e.leftOut)})`);
  ok(!has(r.found, "route-missing"), `a route left out as the seller's own free endpoint is not missing (${JSON.stringify(r.found)})`);
  const gone = checkSellerView({ view: { ...r.view, tools: r.view.tools.filter((t) => t.route !== "/api/plain") }, evidence: r.evidence });
  ok(gone.some((f) => f.rule === "route-missing" && f.route === "/api/plain") && !gone.some((f) => f.route === "/api/audit/preview"), "control: a declared route that is simply not served still reads as missing");
  // A route whose live 402 names a testnet alone is dropped where it is stored; its document names no network.
  cache.set(o, { ...cache.get(o), tools: cache.get(o).tools.map((t) => (t.route === "/api/plain" ? { ...t, networks: ["eip155:84532"] } : t)) });
  const t = await eyeOf(o);
  ok(!cache.get(o).tools.some((x) => x.route === "/api/plain") && cache.get(o).leftOut.join() === "GET /api/audit/preview,GET /api/plain" && !has(t.found, "route-missing"), `nor is one offered on a testnet alone (${JSON.stringify(cache.get(o).leftOut)}; ${JSON.stringify(t.found)})`);
  ok(idx.leftOutOf(Array.from({ length: 5000 }, (_, i) => ({ method: "GET", route: `/r/${i}` }))).length === idx.MAX_LEFT_OUT && idx.leftOutOf([]) === null, "the kept list is bounded, and absent when nothing was left out");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
