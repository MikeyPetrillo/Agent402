#!/usr/bin/env node
// /memory (src/memory-page.js) and /integrations/grok-build (src/grok-build-page.js), offline:
//   - /memory lists every memory tool the catalog serves, each at its catalog
//     price, and drops one the catalog does not serve; the bounds it states are
//     src/tools/memory.js's own (read as text: importing it opens the store);
//     the audit retention is the one /privacy reads; the identity sentences
//     follow FREE_MODE as src/payer.js identityPayerOf does; the connector's
//     tool names are the flagship table's;
//   - /integrations/grok-build (Grok Build, formerly Cursor) is in the platform
//     list (listed, no switch) under both names, prints its mark notice naming
//     each mark's owner, says the .cursor paths still serve, answers its former
//     address /integrations/cursor with a 301, prints the connector entry exactly as the connector's
//     instructions publish it and the package entry pinned at the version every
//     other surface prints, and names the connector's payment wires only while
//     the connector takes one;
//   - both pages carry no style attribute, no raw hex and every code block in
//     the shared component, and are dated from their modules.
//
//   node scripts/test-memory-cursor-pages.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { pageText } from "./lib/html-text.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const BASE = "https://agent402.example";
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const { memoryPage, memoryTools, MEMORY_PAGE_PATH, MEMORY_KEY_MAX_CHARS, MEMORY_VALUE_MAX_KB } = await import("../src/memory-page.js");
const { grokBuildPage, GROK_BUILD_SLUG, GROK_BUILD_FORMER_PATH, grokBuildHostedJson, GROK_BUILD_PAGE_NODE_MAJOR } = await import("../src/grok-build-page.js");
const { PLATFORM_INTEGRATIONS, listedPlatformIntegrations } = await import("../src/platform-integrations.js");
const MARKS = await import("../src/mark-notices.js");
const { GROK_BUILD_MARK_NOTICE } = MARKS;
const { mcpInstallHints, AGENT402_MCP_VERSION, FLAGSHIP_MCP_NAMES, mcpInitializeInstructions } = await import("../src/mcp-flagship.js");
const { auditRetentionDays } = await import("../src/memory-retention.js");
const { PAGE_SOURCES } = await import("../src/page-dates.js");
const { routeFailedCallLine } = await import("../src/settlement-footnote.js");
const { SETTLE_FIRST_SENTENCE } = await import("../src/settle-first-copy.js");

const shared = (html, name) => {
  ok((html.match(/<[a-z][^>]*\sstyle="/gi) || []).length === 0, `${name}: no style attribute`);
  const pres = [...html.matchAll(/<pre\b/g)].length, blocks = [...html.matchAll(/<div class="ml-code/g)].length;
  ok(pres > 0 && pres === blocks, `${name}: every code block is the shared component (${pres} pre, ${blocks} blocks)`);
  ok((html.match(/<h1[\s>]/g) || []).length === 1, `${name}: one h1`);
};

// --- /memory -----------------------------------------------------------------
const def = (slug, price, extra = {}) => ({ slug, name: slug, category: "memory", price, description: `${slug} does one thing.`, ...extra });
const catalog = {
  "POST /api/memory": def("memory-write", "$0.004", { discovery: { input: { key: "k/1", value: { a: 1 } } } }),
  "GET /api/memory": def("memory-read", "$0.003"),
  "POST /api/memory/grant": def("memory-grant", "$0.006"),
  "POST /api/memory/new-one": def("memory-zeta", "$0.007"),
  "GET /api/hash": { slug: "hash", name: "hash", category: "utility", price: "$0.001", description: "Hash." },
};
{
  const html = memoryPage(BASE, catalog, { env: {} });
  const t = pageText(html);
  shared(html, "/memory");
  ok(memoryTools(catalog).map((x) => x.slug).join(",") === "memory-write,memory-read,memory-grant,memory-zeta", "the memory tools in page order, an unnamed one after them, nothing from another category");
  for (const [slug, price] of [["memory-write", "$0.004"], ["memory-read", "$0.003"], ["memory-grant", "$0.006"], ["memory-zeta", "$0.007"]]) {
    ok(new RegExp(`href="/tools/${slug}"><span class="mm-slug">${slug}</span><span class="mm-price">\\${price}</span>`).test(html), `${slug}: listed at its catalog price ${price}`);
  }
  ok(!/memory-recall|memory-incr/.test(html.replace(/memory-grant/g, "")) || !html.includes('href="/tools/memory-recall"'), "a tool the catalog does not serve has no row");
  ok(t.includes("A write is $0.004 and a read $0.003.") && /content="[^"]*A write is \$0\.004 and a read \$0\.003, over x402\."/.test(html), "the lead and the description quote the catalog's write and read prices");
  const dollars = [...t.matchAll(/\$(\d+\.\d+)/g)].map((m) => m[1]);
  ok(dollars.length > 0 && dollars.every((d) => ["0.004", "0.003", "0.006", "0.007"].includes(d)), `every dollar figure on the page is a catalog price (${[...new Set(dollars)].join(", ")})`);
  ok(t.includes("/api/memory?key=k%2F1") && t.includes(JSON.stringify({ key: "k/1", value: { a: 1 } })), "the write and read are the catalog's own example input");
  const mem = src("src/tools/memory.js");
  ok(new RegExp(`const MAX_KEY = ${MEMORY_KEY_MAX_CHARS};`).test(mem) && new RegExp(`const MAX_VALUE = ${MEMORY_VALUE_MAX_KB} \\* 1024;`).test(mem), `the stated bounds are memory.js's own (${MEMORY_KEY_MAX_CHARS} characters, ${MEMORY_VALUE_MAX_KB} KB)`);
  ok(t.includes(`up to ${MEMORY_KEY_MAX_CHARS} characters`) && t.includes(`up to ${MEMORY_VALUE_MAX_KB} KB`), "the page states them");
  ok(t.includes(`deleted ${auditRetentionDays({})} days after it is written`) && memoryPage(BASE, catalog, { env: { MEMORY_AUDIT_RETENTION_DAYS: "45" } }).includes("deleted 45 days after it is written"), "the audit retention is the one /privacy reads, setting included");
  ok(t.includes(`On MCP the two are ${FLAGSHIP_MCP_NAMES["memory-read"]} and ${FLAGSHIP_MCP_NAMES["memory-write"]}`), "the connector's tool names are the flagship table's");
  ok(t.includes(`agent402-mcp@${AGENT402_MCP_VERSION}`), "the package entry is pinned at the published version");
  ok(/x402 `?exact`? payment on an EVM network/.test(t.replace(/<[^>]+>/g, "")) || t.includes("x402 exact payment on an EVM network"), "the namespace is the signed EVM exact payer");
  ok(t.includes("A self-hosted server in free mode verifies no payment") && !t.includes("This server runs in free mode"), "paid boot: free mode is described as a self-host's, not this server's");
  const free = pageText(memoryPage(BASE, catalog, { env: { FREE_MODE: "true" } }));
  ok(free.includes("This server runs in free mode") && !free.includes("paid in the call over x402"), "FREE_MODE: the page says this server reads no wallet, and offers no connector payment");
  ok(t.includes("paid in the call over x402"), "paid boot: the hosted connector takes x402 in the call");
  ok(html.includes('href="/guides/durable-memory-for-agents"'), "links the durable-memory guide");
  // The failed-call line is the memory routes' own: no settle-first sentence
  // (no memory route settles first), and only the rail memory takes.
  const failed = pageText((html.match(/<p class="mm-p" data-mm-failed>[\s\S]*?<\/p>/) || [""])[0]).trim();
  ok(failed.startsWith("On the memory routes, a call ending in any status of 400 or above is not charged over x402 (exact, from an EVM wallet).") && failed.endsWith("from an EVM wallet)."), `the failed-call line names only x402 exact from an EVM wallet (${failed})`);
  ok(!!SETTLE_FIRST_SENTENCE && !failed.includes(SETTLE_FIRST_SENTENCE) && !t.includes(SETTLE_FIRST_SENTENCE) && !/MPP|credits|card|Tempo/.test(failed), "no settle-first sentence and no other rail on /memory");
  const sf = { ...catalog };
  Object.defineProperty(sf["POST /api/memory"] = { ...catalog["POST /api/memory"] }, "settlesFirst", { value: true });
  ok(pageText(memoryPage(BASE, sf, { env: {} })).includes(SETTLE_FIRST_SENTENCE), "control: a memory route that may settle first carries the settle-first sentence");
  ok(routeFailedCallLine({ settlesFirst: true }).includes(SETTLE_FIRST_SENTENCE) && routeFailedCallLine({}).startsWith("On this route, ") && !routeFailedCallLine({}).includes(SETTLE_FIRST_SENTENCE), "control: a settle-first tool page's line carries it, another tool page's does not, and the default subject is unchanged");
  ok(JSON.stringify(PAGE_SOURCES[MEMORY_PAGE_PATH]) === JSON.stringify(["src/memory-page.js"]), "dated from its module");
}
// The guide links back, and the site's /memory is the page (no redirect).
{
  ok(/\[memory page\]\(\/memory\)/.test(src("src/guides.js")), "the durable-memory guide links /memory");
  const site = src("src/server/site-pages.js");
  ok(/app\.get\(MEMORY_PAGE_PATH, [^\n]*memoryPage\(BASE_URL, CATALOG\)/.test(site) && !/app\.get\("\/memory", [^\n]*redirect/.test(site), "/memory serves the page, not a redirect");
  ok(/"\/memory", "Memory", /.test(src("src/ledger-chrome.js")), "the tools menu links /memory");
  ok(/loc: `\$\{baseUrl\}\/memory`/.test(src("src/seo.js")) && /- \[Memory\]\(\$\{baseUrl\}\/memory\)/.test(src("src/seo.js")), "the sitemap and /llms-full.txt list /memory");
}

// --- /integrations/grok-build -------------------------------------------------
{
  const p = PLATFORM_INTEGRATIONS.find((x) => x.slug === GROK_BUILD_SLUG);
  ok(GROK_BUILD_SLUG === "grok-build" && p && !p.listedWith && listedPlatformIntegrations({}).some((x) => x.slug === GROK_BUILD_SLUG) && p.mark === "GROK_BUILD_MARK_NOTICE", "grok-build: in the platform list, listed, with its notice named");
  ok(p.name === "Grok Build (formerly Cursor)" && /Grok Build/.test(p.llms) && /Cursor/.test(p.llms), "the listed name and the llms clause carry both names, so a reader searching either finds it");
  ok(!PLATFORM_INTEGRATIONS.some((x) => x.slug === "cursor") && !("CURSOR_MARK_NOTICE" in MARKS), "control: no entry or notice under the former name is left to list");
  ok(GROK_BUILD_MARK_NOTICE.includes("Grok Build is a trademark of SpaceX Super Intelligence LLC") && GROK_BUILD_MARK_NOTICE.includes("Cursor is a trademark of Anysphere, Inc.") && /not affiliated with, endorsed by or sponsored by either company\.$/.test(GROK_BUILD_MARK_NOTICE), "the notice names each mark's owner as its own terms state it and disclaims endorsement and sponsorship");
  const html = grokBuildPage(BASE, { wires: { names: ["x402", "MPP"], phrase: "x402 or MPP" } });
  const t = pageText(html);
  shared(html, "/integrations/grok-build");
  ok(t.includes(GROK_BUILD_MARK_NOTICE), "prints its mark notice");
  ok(/<h1 class="[^"]*ml-h1-display[^"]*">Agent402 tools in Grok Build \(formerly Cursor\)<\/h1>/.test(html) && html.includes("<title>Agent402 tools in Grok Build (formerly Cursor), over MCP"), "the title and heading lead with our own mark and carry both names");
  ok(html.includes(`<link rel="canonical" href="${BASE}/integrations/grok-build"`) || html.includes(`href="${BASE}/integrations/grok-build"`), "canonical at the new address");
  ok(t.includes("Cursor is now Grok Build") && t.includes(".cursor/mcp.json") && t.includes("~/.cursor/mcp.json") && t.includes("Grok Build keeps the .cursor folder"), "says the rename and that the .cursor paths Grok Build's docs give still serve");
  const hosted = grokBuildHostedJson(`${BASE}/mcp`);
  const instr = String(mcpInitializeInstructions(BASE));
  ok(t.includes(hosted), "prints the hosted entry");
  ok(instr.includes(`Grok Build (formerly Cursor) mcp.json: ${grokBuildHostedJson(`${BASE}/mcp`)}`), "the hosted entry is the one the connector's instructions publish");
  ok(JSON.stringify(JSON.parse(hosted)) === JSON.stringify(mcpInstallHints(BASE).cursorMcpJson), "the hosted entry is mcpInstallHints' own");
  ok(t.includes(`agent402-mcp@${AGENT402_MCP_VERSION}`) && !/agent402-mcp@(?!\d)/.test(t), "the package entry is pinned at the published version");
  const engines = JSON.parse(src("mcp/package.json")).engines?.node || "";
  ok(engines === `>=${GROK_BUILD_PAGE_NODE_MAJOR}`, `the Node.js floor is the package's own (${engines})`);
  ok(t.includes("asks for its payment in the call over x402 or MPP"), "names the connector's wires while it takes them");
  const none = pageText(grokBuildPage(BASE, { wires: { names: [], phrase: "" } }));
  ok(!/asks for its payment in the call/.test(none), "free mode: names no connector payment");
  ok(JSON.stringify(PAGE_SOURCES[`/integrations/${GROK_BUILD_SLUG}`]) === JSON.stringify(["src/grok-build-page.js"]) && !PAGE_SOURCES["/integrations/cursor"], "dated from its module, at the new address only");
  ok(/\[Grok Build \(formerly Cursor\) page\]\(\/integrations\/grok-build\)/.test(src("src/guides.js")) && !src("src/guides.js").includes("](/integrations/cursor)"), "the agent-hosts guide links the page at its new address");
  const site = src("src/server/site-pages.js");
  ok(/app\.get\(`\/integrations\/\$\{GROK_BUILD_SLUG\}`/.test(site), "the site serves it before the package pages");
  ok(GROK_BUILD_FORMER_PATH === "/integrations/cursor" && /app\.get\(GROK_BUILD_FORMER_PATH, \(_req, res\) => res\.redirect\(301, `\/integrations\/\$\{GROK_BUILD_SLUG\}`\)\)/.test(site), "the former address answers 301 to the page (the live answer is test-static-pages')");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
