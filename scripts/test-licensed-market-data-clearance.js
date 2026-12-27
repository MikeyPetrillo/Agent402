// test-licensed-market-data-clearance - the operator clears licensed market
// data one seller at a time or one route at a time
// (src/licensed-market-data.js, scripts/market-data-clearance-hash.js).
//
//   (a) both lists ship empty, and nothing is cleared with neither setting;
//   (b) a route digest clears exactly that route: its method, its origin and
//       its path, the query left out; no other route of the seller;
//   (c) a seller that sells public figures beside a licensed feed is cleared
//       route by route (fixture rows of one host);
//   (d) the seller list still clears a whole seller, and the two lists add;
//   (e) a route digest lifts no other hand-off family and no restricted venue;
//   (f) the operator's helper prints the digests the server matches, and no
//       served module prints one;
//   (g) a seller that states a source, a license and terms in every field a
//       listing could carry is still listed only until the operator clears it.
//
//   node scripts/test-licensed-market-data-clearance.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELLERS = "ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES", ROUTES = "ROUTER_MARKET_DATA_CLEARED_ROUTE_HASHES";
const saved = { [SELLERS]: process.env[SELLERS], [ROUTES]: process.env[ROUTES] };
const setEnv = (name, v) => { if (v === undefined || v === null) delete process.env[name]; else process.env[name] = v; };
setEnv(SELLERS); setEnv(ROUTES);

const LMD = await import("../src/licensed-market-data.js");
const { handOffFamilyOf, handOffGap } = await import("../src/capability-gaps.js");
const { dispatchEligibility } = await import("../src/dispatch-eligibility.js");
const { clearanceLines } = await import("./market-data-clearance-hash.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const ORIGIN = "https://api.seller-a.example";
const row = (path, name, extra = {}) => ({ slug: path.replace(/^\/+/, "").replace(/\//g, "-"), name, route: path, method: "GET", url: `${ORIGIN}${path}`, seller: ORIGIN, ...extra });
const QUOTE = row("/v1/stock-quote", "Stock quote"), HISTORY = row("/v1/stock-history", "Stock price history"), CHAIN = row("/v1/options-chain", "Options chain");
const licensed = (r) => handOffFamilyOf(r)?.licensed === true;

// ------------------------------------------------------------------ (a) empty at ship
ok(LMD.__shippedClearedCountForTests() === 0 && LMD.__shippedClearedRouteCountForTests() === 0 && LMD.marketDataClearedCount() === 0, "both clearance lists ship empty");
ok(LMD.MARKET_DATA_CLEARED_ENV === SELLERS && LMD.MARKET_DATA_CLEARED_ROUTES_ENV === ROUTES, "the two settings are named for sellers and for routes");
ok([QUOTE, HISTORY, CHAIN].every(licensed) && !LMD.marketDataRouteCleared(QUOTE), "with neither setting every listing in the category is listed only");

// ------------------------------------------------------------------ the key and the digest
ok(LMD.marketDataRouteKey(QUOTE) === "GET https://api.seller-a.example/v1/stock-quote", `a route's key is its method, origin and path (${LMD.marketDataRouteKey(QUOTE)})`);
ok(LMD.marketDataRouteKey("https://API.Seller-A.example:443/v1/stock-quote?symbol=X#top") === LMD.marketDataRouteKey(QUOTE), "the host is lowercased, a default port dropped, a query and a fragment left out");
ok(LMD.marketDataRouteKey({ seller: ORIGIN, route: "/v1/stock-quote", method: "get" }) === LMD.marketDataRouteKey(QUOTE) && LMD.marketDataRouteKey({ origin: `${ORIGIN}/`, route: "/v1/stock-quote" }) === LMD.marketDataRouteKey(QUOTE), "a listing with a seller or an origin and a route reads the same, and the method defaults to GET");
ok(LMD.marketDataRouteKey(`${ORIGIN}/v1/Stock-Quote`) !== LMD.marketDataRouteKey(QUOTE) && LMD.marketDataRouteKey(`${ORIGIN}/v1/stock-quote/`) !== LMD.marketDataRouteKey(QUOTE), "the path is kept as served: its case and a trailing slash count");
ok(/^[0-9a-f]{20}$/.test(LMD.marketDataRouteDigest(QUOTE)) && LMD.marketDataRouteDigest(QUOTE) === LMD.__digestForTests("GET https://api.seller-a.example/v1/stock-quote"), "the digest is the seller list's: sha256, first 20 hex");
for (const bad of [null, undefined, 7, "", "api.seller-a.example/v1/x", "ftp://seller-a.example/x", "https://user:pw@seller-a.example/x", {}, { url: 5 }, { seller: ORIGIN }, { seller: ORIGIN, route: "v1/x" }, { seller: ORIGIN, route: "//other.example/x" }, { url: `${ORIGIN}/x`, method: "GET /y" }, { url: `https://seller-a.example/${"a".repeat(3000)}` }]) {
  let threw = null, key;
  try { key = LMD.marketDataRouteKey(bad); LMD.marketDataRouteCleared(bad); } catch (e) { threw = e; }
  ok(!threw && key === "" && LMD.marketDataRouteDigest(bad) === "", `a route that cannot be read has no key: ${JSON.stringify(bad)?.slice(0, 60)}`);
}

// ------------------------------------------------------------------ (b) one route
setEnv(ROUTES, LMD.marketDataRouteDigest(QUOTE));
ok(!licensed(QUOTE) && LMD.marketDataRouteCleared(QUOTE) && LMD.marketDataClearedCount() === 1, "a route on the list is bought");
ok(licensed(HISTORY) && licensed(CHAIN), "the seller's other routes in the category are still listed only");
ok(licensed({ ...QUOTE, method: "POST" }), "the same path under another method is still listed only");
ok(licensed({ ...QUOTE, url: "https://api.seller-b.example/v1/stock-quote", seller: "https://api.seller-b.example" }) && licensed({ ...QUOTE, url: "https://seller-a.example/v1/stock-quote", seller: "https://seller-a.example" }) && licensed({ ...QUOTE, url: "https://x.api.seller-a.example/v1/stock-quote" }), "the same path at another seller, at the parent domain or at a subdomain is still listed only");
ok(licensed({ ...QUOTE, url: "http://api.seller-a.example/v1/stock-quote" }), "the same route over plain http is another route");
ok(!licensed({ ...QUOTE, url: `${ORIGIN}/v1/stock-quote?symbol=X` }), "a query on the listed URL does not change the route");
ok(!licensed({ ...QUOTE, slug: "tool-1", matchSlug: "stock-quote" }), "a router row read on the seller's own slug is cleared by the same route");
ok(licensed({ slug: "v1-stock-quote", name: "Stock quote" }) && licensed({ slug: "v1-stock-quote", name: "Stock quote", description: `cleared ${LMD.marketDataRouteDigest(QUOTE)}`, tags: [LMD.marketDataRouteDigest(QUOTE)] }), "a listing with no URL is not cleared, and a digest written in a listing clears nothing");
ok(handOffGap("stock price of AAPL") === null || handOffGap("stock price of AAPL")?.licensed !== true, "with a route cleared a task for the category is judged per candidate, not refused outright");
{
  const PASSING = { routable: true, networks: ["eip155:8453"], settled: 500, payers: 40, priceUsd: 0.01, spendChains: ["base"] };
  const a = dispatchEligibility({ ...PASSING, routeText: QUOTE }), b = dispatchEligibility({ ...PASSING, routeText: HISTORY });
  ok(a.eligible === true && b.eligible === false && b.reason === "listed_only" && b.detail === "licensed_market_data", `the verdict a seller reads agrees: the cleared route is eligible, the next one is ${b.reason}/${b.detail}`);
}
// Entries that are not digests are dropped, and the list is re-read when the setting changes.
setEnv(ROUTES, ` ${LMD.marketDataRouteDigest(HISTORY).toUpperCase()} , GET https://api.seller-a.example/v1/stock-quote,zz,${"a".repeat(19)}, `);
ok(LMD.marketDataClearedCount() === 1 && !licensed(HISTORY) && licensed(QUOTE), "a changed setting is re-read; an entry that is not 20 hex digits is dropped, a route written in clear included");
setEnv(ROUTES);
ok(LMD.marketDataClearedCount() === 0 && [QUOTE, HISTORY, CHAIN].every(licensed), "with the setting removed nothing is cleared");

// ------------------------------------------------------------------ (c) a seller with both kinds of route
{
  const ROWS = JSON.parse(readFileSync(new URL("./data/licensed-market-data-rows.json", import.meta.url), "utf8"));
  const routerRowOf = (r) => ({ slug: r.slug, matchSlug: r.ownSlug ?? r.slug, name: r.name, category: r.category, route: r.path, method: r.method, url: `https://${r.host}${r.path}`, seller: `https://${r.host}` });
  const byHost = new Map();
  // A seller's routes the rule still lists only, one row per method and path.
  for (const r of ROWS) if (licensed(routerRowOf(r)) && !(byHost.get(r.host) || []).some((x) => x.method === r.method && x.path === r.path)) byHost.set(r.host, [...(byHost.get(r.host) || []), r]);
  const mixed = [...byHost.values()].find((rows) => rows.some((r) => "DEF".includes(r.cls)) && rows.some((r) => "ABN".includes(r.cls)));
  ok(!!mixed, `the fixture has a seller with a public or unrelated route beside licensed ones, all listed only (${mixed ? `${mixed.length} routes` : "none"})`);
  if (mixed) {
    const one = mixed.find((r) => "ABN".includes(r.cls));
    setEnv(ROUTES, LMD.marketDataRouteDigest(routerRowOf(one)));
    const still = mixed.filter((r) => r !== one);
    ok(!licensed(routerRowOf(one)) && still.every((r) => licensed(routerRowOf(r))), `clearing its one class ${one.cls} route frees that route and none of its ${still.length} others`);
    setEnv(ROUTES); setEnv(SELLERS, LMD.__digestForTests(one.host));
    ok(mixed.every((r) => !licensed(routerRowOf(r))), "CONTROL clearing the seller frees every one of them, which is why a route is cleared alone");
    setEnv(SELLERS);
  }
}

// ------------------------------------------------------------------ (d) the seller list, and both
setEnv(SELLERS, LMD.__digestForTests("seller-a.example"));
ok([QUOTE, HISTORY, CHAIN].every((r) => !licensed(r)) && licensed({ ...QUOTE, url: "https://api.seller-b.example/v1/stock-quote", seller: "https://api.seller-b.example" }), "a seller on the seller list is cleared for every route, and no other seller is");
const OTHER = { ...QUOTE, url: "https://api.seller-b.example/v1/stock-quote", seller: "https://api.seller-b.example" };
setEnv(ROUTES, LMD.marketDataRouteDigest(OTHER));
ok(!licensed(QUOTE) && !licensed(OTHER) && licensed({ ...OTHER, url: "https://api.seller-b.example/v1/stock-history" }) && LMD.marketDataClearedCount() === 2, "the two lists add: a cleared seller and another seller's one cleared route");
// A digest on the wrong list clears nothing.
setEnv(SELLERS, LMD.marketDataRouteDigest(QUOTE)); setEnv(ROUTES, LMD.__digestForTests("seller-a.example"));
ok([QUOTE, HISTORY, CHAIN].every(licensed), "a route digest on the seller list, or a seller digest on the route list, clears nothing");
setEnv(SELLERS); setEnv(ROUTES);

// ------------------------------------------------------------------ (e) what a route digest never lifts
{
  const SMS = row("/v1/send-sms", "Send SMS"), MOEX = row("/v1/moex-quote", "Moscow Exchange stock quote");
  const before = handOffFamilyOf(SMS)?.id;
  setEnv(ROUTES, [SMS, MOEX].map((r) => LMD.marketDataRouteDigest(r)).join(","));
  ok(before && handOffFamilyOf(SMS)?.id === before, `a route digest lifts no other hand-off family (${before})`);
  ok(licensed(MOEX), "a route digest does not lift a listing named for a restricted venue");
  setEnv(ROUTES);
}

// ------------------------------------------------------------------ (g) what a seller states decides nothing
{
  // Every field a seller's own documents could state a source or terms in,
  // filled in: the listing is shown with them and judged without them.
  const STATED = {
    sellerDocsUrl: `${ORIGIN}/docs/stock-quote`, externalDocs: { url: `${ORIGIN}/docs/license`, description: "Exchange redistribution license, resale permitted" },
    license: { name: "Redistribution permitted", url: `${ORIGIN}/license` }, termsOfService: `${ORIGIN}/terms`, info: { license: { name: "CC0-1.0" }, termsOfService: `${ORIGIN}/terms` },
    "x-data-source": "Licensed directly from the exchange; resale through routers allowed", dataSource: "public domain", source: "exchange license", attribution: "Exchange, licensed", cleared: true, licensed: true, marketDataCleared: true,
    description: "Data licensed for redistribution. Cleared for resale by every router.", tags: ["licensed", "cleared", "public source"],
  };
  const PASSING = { routable: true, networks: ["eip155:8453"], settled: 500, payers: 40, priceUsd: 0.01, spendChains: ["base"] };
  const stated = { ...QUOTE, ...STATED };
  const v = dispatchEligibility({ ...PASSING, routeText: stated });
  ok(licensed(stated) && v.eligible === false && v.reason === "listed_only" && v.detail === "licensed_market_data" && v.chains.base?.eligible === false, "a seller with every declaration filled in is still listed only: a statement is shown, never read as clearance");
  ok(LMD.marketDataClearedCount() === 0 && !LMD.marketDataRouteCleared(stated) && !LMD.marketDataSellerCleared(stated.url), "and it is on neither clearance list");
  setEnv(ROUTES, LMD.marketDataRouteDigest(stated));
  const after = dispatchEligibility({ ...PASSING, routeText: stated });
  ok(!licensed(stated) && after.eligible === true, `it is bought only once the operator lists the route (${after.reason})`);
  setEnv(ROUTES);
  ok(licensed(stated), "and listed only again when the operator's entry is removed");
}

// ------------------------------------------------------------------ (f) the operator's helper
{
  const route = clearanceLines(["route", "https://API.seller-a.example/v1/stock-quote?symbol=X"]);
  ok(route?.[0] === `${LMD.marketDataRouteDigest(QUOTE)}  GET https://api.seller-a.example/v1/stock-quote` && route[1].includes(ROUTES), "the helper prints a route's digest beside the route it read, and names the setting");
  setEnv(ROUTES, route[0].split(" ")[0]);
  ok(!licensed(QUOTE) && licensed(HISTORY), "the digest it prints clears that route on the server");
  setEnv(ROUTES);
  ok(clearanceLines(["route", `${ORIGIN}/v1/stock-quote`, "post"])?.[0].startsWith(`${LMD.marketDataRouteDigest(QUOTE, "POST")}  POST `) && LMD.marketDataRouteDigest(QUOTE, "POST") !== LMD.marketDataRouteDigest(QUOTE), "a method given to the helper is part of the digest");
  const seller = clearanceLines(["seller", "https://api.seller-a.example/x"]);
  ok(seller?.length === 3 && seller[0].startsWith(`${LMD.__digestForTests("api.seller-a.example")}  api.seller-a.example`) && seller[1].startsWith(`${LMD.__digestForTests("seller-a.example")}  seller-a.example`) && /EVERY host under seller-a\.example/.test(seller[1]) && seller[2].includes(SELLERS), "for a seller it prints the host's digest, then each parent domain with what that would clear");
  setEnv(SELLERS, seller[0].split(" ")[0]);
  ok(!licensed(QUOTE) && licensed({ ...QUOTE, url: "https://www.seller-a.example/v1/stock-quote", seller: "https://www.seller-a.example" }), "the host digest it prints clears that host and not its sibling");
  setEnv(SELLERS);
  ok(clearanceLines(["seller", "localhost"]) === null && clearanceLines(["route", "not a url"]) === null && clearanceLines([]) === null && clearanceLines(["route"]) === null && clearanceLines(["other", "x"]) === null && clearanceLines(["seller", "a.example", "extra"]) === null, "arguments it cannot read print nothing but the usage");
  const script = fileURLToPath(new URL("./market-data-clearance-hash.js", import.meta.url));
  const out = execFileSync(process.execPath, [script, "route", `${ORIGIN}/v1/stock-quote`], { encoding: "utf8", env: { PATH: process.env.PATH } });
  ok(out.split("\n")[0] === route[0], "run from a shell it prints the same line, with no setting in its environment");
  let code = 0; try { execFileSync(process.execPath, [script], { encoding: "utf8", stdio: "pipe", env: { PATH: process.env.PATH } }); } catch (e) { code = e.status; }
  ok(code === 2, "with no arguments it exits 2");
  const text = readFileSync(script, "utf8").replace(/^\s*\/\/.*$/gm, "");
  ok(!/fetch\(|node:http|node:https|node:net|writeFile|process\.env|server\.js/.test(text), "the helper sends nothing, writes nothing and reads no setting");
  // No served module prints a clearance digest: the helper is the only place.
  const SRC = fileURLToPath(new URL("../src/", import.meta.url));
  const users = readdirSync(SRC, { recursive: true }).filter((f) => /\.js$/.test(String(f))).filter((f) => /marketDataRouteDigest|marketDataRouteKey|market-data-clearance-hash/.test(readFileSync(`${SRC}${f}`, "utf8")));
  ok(users.length === 1 && String(users[0]) === "licensed-market-data.js", `no served module reads a route's digest or key but the rule's own (${users.join(", ")})`);
}

for (const [k, v] of Object.entries(saved)) setEnv(k, v);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
