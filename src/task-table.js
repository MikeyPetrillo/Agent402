// The task table: "I need to / call / price", the short list of jobs most
// buyers arrive with and the one route that does each. It sits under the
// owner's lead (never in place of it) on /llms.txt, /llms-full.txt, the hosted
// connector's instructions and /.well-known/x402's `instructions`.
//
// Every price is read from the catalog entry the row names, never typed
// (scripts/test-price-prose.js, scripts/test-task-table.js); a route quoted per
// request says "from <list price>, quoted per request". A row whose slug the
// catalog does not list (a tool switched off on this instance) is left out,
// so a self-host never names a route it does not serve. The model-backed row
// says so in its own words.

/** The rows, in order. `task` completes "I need to ...". */
export const TASK_ROWS = Object.freeze([
  Object.freeze({ task: "chat with a model through an OpenAI client (model-backed)", slug: "v1-chat-metered" }),
  Object.freeze({ task: "search the web", slug: "search" }),
  Object.freeze({ task: "read a URL as markdown", slug: "extract" }),
  Object.freeze({ task: "read a JavaScript page as markdown", slug: "render" }),
  Object.freeze({ task: "turn a PDF into markdown", slug: "pdf-to-markdown" }),
  Object.freeze({ task: "get the current weather", slug: "weather-current" }),
  Object.freeze({ task: "get a crypto price", slug: "crypto-price" }),
  Object.freeze({ task: "read a perpetual's funding rate", slug: "perp-funding" }),
  Object.freeze({ task: "query decoded onchain data with SQL", slug: "onchain-sql" }),
  Object.freeze({ task: "read an EVM wallet's positions", slug: "wallet-positions" }),
]);

/** The slugs the table names, in order (the hero routes other surfaces point at). */
export const TASK_TABLE_SLUGS = Object.freeze(TASK_ROWS.map((r) => r.slug));

function entryOf(catalog, slug) {
  for (const [key, def] of Object.entries(catalog || {})) {
    if (def && def.slug === slug) {
      const sp = key.indexOf(" ");
      return { method: key.slice(0, sp), path: key.slice(sp + 1), def };
    }
  }
  return null;
}

/** The price words for one catalog entry, from its own fields. */
export function taskPriceText(def) {
  const price = def && typeof def.price === "string" ? def.price : "";
  if (!price) return "see /api/pricing";
  const perRequest = (def.quoteRange && typeof def.quoteRange === "object") || typeof def.quote === "function";
  return perRequest ? `from ${price}, quoted per request` : price;
}

/** The rows this catalog serves: { task, slug, call: "METHOD /path", price }. */
export function taskTableRows(catalog) {
  const out = [];
  for (const row of TASK_ROWS) {
    const e = entryOf(catalog, row.slug);
    if (!e) continue;
    out.push({ task: row.task, slug: row.slug, call: `${e.method} ${e.path}`, price: taskPriceText(e.def) });
  }
  return out;
}

const FIND_ROW = { task: "find any other tool", call: "GET /api/find?q=<task>", price: "free" };

/** The table as markdown (llms.txt), with the free search row last. */
export function taskTableMarkdown(catalog) {
  const rows = taskTableRows(catalog);
  if (!rows.length) return "";
  return [
    "| I need to | Call | Price |",
    "|---|---|---|",
    ...rows.map((r) => `| ${r.task} | \`${r.call}\` | ${r.price} |`),
    `| ${FIND_ROW.task} | \`${FIND_ROW.call}\` | ${FIND_ROW.price} |`,
  ].join("\n");
}

/** The table as plain lines (the connector's instructions and the manifest's
 *  `instructions`, read as text): "I need to <task>: <call> (<price>)". */
export function taskTableLines(catalog, { find = "GET /api/find?q=<task>" } = {}) {
  const rows = taskTableRows(catalog);
  if (!rows.length) return [];
  return [
    ...rows.map((r) => `I need to ${r.task}: ${r.call} (${r.price})`),
    `I need to ${FIND_ROW.task}: ${find} (${FIND_ROW.price})`,
  ];
}
