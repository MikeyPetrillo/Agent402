// Every tool route and skill pack we ever published, so a retirement that
// forgets src/retired-tools.js fails CI instead of turning a route an outside
// index still lists into the guessed-slug 404.
//
// The snapshot (scripts/published-slugs.json) holds two lists:
//   tools: the first path segment after /api/ of every tool route we served
//          (the segment retiredEntryFor matches on; usually the slug). A
//          retired route outside /api (an entry with its own `route`) is
//          not one.
//   packs: every skill-pack slug served at /api/skill/<slug>
// The retired pairwise converters are excluded: server.js answers those with
// their own 410 (RETIRED_CONVERT_API_RE).
//
// The rule it enforces (scripts/test-retired-routes.js runs the check): every
// snapshot entry is live in the booted catalog, listed only when a key is
// present (the env-gated kits), or retired in src/retired-tools.js. And every
// live entry is in the snapshot, so adding a tool means regenerating it:
//
//   node scripts/published-slugs.js            check (boots a free server)
//   node scripts/published-slugs.js --write    union the live catalog, the
//                                              env-gated kits and the registry
//                                              into the snapshot
//   node scripts/published-slugs.js --write --history
//                                              also union every route and pack
//                                              git history of origin/main
//                                              ever carried in the kits,
//                                              src/server.js and the modules
//                                              moved out of it (how the first
//                                              snapshot was built)
// Entries are never removed by --write: a route once published stays in the
// snapshot for good, which is the point.
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { getFreePort } from "./lib/free-port.js";
import { REPO_ROOT, inlinedModules } from "./lib/server-source.js";
import { RETIRED_TOOLS, RETIRED_PACKS } from "../src/retired-tools.js";
import { waitUntil } from "./lib/wait-until.js";
import { ownStoreEnv } from "./lib/own-stores.js";

export const SNAPSHOT_URL = new URL("./published-slugs.json", import.meta.url);

const isConvert = (seg) => seg === "convert" || /^convert-[a-z0-9-]+-to-[a-z0-9-]+$/.test(seg);

/** Split route paths ("/api/x", "/api/skill/y", "POST /api/x") into tool segments and packs. */
export function segmentsOf(paths) {
  const tools = new Set();
  const packs = new Set();
  for (const raw of paths) {
    const path = String(raw || "").replace(/^(GET|POST|PUT|DELETE|PATCH|HEAD)\s+/, "");
    const pack = /^\/api\/skill\/([a-z0-9-]+)$/.exec(path);
    if (pack) { packs.add(pack[1]); continue; }
    const tool = /^\/api\/([a-z0-9][a-z0-9-]*)(?:\/|$)/.exec(path);
    if (tool && tool[1] !== "skill" && !isConvert(tool[1])) tools.add(tool[1]);
  }
  return { tools, packs };
}

/** Routes of the kits that are listed only when their key is present. A keyless
 *  boot does not serve them, so they count as live here, not as retired. */
export async function envGatedSegments() {
  const gated = segmentsOf((await envGatedTools()).map((t) => t.route));
  // The packs whose answer is the stock data are listed under the same switch.
  const { STOCK_CORE_PACK_SLUGS } = await import("../src/skills.js");
  for (const p of STOCK_CORE_PACK_SLUGS) gated.packs.add(p);
  return gated;
}

/** The tool entries of the kits listed only when their key or switch is set. */
export async function envGatedTools() {
  const kits = await Promise.all([
    import("../src/tools/llm-gateway-kit.js").then((m) => m.LLM_GATEWAY_TOOLS),
    import("../src/tools/x-data-kit.js").then((m) => m.X_DATA_TOOLS),
    import("../src/tools/judge-kit.js").then((m) => m.JUDGE_TOOLS),
    import("../src/tools/b2b-enrich-kit.js").then((m) => m.B2B_ENRICH_TOOLS),
    // Listed only with RUGCHECK_TOOLS=on.
    import("../src/tools/solana-intel-kit.js").then((m) => m.SOLANA_INTEL_TOOLS.filter((t) => m.RUGCHECK_SLUGS.has(t.slug))),
    import("../src/tools/token-brief-kit.js").then((m) => m.TOKEN_BRIEF_TOOLS),
    // Listed only where x402 upto is offered (X402_UPTO_NETWORKS; src/tools/room-types-multi.js).
    import("../src/tools/room-types-multi.js").then((m) => [{ route: m.ROOM_TYPES_BATCH_ROUTE, slug: m.ROOM_TYPES_BATCH_SLUG }]),
    // Listed only where x402 upto is offered, or on a free-mode server (src/tools/policy-finder-kit.js).
    import("../src/tools/policy-finder-kit.js").then((m) => [m.POLICY_FINDER_TOOL]),
    // Listed only with TRANSCRIBE_LONG=on.
    import("../src/tools/stt-kit.js").then((m) => [m.STT_LONG_TOOL]),
    // Listed only with an active stock provider (STOCK_DATA_PROVIDER and its key).
    import("../src/tools/finance-kit.js").then((m) => m.FINANCE_TOOLS),
    // Listed only with CONTRACTOR_REPORT=on (src/contractor-report-switch.js).
    import("../src/tools/contractor-report-kit.js").then((m) => m.CONTRACTOR_TOOLS),
    // Listed only while the market data key is set (src/coin-alert-switch.js).
    import("../src/tools/coin-alert-kit.js").then((m) => m.COIN_ALERT_TOOLS),
    // Listed only with BATCH_JOBS=on (src/tools/batch-kit.js).
    import("../src/tools/batch-kit.js").then((m) => m.BATCH_TOOLS_ALL),
    // Listed only with FORM_INBOX=on and credits on sale (src/form-inbox-switch.js).
    import("../src/tools/form-inbox-kit.js").then((m) => m.FORM_INBOX_TOOLS_ALL),
    // Listed only while COMPANIES_HOUSE_API_KEY is set (src/companies-house-switch.js).
    import("../src/tools/companies-house-kit.js").then((m) => m.COMPANIES_HOUSE_TOOLS),
    // Listed only with KALSHI_TOOLS=on (src/kalshi-switch.js).
    import("../src/tools/prediction-market-kit.js").then((m) => m.PREDICTION_MARKET_TOOLS),
    // Listed only when FLIGHT_SELLERS_JSON names sellers; built here with a
    // placeholder seller per kind just to read the route names.
    import("../src/tools/flights-kit.js").then((m) => m.buildFlightTools({
      sellers: Object.fromEntries(["search", "status"].map((k) => [k, [{ url: "https://flights.example.invalid/x", method: "GET", format: k === "search" ? "fare-search-v1" : "flight-track-v1", maxUsd: 0.001, payTo: "0x" + "0".repeat(40), body: null }]])),
      pay: async () => { throw new Error("route listing only"); },
    })),
  ]);
  return kits.flat();
}

export function loadSnapshot() {
  const j = JSON.parse(readFileSync(SNAPSHOT_URL, "utf8"));
  return { tools: new Set(j.tools || []), packs: new Set(j.packs || []) };
}

/** The paths whose git history can carry a route or a pack: the kits, the
 *  pack list, src/server.js, every module under src/server/ (code moved out of
 *  server.js keeps serving its routes from there), and every module that
 *  server.js or x402-index.js inlines (scripts/lib/server-source.js), wherever
 *  it lives. A route added only inside a moved module is still read. */
export function historyPaths(root) {
  const inlined = [...inlinedModules("src/server.js", root), ...inlinedModules("src/x402-index.js", root)];
  return [...new Set(["src/tools", "src/skills.js", "src/server.js", "src/server", ...inlined])];
}

/** Every /api tool route and skill pack that git history of origin/main carried. */
export function historySegments(ref = "origin/main", { cwd = REPO_ROOT } = {}) {
  const log = execFileSync("git", ["log", "-p", "-m", "--first-parent", "--format=", ref, "--", ...historyPaths(cwd)], { cwd, maxBuffer: 1 << 30, encoding: "utf8" });
  const paths = [];
  let inSkills = false;
  for (const line of log.split("\n")) {
    if (line.startsWith("+++ ")) { inSkills = line.endsWith("/src/skills.js"); continue; }
    if (!line.startsWith("+")) continue;
    for (const m of line.matchAll(/route:\s*["'`](?:GET|POST) (\/api\/[^"'`\s$?]+)["'`]/g)) paths.push(m[1]);
    const pack = inSkills && /^\+ {4}slug: "([a-z0-9-]+)",\s*$/.exec(line);
    if (pack) paths.push(`/api/skill/${pack[1]}`);
  }
  return segmentsOf(paths);
}

/** Boot a free server and read the live catalog's route segments. */
export async function liveSegments() {
  const port = await getFreePort();
  const proc = spawn(process.execPath, ["src/server.js"], {
    cwd: new URL("..", import.meta.url),
    // Stores of its own: a server in another checkout or suite never shares its SQLite files.
    env: { ...process.env, ...ownStoreEnv("published-slugs"), FREE_MODE: "true", PORT: String(port), X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  try {
    await waitUntil(async () => { try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });
    const pricing = await (await fetch(`http://127.0.0.1:${port}/api/pricing`)).json();
    return segmentsOf((pricing.endpoints || []).map((e) => e.path));
  } finally { proc.kill("SIGTERM"); }
}

/** What the rule finds wrong. Empty arrays everywhere = consistent. */
export function accountFor({ snapshot, live, gated, retiredTools = RETIRED_TOOLS, retiredPacks = RETIRED_PACKS }) {
  const unaccounted = [];
  for (const t of snapshot.tools) if (!live.tools.has(t) && !gated.tools.has(t) && !Object.hasOwn(retiredTools, t)) unaccounted.push(`tool ${t}`);
  for (const p of snapshot.packs) if (!live.packs.has(p) && !gated.packs?.has(p) && !Object.hasOwn(retiredPacks, p)) unaccounted.push(`pack ${p}`);
  const missingFromSnapshot = [
    ...[...live.tools, ...gated.tools].filter((t) => !snapshot.tools.has(t)).map((t) => `tool ${t}`),
    ...[...live.packs, ...(gated.packs || [])].filter((p) => !snapshot.packs.has(p)).map((p) => `pack ${p}`),
    ...Object.keys(retiredTools).filter((t) => !retiredTools[t].route && !snapshot.tools.has(t)).map((t) => `retired tool ${t}`),
    ...Object.keys(retiredPacks).filter((p) => !snapshot.packs.has(p)).map((p) => `retired pack ${p}`),
  ];
  return { unaccounted: [...new Set(unaccounted)].sort(), missingFromSnapshot: [...new Set(missingFromSnapshot)].sort() };
}

async function main() {
  const write = process.argv.includes("--write");
  const withHistory = process.argv.includes("--history");
  const [live, gated] = await Promise.all([liveSegments(), envGatedSegments()]);
  if (live.tools.size < 100) { console.error(`published-slugs: the booted catalog listed only ${live.tools.size} tools; refusing to trust it`); process.exit(1); }
  if (write) {
    let prior = { tools: new Set(), packs: new Set() };
    try { prior = loadSnapshot(); } catch { /* first write */ }
    const hist = withHistory ? historySegments() : { tools: new Set(), packs: new Set() };
    const tools = new Set([...prior.tools, ...live.tools, ...gated.tools, ...hist.tools, ...Object.keys(RETIRED_TOOLS).filter((slug) => !RETIRED_TOOLS[slug].route)]);
    const packs = new Set([...prior.packs, ...live.packs, ...gated.packs, ...hist.packs, ...Object.keys(RETIRED_PACKS)]);
    const out = {
      _note: "Every /api tool route segment and skill pack ever published. Regenerate with `node scripts/published-slugs.js --write`; entries are never removed. See the script header.",
      tools: [...tools].sort(),
      packs: [...packs].sort(),
    };
    writeFileSync(SNAPSHOT_URL, JSON.stringify(out, null, 2) + "\n");
    console.log(`published-slugs: wrote ${out.tools.length} tools and ${out.packs.length} packs`);
    // The day each one was first published (/api/catalog-changes) follows the
    // snapshot's history: regenerated here so the two never drift apart.
    try { const { writeTable } = await import("./gen-catalog-added.js"); console.log(`published-slugs: ${writeTable()}`); } catch (e) { console.error(`published-slugs: run node scripts/gen-catalog-added.js --write (${e.message})`); }
  }
  const { unaccounted, missingFromSnapshot } = accountFor({ snapshot: loadSnapshot(), live, gated });
  if (missingFromSnapshot.length) console.error(`published-slugs: live or retired but missing from the snapshot (run --write): ${missingFromSnapshot.join(", ")}`);
  if (unaccounted.length) console.error(`published-slugs: published, not live, and not in src/retired-tools.js (add each with its retirement date): ${unaccounted.join(", ")}`);
  // The dated table follows the snapshot's history: a snapshot edited by hand
  // (or merged from a branch that never regenerated it) leaves it stale, and
  // the check says so here rather than only in the catalog-changes suite.
  let tableDrift = [];
  try {
    const { isShallow, readTable, buildTable, diffTables } = await import("./gen-catalog-added.js");
    if (!isShallow()) tableDrift = diffTables(readTable(), buildTable());
  } catch (e) { tableDrift = [`could not read the history (${e.message})`]; }
  if (tableDrift.length) console.error(`published-slugs: src/generated/catalog-added.json is stale (run --write, or node scripts/gen-catalog-added.js --write): ${tableDrift.join("; ")}`);
  if (missingFromSnapshot.length || unaccounted.length || tableDrift.length) process.exit(1);
  console.log("published-slugs: every published route is live, key-gated, or retired, and the dated table matches history");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
