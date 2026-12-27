#!/usr/bin/env node
// A discovery manifest may write each `resources` entry as one string with the
// verb first: "POST https://seller.example/v1/thing". The reader took a verb
// only before a path ("POST /v1/thing"), so before an absolute URL the whole
// string was read as a path: the row listed as `GET /POST%20https://...`, with
// no price, on a route the seller never served, and the router could not use it.
//
// What is pinned (src/x402-index.js, manifestRowsPassSteps):
//   * a verb before an absolute URL or a path is the row's method, in any
//     letter case and after any run of spaces, and the rest is the reference;
//   * a first word that is not an HTTP verb names no route: the entry is
//     skipped, never read as a path;
//   * a verb-led URL on another host is refused like any other cross-host URL;
//   * a bare path and a bare URL read exactly as before (GET, inferred);
//   * `free_endpoints` entries written the same way name their path;
//   * through the real crawl, an entry stored in the broken shape is replaced
//     by the next read of the seller, on the stored rows and on ?seller=;
//   * an old host whose manifest is served from a new host by permanent
//     redirect reads none of the new host's verb-led URLs as its own routes,
//     and folds into the new host once it holds no row the new host lacks. A
//     registry row the new host does not list still keeps it listed (control).
// Offline: no network, no server.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("manifest-verb-led"));
process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
process.env.ROUTE_PROBE_MIN_INTERVAL_DAYS = "off";
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.REMOVED_ORIGINS_FILE = join(mkdtempSync(join(tmpdir(), "manifest-verb-led-")), "removed-origins.json");
}
const idx = await import("../src/x402-index.js");
await idx.loadGoneRoutes();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const O = "https://seller.example";
const rowsOf = (resources, extra = {}) => idx.normaliseManifestTools({ x402Version: 2, name: "Seller", resources, ...extra }, O);
const addr = (rows) => rows.map((t) => `${t.method} ${t.route}`).sort();

// ---------------------------------------------------------------- the shapes
{
  const rows = rowsOf([`POST ${O}/v1/thing`]);
  ok(same(addr(rows), ["POST /v1/thing"]), `a verb before an absolute URL is the method, the URL the route (${addr(rows)})`);
  ok(rows[0].methodInferred === undefined, "and the method is the seller's word, not a default");
  ok(rows[0].slug === "v1-thing" && rows[0].seller === O, `the slug is the path's (${rows[0].slug})`);
  ok(!rows.some((t) => /%20|https?:/i.test(t.route)), "no row carries the verb or the host in its route");
}
ok(same(addr(rowsOf(["POST /v1/thing"])), ["POST /v1/thing"]), "a verb before a path reads as before");
ok(same(addr(rowsOf([`post ${O}/v1/a`, "delete /v1/b", `Patch   ${O}/v1/c`, `PUT\t${O}/v1/d`])), ["DELETE /v1/b", "PATCH /v1/c", "POST /v1/a", "PUT /v1/d"]),
  "a lower-case or mixed-case verb, and any run of spaces, read the same");
ok(same(addr(rowsOf([`GET ${O}/v1/thing?product=basic`, `GET ${O}/v1/thing?product=full`])), ["GET /v1/thing?product=basic", "GET /v1/thing?product=full"]),
  "the query string stays on the route");
{
  const rows = rowsOf([`FETCH ${O}/v1/thing`, "BUY /v1/other", `POSTED ${O}/v1/third`]);
  ok(rows.length === 0, `a first word that is not an HTTP verb names no route (${addr(rows)})`);
}
{
  const rows = rowsOf([`POST https://other.example/v1/thing`, `POST ${O}/v1/ours`, `GET https://seller.example.other.example/v1/x`]);
  ok(same(addr(rows), ["POST /v1/ours"]), `a verb-led URL on another host is refused (${addr(rows)})`);
}
{
  const rows = rowsOf(["/v1/plain", `${O}/v1/bare-url`]);
  ok(same(addr(rows), ["GET /v1/bare-url", "GET /v1/plain"]) && rows.every((t) => t.methodInferred === true), "a bare path and a bare URL are unchanged: GET, inferred");
}
ok(rowsOf([`POST ${O}/`, `GET ${O}/.well-known/x402`, "POST ftp://seller.example/v1/x", "POST v1/thing", `POST GET ${O}/v1/x`]).length === 0, "a verb before the root, a non-tool path, another scheme, a bare word or a second verb lists nothing");
ok(same(addr(rowsOf(["v1/relative", "/v1/has space"])), ["GET /v1/has%20space", "GET /v1/relative"]), "control: an entry with no leading word before a path or URL reads as before");
{
  // Verb-led strings beside one priced object on the same path: the string
  // rows borrow its price, as a "VERB /path" string always has.
  const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
  const rows = idx.normaliseManifestTools({ x402Version: 2, resources: [`POST ${O}/v1/thing`], endpoints: [{ path: "/v1/thing", name: "Thing", price: "$0.005", accepts }] }, O);
  ok(rows.length === 1 && rows[0].method === "POST" && String(rows[0].price) === "$0.005", `a verb-led string takes the price its path's object lists (${JSON.stringify(rows.map((t) => [t.method, t.route, t.price]))})`);
}
{
  const tools = [{ route: "/v1/free", method: "GET" }, { route: "/v1/paid", method: "GET", price: 0.01 }, { route: "/v1/other", method: "GET" }];
  const kept = idx.dropDeclaredFreeEndpoints(tools, { free_endpoints: [`GET ${O}/v1/free`, "get /v1/paid"] }).map((t) => t.route);
  ok(same(kept, ["/v1/paid", "/v1/other"]), `a free endpoint written verb-first before a URL names its path (${kept})`);
}

// ---------------------------------------------------------------- the crawl
const PAY = "0x000000000000000000000000000000000000dEaD";
const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
const docs = new Map();
idx.__setCrawlFetchForTest(async (url) => {
  const d = docs.get(url);
  if (!d) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  return { html: d.body, finalUrl: d.finalUrl || url, validators: null };
});
idx.__setProbeFetchForTest(async () => new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64") } }));
const cache = idx._cacheForTests();
const read = (o, opts = {}) => idx.__crawlSellerForTest(o, { scheduled: false, ...opts });
const stored = (o) => addr(cache.get(o)?.tools || []);
const detail = (o) => addr(idx.sellerDetail(o)?.tools || []);
// A row as the earlier reader stored one verb-led entry.
const brokenRow = (o, target, path) => {
  const route = `/POST%20${target}${path}`;
  return { seller: o, method: "GET", methodInferred: true, route, slug: route.slice(1).replace(/\//g, "-"), name: route, description: "", category: "other", tags: [], price: null, declared: true, manifestListed: true };
};
const brokenEntry = (o, target, paths, extra = {}) => ({
  manifest: { name: "Seller" }, tools: paths.map((p) => brokenRow(o, target, p)), fetchedAt: Date.now() - 3_600_000, error: null, history: [1, 1, 1],
  discoveryPath: "/.well-known/x402", originResponded: true, ...extra,
});

// 1. A seller stored in the broken shape: the next read replaces every row.
for (const scheduled of [false, true]) {
  const S = `https://stale-${scheduled ? "scheduled" : "asked"}.example`;
  const paths = ["/v1/alpha", "/v1/beta", "/v1/gamma"];
  cache.set(S, brokenEntry(S, S, paths));
  ok(stored(S).every((a) => a.startsWith("GET /POST%20")), "control: the stored rows are the broken ones");
  docs.set(`${S}/.well-known/x402`, { body: JSON.stringify({ x402Version: 2, name: "Seller", resources: paths.map((p) => `POST ${S}${p}`) }) });
  await read(S, { scheduled });
  ok(same(stored(S), paths.map((p) => `POST ${p}`)), `a ${scheduled ? "scheduled" : "registration"} read replaces them with the routes the manifest names (${stored(S)})`);
  ok(same(detail(S), paths.map((p) => `POST ${p}`)), `and ?seller= lists only those (${detail(S)})`);
  ok(!cache.get(S).tools.some((t) => /%20/.test(t.route) || /%20/.test(t.slug)), "no broken row or slug stays beside them");
  ok(cache.get(S).tools.every((t) => t.declared === true && t.manifestListed === true && t.methodInferred === undefined), "each is declared, manifest-listed and carries the seller's verb");
  ok(cache.get(S).tools.every((t) => Number(t.price) === 0.005), `each takes its price from the route's live 402 (${cache.get(S).tools.map((t) => t.price)})`);
  ok(idx._withdrawnCount(S) === 0, "the replaced paths leave with the rebuild and hold no withdrawn mark");
  await read(S, { scheduled });
  ok(same(stored(S), paths.map((p) => `POST ${p}`)), "a second read holds the same rows");
}

// 2. An old host whose manifest is the new host's, by permanent redirect.
{
  const NEW = "https://new-home.example", OLD = "https://old-home.example";
  const paths = ["/v1/alpha", "/v1/beta"];
  const body = JSON.stringify({ x402Version: 2, name: "Seller", resources: paths.map((p) => `POST ${NEW}${p}`) });
  docs.set(`${NEW}/.well-known/x402`, { body });
  docs.set(`${OLD}/.well-known/x402`, { body, finalUrl: `${NEW}/.well-known/x402` });
  cache.set(NEW, brokenEntry(NEW, NEW, paths));
  cache.set(OLD, brokenEntry(OLD, NEW, paths, { redirectedTo: NEW }));
  const registryRow = (r) => ({ seller: OLD, method: "POST", route: r, slug: r.slice(1).replace(/\W/g, "-"), name: `registry ${r}`, description: "", price: 0.005, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": PAY } });
  // The registry holds one row the new host lists and one it does not.
  idx.__testSetBazaarTools(OLD, [registryRow("/v1/alpha"), registryRow("/v1/only-old")]);
  await read(NEW);
  await read(OLD);
  ok(same(stored(NEW), paths.map((p) => `POST ${p}`)), `the new host lists its routes (${stored(NEW)})`);
  ok(cache.get(OLD).redirectedTo === NEW, "the old host's redirect is recorded");
  ok(same(stored(OLD), ["POST /v1/alpha", "POST /v1/only-old"]), `the old host keeps only its registry rows: the new host's URLs are not its routes (${stored(OLD)})`);
  ok(!idx.computeAliasOrigins(cache).has(OLD), "control: a row the new host does not list keeps the old host listed");
  idx.__testSetBazaarTools(OLD, [registryRow("/v1/alpha")]);
  await read(OLD);
  ok(same(stored(OLD), ["POST /v1/alpha"]), `with that row gone the old host holds only a route the new host lists (${stored(OLD)})`);
  ok(idx.computeAliasOrigins(cache).has(OLD) && !idx.computeAliasOrigins(cache).has(NEW), "and it folds into the new host");
  idx.__testSetBazaarTools(OLD, []);
  await read(OLD);
  ok(stored(OLD).length === 0 && idx.computeAliasOrigins(cache).has(OLD), "an old host left with no row of its own folds too");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
