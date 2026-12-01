#!/usr/bin/env node
// Thin pages name their parent as canonical, stay served, and leave the sitemap.
//
// The rule (src/programmatic-pages.js): a page is thin when its body differs
// from its parent's template only by a parameter substitution and it holds no
// data of its own. Two families can be thin: the per-chain marketplace pages
// (parent /marketplace) and the per-ticker / per-manager entity pages (parent
// their hub; their canonicals are asserted in test-programmatic-pages.js). A
// page with data of its own keeps a canonical to itself.
//
// Offline half: the chain predicate, the rendered canonical, and the sitemap.
// Booted half (FREE_MODE, port 0, own stores): every chain page answers 200,
// and a sample of every sitemap family carries a canonical to itself, so the
// sitemap lists only URLs that are their own canonical.
//
//   node scripts/test-thin-canonical.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { CHAIN_PAGES, CHAIN_PAGE_PARENT, chainPageThin, marketPage, setChainPageFactsReader, thinChainKeys } from "../src/market-page.js";
import { sitemapXml, sitemapPages } from "../src/seo.js";

const BASE = "https://agent402.tools";
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };
const eq = (a, b, msg) => ok(a === b, `${msg}${a === b ? "" : ` (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`}`);
const canonOf = (html) => (html.match(/<link rel="canonical" href="([^"]*)">/) || [])[1] || "";
const locsOf = (xml) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);

// ---- the chain predicate ------------------------------------------------------
const keys = Object.keys(CHAIN_PAGES);
const [withSeller, bare] = [keys[0], keys[1]];
const local = { local: true, origin: BASE, networks: keys.map((k) => CHAIN_PAGES[k].caip2), tools: [] };
const outside = { local: false, origin: "https://seller.example", homepage: "https://seller.example", displayName: "Example seller", networks: [CHAIN_PAGES[withSeller].caip2], tools: [] };
const read = { sellers: [local, outside] };          // an index that was read: one outside seller, on one chain
const unread = { sellers: [local] };                 // no outside seller anywhere: the index decides nothing
const figures = (network, settlements) => ({ baseUrl: BASE, toolCount: 0, network, networkLabel: network, external30d: { settlements: 0, buyers: 0, tools: null, windowDays: 30 }, externalAllTime: { settlements, buyers: settlements ? 1 : 0, tools: null, since: null } });

ok(chainPageThin(bare, read, figures(bare, 0)), "a chain with no outside seller and no settled outside call is thin");
ok(!chainPageThin(withSeller, read, figures(withSeller, 0)), "a chain an outside seller advertises holds its own data");
ok(!chainPageThin(bare, read, figures(bare, 3)), "a chain this host settled an outside call on holds its own data");
ok(!chainPageThin(bare, unread, figures(bare, 0)), "an index with no outside seller at all decides nothing");
ok(!chainPageThin(bare, null, figures(bare, 0)) && !chainPageThin(bare, read, null), "a missing snapshot or missing figures decide nothing");
ok(!chainPageThin(bare, read, figures(null, 0)), "figures that are not this chain's decide nothing");
ok(!chainPageThin("no-such-chain", read, figures("no-such-chain", 0)), "an unknown chain key is never thin");

// ---- the rendered canonical ---------------------------------------------------
eq(canonOf(marketPage(bare, BASE, { snapshot: read, host: figures(bare, 0) })), `${BASE}${CHAIN_PAGE_PARENT}`, `a thin chain page (/${bare}) names ${CHAIN_PAGE_PARENT} as canonical`);
eq(canonOf(marketPage(withSeller, BASE, { snapshot: read, host: figures(withSeller, 0) })), `${BASE}/${withSeller}`, `a chain page with an outside seller (/${withSeller}) keeps its own canonical`);
eq(canonOf(marketPage(bare, BASE, { snapshot: read, host: figures(bare, 2) })), `${BASE}/${bare}`, "a chain page with settled outside calls keeps its own canonical");
eq(canonOf(marketPage(bare, BASE, { snapshot: unread, host: figures(bare, 0) })), `${BASE}/${bare}`, "a chain page keeps its own canonical while the index is unread");
eq(canonOf(marketPage(null, BASE, { snapshot: read })), `${BASE}${CHAIN_PAGE_PARENT}`, "the parent is its own canonical");

// ---- the sitemap ----------------------------------------------------------------
eq(thinChainKeys().length, 0, "with no facts reader no chain is thin");
ok(keys.every((k) => locsOf(sitemapXml(BASE, {})).includes(`${BASE}/${k}`)), "every chain page is in the sitemap while none is thin");
setChainPageFactsReader((key) => ({ snapshot: read, host: figures(key, 0) }));
const thin = thinChainKeys();
ok(thin.length === keys.length - 1 && !thin.includes(withSeller), "the reader marks every chain but the one with a seller");
for (const [name, xml] of [["/sitemap.xml", sitemapXml(BASE, {})], ["/sitemap-pages.xml", sitemapPages(BASE, {})]]) {
  const locs = locsOf(xml);
  ok(thin.every((k) => !locs.includes(`${BASE}/${k}`)), `${name} holds no thin chain page`);
  ok(locs.includes(`${BASE}/${withSeller}`), `${name} keeps the chain page with its own data`);
  eq(locs.filter((l) => l === `${BASE}${CHAIN_PAGE_PARENT}`).length, 1, `${name} holds the parent once`);
}
setChainPageFactsReader(() => { throw new Error("unreadable"); });
eq(thinChainKeys().length, 0, "a reader that throws marks nothing thin");
setChainPageFactsReader(null);

// ---- booted: the sitemap lists only pages that are their own canonical ----------
const ORIGIN = "http://127.0.0.1:10402"; // printed, never dialed
const srv = await bootServer({ stores: "thin-canonical", env: { BASE_URL: ORIGIN, FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" } });
try {
  const get = async (path) => { const r = await fetch(`${srv.url}${path}`, { redirect: "manual" }); return { status: r.status, html: await r.text() }; };
  const paths = locsOf((await get("/sitemap.xml")).html).map((l) => l.slice(ORIGIN.length) || "/");
  // Data documents carry no canonical; the entity pages read EDGAR and are
  // covered offline (test-programmatic-pages.js), so no request leaves here.
  const NOT_A_PAGE = /^\/(api\/|\.well-known\/)|\.(txt|md|json|xml)$/i;
  const ENTITY = /^\/reports\/(insider|fund|dossier)\/[^/]+$/;
  const familyOf = (p) => { const s = p.split("/").filter(Boolean); return s.length <= 1 ? null : s.slice(0, -1).join("/"); };
  const PER_FAMILY = 3;
  const taken = new Map();
  const sample = paths.filter((p) => !NOT_A_PAGE.test(p) && !ENTITY.test(p)).filter((p) => {
    const f = familyOf(p);
    if (!f) return true; // every top-level page, the chain pages among them
    const n = taken.get(f) || 0; taken.set(f, n + 1);
    return n < PER_FAMILY;
  });
  ok(sample.length > 60 && taken.size >= 8, `the sample covers the hand-written pages and ${taken.size} families (${sample.length} pages)`);
  const bad = [];
  for (const p of sample) {
    const r = await get(p);
    const want = `${ORIGIN}${p}`;
    if (r.status !== 200 || canonOf(r.html) !== want) bad.push(`${p} (${r.status}, canonical ${canonOf(r.html) || "none"})`);
  }
  ok(bad.length === 0, `every sampled sitemap page answers 200 with a canonical to itself${bad.length ? `: ${bad.slice(0, 8).join("; ")}` : ""}`);
  ok(keys.every((k) => paths.includes(`/${k}`)), "an unread index leaves every chain page in the served sitemap");
  eq(paths.filter((p) => p === CHAIN_PAGE_PARENT).length, 1, "the served sitemap holds the chain pages' parent once");
  for (const hub of ["/reports/insider", "/reports/fund", "/reports/dossier"]) ok(paths.includes(hub), `the served sitemap holds the entity hub ${hub}`);
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
