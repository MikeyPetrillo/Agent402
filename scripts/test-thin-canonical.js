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
// Tool pages follow the same rule for tier variants (src/tier-canonical.js): a
// variant in its table answers 200 with the base tier's page as canonical and
// is in no sitemap; the base is in the sitemap with a canonical to itself. The
// table is pinned here, every slug in it is in the catalog, and the measure
// that admits a family is repeated on the booted pages.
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
import { sitemapXml, sitemapPages, sitemapTools } from "../src/seo.js";
import { TIER_FAMILIES, TIER_VARIANT_MAX_DIFF, tierBaseOf, withTierCanonical } from "../src/tier-canonical.js";
import { stripScripts, stripElements, stripTags, decodeEntities } from "./lib/html-text.js";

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

// ---- tier variants: the table, the canonical rewrite, the sitemap filter ---------
// The families, pinned: one that leaves the table (or joins it) changes this
// list in the same change, with its measured figures.
const PINNED = {
  "v1-chat-messages": ["v1-chat-nano-messages", "v1-chat-pro-messages"],
  "v1-chat-responses": ["v1-chat-nano-responses", "v1-chat-pro-responses"],
  "v1-chat-gemini": ["v1-chat-nano-gemini", "v1-chat-pro-gemini", "v1-chat-premium-gemini"],
  "route-execute": ["route-execute-plus"],
  "route-execute-mid": ["route-execute-max", "route-execute-pro"],
  "image-gen": ["image-gen-hd"],
};
const tableAsPinned = Object.fromEntries(TIER_FAMILIES.map((f) => [f.base, [...f.variants]]));
eq(JSON.stringify(tableAsPinned), JSON.stringify(PINNED), "the tier table holds exactly the pinned families");
const BASES = TIER_FAMILIES.map((f) => f.base);
const VARIANTS = TIER_FAMILIES.flatMap((f) => f.variants);
ok(new Set([...BASES, ...VARIANTS]).size === BASES.length + VARIANTS.length, "no slug is in the tier table twice, and no variant is another family's base");
ok(TIER_FAMILIES.every((f) => f.variants.length > 0 && typeof f.reason === "string" && f.reason.length > 20), "every family names its variants and its reason");
ok(TIER_VARIANT_MAX_DIFF > 0 && TIER_VARIANT_MAX_DIFF <= 0.05, `the measure's ceiling is a small share of the page (${TIER_VARIANT_MAX_DIFF})`);
{
  const [base, variant] = [TIER_FAMILIES[0].base, TIER_FAMILIES[0].variants[0]];
  eq(tierBaseOf(variant), base, "a variant reads its base");
  eq(tierBaseOf(base), null, "a base has no base");
  eq(tierBaseOf("dns"), null, "a tool outside the table has no base");
  eq(tierBaseOf(variant, new Set([variant])), null, "a variant whose base is not in the catalog stays its own canonical");
  eq(tierBaseOf(variant, (s) => s === variant || s === base), base, "a variant whose base is in the catalog reads it");
  const head = (slug) => `<link rel="canonical" href="${BASE}/tools/${slug}"><meta property="og:url" content="${BASE}/tools/${slug}"><script type="application/ld+json">{"url":"${BASE}/tools/${slug}"}</script>`;
  const out = withTierCanonical(head(variant), BASE, variant);
  eq(canonOf(out), `${BASE}/tools/${base}`, "the rewrite points a variant's canonical at the base tier's page");
  ok(out.includes(`<meta property="og:url" content="${BASE}/tools/${variant}">`) && out.includes(`{"url":"${BASE}/tools/${variant}"}`), "the rewrite leaves og:url and the structured data on the variant's own address");
  eq(withTierCanonical(head(base), BASE, base), head(base), "the rewrite leaves a base page as rendered");
  eq(withTierCanonical(head(variant), BASE, variant, new Set([variant])), head(variant), "the rewrite leaves a variant alone when its base is not served");
  // The sitemap filter, on a catalog of the table's slugs and one other tool.
  const entry = (slug) => [`GET /api/${slug}`, { slug, name: slug, category: "agent", price: "$0.01", description: "" }];
  const catalog = Object.fromEntries([...BASES, ...VARIANTS, "dns"].map(entry));
  for (const [name, xml] of [["/sitemap.xml", sitemapXml(BASE, catalog)], ["/sitemap-tools.xml", sitemapTools(BASE, catalog)]]) {
    const locs = locsOf(xml);
    ok(VARIANTS.every((v) => !locs.includes(`${BASE}/tools/${v}`)), `${name} holds no tier variant`);
    ok([...BASES, "dns"].every((b) => locs.filter((l) => l === `${BASE}/tools/${b}`).length === 1), `${name} holds every base tier page once`);
  }
  const orphan = Object.fromEntries([variant, "dns"].map(entry));
  ok(locsOf(sitemapTools(BASE, orphan)).includes(`${BASE}/tools/${variant}`), "a variant served without its base keeps its sitemap slot");
}
// The measure (src/tier-canonical.js): the page's words from <main> to the
// footer, code samples included, compared in order with the base page's.
const pageWordList = (html) => {
  const a = html.indexOf("<main");
  const b = html.indexOf("<footer", a);
  const region = stripElements(stripScripts(html.slice(a < 0 ? 0 : a, b < 0 ? html.length : b)), ["svg"]);
  return decodeEntities(stripTags(region)).split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
};
/** How many of `b`'s words are not in the longest common subsequence with `a`. */
const wordsNotShared = (a, b) => {
  let prev = new Uint16Array(b.length + 1);
  for (let i = a.length - 1; i >= 0; i--) {
    const row = new Uint16Array(b.length + 1);
    for (let j = b.length - 1; j >= 0; j--) row[j] = a[i] === b[j] ? prev[j + 1] + 1 : Math.max(prev[j], row[j + 1]);
    prev = row;
  }
  return b.length - prev[0];
};
eq(wordsNotShared("a b c d".split(" "), "a x c d y".split(" ")), 2, "control: the measure counts the words a page does not share with its base");
eq(wordsNotShared(pageWordList("<main><p>One two</p><pre>three</pre></main><footer>four</footer>"), pageWordList("<main><p>One two</p><pre>five</pre><style>six</style></main>")), 1, "control: the measure reads code samples and stops at the footer");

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

  // Tier variants: served, canonical to the base tier's page, in no sitemap.
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const catalogSlugs = new Set((pricing.endpoints || []).map((t) => t.slug));
  const absent = [...BASES, ...VARIANTS].filter((s) => !catalogSlugs.has(s));
  ok(catalogSlugs.size > 400 && absent.length === 0, `every slug in the tier table is in the catalog${absent.length ? `; absent: ${absent.join(", ")}` : ""}`);
  const toolPaths = locsOf((await get("/sitemap-tools.xml")).html).map((l) => l.slice(ORIGIN.length));
  const figures = [];
  for (const f of TIER_FAMILIES) {
    const basePath = `/tools/${f.base}`;
    const base = await get(basePath);
    ok(base.status === 200 && canonOf(base.html) === `${ORIGIN}${basePath}`, `${basePath} answers 200 with a canonical to itself`);
    ok(paths.includes(basePath) && toolPaths.includes(basePath), `${basePath} is in the sitemaps`);
    const baseWords = pageWordList(base.html);
    for (const v of f.variants) {
      const path = `/tools/${v}`;
      const r = await get(path);
      ok(r.status === 200 && canonOf(r.html) === `${ORIGIN}${basePath}`, `${path} answers 200 with ${basePath} as canonical (${r.status}, ${canonOf(r.html) || "none"})`);
      ok(!paths.includes(path) && !toolPaths.includes(path), `${path} is in no sitemap`);
      ok(r.html.includes(`<meta property="og:url" content="${ORIGIN}${path}">`) && /<meta name="robots" content="index, follow\b/.test(r.html), `${path} keeps its own og:url and index, follow`);
      ok(r.html.includes(`"url":"${ORIGIN}${path}"`) && !r.html.includes(`"url":"${ORIGIN}${basePath}"`), `${path} keeps its own address in its structured data`);
      ok(base.html.includes(`href="${path}"`) || (await get("/tools")).html.includes(`href="${path}"`), `${path} is still linked`);
      const words = pageWordList(r.html);
      const differ = wordsNotShared(baseWords, words);
      figures.push(`${v} ${differ}/${words.length}`);
      ok(words.length > 300 && differ / words.length <= TIER_VARIANT_MAX_DIFF, `${path} differs from ${basePath} by ${differ} of ${words.length} words (ceiling ${TIER_VARIANT_MAX_DIFF * 100}%)`);
    }
  }
  console.log(`# measured: ${figures.join(", ")}`);
  // A tier page outside the table keeps a canonical to itself and its slot.
  for (const own of ["v1-chat-auto-gemini", "v1-chat-premium-messages", "image-gen-premium", "tts-hd", "transcribe-pro"].filter((s) => catalogSlugs.has(s))) {
    const r = await get(`/tools/${own}`);
    ok(r.status === 200 && canonOf(r.html) === `${ORIGIN}/tools/${own}` && paths.includes(`/tools/${own}`), `/tools/${own} (measured, left out) keeps its own canonical and sitemap slot`);
  }
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
