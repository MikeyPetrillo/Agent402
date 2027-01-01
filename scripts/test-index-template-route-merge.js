#!/usr/bin/env node
// A templated route the seller's manifest and OpenAPI both describe is one
// row (src/template-path.js, read by the manifest, registry, free-endpoint
// and llms.txt readers in src/x402-index.js). A manifest path such as
// "/v1/orders/{order_id}/pay" parses through new URL() into
// "/v1/orders/%7Border_id%7D/pay", while the OpenAPI keeps it as written, so
// the two descriptions of one route were listed apart: the manifest's row
// (with the recipients) under the escaped path, the OpenAPI's row under the
// template. Driven through the real crawl (crawlSeller -> the manifest branch
// -> the OpenAPI merge) with the fixture scripts/fixtures/template-route-seller.json
// (built from a seller's public manifest and OpenAPI, host, words and wallets
// replaced):
//   * one POST row on the template path, shown as the template, carrying the
//     manifest's three networks and payees, on every reader (the stored rows,
//     ?seller= detail, the /api/index/tools rows, the router);
//   * the free GET beside it carries no payee, network or price;
//   * a registry row on the escaped path meets the same row.
// Controls: only a whole segment "%7B<name>%7D" (a name of letters, digits,
// "_" and "-") is read as a template; "%2F" is never decoded into a slash, a
// segment with any other escape, a partial segment, a double-escaped segment
// and a name with a dot stay as written, and two distinct templates stay two
// rows.
// Offline: no network, no server.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
import { readFileSync } from "node:fs";
import { oursMs } from "./lib/ours-clock.js";
Object.assign(process.env, ownStoreEnv("template-route-merge"));
process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
process.env.ROUTE_PROBE_MIN_INTERVAL_DAYS = "off";
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.REMOVED_ORIGINS_FILE = join(mkdtempSync(join(tmpdir(), "template-route-merge-")), "removed-origins.json");
}
const idx = await import("../src/x402-index.js");
const { unescapeTemplateSegments } = await import("../src/template-path.js");
await idx.loadGoneRoutes();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const fixture = JSON.parse(readFileSync(new URL("./fixtures/template-route-seller.json", import.meta.url), "utf8"));
const FIXTURE_HOST = "https://seller.example";
const PAY_PATH = "/v1/orders/{order_id}/pay";
const FREE_PATH = "/v1/service/discovery";
const EVM = "0x000000000000000000000000000000000000bEEF";
const SOL = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";

// ---- 0. the rule on its own -------------------------------------------------
{
  const cases = [
    ["/v1/orders/%7Border_id%7D/pay", "/v1/orders/{order_id}/pay"],
    ["/v1/orders/%7border_id%7d/pay", "/v1/orders/{order_id}/pay"],
    ["/a/%7Bx%7D/%7By-2%7D", "/a/{x}/{y-2}"],
    // controls: written as they came
    ["/v1/files/%2Fetc", "/v1/files/%2Fetc"],
    ["/v1/x/%7Ba%2Fb%7D", "/v1/x/%7Ba%2Fb%7D"],
    ["/v1/x/%7B..%7D", "/v1/x/%7B..%7D"],
    ["/v1/x/%7Ba.b%7D", "/v1/x/%7Ba.b%7D"],
    ["/v1/a%7Bb%7D", "/v1/a%7Bb%7D"],
    ["/v1/%7Bb%7D.json", "/v1/%7Bb%7D.json"],
    ["/v1/%257Bid%257D", "/v1/%257Bid%257D"],
    ["/v1/%7B%7D", "/v1/%7B%7D"],
    ["/v1/%7B-%7D", "/v1/%7B-%7D"],
    [`/v1/%7B${"a".repeat(41)}%7D`, `/v1/%7B${"a".repeat(41)}%7D`],
    ["/v1/plain/path", "/v1/plain/path"],
  ];
  for (const [input, want] of cases) ok(unescapeTemplateSegments(input) === want, `rule: ${input.slice(0, 60)} -> ${want.slice(0, 60)} (got ${unescapeTemplateSegments(input).slice(0, 60)})`);
  ok(unescapeTemplateSegments(undefined) === "" && unescapeTemplateSegments(null) === "", "rule: a missing path reads as empty");
  const long = "/%7B".repeat(200_000);
  const t0 = oursMs();
  unescapeTemplateSegments(long);
  ok(oursMs() - t0 < 500, "rule: a long hostile path is read in linear time");
}

// The crawl, with stub documents.
const docs = new Map();
idx.__setCrawlFetchForTest(async (url) => {
  const d = docs.get(url);
  if (!d) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  return { html: d.body, finalUrl: url, validators: null };
});
// The seller's own routes answer our unpaid read with a 400 (the order route
// wants a body), so no quote changes a row.
idx.__setProbeFetchForTest(async () => new Response("{}", { status: 400 }));
const cache = idx._cacheForTests();
const read = (o, opts = {}) => idx.__crawlSellerForTest(o, { scheduled: false, ...opts });
const rehost = (v, O) => JSON.parse(JSON.stringify(v).split(FIXTURE_HOST).join(O));
const serve = (O, { manifest = fixture.manifest, openapi = fixture.openapi } = {}) => {
  docs.set(`${O}/.well-known/x402`, { body: JSON.stringify(rehost(manifest, O)) });
  if (openapi) docs.set(`${O}/openapi.json`, { body: JSON.stringify(rehost(openapi, O)) });
  else docs.delete(`${O}/openapi.json`);
};
const rowsOf = (o) => cache.get(o)?.tools || [];
const routes = (o) => rowsOf(o).map((t) => `${t.method} ${t.route}`).sort();
const ctx = { baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "w" };

// ---- 1. the seller's two documents meet on one row -----------------------------
{
  const O = "https://template-seller.example";
  serve(O);
  await read(O);
  const all = routes(O);
  ok(!all.some((r) => /%7b|%7d/i.test(r)), `no row is listed under an escaped template (${all.filter((r) => /%7b/i.test(r))})`);
  const pays = rowsOf(O).filter((t) => t.route.split("?")[0] === PAY_PATH && t.method === "POST");
  ok(pays.length === 1, `one POST row on ${PAY_PATH} (${pays.length})`);
  const pay = pays[0] || {};
  ok(same(Object.keys(pay.payToByNetwork || {}).sort(), ["eip155:137", "eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]),
    `the merged row keeps the manifest's three networks (${JSON.stringify(pay.payToByNetwork)})`);
  ok(pay.payToByNetwork?.["eip155:8453"] === EVM && pay.payToByNetwork?.["eip155:137"] === EVM && pay.payToByNetwork?.["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"] === SOL,
    "and the manifest's payees on each");
  ok(Array.isArray(pay.networks) && pay.networks.length === 3, `and its network list (${pay.networks})`);
  ok(pay.manifestListed === true, "the merged row reads as named by the manifest");
  const opRows = rowsOf(O).filter((t) => t.route.split("?")[0] === "/v1/orders/{order_id}" && t.method === "GET");
  ok(opRows.length === 1, "CONTROL: an OpenAPI-only template route beside it is still listed once");
  const free = rowsOf(O).filter((t) => t.route.split("?")[0] === FREE_PATH);
  ok(free.length === 1, `one row on the free route (${free.length})`);
  const f = free[0] || {};
  ok(!Object.keys(f.payToByNetwork || {}).length && !(f.networks || []).length && !f.stellarPayTo && !f.algorandPayTo,
    `the free route carries no recipient or network (${JSON.stringify({ p: f.payToByNetwork, n: f.networks })})`);
  ok(!(Number(String(f.price ?? "").replace(/[^0-9.]/g, "")) > 0), `and no fee (${f.price})`);

  // Every reader agrees.
  const detail = idx.sellerDetail(O)?.tools || [];
  const detailPays = detail.filter((t) => String(t.route || "").split("?")[0] === PAY_PATH);
  ok(detailPays.length === 1 && !detail.some((t) => /%7b/i.test(String(t.route || ""))), `?seller= detail: one row on the template (${detailPays.length})`);
  const listed = (idx.allIndexedTools({ ...ctx, limit: 500 }).results || []).filter((t) => t.seller === O);
  ok(listed.length > 0 && !listed.some((t) => /%7b/i.test(String(t.route || t.url || ""))), `/api/index/tools rows: none on the escaped path (${listed.length})`);
  ok(listed.filter((t) => String(t.route || "").split("?")[0] === PAY_PATH).length <= 1, "and at most one on the template");
  await new Promise((r) => setTimeout(r, 5));
  // Bounded by the clock, not a count of turns (scripts/lib/route-index-settle.js).
  { const r = await (await import("./lib/route-index-settle.js")).routeIndexSettled(idx); if (!r.settled) throw new Error(`the route index did not settle in ${r.ms.toFixed(0)} ms: ${JSON.stringify(r.stats)}`); }
  const routed = (idx.routeQuery({ query: "orders pay", top: 50, include: "external", ...ctx }).results || []).filter((r) => r.seller === O);
  ok(!routed.some((r) => /%7b/i.test(String(r.url || r.route || ""))), `the router lists no row on the escaped path (${routed.length} rows)`);
}

// ---- 2. the registry's escaped URL meets the same row ---------------------
{
  const O = "https://template-registry.example";
  serve(O);
  // The registry's own reader: the resource URL as a registry records it.
  const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "20000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: EVM }];
  const regRows = [`${O}/v1/orders/%7Border_id%7D/pay`, `${O}/v1/orders/{order_id}/pay`].map((url) => idx.bazaarItemToTool({ resource: url, method: "POST", accepts }, O));
  ok(regRows.every((t) => t?.route === PAY_PATH), `the registry reader keys an escaped or a written template as the template (${regRows.map((t) => t?.route)})`);
  const ctl = idx.bazaarItemToTool({ resource: `${O}/v1/files/%2Fetc`, method: "POST", accepts }, O);
  ok(ctl?.route === "/v1/files/%2Fetc", `CONTROL: the registry reader leaves a %2F escaped (${ctl?.route})`);
  idx.__testSetBazaarTools(O, [regRows[0]]);
  await read(O);
  const pays = rowsOf(O).filter((t) => /^\/v1\/orders\/(\{|%7b)order_id(\}|%7d)\/pay$/i.test(t.route.split("?")[0]) && t.method === "POST");
  ok(pays.length === 1 && pays[0].route.split("?")[0] === PAY_PATH, `a registry row on the escaped path meets the template row (${pays.map((t) => t.route)})`);
}

// ---- 2b. the free-endpoint list and llms.txt key a template the same way ----
{
  const rows = [{ route: "/v1/a/{id}", method: "GET", price: null }, { route: "/v1/b/{id}", method: "GET", price: null }];
  const kept = idx.dropDeclaredFreeEndpoints(rows, { free_endpoints: ["/v1/a/{id}"] }).map((t) => t.route);
  ok(same(kept, ["/v1/b/{id}"]), `a free endpoint written as a template drops the template row (${kept})`);
  const keptCtl = idx.dropDeclaredFreeEndpoints([{ route: "/v1/files/%2Fetc", method: "GET", price: null }], { free_endpoints: ["/v1/files//etc"] }).map((t) => t.route);
  ok(same(keptCtl, ["/v1/files/%2Fetc"]), "CONTROL: a free endpoint never meets a %2F row through a decoded slash");
  const O = "https://template-llms.example";
  const llms = idx.normaliseLlmsTxtTools(`- [Pay](${O}/v1/orders/{order_id}/pay): $0.02 per order\n- [File](${O}/v1/files/%2Fetc): $0.01\n`, O).map((t) => t.route);
  ok(llms.includes(PAY_PATH) && llms.includes("/v1/files/%2Fetc"), `llms.txt keys the template as written and leaves %2F escaped (${llms})`);
}

// ---- 3. controls: distinct routes stay distinct, %2F stays escaped ---------
{
  const O = "https://template-controls.example";
  const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: EVM }];
  const entry = (method, path) => ({ method, path, name: `entry ${path}`, description: "an entry", priceUsd: 0.005, accepts });
  serve(O, {
    manifest: { version: 1, name: "Controls", resourceCatalog: [
      entry("POST", "/v1/items/{id}"),
      entry("POST", "/v1/items/{other}"),
      entry("POST", "/v1/files/%2Fetc"),
      entry("POST", "/v1/blobs/%7Ba%2Fb%7D"),
      entry("POST", "/v1/twice/%257Bid%257D"),
      entry("POST", "/v1/twice/{id}"),
    ] },
    openapi: null,
  });
  await read(O);
  const all = routes(O);
  ok(all.includes("POST /v1/items/{id}") && all.includes("POST /v1/items/{other}"), `two distinct templates stay two rows (${all})`);
  ok(all.includes("POST /v1/files/%2Fetc") && !all.some((r) => r.includes("/files//etc") || r === "POST /v1/files/etc"), "a %2F is not decoded into a slash");
  ok(all.includes("POST /v1/blobs/%7Ba%2Fb%7D"), "a segment holding another escape stays as written");
  ok(all.includes("POST /v1/twice/%257Bid%257D") && all.includes("POST /v1/twice/{id}"), "a double-escaped segment stays its own row");
}

// ---- 6. a paid route beside a template that names no price -----------------------
// Reported 2026-12-31: a seller's OpenAPI priced "/api/agents/yields" and left
// "/api/agents/{kind}" without a word on payment. The template read as marked
// free on the status page, though it documents a 402 answer.
{
  const { directoryPriceOf } = await import("../src/tool-directory-price.js");
  const { priceLabel } = await import("../src/index-tools-page.js");
  const paidOp = { summary: "Yields", "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.01" } }, responses: { 200: { description: "ok" }, 402: { description: "Payment Required" } } };
  const kindOp = (extra = {}) => ({ summary: "Any kind", parameters: [{ name: "kind", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } }, ...extra });
  const doc = (paths) => ({ openapi: "3.1.0", info: { title: "t", version: "1" }, paths });
  const op = (rows, route) => rows.find((t) => t.route === route);
  const O = "https://kinds.example";
  const rows = idx.normaliseOpenapiTools(doc({
    "/api/agents/yields": { get: paidOp },
    "/api/agents/{kind}": { get: kindOp() },
    "/api/free/{kind}": { get: kindOp({ "x-payment-required": false }) },
    "/api/quote": { get: { summary: "Quote", responses: { 200: { description: "ok" }, 402: { description: "Payment Required" } } } },
    "/api/status": { get: { summary: "Status", responses: { 200: { description: "ok" } } } },
  }), O);
  ok(op(rows, "/api/agents/yields")?.paid === true, "the priced route reads as paid");
  ok(op(rows, "/api/agents/{kind}")?.paid === undefined, `a template that names no price is not marked free (${op(rows, "/api/agents/{kind}")?.paid})`);
  ok(op(rows, "/api/quote")?.paid === undefined, `nor is a silent route that documents a 402 (${op(rows, "/api/quote")?.paid})`);
  ok(op(rows, "/api/free/{kind}")?.paid === false, "CONTROL: a template the seller marks free stays free");
  ok(op(rows, "/api/status")?.paid === false, "CONTROL: a silent route beside priced ones stays free");
  const shown = { route: "/api/agents/{kind}", price: null, priceUsd: 0, priceKnown: false, urlTemplate: true };
  ok(directoryPriceOf(shown) === null && priceLabel(shown) === "price not published", `the page says its price is not published (${priceLabel(shown)})`);

  const bought = (k) => idx.bazaarItemToTool({ resource: `${O}/api/agents/${k}`, method: "GET", accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: EVM }] }, O);
  const freeTemplate = idx.normaliseOpenapiTools(doc({ "/api/other": { get: paidOp }, "/api/agents/{kind}": { get: kindOp({ "x-payment-required": false }) } }), O);
  const merged = idx.mergeOpenapiIntoBazaar(freeTemplate, [bought("yields")]);
  ok(op(merged, "/api/agents/yields") != null && Number(String(op(merged, "/api/agents/yields").price).replace("$", "")) === 0.01, `a paid route is not folded into a template marked free (${merged.map((t) => t.route)})`);
  ok(op(merged, "/api/agents/{kind}")?.paid === false && op(merged, "/api/agents/{kind}")?.price == null, "and that template stays free, with no price taken from it");

  // A registry names every settled item: a few stand for them, whatever order they come in.
  const many = Array.from({ length: 300 }, (_, i) => bought(`item-${String(i).padStart(3, "0")}`));
  many[200].price = 0.5;
  const routesOf = (list) => idx.mergeOpenapiIntoBazaar(freeTemplate, list).filter((t) => t.route !== "/api/agents/{kind}").map((t) => t.route).sort();
  const few = routesOf([...many, bought("yields")]), turned = routesOf([bought("yields"), ...many].reverse());
  ok(few.length === 6 && few.includes("/api/agents/item-200") && few.join() === turned.join(), `300 paid instances of a free template are listed as 5 rows, the same ones in any order (${few})`);
  const named = idx.mergeOpenapiIntoBazaar(freeTemplate, [...many, bought("yields")], { ownRoutes: [{ route: "/api/agents/yields" }] }).map((t) => t.route);
  ok(named.includes("/api/agents/yields"), "a route the seller names by itself is listed beside them");

  // Through the real crawl, on the seller's own record.
  docs.set(`${O}/.well-known/x402`, { body: JSON.stringify({ x402Version: 2, resources: [{ resource: `${O}/api/agents/yields`, method: "GET", accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: EVM }] }] }) });
  docs.set(`${O}/openapi.json`, { body: JSON.stringify(doc({ "/api/agents/yields": { get: paidOp }, "/api/agents/{kind}": { get: kindOp({ responses: { 200: { description: "ok" }, 402: { description: "Payment Required" } } }) }, "/api/status": { get: { summary: "Status", responses: { 200: { description: "ok" } } } } })) });
  await read(O);
  const detail = idx.sellerDetail(O), y = op(detail.tools, "/api/agents/yields"), k = op(detail.tools, "/api/agents/{kind}");
  ok(y?.priceUsd === 0.01 && y?.paid === true, `?seller= lists the paid route at its price (${y?.priceUsd}, ${y?.paid})`);
  ok(k != null && k.paid !== false && directoryPriceOf(k) !== 0, `?seller= never calls the template free (${k?.paid}, ${k?.price})`);
  ok(detail.paidToolCount === detail.tools.filter((t) => t.paid === true || t.priceKnown).length, `the paid count leaves out the template with no price (${detail.paidToolCount})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
