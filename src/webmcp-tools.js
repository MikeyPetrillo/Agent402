// Page tools for a browser agent (WebMCP): the list /js/webmcp.js registers
// on every page through the browser's model-context API, served at
// PAGE_TOOLS_PATH.
//
// Spec followed: WebMCP, Web Machine Learning Community Group, Draft Community
// Group Report of 10 December 2026 (https://webmachinelearning.github.io/webmcp/):
// `document.modelContext.registerTool(tool, { signal })`, a tool being
// { name, title, description, inputSchema, execute, annotations }.
//
// Only two kinds of tool are listed, and neither can spend money:
//   - catalog.search and catalog.find, which read the free GET /api/find the
//     /tools search box already calls;
//   - every proof-of-work tool (isComputePayable: on the FREE_TIER_SLUGS
//     allowlist and not in WALLET_ONLY_SLUGS), as `free.<slug>`, which the page
//     runs the way /free-tools does: a challenge from /api/pow/challenge,
//     solved in the browser, then the tool's own route.
// A tool that takes a file upload (multipart) is left out: a page tool's input
// is one JSON object. scripts/test-webmcp-tools.js holds the list to this.
import { isComputePayable } from "./pow.js";
import { clipToolDescription } from "./mcp-flagship.js";
import { isMultipartDiscovery } from "./openapi-request.js";
import { searchNotice } from "./demand-notices.js";

export const PAGE_TOOLS_PATH = "/api/page-tools";
export const WEBMCP_SPEC = Object.freeze({ name: "WebMCP", version: "Draft Community Group Report, 10 December 2026", url: "https://webmachinelearning.github.io/webmcp/" });
export const FREE_TOOL_PREFIX = "free.";
// The catalog lookups: /api/find's own query (q) and result count (k).
const FIND_PATH = "/api/find";
const SEARCH_MAX = 10;
const RECORD = { type: "boolean", description: "false: a search that finds nothing is not kept." };

const CATALOG_TOOLS = Object.freeze([
  {
    name: "catalog.search",
    title: "Search the Agent402 catalog",
    description: `List Agent402 tools that match a task, best first, each with its slug, route, price and whether it runs free. Reads the free GET ${FIND_PATH}. ${searchNotice()}`,
    inputSchema: { type: "object", properties: { query: { type: "string", description: "What the tool should do, for example \"convert miles to kilometers\"." }, record: RECORD, limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX, description: `How many tools to list (default 5, at most ${SEARCH_MAX}).` } }, required: ["query"] },
    endpoint: { method: "GET", path: FIND_PATH },
    annotations: { readOnlyHint: true },
  },
  {
    name: "catalog.find",
    title: "Find the best Agent402 tool",
    description: `The one Agent402 tool that best matches a task, with its slug, route, price and input schema. Tools named free.<slug> on this page run it free. Reads the free GET ${FIND_PATH}. ${searchNotice()}`,
    inputSchema: { type: "object", properties: { task: { type: "string", description: "The task in a sentence." }, record: RECORD }, required: ["task"] },
    endpoint: { method: "GET", path: FIND_PATH },
    annotations: { readOnlyHint: true },
  },
]);

/** The page tools for `catalog` (route -> tool def): the catalog lookups,
 *  then one `free.<slug>` per proof-of-work tool, by slug. */
export function pageToolsFor(catalog) {
  const seen = new Set();
  const free = [];
  for (const [route, def] of Object.entries(catalog || {})) {
    if (!def || !def.slug || seen.has(def.slug) || !isComputePayable(def)) continue;
    const [method, path] = String(route).split(" ");
    if ((method !== "GET" && method !== "POST") || !/^\/api\/[a-z0-9/-]+$/.test(path || "")) continue;
    if (isMultipartDiscovery(def.discovery)) continue;
    const schema = def.discovery?.inputSchema;
    seen.add(def.slug);
    free.push({
      name: `${FREE_TOOL_PREFIX}${def.slug}`,
      title: String(def.name || def.slug),
      description: clipToolDescription(`Free, on proof of work solved in this page. ${def.description || def.name || def.slug}`),
      inputSchema: schema && typeof schema === "object" ? schema : { type: "object", properties: {} },
      slug: def.slug,
      endpoint: { method, path },
      ...(def.mimeType ? { mimeType: def.mimeType } : {}),
      annotations: { readOnlyHint: true },
    });
  }
  free.sort((a, b) => a.slug.localeCompare(b.slug));
  return { spec: WEBMCP_SPEC, tools: [...CATALOG_TOOLS, ...free] };
}
