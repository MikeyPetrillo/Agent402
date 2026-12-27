// The guides, the skill pack pages and prompts, and the docs pages.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { docInRepo, docMarkdownCopy, docsApi, docsPage } from "../docs.js";
import { MOVED_GUIDES, guideMarkdown, guidePage, guidesIndex } from "../guides.js";
import { markHtmlWithMarkdown, prefersMarkdown, sendMarkdown } from "../markdown-negotiation.js";
import { registerConvertedPage } from "../page-markdown.js";
import { pageRenderCache } from "../page-render-cache.js";
import { ledgerDocsPage } from "../ledger-docs.js";
import { CATEGORIES } from "../pages.js";
import { isComputePayable } from "../pow.js";
import { retiredDocFor, retiredEntryFor, retiredEntryForSlug, retirementHeaders } from "../retired-tools.js";
import { SKILL_PACKS, PROMPT_SURFACE_PARAM, buildPromptMessages, skillPackFixture, skillPackFixturePage, skillPackPage, skillPackSchema, skillPacksJson, skillsIndex } from "../skills.js";
import { errorCodeField } from "../stable-error-code.js";
import { ownExample } from "../own-copy.js";
import { bundledDocsShown } from "../operator-identity.js";

export function registerGuidePages(app, ctx) {
const { BASE_URL, CATALOG, htmlCache, notFoundPage, retiredPage } = ctx;
// @inline-begin
// Short aliases for the Smart Order Router guide. It is the most linkable
// thing we have (one payment reaches every proven x402 seller) and both /router
// and /sor 404'd until 2026-07-28 - a shared link that dies is a discoverability
// bug, not a nicety. 301 so the guide keeps the SEO weight.
for (const alias of ["/router", "/sor", "/smart-order-router"]) {
  app.get(alias, (_req, res) => res.redirect(301, "/guides/smart-order-router"));
}
// OPERATOR_DOCS=off on a self-hosted copy (src/operator-identity.js).
app.use("/guides", (_req, res, next) => (bundledDocsShown() ? next() : res.redirect(302, "/docs")));
app.get("/guides", (_req, res) => htmlCache(res, 300, 900).send(guidesIndex(BASE_URL)));
app.get("/guides/:slug", (req, res) => {
  // A guide's markdown copy: its own path (/guides/<slug>.md), or the page
  // asked for markdown (private, Vary: Accept; src/markdown-negotiation.js).
  const asFile = /^([a-z0-9-]+)\.md$/.exec(req.params.slug);
  const slug = asFile ? asFile[1] : req.params.slug;
  const moved = Object.hasOwn(MOVED_GUIDES, slug) ? MOVED_GUIDES[slug] : null;
  if (moved) { const q = req.originalUrl.indexOf("?"); return res.redirect(301, `/guides/${moved}${asFile ? ".md" : ""}${q >= 0 ? req.originalUrl.slice(q) : ""}`); }
  if (asFile || prefersMarkdown(req)) {
    // A page rendered for a burst of reads is kept a short time (src/page-render-cache.js).
    const md = asFile ? guideMarkdown(BASE_URL, slug, CATALOG) : pageRenderCache.rendered(req, "markdown", `/guides/${slug}`, () => guideMarkdown(BASE_URL, slug, CATALOG));
    if (md) return sendMarkdown(req, res, md, { negotiated: !asFile, pagePath: `/guides/${slug}`, canonical: `${BASE_URL}/guides/${slug}` });
    if (asFile) return res.status(404).type("text/plain").send(`No such guide. The list: ${BASE_URL}/guides\n`);
  }
  const html = pageRenderCache.rendered(req, "html", `/guides/${slug}`, () => guidePage(BASE_URL, slug, CATALOG));
  if (!html) return notFoundPage(res, { what: "Guide", href: "/guides", label: "All guides" });
  markHtmlWithMarkdown(res, `/guides/${slug}`);
  htmlCache(res, 300, 900).send(html);
});
// /skills — curated multi-tool workflows. Index + per-pack detail pages, both
// server-rendered from SKILL_PACKS in src/skills.js. The detail page looks each
// tool slug up in the live CATALOG so prices/descriptions stay accurate.
app.get("/skills", (_req, res) => htmlCache(res, 300, 900).send(skillsIndex(BASE_URL)));
app.get("/skills/:slug", (req, res) => {
  const html = skillPackPage(BASE_URL, req.params.slug, CATALOG);
  if (!html) {
    const gone = retiredEntryForSlug(`skill-${req.params.slug}`);
    if (gone) return retiredPage(res, gone);
    return notFoundPage(res, { what: "Skill pack", href: "/skills", label: "All skill packs" });
  }
  htmlCache(res, 300, 900).send(html);
});
// A pack's fixture: its published example input and answer shape, each step's
// result from that tool's own published example (src/skills.js). Not a run.
app.get("/skills/:slug/fixture", (req, res) => {
  const html = skillPackFixturePage(BASE_URL, req.params.slug, CATALOG);
  if (!html) return notFoundPage(res, { what: "Skill pack", href: "/skills", label: "All skill packs" });
  htmlCache(res, 300, 900).send(html);
});
app.get("/api/skill-packs/:slug/fixture", (req, res) => {
  const f = ownExample(skillPackFixture(BASE_URL, req.params.slug, CATALOG));
  if (!f) return res.status(404).json({ ok: false, error: "not_found", hint: `Unknown skill pack "${req.params.slug}". List: /api/skill-packs.json`, ...errorCodeField(404) });
  res.set("Cache-Control", "public, max-age=300, s-maxage=900");
  res.json(f);
});
// Machine-readable skill packs — the canonical source for the `agent402-mcp`
// npm package's prompts surface (and any future discovery aggregator). The
// stdio package fetches this at boot to register its prompts/list response.
// `/api/skill-packs/:slug/prompt` renders the same MCP messages the hosted
// /mcp returns, accepting query args matching the pack's promptArgs.
app.get("/api/skill-packs.json", (_req, res) => {
  res.set("Cache-Control", "public, max-age=300, s-maxage=900");
  res.json(skillPacksJson(BASE_URL, CATALOG));
});
// One pack's input as a JSON Schema document, with how its one-call route is
// called, its price and its answer shape (src/skills.js skillPackSchema).
app.get("/api/skill-packs/:slug/schema", (req, res) => {
  const doc = skillPackSchema(BASE_URL, req.params.slug, CATALOG);
  if (!doc) return res.status(404).json({ ok: false, error: "not_found", hint: `Unknown skill pack "${req.params.slug}". List: /api/skill-packs.json`, ...errorCodeField(404) });
  res.set("Cache-Control", "public, max-age=300, s-maxage=900");
  res.type("application/schema+json").send(JSON.stringify(doc));
});
app.get("/api/skill-packs/:slug/prompt", (req, res) => {
  const pack = SKILL_PACKS.find((p) => p.slug === req.params.slug);
  if (!pack) {
    // A retired pack is gone on purpose (src/retired-tools.js): 410 with the
    // replacement, never the unknown-pack 404 an outside index reads as broken.
    const gone = retiredEntryFor(`/api/skill/${req.params.slug}`);
    if (gone) {
      const rep = gone.replacement ? Object.values(CATALOG).find((d) => d.slug === gone.replacement) : null;
      const replacement = rep ? { slug: rep.slug, route: rep.route, url: `${BASE_URL}${rep.route.split(" ")[1] || rep.route}` } : null;
      res.set(retirementHeaders(gone.retiredAt, replacement?.url));
      return res.status(410).json({ ok: false, error: "gone", slug: gone.slug, retiredAt: gone.retiredAt, replacement, list: `${BASE_URL}/api/skill-packs.json`, hint: `Skill pack ${gone.slug} was retired on ${gone.retiredAt}.${replacement ? ` Use ${replacement.route} instead.` : ""} Live packs: /api/skill-packs.json`, ...errorCodeField(410) });
    }
    // Indexes that read the documented template call it with the placeholder
    // itself; say so rather than answering as if the route were missing.
    if (/^[{:]/.test(req.params.slug)) {
      const example = SKILL_PACKS[0]?.slug;
      return res.status(400).json({ ok: false, error: "placeholder", hint: `Replace ${req.params.slug} with a pack slug from /api/skill-packs.json${example ? `, e.g. /api/skill-packs/${example}/prompt` : ""}.`, list: `${BASE_URL}/api/skill-packs.json` });
    }
    return res.status(404).json({ error: `Unknown skill pack "${req.params.slug}". List: /api/skill-packs.json` });
  }
  // Pull args from the query string by promptArgs name. Anything not
  // declared is ignored (no surprise substitutions). Compute freeSlugs from
  // the live catalog so the access split in the rendered prompt is honest.
  const args = {};
  for (const a of pack.promptArgs || []) {
    if (req.query[a.name] != null && req.query[a.name] !== "") args[a.name] = String(req.query[a.name]);
  }
  const freeSlugs = new Set(Object.values(CATALOG).filter((def) => isComputePayable(def)).map((def) => def.slug));
  res.set("Cache-Control", "public, max-age=60");
  // `surface=stdio` is the npm server naming itself, so the access lines say
  // how a call is paid there; any other reader gets the plain HTTP wording
  // (never the hosted connector's: this route is not that connector).
  const bySlug = new Map(Object.values(CATALOG).map((def) => [def.slug, def]));
  res.json(buildPromptMessages(pack, args, {
    freeSlugs,
    surface: req.query[PROMPT_SURFACE_PARAM] === "stdio" ? "stdio" : "http",
    toolOf: (slug) => bySlug.get(slug) ?? null,
  }));
});
// /docs hub — server-rendered from wiki/*.md (the same source of truth that
// syncs to the GitHub wiki via CI). /docs/api is registered *before* the
// parameterized /docs/:slug so the literal "api" path doesn't get captured
// as a wiki slug lookup.
// The hub and the API reference have a markdown copy converted from the page
// (src/page-markdown.js), registered before /docs/:slug takes "api.md".
registerConvertedPage(app, { path: "/docs", baseUrl: BASE_URL, htmlCache, render: () => ledgerDocsPage(BASE_URL, CATALOG) });
registerConvertedPage(app, { path: "/docs/api", baseUrl: BASE_URL, htmlCache, render: () => docsApi(BASE_URL, Object.values(CATALOG), CATEGORIES) });
app.get("/docs/:slug", (req, res) => {
  // A doc's markdown copy, by its own path or by Accept, as for a guide.
  const asFile = /^([A-Za-z0-9-]+)\.md$/.exec(req.params.slug);
  const slug = asFile ? asFile[1] : req.params.slug;
  const inRepo = docInRepo(slug);
  if (inRepo) return res.redirect(302, inRepo);
  if (asFile || prefersMarkdown(req)) {
    const md = asFile ? docMarkdownCopy(BASE_URL, slug) : pageRenderCache.rendered(req, "markdown", `/docs/${slug}`, () => docMarkdownCopy(BASE_URL, slug));
    if (md) return sendMarkdown(req, res, md, { negotiated: !asFile, pagePath: `/docs/${slug}`, canonical: `${BASE_URL}/docs/${slug}` });
    const goneCopy = retiredDocFor(slug);
    if (goneCopy) return retiredPage(res, goneCopy, { markdown: true, negotiated: !asFile });
    if (asFile) return res.status(404).type("text/plain").send(`No such doc. The list: ${BASE_URL}/docs\n`);
  }
  const html = pageRenderCache.rendered(req, "html", `/docs/${slug}`, () => docsPage(BASE_URL, slug));
  if (!html) {
    // A docs page removed with what it described answers 410 (src/retired-tools.js RETIRED_DOCS).
    const gone = retiredDocFor(slug);
    if (gone) return retiredPage(res, gone);
    return notFoundPage(res, { what: "Doc", href: "/docs", label: "All docs" });
  }
  markHtmlWithMarkdown(res, `/docs/${slug}`);
  htmlCache(res, 300, 900).send(html);
});
// @inline-end
}
