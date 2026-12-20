#!/usr/bin/env node
// One operation is one row of a seller's listing (src/operation-rows.js, run
// where every entry is stored, and the manifest merge in src/x402-index.js).
// Reported by the seller's-eye check: one route listed twice because two
// sources spell its template differently, and one verb and route listed twice
// because a registry row names no verb. Pinned here, on stub sellers:
//   * the two spellings, and the registry row beside the document's, are one
//     row, with the seller's spelling and words, every network and payee, the
//     settled history and the documentation link;
//   * price: a live 402, then the seller's documents, then the registry; a
//     registry price that differs is kept beside it as priceConflict;
//   * what stays apart: several tools on one endpoint, two queries, two verbs,
//     two template names, two prices from one document; a free verb never
//     takes the price of a registry row whose verb was guessed;
//   * an entry stored before this rule comes out right when it is stored
//     again (a restart), a capped list is left as it is, the fold is
//     idempotent, and unchanged documents are still reused;
//   * the manifest's own price, chains and payees reach the row of its verb.
// Offline: no network, no server.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
import { oursMs } from "./lib/ours-clock.js";
Object.assign(process.env, ownStoreEnv("one-operation"));
process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
process.env.ROUTE_PROBE_MIN_INTERVAL_DAYS = "off";
const idx = await import("../src/x402-index.js");
const fold = await import("../src/operation-rows.js").catch(() => ({ foldOperationRows: (t) => t, operationRoute: (r) => r }));
const { foldOperationRows, operationRoute } = fold;
await idx.loadGoneRoutes();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const show = (v) => String(JSON.stringify(v)).slice(0, 400);
const BASE = "eip155:8453", POLYGON = "eip155:137";
const W1 = "0x" + "a1".repeat(20), W2 = "0x" + "b2".repeat(20);
const O = "https://one-op.example.test";
const cache = idx._cacheForTests();
/** The rows the index holds after storing `tools`, as a restart stores them. */
const stored = (tools, extra = {}) => { cache.set(O, { tools, fetchedAt: Date.now(), history: [1], ...extra }); const out = cache.get(O).tools; cache.delete(O); return out; };
const doc = (x) => ({ seller: O, method: "GET", route: "/v1/a", name: "A", description: "The seller's words.", tags: ["t"], category: "data", price: "$0.01", originDeclaredPrice: 0.01, paid: true, declared: true, ...x });
const reg = (x) => ({ seller: O, method: "POST", route: "/v1/a", name: "/v1/a", description: "The registry's words.", tags: [], category: "other", price: 0.02, provenance: "bazaar", networks: [BASE], payToByNetwork: { [BASE]: W1 }, quality: { calls30d: 40, payers30d: 7 }, ...x });

// ---- 1. one route in several spellings
{
  ok(operationRoute("/v1/:id/x/%7Bname%7D/") === "/v1/{id}/x/{name}" && operationRoute("/v1/{id}?a=:b") === "/v1/{id}?a=:b", "a route is compared with its templates in one form, its query as written");
  const rows = stored([
    doc({ route: "/v1/block/{id}" }),
    doc({ route: "/v1/block/:id", name: "/v1/block/:id", description: "", price: null, originDeclaredPrice: undefined, networks: [BASE, POLYGON], payToByNetwork: { [BASE]: W1, [POLYGON]: W2 }, manifestListed: true }),
    doc({ route: "/v1/block/%7Bid%7D", name: "/v1/block/%7Bid%7D", sellerDocsUrl: `${O}/docs/block` }),
  ]);
  ok(rows.length === 1, `"{id}", ":id" and "%7Bid%7D" are one row (${rows.map((t) => t.route)})`);
  const [t] = rows;
  ok(t.route === "/v1/block/{id}" && t.name === "A" && t.description === "The seller's words.", `the row keeps the template and the seller's words (${t.route}, ${t.name})`);
  ok(show(t.networks) === show([BASE, POLYGON]) && t.payToByNetwork?.[POLYGON] === W2 && t.sellerDocsUrl === `${O}/docs/block` && t.manifestListed === true, `every network, payee and link is kept (${show(t)})`);
  ok(t.priceConflict === undefined && t.price === "$0.01", "one price is no conflict");
  const [lone] = stored([doc({ route: "/v1/item/%7Bsku%7D", name: "/v1/item/%7Bsku%7D" })]);
  ok(lone.route === "/v1/item/{sku}" && lone.name === "/v1/item/{sku}", `a lone row stored with an escaped template is read back as written (${lone.route})`);
  ok(stored([doc({ route: "/v1/%2Fetc/%7Ba%7D.json" })])[0].route === "/v1/%2Fetc/%7Ba%7D.json", "CONTROL: any other escape stays as written");
}

// ---- 2. the registry's row beside the document's
{
  const rows = stored([reg({ methodInferred: true }), doc({ method: "POST", networks: [POLYGON], payToByNetwork: { [POLYGON]: W2 } }), doc({ method: "GET", price: null, originDeclaredPrice: undefined, paid: false })]);
  const posts = rows.filter((t) => t.method === "POST"), gets = rows.filter((t) => t.method === "GET");
  ok(posts.length === 1 && gets.length === 1, `a registry row and the document's are one row (${rows.map((t) => `${t.method} ${t.price}`)})`);
  const [t] = posts;
  ok(t.price === "$0.01" && t.priceConflict === true && t.priceResolvedFrom === "origin" && t.priceObservations.bazaar === 0.02 && t.priceObservations.origin === 0.01, `the seller's declared price wins and both are kept (${show(t)})`);
  ok(t.provenance === "bazaar" && t.quality?.calls30d === 40, "the settled history stays on the row");
  ok([BASE, POLYGON].every((n) => t.networks.includes(n)) && t.payToByNetwork[BASE] === W1 && t.payToSourceByNetwork[BASE] === "registry" && t.payToSourceByNetwork[POLYGON] === "origin", `networks and payees of both, each with its source (${show(t.payToSourceByNetwork)})`);
  ok(t.description === "The seller's words." && t.methodInferred === undefined, "the seller's words and verb stand");
  ok(gets[0].paid === false && gets[0].price === null && !gets[0].quality, "the free GET beside it is untouched");

  const now = Date.now();
  const [live] = stored([reg({ price: 0.03, quoteSource: "live-402", quoteObservedAt: now }), doc({ method: "POST" })]);
  ok(live.price === 0.03 && live.quoteSource === "live-402" && live.quoteObservedAt === now && live.priceResolvedFrom === "live" && live.originDeclaredPrice === 0.01, `a live 402 outranks both (${show(live)})`);
  const [aged] = stored([reg({ price: 0.03, quoteSource: "live-402" }), doc({ method: "POST" })]);
  ok(aged.price === "$0.01" && aged.quoteSource === undefined, "a carried quote with no time of its own does not");
  const [payee] = stored([reg({}), doc({ method: "POST", payToByNetwork: { [BASE]: W2 } })]);
  ok(payee.payToByNetwork[BASE] === W2 && payee.payToSourceByNetwork[BASE] === "origin", "the seller's payee outranks the registry's on one network");
  const [read] = stored([reg({ networks: [BASE, POLYGON] }), doc({ method: "POST", networks: [BASE], networksVerifiedAt: now, networksVerifiedMethod: "POST" })]);
  ok(show(read.networks) === show([BASE]) && read.networksVerifiedAt === now, "the chains this verb's own live read offered stand");

  // The registry guessed POST; the seller gives POST free and prices the GET.
  const guess = stored([reg({ methodInferred: true, price: 0.01 }), doc({ method: "POST", price: null, originDeclaredPrice: undefined, paid: false }), doc({ method: "GET" })]);
  const free = guess.filter((t) => t.method === "POST");
  ok(free.length === 1 && free[0].price === null && free[0].paid === false, `a free verb never takes the price of a guessed verb (${show(guess.map((t) => [t.method, t.price, t.paid]))})`);
}

// ---- 3. what stays apart
{
  const tools = [reg({ route: "/mcp", description: "Tool one.", price: 0.01 }), reg({ route: "/mcp", description: "Tool two.", price: 0.02 }), reg({ route: "/mcp", description: "Tool three.", price: 0.02 }), doc({ method: "POST", route: "/mcp", price: "$0.005" })];
  ok(stored(tools).length === 4, "several tools sold on one endpoint stay several rows");
  ok(stored([...tools, reg({ route: "/mcp", description: "Tool two.", price: 0.02 })]).length === 4, "the same tool recorded twice is one");
  const apart = [doc({ route: "/v1/a?plan=pro" }), doc({ route: "/v1/a?plan=basic" }), doc({}), doc({ method: "PUT" }), doc({ route: "/v1/b/{id}" }), doc({ route: "/v1/b/{slug}" })];
  ok(stored(apart).length === apart.length, "two queries, two verbs and two template names stay apart");
  ok(stored([doc({ description: "Small." }), doc({ description: "Large.", price: "$0.05" })]).length === 2, "one route given two prices in one spelling stays two offers");
  for (const pair of [["{id}", ":id"], [":id", "{id}"]]) {
    const two = stored([doc({ route: `/v1/p/${pair[0]}`, price: "$0.01" }), doc({ route: `/v1/p/${pair[1]}`, price: "$0.50" })]);
    ok(two.length === 2 && two.map((t) => t.price).join() === "$0.01,$0.50", `and so it does spelled two ways, ${pair[0]} first (${two.map((t) => t.price)})`);
  }
  // A document that spells one route in many ways, each on networks of its own, costs no more than its size.
  {
    const spell = (i) => "/v1/many" + [...Array(11)].map((_, b) => ((i >> b) & 1 ? `/:p${b}` : `/{p${b}}`)).join("");
    const many = [...Array(2000)].map((_, i) => { const nets = [...Array(10)].map((_, n) => `eip155:${1_000_000 + i * 10 + n}`); return doc({ route: spell(i), networks: nets, payToByNetwork: Object.fromEntries(nets.map((x) => [x, W1])) }); });
    const t0 = process.cpuUsage(), one = foldOperationRows(many), used = process.cpuUsage(t0);
    const ms = (used.user + used.system) / 1000;
    ok(one.length === 1 && one[0].networks.length === 64 && Object.keys(one[0].payToByNetwork).length === 64 && ms < 1_000, `2,000 spellings of one route on 20,000 networks fold in bounded work (${Math.round(ms)} ms, ${one[0].networks.length} networks kept)`);
    const offers = [...Array(5000)].map((_, i) => reg({ route: "/mcp", description: `Tool ${i}.`, price: 0.01 }));
    const t1 = process.cpuUsage(), kept = foldOperationRows(offers), took = process.cpuUsage(t1);
    const long = [...Array(1500)].map((_, i) => reg({ route: "/mcp", description: "x".repeat(17_000) + String(i).padStart(6, "0"), price: 0.01 }));
    const t2 = process.cpuUsage(), all = foldOperationRows([...long, long[3]]), ran = process.cpuUsage(t2);
    ok(all.length === 1500 && (ran.user + ran.system) / 1000 < 600, `1,500 offers with long descriptions of one length are read once each, and a repeat is still one offer (${Math.round((ran.user + ran.system) / 1000)} ms)`);
    ok(kept.length === 5000 && (took.user + took.system) / 1000 < 250, `5,000 offers recorded on one endpoint are read once each (${Math.round((took.user + took.system) / 1000)} ms)`);
  }
  for (const flip of [false, true]) {
    const two = [doc({ route: "/v1/q/{id}", price: null, pricing: "per request" }), doc({ route: "/v1/q/:id", price: "$0.50" })];
    const got = stored(flip ? two.reverse() : two);
    ok(got.length === 2 && got.some((t) => t.price === "$0.50"), `a price beside a per-request row of the same route stays listed (${flip ? "price first" : "per request first"})`);
  }
  const plain = [doc({}), doc({ route: "/v1/c" })];
  ok(foldOperationRows(plain) === plain, "a list with nothing to fold is answered as it is");
  const once = stored([reg({ methodInferred: true }), doc({ method: "POST" })]);
  ok(show(stored(once)) === show(once), "storing a folded list again changes nothing");
  const { SELLER_TOOL_CAP } = await import("../src/seller-tool-cap.js");
  const capped = [reg({}), doc({ method: "POST" }), ...Array.from({ length: SELLER_TOOL_CAP - 2 }, (_, i) => doc({ route: `/v1/y/${i}` }))];
  ok(stored(capped, { toolsCapped: true, toolsTotal: SELLER_TOOL_CAP * 2 }).length === SELLER_TOOL_CAP, "a list cut at the cap is left as it is");
  const big = Array.from({ length: 5000 }, (_, i) => doc({ route: `/v1/x/${i >> 1}`, method: "POST", ...(i % 2 ? { provenance: "bazaar" } : {}) }));
  let best = Infinity, n = 0;
  for (let i = 0; i < 5; i++) { const t0 = oursMs(); n = foldOperationRows(big).length; best = Math.min(best, oursMs() - t0); }
  ok(n === 2500 && best < 100, `2,500 pairs fold in one short pass (${best.toFixed(1)} ms)`);
}

// ---- 4. the manifest merge
const accepts = (amount, networks = [BASE], payTo = W1) => networks.map((network) => ({ scheme: "exact", network, amount, asset: network === BASE ? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" : "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", payTo, maxTimeoutSeconds: 60 }));
const manifest = (...resources) => idx.normaliseManifestTools({ x402Version: 2, resources: resources.map((r) => ({ description: "Words.", ...r, resource: `${O}${r.resource}` })) }, O);
{
  const [t] = idx.mergeManifestIntoTools(manifest({ resource: "/v1/a", method: "POST", price: "$0.01", accepts: accepts("10000", [BASE, POLYGON]) }), [reg({})]);
  ok(t.price === 0.01 && t.priceConflict === true && t.priceObservations.bazaar === 0.02 && t.originDeclaredPrice === 0.01, `a registry's price gives way to the manifest's for that verb, marked (${show(t)})`);
  ok([BASE, POLYGON].every((n) => t.networks.includes(n)) && t.payToByNetwork[POLYGON] === W1, `a chain the manifest adds is listed with its payee (${show(t.networks)})`);
  const [live] = idx.mergeManifestIntoTools(manifest({ resource: "/v1/a", method: "POST", price: "$0.01", accepts: accepts("10000") }), [reg({ quoteSource: "live-402", quoteObservedAt: Date.now() })]);
  ok(live.price === 0.02 && !live.priceConflict, "CONTROL: a live 402's price stands");
  const two = idx.mergeManifestIntoTools(manifest({ resource: "/mcp", method: "POST", price: "$0.01", accepts: accepts("10000") }), [reg({ route: "/mcp", price: 0.03 }), reg({ route: "/mcp", price: 0.04 })]);
  ok(two.map((x) => x.price).join() === "0.03,0.04", "CONTROL: two offers on one endpoint keep their own prices");

  const silent = doc({ method: "POST", price: null, originDeclaredPrice: undefined, paid: false });
  const [paid] = idx.mergeManifestIntoTools(manifest({ resource: "/v1/a", method: "POST", price: "$0.02", accepts: accepts("20000") }), [{ ...silent }]);
  ok(paid.price === "$0.02" && paid.paid === true, `a verb the manifest prices is not listed free because the OpenAPI is silent (${show([paid.price, paid.paid])})`);
  const other = idx.mergeManifestIntoTools(manifest({ resource: "/v1/a", method: "POST", price: "$0.02", accepts: accepts("20000") }), [{ ...silent }, { ...silent, method: "GET" }]);
  ok(other.find((x) => x.method === "GET").price === null && other.find((x) => x.method === "GET").paid === false, "CONTROL: the free verb beside it stays free");

  const variants = idx.mergeManifestIntoTools(manifest({ resource: "/v1/a" }, { resource: "/v1/a?kind=x" }), [doc({ networks: [BASE], payToByNetwork: { [BASE]: W2 } })]);
  ok(variants.length === 2 && variants.every((x) => x.price === "$0.01" && x.networks?.includes(BASE) && x.payToByNetwork?.[BASE] === W2), `variants that state no price keep the one the OpenAPI operation declares (${show(variants.map((x) => [x.route, x.price, x.networks]))})`);
}

// ---- 5. the crawl: one row, reused when the documents are unchanged; a
// manifest and an OpenAPI that spell one template apart do not withdraw it
{
  const docs = new Map();
  idx.__setCrawlFetchForTest(async (url) => {
    if (url.endsWith("/robots.txt")) return { html: "User-agent: *\nAllow: /\n", finalUrl: url, validators: null };
    const d = docs.get(url);
    if (!d) throw Object.assign(new Error("HTTP 404"), { statusCode: 422, upstreamStatus: 404 });
    return { html: JSON.stringify(d), finalUrl: url, validators: { etag: `"${url.length}"` } };
  });
  idx.__setProbeFetchForTest(async () => new Response("{}", { status: 400 }));
  docs.set(`${O}/.well-known/x402`, { x402Version: 2, resources: [{ resource: `${O}/v1/zip/:zip`, method: "GET", price: "$0.01", accepts: accepts("10000") }] });
  docs.set(`${O}/openapi.json`, { openapi: "3.0.0", info: { title: "One", version: "1" }, paths: { "/v1/zip/{zip}": { get: { summary: "By zip", "x-payment-info": { price: "0.01" }, parameters: [{ name: "zip", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" }, 402: { description: "pay" } } } } } });
  const crawl = async () => { idx.__resetRobotsCacheForTest(); await idx.__crawlSellerForTest(O, { scheduled: false }); return cache.get(O); };
  for (let i = 1; i <= 3; i++) {
    const rows = (await crawl())?.tools || [];
    ok(rows.length === 1 && rows[0].route === "/v1/zip/{zip}" && rows[0].networks?.includes(BASE), `crawl ${i}: one row on the template, with the manifest's chain (${show(rows.map((t) => [t.route, t.networks]))})`);
  }
  cache.delete(O);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
