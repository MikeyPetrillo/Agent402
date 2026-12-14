// Every paid-canary leg's typed priceUsd equals the price the catalog lists for
// the same route, for EVERY leg, not a hand-picked few.
//
// Why: a canary leg's priceUsd is what the run's log prints as settled and
// what classifyCanaryFailure compares the burner's balance against (the
// arithmetic proof that a failed leg was underfunded). A typed price that
// stays behind when a tool, tier or pack is repriced makes that proof wrong.
// The transcribe leg kept an old tier price after the tier moved, and a later
// read found a dozen more legs (packs and data tools) priced from an earlier
// catalog; test-canary-coverage pinned only some legs, some with literals of
// its own. This reads the price from the source the server reads:
//   - a skill pack (/api/skill/<slug>): PACK_PRICES in src/skills.js;
//   - a tool: its definition in a kit under src/tools/ (an exported array, or
//     a build*Tool factory's answer), else the inline
//     CATALOG entry in src/server.js;
//   - a leg whose priceUsd is a getter is computed from the kit's own quote
//     (the metered legs; test-canary-coverage pins those to the quote).
// A leg whose route resolves nowhere fails too: a canary leg buys a listed
// route, so its price has a source.
//
//   node scripts/test-canary-leg-prices.js
import "./lib/offline-stores.js";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serverSource } from "./lib/server-source.js";

const { costsOrStandIn } = await import("./lib/stand-in-costs.js");
costsOrStandIn("test-canary-leg-prices");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const usd = (price) => {
  const n = Number(String(price ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && String(price ?? "").trim() !== "" ? n : NaN;
};

// ---- the catalog's prices, by "METHOD /path" -------------------------------
const byRoute = new Map();
for (const f of readdirSync(join(ROOT, "src", "tools")).filter((f) => f.endsWith(".js") && !/-worker\.js$/.test(f))) {
  let mod;
  try { mod = await import(pathToFileURL(join(ROOT, "src", "tools", f)).href); } catch { continue; }
  // A tool built by a factory (buildSellerDossierTool, buildRouteExecuteTool)
  // is built once with an empty catalog, only to read its route and price.
  const built = [];
  for (const [k, fn] of Object.entries(mod)) {
    if (typeof fn !== "function" || !/^build\w*Tool$/.test(k)) continue;
    try { const t = fn({ getCatalog: () => ({}) }); if (t && typeof t === "object") built.push(t); } catch { /* needs more than a catalog: not a source here */ }
  }
  for (const v of [...Object.values(mod), built]) {
    if (!Array.isArray(v)) continue;
    for (const t of v) {
      if (!t || typeof t !== "object" || typeof t.route !== "string" || t.price == null) continue;
      const [method, path] = t.route.split(" ");
      if (method && path && !byRoute.has(`${method} ${path}`)) byRoute.set(`${method} ${path}`, { price: t.price, from: `src/tools/${f}` });
    }
  }
}
// The inline CATALOG entries of src/server.js: `"POST /api/render": {` then the
// entry's own price line before the next entry starts.
const serverSrc = serverSource(ROOT);
export function inlineCatalogPrices(src) {
  const out = new Map();
  const re = /^ {2}"((?:GET|POST) \/[^"\s]+)": \{\n((?:(?! {2}"(?:GET|POST) \/)[\s\S]){0,4000}?)^ {4}price: "([^"]+)"/gm;
  for (const m of src.matchAll(re)) if (!out.has(m[1])) out.set(m[1], m[3]);
  return out;
}
for (const [route, price] of inlineCatalogPrices(serverSrc)) if (!byRoute.has(route)) byRoute.set(route, { price, from: "src/server.js" });

const { PACK_PRICES } = await import("../src/skills.js");

/** The listed price for a leg, or { usd: NaN } when no source names its route. */
export function listedPriceOf(leg, routes = byRoute, packs = PACK_PRICES) {
  const path = String(leg.path || "").split("?")[0];
  const pack = path.match(/^\/api\/skill\/([a-z0-9-]+)$/);
  if (pack) return { usd: Number.isFinite(packs[pack[1]]) ? packs[pack[1]] : NaN, from: "PACK_PRICES (src/skills.js)" };
  const hit = routes.get(`${leg.method} ${path}`);
  return hit ? { usd: usd(hit.price), from: hit.from } : { usd: NaN, from: null };
}

// ---- controls: the comparison catches a planted drift and passes a match ----
{
  const routes = new Map([["GET /api/zz-tool", { price: "$0.001", from: "x" }]]);
  const packs = { "zz-pack": 0.005 };
  ok(listedPriceOf({ method: "GET", path: "/api/zz-tool?q=1" }, routes, packs).usd === 0.001, "control: a query string does not hide the route's price");
  ok(listedPriceOf({ method: "GET", path: "/api/zz-tool" }, routes, packs).usd !== 0.005, "control: a leg typed at an earlier price (0.005 against a listed $0.001) reads as a mismatch");
  ok(listedPriceOf({ method: "POST", path: "/api/skill/zz-pack" }, routes, packs).usd === 0.005, "control: a pack leg reads PACK_PRICES");
  ok(Number.isNaN(listedPriceOf({ method: "POST", path: "/api/zz-unknown" }, routes, packs).usd), "control: a leg on no listed route resolves to nothing (and fails below)");
  const planted = '  "POST /api/zz-inline": {\n    name: "x",\n    slug: "zz-inline",\n    price: "$0.003",\n  },\n  "GET /api/zz-next": {\n    price: "$0.009",\n  },\n';
  const inl = inlineCatalogPrices(planted);
  ok(inl.get("POST /api/zz-inline") === "$0.003" && inl.get("GET /api/zz-next") === "$0.009", "control: an inline server.js catalog entry's price is read from its own block, not the next entry's");
  ok(byRoute.size > 400 && inlineCatalogPrices(serverSrc).has("POST /api/render"), `the catalog read found the kits and the inline entries (${byRoute.size} routes)`);
}

// ---- every leg ----------------------------------------------------------------
const { TOOLS: LEGS } = await import("./paid-canary.js");
ok(Array.isArray(LEGS) && LEGS.length > 20, `paid-canary exports its legs (${LEGS?.length})`);
for (const leg of LEGS) {
  const where = `${leg.method} ${leg.path}`;
  if (typeof Object.getOwnPropertyDescriptor(leg, "priceUsd")?.get === "function") { ok(Number.isFinite(leg.priceUsd) && leg.priceUsd > 0, `${where}: priceUsd is computed from the kit's quote (${leg.priceUsd})`); continue; }
  const listed = listedPriceOf(leg);
  if (Number.isNaN(listed.usd)) { ok(false, `${where}: no catalog source lists this route, so its typed price ${leg.priceUsd} has nothing to match`); continue; }
  ok(Math.abs(leg.priceUsd - listed.usd) < 1e-9, `${where}: priceUsd ${leg.priceUsd} equals the listed price ${listed.usd} (${listed.from})`);
}

console.log(`\n${fail ? "FAIL" : "PASS"} - ${pass} passed, ${fail} failed (canary leg prices)`);
process.exit(fail ? 1 : 0);
