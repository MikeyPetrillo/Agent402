// The default-set checks every catalog-listing adapter's test runs against a
// live server (scripts/gen-adapter-catalog-tools.js CATALOG_ADAPTERS):
//   - called with no list option, the tools are the three catalog tools and
//     the flagships the server lists, under 128, with no other catalog tool;
//   - fullCatalog: true (freeOnly: false) lists every catalog tool, more than
//     128 on this catalog (the control that makes the default's bound mean
//     something), and is named once on stderr; the default set says nothing;
//   - execute runs catalog_search, catalog_find and catalog_call, and
//     catalog_call answers what the tool's own name answers.
// Each check throws on failure, naming the adapter.
import { readFileSync } from "node:fs";

const FLAGSHIP_SRC = new URL("../../src/mcp-flagship.js", import.meta.url);

/** src/mcp-flagship.js FLAGSHIP_SLUGS, read as text (no src/ import in an adapter test). */
export function sourceFlagshipSlugs() {
  const src = readFileSync(FLAGSHIP_SRC, "utf8");
  const body = /export const FLAGSHIP_SLUGS = \[([\s\S]*?)\];/.exec(src)?.[1] || "";
  return body.split("\n").map((l) => l.replace(/\/\/.*$/, "").trim()).filter(Boolean)
    .map((l) => l.replace(/,$/, "")).map((l) => (l === "MACRO_SERIES_SLUG" ? "us-macro-series" : JSON.parse(l)));
}

/**
 * @param {object} o
 * @param {string} o.label            the package name, for messages
 * @param {string} o.base             the server the adapter reads
 * @param {(opts: object) => Promise<{ tools: any[], execute: Function }>} o.build   the adapter's agent402Tools
 * @param {(tool: any) => string} o.nameOf   a tool's name in this adapter's shape
 * @param {object} o.mod              the adapter module (its exports)
 * @param {string} o.dir              the adapter's directory under adapters/
 * @param {(tool: any, args: object) => Promise<any>} [o.runTool]  runs one tool instance, where the adapter's tools are callable
 */
export async function checkDefaultSet({ label, base, build, nameOf, mod, dir, runTool }) {
  const fail = (m) => { throw new Error(`${label}: ${m}`); };
  const say = (m) => console.log(`ok - ${label}: ${m}`);

  const want = sourceFlagshipSlugs();
  if (want.length < 5 || JSON.stringify([...mod.FLAGSHIP_SLUGS]) !== JSON.stringify(want)) fail(`FLAGSHIP_SLUGS matches src/mcp-flagship.js (${want.join(", ")})`);
  if (JSON.stringify([...mod.CATALOG_TOOL_NAMES]) !== JSON.stringify(["catalog_search", "catalog_find", "catalog_call"])) fail("CATALOG_TOOL_NAMES are the three catalog tools");

  const spec = await (await fetch(`${base}/openapi.json`)).json();
  const listed = new Set();
  for (const methods of Object.values(spec.paths || {})) for (const op of Object.values(methods || {})) { const s = op?.operationId?.replace(/Get$/, ""); if (s) listed.add(s); }
  const flagships = want.filter((s) => listed.has(s));
  if (flagships.length < 5) fail(`control: the server lists at least five flagships (${flagships.join(", ")})`);

  const warn = console.warn; const said = []; console.warn = (...a) => said.push(a.join(" "));
  let def, whole;
  try {
    def = await build({ baseUrl: base });
    if (said.length) said.push("WARNED_ON_DEFAULT");
    whole = await build({ baseUrl: base, fullCatalog: true, freeOnly: false });
  } finally { console.warn = warn; }

  const names = def.tools.map(nameOf);
  const expected = ["catalog_search", "catalog_find", "catalog_call", ...flagships];
  if (JSON.stringify(names) !== JSON.stringify(expected)) fail(`the default set is the three catalog tools then the listed flagships: got ${names.join(", ")}`);
  if (!(names.length < 128)) fail(`the default set holds under 128 tools (${names.length})`);
  say(`the default set is ${names.length} tools (the three catalog tools and ${flagships.length} flagships), under 128`);

  if (!(whole.tools.length > 128)) fail(`control: the full catalog lists more than 128 tools (${whole.tools.length})`);
  if (whole.tools.length !== listed.size) fail(`fullCatalog lists every catalog tool (${whole.tools.length} of ${listed.size})`);
  if (whole.tools.some((t) => ["catalog_search", "catalog_find", "catalog_call"].includes(nameOf(t)))) fail("fullCatalog lists the catalog itself, not the catalog tools");
  if (said.length !== 1 || !said[0].includes(`fullCatalog: returned ${whole.tools.length}`)) fail(`fullCatalog is named once on stderr and the default set never (${JSON.stringify(said)})`);
  say(`fullCatalog lists all ${whole.tools.length} catalog tools and is named once on stderr`);

  const freeDefault = await build({ baseUrl: base, freeOnly: true });
  const freeNames = freeDefault.tools.map(nameOf);
  if (JSON.stringify(freeNames.slice(0, 3)) !== JSON.stringify(["catalog_search", "catalog_find", "catalog_call"]) || freeNames.length > names.length) fail(`freeOnly: true keeps the catalog tools and drops wallet-only flagships (${freeNames.join(", ")})`);
  say(`freeOnly: true on the default set keeps the three catalog tools (${freeNames.length} tools)`);

  const ex = def.execute;
  const found = await ex("catalog_search", { query: "hash", limit: 50 });
  if (!found?.results?.some((r) => r.slug === "hash")) fail("catalog_search finds hash");
  const best = await ex("catalog_find", { task: "sha256 hash of a string" });
  if (!Array.isArray(best?.results) || !best.results.length) fail("catalog_find returns matches");
  const viaCall = await ex("catalog_call", { slug: "hash", params: { text: "hello world", algo: "sha256" } });
  const direct = await ex("hash", { text: "hello world", algo: "sha256" });
  if (!viaCall || JSON.stringify(viaCall) !== JSON.stringify(direct)) fail("catalog_call answers what the tool's own name answers");
  let refused = null;
  try { await ex("catalog_call", { slug: "hash", params: "[1]" }); } catch (e) { refused = e; }
  if (!refused || !/must be a JSON object/.test(refused.message)) fail("catalog_call refuses params that are not an object, before any call");
  const standalone = mod.agent402Execute({ baseUrl: base });
  const viaStandalone = await standalone("catalog_call", { slug: "hash", params: { text: "hello world", algo: "sha256" } });
  if (JSON.stringify(viaStandalone) !== JSON.stringify(direct)) fail("agent402Execute runs catalog_call too");
  if (runTool) {
    const tool = def.tools.find((t) => nameOf(t) === "catalog_call");
    const viaTool = await runTool(tool, { slug: "hash", params: { text: "hello world", algo: "sha256" } });
    if (JSON.stringify(viaTool) !== JSON.stringify(direct)) fail("the catalog_call tool instance runs the call");
  }
  say("execute runs catalog_search, catalog_find and catalog_call; agent402Execute runs them too");

  const readme = readFileSync(new URL(`../../adapters/${dir}/README.md`, import.meta.url), "utf8");
  if (!/## Default tool set/.test(readme) || !/`fullCatalog: true`/.test(readme) || !/catalog_search/.test(readme)) fail("the README states the default set and the fullCatalog opt-in");
  say("the README states the default set and the fullCatalog opt-in");
}
