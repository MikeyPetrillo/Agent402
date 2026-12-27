// Offline contract test: the site chrome names the chains through ONE link,
// "sellers by chain" (/marketplace), in the hover dropdown and the mobile
// menu. The per-chain lists were removed from the menus; every rail stays
// reachable from the marketplace directory. This pins that the menus neither
// list a chain nor drop the single link, whatever the live index reports.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ledgerShell, setNavIndexProvider, h1Text } from "../src/ledger-chrome.js";
import { RAILS as RAIL_TABLE, railKey } from "../src/rails.js";
import { oursMs } from "./lib/ours-clock.js";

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
  ok(marketLinks >= 2 && (html.match(/>Sellers by chain</g) || []).length === 2, `${name}: "Sellers by chain" is in the dropdown and the mobile menu (found ${marketLinks} /marketplace links)`);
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

// One label per destination: the tap menu is built from the desktop panels'
// own rows (navPanels), so every panel row is in the tap menu with the same
// sentence-case label, in the same order, and the primary action's page is
// named as the action.
{
  const html = shellFor(null);
  const mobile = html.slice(html.indexOf('id="ml-mobile-menu"'));
  const desk = html.slice(0, html.indexOf('id="ml-mobile-menu"'));
  const dropTags = (x) => { let o = "", inTag = false; for (const c of x) { if (c === "<") inTag = true; else if (c === ">") inTag = false; else if (!inTag) o += c; } return o; };
  const strip = (x) => dropTags(x).replace(/\s*↗$/, "").replace(/&amp;/g, "&").trim();
  const deskRows = [...desk.matchAll(/<a href="([^"]+)"[^>]*class="mlnav-row[^"]*"><span class="mlc-b">([\s\S]*?)<\/span><span class="mlnav-faint">/g)].map((m) => `${m[1]} ${strip(m[2])}`);
  const menuRows = [...mobile.matchAll(/<a href="([^"]+)"[^>]*class="ml-mm-link(?! ml-mm-top)[^"]*">([\s\S]*?)<\/a>/g)].map((m) => `${m[1]} ${strip(m[2])}`).filter((r) => !/^\/guides\/smart-order-router /.test(r));
  ok(deskRows.length > 20 && deskRows.join("|") === menuRows.join("|"), `the tap menu lists every panel row with the same label, in the same order (${deskRows.length} rows; first difference: ${deskRows.find((r, i) => r !== menuRows[i]) || "none"})`);
  for (const [href, label] of [["/tools", "Agent402 tools"], ["/marketplace/tools", "Tool directory"], ["/marketplace", "Sellers by chain"], ["/mpp-marketplace", "MPP sellers"], ["/start", "Add to your agent"], ["/tools/category/llm", "LLM gateway"], ["/markets", "Blockchain data"]]) {
    ok(deskRows.includes(`${href} ${label}`) && menuRows.includes(`${href} ${label}`), `${href} is named "${label}" in both menus`);
  }
  // Sentence case: every row label starts with a capital, a digit or a lowercase brand token.
  const lower = deskRows.map((r) => r.slice(r.indexOf(" ") + 1)).filter((l) => /^[a-z]/.test(l) && !/^(x402|llms\.txt|ask402)/.test(l));
  ok(lower.length === 0, `menu rows are sentence case (lowercase: ${lower.join(", ") || "none"})`);
  ok(!/Marketplace by chain|x402 marketplace<|every tool indexed|>all tools|start here|Agent402 tools · 500\+/.test(html), "control: no earlier name of a catalog, and no count beside the tools row, is left in the menus");
  // One destination per panel: Pricing and Status are header links, so no panel repeats them, and no panel ends on a second link to its own index.
  ok(!/class="mlc-panel-foot"[^>]*>[\s\S]{0,80}(pricing|start selling|read the docs)/i.test(desk) && !/href="\/(pricing|status)" class="mlnav-row/.test(desk), "no panel repeats Pricing, Status or its own index page");
  ok((desk.match(/href="\/pricing"/g) || []).length === 1, `the bar links /pricing once (${(desk.match(/href="\/pricing"/g) || []).length})`);
  // The tap menu's groups are collapsible, the current section's open.
  const docs = ledgerShell({ title: "t", description: "d", canonical: "https://x/", baseUrl: "https://x", body: "", activePath: "/quickstart" });
  const m2 = docs.slice(docs.indexOf('id="ml-mobile-menu"'));
  ok(/<details class="ml-mm-d" open><summary class="ml-mm-h">Docs<\/summary>/.test(m2) && /<details class="ml-mm-d"><summary class="ml-mm-h">Tools<\/summary>/.test(m2), "the tap menu's groups are <details>, the current section's (Docs on /quickstart) open, the others shut");
}

// sectionFor: every path maps to one section or to none (top level), with
// trailing slashes and queries ignored and odd values harmless; a page that
// names no activePath lights its section from the request path.
{
  const { sectionFor, renderPathStore } = await import("../src/ledger-chrome.js");
  const want = { "/tools": "tools", "/tools/hash": "tools", "/tools/category/llm/": "tools", "/skills/x": "tools", "/playground?slug=x": "tools", "/weather": "tools",
    "/reports": "reports", "/reports/insider/TSLA": "reports", "/monitors": "reports", "/marketplace/tools": "marketplace", "/base": "marketplace", "/solana": "marketplace",
    "/leaderboard": "marketplace", "/revenue": "marketplace", "/mpp-marketplace": "marketplace", "/sell": "sell", "/sell/status-words": "sell", "/marketplace/seller/seller.example": "marketplace", "/tollbooth": "sell", "/contribute": "sell",
    "/docs/MCP": "docs", "/start": "docs", "/guides/x": "docs", "/blog/x": "docs", "/learn/x": "docs", "/glossary": "docs", "/changelog": "docs", "/decide": "decide",
    "/pricing": null, "/company": null, "/privacy": null, "/": null, "/credits/account": null, "/toolsx": null, "": null, "tools": null };
  const wrong = Object.entries(want).filter(([p, w]) => sectionFor(p) !== w).map(([p, w]) => `${p}: ${sectionFor(p)} (want ${w})`);
  ok(wrong.length === 0, `sectionFor maps each path to its section (${wrong.join("; ") || "all right"})`);
  ok([null, undefined, 42, {}, { toString: null }].every((v) => { try { return sectionFor(v) === null; } catch { return false; } }), "sectionFor never throws on an odd value");
  const lit = renderPathStore.run("/tools/hash", () => ledgerShell({ title: "t", description: "d", canonical: "https://x/", baseUrl: "https://x", body: "", activePath: "__none__" }));
  ok(/<a class="ml-nav-link ml-nav-link-on" href="\/tools" aria-current="true">Tools<\/a>/.test(lit), "a page that names no activePath lights its section from the request path");
}

// Section tabs: each section's own pages, the current one (or the nearest
// above it) marked; never a tab outside the section; none on Docs or top level.
{
  const { sectionTabs, sectionFor } = await import("../src/ledger-chrome.js");
  const tabs = (p) => { const h = sectionTabs(p); return { h, hrefs: [...h.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), cur: (h.match(/<a href="([^"]+)" aria-current="(page|true)"/) || []).slice(1).join(" ") }; };
  for (const [p, cur] of [["/tools", "/tools page"], ["/tools/hash", "/tools true"], ["/tools/category/llm", "/tools/category/llm page"], ["/skills/x", "/skills true"], ["/base", "/marketplace true"], ["/marketplace/tools", "/marketplace/tools page"], ["/monitors", "/monitors page"], ["/reports/insider/TSLA", "/reports true"], ["/tollbooth", "/tollbooth page"]]) {
    const t = tabs(p);
    const outside = t.hrefs.filter((h) => sectionFor(h) !== sectionFor(p));
    ok(t.cur === cur && outside.length === 0 && t.hrefs.length >= 2, `${p}: tabs mark ${t.cur || "nothing"} (want ${cur}); none outside the section (${outside.join(", ") || "none"})`);
  }
  ok(["/docs", "/start", "/pricing", "/", "/decide", "/credits/account"].every((p) => sectionTabs(p) === ""), "no tabs on Docs, Decide or a top-level page");
}

// Breadcrumbs: a trail names its section after Home (once, idempotent, in the
// visible trail and the BreadcrumbList alike), and on a phone the parent link
// is the one shown ("← Parent").
{
  const { withSectionCrumb, breadcrumbTrail, HOME_CRUMB } = await import("../src/ledger-chrome.js");
  const t = withSectionCrumb([HOME_CRUMB, ["Guides", "/guides"], ["A guide", "/guides/a"]]);
  ok(JSON.stringify(t) === JSON.stringify([HOME_CRUMB, ["Docs", "/docs"], ["Guides", "/guides"], ["A guide", "/guides/a"]]) && JSON.stringify(withSectionCrumb(t)) === JSON.stringify(t), "a guide's trail gains Docs after Home, once");
  ok(JSON.stringify(withSectionCrumb([HOME_CRUMB, ["Pricing", "/pricing"]])) === JSON.stringify([HOME_CRUMB, ["Pricing", "/pricing"]]) && withSectionCrumb([HOME_CRUMB, ["Tools", "/tools"]]).length === 2, "control: a top-level page and a section index keep their trail");
  const tr = breadcrumbTrail("https://x", [HOME_CRUMB, ["Hash", "/tools/hash"]]);
  ok(tr.ld.itemListElement.map((e) => e.name).join("/") === "Home/Tools/Hash" && /<a href="\/tools" class="ml-crumb-up">Tools<\/a>/.test(tr.nav) && !/href="\/" class="ml-crumb-up"/.test(tr.nav), "the trail and its BreadcrumbList agree; the parent link is the phone's one link up");
}

// External links: a link off this site in the menus and the footer carries
// rel="noopener" and the arrow; a link on this site carries no arrow.
{
  const html = ledgerShell({ title: "t", description: "d", canonical: "https://x/", baseUrl: "https://x", body: (await import("../src/ledger-chrome.js")).ledgerFooterCompact(), activePath: "/pricing" });
  const chrome = html.slice(html.indexOf("<nav"), html.indexOf("</nav>")) + html.slice(html.lastIndexOf("<footer"));
  const links = [...chrome.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({ attrs: m[1], text: m[2], href: (m[1].match(/href="([^"]+)"/) || [])[1] || "" }));
  const ext = links.filter((l) => /^https?:\/\//.test(l.href));
  const bad = ext.filter((l) => !/rel="[^"]*noopener/.test(l.attrs) || !/↗/.test(l.text)).map((l) => l.href);
  ok(ext.length >= 5 && bad.length === 0, `every off-site link in the menus and footer has rel="noopener" and the arrow (${ext.length} links; missing: ${bad.join(", ") || "none"})`);
  const internalArrow = links.filter((l) => !/^https?:\/\//.test(l.href) && /↗/.test(l.text)).map((l) => l.href);
  ok(internalArrow.length === 0, `no on-site link carries the arrow (${internalArrow.join(", ") || "none"})`);
}

// Every section page lights its nav section: /monitors lights Reports, and
// the playground, integrations, guides and blog pages pass their own path (a
// path the nav's groups list), never "__none__".
{
  const { readFileSync } = await import("node:fs");
  const shell = (activePath) => ledgerShell({ title: "t", description: "d", canonical: "https://x/", baseUrl: "https://x", body: "", activePath });
  ok(/<a class="ml-nav-link ml-nav-link-on" href="\/reports" aria-current="true">Reports<\/a>/.test(shell("/monitors")), "/monitors lights the Reports nav link (in its section)");
  ok(/<a class="ml-nav-link ml-nav-link-on" href="\/reports" aria-current="page">Reports<\/a>/.test(shell("/reports")), "/reports lights Reports as the current page");
  ok(!/ml-nav-link-on" href="\/reports"/.test(shell("/pricing")), "control: another page does not light Reports");
  // A page that lights its section through another path's activePath
  // (/tollbooth passes "/sell") marks the section word "true" and only its own
  // row as the page; the section's index itself is still "page" (control).
  const { renderPathStore: rps } = await import("../src/ledger-chrome.js");
  const toll = rps.run("/tollbooth", () => shell("/sell"));
  const pageHrefs = (h) => [...h.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*aria-current="page"/g)].map((m) => m[1]).concat([...h.matchAll(/<a\b[^>]*aria-current="page"[^>]*href="([^"]+)"/g)].map((m) => m[1]));
  ok(/href="\/sell"[^>]*aria-current="true">Sell</.test(toll) && !pageHrefs(toll).includes("/sell") && pageHrefs(toll).includes("/tollbooth"), `/tollbooth marks Sell as its section and only Tollbooth as the page (page links: ${[...new Set(pageHrefs(toll))].join(", ") || "none"})`);
  const sell = rps.run("/sell", () => shell("/sell"));
  ok(/href="\/sell"[^>]*aria-current="page">Sell</.test(sell) && !pageHrefs(sell).includes("/tollbooth"), "control: /sell marks Sell as the page and not Tollbooth");
  const none = ["src/playground.js", "src/ledger-integrations.js", "src/guides.js", "src/blog.js", "src/changelog.js", "src/integration-pages.js"].filter((f) => /activePath: "__none__"/.test(readFileSync(new URL(`../${f}`, import.meta.url), "utf8")));
  ok(none.length === 0, `the section pages pass their own path to the nav (still "__none__": ${none.join(", ") || "none"})`);
  for (const [path, group] of [["/playground", "Tools"], ["/integrations", "Docs"], ["/guides", "Docs"], ["/blog", "Docs"], ["/changelog", "Docs"]]) {
    const html = shell(path);
    ok(new RegExp(`<a class="ml-nav-link ml-nav-link-on[^"]*" href="[^"]*"[^>]*>${group}</a><button type="button" class="mlnav-toggle"`).test(html), `${path} lights the ${group} section`);
  }
  const { playgroundPage } = await import("../src/playground.js");
  ok(/<label class="pg-label" for="pgSearch">[^<]+<\/label>\s*<input class="pg-search" id="pgSearch"/.test(playgroundPage("https://x", {})), "the playground search box has a visible label tied to it");
}

// The breadcrumb's page name read from the h1: one pass, linear on a hostile page,
// and an entity is decoded once (an escaped "&quot;" stays as written).
{
  ok(h1Text('<h2>x</h2><h1 class="t">Fees &amp; <em>terms</em></h1>') === "Fees & terms", "h1Text reads the first h1 as text, tags dropped");
  ok(h1Text("<H1>Upper</H1>") === "Upper", "h1Text reads an upper-case h1");
  ok(h1Text("<h1x>no</h1x><h1>yes</h1>") === "yes", "h1Text skips a tag that only starts with h1");
  ok(h1Text("<h1>Quote &amp;quot;here&amp;quot;</h1>") === "Quote &quot;here&quot;", `h1Text decodes &amp; last, so nothing is decoded twice (${h1Text("<h1>Quote &amp;quot;here&amp;quot;</h1>")})`);
  ok(h1Text("<h1>" + "word ".repeat(30) + "</h1>") === null, "h1Text gives no name over 80 characters (control)");
  const hostile = "<h1 " + "<h1".repeat(200000);
  const t0 = oursMs();
  const r = h1Text(hostile) ?? h1Text("<h1>" + "<".repeat(300000) + "</h1>") ?? h1Text("<h1>" + "<a ".repeat(100000));
  const ms = oursMs() - t0;
  ok(r === null && ms < 200, `h1Text stays linear on unclosed and tag-heavy h1 runs (${ms.toFixed(1)} ms)`);
}

if (failed) {
  console.error(`test-nav-chains: ${failed} FAILED`);
  process.exit(1);
}
console.log("test-nav-chains: all assertions passed");
