// The shared header: Pricing as a plain top-level link, Company and Status as
// tap-menu rows and footer links (the bar holds the keyboard budget, counted
// in scripts/test-a11y-controls.js), exactly one primary action, and every
// destination the header and footer linked before still linked from the same
// place.
//
// Offline: renders the shell (src/ledger-chrome.js); no server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ledgerShell, ledgerFooterCompact, setDecideLive, NAV_PRIMARY_ACTION } from "../src/ledger-chrome.js";
import { pageCtaHrefs, duplicateCtaTargets } from "./lib/page-ctas.js";
// Tag text with every tag removed, repeated until stable so a nested tag cannot reassemble, then any stray "<".
const stripTags = (h) => { let t = String(h), prev; do { prev = t; t = t.replace(/<[^>]*>/g, ""); } while (t !== prev); return t.replace(/</g, ""); };

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

function render(activePath) {
  const html = ledgerShell({ title: "t", description: "d", canonical: "https://x.test/p", baseUrl: "https://x.test", activePath, body: ledgerFooterCompact() });
  const nav = html.slice(html.indexOf("<nav"), html.indexOf("</nav>"));
  const cut = nav.indexOf('id="ml-mobile-menu"');
  return { nav, desktop: nav.slice(0, cut), mobile: nav.slice(cut), footer: html.slice(html.lastIndexOf("<footer"), html.lastIndexOf("</footer>")) };
}
// The desktop link row, found by its class token (the row's other classes and
// attributes may change); "" when the bar has no such row, so a lookup that
// misses fails the checks below instead of reading the tail of the bar.
const linkRow = (desktop) => { const m = /<div class="(?:[^"]* )?ml-nav-links(?: [^"]*)?"/.exec(desktop); return m ? desktop.slice(m.index) : ""; };
const hrefs = (s) => new Set([...s.matchAll(/href="([^"]+)"/g)].map((m) => m[1]));
// Each <a class="btn btn-primary ..."> as { href, label }.
const primaries = (s) => [...s.matchAll(/<a class="btn btn-primary[^"]*" href="([^"]+)">([^<]*)<\/a>/g)].map((m) => ({ href: m[1], label: m[2] }));

// The header and footer destinations at the batch base (8e2677602), with the
// decide tools live (their superset). Each must still be linked from the same
// region: the desktop bar or its panels, the tap menu, the footer. /status
// left the desktop region for the bar's keyboard budget; the footer links it
// on every page and the tap menu keeps it (checked below). /what-is-x402 and
// /what-is-mpp left the menus: /101 is the one explainer listed there, and
// scripts/test-guide-site-links.js holds the links that still reach the two.
const BEFORE = {
  desktop: ["/", "/101", "/agentic-finance", "/blog", "/changelog", "/contribute", "/decide", "/docs", "/glossary", "/guides", "/guides/smart-order-router", "/how-to-pay", "/integrations", "/leaderboard", "/llms.txt", "/marketplace", "/marketplace/tools", "/markets", "/mpp-marketplace", "/playground", "/pricing", "/proof", "/quickstart", "/reports", "/revenue", "/sell", "/skills", "/speech", "/tollbooth", "/tools", "/tools/category/crypto", "/tools/category/llm", "/x402-test", "https://live.agent402.tools"],
  mobile: ["/101", "/agentic-finance", "/blog", "/changelog", "/contribute", "/decide", "/docs", "/glossary", "/guides", "/guides/smart-order-router", "/how-to-pay", "/integrations", "/leaderboard", "/llms.txt", "/marketplace", "/marketplace/tools", "/markets", "/mpp-marketplace", "/playground", "/pricing", "/proof", "/quickstart", "/reports", "/revenue", "/sell", "/skills", "/speech", "/status", "/tollbooth", "/tools", "/tools/category/crypto", "/tools/category/llm", "/x402-test", "https://live.agent402.tools"],
  footer: ["/", "/.well-known/x402", "/SKILL.md", "/api/pricing", "/api/stats", "/api/status", "/crawler", "/decide", "/docs", "/docs/webhooks", "/llms.txt", "/marketplace", "/monitors", "/openapi.json", "/pricing", "/privacy", "/reports", "/revenue", "/security", "/sell", "/status", "/terms", "/tools", "/transparency", "/x402-test", "https://havok.holdings", "https://x.com/Agent402Tools", "mailto:help@agent402.tools"],
};

for (const decide of [false, true]) {
  setDecideLive(decide);
  const tag = decide ? " (decide live)" : "";
  const page = render("/quickstart");

  // Pricing: the last plain link in the desktop link row. Company and Status
  // are not bar words (the keyboard budget); the tap menu and the footer link both.
  const row = linkRow(page.desktop);
  const plain = [...row.matchAll(/<a class="ml-nav-link[^"]*" href="([^"]+)">([^<]+)<\/a>/g)].map((m) => `${m[2]} ${m[1]}`);
  const at = plain.indexOf("Pricing /pricing");
  ok(at >= 0 && at === plain.length - 1, `the bar lists Pricing as its last plain link${tag} (plain links: ${plain.join(", ")})`);
  ok(!hrefs(page.desktop).has("/company") && !hrefs(page.desktop).has("/status"), `the bar and its panels leave Company and Status to the tap menu and the footer${tag}`);
  ok(["/pricing", "/company", "/status"].every((h) => hrefs(page.mobile).has(h)), `the tap menu lists Pricing, Company and Status${tag}`);
  ok(["/company", "/status"].every((h) => hrefs(page.footer).has(h)), `the footer links Company and Status on every page${tag}`);
  // Live stays where it has always been (owner rule): the last word of the
  // bar's link row, right after the last plain link and right before the
  // theme toggle and the primary action, whichever plain links the bar holds.
  const items = [...row.slice(0, row.indexOf("</div>")).matchAll(/<a class="(ml-nav-link[^"]*)" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({ cls: m[1], href: m[2], text: stripTags(m[3]).trim() }));
  const live = items[items.length - 1];
  const before = items[items.length - 2];
  const lastPlain = plain[plain.length - 1];
  const afterRow = row.slice(row.indexOf("</div>") + 6).trimStart();
  ok(live && live.href === "https://live.agent402.tools" && live.text.replace(/\s*↗$/, "") === "Live" && /ml-nav-live/.test(live.cls) && before && `${before.text} ${before.href}` === lastPlain && afterRow.startsWith('<div class="mlc-navright">') && /^<div class="mlc-navright">\s*<button type="button" class="ml-theme-toggle"/.test(afterRow), `Live is the bar's last word, right after its last plain link (${lastPlain}) and right before the theme toggle${tag} (row: ${items.map((i) => i.text).join(", ")})`);
  ok(hrefs(page.mobile).has("https://live.agent402.tools"), `the tap menu keeps the live payments view${tag}`);
  ok(/^<nav aria-label="Main"/.test(page.nav), `the header landmark is labeled Main${tag}`);
  // Each dropdown is a disclosure: the section word is a plain link to its
  // index, followed by a named button that names its panel and starts collapsed.
  const triggers = [...page.desktop.matchAll(/<a class="ml-nav-link[^"]*" href="[^"]+"[^>]*>(?:(?!<\/a>)[\s\S])*<\/a><button type="button" class="mlnav-toggle" tabindex="-1" aria-expanded="false" aria-controls="([^"]+)" aria-label="[^"]+ menu">/g)].map((m) => m[1]);
  const panels = (page.desktop.match(/class="mlnav-dd"/g) || []).length;
  // The ids the panels carry, read off the page and compared as a set: no markup is built from a captured id.
  const panelIds = new Set([...page.desktop.matchAll(/<span class="mlnav-dd" id="([^"]+)">/g)].map((m) => m[1]));
  ok(panels > 0 && triggers.length === panels && panelIds.size === panels && triggers.every((id) => panelIds.has(id)), `every dropdown word is followed by a named button carrying aria-expanded="false" and aria-controls naming its panel${tag} (${triggers.join(", ")}; ${panels} panels)`);
  ok(!/<a class="ml-nav-link[^"]*"[^>]*aria-expanded/.test(page.desktop), `no section word carries aria-expanded: the link only navigates${tag}`);

  // Exactly one primary action: one destination and label, in the bar and
  // (for phones, where the bar has no room) first in the tap menu.
  const all = primaries(page.nav);
  const distinct = new Set(all.map((p) => `${p.href} ${p.label}`));
  ok(distinct.size === 1 && all[0].href === NAV_PRIMARY_ACTION.href && all[0].label === NAV_PRIMARY_ACTION.label, `the header carries exactly one primary action, ${NAV_PRIMARY_ACTION.label} -> ${NAV_PRIMARY_ACTION.href}${tag} (found ${[...distinct].join(" | ") || "none"})`);
  ok(primaries(page.desktop).length === 1, `the bar shows it once${tag}`);
  ok(/class="btn btn-primary btn-sm ml-nav-cta"/.test(page.desktop) && /class="ml-mm-cta"/.test(page.mobile), `the bar copy and the tap-menu copy carry the classes that show one per width${tag}`);
  ok(!/class="ml-nav-link[^"]*btn|class="btn[^"]*ml-nav-link/.test(page.desktop), `the three links are links, not buttons${tag}`);

  // The home page's hero carries the same action; its header does not repeat it.
  const home = render("");
  ok(primaries(home.nav).length === 0, `the home page header leaves the primary action to the hero${tag}`);

  // Nothing linked before is lost from its region.
  if (decide) {
    for (const region of ["desktop", "mobile", "footer"]) {
      const now = hrefs(page[region]);
      const missing = BEFORE[region].filter((h) => !now.has(h));
      ok(missing.length === 0, `every ${region} destination linked before is still linked there (missing: ${missing.join(", ") || "none"})`);
    }
  }

  // The tap menu offers every page the desktop menu does ("/" is the brand link above both).
  const onlyDesktop = [...hrefs(page.desktop)].filter((h) => h !== "/" && !hrefs(page.mobile).has(h));
  ok(hrefs(page.desktop).size > 30 && onlyDesktop.length === 0, `every desktop destination is in the tap menu${tag} (missing: ${onlyDesktop.join(", ") || "none"})`);

  // A page in the plain links lights only its own link, not a panel trigger
  // too; Company and Status light their own tap-menu row and nothing in the bar.
  for (const [path, label] of [["/pricing", "Pricing"], ["/status", "Status"], ["/company", "Company"]]) {
    const p = render(path);
    const on = [...p.desktop.matchAll(/class="ml-nav-link ml-nav-link-on[^"]*" href="([^"]+)"/g)].map((m) => m[1]);
    const menuOn = new RegExp(`<a href="${path}" aria-current="page" class="ml-mm-link ml-mm-active ml-mm-top">${label}</a>`).test(p.mobile);
    const want = path === "/pricing" ? [path] : [];
    ok(on.length === want.length && on.every((h, i) => h === want[i]) && menuOn, `${label} lights its own link alone${tag} (bar lit: ${on.join(", ") || "none"}; tap menu row lit: ${menuOn})`);
  }
}

// Credits, the card path for a caller with no wallet, is a plain link just
// before Pricing in the bar, a row in the tap menu and a footer link, only
// while credits are on sale (creditsSalesEnabled(), read on every render);
// with sales off none of the three names /credits. The offline table
// (scripts/lib/credits-guards-table.js) is complete, so the switch decides.
{
  const was = process.env.CREDITS_SALES;
  for (const decide of [false, true]) {
    setDecideLive(decide);
    const tag = decide ? ", decide live" : "";
    for (const sales of [true, false]) {
      if (sales) process.env.CREDITS_SALES = "on"; else delete process.env.CREDITS_SALES;
      const page = render("/quickstart");
      const row = linkRow(page.desktop);
      const plain = [...row.matchAll(/<a class="ml-nav-link[^"]*" href="([^"]+)">([^<]+)<\/a>/g)].map((m) => `${m[2]} ${m[1]}`);
      const at = plain.indexOf("Pricing /pricing");
      if (sales) {
        ok(at > 0 && plain[at - 1] === "Credits /credits" && at === plain.length - 1, `sales on${tag}: the bar lists Credits as a plain link just before Pricing, its last (plain links: ${plain.join(", ")})`);
        ok(/<a href="\/credits" class="ml-mm-link ml-mm-top">Credits<\/a>/.test(page.mobile), `sales on${tag}: the tap menu lists Credits, labeled as in the bar`);
        ok(/<a href="\/credits"[^>]*>credits<\/a><a href="\/pricing"/.test(page.footer), `sales on${tag}: the footer links credits beside pricing`);
        ok(new Set(primaries(page.nav).map((p) => p.href)).size === 1 && !primaries(page.nav).some((p) => p.href === "/credits"), `sales on${tag}: Credits is a link, and the header keeps its one primary action`);
        const lit = render("/credits");
        const on = [...lit.desktop.matchAll(/class="ml-nav-link ml-nav-link-on[^"]*" href="([^"]+)"/g)].map((m) => m[1]);
        ok(on.length === 1 && on[0] === "/credits" && /aria-current="page" class="ml-mm-link ml-mm-active ml-mm-top">Credits/.test(lit.mobile), `sales on${tag}: /credits lights its own link alone (lit: ${on.join(", ") || "none"})`);
      } else {
        ok(at >= 0 && !plain.includes("Credits /credits"), `sales off${tag}: the bar has no Credits link (plain links: ${plain.join(", ")})`);
        ok(!hrefs(page.mobile).has("/credits") && !hrefs(page.footer).has("/credits") && !hrefs(page.desktop).has("/credits"), `sales off${tag}: no header region or footer links /credits`);
      }
    }
  }
  if (was === undefined) delete process.env.CREDITS_SALES; else process.env.CREDITS_SALES = was;
}

// The Sell group lists the ad order page only while a seller ad is sold here
// (sellerAdsForSale(), read on every render), in the bar's panel and the tap menu.
{
  const SALE = { SELLER_ADS: "on", STRIPE_SECRET_KEY: "k", STRIPE_WEBHOOK_SECRET: "w", EMAIL_FROM: "a@host.example", RESEND_API_KEY: "r" };
  const was = Object.fromEntries(Object.keys(SALE).map((k) => [k, process.env[k]]));
  for (const k of Object.keys(SALE)) delete process.env[k];
  try {
    const off = render("/sell");
    ok(!off.nav.includes("/sell/ads"), "ads not sold: no menu row for one");
    Object.assign(process.env, SALE);
    const on = render("/sell");
    ok(hrefs(on.desktop).has("/sell/ads") && hrefs(on.mobile).has("/sell/ads") && /<a href="\/sell\/ads"[^>]*class="mlnav-row"><span class="mlc-b">Advertise your service<\/span><span class="mlnav-faint">optional · labeled ad<\/span><\/a>/.test(on.desktop), "ads on sale: the Sell group links the order page, marked optional, in the bar and the tap menu");
    process.env.SELLER_ADS = "closing";
    ok(render("/sell").nav === off.nav, "closing: the menu is the one without it");
  } finally { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

// The page-CTA reader the "one call to action per target" suites share
// (scripts/lib/page-ctas.js): the header action is chrome and is not counted,
// a page's own button to the same target is, and two in-page buttons to one
// target are still a duplicate.
{
  const page = (body) => ledgerShell({ title: "t", description: "d", canonical: "https://x.test/p", baseUrl: "https://x.test", activePath: "/p", body });
  const own = `<a class="btn btn-primary" href="${NAV_PRIMARY_ACTION.href}">Add</a><a class="btn btn-ghost" href="/pricing">Pricing</a>`;
  const one = page(own);
  ok(primaries(one).filter((p) => p.href === NAV_PRIMARY_ACTION.href).length === 3, "control: the shell carries the header action twice (bar and menu) beside the page's own");
  ok(pageCtaHrefs(one).join() === `${NAV_PRIMARY_ACTION.href},/pricing` && duplicateCtaTargets(one).length === 0, `the header action is site chrome: a page's own ${NAV_PRIMARY_ACTION.href} button is its only one (${pageCtaHrefs(one).join(", ")})`);
  const two = page(`${own}<a class="btn btn-ghost" href="/pricing">Pricing again</a>`);
  ok(duplicateCtaTargets(two).join() === "/pricing", `two in-page buttons to one target are still a duplicate (${duplicateCtaTargets(two).join(", ") || "none"})`);
  const twice = page(`${own}<a class="btn btn-ghost" href="${NAV_PRIMARY_ACTION.href}">Add again</a>`);
  ok(duplicateCtaTargets(twice).join() === NAV_PRIMARY_ACTION.href, "a second in-page button to the header action's target is a duplicate");
}

// The footer's X link says what it is: an icon beside the one letter "X" was
// its whole visible and accessible name.
{
  const { footer } = render("/");
  const x = (footer.match(/<a href="https:\/\/x\.com\/Agent402Tools"[^>]*>[\s\S]*?<\/a>/) || [""])[0];
  const name = stripTags(x.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<span class="ml-ext"[^>]*>[\s\S]*?<\/span>/g, "")).trim();
  ok(name === "Follow us on X" && /<svg[^>]*aria-hidden="true"/.test(x) && !/aria-label=/.test(x), `the footer's X link reads "Follow us on X" as visible text, the icon hidden from the name (${name || "absent"})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
