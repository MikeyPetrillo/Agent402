// The default tool set an Agent402 adapter hands a model: three catalog tools
// (catalog_search, catalog_find, catalog_call) and the hosted connector's
// flagship tools. Many model hosts cap or degrade a tool list above 128
// definitions, so the whole catalog is listed only on request
// (`fullCatalog: true`); every other catalog tool stays callable through
// catalog_call.
//
// Each adapter package carries its own copy of this file, written by
// scripts/gen-adapter-catalog-tools.js from its template
// (scripts/lib/adapter-catalog-tools.template.js) and the connector's flagship
// list (src/mcp-flagship.js FLAGSHIP_SLUGS). Edit the template, never a copy,
// then run `node scripts/gen-adapter-catalog-tools.js --write`.

/** The hosted connector's flagship tools, by catalog slug. A slug the server
 *  does not list is left out of the default set. */
export const FLAGSHIP_SLUGS = Object.freeze([
  "pdf-to-markdown",
  "us-macro-series",
  "weather-current",
  "render",
  "stock-quote",
  "transcribe",
  "memory-read",
  "memory-write",
  "decide",
  "decide-execute",
]);

/** The option that lists every catalog tool instead of the default set. */
export const FULL_CATALOG_OPTION = "fullCatalog";

/** The tool count the default set stays under. */
export const DEFAULT_TOOL_LIMIT = 128;

/** Most rows catalog_search and catalog_find return in one answer. */
export const MAX_ROWS = 20;

const PRICING_TTL_MS = 5 * 60 * 1000;

/** The three catalog tools, as JSON-schema tool definitions. */
export const CATALOG_TOOLS = Object.freeze([
  Object.freeze({
    name: "catalog_search",
    description:
      "List Agent402 catalog tools whose name, slug, category or description contain every word of a query " +
      "(for example 'dns', 'pdf', 'crypto price'). Each row has slug, price, category and payWith (what pays for it). Free: no payment is made.",
    schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words the tool's name or description should contain" },
        limit: { type: "number", description: `How many rows to return (default 10, at most ${MAX_ROWS})` },
      },
      required: ["query"],
    },
  }),
  Object.freeze({
    name: "catalog_find",
    description:
      "Resolve a task to the best-matching Agent402 tools, each with slug, price, payWith (what pays for it), its input schema " +
      "and a ready example. Run one with catalog_call. Free: no payment is made.",
    schema: {
      type: "object",
      properties: {
        task: { type: "string", description: "What you need done, in your own words, for example 'extract the article text from a URL'" },
        k: { type: "number", description: `How many matches to return (default 5, at most ${MAX_ROWS})` },
      },
      required: ["task"],
    },
  }),
  Object.freeze({
    name: "catalog_call",
    description:
      "Run any Agent402 catalog tool by slug (from catalog_find or catalog_search) with its input, and return the tool's JSON. " +
      "Free-tier tools are paid with proof-of-work; paid tools from the credits key (bought by card) or the wallet this toolkit was given.",
    schema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Tool slug, for example 'hash', 'extract' or 'dns-lookup'" },
        params: { type: "object", description: "The tool's input, in the shape of the example catalog_find returned" },
      },
      required: ["slug"],
    },
  }),
]);

/** The three catalog tool names. */
export const CATALOG_TOOL_NAMES = Object.freeze(CATALOG_TOOLS.map((t) => t.name));

/** Whether a tool name is one of the three catalog tools. */
export function isCatalogTool(name) {
  return CATALOG_TOOL_NAMES.includes(name);
}

/** The flagship slugs the catalog lists, in the connector's order. */
export function defaultSlugsOf(listedSlugs) {
  const listed = new Set(listedSlugs);
  return FLAGSHIP_SLUGS.filter((slug) => listed.has(slug));
}

function inputError(message) {
  const err = new Error(message);
  err.inputError = true;
  return err;
}

function rowsOf(value, fallback) {
  if (value == null || value === "") return fallback;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(n, MAX_ROWS);
}

function shortText(text) {
  const d = String(text || "").split("\n\n")[0].trim();
  return d.length > 280 ? d.slice(0, 277) + "..." : d;
}

function paramsOf(slug, value) {
  if (value == null || value === "") return {};
  let v = value;
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { v = null; }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw inputError(`catalog_call "params" for ${slug} must be a JSON object, for example {"text":"hello"}; nothing was called`);
  }
  return v;
}

/**
 * The runner for the three catalog tools.
 * @param {object} opts
 * @param {(path: string) => Promise<any>} opts.getJSON  reads a discovery path on the service (GET, parsed JSON)
 * @param {(slug: string, params: object) => Promise<any>} opts.call  runs a catalog tool, paying for it
 * @param {(row: object) => boolean} [opts.creditsPayFor]  false for a catalog row a credits key does not pay for
 * @returns {(name: string, args: object) => Promise<any>}
 */
export function catalogToolRunner({ getJSON, call, creditsPayFor = () => true }) {
  const payWithOf = (row, free) => (free ? "proof-of-work (free)" : creditsPayFor(row) ? "a credits key (by card) or a wallet" : "a wallet");
  let pricing = null;
  let pricingAt = 0;
  const readPricing = async () => {
    if (pricing && Date.now() - pricingAt < PRICING_TTL_MS) return pricing;
    pricing = await getJSON("/api/pricing");
    pricingAt = Date.now();
    return pricing;
  };
  return async function runCatalogTool(name, args) {
    const a = args && typeof args === "object" ? args : {};
    if (name === "catalog_search") {
      const q = String(a.query ?? "").trim().toLowerCase();
      if (!q) throw inputError('catalog_search needs a "query": words the tool should match, for example "dns lookup"');
      const limit = rowsOf(a.limit, 10);
      if (limit == null) throw inputError(`catalog_search "limit" must be a number from 1 to ${MAX_ROWS}`);
      const words = q.split(/\s+/).filter(Boolean).slice(0, 12);
      const endpoints = (await readPricing())?.endpoints || [];
      const scored = [];
      for (const e of endpoints) {
        const head = `${e.slug || ""} ${e.name || ""} ${e.category || ""}`.toLowerCase();
        const hay = `${head} ${e.description || ""}`.toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
        scored.push({ e, score: words.filter((w) => head.includes(w)).length });
      }
      scored.sort((x, y) => y.score - x.score || String(x.e.slug).localeCompare(String(y.e.slug)));
      const results = scored.slice(0, limit).map(({ e }) => ({
        slug: e.slug, name: e.name, price: e.price, category: e.category,
        payWith: payWithOf(e, e.computePayable !== false), walletRequired: e.computePayable === false, modelBacked: e.modelBacked === true,
        description: shortText(e.description),
      }));
      return { query: q, matched: scored.length, returned: results.length, complete: results.length === scored.length, truncated: results.length < scored.length, results };
    }
    if (name === "catalog_find") {
      const task = String(a.task ?? "").trim();
      if (!task) throw inputError('catalog_find needs a "task": what you need done');
      const k = rowsOf(a.k, 5);
      if (k == null) throw inputError(`catalog_find "k" must be a number from 1 to ${MAX_ROWS}`);
      const j = await getJSON(`/api/find?q=${encodeURIComponent(task)}&k=${k}`);
      const results = (j?.results || []).map((t) => ({
        slug: t.slug, name: t.name, price: t.price, route: t.route,
        payWith: payWithOf(t, !(t.computePayable === false || t.walletOnly === true)),
        walletRequired: t.computePayable === false || t.walletOnly === true,
        description: shortText(t.description), inputSchema: t.inputSchema ?? null, example: t.example ?? t.input ?? null,
      }));
      const out = { task, results };
      for (const f of ["matched", "returned", "complete", "truncated"]) if (j && j[f] !== undefined) out[f] = j[f];
      return out;
    }
    if (name === "catalog_call") {
      const slug = String(a.slug ?? "").trim();
      if (!slug) throw inputError('catalog_call needs a "slug": find one with catalog_find');
      const params = paramsOf(slug, a.params);
      try { return await call(slug, params); } catch (e) {
        // The model holds catalog_find, not the client: an unknown slug points there.
        if (e?.code === "UNKNOWN_TOOL") { e.message = `unknown tool "${slug}": use catalog_find to discover one`; e.findTool = "catalog_find"; }
        throw e;
      }
    }
    throw inputError(`${name} is not a catalog tool (${CATALOG_TOOL_NAMES.join(", ")})`);
  };
}
