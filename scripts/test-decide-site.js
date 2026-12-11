// Agent402 Decide on the site: the /decide page, the nav item, the mobile and
// footer links, the homepage door and the sitemap entry all follow ONE flag -
// the decide tools being in the catalog. Off, nothing links a page that 404s;
// on, every figure the page quotes is read from the decide config. Offline.
//
//   node scripts/test-decide-site.js

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ledgerShell, ledgerFooterCompact, setDecideLive, decideLive } from "../src/ledger-chrome.js";
import { ledgerHomePage } from "../src/ledger-home.js";
import { decidePage } from "../src/decide-page.js";
import { sitemapPages, sitemapXml } from "../src/seo.js";
import { decideConfig } from "../src/decide/config.js";
import { ogSectionFor, sectionCardSvg } from "../src/og-cards.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };

const BASE = "https://example.test";
const shell = () => ledgerShell({ title: "t", description: "d", canonical: BASE + "/", baseUrl: BASE, body: "<main>x</main>" });
const home = (catalog) => ledgerHomePage(BASE, catalog, {}, null, []);
const withDecide = { "POST /api/decide": { slug: "decide", price: 0.005 } };
const links = (html) => (html.match(/href="\/decide(?:#[a-z]+)?"/g) || []).length;

// ---- off ----
setDecideLive(false);
ok(decideLive() === false, "flag off");
ok(links(shell() + ledgerFooterCompact()) === 0, "nav, mobile menu and footer carry no /decide link when off");
ok(!home({}).includes('class="hm-decide"') && !home({}).includes("/api/decide"), "homepage renders no Decide row when off");
ok(!sitemapPages(BASE, {}).includes("/decide<"), "sitemap-pages omits /decide when the tool is absent");
ok(!sitemapXml(BASE, {}).includes("/decide<"), "sitemap.xml omits /decide when the tool is absent");

// ---- on ----
setDecideLive(true);
const s = shell();
ok(s.includes('class="ml-nav-link" href="/decide">Decide</a>'), "top nav carries Decide");
{
  // The tap menu is built from the header's items: Decide is a top row of it.
  const mm = s.slice(s.indexOf('id="ml-mobile-menu"'), s.indexOf("</div>\n  </div>", s.indexOf('id="ml-mobile-menu"')) + 1);
  ok(s.includes('id="ml-mobile-menu"') && /<a href="\/decide"[^>]*class="ml-mm-link[^"]*ml-mm-top">Decide<\/a>/.test(mm), "mobile menu carries Decide");
}
ok(/>decide<\/a>/.test(ledgerFooterCompact()), "footer carries decide");
const h = home({});
{
  // Since the 2026-11 home trim Decide is a row of the agents table, priced from its config.
  const row = (h.match(/<a class="hm-decide" href="\/decide"[^>]*><span>POST \/api\/decide<\/span><span[^>]*>from ([^<]+)<\/span><\/a>/) || [])[1];
  const usd = (n) => `$${Number(n).toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`;
  ok(row === usd(decideConfig().prices.quick), `homepage renders the Decide row when on, priced from config (got ${row})`);
  const doors = h.indexOf('class="hm-doors"'), table = h.indexOf('class="hm-ptable"', doors);
  ok(doors >= 0 && table > doors && h.indexOf('class="hm-decide"') > table && h.indexOf('class="hm-decide"') < h.indexOf("For people"), "the row sits inside the agents table, under the two doors' agent half");
}
ok(sitemapPages(BASE, withDecide).includes(`${BASE}/decide<`), "sitemap-pages lists /decide when the tool is live");

// ---- the page quotes the config, never a typed figure ----
const c = decideConfig();
const page = decidePage(BASE, withDecide);
const usd = (n) => `$${Number(n).toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`;
for (const d of ["quick", "plan", "full"]) ok(page.includes(usd(c.prices[d])), `page quotes the ${d} price from config (${usd(c.prices[d])})`);
ok(page.includes(`${c.routingFeePct}%`), "page quotes the routing fee from config");
ok(page.includes(`${c.credit.ttlHours} hours`), "page quotes the credit window from config");
ok(page.includes(`<link rel="canonical" href="${BASE}/decide"`), "canonical is /decide");
ok(page.includes('"FAQPage"'), "FAQ JSON-LD present");
ok(!/—/.test(page), "no em dashes");
ok(page.includes("no term for who sells") && page.includes("firstParty") && !/Neutral by construction/.test(page), "neutrality stated as what the code guarantees, not as an absolute");
const bumped = decideConfig({ DECIDE_CONFIG: JSON.stringify({ prices: { quick: 0.007 } }) });
ok(bumped.prices.quick === 0.007, "config override path reachable (control for the derivation check)");

// ---- the page's own social card ----
ok(ogSectionFor("/decide") === "decide", "/decide derives its own section card");
const card = sectionCardSvg("decide", { BRAND: {}, BRAND_DEFS: "", BRAND_FONT_STYLE: "", toolCount: 600, railCount: 12, decide: { quick: "$0.009", full: "$0.09" } });
ok(card && card.includes("$0.009 to $0.09"), "the card's price range comes from ctx, not typed");
ok(sectionCardSvg("decide", { BRAND: {}, BRAND_DEFS: "", BRAND_FONT_STYLE: "" }).includes("priced per decision"), "no ctx prices: the card states no figure");

setDecideLive(false);

// The page's example plan quotes real routes at their catalog prices.
{
  const cat = { "POST /api/sanctions/wallet": { slug: "sanctions-wallet", price: "$0.002" }, "POST /api/asset-transfers": { slug: "asset-transfers", price: "$0.003" } };
  const h = decidePage("https://agent402.tools", cat).replace(/&quot;/g, '"');
  ok(/"endpoint": "\/api\/asset-transfers"/.test(h) && !/alchemy\/asset-transfers/.test(h), "the example names the asset-transfers route the catalog serves");
  ok(/"priceUsd": 0\.002/.test(h) && /"priceUsd": 0\.003/.test(h) && /"estimatedCostUsd": 0\.005/.test(h), "the example's prices and total come from the catalog");
}

// A run through Agent402 names the chains the execute route's 402 offers.
{
  const cat = { "POST /api/decide/execute": { slug: "decide-execute", price: "$0.001", onlyNetworks: ["eip155:8453"] } };
  const h = decidePage("https://agent402.tools", cat);
  ok(/A run through Agent402 is paid on Base\./.test(h), "the page says a run through Agent402 is paid on Base, read from onlyNetworks");
  ok(/flat price per tier instead, which covers the seller&#39;s price|flat price per tier instead, which covers the seller's price/.test(h), "route-and-execute is described as one flat tier price covering the seller");
  ok(!/A run through Agent402 is paid on/.test(decidePage("https://agent402.tools", {})), "no execute route in the catalog: no chain claim");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
