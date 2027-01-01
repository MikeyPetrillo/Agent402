// The changelog, playground, blog, comparison and topic pages, the docs
// redirects, the badges, the feeds and the sitemaps.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { adapterDocsIndex, adapterRedirectTarget } from "../adapter-docs.js";
import { scriptPage, SCRIPT_PAGE_PATH } from "../script-page.js";
import { registerConvertedPage } from "../page-markdown.js";
import { apiExplorerPage } from "../api-explorer.js";
import { badgeSvg } from "../badges.js";
import { BLOG_FEED_PATH, blogIndex, blogPost, blogRss } from "../blog.js";
import { changelogArchivePage, changelogPage, changelogRss } from "../changelog.js";
import { withRelatedLinks } from "../related-links.js";
import { contributePage } from "../contribute.js";
import { DOCS_SITE_ROUTES, docsSlugs } from "../docs.js";
import { setChainPageFactsReader } from "../market-page.js";
import { PLAYGROUND_TOOL_PATH, playgroundPage, playgroundToolEntry } from "../playground.js";
import { programmaticThinReady } from "../programmatic-pages.js";
import { sdkPlaygroundPage } from "../sdk-playground.js";
import { CLAUDE_FILINGS_PATH, CRYPTO_HISTORY_STATS_PATH, INSIDER_TRADES_PATH, claudeFilingsPage, comparePage, cryptoHistoryStatsApiPage, insiderTradesApiPage, paidMcpToolsPage, payPerCallApiPage } from "../search-landings.js";
import { sitemapCategories, sitemapGuides, sitemapIndex, sitemapLearn, sitemapPages, sitemapReports, sitemapSkills, sitemapTools } from "../seo.js";
import { redactSecrets } from "../tools/redact.js";
import { WEB_MANIFEST_PATH, webManifest } from "../web-manifest.js";
import { webhooksPage } from "../webhooks.js";
import { workflowsPage } from "../workflows.js";
import { x402EconomySnapshot } from "../x402-economy.js";

export function registerContentPages(app, ctx) {
const { BASE_URL, CATALOG, getIndexSnapshot, hostEntryFigures, htmlCache, notFoundPage } = ctx;
// @inline-begin
// x402 Economy Observatory — chain-wide settlement analytics (30-min cache
// inside the snapshot; per-query error resilience; env-gated on CDP keys).
app.get("/api/x402-economy", async (_req, res) => {
  try {
    res.set("Cache-Control", "public, max-age=300").json(await x402EconomySnapshot());
  } catch (e) {
    res.status(500).json({ error: "economy snapshot failed", detail: redactSecrets(String(e?.message || e)).slice(0, 120) });
  }
});
// The standalone Observatory page folded into the marketplace's "The economy,
// over time" section (id="economy") - little standalone traffic, and the daily
// history + week-over-week trend now sit next to the rest of the ecosystem
// dashboard. Permanent redirect straight to /marketplace (never chain through
// the /index 301 - a redirect Location must not point at another redirect);
// /api/x402-economy (above) is unchanged for machine consumers.
app.get("/x402-economy", (_req, res) => {
  res.redirect(301, "/marketplace#economy");
});
// The changelog closes with its Related list (src/related-links.js), placed
// here: the page module is the entries' own file.
app.get("/changelog", (_req, res) => htmlCache(res, 300, 900).send(withRelatedLinks(changelogPage(BASE_URL), "changelog")));
app.get("/changelog/archive", (_req, res) => htmlCache(res, 300, 900).send(changelogArchivePage(BASE_URL)));
// The use cases page became the Examples section of /docs (same live prices).
app.get("/use-cases", (_req, res) => res.redirect(301, "/docs#examples"));
app.get("/playground", (req, res) => htmlCache(res, 300, 900).send(playgroundPage(BASE_URL, CATALOG, { variant: Object.keys(req.query || {}).length > 0, slug: typeof req.query?.slug === "string" ? req.query.slug.slice(0, 80) : null })));
// One tool's form data for the playground (its route, price, input schema and
// example), fetched when a visitor picks it; the page itself carries only the
// picker's index and the tool it opens on.
app.get(`${PLAYGROUND_TOOL_PATH}/:slug`, (req, res) => {
  const entry = playgroundToolEntry(CATALOG, String(req.params.slug || "").slice(0, 80));
  if (!entry) return res.status(404).json({ status: "not_found" });
  res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=900").json(entry);
});
app.get("/sdk-playground", (_req, res) => htmlCache(res, 300, 900).send(sdkPlaygroundPage(BASE_URL)));
// Capitalised wiki URLs whose page the site serves at a lowercase route: 301
// there (exact-case match; Express string routes are case-insensitive).
const DOCS_REDIRECTS = { "/docs/Home": "/docs", ...Object.fromEntries(Object.entries(DOCS_SITE_ROUTES).map(([slug, href]) => [`/docs/${slug}`, href])) };
// A docs slug in another case (/docs/solana, /docs/ARC: link checkers and
// hand-typed links lowercase them) 301s to the canonical path of the slug it
// names. The target is always one of the known docs paths, built here from
// the wiki's own slugs, never from the request; an unknown slug, an encoded
// character or a second segment falls through to the 404. A lowercase form
// two slugs share is left out (no guess).
const DOCS_CANONICAL_BY_LOWER = (() => {
  const m = new Map(), dup = new Set();
  for (const slug of docsSlugs()) {
    const k = slug.toLowerCase();
    if (m.has(k)) dup.add(k);
    m.set(k, DOCS_REDIRECTS[`/docs/${slug}`] || `/docs/${slug}`);
  }
  for (const k of dup) m.delete(k);
  return m;
})();
// The canonical docs path a /docs/<slug> spelling names, or undefined.
function docsCanonicalTarget(path) {
  return Object.hasOwn(DOCS_REDIRECTS, path) ? DOCS_REDIRECTS[path] : (/^\/docs\/[A-Za-z0-9-]+$/.test(path) ? DOCS_CANONICAL_BY_LOWER.get(path.slice(6).toLowerCase()) : undefined);
}
app.get(/^\/docs\/[^/]+$/i, (req, res, next) => {
  const target = docsCanonicalTarget(req.path);
  if (!target || target === req.path) return next();
  const q = req.originalUrl.indexOf("?");
  res.redirect(301, target + (q >= 0 ? req.originalUrl.slice(q) : ""));
});
registerConvertedPage(app, { path: "/docs/api/explorer", baseUrl: BASE_URL, htmlCache, render: () => apiExplorerPage(BASE_URL) });
app.get("/blog", (_req, res) => htmlCache(res, 300, 900).send(blogIndex(BASE_URL)));
app.get(BLOG_FEED_PATH, (_req, res) => { res.setHeader("Cache-Control", "public, max-age=600"); res.type("application/rss+xml").send(blogRss(BASE_URL)); });
app.get(WEB_MANIFEST_PATH, (_req, res) => { res.setHeader("Cache-Control", "public, max-age=86400"); res.type("application/manifest+json").send(JSON.stringify(webManifest())); });
// The catalog-milestone post was renamed 2026-08-18 (its old slug carried an
// exact tool count the evergreen rule forbids on served pages); keep the URL.
app.get("/blog/1000-tools-milestone", (_req, res) => res.redirect(301, "/blog/catalog-milestone"));
app.get("/blog/:slug", (req, res) => { const html = blogPost(BASE_URL, req.params.slug); if (!html) return notFoundPage(res, { what: "Post", href: "/blog", label: "All posts" }); htmlCache(res, 300, 900).send(html); });
// /compare folded into the side-by-side table of the /docs #why section; /community's
// adapters, packages and sample reports live on /integrations and /reports.
app.get("/compare", (_req, res) => htmlCache(res, 300, 900).send(comparePage(BASE_URL)));
app.get("/pay-per-call-api", (_req, res) => htmlCache(res, 300, 900).send(payPerCallApiPage(BASE_URL, CATALOG)));
app.get("/paid-mcp-tools", (_req, res) => htmlCache(res, 300, 900).send(paidMcpToolsPage(BASE_URL, CATALOG)));
app.get(INSIDER_TRADES_PATH, (_req, res) => htmlCache(res, 300, 900).send(insiderTradesApiPage(BASE_URL, CATALOG)));
app.get(CRYPTO_HISTORY_STATS_PATH, (_req, res) => htmlCache(res, 300, 900).send(cryptoHistoryStatsApiPage(BASE_URL, CATALOG)));
app.get(CLAUDE_FILINGS_PATH, (_req, res) => htmlCache(res, 300, 900).send(claudeFilingsPage(BASE_URL, CATALOG)));
app.get("/community", (_req, res) => res.redirect(301, "/integrations"));
app.get("/contribute", (_req, res) => htmlCache(res, 300, 900).send(contributePage(BASE_URL)));
app.get("/workflows", (_req, res) => htmlCache(res, 300, 900).send(workflowsPage(BASE_URL, CATALOG)));
// /uptime was a second, static "System Status" page carrying a hardcoded
// "All systems operational" banner — green during an outage, which is the exact
// failure /status was rebuilt to remove. It already declared /status as its
// canonical, so search engines were consolidating the two anyway, and its
// How-We-Monitor prose is now covered by the "How this is measured" section on
// /status with links to the actual probe runs. Permanent redirect: one surface,
// one truth, and the SEO history follows.
app.get("/uptime", (_req, res) => res.redirect(301, "/status"));
// The badges page is the Badges section of /docs; the SVG images below stay,
// because READMEs elsewhere embed them.
app.get("/badges", (_req, res) => res.redirect(301, "/docs#badges"));
app.get("/badges/:style.svg", (req, res) => { const svg = badgeSvg(req.params.style); if (!svg) return res.status(404).json({ error: "unknown badge style" }); res.setHeader("Cache-Control", "public, max-age=3600").type("image/svg+xml").send(svg); });
// Each docs page rendered here has a markdown copy at its path plus `.md`,
// also answered at the page URL by Accept (src/page-markdown.js).
registerConvertedPage(app, { path: "/docs/adapters", baseUrl: BASE_URL, htmlCache, render: () => adapterDocsIndex(BASE_URL) });
registerConvertedPage(app, { path: SCRIPT_PAGE_PATH, baseUrl: BASE_URL, htmlCache, render: () => scriptPage(BASE_URL, CATALOG) });
registerConvertedPage(app, { path: "/docs/webhooks", baseUrl: BASE_URL, htmlCache, render: () => webhooksPage(BASE_URL) });
// One page per framework adapter: /integrations/<slug>. The old docs path moves there.
app.get("/docs/adapters/:slug", (req, res) => { const to = adapterRedirectTarget(req.params.slug); if (!to) return notFoundPage(res, { what: "Adapter", href: "/docs/adapters", label: "All adapters" }); res.redirect(301, to); });
app.get("/changelog.xml", (_req, res) => { res.setHeader("Cache-Control", "public, max-age=600"); res.type("application/rss+xml").send(changelogRss(BASE_URL)); });
// The sitemap leaves a thin chain page out by the facts its route renders from.
setChainPageFactsReader((chainKey) => ({ snapshot: getIndexSnapshot(), host: hostEntryFigures(chainKey) }));
// The kept thin entity pages are read at boot, so the first sitemap after a deploy leaves them out.
void programmaticThinReady();
app.get("/sitemapindex.xml", async (_req, res) => { await programmaticThinReady(); res.setHeader("Cache-Control", "public, max-age=3600"); res.type("application/xml").send(sitemapIndex(BASE_URL, CATALOG)); });
app.get("/sitemap-pages.xml", (_req, res) => { res.setHeader("Cache-Control", "public, max-age=3600"); res.type("application/xml").send(sitemapPages(BASE_URL, CATALOG)); });
app.get("/sitemap-reports.xml", async (_req, res) => { await programmaticThinReady(); res.setHeader("Cache-Control", "public, max-age=3600"); res.type("application/xml").send(sitemapReports(BASE_URL)); });
app.get("/sitemap-tools.xml", (_req, res) => { res.setHeader("Cache-Control", "public, max-age=3600"); res.type("application/xml").send(sitemapTools(BASE_URL, CATALOG)); });
app.get("/sitemap-categories.xml", (_req, res) => { res.setHeader("Cache-Control", "public, max-age=3600"); res.type("application/xml").send(sitemapCategories(BASE_URL, CATALOG)); });
app.get("/sitemap-guides.xml", (_req, res) => { res.setHeader("Cache-Control", "public, max-age=3600"); res.type("application/xml").send(sitemapGuides(BASE_URL)); });
app.get("/sitemap-learn.xml", (_req, res) => { res.setHeader("Cache-Control", "public, max-age=3600"); res.type("application/xml").send(sitemapLearn(BASE_URL)); });
app.get("/sitemap-skills.xml", (_req, res) => { res.setHeader("Cache-Control", "public, max-age=3600"); res.type("application/xml").send(sitemapSkills(BASE_URL)); });
// @inline-end
return { docsCanonicalTarget };
}
