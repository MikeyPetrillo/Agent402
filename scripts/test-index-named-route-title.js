#!/usr/bin/env node
// Two seller reports, through the real crawl with stub documents:
//   * a manifest that names no seller takes the title of the seller's own
//     OpenAPI, not the host (a manifest's own name still wins);
//   * a path the manifest names by itself ("/api/agents/yields") keeps its own
//     row and settled history beside an OpenAPI template that also covers it
//     ("/api/agents/{kind}"), and the template's price does not depend on the
//     order the registry sends its instances in;
//   * a price that depends on the item is never given as the one price: the
//     JSON marks it (priceVaries, priceFromUsd) and the pages say "from".
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("named-route-title"));
process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
process.env.ROUTE_PROBE_MIN_INTERVAL_DAYS = "off";
const idx = await import("../src/x402-index.js");
const { priceLabel } = await import("../src/index-tools-page.js");
await idx.loadGoneRoutes();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const docs = new Map();
idx.__setCrawlFetchForTest(async (url) => {
  if (!docs.has(url)) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  return { html: JSON.stringify(docs.get(url)), finalUrl: url, validators: null };
});
idx.__setProbeFetchForTest(async () => new Response("{}", { status: 400 }));
const cache = idx._cacheForTests();
const PAY_TO = "0x000000000000000000000000000000000000bEEF";
const accepts = (micro) => [{ scheme: "exact", network: "eip155:8453", amount: String(micro), asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO }];
const crawl = async (O, { name, title = "Harbor Data API", registry = [], manifest = true } = {}) => {
  const entry = { method: "GET", path: "/api/agents/yields", name: "Yields", description: "Yield agents.", priceUsd: 0.02, accepts: accepts(20000) };
  if (manifest) docs.set(`${O}/.well-known/x402`, { version: 1, ...(name ? { name } : {}), resourceCatalog: [entry] }); else docs.delete(`${O}/.well-known/x402`);
  docs.set(`${O}/openapi.json`, { openapi: "3.1.0", info: { title, version: "1" }, paths: { "/api/agents/{kind}": { get: { summary: "Agents of one kind", parameters: [{ name: "kind", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" }, 402: { description: "pay" } } } } } });
  idx.__testSetBazaarTools(O, registry.map(([path, micro]) => idx.bazaarItemToTool({ resource: `${O}${path}`, method: "GET", accepts: accepts(micro) }, O)));
  await idx.__crawlSellerForTest(O, { scheduled: false });
  return cache.get(O);
};
const row = (e, route) => (e?.tools || []).filter((t) => t.route === route);
const usd = (t) => Number(String(t?.price ?? "").replace("$", ""));

ok((await crawl("https://no-name.example"))?.manifest?.name === "Harbor Data API", "a manifest with no name: the seller is named by its own API title");
ok((await crawl("https://has-name.example", { name: "Harbor" }))?.manifest?.name === "Harbor", "the manifest's own name wins");
ok(!(await crawl("https://default-title.example", { title: "FastAPI" }))?.manifest?.name, "a framework's default title is no name");

const REG = [["/api/agents/yields", 20000], ["/api/agents/risk", 70000], ["/api/agents/audit", 30000]];
const seen = [];
for (const [i, registry] of [REG, [...REG].reverse(), [REG[1], REG[0], REG[2]]].entries()) {
  const e = await crawl(`https://kinds-${i}.example`, { registry });
  const own = row(e, "/api/agents/yields"), kind = row(e, "/api/agents/{kind}");
  ok(own.length === 1 && own[0].provenance === "bazaar" && usd(own[0]) === 0.02, `order ${i}: the named route keeps its own row, its price and its settled history (${own.map((t) => `${t.price} ${t.provenance}`)})`);
  ok(kind.length === 1 && e.tools.length === 2, `order ${i}: every other instance is the template's one row (${e.tools.map((t) => t.route)})`);
  seen.push(usd(kind[0]));
  const told = idx.sellerDetail(`https://kinds-${i}.example`), shown = (told?.tools || []).find((t) => t.route === "/api/agents/{kind}"), fixed = (told?.tools || []).find((t) => t.route === "/api/agents/yields");
  ok(shown?.priceVaries === true && shown.priceFromUsd === 0.03 && priceLabel(shown) === "from $0.03" && /priceVaries/.test(told.pricingLegend), `order ${i}: a price that varies by item is marked in the JSON and shown as "from" (${shown && priceLabel(shown)})`);
  ok(fixed && !("priceVaries" in fixed) && priceLabel(fixed) === "$0.02", `order ${i}: a route with one price shows it (${fixed && priceLabel(fixed)})`);
}
ok(new Set(seen).size === 1 && seen[0] === 0.07, `the template's price is the same in any order (${seen})`);

ok(priceLabel({ price: 0.3, priceUsd: 0.3, priceKnown: true, pricing: "per-request", priceVaries: true }) === "varies, last quote $0.30", "a route quoted per request with no known floor is marked as varying");

// The manifest cannot be read for one crawl: its route stays listed.
const O = "https://kinds-0.example";
const later = await crawl(O, { registry: REG, manifest: false });
ok(row(later, "/api/agents/yields").length === 1 && row(later, "/api/agents/{kind}").length === 1, `a crawl that misses the manifest keeps the named route (${(later?.tools || []).map((t) => t.route)})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
