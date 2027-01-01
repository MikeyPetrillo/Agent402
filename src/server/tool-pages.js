// The category and tool pages, each tool's share card, and the redirects of the
// retired converter pages.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { CACHEABLE_ROUTES } from "../cache.js";
import { toolCardSvg } from "../og-cards.js";
import { CATEGORIES, categoryPage, relatedTools, toolList, toolMarkdownPath, toolPage } from "../pages.js";
import { POW_DIFFICULTY } from "../pow.js";
import { retiredEntryForSlug, retirementHeaders } from "../retired-tools.js";
import { mppOffered } from "../site-org.js";
import { skillPackOfToolSlug } from "../skills.js";
import { withTierCanonical } from "../tier-canonical.js";
import { rasterizeSvg } from "../tools/render.js";
import { markHtmlWithMarkdown, prefersMarkdown, sendMarkdown } from "../markdown-negotiation.js";
import { categoryMarkdown } from "../category-markdown.js";
import { pageRenderCache } from "../page-render-cache.js";

export function registerToolPages(app, ctx) {
const { BASE_URL, BRAND, BRAND_DEFS, BRAND_FONT_STYLE, CATALOG, POW_SLUGS, htmlCache, notFoundPage, retiredPage, serveToolMarkdown } = ctx;
// @inline-begin
// The retired tool PAGES carry inbound links + SEO equity — those 301 to the
// survivor's page (a page visit has no re-POST hazard, unlike the API).
app.get(/^\/tools\/convert-[a-z0-9-]+-to-[a-z0-9-]+$/, (_req, res) => res.redirect(301, "/tools/unit-convert"));
// The whole "convert" category page retired with its tools — same SEO-equity 301.
app.get("/tools/category/convert", (_req, res) => res.redirect(301, "/tools/unit-convert"));
app.get("/tools/category/:cat", (req, res) => {
  // The category's markdown catalog: its own path (/tools/category/<cat>.md),
  // or the page asked for markdown (private, Vary: Accept).
  const asFile = /^([a-z0-9-]+)\.md$/.exec(req.params.cat);
  const cat = asFile ? asFile[1] : req.params.cat;
  if (asFile || prefersMarkdown(req)) {
    // A page rendered for a burst of reads is kept a short time (src/page-render-cache.js).
    const md = asFile ? categoryMarkdown(BASE_URL, CATALOG, cat) : pageRenderCache.rendered(req, "markdown", `/tools/category/${cat}`, () => categoryMarkdown(BASE_URL, CATALOG, cat));
    if (md) return sendMarkdown(req, res, md, { negotiated: !asFile, mdPath: `/tools/${cat}.md`, canonical: `${BASE_URL}/tools/category/${cat}` });
    // The 404 names no part of the request: a caller-chosen value is never echoed.
    if (asFile) return res.status(404).type("text/plain").send(`No such category. The list: ${BASE_URL}/tools.md\n`);
  }
  const html = pageRenderCache.rendered(req, "html", `/tools/category/${cat}`, () => categoryPage(BASE_URL, CATALOG, cat));
  if (!html) return notFoundPage(res, { what: "Category", href: "/tools", label: "All tools" });
  markHtmlWithMarkdown(res, `/tools/category/${cat}`, `/tools/${cat}.md`);
  htmlCache(res, 300, 900).send(html);
});
app.get("/tools/:slug", (req, res) => {
  // An agent that prefers markdown is answered the page's markdown copy
  // (/tools/<slug>.md): the same bytes, private, Vary: Accept.
  if (prefersMarkdown(req) && serveToolMarkdown(req, res, req.params.slug, { negotiated: true })) return;
  const tools = toolList(CATALOG);
  const tool = tools.find((t) => t.slug === req.params.slug);
  if (!tool) {
    const gone = retiredEntryForSlug(req.params.slug);
    if (gone) return retiredPage(res, gone);
    return notFoundPage(res, { what: "Tool", href: "/tools", label: "All tools" });
  }
  const related = relatedTools(tool, tools, 6);
  const cachePolicy = tool.method === "GET" ? CACHEABLE_ROUTES[tool.path] : null;
  // The method alias (POST on a GET-only path, GET/HEAD on a POST-only path)
  // runs only when the catalog has no route of the other method at this path.
  const otherMethodRouted = !!CATALOG[`${tool.method === "GET" ? "POST" : "GET"} ${tool.path}`];
  // A tier variant's page names its base tier's page as canonical (src/tier-canonical.js).
  markHtmlWithMarkdown(res, `/tools/${tool.slug}`, toolMarkdownPath(tool.slug));
  htmlCache(res, 300, 900).send(pageRenderCache.rendered(req, "html", `/tools/${tool.slug}`, () => withTierCanonical(skillPackCanonical(tool.slug, toolPage(BASE_URL, tool, related, { computePayable: POW_SLUGS.has(tool.slug), powDifficulty: POW_DIFFICULTY, cacheTtl: cachePolicy?.ttl ?? null, otherMethodRouted, mpp: mppOffered() })), BASE_URL, tool.slug, (s) => tools.some((t) => t.slug === s))));
});
// Every tool's markdown copy at /tools/<slug>/index.md: the path a tool whose
// slug is also a category key is linked under (toolMarkdownPath), since its
// /tools/<slug>.md stays that category's catalog. A retired tool answers 410.
app.get("/tools/:slug/index.md", (req, res) => {
  if (serveToolMarkdown(req, res, req.params.slug)) return;
  // The 404 names no part of the request: a caller-chosen value is never echoed.
  res.status(404).type("text/plain").send(`No such tool. The list: ${BASE_URL}/tools.md\n`);
});
// A skill pack's catalog page points its canonical at the pack page (/skills/<pack>).
function skillPackCanonical(toolSlug, html) {
  const pack = skillPackOfToolSlug(toolSlug);
  if (!pack) return html;
  const from = `${BASE_URL}/tools/${toolSlug}`, to = `${BASE_URL}/skills/${pack}`;
  return html
    .replace(`<link rel="canonical" href="${from}">`, `<link rel="canonical" href="${to}">`)
    .replace(`<meta property="og:url" content="${from}">`, `<meta property="og:url" content="${to}">`);
}
const toolCardCache = new Map();
app.get("/tools/:slug/card.png", async (req, res) => {
  const tools = toolList(CATALOG);
  const tool = tools.find((t) => t.slug === req.params.slug);
  if (!tool) {
    // A retired tool's card follows its page (retiredPage in server.js): a
    // 301 to the replacement's card, else a dated 410 with the fields the
    // retired route's own 410 carries. An unknown slug stays the 404.
    const gone = retiredEntryForSlug(req.params.slug);
    if (!gone) return res.status(404).json({ error: "not found" });
    const rep = gone.replacement ? tools.find((t) => t.slug === gone.replacement) : null;
    res.set(retirementHeaders(gone.retiredAt, rep ? `${BASE_URL}/tools/${rep.slug}/card.png` : null)).set("Cache-Control", "public, max-age=300");
    if (rep) return res.redirect(301, `/tools/${rep.slug}/card.png`);
    return res.status(410).json({ ok: false, error: "gone", slug: gone.slug, retiredAt: gone.retiredAt, replacement: null });
  }
  const svg = toolCardSvg({ name: tool.name, description: tool.description, price: tool.price, method: tool.method, path: tool.path, categoryLabel: CATEGORIES[tool.category]?.label ?? tool.category, free: POW_SLUGS.has(tool.slug) }, { BRAND, BRAND_DEFS, BRAND_FONT_STYLE });
  try {
    if (!toolCardCache.has(tool.slug)) toolCardCache.set(tool.slug, await rasterizeSvg(svg, { width: 1200, height: 630 }));
    res.set("Cache-Control", "public, max-age=86400").type("image/png").send(toolCardCache.get(tool.slug));
  } catch { res.redirect(302, "/card.png"); }
});
// @inline-end
return { toolCardCache };
}
