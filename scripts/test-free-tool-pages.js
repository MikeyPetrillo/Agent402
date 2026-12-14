// The free tool pages (src/free-tool-pages.js), the x402 ecosystem stats page
// (src/x402-stats-page.js), the site chrome with no style attribute
// (src/ledger-chrome.js) and the seller card's reputation link
// (src/market-page.js sellerReputationLineHtml), offline.
//
//   node scripts/test-free-tool-pages.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stripElements } from "./lib/html-text.js";

const { FREE_TOOL_PAGES, FREE_TOOLS_PATH, X402_TESTER_PATH, freeToolPagesFor, freeToolPaths, freeToolPage, freeToolsIndexPage, x402TesterPage, testerChainNames } = await import("../src/free-tool-pages.js");
const { x402StatsFigures, x402StatsPage, X402_STATS_PATH } = await import("../src/x402-stats-page.js");
const { ledgerShell, ledgerFooterCompact } = await import("../src/ledger-chrome.js");
const { sellerReputationLineHtml, setReputationKeyReader, CHAIN_PAGES } = await import("../src/market-page.js");
const { sitemapXml, sitemapPages } = await import("../src/seo.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const BASE = "https://agent402.example";
const styleAttrs = (html) => (String(html).match(/<[a-z][^>]*\sstyle="/gi) || []).length;

// A catalog holding the four tools the pages run, plus a paid tool.
const def = (slug, route, name) => ({ slug, route, name, price: "$0.001", description: name, category: "data" });
const CATALOG = {
  "GET /api/aqi-calc": def("aqi-calc", "GET /api/aqi-calc", "AQI calculator (US EPA)"),
  "POST /api/amortization": def("amortization", "POST /api/amortization", "Amortization schedule"),
  "POST /api/json-format": def("json-format", "POST /api/json-format", "JSON validate & format"),
  "POST /api/jwt-decode": def("jwt-decode", "POST /api/jwt-decode", "JWT decode"),
  "GET /api/x402-quote": def("x402-quote", "GET /api/x402-quote", "x402 quote"),
};

// --- which pages exist -----------------------------------------------------
const listed = freeToolPagesFor(CATALOG).map((p) => p.slug).sort();
ok(JSON.stringify(listed) === JSON.stringify(["amortization", "aqi-calc", "json-format", "jwt-decode"]), `a page per free tool in the catalog (${listed})`);
const noJwt = Object.fromEntries(Object.entries(CATALOG).filter(([, d]) => d.slug !== "jwt-decode"));
ok(!freeToolPagesFor(noJwt).some((p) => p.slug === "jwt-decode") && freeToolPage(BASE, noJwt, `${FREE_TOOLS_PATH}/jwt-decoder`) === null, "a tool not in the catalog has no page (the route answers 404)");
// A tool on the wallet-only list never gets a page: the list is the proof-of-work tier's.
const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
WALLET_ONLY_SLUGS.add("aqi-calc");
try {
  ok(!freeToolPagesFor(CATALOG).some((p) => p.slug === "aqi-calc") && freeToolPage(BASE, CATALOG, `${FREE_TOOLS_PATH}/aqi-calculator`) === null, "a tool taken off the free tier takes its page out (404)");
  ok(!freeToolPaths(CATALOG).includes(`${FREE_TOOLS_PATH}/aqi-calculator`), "...and out of the sitemap's list");
} finally { WALLET_ONLY_SLUGS.delete("aqi-calc"); }
ok(FREE_TOOL_PAGES.every((p) => !(p.query || []).some((k) => ["token", "json"].includes(k))), "no field that can hold a credential or a document is read from the address");

// --- each page --------------------------------------------------------------
for (const p of freeToolPagesFor(CATALOG)) {
  const html = freeToolPage(BASE, CATALOG, p.path);
  ok(typeof html === "string" && new RegExp(`<h1 class="(?:[a-z0-9-]+ )*ft-h1(?: [a-z0-9-]+)*">${p.h1.replace(/&/g, "&amp;").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</h1>`).test(html), `${p.path}: its h1`);
  ok(html.includes(`href="/tools/${p.slug}"`), `${p.path}: links the tool's page (the API)`);
  ok(styleAttrs(html) === 0, `${p.path}: no style attribute anywhere in the page, chrome included (${styleAttrs(html)})`);
  ok(!/\$\d/.test(stripElements(html, ["script"], "")), `${p.path}: no price`);
  ok(html.includes(`<link rel="canonical" href="${BASE}${p.path}">`), `${p.path}: canonical is its own path`);
  ok(/<label for="ft-[a-zA-Z0-9]+">/.test(html) && html.includes('src="/js/free-tool.js?v='), `${p.path}: labeled fields and the page script`);
}
const jwt = freeToolPage(BASE, CATALOG, `${FREE_TOOLS_PATH}/jwt-decoder`);
ok(/"run":"browser"/.test(jwt) && /not sent anywhere/.test(jwt), "the JWT page decodes in the page and says the token is not sent");
const aqi = freeToolPage(BASE, CATALOG, `${FREE_TOOLS_PATH}/aqi-calculator`);
ok(/"run":"route"/.test(aqi) && /"path":"\/api\/aqi-calc"/.test(aqi) && /"slug":"aqi-calc"/.test(aqi), "the AQI page runs the aqi-calc route through proof of work");

const tester = x402TesterPage(BASE);
ok(styleAttrs(tester) === 0 && tester.includes('href="/x402-test"') && tester.includes('href="/tools/x402-quote"'), "the tester: no style attribute, links the payment check page and the x402-quote tool");
const chains = testerChainNames();
ok(chains["eip155:8453"] === CHAIN_PAGES.base.chainName && chains.base === CHAIN_PAGES.base.chainName, "the tester names chains from the chain pages");
const index = freeToolsIndexPage(BASE, CATALOG);
ok(styleAttrs(index) === 0 && freeToolPaths(CATALOG).slice(1).every((p) => index.includes(`href="${p}"`)), "the index links every free tool page and the tester");

// --- the sitemap ------------------------------------------------------------
for (const xml of [sitemapXml(BASE, CATALOG), sitemapPages(BASE, CATALOG)]) {
  const missing = [...freeToolPaths(CATALOG), X402_STATS_PATH].filter((p) => !xml.includes(`<loc>${BASE}${p}</loc>`));
  ok(missing.length === 0, `the sitemap lists every free tool page and the stats page (${missing.join(", ") || "all"})`);
}
ok(freeToolPaths(CATALOG).includes(X402_TESTER_PATH) && freeToolPaths(CATALOG)[0] === FREE_TOOLS_PATH, "the sitemap's free tool paths: the index, each page, the tester");

// --- the stats page ---------------------------------------------------------
const snapshot = {
  asOf: "2026-12-10T00:00:00Z",
  sellers: [
    { local: true, origin: "https://self", networks: ["eip155:8453"], toolCount: 600, toolsTotal: 600, mpp: true, payToByNetwork: { "eip155:8453": "0x" + "a".repeat(40) } },
    { origin: "https://one", networks: ["eip155:8453", CHAIN_PAGES.solana.caip2], toolCount: 3, mpp: true, payToByNetwork: { "eip155:8453": "0x" + "b".repeat(40) } },
    { origin: "https://two", networks: ["eip155:8453"], toolCount: 5, toolsTotal: 9, payToByNetwork: { "eip155:8453": "0x" + "b".repeat(40) } },
    { origin: "https://three", networks: [CHAIN_PAGES.solana.caip2], toolCount: 1, originResponded: false },
  ],
};
const f = x402StatsFigures({ snapshot, market: { categories: [{ category: "crypto", sellersOffering: 2, tools: 4 }], toolsCapPerSeller: 25 }, mpp: { verifiedSellers: 4 }, economy: { totals: { last7d: { settlements: 120, payers: 30, merchants: 9, volumeUsd: 55 }, last30d: { settlements: 400 } } } });
ok(f.index.origins === 3 && f.index.responded === 2 && f.index.listed === 13 && f.index.basePayees === 1, `the host's own row is in no count (${JSON.stringify(f.index)})`);
ok(f.index.dualStack === 1, "MPP dual-stack sellers exclude the host");
const base = f.index.chains.find((c) => c.chain === "Base"), sol = f.index.chains.find((c) => c.chain === CHAIN_PAGES.solana.chainName);
ok(base?.sellers === 2 && base?.tools === 12 && sol?.sellers === 2, `sellers per chain from each origin's own networks (${JSON.stringify(f.index.chains)})`);
const full = x402StatsPage(BASE, { snapshot, market: { categories: [{ category: "crypto", sellersOffering: 2, tools: 4 }], toolsCapPerSeller: 25 }, mpp: { verifiedSellers: 4 }, economy: { totals: { last7d: { settlements: 120, payers: 30, merchants: 9 }, last30d: { settlements: 400 } } } });
ok(styleAttrs(full) === 0 && full.includes(">crypto<") && full.includes(">120<") && full.includes(">400<"), "the stats page prints the figures, with no style attribute");
ok(!/sales|revenue|\$\d/i.test(stripElements(full, ["script", "style", "nav", "footer"], "").replace(/any one seller's sales/, "")), "the stats page states no sale figure and no price");
const empty = x402StatsPage(BASE, {});
ok(!/<dd>0<\/dd>/.test(empty) && (empty.match(/is not in hand on this server right now/g) || []).length === 5 && !/>0<\/td>/.test(empty) && /never counted as zero/.test(empty), "with no readings every section says so and every chain reads not read, never a zero");
// Settlements on other chains: the Solana board's 7-day rows and the Tempo MPP
// board's 7-day totals, each with this server's own row left out.
{
  const solana = { window: "7d", scannedAt: "2026-12-12T00:00:00.000Z", windowComplete: true, rows: [
    { payTo: "S1", inboundTransfers: 40, self: false }, { payTo: "S2", inboundTransfers: 0, self: false }, { payTo: "OURS", inboundTransfers: 900, self: true },
  ] };
  const tempo = { generatedAt: Date.parse("2026-12-12T00:00:00Z"), totals: { transfers: 12, d7Transfers: 30, selfTransfers: 1000 }, rows: [
    { recipient: "0xa", self: false, d7: { transfers: 30 } }, { recipient: "0xb", self: false, d7: { transfers: 0 } }, { recipient: "0xours", self: true, d7: { transfers: 1000 } },
  ] };
  const g = x402StatsFigures({ solana, tempo });
  const sol2 = g.chains.find((c) => c.chain === "Solana"), tem = g.chains.find((c) => c.chain === "Tempo (MPP)");
  ok(sol2?.counted && sol2.transfers7d === 40 && sol2.addressesPaid7d === 1 && sol2.addressesRead === 2 && tem?.counted && tem.transfers7d === 30 && tem.addressesPaid7d === 1 && tem.addressesRead === 2, `other chains: 7-day transfers and paid payout addresses, this server's own row in neither (${JSON.stringify(g.chains)})`);
  const page = x402StatsPage(BASE, { solana, tempo });
  ok(page.includes(">Settlements by chain<") && page.includes(">40<") && page.includes(">30<") && !page.includes(">900<") && !page.includes(">1,000<") && page.includes("/api/solana-leaderboard") && page.includes("not the route it paid for"), "the page prints both chains' counts, links their data and says why no count is split by tool");
  const counted = (r, chain) => r.chains.find((c) => c.chain === chain)?.counted;
  ok(counted(x402StatsFigures({ solana: { ...solana, window: "24h" } }), "Solana") === false && counted(x402StatsFigures({ solana: { ...solana, scannedAt: null } }), "Solana") === false && counted(x402StatsFigures({ tempo: { ...tempo, generatedAt: 0 } }), "Tempo (MPP)") === false, "a Solana board on another window, an unscanned one or an unbuilt Tempo board reads not counted for that chain");
  const partial = x402StatsPage(BASE, { solana: { ...solana, windowComplete: false } });
  ok(/counts are floors/.test(partial), "a Solana window still reading back says the count is a floor");
}
ok(X402_STATS_PATH === "/x402-stats", "the stats page path");

// --- the chrome carries no style attribute ----------------------------------
const shell = ledgerShell({ title: "t", description: "d", canonical: `${BASE}/x`, baseUrl: BASE, activePath: "/tools", body: `<p>x</p>${ledgerFooterCompact()}` });
ok(styleAttrs(shell) === 0, `the page shell (nav, panels, footer, body) carries no style attribute (${styleAttrs(shell)})`);
const minimal = ledgerShell({ title: "t", description: "d", canonical: `${BASE}/x`, baseUrl: BASE, minimal: true, body: "<p>x</p>" });
ok(styleAttrs(minimal) === 0, "the minimal header carries none either");
const { x402TestPage } = await import("../src/x402-test-page.js");
ok(styleAttrs(x402TestPage(BASE)) === 0, "/x402-test carries no style attribute");

// --- the seller card's reputation link --------------------------------------
const seller = { origin: "https://seller.example/api" };
setReputationKeyReader(() => null);
const noLink = sellerReputationLineHtml(seller, "seller.example");
ok(noLink.includes("reputation, our own measurements") && !noLink.includes("/api/reputation"), "a seller the reputation route cannot resolve: the line, no link to a 404");
setReputationKeyReader((o) => (o === seller.origin ? "https://seller.example/api" : null));
const withLink = sellerReputationLineHtml(seller, "seller.example");
ok(withLink.includes(`href="/api/reputation?seller=${encodeURIComponent("https://seller.example/api")}"`), "a resolvable seller: the link names the key the route resolves, not the bare host");
setReputationKeyReader(() => { throw new Error("boom"); });
ok(!sellerReputationLineHtml(seller, "x").includes("/api/reputation"), "a resolver that throws leaves the link out");
setReputationKeyReader(null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
