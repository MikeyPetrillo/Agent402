// An operator's own prices and off switches, from one settings file.
//
// A server sells the catalog at the prices in the code. A self-hoster who
// wants a different price for a tool, or does not want to offer a tool or a
// whole category, names it here:
//
//   TOOL_OVERRIDES_FILE=/path/to/overrides.json     (or TOOL_OVERRIDES_JSON='{...}')
//
//   {
//     "prices":             { "hash": 0.002, "extract": "0.01" },
//     "disabled":           ["screenshot"],
//     "disabledCategories": ["crypto"]
//   }
//
// `prices` maps a tool's slug to its new price in US dollars per call.
// `disabled` lists slugs and `disabledCategories` lists categories (the
// `category` each tool carries in /api/pricing) that this server does not
// offer. Unset, nothing changes: the hosted service sets neither variable.
//
// The file is checked at boot against the assembled catalog, and a mistake
// stops the boot with a message that names the entry: a slug the catalog does
// not have, a price that is not a positive dollar amount, a tool priced per
// request (its price follows the call's size or its upstream's cost, so it can
// be switched off and not repriced). applyToolOverrides then rewrites each definition's `price`
// and removes the disabled ones BEFORE any surface reads the catalog, so the
// 402, /api/pricing, /llms.txt, /openapi.json, the tool pages and the MCP
// listing all read the same numbers. A disabled tool's route answers 404
// with `tool_disabled` (disabledToolAnswer).
import { readFileSync } from "node:fs";
import { ConfigError } from "./config-error.js";

export const MAX_OVERRIDE_PRICE_USD = 1000;
/** USDC has six decimals: a price finer than one millionth of a dollar cannot be charged. */
const MIN_OVERRIDE_PRICE_USD = 0.000001;
const KNOWN_KEYS = new Set(["prices", "disabled", "disabledCategories"]);

const fail = (where, msg) => { throw new ConfigError(`${where}: ${msg}`); };

/** Read and shape-check the settings; null when neither variable is set. */
export function loadToolOverrides(env = process.env, { readFile = (p) => readFileSync(p, "utf8") } = {}) {
  const file = String(env.TOOL_OVERRIDES_FILE || "").trim();
  const inline = String(env.TOOL_OVERRIDES_JSON || "").trim();
  if (!file && !inline) return null;
  if (file && inline) fail("TOOL_OVERRIDES_FILE and TOOL_OVERRIDES_JSON", "set one of them, not both");
  const where = file ? `TOOL_OVERRIDES_FILE (${file})` : "TOOL_OVERRIDES_JSON";
  let text = inline;
  if (file) { try { text = readFile(file); } catch (e) { fail(where, `cannot be read (${e?.code || e?.message || e})`); } }
  let doc;
  try { doc = JSON.parse(text); } catch (e) { fail(where, `is not valid JSON (${e?.message || e})`); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) fail(where, 'must be a JSON object with "prices", "disabled" or "disabledCategories"');
  for (const k of Object.keys(doc)) if (!KNOWN_KEYS.has(k)) fail(where, `unknown key "${k}" (the keys are prices, disabled, disabledCategories)`);
  const prices = doc.prices ?? {};
  if (!prices || typeof prices !== "object" || Array.isArray(prices)) fail(where, '"prices" must be an object of slug to dollars, for example { "hash": 0.002 }');
  const list = (k) => {
    const v = doc[k] ?? [];
    if (!Array.isArray(v) || v.some((s) => typeof s !== "string" || !s.trim())) fail(where, `"${k}" must be a list of names, for example ["screenshot"]`);
    return v.map((s) => s.trim());
  };
  const out = { where, prices: new Map(), disabled: list("disabled"), disabledCategories: list("disabledCategories") };
  for (const [slug, raw] of Object.entries(prices)) {
    const text2 = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim().replace(/^\$/, "") : "";
    const n = /^\d+(\.\d+)?$/.test(text2) ? Number(text2) : NaN;
    if (!Number.isFinite(n)) fail(where, `the price for "${slug}" is ${JSON.stringify(raw)}, which is not a dollar amount (write a number such as 0.002)`);
    if (n < MIN_OVERRIDE_PRICE_USD || n > MAX_OVERRIDE_PRICE_USD) fail(where, `the price for "${slug}" is ${n}; it must be between ${MIN_OVERRIDE_PRICE_USD} and ${MAX_OVERRIDE_PRICE_USD} dollars (to give a tool away, run FREE_MODE or leave it at its price)`);
    if (Math.abs(n * 1e6 - Math.round(n * 1e6)) > 1e-6) fail(where, `the price for "${slug}" is ${text2}, finer than one millionth of a dollar; USDC cannot carry it`);
    out.prices.set(slug, Math.round(n * 1e6) / 1e6);
  }
  return out;
}

/** A dollar amount as the catalog writes prices: "$0.002". */
export function priceLabel(usd) {
  let s = Number(usd).toFixed(6);
  while (s.endsWith("0")) s = s.slice(0, -1);
  return `$${s.endsWith(".") ? s.slice(0, -1) : s}`;
}

/**
 * Apply `overrides` to the assembled catalog in place.
 *
 * @param {Record<string, object>} catalog  "METHOD /path" -> definition
 * @param {object|null} overrides           loadToolOverrides' answer
 * @param {object} [o]
 * @param {Set<string>} [o.metered]         more slugs to refuse a price for; a tool that quotes per
 *                                          request (`quote`, `tierQuote`) is refused on its own
 * @param {Map<string, string[]>} [o.packTools]  skill pack slug -> the tools it runs; a pack that runs a
 *                                          switched-off tool is switched off with it
 * @returns {{ repriced: {slug, from, to}[], disabled: Map<string, {slug, reason}> }}
 *          `disabled` is keyed by "METHOD /path". Throws ConfigError on an entry the catalog cannot honor.
 */
export function applyToolOverrides(catalog, overrides, { metered = new Set(), packTools = new Map() } = {}) {
  const result = { repriced: [], disabled: new Map() };
  if (!overrides) return result;
  const { where } = overrides;
  const bySlug = new Map();
  const categories = new Set();
  for (const [route, def] of Object.entries(catalog)) {
    if (!def?.slug) continue;
    bySlug.set(def.slug, { route, def });
    if (def.category) categories.add(String(def.category));
  }
  const near = (name, pool) => {
    const hits = [...pool].filter((s) => s.includes(name) || name.includes(s)).slice(0, 3);
    return hits.length ? ` Did you mean ${hits.map((h) => `"${h}"`).join(", ")}?` : "";
  };
  const unknownSlug = (slug, list) => fail(where, `"${slug}" in ${list} is not a tool this server lists.${near(slug, bySlug.keys())} GET /api/pricing lists every slug. A tool that needs a key or switch of its own is not in the catalog until that is set.`);
  for (const slug of overrides.prices.keys()) {
    if (!bySlug.has(slug)) unknownSlug(slug, "prices");
    const { def } = bySlug.get(slug);
    if (metered.has(slug) || typeof def.quote === "function" || typeof def.tierQuote === "function") fail(where, `"${slug}" in prices is priced per request (its price follows the size of the call or what its upstream charges), so it cannot be set here. It can be switched off with "disabled".`);
    if (!/^\$\s*\d/.test(String(def.price ?? ""))) fail(where, `"${slug}" in prices has no flat per-call price to replace (its price reads ${JSON.stringify(def.price ?? null)})`);
  }
  for (const slug of overrides.disabled) if (!bySlug.has(slug)) unknownSlug(slug, "disabled");
  for (const c of overrides.disabledCategories) if (!categories.has(c)) fail(where, `"${c}" in disabledCategories is not a category in this catalog.${near(c, categories)} The categories are: ${[...categories].sort().join(", ")}.`);
  const offCategories = new Set(overrides.disabledCategories);
  const offSlugs = new Set(overrides.disabled);
  for (const [route, def] of Object.entries(catalog)) {
    if (!def?.slug) continue;
    const reason = offSlugs.has(def.slug) ? "disabled" : offCategories.has(String(def.category || "")) ? `disabledCategories (${def.category})` : null;
    if (reason) { result.disabled.set(route, { slug: def.slug, reason }); delete catalog[route]; }
  }
  // A skill pack runs other tools as its steps. One whose step was switched
  // off could only answer in part, so it goes off with the tool.
  const gone = new Set([...result.disabled.values()].map((d) => d.slug));
  for (const [route, def] of Object.entries(catalog)) {
    const missing = (packTools.get(def?.slug) || []).find((t) => gone.has(t));
    if (missing) { result.disabled.set(route, { slug: def.slug, reason: `runs the switched-off tool ${missing}` }); delete catalog[route]; }
  }
  for (const [slug, usd] of overrides.prices) {
    const hit = bySlug.get(slug);
    if (!catalog[hit.route]) fail(where, `"${slug}" is both repriced and disabled; remove one of the two entries`);
    const to = priceLabel(usd);
    result.repriced.push({ slug, from: String(hit.def.price), to });
    hit.def.price = to;
  }
  if (!Object.keys(catalog).length) fail(where, "every tool is disabled; a server needs at least one tool to offer");
  return result;
}

/** The boot lines that say what the overrides changed. */
export function toolOverrideLines(result, overrides) {
  if (!overrides) return [];
  const off = [...result.disabled.values()].filter((d) => !d.reason.startsWith("runs ")).map((d) => d.slug);
  const packs = [...result.disabled.values()].filter((d) => d.reason.startsWith("runs "));
  return [
    `[overrides] ${overrides.where}: ${result.repriced.length} price(s) set, ${off.length} tool(s) switched off`,
    ...result.repriced.map((r) => `[overrides]   ${r.slug}: ${r.from} -> ${r.to}`),
    ...(off.length ? [`[overrides]   off: ${off.slice(0, 40).join(", ")}${off.length > 40 ? ` and ${off.length - 40} more` : ""}`] : []),
    ...packs.map((d) => `[overrides]   off with it: skill pack ${d.slug} (${d.reason})`),
  ];
}

/** What a disabled tool's route answers. */
export function disabledToolAnswer(entry) {
  return {
    status: 404,
    body: { error: "tool_disabled", slug: entry.slug, message: "This tool is switched off on this server by its operator. GET /api/pricing lists the tools it offers." },
  };
}
