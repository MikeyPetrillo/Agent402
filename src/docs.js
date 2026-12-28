// Server-rendered docs hub at /docs — a single navigable surface for the wiki
// content that already lives in /wiki, plus a /docs/api page rendered from the
// in-process catalog. The wiki MDs are the source of truth (CI syncs them to
// the GitHub wiki); this module just reads them at boot, transforms wikilinks
// (`[[Page]]` and `[[Display|Slug]]`) into local `/docs/<slug>` hrefs, and
// renders each page inside a 2-column shell with a sticky sidebar.
//
// Why server-rendered: same pattern as guides.js / pages.js — no SPA, no
// client JS required, indexable by search engines, fast on cold paint.

import { searchNotice } from "./demand-notices.js";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { marked } from "./tools/markdown-render.js"; // the one renderer configuration
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, wrapCodeBlocks, HOME_CRUMB } from "./ledger-chrome.js";
import { sentenceFit, META_DESCRIPTION_MIN } from "./seo-meta.js";
import { bundledDocsShown, isHostedService, operatorIdentity, SOFTWARE_NAME } from "./operator-identity.js";
import { ownContacts } from "./own-copy.js";
import { a2aEnabled } from "./a2a-switch.js";
import { REPO_SLUG, REPO_URL } from "./repo-link.js";
import { getWalletHtml } from "./get-a-wallet.js";
import { lightningAnyEnabled } from "./lightning-config.js";
import { awsPresence } from "./aws-presence.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WIKI_DIR = join(__dirname, "..", "wiki");

// One-shot load at module init — these files only change on deploy.
// Tolerant of a missing wiki/ directory: in deployment artifacts that don't
// include it, docs renders an empty hub rather than crashing server boot.
function loadWikiFiles() {
  const files = {};
  let entries;
  try {
    entries = readdirSync(WIKI_DIR);
  } catch {
    return files;
  }
  for (const name of entries) {
    if (!name.endsWith(".md")) continue;
    if (name.startsWith("_")) continue; // _Sidebar / _Footer handled separately
    const slug = name.replace(/\.md$/, "");
    files[slug] = readFileSync(join(WIKI_DIR, name), "utf8");
  }
  return files;
}

function loadSidebarRaw() {
  try {
    return readFileSync(join(WIKI_DIR, "_Sidebar.md"), "utf8");
  } catch {
    return "";
  }
}

const WIKI = loadWikiFiles();
const SIDEBAR_RAW = loadSidebarRaw();
const VALID_SLUGS = new Set(Object.keys(WIKI));
// A requested doc name resolved to the wiki table's own key (null when the
// table does not hold it): what a page or its copy prints is that key, never
// the request's own string.
const WIKI_KEYS = new Map(Object.keys(WIKI).map((k) => [k, k]));
const wikiKeyOf = (slug) => (typeof slug === "string" && WIKI_KEYS.get(slug)) || null;

// Wiki pages the site renders natively at a lowercase route. The capitalised
// URL 301s there, and every internal link points straight at it.
export const DOCS_SITE_ROUTES = { Adapters: "/docs/adapters" };
// Wiki pages that offer something a switch sells: served, listed in the
// sidebar, the sitemap and search, and linked from other pages only while the
// switch reads on (read per request, as the switch is). Off, the page answers
// the docs not-found and a link to it renders as its text.
const SWITCHED_DOCS = {
  Lightning: () => lightningAnyEnabled(),
  A2A: () => a2aEnabled(),
  // A self-hosted copy without the decide service has no /decide to document.
  Decide: () => isHostedService() || String(process.env.DECIDE_SERVICE_URL || "").trim() !== "",
};
export const docShown = (slug) => bundledDocsShown() && docSwitchedOn(slug);
const docSwitchedOn = (slug) => !Object.hasOwn(SWITCHED_DOCS, slug) || SWITCHED_DOCS[slug]();
/** Where a page left out by OPERATOR_DOCS=off is read instead, or null. */
export const docInRepo = (slug) => { const key = bundledDocsShown() ? null : wikiKeyOf(slug); return key && docSwitchedOn(key) ? `${REPO_URL}/blob/main/wiki/${key}.md` : null; };
/** The wiki pages a switch shows (served only while it reads on). */
export const SWITCHED_DOC_SLUGS = Object.freeze(Object.keys(SWITCHED_DOCS));
const docHref = (slug) => (slug === "Home" ? "/docs" : DOCS_SITE_ROUTES[slug] || `/docs/${slug}`);

// Wikilink transform: `[[Display|Slug]]` and `[[Page Name]]`. GitHub-style
// wikilinks use spaces in the rendered text but hyphens in the filename
// (`Pay-per-crawl.md`). We mirror that here.
function slugFromPageName(name) {
  return name.trim().replace(/\s+/g, "-");
}

function transformWikilinks(md) {
  return md
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, (_m, display, target) => {
      const slug = target.trim();
      return docShown(slug) ? `[${display.trim()}](${docHref(slug)})` : display.trim();
    })
    .replace(/\[\[([^\]]+)\]\]/g, (_m, name) => {
      const slug = slugFromPageName(name);
      return docShown(slug) ? `[${name.trim()}](${docHref(slug)})` : name.trim();
    })
    // GitHub-wiki-style RELATIVE markdown links, `[text](Page-Slug)`: on the
    // wiki they resolve to the sibling page; served under /docs they resolved
    // to the site root and 404'd (five of them, found by the 2026-09-09 link
    // crawl). Only a slug that names a real wiki page is rewritten.
    .replace(/\]\(([A-Za-z0-9][A-Za-z0-9-]*)\)/g, (m, slug) => (VALID_SLUGS.has(slug) && docShown(slug) ? `](${docHref(slug)})` : m));
}

// Parse the GitHub-flavored _Sidebar.md into a normalized structure we can
// re-render inside the docs shell. Recognized line shapes:
//   **[[Home]]**                              → top-level link
//   **Group title**                           → section header
//   - [[Page]]                                → page link in current group
//   - [[Display|Slug]]                        → page link in current group
//   - [Markdown text](url) — optional prose   → external link in current group
//   ---                                       → end of sidebar (we stop here)
// Anything else is ignored. Robust to extra whitespace and trailing prose
// after `—`.
export function parseSidebar(raw) {
  const sections = [];
  let current = null;
  const flush = () => { if (current) sections.push(current); current = null; };
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("---")) break;

    // **[[Page]]**  → standalone top-level link, becomes its own 1-item section
    const standalone = t.match(/^\*\*\[\[([^\]]+)\]\]\*\*$/);
    if (standalone) {
      flush();
      const name = standalone[1];
      const display = name.includes("|") ? name.split("|")[0].trim() : name.trim();
      const slug = name.includes("|") ? name.split("|")[1].trim() : slugFromPageName(name);
      sections.push({ title: null, items: [{ kind: "doc", display, slug }] });
      continue;
    }

    // **Group title**
    const header = t.match(/^\*\*([^*]+)\*\*$/);
    if (header) {
      flush();
      current = { title: header[1].trim(), items: [] };
      continue;
    }

    // bullet items
    const bullet = t.match(/^-\s+(.*)$/);
    if (bullet && current) {
      const body = bullet[1];
      // strip trailing prose after `—`
      const main = body.split(/\s+[—–-]\s+/)[0];
      const wiki = main.match(/^\[\[([^\]]+)\]\]$/);
      if (wiki) {
        const name = wiki[1];
        const display = name.includes("|") ? name.split("|")[0].trim() : name.trim();
        const slug = name.includes("|") ? name.split("|")[1].trim() : slugFromPageName(name);
        current.items.push({ kind: "doc", display, slug });
        continue;
      }
      // No trailing $ anchor: a markdown link can be followed by plain
      // parenthetical prose ("(managed)") that the em-dash strip above
      // doesn't catch, since it isn't separated by an em-dash. An anchored
      // match silently dropped that whole bullet - found live via a
      // "[Link text](url) (note)" bullet missing from the rendered sidebar
      // entirely, not just its trailing text.
      const md = main.match(/^\[([^\]]+)\]\(([^)]+)\)/);
      if (md) {
        current.items.push({ kind: "link", display: md[1].trim(), href: md[2].trim() });
        continue;
      }
    }
  }
  flush();
  return sections;
}

const SIDEBAR_SECTIONS = parseSidebar(SIDEBAR_RAW);

// Flat, reading-order list of every real doc page in the sidebar (skips
// external links and the synthetic __api__/Home markers) - the basis for
// prev/next navigation. "Home" is prepended explicitly since the sidebar
// renders it as a standalone top link, not inside a titled section.
function flatDocEntries() {
  const entries = [{ slug: "Home", display: "Home", href: "/docs" }];
  for (const sec of SIDEBAR_SECTIONS) {
    for (const it of sec.items) {
      if (it.kind === "doc" && it.slug !== "Home" && docShown(it.slug)) entries.push({ slug: it.slug, display: it.display, href: docHref(it.slug) });
    }
  }
  return entries;
}

/** Prev/next neighbors for a doc slug in sidebar reading order, or null at
 * either end. "Home" is a valid slug (the /docs landing page). */
export function docNeighbors(slug) {
  const entries = flatDocEntries();
  const i = entries.findIndex((e) => e.slug === slug);
  if (i === -1) return { prev: null, next: null };
  return { prev: entries[i - 1] || null, next: entries[i + 1] || null };
}

export function renderSidebar(currentSlug) {
  const parts = [`<div class="ml-docs-search"><input type="search" id="ml-docs-search-input" placeholder="Filter docs…" aria-label="Filter docs by title"></div>`];
  for (const sec of SIDEBAR_SECTIONS) {
    if (sec.title) parts.push(`<div class="ml-docs-side-h">${esc(sec.title)}</div>`);
    parts.push('<ul class="ml-docs-side-ul">');
    for (const it of sec.items) {
      if (it.kind === "doc") {
        if (!docShown(it.slug)) continue;
        const active = it.slug === currentSlug ? " active" : "";
        // Home links to /docs (the index), not /docs/Home.
        const href = docHref(it.slug);
        parts.push(`<li><a class="ml-docs-side-a${active}" href="${href}">${esc(it.display)}</a></li>`);
      } else {
        // The wiki sidebar names this site by its absolute URL (it is also the
        // GitHub wiki's sidebar); on this site those are ordinary local links,
        // so they render relative, without the external-link arrow.
        if (!isHostedService() && /^https:\/\/agent402\.tools\/(?:blog|changelog)\b/.test(it.href)) continue; // the hosted company's own pages
        const local = /^https:\/\/agent402\.tools(\/|$)/.test(it.href) ? (it.href.replace(/^https:\/\/agent402\.tools/, "") || "/") : null;
        parts.push(local
          ? `<li><a class="ml-docs-side-a" href="${esc(local)}">${esc(it.display)}</a></li>`
          : `<li><a class="ml-docs-side-a" href="${esc(it.href)}" rel="noopener">${esc(it.display)} &#8599;</a></li>`);
      }
    }
    parts.push("</ul>");
  }
  // Extras — machine-readable surfaces and the live API reference. Keeps the
  // "everything in one place" promise of a docs hub without us having to
  // re-render the openapi catalog inline.
  const apiActive = currentSlug === "__api__" ? " active" : "";
  parts.push(`<div class="ml-docs-side-h">Reference</div>
<ul class="ml-docs-side-ul">
  <li><a class="ml-docs-side-a${apiActive}" href="/docs/api">API reference</a></li>
  <li><a class="ml-docs-side-a" href="/openapi.json">OpenAPI JSON</a></li>
  <li><a class="ml-docs-side-a" href="/llms.txt">llms.txt</a></li>
  <li><a class="ml-docs-side-a" href="/api/pricing">Pricing</a></li>
  <li><a class="ml-docs-side-a" href="/api/find">Find (/api/find)</a></li>
</ul>`);
  return parts.join("\n");
}

/** The full sidebar+main 2-col layout, shared by every /docs page (the
 * landing page in ledger-docs.js and every /docs/:slug wiki page here) so
 * there is exactly one place that builds this wrapper. Includes a
 * mobile-only toggle button: below the 900px breakpoint the sidebar was
 * simply display:none with no alternative access at all, so a phone reader
 * could follow prev/next through the doc tree but never jump to an
 * arbitrary page from /docs - the one thing a docs hub's sidebar exists
 * for. */
export function docsLayoutHtml(currentSlug, mainHtml) {
  return `<div class="ml-docs-layout">
    <nav class="ml-docs-nav" aria-label="Docs">
      <button type="button" class="btn btn-secondary btn-sm ml-docs-mobile-toggle" id="ml-docs-mobile-toggle" aria-expanded="false" aria-controls="ml-docs-side">Browse docs &#9776;</button>
      <div class="ml-docs-side" id="ml-docs-side">${renderSidebar(currentSlug)}</div>
    </nav>
    <div class="ml-docs-main">${mainHtml}</div>
  </div>`;
}

/** Prev/next footer nav, same shape wherever it's rendered (a doc page here,
 * or the /docs landing page in ledger-docs.js). */
export function docPrevNextHtml(slug) {
  const { prev, next } = docNeighbors(slug);
  if (!prev && !next) return "";
  const side = (e, label, align) => e
    ? `<a class="ml-docs-pn-a" href="${esc(e.href)}" style="text-align:${align};">
         <span class="ml-docs-pn-label">${label}</span>
         <span class="ml-docs-pn-title">${align === "left" ? "&larr; " : ""}${esc(e.display)}${align === "right" ? " &rarr;" : ""}</span>
       </a>`
    : `<span></span>`;
  return `<nav class="ml-docs-pn" aria-label="Doc navigation">${side(prev, "Previous", "left")}${side(next, "Next", "right")}</nav>`;
}

// Shared 2-col sidebar+content layout CSS, exported so ledger-docs.js (the
// /docs landing page) can render inside the SAME shell as every /docs/:slug
// wiki page - before this they were two unrelated layouts, so clicking from
// the landing page into any real doc page felt like leaving the site rather
// than navigating within it.
// The H1 wraps balanced, never clipped: a long wiki title takes two even
// lines instead of an ellipsis, as on /tools, /skills and /guides. A JS
// comment, not a CSS one: the CSS block is served to every visitor.
export const DOCS_LAYOUT_CSS = `
  .ml-docs-layout { display:block; }
  .ml-docs-side { display:none; }
  .ml-docs-main { min-width:0; }
  .ml-docs-main h2 { font-size:var(--fs-lg);margin-top:var(--sp-7);color:var(--accent);font-weight:700; }
  .ml-docs-main h3 { font-size:var(--fs-lg);margin-top:var(--sp-5);font-weight:600; }
  .ml-docs-main p, .ml-docs-main li { color:var(--ink);font-size:var(--fs-prose);line-height:1.7; }
  .ml-docs-main .muted { color:var(--muted); }
  .ml-docs-main code { font-family:var(--font-mono); }
  .ml-docs-main p > code, .ml-docs-main li > code, .ml-docs-main td > code, .ml-docs-main h3 > code { background:var(--card);border:1px solid var(--hairline);padding:var(--sp-0h) var(--sp-1);font-size:var(--fs-code-inline);border-radius:var(--radius); }
  /* A wide table scrolls inside its own wrapper; its code names keep whole words. */
  .ml-docs-tw { overflow-x:auto;margin:var(--sp-4h) 0; }
  .ml-docs-related { text-wrap:balance; }
  /* A docs h1 is the shell's .ml-h1-display; beside the phone's docs toggle it carries a page name, so it steps to --fs-2xl there. */
  @media (max-width:640px){ .ml-docs-main h1 { font-size:var(--fs-2xl); } }
  .ml-docs-main table { border-collapse:collapse;width:100%;margin:0;font-size:var(--fs-base); }
  .ml-docs-main th, .ml-docs-main td { border:1px solid var(--hairline);padding:var(--sp-2) var(--sp-3);text-align:left;vertical-align:top; }
  /* A row's first cell (its name or label) is never squeezed under a short phrase, and a name there stays whole. */
  .ml-docs-main td:first-child { min-width:8em; }
  .ml-docs-main td:first-child > strong, .ml-docs-main td:first-child > a { white-space:nowrap; }
  .ml-docs-main th { background:var(--card);color:var(--accent);font-weight:600;white-space:nowrap; }
  .ml-docs-main blockquote { border-left:3px solid var(--accent);margin:var(--sp-4) 0;padding:var(--sp-1) var(--sp-4);color:var(--muted);background:rgba(214,60,26,.04); }
  .ml-docs-main hr { border:0;border-top:1px solid var(--hairline);margin:var(--sp-6) 0; }
  .ml-docs-main a { color:var(--accent);text-decoration:none; }
  .ml-docs-main a:hover { text-decoration:underline; }
  .ml-docs-main img { max-width:100%; }
  .ml-docs-search { margin-bottom:var(--sp-3h); }
  .ml-docs-search input { width:100%;box-sizing:border-box;background:var(--card);border:1px solid var(--control);color:var(--ink);font-family:var(--font-mono);font-size:var(--fs-md);padding:var(--sp-2) var(--sp-2);outline:none; }
  .ml-docs-search input:focus { border-color:var(--accent); }
  /* The docs menu on a narrow screen: the shared secondary button across the column, inside the
     docs navigation with the list it opens. */
  .ml-docs-mobile-toggle { display:flex;width:100%;justify-content:space-between;margin-bottom:var(--sp-4); }
  .ml-docs-side.ml-docs-side-open { display:block !important; }
  /* Reference rows: method, path, note. The note is prose in the body face, so it may wrap; at phone width it takes its own line under the path. */
  .ml-ref-row { display:grid;grid-template-columns:60px minmax(0,auto) minmax(0,1fr);gap:var(--sp-1) var(--sp-3h);padding:var(--sp-3) var(--sp-4h); }
  .ml-ref-row > span:nth-child(-n+2) { white-space:nowrap; }
  .ml-ref-row > span:last-child { font-family:var(--font-body);font-size:var(--fs-md);text-align:right; }
  @media (max-width:700px){ .ml-ref-row { grid-template-columns:60px minmax(0,1fr); } .ml-ref-row > span:last-child { grid-column:2 / -1;text-align:left; } }
  .ml-docs-side-h { font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.14em;text-transform:uppercase;color:var(--faint);margin:var(--sp-4h) 0 var(--sp-1); }
  .ml-docs-side-ul { list-style:none;padding:0;margin:0 0 var(--sp-2); }
  .ml-docs-side-ul li { margin:0; }
  .ml-docs-side-a { display:block;padding:var(--sp-1) var(--sp-2);margin:var(--sp-0h) 0;color:var(--ink);text-decoration:none;font-size:var(--fs-base);line-height:1.35; }
  .ml-docs-side-a:hover { background:var(--card); }
  .ml-docs-side-a.active { background:var(--card);color:var(--accent);border-left:2px solid var(--accent);padding-left:var(--sp-2);font-weight:600; }
  .ml-docs-side-hidden { display:none !important; }
  /* The reference list: a path, then what it holds; on a phone the note takes its own line. */
  .ml-docs-reflist { list-style:none;padding:0;margin:var(--sp-4h) 0;border-top:1px solid var(--hairline); }
  .ml-docs-main .ml-docs-reflist li { display:grid;grid-template-columns:minmax(0,max-content) minmax(0,1fr);gap:var(--sp-1) var(--sp-4h);padding:var(--sp-2) 0;border-bottom:1px solid var(--hairline);margin:0; }
  .ml-docs-reflist li > a, .ml-docs-reflist li > span { min-width:0;overflow-wrap:break-word; }
  .ml-docs-reflist li > span { color:var(--muted); }
  .ml-docs-main td > code { overflow-wrap:break-word; }
  /* A cell that is a list of code names (site-chrome.js marks it .ml-codelist) is one name a line at every width,
     so it never ends on one stray name; the separators between them (site-chrome.js wraps each in .ml-sep) are hidden. */
  .ml-docs-main td.ml-codelist > .ml-sep { display:none; }
  .ml-docs-main td.ml-codelist > code { display:table;margin:0 0 var(--sp-1);font-size:var(--fs-code-inline); }
  .ml-docs-main td.ml-codelist > code:last-child { margin-bottom:0; }
  @media (max-width:640px){ .ml-docs-main .ml-docs-reflist li { grid-template-columns:minmax(0,1fr); } }
  .ml-docs-main td.ml-docs-api-n { text-align:right;font-family:var(--font-mono);font-variant-numeric:tabular-nums; }
  /* The category table fits a phone: a long category name wraps and its key sits on the line under it. Its name cells carry the first-cell floor inline, so the chrome's reading-width pass (site-chrome.js, for prose cells) leaves these short labels alone. */
  .ml-docs-main .ml-docs-api-t td:first-child > a { white-space:normal; }
  .ml-docs-main .ml-docs-api-t th { white-space:normal; }
  @media (max-width:640px){ .ml-docs-main .ml-docs-api-t td:first-child > code { display:table;margin-top:var(--sp-1); } }
  .ml-docs-pn { display:grid;grid-template-columns:1fr 1fr;gap:var(--sp-3h);margin-top:var(--sp-7);padding-top:var(--sp-5);border-top:1px solid var(--hairline); }
  .ml-docs-pn-a { display:flex;flex-direction:column;gap:var(--sp-1);padding:var(--sp-3h) var(--sp-4);border:1px solid var(--hairline);background:var(--card);text-decoration:none;border-radius:var(--radius); }
  .ml-docs-pn-a:hover { border-color:var(--accent);text-decoration:none; }
  .ml-docs-pn-label { font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--faint); }
  .ml-docs-pn-title { color:var(--ink);font-weight:700;font-size:var(--fs-base); }
  /* The sidebar column from 1200px: under it the page's tables and prose take the full width, and the
     sidebar opens from its toggle (a 1024px laptop window kept a 680px column beside it). The column
     holds its longest page name on one line, as a nav link is a label. */
  @media (min-width:1200px) {
    .ml-docs-layout { display:grid;grid-template-columns:256px 1fr;gap:calc(var(--sp-5) + var(--sp-0h));align-items:start; }
    .ml-docs-nav { align-self:stretch; }
    .ml-docs-side { display:block;position:sticky;top:92px;max-height:calc(100vh - 100px);overflow-y:auto;padding-right:var(--sp-2); }
    .ml-docs-mobile-toggle { display:none; }
  }
  @media (max-width:640px) { .ml-docs-pn { grid-template-columns:1fr; } }`;

// Mobile sidebar toggle (below 900px the sidebar is display:none by default,
// with no other way to reach it) + sidebar filter (hides non-matching <li>
// items as you type, group headers with zero visible items also hide) —
// externalized to assets/js/docs-sidebar.js (CSP hardening, 2026-08-16).
export const DOCS_SEARCH_SCRIPT = `<script src="/js/docs-sidebar.js"></script>`;

function shell(baseUrl, title, description, path, body, currentSlug) {
  const extraCss = DOCS_LAYOUT_CSS;
  // One trail: the visible links above the article and the BreadcrumbList.
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Docs", "/docs"], ...(path === "/docs" ? [] : [[title, path]])]);

  const pageBody = `
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
    ${docsLayoutHtml(currentSlug, crumbs.nav + body)}
  </div>
  ${ledgerFooterCompact()}
  ${DOCS_SEARCH_SCRIPT}`;

  return ledgerShell({
    title: `${title} - Agent402 Docs`,
    description,
    canonical: `${baseUrl}${path}`,
    baseUrl,
    activePath: "/docs",
    extraCss,
    jsonLd: crumbs.ld,
    body: pageBody,
    // A doc page's markdown copy: the wiki text, or for the API reference the
    // page itself converted (src/page-markdown.js).
    alternates: path.startsWith("/docs/") && currentSlug && (Object.hasOwn(WIKI, currentSlug) || path === "/docs/api") ? [{ type: "text/markdown", href: `${baseUrl}${path}.md` }] : [],
  });
}

// A bare repository URL in the wiki (autolinked) is shown as words on the
// site: the page links the repository and never prints its path as text.
const REPO_PATH_TEXT = new RegExp(`(<a [^>]*href="(https://github\\.com/${REPO_SLUG.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^"]*)"[^>]*>)\\2</a>`, "gi");
function renderMarkdown(md) {
  return wrapCodeBlocks(marked.parse(transformWikilinks(md)).replace(REPO_PATH_TEXT, "$1the repository</a>"))
    // A page's h1 is the shell's display h1 (DESIGN.md "One h1 scale").
    .replace(/<h1(?=[\s>])(?![^>]*\sclass=)/g, '<h1 class="ml-h1-display"')
    .replace(/<table>/g, '<div class="ml-docs-tw"><table>')
    .replace(/<\/table>/g, "</table></div>")
    // A row of related-page links wraps balanced, so it never ends on one stray link.
    .replace(/<p>(Related|See also):/g, '<p class="ml-docs-related">$1:')
    // A short figure in parentheses after a code name ("`POST /api/route/execute` ($0.01)") stays with the name.
    .replace(/<\/code> \(([^()<>\s]{1,10})\)/g, "</code>\u00a0($1)")
    // A run of short phrases joined by " · " in a paragraph or list item is a row of items: each phrase of
    // 40 characters or less is held whole, so the row breaks between its items, never inside one.
    .replace(/<(p|li)([^>]*)>((?:(?!<\/?(?:p|li|pre|ul|ol)\b)[\s\S])*?)<\/\1>/g, (all, tag, attrs, inner) => {
      if (!/ · /.test(inner) || /<(?:pre|code)\b[^>]*>[^<]* · /.test(inner)) return all;
      const parts = inner.split(" · ");
      if (parts.some((x) => /<[^>]*$/.test(x))) return all; // a dot inside a tag's attribute
      // A longer phrase is held as one box that starts its own line and breaks inside only when wider than the line.
      const hold = (x) => `<span class="ml-item${x.split(/<[^>]+>/).join("").trim().length <= 40 ? "" : " ml-item-long"}">${x}</span>`;
      // The first phrase may open with the row's own label ("Related: "), which stays outside the held item.
      const first = parts[0].match(/^([^<:]{1,24}:\s)([\s\S]*)$/);
      // A sentence that ends in a short list ("Spec and tooling: a · b") is prose: a phrase of more than eight words
      // means no item is held, so the sentence fills its lines like any other.
      const words = (x) => x.split(/<[^>]+>/).join(" ").trim().split(/\s+/).length;
      if ([first ? first[2] : parts[0], ...parts.slice(1)].some((x) => words(x) > 8)) return all;
      if (first) parts[0] = first[1] + hold(first[2]); else parts[0] = hold(parts[0]);
      return `<${tag}${attrs}>${[parts[0], ...parts.slice(1).map(hold)].join(" · ")}</${tag}>`;
    });
}

/** Meta description from a page's first real prose paragraph: skips headings,
 * blockquote banners, tables, lists, code, HTML and an owner's trademark
 * notice, then strips markdown. */
// A page whose opening paragraphs have no sentence that fits a snippet gets
// one written for it here (the wiki text stays as it is on GitHub).
const DOC_DESCRIPTIONS = {
  Home: "Agent402 documentation: the payment and trust layer for agentic commerce, with x402 and MPP payments, a signed receipt per call and 500+ tools.",
  "Agentic-Finance": "Agentic Finance is software agents transacting on their own: finding a service, reading its price, paying per request and keeping a receipt.",
  Operations: "How Agent402 is deployed and watched in production: the deploy and heartbeat workflows, the production probes and the hosting setup.",
};

export function docDescription(md, title, slug = "") {
  if (slug && Object.hasOwn(DOC_DESCRIPTIONS, slug)) return DOC_DESCRIPTIONS[slug];
  const paras = String(md).replace(/```[\s\S]*?```/g, "").split(/\n\s*\n/);
  for (const raw of paras) {
    const t = raw.trim();
    if (!t || /^(#|>|\||[-*+] |\d+\. |<|!\[|---|\*\*\*)/.test(t)) continue;
    // An owner's trademark notice is a notice, not what the page is about.
    if (/\b(?:are|is a) (?:registered )?trademarks? of\b/.test(t) && /not affiliated with/.test(t)) continue;
    let text = t
      .replace(/\[\[([^\]|]+)\|[^\]]+\]\]/g, "$1").replace(/\[\[([^\]]+)\]\]/g, "$1")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    for (let prev = ""; prev !== text; ) { prev = text; text = text.replace(/<[^<>]*>/g, ""); }
    text = text.replace(/[<>*_`]+/g, "").replace(/\s+/g, " ").trim();
    // Whole sentences that fit a snippet; a paragraph whose first sentence
    // runs past it gives way to the next one rather than being cut.
    const fit = text.length >= 40 ? sentenceFit(text) : "";
    if (fit.length >= META_DESCRIPTION_MIN) return fit;
  }
  return `Agent402 documentation: ${title}.`;
}

// A page that shows an AGENT_KEY placeholder ends with the shared get-a-wallet
// step (src/get-a-wallet.js): the wiki text stays as GitHub shows it.
const KEY_PLACEHOLDER = /AGENT_KEY(?:=|"?\s*:\s*")0x(?:[A-Z_]{3,}|\.\.\.|<[^>]*>)/;
// A page whose file name is not its title: the API reference, the AgentCore
// page, whose title names the product by its own name with ours first, and the
// Lightning page, whose title says Lightning is bitcoin.
const DOC_TITLES = { "API-Reference": "API Reference Guide", "AWS-Bedrock-AgentCore": "Agent402 with Amazon Bedrock AgentCore", Lightning: "Lightning (bitcoin)" };
// A wiki section between <!-- aws-presence --> and <!-- /aws-presence --> sells
// the AWS Marketplace listing: GitHub shows it, and the site shows it only
// while this server names the listing (src/aws-presence.js), so a server
// without its /aws/start guide never links one.
const AWS_SECTION = /<!-- aws-presence -->[\s\S]*?<!-- \/aws-presence -->\n*/g;
export const docMarkdown = (md, aws = awsPresence()) => (aws ? md : String(md).replace(AWS_SECTION, ""));
// On a self-hosted copy the docs still describe the software, and some
// sentences describe how the hosted service runs it. The page opens by saying
// so, and what names the hosted company as this server's operator is replaced.
const WHO_RUNS = /(\*\*Who runs this\?\*\*\n)[^\n]+/;
const docText = (slug) => {
  const md = docMarkdown(WIKI[slug]);
  const who = operatorIdentity();
  if (who.hosted) return md;
  const note = `> This page documents the open source ${SOFTWARE_NAME} software. What it says about daily paid checks, accepted networks, published revenue, measured figures, policies or support describes the hosted service at agent402.tools; the networks this server accepts are in /.well-known/x402. ${who.sentence}`;
  const own = ownContacts(String(md).replace(WHO_RUNS, (_m, q) => `${q}${who.sentence}${who.contactEmail ? ` Contact: [${who.contactEmail}](mailto:${who.contactEmail}).` : ""}`));
  return /^# .*\n/.test(own) ? own.replace(/^(# .*\n)/, (_m, h) => `${h}\n${note}\n`) : `${note}\n\n${own}`;
};
/** A doc page's markdown copy (/docs/<slug>.md, or /docs/<slug> with an Accept
 *  that prefers text/markdown): the wiki text the page renders, its wiki links
 *  made site links and every site-relative link absolute. Null when the page is not shown. */
export function docMarkdownCopy(baseUrl, requested) {
  const slug = wikiKeyOf(requested);
  const md = slug && docShown(slug) ? docText(slug) : null;
  if (!md) return null;
  const title = DOC_TITLES[slug] || slug.replace(/-/g, " ");
  const body = absoluteSiteLinks(baseUrl, transformWikilinks(md)).trim();
  return `${/^#\s/.test(body) ? "" : `# ${title}\n\n`}${body}\n\nPage: ${baseUrl}/docs/${slug}\n`;
}
/** Markdown link targets that start at the site root, made absolute ("](/x)" -> "](https://host/x)"). */
export const absoluteSiteLinks = (baseUrl, md) => String(md).replace(/\]\(\/(?!\/)/g, `](${baseUrl}/`);

export function docsPage(baseUrl, requested) {
  const slug = wikiKeyOf(requested);
  const md = slug && docShown(slug) ? docText(slug) : null;
  if (!md) return null;
  const title = DOC_TITLES[slug] || slug.replace(/-/g, " ");
  const description = docDescription(md, title, slug);
  return shell(
    baseUrl,
    title,
    description,
    `/docs/${slug}`,
    `${renderMarkdown(md)}${KEY_PLACEHOLDER.test(md) ? `<p>${getWalletHtml()}</p>` : ""}${docPrevNextHtml(slug)}`,
    slug
  );
}

// API reference: where each machine-readable reference lives, how a call is
// made, and the catalog's categories with their tool counts, read from the
// live tool list. Each tool's own description, schema, example and price live
// on its /tools page, in /openapi.json and in /api/pricing; this page points
// there rather than printing the catalog a second time.
// `categories`: { key: { label } } for the categories that have a /tools page.
export function docsApi(baseUrl, catalog, categories = {}) {
  const byCat = new Map();
  for (const t of catalog) {
    const cat = t.category || "uncategorized";
    byCat.set(cat, (byCat.get(cat) || 0) + 1);
  }
  const cats = [...byCat.keys()].sort();
  const refs = [
    ["/openapi.json", "OpenAPI spec of every route: input schema and price per operation."],
    ["/openapi-full.json", "The same spec with every output schema and sample answer (about 6 MB)."],
    ["/api/pricing", "Every route's price and free-tier flag, and the payment rails, as JSON."],
    ["/tools", "The catalog by category, with one page per tool and its live example."],
    ["/llms.txt", "A plain-text overview of the service for language models."],
    ["/api/find?q=<task>", `The best tool for a task, with its input schema and price. ${searchNotice()}`],
    ["/docs/api/explorer", "Try any route in the browser."],
  ];
  const refRows = refs.map(([path, what]) => {
    const href = path.replace(/\?.*$/, path.startsWith("/api/find") ? "?q=extract+a+web+page" : "");
    return `<li><a href="${esc(href)}"><code>${esc(path)}</code></a><span>${esc(what)}</span></li>`;
  }).join("");
  const catRows = cats.map((cat) => {
    const label = categories[cat]?.label;
    const name = label ? `<a href="/tools/category/${esc(cat)}">${esc(label)}</a>` : esc(cat);
    return `<tr><td style="min-width:8em;">${name} <code>${esc(cat)}</code></td><td class="ml-docs-api-n">${byCat.get(cat)}</td></tr>`;
  }).join("");

  const body = `<h1 class="ml-h1-display">API Reference</h1>
<p class="muted">The catalog is served live as machine-readable references; this page points to each one. Call any tool over HTTP, the hosted MCP connector (<code>/mcp</code>) or the <code>agent402-mcp</code> npm server (both on <a href="/docs/MCP-Connector">MCP connector</a>).</p>
<ul class="ml-docs-reflist">${refRows}</ul>
<h2>Categories</h2>
<p class="muted"><b>${catalog.length}</b> tools across <b>${cats.length}</b> categories.</p>
<div class="ml-docs-tw"><table class="ml-docs-api-t"><thead><tr><th>Category and key</th><th style="text-align:right;">Tools</th></tr></thead><tbody>${catRows}</tbody></table></div>`;
  return shell(
    baseUrl,
    "API Reference",
    `Agent402 API reference: ${catalog.length} tools across ${cats.length} categories, described in /openapi.json, /api/pricing and /llms.txt.`,
    "/docs/api",
    body,
    "__api__"
  );
}

export const docsSlugs = () => Object.keys(WIKI).filter(docShown);
/** What /search reads of each docs page that is its own canonical
 *  (src/search-page.js): its path, title, description and headings. */
export const docsSearchEntries = () => docsSlugs()
  .filter((slug) => slug !== "Home" && !Object.hasOwn(DOCS_SITE_ROUTES, slug))
  .map((slug) => {
    const title = DOC_TITLES[slug] || slug.replace(/-/g, " ");
    return { path: `/docs/${slug}`, title, description: docDescription(WIKI[slug], title, slug), headings: (String(WIKI[slug]).match(/^#{1,3} .+$/gm) || []).join(" ") };
  });
