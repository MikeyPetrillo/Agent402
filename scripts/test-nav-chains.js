// Offline contract test: the site chrome names the chains through ONE link,
// "sellers by chain" (/marketplace), in the hover dropdown and the mobile
// menu. The per-chain lists were removed from the menus; every rail stays
// reachable from the marketplace directory. This pins that the menus neither
// list a chain nor drop the single link, whatever the live index reports.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ledgerShell, setNavIndexProvider } from "../src/ledger-chrome.js";
import { RAILS as RAIL_TABLE, railKey } from "../src/rails.js";

let failed = 0;
const ok = (cond, msg) => {
  if (cond) console.log(`  ✓ ${msg}`);
  else {
    failed++;
    console.error(`  ✗ ${msg}`);
  }
};

const RAILS = RAIL_TABLE.map(railKey);
const shellFor = (provider) => {
  setNavIndexProvider(provider);
  return ledgerShell({ title: "t", description: "d", canonical: "https://x/", baseUrl: "https://x", body: "" });
};
const liveChains = (labels) => () => ({ chains: labels.map((label) => ({ label, href: `/${label}`, sellers: 5, tools: 9, healthy: true })) });
const scenarios = [
  ["static fallback", null],
  ["live index with every rail", liveChains(RAILS)],
  ["live index with 24 chains", liveChains([...RAILS, ...Array.from({ length: 11 }, (_, i) => `chain${13 + i}`)])],
];

for (const [name, provider] of scenarios) {
  const html = shellFor(provider);
  const marketLinks = (html.match(/href="\/marketplace"/g) || []).length;
  ok(marketLinks >= 2 && (html.match(/>sellers by chain</g) || []).length === 2, `${name}: "sellers by chain" is in the dropdown and the mobile menu (found ${marketLinks} /marketplace links)`);
  const chainLinks = RAILS.filter((c) => html.includes(`href="/${c}"`)).length;
  ok(chainLinks === 0 && !html.includes('class="ml-mm-chip'), `${name}: no per-chain link is listed in the site menus (found ${chainLinks})`);
}

setNavIndexProvider(null);

// The marketplace dropdown names /marketplace once ("sellers by chain"): no
// second row to the same page.
{
  const html = shellFor(null);
  const start = html.indexOf("SELLERS, INDEXED AND VERIFIED");
  const panel = start > 0 ? html.slice(start, html.indexOf("</span>\n            </span>", start)) : "";
  const rows = (panel.match(/href="\/marketplace"/g) || []).length;
  ok(panel && rows === 1, `the marketplace dropdown links /marketplace once (found ${rows})`);
}

// One label per destination: each catalog the menus link carries the same
// name in the desktop panel and the mobile menu (the mobile row may add a
// note after a dot), and the primary action's page is named as the action.
{
  const html = shellFor(null);
  const mobile = html.slice(html.indexOf('id="ml-mobile-menu"'));
  const desk = html.slice(0, html.indexOf('id="ml-mobile-menu"'));
  for (const [href, label] of [["/tools", "Agent402 tools"], ["/marketplace/tools", "tool directory"], ["/marketplace", "sellers by chain"], ["/mpp-marketplace", "MPP sellers"], ["/start", "add to your agent"], ["/tools/category/llm", "LLM gateway"], ["/markets", "market data"]]) {
    const inPanel = new RegExp(`href="${href}" class="mlnav-row[^"]*"><span class="mlc-b">${label}</span>`).test(desk);
    const inMenu = new RegExp(`href="${href}" class="ml-mm-link[^"]*">${label}(?: · [^<]*)?</a>`).test(mobile);
    ok(inPanel && inMenu, `${href} is named "${label}" in the desktop panel (${inPanel}) and the mobile menu (${inMenu})`);
  }
  ok(!/Marketplace by chain|x402 marketplace<|every tool indexed|>all tools|start here</.test(html), "control: no earlier name of a catalog is left in the menus");
}

// Every section page lights its nav section: /monitors lights Reports, and
// the playground, integrations, guides and blog pages pass their own path (a
// path the nav's groups list), never "__none__".
{
  const { readFileSync } = await import("node:fs");
  const shell = (activePath) => ledgerShell({ title: "t", description: "d", canonical: "https://x/", baseUrl: "https://x", body: "", activePath });
  ok(/<a class="ml-nav-link ml-nav-link-on" href="\/reports">Reports<\/a>/.test(shell("/monitors")), "/monitors lights the Reports nav link");
  ok(!/ml-nav-link-on" href="\/reports"/.test(shell("/pricing")), "control: another page does not light Reports");
  const none = ["src/playground.js", "src/ledger-integrations.js", "src/guides.js", "src/blog.js", "src/changelog.js", "src/integration-pages.js"].filter((f) => /activePath: "__none__"/.test(readFileSync(new URL(`../${f}`, import.meta.url), "utf8")));
  ok(none.length === 0, `the section pages pass their own path to the nav (still "__none__": ${none.join(", ") || "none"})`);
  for (const [path, group] of [["/playground", "Tools"], ["/integrations", "Docs"], ["/guides", "Docs"], ["/blog", "Docs"], ["/changelog", "Docs"]]) {
    const html = shell(path);
    ok(new RegExp(`<a class="ml-nav-link ml-nav-link-on[^"]*" href="[^"]*"[^>]*>${group}</a><button type="button" class="mlnav-toggle"`).test(html), `${path} lights the ${group} section`);
  }
  const { playgroundPage } = await import("../src/playground.js");
  ok(/id="pgSearch"[^>]*aria-label="Search tools"/.test(playgroundPage("https://x", {})), "the playground search box has an accessible name");
}

if (failed) {
  console.error(`test-nav-chains: ${failed} FAILED`);
  process.exit(1);
}
console.log("test-nav-chains: all assertions passed");
