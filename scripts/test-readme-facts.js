// Facts the README and the wiki state by hand, held to their source (offline):
//   - every "N+ skill packs" / "N+ multi-tool" claim is the floor sync-count.js
//     enforces (PACK_BRAND_FLOOR);
//   - every agent report range is REPORT_TIERS' range, and the IPO digest's
//     price is the ipo-report kit's;
//   - the README's Decide section names the two settings the main server
//     needs to serve /api/decide (the ones src/tools/decide-kit.js reads);
//   - the wiki Home "Start here" table links the pages a reader starts from,
//     and every wiki page is linked from the sidebar or Home;
//   - Self-Hosting's PAYMENT_NETWORKS example names every rail in src/rails.js;
//   - README, the wiki sidebar, Self-Hosting and CONTRIBUTING link the
//     configuration reference and .env.example.
// The README's /v1 table is held to the served catalog by test-docs-truth.js.
//
//   node scripts/test-readme-facts.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PACK_BRAND_FLOOR } from "./sync-count.js";
import { agentReportPriceRange } from "../src/report-tiers.js";
import { IPO_TIERS } from "../src/tools/ipo-report-kit.js";
import { RAILS, railKey } from "../src/rails.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const surfaces = ["README.md", "package.json", "llms-install.md", ...readdirSync(join(ROOT, "wiki")).filter((f) => f.endsWith(".md")).map((f) => `wiki/${f}`),
  ...readdirSync(join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`), "mcp/README.md", "client/README.md"];
const texts = surfaces.map((f) => { try { return [f, read(f)]; } catch { return null; } }).filter(Boolean);

// --- pack count ---
const PACK_CLAIM = /\b(\d+)\+ (?:curated )?(?:multi-tool )?(?:(?:skill )?packs|multi-tool (?:workflows|skill packs))\b/gi;
const packClaims = texts.flatMap(([f, t]) => [...t.matchAll(PACK_CLAIM)].map((m) => [f, Number(m[1])]));
ok(packClaims.length >= 5, `the pack claim is read on several surfaces (${packClaims.length})`);
const wrongPacks = packClaims.filter(([, n]) => n !== PACK_BRAND_FLOOR);
ok(wrongPacks.length === 0, `every skill-pack claim says ${PACK_BRAND_FLOOR}+, the floor sync-count.js enforces${wrongPacks.length ? `: ${wrongPacks.map(([f, n]) => `${f} ${n}+`).join(", ")}` : ""}`);
ok([..."some 70+ skill packs, all 70+ packs, 70+ curated multi-tool workflows".matchAll(PACK_CLAIM)].length === 3, "control: a stale claim is read in each form");

// --- report range ---
const r = agentReportPriceRange();
const fmt = (n) => `$${n.toFixed(2)}`;
const RANGE = /(\$\d+\.\d{2}) to (\$\d+\.\d{2})(?= (?:per report over x402|that\s+(?:>\s*)?way))/g;
const ranges = texts.flatMap(([f, t]) => [...t.matchAll(RANGE)].map((m) => [f, m[1], m[2]]));
ok(ranges.length >= 2, `the agent report range is read on the README and wiki (${ranges.length})`);
const wrongRanges = ranges.filter(([, a, b]) => a !== fmt(r.min) || b !== fmt(r.max));
ok(wrongRanges.length === 0, `every agent report range is ${fmt(r.min)} to ${fmt(r.max)} (REPORT_TIERS)${wrongRanges.length ? `: ${wrongRanges.map((x) => x.join(" ")).join("; ")}` : ""}`);
const ipo = texts.flatMap(([f, t]) => [...t.matchAll(/\((\$\d+\.\d{2}) for the IPO digest\)/g)].map((m) => [f, m[1]]));
ok(ipo.length >= 2 && ipo.every(([, p]) => p === IPO_TIERS["ipo-report"].price), `the IPO digest's price beside the range is the kit's ${IPO_TIERS["ipo-report"].price} (${ipo.length} read)`);
const readme = read("README.md");
for (const line of readme.split("\n").filter((l) => /per report over x402|finished \*\*report\*\* costs/.test(l))) {
  ok(/IPO digest/.test(line) || /IPO digest/.test(readme.slice(readme.indexOf(line), readme.indexOf(line) + line.length + 120)), `a README report range names the IPO digest beside it ("${line.trim().slice(0, 60)}...")`);
}

// --- Decide self-hosting ---
const decideKit = read("src/tools/decide-kit.js");
const decideVars = [...decideKit.matchAll(/process\.env\.(DECIDE_[A-Z_]+)/g)].map((m) => m[1]);
// The README's Decide section moved to the wiki's Decide page (the README links it).
const decidePage = read("wiki/Decide.md");
const decideAt = decidePage.indexOf("## Decide: describe the job");
const decideNext = decidePage.indexOf("\n## ", decideAt + 5);
const decideSection = decideAt < 0 ? "" : decidePage.slice(decideAt, decideNext < 0 ? undefined : decideNext);
ok(decideVars.length >= 2 && decideVars.every((v) => decideSection.includes(`\`${v}\``)), `the Decide section the README links (wiki/Decide.md) names ${decideVars.join(" and ")}`);
ok(/start:decide/.test(decideSection) && /404/.test(decideSection), "it names the service's start script and what the route answers without them");

// --- contents line ---
// The first screen ends with one line of links to the README's main sections:
// each is a real heading of this file, in the order the sections appear.
{
  const { headingSlugs } = await import("./doc-links.js");
  const firstSection = readme.indexOf("\n## ");
  const line = readme.slice(0, firstSection).split("\n").find((l) => l.startsWith("**Contents:**")) || "";
  const anchors = [...line.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]);
  const slugs = headingSlugs(readme);
  ok(anchors.length >= 8, `the README's first screen has a contents line (${anchors.length} sections)`);
  const dead = anchors.filter((a) => !slugs.has(a));
  ok(dead.length === 0, `every contents link is a heading of the README${dead.length ? `; dead: ${dead.join(", ")}` : ""}`);
  const order = [...slugs].filter((x) => anchors.includes(x));
  ok(JSON.stringify(order) === JSON.stringify(anchors), "the contents line follows the order of the sections");
}

// --- the README stays short: reference sections live in the wiki ---
// The README keeps the first screen, the quick start, the payments summary and
// the independent records; each long reference section is one line under
// "## Reference" that links the wiki page holding it. A section that grows back
// trips the line budget; a link to a page or heading that does not exist fails.
{
  const { headingSlugs } = await import("./doc-links.js");
  // 340 for the prose, and the 21 lines of the "which package for which
  // framework" table (scripts/test-package-usage.js holds it to the client
  // README's rows), which a first user needs on the first page they open.
  const README_MAX_LINES = 361;
  const lineCount = readme.replace(/\n$/, "").split("\n").length;
  ok(lineCount <= README_MAX_LINES, `README.md is ${lineCount} lines, within its budget of ${README_MAX_LINES} (move a long section to the wiki and link it under "## Reference")`);
  const headings = readme.split("\n").filter((l) => l.startsWith("## ")).map((l) => l.slice(3));
  for (const keep of ["Receipts and verification", "Run it yourself in 30 seconds", "Pay per call from a wallet", "Reference", "Independent records", "Official packages and endpoints"]) ok(headings.includes(keep), `the README keeps "${keep}"`);
  const at = readme.indexOf("\n## Reference\n");
  const section = at < 0 ? "" : readme.slice(at, readme.indexOf("\n## ", at + 5));
  const bullets = section.split("\n").filter((l) => l.startsWith("- **"));
  const links = bullets.map((l) => /\]\(https:\/\/github\.com\/MikeyPetrillo\/Agent402\/wiki\/([A-Za-z0-9-]+)(?:#([^)]+))?\)\.$/.exec(l));
  ok(bullets.length >= 14 && links.every(Boolean), `each of the ${bullets.length} reference lines ends with its wiki link`);
  const dead = [];
  for (const m of links.filter(Boolean)) {
    let page = null;
    try { page = read(`wiki/${m[1]}.md`); } catch { /* reported below */ }
    if (page === null) dead.push(`wiki/${m[1]}.md is missing`);
    else if (m[2] && !headingSlugs(page).has(m[2])) dead.push(`wiki/${m[1]}.md has no heading #${m[2]}`);
  }
  ok(dead.length === 0, `every reference link resolves to a wiki file and a heading in it${dead.length ? `: ${dead.join("; ")}` : ""}`);
  // Moved sections stay moved: the heading is on the wiki page, not here.
  const MOVED = { "What's in the catalog": "Tool-Catalog", "LLM gateway (`/v1`)": "LLM-Gateway", "For humans: reports and monitors": "Reports-and-Monitors", "Decide: describe the job": "Decide", "Skill packs: ": "Skill-Packs", "x402 Index: Find": "x402-Index-and-Router", "Live payments view": "Architecture", "Plug into your agent framework": "Adapters", "Add your own tool": "Contributing", "Optional: charge per call with x402": "Self-Hosting", "Why it's solid": "Security-Model", "Agent402 in the x402 ecosystem": "Payments-and-x402", "Repository map": "Architecture" };
  for (const [head, page] of Object.entries(MOVED)) {
    ok(!headings.some((h) => h.startsWith(head)) && read(`wiki/${page}.md`).split("\n").some((l) => l.startsWith(`## ${head}`)), `"${head}..." lives on wiki/${page}.md and the README links it`);
  }
  // The independent records are bare badge lines.
  const rec = readme.slice(readme.indexOf("\n## Independent records\n"), readme.indexOf("\n## ", readme.indexOf("\n## Independent records\n") + 5)).split("\n").filter((l) => l.startsWith("[!["));
  ok(rec.length >= 5 && rec.every((l) => /^\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\)$/.test(l)), `Independent records holds ${rec.length} bare badge lines`);
  ok("a\nb\n".replace(/\n$/, "").split("\n").length === 2, "control: the line count ignores the final newline");
}

// --- wiki Home and orphans ---
const wikiLinks = (t) => [...t.matchAll(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g)].map((m) => (m[2] || m[1]).trim().replace(/ /g, "-"));
const home = read("wiki/Home.md");
const startHere = home.slice(home.indexOf("## Start here"), home.indexOf("\n## ", home.indexOf("## Start here") + 5));
const startLinks = new Set(wikiLinks(startHere));
const mustStart = ["AWS-Bedrock-AgentCore", "Buying-at-Volume", "Circle-Gateway", "Seller-Reputation", "Configuration", "Troubleshooting", "Upgrading", "Contributing", "agent402-client", "Self-Hosting"];
const missingStart = mustStart.filter((p) => !startLinks.has(p));
ok(missingStart.length === 0, `wiki Home "Start here" links ${mustStart.length} entry pages${missingStart.length ? ` (missing ${missingStart.join(", ")})` : ""}`);
const linked = new Set([...wikiLinks(read("wiki/_Sidebar.md")), ...wikiLinks(home)]);
const orphans = readdirSync(join(ROOT, "wiki")).filter((f) => f.endsWith(".md") && !f.startsWith("_")).map((f) => f.slice(0, -3)).filter((p) => !linked.has(p));
ok(orphans.length === 0, `every wiki page is linked from the sidebar or Home${orphans.length ? ` (orphans: ${orphans.join(", ")})` : ""}`);

// --- PAYMENT_NETWORKS example ---
const sh = read("wiki/Self-Hosting-Variables.md");
const row = sh.split("\n").find((l) => l.startsWith("| `PAYMENT_NETWORKS`")) || "";
const example = (/e\.g\. `([a-z,]+)`/.exec(row) || [])[1] || "";
const keys = RAILS.map(railKey);
const missingNets = keys.filter((k) => !example.split(",").includes(k));
ok(example && missingNets.length === 0, `Self-Hosting Variables' PAYMENT_NETWORKS example names every rail (${keys.length})${missingNets.length ? `; missing ${missingNets.join(", ")}` : ""}`);

// --- configuration reference links ---
const CONF = /docs\/configuration\.md/;
const ENV = /\.env\.example/;
for (const f of ["README.md", "CONTRIBUTING.md", "wiki/Self-Hosting.md", "wiki/Configuration.md"]) {
  const t = read(f);
  ok(CONF.test(t) && ENV.test(t), `${f} links the configuration reference and .env.example`);
}
ok(/\[\[Configuration\]\]/.test(read("wiki/_Sidebar.md")), "the wiki sidebar links the Configuration page");
ok(!/—/.test(read(".env.example")), ".env.example carries no em dash");

console.log(`\ntest-readme-facts: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
