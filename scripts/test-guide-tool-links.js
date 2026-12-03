// A guide that names a tool by its slug links the slug to the tool's page
// (/tools/<slug>), so a reader can click through and the tool page's "Guides
// that use this tool" section (guidesNaming) lists the guide. A guide's meta
// description is its own sentence, not its short index card text. The Claude
// filings landing is linked from the pages its readers come through. Offline:
// pages are rendered in process.
//
//   node scripts/test-guide-tool-links.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const published = JSON.parse(readFileSync(new URL("../scripts/published-slugs.json", import.meta.url), "utf8"));
const TOOL_SLUGS = new Set(published.tools || []);
const { guidePage, guidesNaming } = await import("../src/guides.js");
const { META_DESCRIPTION_MAX } = await import("../src/seo-meta.js");
const SITE = "https://agent402.tools";
const decode = (s) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

// Guides written as a tour of tools: every tool slug they show is a link.
for (const slug of ["weather-for-agents", "verify-signed-receipts"]) {
  const html = String(guidePage(SITE, slug) || "");
  ok(html.includes("<h1"), `${slug}: renders`);
  const body = html.slice(html.indexOf('class="gp-body"'));
  const bare = [...body.matchAll(/(<a [^>]*>)?<code>([a-z0-9-]+)<\/code>/g)].filter((m) => TOOL_SLUGS.has(m[2]) && !(m[1] && m[1].includes(`href="/tools/${m[2]}"`))).map((m) => m[2]);
  ok(bare.length === 0, `${slug}: every tool slug it shows links its tool page${bare.length ? ` (unlinked: ${[...new Set(bare)].join(", ")})` : ""}`);
}

// The weather guide reaches each of its tools' pages.
{
  const html = String(guidePage(SITE, "weather-for-agents"));
  const linked = new Set([...html.matchAll(/href="\/tools\/([a-z0-9-]+)"/g)].map((m) => m[1]));
  ok(linked.size >= 19, `weather-for-agents links its tools (${linked.size})`);
  for (const t of ["degree-days", "marine-forecast", "climate-risk-report", "weather-daily"]) {
    ok(guidesNaming({ slug: t, route: `GET /api/${t}` }).some((g) => g.slug === "weather-for-agents"), `${t}: its page lists the weather guide`);
  }
  ok(/Information only, not an engineering, insurance or investment assessment/.test(html), "weather-for-agents: the climate risk report carries its information-only line");
  const meta = decode((html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "");
  ok(meta.length >= 120 && meta.length <= META_DESCRIPTION_MAX && !/^Frost odds, degree days/.test(meta), `weather-for-agents: its own meta description, ${meta.length} characters (${meta})`);
}

// /sec-filings-and-crypto-stats-for-claude is linked from the pages its
// readers come through: the Anthropic integration and its two sibling landings.
{
  const { CLAUDE_FILINGS_PATH, insiderTradesApiPage, cryptoHistoryStatsApiPage } = await import("../src/search-landings.js");
  const { integrationPage } = await import("../src/integration-pages.js");
  const def = (slug, route) => ({ slug, route, price: "$0.01", description: slug, discovery: { input: {} } });
  const catalog = Object.fromEntries([["edgar-insider-trades", "GET /api/edgar-insider-trades"], ["token-diligence", "POST /api/token-diligence"], ["hash", "POST /api/hash"]].map(([s, r]) => [r, def(s, r)]));
  const href = `href="${CLAUDE_FILINGS_PATH}"`;
  ok(String(integrationPage(SITE, "anthropic", catalog) || "").includes(href), "/integrations/anthropic links the Claude filings page");
  ok(String(insiderTradesApiPage(SITE, catalog) || "").includes(href), "/insider-trades-api links the Claude filings page");
  ok(String(cryptoHistoryStatsApiPage(SITE, catalog) || "").includes(href), "/crypto-history-stats-api links the Claude filings page");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
