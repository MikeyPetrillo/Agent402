// The catalog definitions of the repeat-use tools (src/repeat-use-tools.js),
// read offline, for the three scripts that need them: the shape pins
// (scripts/test-repeat-use-shapes.js), the daily paid check
// (scripts/repeat-use-check.js) and its offline suite.
//
// The kits below hold every tool listed today and are imported as before. A
// listed slug none of them defines (one added from another kit, for example by
// scripts/steady-routes-to-repeat-use.js) is looked up by its definition's
// own `slug: "<slug>"` line in src/tools/, so adding a slug never needs a
// loader edited in three places. A slug found nowhere stays missing, and each
// reader fails on it as it always did.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const TOOLS_DIR = fileURLToPath(new URL("../../src/tools/", import.meta.url));

/** The kits that define the repeat-use tools listed today. */
export async function repeatUseKitDefs() {
  const kits = await Promise.all([
    import("../../src/tools/derivatives-kit.js").then((m) => m.DERIVATIVES_TOOLS),
    import("../../src/tools/signal-feed-kit.js").then((m) => m.SIGNAL_FEED_TOOLS),
    import("../../src/tools/cdp-kit.js").then((m) => m.CDP_TOOLS),
    import("../../src/tools/crypto-kit.js").then((m) => m.CRYPTO_TOOLS),
    import("../../src/tools/crypto-markets-kit.js").then((m) => m.CRYPTO_MARKETS_TOOLS),
    import("../../src/tools/solana-intel-kit.js").then((m) => m.SOLANA_INTEL_TOOLS),
    import("../../src/tools/llm-gateway-kit.js").then((m) => m.LLM_GATEWAY_TOOLS),
  ]);
  return kits.flat().filter(isToolDef);
}

/** A catalog tool definition: a slug, a route and a handler. */
export function isToolDef(t) {
  return !!t && typeof t === "object" && typeof t.slug === "string" && typeof t.route === "string" && typeof t.handler === "function";
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every definition of `slug` in src/tools/: the modules whose source names it
 *  as `slug: "<slug>"` are imported and their exported tool lists read. */
export async function findToolDefs(slug, { dir = TOOLS_DIR } = {}) {
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) return [];
  const re = new RegExp(`\\bslug:\\s*["'\`]${escapeRe(slug)}["'\`]`);
  const files = readdirSync(dir).filter((f) => f.endsWith(".js") && re.test(readFileSync(dir + f, "utf8")));
  const found = new Map();
  for (const f of files) {
    const mod = await import(pathToFileURL(dir + f).href);
    for (const v of Object.values(mod)) {
      const list = Array.isArray(v) ? v : isToolDef(v) ? [v] : [];
      for (const t of list) if (isToolDef(t) && t.slug === slug) found.set(t, true);
    }
  }
  return [...found.keys()];
}

/** The definitions of `slugs`: the kits above, plus the single definition
 *  found in src/tools/ of each slug they do not hold. */
export async function repeatUseDefs(slugs) {
  const defs = await repeatUseKitDefs();
  for (const slug of slugs) {
    if (defs.some((t) => t.slug === slug)) continue;
    const more = await findToolDefs(slug);
    if (more.length === 1) defs.push(more[0]);
  }
  return defs;
}

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
/** { path: type } for every field of an example, arrays read by their first
 *  item: the pin scripts/repeat-use-shapes.json holds per tool. */
export function shapeOf(v, p = "", out = {}) {
  if (p) out[p] = typeOf(v);
  if (Array.isArray(v)) { if (v.length) shapeOf(v[0], `${p}[]`, out); }
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) shapeOf(x, p ? `${p}.${k}` : k, out);
  return out;
}
/** An object's entries sorted by key, as the pins file writes them. */
export const sortedKeys = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
/** The pin of one definition: its route and its example's sorted shape, or
 *  null when its published example is not a JSON object (nothing to pin). */
export function shapePinOf(def) {
  const ex = def?.discovery?.output?.example;
  if (!ex || typeof ex !== "object" || Array.isArray(ex)) return null;
  return { route: def.route, fields: sortedKeys(shapeOf(ex)) };
}
