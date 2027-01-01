import { RAILS_AMP, RAILS_OS, RAILS, railHasPage, railKey, liveRails, onOwnRails } from "./rails.js";
import { newsletterOn, newsletterFormHtml, newsletterScript, NEWSLETTER_CSS } from "./newsletter-form.js";
import { BEARER_PAGE_PATH, beaconRefusedPath } from "./bearer-paths.js";
import { metaTitle, metaDescription } from "./seo-meta.js";
import { ogSectionFor } from "./og-cards.js";
import { REPO_URL, runningSourceUrl } from "./repo-link.js";
import { GUIDE_SITE, GUIDE_SITE_NAME, guideText } from "./ask402-links.js";
import { siteOrgLd, siteOrgId, mppOffered } from "./site-org.js";
import { bundledDocsShown, operatorIdentity, isHostedService, HOSTED_ORIGIN, SOFTWARE_NAME } from "./operator-identity.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { brandMarkSvg, FAVICON_VERSION } from "./brand-mark.js";
import { ownSiteName, brandedTitle, plainMarkInline } from "./site-brand.js";
import { WELL_KNOWN_SEARCH_PATH, SEARCH_ADVERTISED_METHODS } from "./well-known-search-path.js";
import { lowerSameLength } from "./text-fold.js";
import { creditsSalesEnabled, creditsPayShort } from "./credits-sales.js";
import { awsPresence } from "./aws-presence.js";
import { sellerAdsForSale, SELLER_ADS_PATH, SELLER_AD_MANAGE_PATH } from "./sponsored-switch.js";
import { requestBoardOn, BOARD_PAGE_PATH } from "./request-board-switch.js";
import { BOARD_NAV_LABEL, BOARD_NAV_NOTE } from "./request-board-copy.js";
import { AWS_MARK_NOTICE } from "./mark-notices.js";
import { moveStyleAttributes, styleRulesCss } from "./style-attributes.js";
import { STYLE_OPEN } from "./style-hash.js";
import { cdnRumToken } from "./cdn-rum.js";
import { htmlTagReader, textOutsideTags, textPartsOutsideTags, trailingArrow } from "./html-tags.js";
// The path of the request a page is being rendered for. A page's canonical is
// its SECTION (/reports for a paid report at /r/<id>), so analytics decisions
// that depend on the URL being a bearer link read this instead (server.js runs
// every request inside it).
export const renderPathStore = new AsyncLocalStorage();
// Machine Ledger design system — shared chrome for the Agent402 marketing site.
// Exports the nav, a compact footer, design-token CSS, and a ledgerShell()
// wrapper that composes a full HTML page.
//
// Pages import ledgerShell() and ledgerFooterCompact(), then pass their
// body HTML to get a complete document with SEO metadata and shared chrome.

/** HTML-escapes & < > " and ' (null and undefined render empty). */
export function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** A count with US thousands separators (missing reads as 0). */
export function fmtNum(n) { return Number(n || 0).toLocaleString("en-US"); }

/** An external, untrusted URL as an href: only http(s) becomes a link (escaped);
 *  any other scheme (javascript:, data:) renders inert as "#". */
export function safeHref(u) { return /^https?:\/\//i.test(String(u || "")) ? esc(u) : "#"; }

// Safely embeds a JSON-serializable value into a page for a same-origin
// external script to read (the CSP-hardening replacement for baking
// per-request server data directly into inline JS text - see the 2026-08-16
// migration). MUST escape every "<" in the JSON output: JSON.stringify never
// escapes it, so a string field containing the literal text "</script>"
// (however that got in there - a crawled seller's tool description is
// exactly this kind of untrusted field) would prematurely close the tag and
// let whatever follows execute as HTML/script, a well-known JSON-in-HTML
// pitfall. < is valid inside a JSON string and round-trips through
// JSON.parse to the same "<" character, so this is lossless, not just safe.
// id must be a simple token (enforced) - it becomes a literal attribute
// value, never interpolated from anything that could carry a quote.
const SAFE_ISLAND_ID = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
// Our own scripts under /js/ carry the build as a version, so the server can
// cache that exact URL for a year (src/server.js) while a deploy, which
// changes the version, still reaches every browser at once.
export const ASSET_VERSION = (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || "").slice(0, 7) || Date.now().toString(36);
export function jsSrc(file) { return `/js/${file}?v=${ASSET_VERSION}`; }

export function jsonScriptTag(id, value) {
  if (!SAFE_ISLAND_ID.test(id)) throw new Error(`jsonScriptTag: unsafe id "${id}"`);
  const json = JSON.stringify(value).replace(/</g, "\\u003c");
  return `<script type="application/json" id="${id}">${json}</script>`;
}

// Official GitHub mark (the "Octocat" silhouette) - fill:currentColor so it
// tracks the surrounding text color (var(--muted), hover states) exactly
// like the plain-text "github" link it replaces used to, with no separate
// color rule needed.
const X_ICON_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>`;
const GITHUB_ICON_SVG = `<svg width="19" height="19" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>`;

// ---------------------------------------------------------------------------
// Head links: Google Fonts + favicons
// Browsers cache favicons in a separate, long-lived store keyed by URL - bump
// the ?v= literal whenever the logo art changes or old marks linger for weeks.
// ---------------------------------------------------------------------------

// Preloads name only the faces the first screen of every page sets: body 400,
// the 500 of the nav and buttons, the mono of labels and the display serif.
// The heavier heading weights load when a heading asks for them (swap), so
// they do not compete with the stylesheet and the first image for priority.
export const LEDGER_HEAD = `<link rel="preload" href="/fonts/geist-400-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/geist-500-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/geist-mono-400-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/instrument-serif-400-latin.woff2" as="font" type="font/woff2" crossorigin media="(min-width: 641px)">
${STYLE_OPEN}
@font-face{font-family:'Geist';font-style:normal;font-weight:300;font-display:swap;src:url(/fonts/geist-300-latin.woff2) format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Geist';font-style:normal;font-weight:300;font-display:swap;src:url(/fonts/geist-300-latin-ext.woff2) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
@font-face{font-family:'Geist';font-style:normal;font-weight:400;font-display:swap;src:url(/fonts/geist-400-latin.woff2) format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Geist';font-style:normal;font-weight:400;font-display:swap;src:url(/fonts/geist-400-latin-ext.woff2) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
@font-face{font-family:'Geist';font-style:normal;font-weight:500;font-display:swap;src:url(/fonts/geist-500-latin.woff2) format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Geist';font-style:normal;font-weight:500;font-display:swap;src:url(/fonts/geist-500-latin-ext.woff2) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
@font-face{font-family:'Geist';font-style:normal;font-weight:600;font-display:swap;src:url(/fonts/geist-600-latin.woff2) format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Geist';font-style:normal;font-weight:600;font-display:swap;src:url(/fonts/geist-600-latin-ext.woff2) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
@font-face{font-family:'Geist';font-style:normal;font-weight:700;font-display:swap;src:url(/fonts/geist-700-latin.woff2) format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Geist';font-style:normal;font-weight:700;font-display:swap;src:url(/fonts/geist-700-latin-ext.woff2) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
@font-face{font-family:'Geist Mono';font-style:normal;font-weight:400;font-display:swap;src:url(/fonts/geist-mono-400-latin.woff2) format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Geist Mono';font-style:normal;font-weight:400;font-display:swap;src:url(/fonts/geist-mono-400-latin-ext.woff2) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
@font-face{font-family:'Geist Mono';font-style:normal;font-weight:500;font-display:swap;src:url(/fonts/geist-mono-500-latin.woff2) format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Geist Mono';font-style:normal;font-weight:500;font-display:swap;src:url(/fonts/geist-mono-500-latin-ext.woff2) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
@font-face{font-family:'Geist Mono';font-style:normal;font-weight:700;font-display:swap;src:url(/fonts/geist-mono-700-latin.woff2) format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Geist Mono';font-style:normal;font-weight:700;font-display:swap;src:url(/fonts/geist-mono-700-latin-ext.woff2) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
/* Metric-matched fallback faces (fontaine/capsize method, computed from the
   Geist / Geist Mono TTF metrics - upm 1000, ascent 1005, descent 295,
   xAvgCharWidth 567 / 600 - vs Arial / Courier New): the fallback occupies
   the SAME box as the web font, so the swap never reflows (CLS ~0) and the
   brand font shows the moment it loads. Overrides apply to whichever local()
   resolves, so vertical metrics stay matched even on Arial-less systems. */
@font-face{font-family:'Instrument Serif';font-style:normal;font-weight:400;font-display:swap;src:url(/fonts/instrument-serif-400-latin.woff2) format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Instrument Serif';font-style:normal;font-weight:400;font-display:swap;src:url(/fonts/instrument-serif-400-latin-ext.woff2) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C4,U+2113,U+2C60-2C7F,U+A720-A7FF}
/* Instrument Serif fallback: Georgia scaled to the same advance width and
   vertical box (measured in Chromium from the woff2 against Georgia), so the
   display headline does not reflow when the web font swaps in. */
@font-face{font-family:'Instrument Serif Fallback';src:local('Georgia'),local('Times New Roman');size-adjust:75.6255%;ascent-override:130.9092%;descent-override:40.9902%;line-gap-override:0%}
@font-face{font-family:'Geist Fallback';font-weight:100 500;src:local('Arial'),local('Roboto'),local('Helvetica Neue');size-adjust:102.4523%;ascent-override:98.0945%;descent-override:28.7939%;line-gap-override:0%}
@font-face{font-family:'Geist Fallback';font-weight:600;src:local('Arial'),local('Roboto'),local('Helvetica Neue');size-adjust:107.3817%;ascent-override:93.5914%;descent-override:27.4721%;line-gap-override:0%}@font-face{font-family:'Geist Fallback';font-weight:700;src:local('Arial'),local('Roboto'),local('Helvetica Neue');size-adjust:107.3817%;ascent-override:93.5914%;descent-override:27.4721%;line-gap-override:0%}
@font-face{font-family:'Geist Mono Fallback';src:local('Courier New'),local('Courier'),local('Roboto Mono');size-adjust:99.9837%;ascent-override:100.5164%;descent-override:29.5048%;line-gap-override:0%}
</style>
<link rel="icon" type="image/svg+xml" href="/favicon.svg?v=${FAVICON_VERSION}">
<link rel="icon" type="image/png" sizes="512x512" href="/favicon.png?v=${FAVICON_VERSION}">
<link rel="shortcut icon" href="/favicon.ico?v=${FAVICON_VERSION}">
<link rel="apple-touch-icon" href="/logo.png?v=3">
<link rel="manifest" href="/manifest.webmanifest">`;

// ---------------------------------------------------------------------------
// Design-token CSS + base reset + keyframes + shared chrome styles
// ---------------------------------------------------------------------------

/**
 * A row of tags joined by a middle dot that wraps between tags (`sel` is a
 * flex-wrap row of spans). Every tag carries its dot in a left padding as wide
 * as the dot and its two gaps, pulled back by the same margin, and the row
 * clips what lies left of it: the dot of a tag that starts a row falls outside
 * and is not drawn, so no row begins with its separator, and no width changes
 * when a tag moves to the next row. `pad` is the gap each side of the dot.
 *
 * `{ balance: true }` lays the tags out as whole inline blocks in a balanced
 * line box instead of a flex row, so a row that wraps splits into even lines
 * and never leaves one tag alone under the others (DESIGN.md "No stray item");
 * the right margin keeps the dot's width between tags. A row whose own style
 * sets its display (a flex row with its own gap) keeps the flex spacing; the
 * shell moves a style attribute to data-style (src/style-attributes.js), so
 * the rule reads both.
 */
export function sepRowCss(sel, pad = 10, { balance = false } = {}) {
  const w = `calc(${pad * 2}px + 1ch)`;
  if (!balance) return `${sel}{column-gap:${w};clip-path:inset(-6px)}${sel}>span{position:relative;margin-left:calc(-1 * ${w});padding-left:${w}}${sel}>span::before{content:"·";position:absolute;left:0;top:0;bottom:0;width:${w};display:flex;align-items:center;justify-content:center}`;
  // A row that sets its own display inline (a flex row with its own gap) keeps the flex spacing: no right margin there.
  return `${sel}{display:block;text-wrap:balance;column-gap:${w};clip-path:inset(-6px)}${sel}>span{display:inline-block;position:relative;margin-left:calc(-1 * ${w});padding-left:${w}}${sel}:not([style*="display"], [data-style*="display"])>span{margin-right:${w}}${sel}>span:last-child{margin-right:0}${sel}>span::before{content:"·";position:absolute;left:0;top:0;bottom:0;width:${w};display:flex;align-items:center;justify-content:center}`;
}

/** --- card grid (DESIGN.md "Cards"): the one component for a row of cards ---
   .ml-grid lays its cards three to a row from 1200px (.ml-grid-2 two, .ml-grid-4 four), two to a row from
   640px (.ml-grid-wide from 1024px) and one on a phone. A last card left alone on its row takes the whole row, so no card stands beside
   empty cells. .ml-card is the card: one surface, its parts in a column, its last part (a link row, an
   action, a foot) on the card's floor, so the cards of a row end level.
 *  Exported so the wrap check lays a grid of every card count out with it (scripts/test-wrap-quality.js). */
export const CARD_GRID_CSS = `
.ml-grid { display:grid; grid-template-columns:minmax(0,1fr); gap:var(--sp-4); margin:0; padding:0; list-style:none; align-items:stretch; }
.ml-grid > * { min-width:0; }
/* .ml-grid-start: cards whose last part follows their text (a prompt, a code block) keep their own height, so none ends on an empty band. */
.ml-grid.ml-grid-start { align-items:start; }
@media (min-width:640px) {
  .ml-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .ml-grid > :last-child:nth-child(odd) { grid-column:1 / -1; }
}
/* .ml-grid-wide: cards that hold wide content (a table of routes, a code block) keep one column until 1024px. */
@media (min-width:640px) and (max-width:1023px) {
  .ml-grid.ml-grid-wide { grid-template-columns:minmax(0,1fr); }
  .ml-grid.ml-grid-wide > :last-child { grid-column:auto; }
}
@media (min-width:1200px) {
  .ml-grid:not(.ml-grid-2) > :last-child { grid-column:auto; }
  .ml-grid:not(.ml-grid-2):not(.ml-grid-4) { grid-template-columns:repeat(3,minmax(0,1fr)); }
  .ml-grid:not(.ml-grid-2):not(.ml-grid-4) > :last-child:nth-child(3n+1) { grid-column:1 / -1; }
  .ml-grid.ml-grid-4 { grid-template-columns:repeat(4,minmax(0,1fr)); }
  .ml-grid.ml-grid-4 > :last-child:nth-child(4n+1) { grid-column:1 / -1; }
  /* A grid of fewer cards than its columns takes as many columns as it has cards, so it spans its column. */
  .ml-grid:not(.ml-grid-2):has(> :last-child:nth-child(2)) { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .ml-grid.ml-grid-4:has(> :last-child:nth-child(3)) { grid-template-columns:repeat(3,minmax(0,1fr)); }
}
.ml-card { display:flex; flex-direction:column; gap:var(--sp-2); padding:var(--sp-4h) var(--sp-5); background:var(--card); border:1px solid var(--hairline); border-radius:var(--radius); color:var(--ink); min-width:0; overflow-wrap:break-word; text-decoration:none; }
.ml-card > * { margin:0; }
.ml-card > :is(h2, h3, h4) { font-size:var(--fs-lg); font-weight:700; line-height:1.3; letter-spacing:-.01em; text-wrap:balance; }
.ml-card .ml-name-q { display:inline-block; }
.ml-card > p { font-size:var(--fs-sm); line-height:1.55; color:var(--muted); max-width:none; }
.ml-card > .ml-card-foot { margin-top:auto; padding-top:var(--sp-2); }
a.ml-card:hover { border-color:var(--control); }
a.ml-card:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
`;

export const LEDGER_CSS = `
/* <small> takes a step of the scale, not the browser's relative "smaller". */
small{font-size:var(--fs-sm)}
/* A heading that exists for structure rather than for the eye. A screen reader
   announces heading LEVEL as structure, so h1 straight to h3 tells a listener
   there is a section title they have missed. Where a visual design genuinely
   has no title, this supplies one without changing the page for anyone else. */
.sr-section,.ml-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
/* Hard stop on page-level horizontal scroll: no content should ever push the
   document sideways on a phone. Both the root and the body use overflow-x:
   clip (never hidden, auto or scroll): any of those on html or body turns that
   element into a scroll container, and every position: sticky element inside
   (the top nav, the docs TOC) then anchors to it instead of the viewport and
   scrolls away with the page. scripts/test-sticky-chrome.js measures this.
   Wide data tables get their own internal scroll below; everything else is
   made to wrap/fit at mobile widths in the media queries. */
html { overflow-x: clip; }
/* TWO themes, light is the DEFAULT (2026-08-22, second pass): the light "milled"
   palette sits directly on bare :root so the first paint is already light - no
   flash, no pre-paint inline script (CSP forbids inline scripts anyway). The
   obsidian dark palette is an override under :root[data-theme="dark"], set by /js/theme-init.js
   (synchronous in <head>) BEFORE body paints, from the stored choice or, with
   none stored, the OS dark preference, and toggled by the .ml-theme-toggle
   button. No CSS media query decides the theme, so the toggle always wins.
   Every page-level class that needs a theme-specific surface (milled card,
   obsidian panel, primary button, nav, brand mark) goes through the
   tokens below - never a hardcoded hex - so both themes render every page. */
:root[data-theme="dark"] {
  --accent: #34A877;
  --accent-lit: #9EF0B0;
  --on-accent: #0B0C0E;
  --paper: #0B0C0E;
  --card: #141619;
  --card-zebra: #1A1D21;
  --footer-bg: #0E1012;
  --ink: #E9EAEC;
  --ink-panel: #F3F4F5;
  --muted: #B3B9C0;
  /* --faint at 10-13px in shared chrome must clear WCAG AA 4.5:1 against
     --paper, --card, --card-zebra and --footer-bg (test-faint-contrast
     computes it from the FIRST :root block = this default theme). */
  --faint: #8B929A;
  --hairline: #24282C;
  --dash: #353B41;
  /* --control bounds a form field, a select and an outlined button: 3:1 or
     more against --paper, --card, --card-zebra and --footer-bg (WCAG 1.4.11),
     computed in scripts/test-design-tokens.js. --dash stays for rules. */
  --control: #6A727B;
  --panel-rule: #2C3136;
  --panel-rule-2: #3A4148;
  --panel: #16191D;
  --on-panel: #E9EAEC;
  --on-panel-soft: #C9CED3;
  --on-panel-dim: #9AA1A9;
  --on-panel-muted: #B3B9C0;
  --on-panel-faint: #868D95;
  --on-panel-bad: #FF8A7A;
  --on-panel-warn: #E0A040;
  --on-panel-violet: #A78BFA;
  --on-accent-lit: #0B0C0E;
  --ok: #6FCF97;
  --warn: #E0A040;
  --bad: #FF8A7A;
  --nav-bg: rgba(11,12,14,.82);
  --btn-bg: linear-gradient(180deg,#F6F7F8,#D9DDE1);
  --btn-fg: #0B0C0E;
  --btn-shadow: inset 0 1px 0 #fff,0 8px 20px rgba(0,0,0,.35);
  --brand-mark: linear-gradient(145deg,#F6F7F8,#C9CED3);
  --milled-bg: linear-gradient(160deg,#1C2024 0%,#121417 70%,#16191D 100%);
  --milled-border: rgba(255,255,255,.10);
  --obsidian-bg: linear-gradient(160deg,#1F2328,#121417);
  --obsidian-border: rgba(255,255,255,.10);
  --card-inset: rgba(255,255,255,.04);
  --chip-bg: rgba(255,255,255,.04);
  --t-bg: #0A0E14;
  --t-panel: #0F141C;
  --t-panel-2: #141B24;
  --t-rule: #1E2733;
  --t-rule-2: #2A3542;
  --t-ink: #DCE4EE;
  --t-ink-dim: #8A97A8;
  --t-ink-faint: #7C8AA0;
  --t-cyan: #4FD1D9;
  --t-violet: #A78BFA;
  --t-up: #6EE7A8;
  --t-down: #FF8A7A;
  --t-warn: #F5C97B;
  --t-sel: rgba(79,209,217,.14);
  --t-sel-edge: #4FD1D9;
  --t-grid: rgba(220,228,238,.05);
  --shadow-lg: 0 18px 40px rgba(0,0,0,.35);
}
:root { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }
:root {
  /* Theme-independent tokens (type, scale, radius, elevation shape): declared
     once on the default root. DESIGN.md at the repo root is the contract for
     every value here; scripts/test-design-tokens.js keeps page modules on it.
     Type scale: five text steps (11-15), six display steps (17-72), one
     decorative watermark. A page never invents a size between two steps. */
  --font-body: 'Geist', 'Geist Fallback', system-ui, sans-serif;
  --font-mono: 'Geist Mono', 'Geist Mono Fallback', monospace;
  --font-display: 'Instrument Serif', 'Instrument Serif Fallback', Georgia, 'Times New Roman', serif;
  --fs-2xs: 11px;
  --fs-xs: 12px;
  --fs-sm: 13px;
  --fs-md: 14px;
  --fs-base: 15px;
  /* Running text on long-form pages (docs, guides, blog, legal). UI text stays --fs-base. */
  --fs-prose: 16px;
  --fs-lg: 17px;
  --fs-xl: 22px;
  --fs-2xl: 28px;
  --fs-3xl: 38px;
  --fs-4xl: 48px;
  --fs-5xl: 58px;
  --fs-hero: 72px;
  --fs-code-inline: .88em;
  /* Radius stance: every surface and control is 4px; the pill belongs to the
     primary (money) button alone; 50% only draws a dot. */
  --radius: 4px;
  --radius-pill: 999px;
  /* Spacing (DESIGN.md "spacing"): the steps in use, named. A page module's
     padding, margin and gap read these; 14, 18 and 22 stay for dense UI. */
  --sp-0h: 2px;
  --sp-1: 4px;
  --sp-2: 8px;
  --sp-3: 12px;
  --sp-3h: 14px;
  --sp-4: 16px;
  --sp-4h: 18px;
  --sp-5: 22px;
  --sp-6: 30px;
  --sp-7: 40px;
  --sp-8: 56px;
  --sp-9: 80px;
  /* Layout and rhythm: the container, its gutter (16px on a phone), the prose
     measure, the gap between sections, and a page head's steps (nav to trail,
     trail to h1, h1 to lede, lede to the first section). */
  --container: 1180px;
  --gutter: var(--sp-6);
  /* Prose takes its section's full width: the measure is the container's content width, so text ends where the cards and tables do. */
  --measure: 70rem;
  --section-gap: var(--sp-8);
  --head-top: var(--sp-5);
  --crumb-gap: var(--sp-4);
  --h1-gap: var(--sp-4);
  --head-bottom: var(--sp-7);
  /* A touch target and a control's height. */
  --tap-min: 44px;
  --ctl-h: 44px;
  /* Motion (DESIGN.md "Motion"): UI moves take 200 to 400 ms, an exit takes
     70% of its entrance, and a staggered group of up to six starts inside
     500 ms. The loops (a live dot, a spinner, a figure's beat) run at their
     own steady pace. Under prefers-reduced-motion every one of these is 0ms,
     so a page on the tokens goes still with no rule of its own. */
  --dur-fast: 200ms;
  --dur-base: 300ms;
  --dur-slow: 400ms;
  --dur-fast-exit: 140ms;
  --dur-base-exit: 210ms;
  --dur-slow-exit: 280ms;
  --stagger: 60ms;
  --dur-spin: 800ms;
  --dur-pulse: 1800ms;
  --dur-beat: 1000ms;
  --ease-out: cubic-bezier(.22,.61,.36,1);
  --ease-in: cubic-bezier(.55,0,1,.45);
  --ease-in-out: cubic-bezier(.65,0,.35,1);
  --accent: #0F5E43;
  --accent-lit: #9EF0B0;
  --on-accent: #FFFFFF;
  --paper: #F3F4F5;
  --card: #FFFFFF;
  --card-zebra: #EDEFF1;
  --footer-bg: #E8EAEC;
  --ink: #111315;
  --ink-panel: #0C0D0F;
  --muted: #3A3F45;
  --faint: #626970;
  --hairline: #D9DDE1;
  --dash: #C3C9CF;
  --control: #7F868E;
  --panel-rule: #24282C;
  --panel-rule-2: #353B41;
  --panel: #0C0D0F;
  --on-panel: #E9EAEC;
  --on-panel-soft: #C9CED3;
  --on-panel-dim: #9AA1A9;
  --on-panel-muted: #B3B9C0;
  --on-panel-faint: #868D95;
  --on-panel-bad: #FF8A7A;
  --on-panel-warn: #E0A040;
  --on-panel-violet: #A78BFA;
  --on-accent-lit: #0B0C0E;
  --ok: #23774F;
  --warn: #8A5A12;
  --bad: #B4402F;
  --nav-bg: rgba(243,244,245,.86);
  --btn-bg: linear-gradient(180deg,#2A2D31,#111315);
  --btn-fg: #FFFFFF;
  --btn-shadow: inset 0 1px 0 rgba(255,255,255,.14),0 10px 24px rgba(0,0,0,.18);
  --brand-mark: linear-gradient(145deg,#2A2D31,#0B0C0D);
  --milled-bg: linear-gradient(160deg,#F9FAFB 0%,#E3E6E9 70%,#EEF0F2 100%);
  --milled-border: rgba(17,19,21,.12);
  --obsidian-bg: linear-gradient(160deg,#1A1D20,#0C0D0F);
  --obsidian-border: rgba(255,255,255,.08);
  --card-inset: #FFFFFF;
  --chip-bg: rgba(255,255,255,.55);
  /* --- Terminal surfaces (market pages) -------------------------------
     A dense data surface needs its own scale: the page palette above is
     built for prose at 15-21px, and reusing it at 11-12px in a grid gives
     rules that vanish and dim text that fails contrast. These are scoped by
     name (--t-*) rather than by selector so the theme parity gate covers
     them like any other token, and so a terminal panel dropped on any page
     inherits the right theme with no extra wiring.

     Palette: "Deepwater". The two terminal cliches are amber-on-black and
     phosphor-green-on-black - both warm-or-green monochromes on pure black.
     This is neither: a cool, low-chroma blue-slate base (pure black halates
     on OLED and is not what a real desk uses) with a cyan primary and a
     violet for live/attention. Direction is mint and coral rather than
     green and red, which stays legible under deuteranopia and is far less
     garish at this density. Every value below clears WCAG AA 4.5:1 against
     every surface it is composited on, in BOTH themes - measured, and
     pinned by scripts/test-terminal-tokens.js, because density is exactly
     where contrast normally gets given away. */
  --t-bg: #EEF2F6;
  --t-panel: #FFFFFF;
  --t-panel-2: #F5F8FB;
  --t-rule: #D4DDE6;
  --t-rule-2: #BCC8D4;
  --t-ink: #0E1721;
  --t-ink-dim: #46566A;
  --t-ink-faint: #5A6B7F;
  --t-cyan: #0E6F78;
  --t-violet: #5B3FBF;
  --t-up: #0F7A54;
  --t-down: #B4402F;
  --t-warn: #8A5A12;
  --t-sel: rgba(14,111,120,.10);
  --t-sel-edge: #0E6F78;
  --t-grid: rgba(14,23,33,.05);
  --shadow-lg: 0 18px 40px rgba(17,19,21,.10);
  color-scheme: light;
}

body { transition: background-color var(--dur-fast) ease, color var(--dur-fast) ease; }
@media (max-width: 600px) {
  :root { --gutter: var(--sp-4); --section-gap: var(--sp-7); --head-top: var(--sp-3); --head-bottom: var(--sp-6); }
}
@media (prefers-reduced-motion: reduce) {
  :root { --dur-fast: 0ms; --dur-base: 0ms; --dur-slow: 0ms; --dur-fast-exit: 0ms; --dur-base-exit: 0ms; --dur-slow-exit: 0ms; --stagger: 0ms; --dur-spin: 0ms; --dur-pulse: 0ms; --dur-beat: 0ms; }
  html { scroll-behavior: auto !important; }
}
/* --- mobile hamburger menu (the hover nav dropdowns don't work on touch, and
   the inline links get squeezed to zero on a phone - so ≤880px collapses the
   whole nav into a tap menu) --- */
.ml-burger { display:none; align-items:center; justify-content:center; width:38px; height:34px; padding:0; border:1px solid var(--control); border-radius:var(--radius); background:var(--card); color:var(--ink); cursor:pointer; }
.ml-burger .ml-burger-close { display:none; }
.ml-theme-toggle { display:inline-flex; align-items:center; justify-content:center; width:36px; height:34px; padding:0; border:1px solid var(--control); border-radius:var(--radius); background:var(--card); color:var(--ink); cursor:pointer; }
.ml-theme-toggle .ml-moon { display:none; } :root[data-theme="dark"] .ml-theme-toggle .ml-moon { display:inline; } :root[data-theme="dark"] .ml-theme-toggle .ml-sun { display:none; }
.ml-mobile-menu { display:none; border-top:1px solid var(--hairline); background:var(--paper); max-height:calc(100vh - 62px); overflow-y:auto; overscroll-behavior:contain; -webkit-overflow-scrolling:touch; }
/* The tap menu's rows: one header word per row, a dropdown word as a
   collapsible group (<details>) whose rows sit indented under it. Every row and
   group heading is at least 44px tall (a touch target). */
.ml-mm-group { display:flex; flex-direction:column; }
.ml-mm-link { display:flex; align-items:center; min-height:var(--tap-min); box-sizing:border-box; padding:var(--sp-2) var(--sp-4h) var(--sp-2) var(--sp-6); font-family:var(--font-body); font-size:var(--fs-base); color:var(--ink); text-decoration:none; border-bottom:1px solid var(--hairline); }
.ml-mm-link.ml-mm-top { padding-left:var(--sp-4h); font-weight:600; }
.ml-mm-h { display:flex; align-items:center; justify-content:space-between; min-height:var(--tap-min); box-sizing:border-box; padding:var(--sp-2) var(--sp-4h); font-family:var(--font-body); font-size:var(--fs-base); font-weight:600; color:var(--ink); cursor:pointer; list-style:none; border-bottom:1px solid var(--hairline); }
.ml-mm-h::-webkit-details-marker { display:none; }
.ml-mm-h::after { content:"\\25BE"; color:var(--faint); transition:transform var(--dur-fast) var(--ease-out); }
.ml-mm-d[open] > .ml-mm-h::after { transform:rotate(180deg); }
.ml-mm-sub { padding:var(--sp-3) var(--sp-4h) var(--sp-1) var(--sp-6); font-family:var(--font-mono); font-size:var(--fs-2xs); letter-spacing:.12em; text-transform:uppercase; color:var(--faint); }
.ml-mm-plain { border-top:1px solid var(--hairline); }
.ml-mm-link:hover, .ml-mm-link:active, .ml-mm-h:hover { background:var(--card-zebra); }
.ml-ext { color:var(--faint); font-weight:400; }
/* The arrow the shell puts after a body link that leaves the site (markExternalLinks): the link's own color. */
.ml-out { font-weight:400; text-decoration:none; display:inline; }
/* One left edge (DESIGN.md "Layout"): a page column narrower than the 1180px
   container keeps its reading width but starts where the container's content
   does, under the brand mark; on a phone it takes the 16px gutter. */
.ml-col { margin-left:max(0px, calc((100% - var(--container)) / 2)) !important; margin-right:auto !important; }
@media (min-width: 1181px) { .ml-col { padding-left:var(--gutter) !important; } }
/* The page columns that used to set these inline. */
.ml-col-980 { max-width:1180px;padding:var(--sp-8) var(--sp-6) var(--sp-8); }
/* The Related list that closes a page (src/related-links.js): classes, so a
   page that gains it after the shell is built carries no style attribute. */
.ml-related { max-width:var(--container);padding:0 var(--gutter) var(--sp-7); }
.ml-related h2 { font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.01em;margin:0 0 var(--sp-3); }
.ml-related ul { list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:var(--sp-2);font-size:var(--fs-md);line-height:1.6; }
.ml-related a { color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent); }
.ml-col-1100 { max-width:1180px;padding:var(--sp-8) var(--sp-6); }
.ml-col-1080 { max-width:1180px;padding:var(--sp-7) var(--gutter); }
.ml-col-1000 { max-width:1180px;padding:var(--sp-8) var(--sp-6) var(--sp-8); }
/* Section tabs (sectionTabs): one strip under the header, 44px tabs, the current
   tab underlined in the accent; on a phone it scrolls sideways in place. Above
   a phone the tabs wrap to a second row instead, so every tab stays in view. */
.ml-tabs { border-bottom:1px solid var(--hairline); background:var(--footer-bg); }
.ml-tabs-in { max-width:var(--container); margin:0 auto; padding:0 var(--gutter); display:flex; overflow-x:auto; scrollbar-width:none; }
.ml-tabs-in::-webkit-scrollbar { display:none; }
.ml-tabs a { display:flex; align-items:center; min-height:var(--tap-min); box-sizing:border-box; padding:0 var(--sp-4); font-family:var(--font-body); font-size:var(--fs-sm); font-weight:500; color:var(--muted); text-decoration:none; border-bottom:2px solid transparent; white-space:nowrap; flex:none; }
.ml-tabs a:first-child { padding-left:0; }
/* Wrapped rows start on one line: each tab keeps its padding and the row gives it back. */
@media (min-width:601px){ .ml-tabs-in { flex-wrap:wrap; overflow-x:visible; padding-left:calc(var(--gutter) - var(--sp-4)); } .ml-tabs a:first-child { padding-left:var(--sp-4); } }
.ml-tabs a:hover { color:var(--ink); }
.ml-tabs a[aria-current] { color:var(--ink); border-bottom-color:var(--accent); }

/* The header's primary action sits in the bar down to 600px, then first in the
   tap menu, so exactly one copy shows at any width. */
.ml-mm-cta { display:none; padding:var(--sp-3h) var(--sp-4h); border-bottom:1px solid var(--hairline); }
@media (max-width:600px){ .ml-nav-cta { display:none !important; } .ml-mm-cta { display:block; } .ml-mm-cta .btn { width:100%; min-height:var(--tap-min); } }
.ml-mm-active { color:var(--accent); font-weight:700; }
/* Two-stage collapse (Aug 2026 revamp): the link row + github hide first at
   1100px and the burger takes over; the CTA button keeps its own slot next to
   the burger until 900px, then folds into the burger menu too (as its first
   row - see mobileMenuHtml). One shared breakpoint value for both stages
   would either crowd the CTA out too early on a mid-size tablet or leave it
   overlapping the burger too late - kept as two literals, both cited here so
   they can't drift apart if one is edited without the other. */
@media (max-width:1100px){
  .ml-nav-links { display:none !important; }
  .ml-burger { display:inline-flex; }
  html.ml-menu-open .ml-mobile-menu { display:block; }
  /* The page under an open menu holds still (site-chrome.js closes the menu on Escape and on a tap outside it).
     The lock is on the root: html's overflow-x:clip keeps a body overflow from reaching the viewport, and a
     hidden body would only become a scroll box of its own while the viewport still scrolled under a wheel or
     a touch. Locking the root keeps the scroll position, so closing the menu leaves the reader where they were.
     A backdrop covers the viewport under the bar (the nav sits above it at z-index 50); a tap on it lands on
     the body, outside the menu, and closes it. */
  html.ml-menu-open { overflow:hidden; }
  html.ml-menu-open body::after { content:""; position:fixed; top:0; right:0; bottom:0; left:0; z-index:49; background:color-mix(in srgb, var(--panel) 45%, transparent); }
  html.ml-menu-open .ml-burger-open { display:none; }
  html.ml-menu-open .ml-burger-close { display:inline; }
}
@media (max-width:900px){
}
@media (min-width:1101px){ .ml-mobile-menu { display:none !important; } }
/* The desktop bar holds every word (Decide, and Credits while credits are on sale, included), the theme
   toggle and the primary action on one row, with room to spare under wider fallback fonts: 16px between
   words at full width (the inline style), 10px from 1101px up to where the container's full width is free
   (at 1101px a Linux runner's text measured 4px over the container with 12px). */
/* The narrowest desktop band: Live keeps its place in the bar, drawn without its off-site arrow and with a closer dot, so the words keep room before the toggle on any platform's text. */
@media (min-width:1101px) and (max-width:1240px){ .ml-nav-in { gap:var(--sp-3) !important; } .ml-nav-links { gap:var(--sp-2) !important; } .ml-nav-links .ml-nav-live { gap:var(--sp-1); } .ml-nav-live .ml-ext { display:none; } }
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { background: var(--paper); font-family: var(--font-body); color: var(--ink); -webkit-font-smoothing: antialiased; }
/* Line breaks (DESIGN.md "Wrap"): prose fills its line. A word moves down only when it does not fit, so no line
   stops short beside empty space; site-chrome.js holds a lone last word to the word before it and changes nothing
   else. Page titles and short labels balance, so a two-line title splits evenly. */
p, li, dd, blockquote, figcaption, td, .lead, .tp-lead, .ml-lead { text-wrap: wrap; }
h1 { text-wrap: balance; }
/* No heading draws at line height normal (DESIGN.md "One h1 scale"): a heading a module leaves unset takes 1.25. */
h1, h2, h3, h4 { line-height: 1.25; }
body { text-wrap-style: auto; }
h1, th, button, .btn, [class*="kicker"], [class*="eyebrow"], [class*="chip"], [class*="badge"] { text-wrap-style: balance; }
/* On a phone a section heading balances too, so its last word is not left alone. */
@media (max-width: 600px) { h2, h3 { text-wrap-style: balance; } }
/* Wrap rules (DESIGN.md "Wrap"). Prose takes its section's width up to a
   reading measure instead of a narrow pixel cap beside empty space; a short
   label, chip or link never breaks inside itself; a row of links or tags wraps
   as whole items; section meta sits under its heading, never floated right. */
/* A token longer than its line (an address, a hash) breaks rather than running off the page; break-word leaves a
   table column's minimum alone, so names in cells stay whole. */
body { overflow-wrap: break-word; }
/* Code, keyboard and sample text read in the brand mono on every platform (DESIGN.md "Type"); the bare monospace
   default is a different face on each system, so a line holding a code name would break differently on each. */
:where(code, kbd, samp) { font-family: var(--font-mono); }
.ml-measure { max-width: var(--measure); }
/* Long-form pages (terms, privacy, blog posts) sit in the same column as every other page. */
.tm-wrap.tm-wrap, .pv-wrap.pv-wrap, .bp-wrap.bp-wrap, .dp-wrap.dp-wrap { max-width: var(--container); }
/* One reading measure for prose (DESIGN.md "Wrap"): a paragraph or list that flows in a section, a lede and a
   FAQ answer end at --measure, the same x for every type size. A paragraph that is a cell of a row or a card
   (its parent lays it out) keeps its cell's width. */
:where(main, .ml-col) :where(section, article, header, .ml-col, .ml-measure-flow) > :where(p, ul, ol, dl),
details > p, .ml-faq-row > p { max-width: var(--measure); }
/* The host card's four figures: two by two, one column on a phone (src/host-entry.js). */
@media (max-width: 600px) { .host-stats { grid-template-columns: minmax(0,1fr) !important; } }
/* Notes a page shares with its siblings (legends, scope caveats): one collapsed block per page. */
.ml-notes { margin: var(--sp-4h) 0 0; border-top: 1px solid var(--hairline); border-bottom: 1px solid var(--hairline); }
.ml-notes > summary { cursor: pointer; padding: var(--sp-2) 0; font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--muted); white-space: nowrap; }
.ml-notes-body { padding: 0 0 var(--sp-3); }
.ml-notes-body p { font-size: var(--fs-sm); line-height: 1.55; color: var(--muted); margin: 0 0 var(--sp-2); }
.ml-nowrap { white-space: nowrap; }
/* One whole item of a row written as text ("a · b · c"): it moves to the next line whole, never breaking inside. */
.ml-item { display: inline-block; white-space: nowrap; max-width: 100%; }
/* A longer item (over 40 characters) starts its own line when it does not fit, and breaks inside only when wider than one. */
.ml-item.ml-item-long { white-space: normal; }
/* A block of such items is balanced, so its last line never holds one item under a fuller line. */
:is(p, li):has(> .ml-item) { text-wrap: balance; }
/* A column header of four words or more is a phrase: the body face, sentence case, wrapping as prose. */
/* A row of whole items in a balanced line box: a row that wraps splits evenly (one over two, never two over one). */
.ml-items { display: block; text-wrap: balance; }
.ml-items > * { display: inline-block; white-space: nowrap; max-width: 100%; margin: 0 var(--sp-4h) var(--sp-1) 0; }
.ml-items > :last-child { margin-right: 0; }
/* On a phone the items stack, one whole item a line. */
@media (max-width: 600px) { .ml-items > * { display: block; width: fit-content; margin-right: 0; } }
/* A row of standalone links (.ml-taprow) is an item row too: whole links in a balanced line box, one a line on a phone. */
.ml-taprow { display: block !important; text-wrap: balance; }
.ml-taprow > a { display: inline-block; margin: 0 var(--sp-4h) var(--sp-1) 0; }
.ml-taprow > a:last-child { margin-right: 0; }
@media (max-width: 600px) { .ml-taprow > a { display: flex !important; width: fit-content; margin-right: 0; } }
/* A short row of whole links: inline blocks in a balanced line box, so a row that wraps splits evenly (two over one
   becomes one over two) and never leaves one link alone under the others. */
.ml-linkrow { display: block !important; text-wrap: balance; }
/* The register-your-API field (chain pages, /sell, /mpp-marketplace): the field keeps room for its example origin
   and the submit button moves under it when the row is too narrow for both. */
:has(> #reg-origin) { flex-wrap: wrap; }
#reg-origin { flex: 1 1 250px !important; min-width: 0; }
.ml-linkrow > * { display: inline-block; white-space: nowrap; margin-right: var(--sp-4); }
.ml-linkrow > :last-child { margin-right: 0; }
.ml-meta { display: flex; flex-wrap: wrap; row-gap: var(--sp-1); margin: var(--sp-2) 0 0; font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--faint); }
.ml-meta > span { white-space: nowrap; }
${sepRowCss(".ml-meta", 10, { balance: true })}
/* A row of chips of any count: on a phone it is one strip that scrolls sideways, so it never ends on one stray chip (a grid column holding one is minmax(0,1fr), so the strip scrolls instead of widening it). */
@media (max-width: 600px) { .ml-strip { flex-wrap: nowrap !important; overflow-x: auto; max-width: 100%; padding-bottom: var(--sp-1); } .ml-strip > * { flex: none; } }
/* Breadcrumbs: each link stays whole; on a phone the current page's name (the
   h1 right below repeats it) drops out, so the trail never wraps mid-label. */
/* The shared trail (breadcrumbNav): the tool page's component, on every page that carries BreadcrumbList data. */
.ml-crumb-nav { font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--faint); margin: 0 0 var(--crumb-gap); }
.ml-crumb-nav a { color: var(--accent); }
.ml-crumb a { white-space: nowrap; text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px; }
/* The current page's name is one line: a title longer than the row ends in an ellipsis. overflow: clip (not
   hidden) keeps its text on the trail's baseline: a hidden-overflow inline block sits on its bottom edge instead. */
.ml-crumb-cur { display: inline-block; max-width: 100%; white-space: nowrap; overflow: clip; text-overflow: ellipsis; vertical-align: baseline; }
@media (max-width: 640px) {
  .ml-crumb-cur, .ml-crumb-sep, .ml-crumb-nav a:not(.ml-crumb-up) { display: none; }
  .ml-crumb-nav a.ml-crumb-up { display: inline-flex; align-items: center; min-height: var(--tap-min); }
  .ml-crumb-nav a.ml-crumb-up::before { content: "\\2190\\00a0"; text-decoration: none; display: inline-block; }
}
/* A page that renders no trail of its own gets one from the shell (autoTrail). */
.ml-crumb-auto { max-width: var(--container); margin: 0 auto; padding: var(--head-top) var(--gutter) var(--crumb-gap); }
.ml-crumb-auto .ml-crumb-nav { margin: 0; }
/* Component shapes (DESIGN.md "radius"): a pair of side-by-side cards is two
   cards with the grid's gap between them (.ml-pair), and every text field,
   select and text area takes the control radius (zero specificity: a page
   rule that names one sets anything else). */
.ml-pair > * { border: 1px solid var(--hairline); border-radius: var(--radius); }
:where(input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="hidden"]):not([type="color"]):not([type="file"]):not([type="image"]), select, textarea) { border-radius: var(--radius); }
/* The page head (DESIGN.md "Page head"): one rhythm on every page with a
   trail. The shell marks the head (markPageHead): each element that closes
   between the trail and the h1 (.ml-ph-out), each element the h1 sits in
   that opens after the trail (.ml-ph-in), the h1 (.ml-ph-h1) and the lede
   right under it (.ml-ph-lede). Trail to h1 is --crumb-gap and h1 to lede
   --h1-gap, whatever top padding a page column set for a page with no trail
   (each class doubled, so it outweighs a page's own class rule). A surface (a
   card, a panel) the h1 sits in keeps its padding. */
.ml-ph-top.ml-ph-top { padding-top: var(--head-top) !important; margin-top: 0 !important; }
.ml-ph-top0.ml-ph-top0 { padding-top: 0 !important; margin-top: 0 !important; }
.ml-ph-trail.ml-ph-trail { margin-top: 0 !important; margin-bottom: var(--crumb-gap) !important; }
.ml-ph-out.ml-ph-out { padding-bottom: 0 !important; margin-bottom: 0 !important; }
.ml-ph-in.ml-ph-in { padding-top: 0 !important; margin-top: 0 !important; }
.ml-ph-h1.ml-ph-h1 { margin-top: 0 !important; margin-bottom: var(--h1-gap) !important; line-height: 1.02 !important; }
.ml-ph-lede.ml-ph-lede { margin-top: 0 !important; max-width: min(100%, var(--measure)) !important; }
.ml-ph-meta.ml-ph-meta { margin-top: 0 !important; margin-bottom: var(--h1-gap) !important; }
:where(span, time).ml-ph-meta { display: block; }
.ml-ph-kept.ml-ph-kept { margin-top: 0 !important; margin-bottom: var(--crumb-gap) !important; padding-top: 0 !important; padding-bottom: 0 !important; }
@media (max-width: 600px) {
  .ml-ph-col.ml-ph-col { padding-left: var(--gutter) !important; padding-right: var(--gutter) !important; margin-left: 0 !important; }
  .ml-ph-col0.ml-ph-col0 { padding-left: 0 !important; padding-right: 0 !important; margin-left: 0 !important; }
}
/* The h1 scale (DESIGN.md "Type"): the display serif at --fs-4xl, set in
   Geist 800 at --fs-3xl on a phone (the serif never steps under 4xl), and the
   Geist h1 at --fs-3xl. A page names one of the two classes; it never sets an
   h1's family, size, weight, tracking or line height itself
   (scripts/test-design-tokens.js). */
.ml-h1-display { font-family: var(--font-display); font-weight: 400; letter-spacing: -.01em; font-size: var(--fs-4xl); line-height: 1.02; margin: 0 0 var(--h1-gap); color: var(--ink); text-wrap: balance; }
.ml-h1 { font-family: var(--font-body); font-weight: 800; letter-spacing: -.02em; font-size: var(--fs-3xl); line-height: 1.02; margin: 0 0 var(--h1-gap); color: var(--ink); text-wrap: balance; }
@media (max-width: 640px) { .ml-h1-display { font-family: var(--font-body); font-weight: 800; letter-spacing: -.02em; font-size: var(--fs-3xl); } }
/* The legal pages' date line is a sentence, set in the body face so it wraps as prose. */
.pv-updated, .tm-updated { font-family: var(--font-body) !important; }
/* Footer link rows: whole links as inline atoms in a balanced text block, so a row that wraps splits into even
   lines (never one stray link under a full row), at every width. */
.ml-foot-links { display: block; text-wrap: balance; line-height: 30px; }
.ml-foot-links > a { white-space: nowrap; display: inline-flex; align-items: center; vertical-align: middle; min-height: 24px; min-width: 24px; margin-right: var(--sp-4); }
.ml-foot-links > :last-child { margin-right: 0; }
.ml-foot-links > button { white-space: nowrap; font: inherit; color: var(--muted); background: none; border: 0; padding: 0; min-height: 24px; vertical-align: middle; cursor: pointer; text-align: left; }
.ml-foot-links > button[hidden] { display: none; }
@media (max-width: 600px) { .ml-foot-links { width: 100%; line-height: 34px; } .ml-foot-links > a { margin-right: var(--sp-4h); } }
/* The legal line: the entity and the contact address are two whole items, joined by a dot on one row and stacked when the row is too narrow, so neither breaks inside itself. */
.ml-foot-legal { display: flex; flex-wrap: wrap; row-gap: var(--sp-1); }
.ml-foot-legal > span { white-space: nowrap; }
/* A self-hosted copy's line is a sentence, so it wraps as one. */
.ml-foot-legal > .ml-foot-own { white-space: normal; }
.ml-foot-legal a, .ml-foot-brand { display: inline-flex; align-items: center; min-height: 24px; }
${sepRowCss(".ml-foot-legal", 8)}
@media (max-width: 600px) { .ml-foot-legal { flex-direction: column; } .ml-foot-legal > span::before { content: none; } }
/* A table cell that is a list of code names (site-chrome.js marks it .ml-codelist): on a phone each name takes its own
   line and the separators between them (site-chrome.js wraps each in .ml-sep) are hidden, so the list never ends on
   one stray name. */
@media (max-width: 600px) { .ml-codelist > .ml-sep { display: none; } .ml-codelist > code, .ml-codelist > kbd, .ml-codelist > samp { display: table; margin: 0 0 var(--sp-1); font-size: var(--fs-sm); } }
/* A row-list table (a name, its sentence, maybe a reference; class on the scrolling wrapper): on a phone each row
   stacks, the name over its sentence, instead of scrolling sideways with the sentence out of view. */
@media (max-width: 600px) {
  .ml-rowlist { overflow-x: visible !important; }
  .ml-rowlist table { min-width: 0 !important; }
  .ml-rowlist table, .ml-rowlist caption, .ml-rowlist tbody, .ml-rowlist tr, .ml-rowlist th, .ml-rowlist td { display: block; width: auto !important; }
  .ml-rowlist thead { display: none; }
  .ml-rowlist th { padding: var(--sp-3h) var(--sp-4) var(--sp-1) !important; }
  .ml-rowlist td { padding: 0 var(--sp-4) var(--sp-3h) !important; min-width: 0 !important; text-align: left !important; }
  .ml-rowlist td:first-child { padding-top: var(--sp-3h) !important; color: var(--ink); }
  .ml-rowlist td:empty { display: none; }
  .ml-rowlist td + td { margin-top: -6px; }
  /* One rule under each row: a cell's own would cross the cell pulled up over it. */
  .ml-rowlist tbody th, .ml-rowlist tbody td { border-top: 0 !important; border-bottom: 0 !important; }
  .ml-rowlist tbody tr + tr { border-top: 1px solid var(--hairline); }
  /* The column's label, where a value does not say what it is once the head is hidden. */
  .ml-rowlist td[data-col]::before { content: attr(data-col); display: block; font-family: var(--font-mono); font-size: var(--fs-2xs); letter-spacing: .06em; text-transform: uppercase; color: var(--faint); }
}
/* Market stat tiles: one per row on a narrow phone, so a tile's label never shares a half-width column. */
@media (max-width: 420px) { .ml-2col.ml-4col { grid-template-columns: minmax(0,1fr) !important; } }
/* A label/value table (a stat panel, a "what it costs" list): each label and each value is one whole item. On a phone a
   row is a wrapping line, so a value that does not fit beside its label drops under it, right-aligned, instead of
   either one breaking inside itself. */
.ml-kv th, .ml-kv td { white-space: nowrap; }
@media (max-width: 600px) {
  .ml-kv, .ml-kv tbody { display: block; width: 100%; }
  .ml-kv tr { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; }
  .ml-kv th, .ml-kv td { display: block; padding-left: var(--sp-3) !important; padding-right: var(--sp-3) !important; }
  .ml-kv td { margin-left: auto; }
}
/* A row of stats (a figure and its label): on a phone each stat stacks its figure over its label, so a long
   label ("paid settlements, since <date>") keeps one line under its number instead of breaking. */
@media (max-width: 600px) { .ml-stat-row { row-gap: var(--sp-3) !important; } .ml-stat-row > span { display: flex; flex-direction: column; gap: var(--sp-0h); } .ml-stat-row > span > * { white-space: nowrap; } }
.ml-ticks { list-style: none; margin: 0 0 var(--sp-4h); padding: 0; display: flex; flex-direction: column; gap: var(--sp-2); font-size: var(--fs-md); line-height: 1.45; color: var(--ink); }
.ml-ticks li { position: relative; padding-left: var(--sp-5); }
.ml-ticks li::before { content: "+"; position: absolute; left: 0; font-family: var(--font-mono); color: var(--accent); }
::selection { background: color-mix(in srgb, var(--accent) 27%, transparent); }
a { color: inherit; }

/* --- nav dropdowns (CSS-only, zero-JS safe) --- */
/* The site chrome's own rules (nav, its panels, the footer, the minimal
   header, the body): classes, not style attributes, so the shell carries no
   style attribute and a style-src-attr policy can be strict on it. Each rule
   holds exactly what the attribute held. */
.mlc-body { overflow-x: clip; }
.ml-mark { display: block; flex: none; }
/* The 404 and 410 pages (server.js notFoundPage, retiredPage). */
/* Error pages (404, 410, 500) read like the rest: left-aligned in the page column, the h1 under the brand. */
.ml-gone { max-width: 760px; margin-left: max(0px, calc((100% - var(--container)) / 2)); margin-right: auto; padding: var(--sp-9) var(--gutter) var(--sp-9); }
.ml-gone-code { display: block; font-family: var(--font-mono); font-weight: 500; font-size: var(--fs-hero); line-height: 1; letter-spacing: -.03em; color: var(--ink); margin-bottom: var(--sp-3h); }
.ml-gone-h1 { font-weight: 800; font-size: var(--fs-3xl); line-height: 1.02; letter-spacing: -.02em; margin: 0 0 var(--h1-gap); color: var(--ink); }
.ml-gone-p { color: var(--muted); margin: 0 0 var(--sp-6); font-weight: 300; }
.ml-gone-acts { display: flex; gap: var(--sp-2); flex-wrap: wrap; }
.ml-gone-more { margin-top: var(--sp-6); color: var(--faint); font-size: var(--fs-md); font-family: var(--font-mono); }
.ml-gone-more a { color: var(--ink); }
.mlc-nav { border-bottom: 1px solid var(--hairline); background: var(--paper); position: sticky; top: 0; z-index: 50; }
.mlc-navin { max-width: 1180px; margin: 0 auto; padding: var(--sp-3h) var(--sp-6); display: flex; align-items: center; gap: var(--sp-5); }
.mlc-brand { display: flex; align-items: center; gap: var(--sp-3); text-decoration: none; color: var(--ink); }
.mlc-brand-name { font-weight: 600; font-size: var(--fs-lg); letter-spacing: -.01em; }
.mlc-navlinks { display: flex; align-items: center; gap: var(--sp-4); font-family: var(--font-body); font-size: var(--fs-md); }
.mlc-navright { margin-left: auto; display: flex; align-items: center; gap: var(--sp-3); }
.mlc-divider { width: 1px; height: 15px; background: var(--hairline); flex: none; }
.mlc-g { display: inline-flex; }
.mlc-caret { font-size: var(--fs-2xs); }
.mlc-panel { display: block; border: 1px solid var(--hairline); border-radius: var(--radius); overflow: hidden; background: var(--card); box-shadow: 0 18px 40px rgba(17,19,21,.12); }
.mlc-w280 { width: 280px; } .mlc-w330 { width: 330px; } .mlc-w340 { width: 340px; } .mlc-w560 { width: 560px; }
.mlc-col { display: block; }
.mlc-b { font-weight: 700; }
.mlnav-row.mlc-plain { display: block; padding: var(--sp-2) var(--sp-4); text-decoration: none; color: var(--ink); font-weight: 700; }
.mlc-pair { display: inline-flex; align-items: center; gap: var(--sp-2); }
.mlc-health { display: inline-flex; align-items: center; gap: var(--sp-1); }
.mlc-health.mlc-ok { color: var(--ok); } .mlc-health.mlc-faint { color: var(--faint); }
.mlc-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; display: inline-block; }
.mlc-panel-foot { display: flex; justify-content: space-between; gap: var(--sp-3); padding: var(--sp-3) var(--sp-4); text-decoration: none; background: var(--panel); color: var(--on-panel); }
.mlc-arrow { opacity: .7; }
.mlc-on-panel-dim { color: var(--on-panel-dim); }
.mlc-foot { border-top: 1px solid var(--hairline); background: var(--footer-bg); }
.mlc-foot-in { max-width: 1180px; margin: 0 auto; padding: var(--sp-5) var(--sp-6); font-family: var(--font-mono); font-size: var(--fs-xs); color: var(--faint); }
.mlc-foot-row { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-4); flex-wrap: wrap; }
.mlc-foot-row.mlc-foot-rule { margin-top: var(--sp-3); padding-top: var(--sp-3); border-top: 1px solid var(--hairline); }
.mlc-foot-row.mlc-foot-rule { align-items: flex-start; }
.mlc-foot-row.mlc-foot-gap { margin-top: var(--sp-2); }
.mlc-foot-brand { display: flex; align-items: center; gap: var(--sp-2); text-decoration: none; color: var(--ink); }
.mlc-foot-name { font-weight: 600; font-size: var(--fs-md); font-family: var(--font-body); letter-spacing: -.01em; }
.mlc-foot-kicker { letter-spacing: .1em; text-transform: uppercase; }
.mlc-fl { color: var(--muted); text-decoration: none; }
.mlc-fl-u { color: var(--muted); text-decoration: underline; }
.mlc-fl.mlc-fl-icon { display: inline-flex; align-items: center; gap: var(--sp-1); }
/* The footer's second row: four labeled groups (help, trust, legal, source),
   each a short column of links, so no group ever breaks into a stray row. */
.mlc-fgroups { display: grid; grid-template-columns: repeat(4, max-content); gap: var(--sp-2) var(--sp-7); }
.mlc-fg { display: flex; flex-direction: column; gap: var(--sp-0h); }
.mlc-fg > .ml-foot-links { display: flex; flex-direction: column; align-items: flex-start; line-height: 1.5; width: auto; }
.mlc-fg > .ml-foot-links > a, .mlc-fg > .ml-foot-links > button { margin-right: 0; }
@media (max-width: 760px) { .mlc-fgroups { grid-template-columns: repeat(2, minmax(0, 1fr)); width: 100%; gap: var(--sp-3h) var(--sp-5); } }
.mlc-gpc { color: var(--faint); font-size: var(--fs-sm); white-space: nowrap; }
${newsletterOn() ? NEWSLETTER_CSS : ""}.ml-foot-marks { margin: var(--sp-3) 0 0; padding-top: var(--sp-3); border-top: 1px solid var(--hairline); font-family: var(--font-body); line-height: 1.5; }
.mlc-minhead { border-bottom: 1px solid var(--hairline); background: var(--nav-bg); }
.mlc-minhead-in { max-width: 1180px; margin: 0 auto; padding: var(--sp-3h) var(--sp-6); display: flex; align-items: center; gap: var(--sp-3); color: var(--ink); }
@media (max-width: 600px) { .mlc-foot-in, .mlc-minhead-in { padding-left: var(--sp-4) !important; padding-right: var(--sp-4) !important; } }
.mlnav-g { position: relative; }
.mlnav-g > .mlnav-dd { display: none; position: absolute; top: 100%; left: -18px; padding-top: var(--sp-3); z-index: 60; }
.mlnav-g:hover > .mlnav-dd, .mlnav-g.mlnav-open > .mlnav-dd { display: block; }
/* The caret is the panel's button: no box of its own, a 24px target that keeps the caret where it sat
   (a space after the word) and the bar's spacing as it was. */
.mlnav-toggle { display: inline-flex; align-items: center; justify-content: center; width: 24px; min-height: 24px; margin: 0 -6px 0 0; padding: 0 0 var(--sp-0h); border: 0; background: none; color: var(--muted); font: inherit; cursor: pointer; }
.mlnav-g:hover > .mlnav-toggle, .mlnav-toggle[aria-expanded="true"], .ml-nav-link-on + .mlnav-toggle { color: var(--ink); }
.mlnav-g--end > .mlnav-dd { left: auto; right: -18px; }
/* Escape closes an open panel until the pointer or focus leaves its group (site-chrome.js). */
.mlnav-g.mlnav-shut > .mlnav-dd { display: none; }
.mlnav-cols { display: grid; grid-template-columns: 1fr 1fr; }
.mlnav-cols > span + span { border-left: 1px solid var(--hairline); }
.mlnav-row { display:flex;justify-content:space-between;gap:var(--sp-3);padding:var(--sp-2) var(--sp-4);text-decoration:none;color:var(--ink); }
.mlnav-row--sep { border-bottom: 1px solid var(--hairline); }
.mlnav-label { display:block;padding:var(--sp-2) var(--sp-4) var(--sp-2);font-size:var(--fs-2xs);letter-spacing:.1em;color:var(--faint);border-bottom:1px solid var(--hairline); }
.mlnav-faint { color: var(--faint); }
.mlnav-row:hover { background: var(--card-zebra); }
/* nowrap: a dropdown trigger and its caret are one unit; at 1180px with the CTA the row is tight and the caret used to wrap under the label. */
.ml-nav-link { display: inline-block; min-height: 24px; min-width: 24px; text-align: center; white-space: nowrap; color: var(--muted); text-decoration: none; border-bottom: 1.5px solid transparent; padding-bottom: var(--sp-0h); transition: color var(--dur-fast) ease, border-color var(--dur-fast) ease; }
.ml-nav-link:hover { color: var(--ink); border-bottom-color: var(--dash); }
.ml-nav-link-on { color: var(--ink); font-weight: 500; border-bottom-color: var(--ink); }
.ml-nav-link-on:hover { border-bottom-color: var(--accent); }
/* The Live link's dot: the accent, standing still. */
.ml-nav-live { display: inline-flex; align-items: center; gap: var(--sp-1); }
.ml-live-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); flex: none; }
.ml-nav-glyph { display: inline-block; vertical-align: -2px; margin-right: var(--sp-0h); opacity: .8; }
.ml-nav-link-on .ml-nav-glyph, .ml-nav-link:hover .ml-nav-glyph { opacity: 1; }
.mlr-row { transition: background-color var(--dur-fast) ease; }
.mlr-row:hover { background: var(--card-zebra); }
.ml-chip { transition: background-color var(--dur-fast) ease, color var(--dur-fast) ease, border-color var(--dur-fast) ease; }
.ml-faq-mark { transition: transform var(--dur-fast) ease; display: inline-block; }
@media (max-width: 600px) { .mlnav-g > .mlnav-dd { display: none !important; } }

/* --- responsive --- */
@media (max-width: 900px) {
  .ml-ft-grid { grid-template-columns: repeat(2, 1fr) !important; }
  .ml-hero-grid { grid-template-columns: 1fr !important; }
  .ml-2col { grid-template-columns: minmax(0, 1fr) !important; }
  .ml-2col > * { min-width: 0; }
  .ml-slip { grid-template-columns: 1fr !important; }
  .ml-slip-cell { border-right: none !important; border-bottom: 1px solid var(--hairline); }
  .ml-mkts { grid-template-columns: repeat(2, 1fr) !important; }
  .sl-hero { grid-template-columns: 1fr !important; }
  .sl-steps { grid-template-columns: repeat(2, 1fr) !important; }
}
@media (max-width: 600px) {
  /* The page container's gutter (DESIGN.md "Layout": 30px, 16px on phones). Page modules set the
     container inline (max-width:1180px with a 30px side padding), so the phone gutter is one rule here;
     the shell moves that attribute to data-style (src/style-attributes.js), so the rule reads both. */
  [style*="max-width:1180px"], [data-style*="max-width:1180px"] { padding-left: var(--sp-4) !important; padding-right: var(--sp-4) !important; }
  /* A closing call-to-action panel keeps a phone-sized inset, so its heading and buttons get the width. */
  .ml-cta-panel { padding: var(--sp-6) var(--sp-4h) !important; }
  .ml-4col > div { padding: var(--sp-3) !important; }
  .ml-nav-in  { padding: var(--sp-3) var(--sp-4) !important; gap: var(--sp-2) !important; }
  .ml-nav-links {
    gap: var(--sp-3) !important;
    overflow-x: auto !important;
    flex-wrap: nowrap !important;
    min-width: 0;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: thin;
  }
  .ml-nav-links > * { flex: none !important; }
  .ml-hero-h1 { font-family: var(--font-body) !important; font-weight: 800 !important; letter-spacing: -.02em !important; font-size: var(--fs-3xl) !important; }
  .ml-spec-cell { border-right: none !important; }
  .ml-hero-ctas a { flex: 1 1 100%; text-align: center; }
  .ml-hero-eyebrow { display: none !important; }
  .ml-chain-strip-label { font-size: var(--fs-2xs) !important; }
  .ml-proof-row { grid-template-columns: 1fr !important; row-gap: var(--sp-1) !important; }
  .ml-proof-row code { justify-self: start !important; }
  .ml-roster-compact { grid-template-columns: 1fr !important; row-gap: var(--sp-1) !important; }
  /* A seller's name, its marks and its host: the marks follow the name as whole items, on its line when they fit and on
     the next line of their own when they do not (never a mark stranded under a wrapped name), and the host takes its own line. */
  .ml-roster-compact > div:first-child { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: var(--sp-2); }
  .ml-roster-compact > div:first-child > .mlr-host { flex: 1 1 100%; min-width: 0; }
  .sl-h1      { font-family: var(--font-body) !important; font-weight: 800 !important; letter-spacing: -.02em !important; font-size: var(--fs-3xl) !important; }
  .sl-steps   { grid-template-columns: 1fr !important; }
  /* Long unbreakable strings - seller hosts, payTo addresses, package names -
     must wrap on phones instead of forcing a fixed grid column (and the page)
     wider than the viewport. This is the main source of the horizontal scroll:
     an unwrappable host in a 1fr column sets a min-content floor above 375px.
     .mlr-host stays on one line and ends in an ellipsis instead (market-page.js
     ROSTER_CSS); its title carries the whole host. */
  .lb-name, .lb-addr, .mlr-name, .lb-addr a, :not(.ml-code) > pre, :not(.ml-code) > pre code { overflow-wrap: anywhere !important; word-break: break-word !important; }
  /* A code block shows its whole line on a phone: it breaks at its spaces and at the <wbr> seams codeBlock()
     and site-chrome.js put after a long token's / . - and the like, never inside a word (what is copied has
     no break). A line that ran past the edge read as cut off, with nothing to say it scrolled; only a run
     with no seam that is wider than the box still scrolls inside it. Its width comes from its column, never from its longest line (inline-size containment), so a long
     line cannot widen the page. */
  .ml-code { contain: inline-size; }
  div.ml-code > pre { white-space: pre-wrap; }
  /* Inline code keeps whole words: it breaks at the <wbr> points site-chrome.js
     adds after its punctuation (and between camelCase words), and only a run
     with no break point at all (a hash, an address) splits where it must.
     "anywhere" here would shrink a table column's minimum to one letter and
     split parameter names mid-word. */
  :not(pre) > code, :not(pre) > kbd, :not(pre) > samp { overflow-wrap: break-word !important; word-break: normal !important; }
  /* pre code blocks: wrap long unbreakable tokens (URLs, hashes, one-line
     commands) so they never widen a column past the phone viewport. */
  :not(.ml-code) > pre { white-space: pre-wrap !important; }
  /* 4-up stat / method grids and the 8-chain market strip stack tighter so their
     cells never overflow. */
  .lb-totals, .lb-method { grid-template-columns: repeat(2, 1fr) !important; }
  .ml-mkts { grid-template-columns: repeat(2, 1fr) !important; }
  /* Leaderboard table: its five fixed columns (rank + name + usdc + calls +
     buyers) are wider than a phone on their own. Drop to the primary three
     (rank, seller, USDC settled - the headline metric); hide the secondary
     calls/buyers columns and their headers. Full table stays on desktop. */
  .lb-head, .lb-row { grid-template-columns: 26px 1fr auto !important; column-gap: var(--sp-2) !important; }
  .lb-num, .lb-buyers, .lb-head > span:nth-child(4), .lb-head > span:nth-child(5) { display: none !important; }
}

/* --- home hero (settled-calls proof, spec strip, staggered load) --- */
@keyframes ml-rise { to { opacity: 1; transform: none; } }
/* Starts at 1% rather than 0: a fully transparent element is not a paint, so the
   largest-paint measure would wait on the animation (and on a busy main thread). */
.ml-stagger > * { opacity: .01; transform: translateY(8px); animation: ml-rise var(--dur-slow) var(--ease-out) forwards; }
.ml-stagger > *:nth-child(2) { animation-delay: calc(var(--stagger) * 1); }
.ml-stagger > *:nth-child(3) { animation-delay: calc(var(--stagger) * 2); }
.ml-stagger > *:nth-child(4) { animation-delay: calc(var(--stagger) * 3); }
.ml-stagger > *:nth-child(5) { animation-delay: calc(var(--stagger) * 4); }
.ml-stagger > *:nth-child(n+6) { animation-delay: calc(var(--stagger) * 5); }
.ml-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); flex: none; }
.ml-cta { transition: transform var(--dur-fast) ease; }
.ml-cta:hover { transform: translateY(-2px); }
.ml-spec-cell:last-child { border-right: none; margin-right: 0; }
.ml-slip-cell:hover { background: var(--card); }
/* Reveal-on-scroll (Aug 2026 revamp) - opt-in per section via .ml-reveal,
   applied by JS only (see a402InitReveal in ledgerShell's head script), never
   baked in here as a default-hidden state: a JS failure must leave the page
   fully visible, not blank. Class added by JS, transition lives in CSS. */
.ml-reveal { opacity: .01; transform: translateY(18px); transition: opacity var(--dur-slow) var(--ease-out), transform var(--dur-slow) var(--ease-out); }
.ml-reveal.ml-reveal-in { opacity: 1; transform: none; }
/* A printed page shows every section, whether or not it was scrolled into view. */
@media print { .ml-reveal { opacity: 1 !important; transform: none !important; transition: none !important; } }
/* An anchor jumped to lands below the sticky nav, not under it. */
[id] { scroll-margin-top: calc(var(--nav-h, 67px) + 16px); }
/* A breadcrumb link is told apart from the plain crumbs by more than color
   (WCAG 1.4.1): an underline, whatever the page's inline style says. */
nav[aria-label="Breadcrumb"] a { text-decoration: underline !important; text-underline-offset: 3px; text-decoration-thickness: 1px; display: inline-block; padding: var(--sp-1) 0; }
/* The same rule for a plain link inside running text (a paragraph, a list
   item, a table cell or a definition): underlined unless it is a styled
   component (a class) or already carries a border underline. */
p a:not([class]):not([style*="border"]):not([data-style*="border"]), li a:not([class]):not([style*="border"]):not([data-style*="border"]), td a:not([class]):not([style*="border"]):not([data-style*="border"]), dd a:not([class]):not([style*="border"]):not([data-style*="border"]) { text-decoration: underline !important; text-underline-offset: 3px; text-decoration-thickness: 1px; }
/* Targets are 24px (DESIGN.md "Controls and focus", WCAG 2.5.8): .ml-tap on a
   link or summary that stands on its own (not inside a sentence) adds 4px of
   padding above and below and gives it back as an equal negative margin, so
   the target grows to 24px and nothing on the page moves, whether the element
   sits inline, as a flex item or as a block. .ml-tap-up does the same upward
   only, for a link drawn with a bottom border, whose rule stays put. Neither
   goes on an inline-block element (its margin would shrink the line). */
.ml-tap { padding-block: var(--sp-1); margin-block: -4px; }
/* In a wrapping row of tags the lines sit close: a tapped link there is a 24px
   inline block of its own instead, so a row above or below never covers it. */
.ml-meta a.ml-tap { display: inline-flex; align-items: center; min-height: 24px; padding-block: 0; margin-block: 0; }
/* A link in a table head is set in the head's 2xs type: it fills the 24px floor itself. */
th a.ml-tap { display: inline-flex; align-items: center; min-height: 24px; padding-block: 0; margin-block: 0; }
.ml-tap-up { padding-top: calc(var(--sp-1) + var(--sp-0h)); margin-top: -6px; }
/* A FAQ list that spans its column: the question on the left, the answer at a
   reading measure on the right; one column under 900px. */
.ml-faq-row { display: grid; grid-template-columns: minmax(0, 320px) minmax(0, 1fr); gap: var(--sp-2) var(--sp-7); padding: var(--sp-5) 0; border-bottom: 1px solid var(--hairline); }
.ml-faq-row > p { max-width: var(--measure); }
@media (max-width: 900px) { .ml-faq-row { grid-template-columns: minmax(0, 1fr); } }
/* A table's heads (DESIGN.md components.table.head): 2xs mono uppercase at
   weight 500, one type on every table whatever a page's own th rule says, a
   column head and a row head beside its cells alike. No color here: a head
   keeps its table's (--faint on paper, --on-panel* on a dark panel), and a
   page's rule sets its padding and alignment. A code name inside a head keeps
   its own case (mono means literal). */
:where(th) { font-family: var(--font-mono) !important; font-size: var(--fs-2xs) !important; font-weight: 500 !important; letter-spacing: .08em !important; text-transform: uppercase !important; }
:where(th) :where(code, kbd, samp) { text-transform: none !important; letter-spacing: normal !important; }
/* --- controls and focus (DESIGN.md "Controls and focus") -------------------
   One focus ring for every interactive element, keyboard focus only: 2px of
   --accent, 2px off the element (6.2:1 or more on every page ground, both
   themes). It wins over any page rule that drops the outline. On an obsidian
   panel or a code block (dark in both themes) the ring is --accent-lit. A code
   block or table that scrolls sideways takes focus too (site-chrome.js adds
   tabindex), and shows the same ring. */
:focus-visible { outline: 2px solid var(--accent) !important; outline-offset: 2px; }
.on-panel :focus-visible, .on-panel:focus-visible, .hm-obsidian :focus-visible, .on-panel-ground :focus-visible, .ml-code :focus-visible, .ml-code:focus-visible, .ml-cta-panel :focus-visible, [style*="background:var(--panel)"] :focus-visible, [style*="background:var(--obsidian-bg)"] :focus-visible, [data-style*="background:var(--panel)"] :focus-visible, [data-style*="background:var(--obsidian-bg)"] :focus-visible { outline-color: var(--accent-lit) !important; }
/* The milled surface's darkest stop (#E3E6E9) holds --control at 2.94:1, so a control on it takes --faint (4.4:1 or more, both themes). */
.hm-milled { --control: var(--faint); }
/* The skip link target: the main landmark takes focus from the skip link without a ring around the page. */
main:focus, main:focus-visible { outline: none !important; }
/* Skip link: the first focusable element of every page, shown when focused. */
.ml-skip { position: absolute; left: 16px; top: -200px; z-index: 100; display: inline-flex; align-items: center; min-height: 24px; padding: var(--sp-2) var(--sp-4); background: var(--card); color: var(--ink); border: 1px solid var(--control); border-radius: var(--radius); font-family: var(--font-body); font-size: var(--fs-md); font-weight: 500; text-decoration: none; }
.ml-skip:focus { top: 12px; }
/* A field, a select and a text area are bounded by --control unless a page sets its own control token. */
:where(input:not([type=checkbox], [type=radio], [type=hidden], [type=submit], [type=button], [type=range], [type=color], [type=file]), select, textarea) { border-color: var(--control); }
/* --- code block (DESIGN.md "Code blocks") ----------------------------------
   codeBlock() renders it: a panel holding one pre block. site-chrome.js adds the
   copy button and the live region that says the copy happened, so with no
   script it is a plain pre block. The right padding keeps the button off the text. */
.ml-code { position: relative; margin: 0 0 var(--sp-4); background: var(--panel); border: 1px solid var(--panel-rule);border-radius:var(--radius); }
.ml-code > pre { margin: 0; padding: var(--sp-4) var(--sp-9) var(--sp-4) var(--sp-4h); background: transparent; border: 0; font-family: var(--font-mono); font-size: var(--fs-sm); line-height: 1.6; color: var(--on-panel); white-space: pre; overflow-x: auto; overflow-wrap: normal; word-break: normal; }
.ml-code > pre code { font: inherit; color: inherit; background: none; border: 0; padding: 0; }
.ml-code-wrap > pre { white-space: pre-wrap; overflow-wrap: normal; word-break: normal; overflow-x: auto; }
.ml-code-labeled > pre { padding-right: var(--sp-4h); }
/* A labeled block carries its copy button in the header row, beside the label; the label stays on one line. */
.ml-code-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--sp-1) var(--sp-3); min-height: 36px; padding: var(--sp-1) var(--sp-2) var(--sp-1) var(--sp-4h); border-bottom: 1px solid var(--panel-rule-2); font-family: var(--font-mono); font-size: var(--fs-2xs); letter-spacing: .06em; color: var(--on-panel-dim); }
.ml-code-head > span { white-space: nowrap; }
.ml-code-head > .ml-code-copy { position: static; }
.ml-code-copy { position: absolute; top: 7px; right: 8px; z-index: 1; display: inline-flex; align-items: center; justify-content: center; min-width: 24px; min-height: 36px; padding: var(--sp-1) var(--sp-2); background: var(--panel); color: var(--on-panel); border: 1px solid var(--on-panel-faint); border-radius: var(--radius); font-family: var(--font-mono); font-size: var(--fs-xs); line-height: 1; cursor: pointer; }
/* On a phone a long line runs the full width, under the button: the code starts below it instead. */
@media (max-width: 560px) { .ml-code[data-copy]:not(:has(> .ml-code-head)) > pre { padding-top: calc(var(--tap-min) + var(--sp-3)); padding-right: var(--sp-4h); } }
.ml-code-copy:hover { border-color: var(--on-panel); }
.ml-code-copy.is-done { color: var(--accent-lit); border-color: var(--accent-lit); }
/* Touch targets (DESIGN.md "Controls and focus"): on a coarse pointer the header's brand link, theme
   toggle and burger, every footer link, a code block's copy button and every button take a 44px hit
   area (--tap-min) each way; a mouse keeps the compact sizes, so the desktop look does not change. */
@media (pointer: coarse) {
  .mlc-brand { min-height: var(--tap-min); }
  .ml-theme-toggle, .ml-burger { width: var(--tap-min); height: var(--tap-min); }
  .ml-foot-links > a, .ml-foot-links > button, .ml-foot-legal a, .mlc-foot-brand { min-height: var(--tap-min); min-width: var(--tap-min); }
  .ml-code-copy { min-width: var(--tap-min); min-height: var(--tap-min); }
  .btn, .btn.btn-sm { min-height: var(--tap-min); }
  /* Every other control a finger presses: a button (a segmented choice, a tab, a toggle), a
     text field and a select, and the filter tabs drawn as links. A floor, so it outranks a
     page's compact min-height; the 4px box, the type and the desktop sizes are unchanged. */
  button, select, [role="tab"], .mfb-tab,
  input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]):not([type="hidden"]) { min-height: var(--tap-min) !important; }
  .mfb-tab { display: inline-flex !important; align-items: center; }
  /* A row of standalone links (.ml-taprow) drawn with a bottom border: each link is
     a flex box at the 44px floor, tall and wide, with its text and rule at the bottom, so the rule
     still sits under the words. A link alone in a table cell (.ml-cell-link) fills
     the floor the same way, centered. */
  .ml-taprow { row-gap: 0 !important; }
  .ml-taprow > a { display: inline-flex; align-items: flex-end; justify-content: center; min-height: var(--tap-min); min-width: var(--tap-min); }
  .ml-cell-link { display: inline-flex; align-items: center; min-height: var(--tap-min); }
  /* A link that stands on its own (marked by site-chrome.js), and a disclosure row. */
  .ml-tap44 { display: inline-flex !important; align-items: center; justify-content: center; min-height: var(--tap-min) !important; min-width: var(--tap-min); }
  /* The same link drawn with a bottom border: the rule stays under the words, not at the foot of the 44px box. */
  .ml-tap44u { border-bottom: 0 !important; text-decoration: underline !important; text-decoration-color: var(--ml-rule, currentColor) !important; text-decoration-thickness: 1px !important; text-underline-offset: 4px; }
  .ml-tap44b { display: flex !important; align-items: center; min-height: var(--tap-min) !important; min-width: var(--tap-min); }
  .ml-card.ml-tap44b { align-items: stretch; }
  summary { min-height: var(--tap-min); }
  button { min-width: var(--tap-min); }
}
@media (prefers-reduced-motion: reduce) {
  .ml-stagger > * { opacity: 1; transform: none; animation: none; }
  .ml-nav-link, .ml-cta, .mlr-row, .ml-chip, .ml-faq-mark { transition: none !important; }
  .ml-cta:hover { transform: none; }
  .ml-reveal, .ml-reveal.ml-reveal-in { opacity: 1 !important; transform: none !important; transition: none !important; }
}
/* --- receipt edge (DESIGN.md signature) -----------------------------------
   A perforated tear-off along the bottom of a surface: a row of half-circle
   notches painted in the ground color (--receipt-ground, default the page)
   plus a dashed tear line just above them. Gradients only, no image. Used on
   exactly three surfaces: the home live panel, the report product cards and
   the pricing pair. Content needs >= 20px of bottom padding to clear it. */
.receipt { position:relative; border-bottom-left-radius:0 !important; border-bottom-right-radius:0 !important; }
.receipt::after { content:""; position:absolute; left:0; right:0; bottom:0; height:6px; background:radial-gradient(circle at 7px 6px, var(--receipt-ground, var(--paper)) 4.5px, transparent 5px) 0 0 / 14px 6px repeat-x; pointer-events:none; z-index:2; }
.receipt::before { content:""; position:absolute; left:14px; right:14px; bottom:13px; border-top:1px dashed var(--receipt-tear, var(--dash)); pointer-events:none; z-index:2; }
.receipt.hm-obsidian, .receipt.on-panel-ground { --receipt-tear: var(--panel-rule-2); }
/* --- buttons (DESIGN.md): one primary, one secondary ---------------------
   Primary is the pill and is reserved for the action that spends or earns
   money (buy, subscribe, add to your agent, list your API). Everything else is
   secondary: 4px, transparent, no color. On an obsidian panel, wrap the
   buttons in .on-panel (or add it to the button). */
.btn { display:inline-flex; align-items:center; justify-content:center; gap:var(--sp-2); font-family:var(--font-body); font-weight:500; font-size:var(--fs-md); line-height:1.2; text-decoration:none; min-height:44px; padding:var(--sp-3) var(--sp-4h); border:1px solid transparent; cursor:pointer; white-space:nowrap; transition:transform var(--dur-fast) ease, border-color var(--dur-fast) ease; }
.btn:hover { transform:translateY(-1px); }
.btn:disabled { opacity:.5; cursor:default; transform:none; }
/* Control heights (DESIGN.md components.button): a button is 44px, a small one 36px, a hero one 48px. */
.btn-sm { font-size:var(--fs-sm); min-height:36px; height:36px; padding:0 var(--sp-3h); }
/* Segmented control (DESIGN.md "segmented"): a row of toggle buttons in one
   4px box, --control rules, Geist 500, the chosen one inked. Used for view
   toggles and tab-like choices inside a page (never navigation). */
.ml-seg { display:inline-flex; gap:var(--sp-0h); padding:var(--sp-0h); max-width:100%; overflow-x:auto; border:1px solid var(--control); border-radius:var(--radius); }
.ml-seg > button { min-height:36px; padding:0 var(--sp-3); background:transparent; border:0; border-radius:var(--radius); color:var(--muted); font-family:var(--font-body); font-size:var(--fs-sm); font-weight:500; white-space:nowrap; cursor:pointer; }
.ml-seg > button:hover { color:var(--ink); }
/* A tab bar that scrolls sideways fades at the edge that hides items (site-chrome.js sets the
   classes from the scroll position; spec C-9). The mask reads only alpha. */
.ml-cue-r { -webkit-mask-image: linear-gradient(to right, var(--ink) calc(100% - 40px), transparent); mask-image: linear-gradient(to right, var(--ink) calc(100% - 40px), transparent); }
.ml-cue-l { -webkit-mask-image: linear-gradient(to left, var(--ink) calc(100% - 40px), transparent); mask-image: linear-gradient(to left, var(--ink) calc(100% - 40px), transparent); }
.ml-cue-l.ml-cue-r { -webkit-mask-image: linear-gradient(to right, transparent, var(--ink) 40px, var(--ink) calc(100% - 40px), transparent); mask-image: linear-gradient(to right, transparent, var(--ink) 40px, var(--ink) calc(100% - 40px), transparent); }
.ml-seg > button.on, .ml-seg > button.active, .ml-seg > button[aria-pressed="true"], .ml-seg > button[aria-selected="true"] { background:var(--ink); color:var(--paper); }
.btn-primary { background:var(--btn-bg); color:var(--btn-fg); box-shadow:var(--btn-shadow); border-radius:var(--radius-pill); }
.btn-secondary { background:transparent; color:var(--ink); border-color:var(--control); border-radius:var(--radius); }
.btn-secondary:hover { border-color:var(--ink); }
/* A secondary button that toggles (a filter chip, an example picker): the chosen one is inked, like a segment. */
.btn-secondary.active, .btn-secondary[aria-pressed="true"] { background:var(--ink); color:var(--paper); border-color:var(--ink); }
.on-panel .btn-primary, .btn-primary.on-panel { background:var(--accent-lit); color:var(--on-accent-lit); box-shadow:none; }
.on-panel .btn-secondary, .btn-secondary.on-panel { color:var(--on-panel); border-color:var(--on-panel-faint); }
.on-panel .btn-secondary:hover, .btn-secondary.on-panel:hover { border-color:var(--on-panel); }
@media (prefers-reduced-motion: reduce) { .btn, .btn:hover { transition:none; transform:none; } }
${CARD_GRID_CSS}
.mfb-label{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--faint);font-weight:700;}
.mfb-tab{font-family:var(--font-mono);font-size:var(--fs-xs);padding:var(--sp-1) var(--sp-3);border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);color:var(--ink);text-decoration:none;white-space:nowrap;}
/* Active tab: accent-as-background - the one pattern that stays legible in BOTH
   themes (white on #BF360C is 5.8:1; --ink/--on-panel flip light in dark mode and
   made the active tab a white blob with invisible text). */
.mfb-tab.on{background:var(--accent);color:var(--on-accent);border-color:var(--accent);}
/* A phone shows the chain tabs as one strip that scrolls sideways, not a wrapped block ending on one stray tab. */
/* Wider screens: the tabs are inline atoms in a balanced text block, so any
   chain count wraps into even rows (never a last row of one tab). */
.mfb-tabs{display:block;text-wrap:balance;flex:1 1 auto;min-width:0;line-height:2.15;}
.mfb-tabs .mfb-tab{display:inline-block;margin:0 var(--sp-1) var(--sp-1) 0;line-height:1.4;}
@media (max-width:600px){.mfb-tabs{display:flex;flex-wrap:nowrap !important;overflow-x:auto;max-width:100%;padding-bottom:var(--sp-1);gap:var(--sp-1);}.mfb-tabs .mfb-tab{margin:0;}}
.mfb-sel,.mfb-search{font-family:var(--font-mono);font-size:var(--fs-xs);padding:var(--sp-1) var(--sp-2);border:1px solid var(--control);border-radius:var(--radius);background:var(--card);color:var(--ink);}
/* The changelog archive's month links (src/changelog.js .cl-months): inline items in a balanced block, so any month count
   wraps into even rows, never a last row of one month. */
ul.cl-months{display:block;text-wrap:balance;}
ul.cl-months>li{display:inline-block;margin:0 var(--sp-4) var(--sp-2) 0;}
/* The search field is never narrower than its placeholder ("search sellers", in mono): it takes a row of its own before it would clip it. */
.mfb-search{flex:1;min-width:calc(17ch + var(--sp-5));}
/* The keyboard sheets (/js/site-keys.js): "/" or Ctrl-K opens the tool search, "?" the shortcuts. A modal dialog on the card ground. */
.ml-dlg{width:min(640px,calc(100% - var(--sp-6)));max-height:calc(100vh - var(--sp-9));margin:12vh auto auto;padding:var(--sp-5);border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);color:var(--ink);box-shadow:var(--shadow-lg);overflow:auto}
.ml-dlg-sm{width:min(420px,calc(100% - var(--sp-6)))}
.ml-dlg::backdrop{background:rgba(11,12,14,.45)}
.ml-dlg-head{display:flex;align-items:center;justify-content:space-between;gap:var(--sp-3);margin:0 0 var(--sp-4)}
.ml-dlg-h{font-size:var(--fs-xl);font-weight:700;line-height:1.25;margin:0;color:var(--ink)}
.ml-dlg-input{width:100%;min-width:0;min-height:44px;font-family:var(--font-body);font-size:var(--fs-md);padding:var(--sp-2) var(--sp-3);border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink)}
.ml-dlg-list{list-style:none;margin:var(--sp-3) 0 0;padding:0}
.ml-dlg-list:empty{display:none}
.ml-dlg-row{display:flex;align-items:baseline;justify-content:space-between;gap:var(--sp-3);min-height:44px;padding:var(--sp-2) var(--sp-3);border-bottom:1px solid var(--hairline);color:var(--ink);text-decoration:none}
.ml-dlg-row:hover,.ml-dlg-row:focus-visible{background:var(--card-zebra)}
.ml-dlg-name{font-size:var(--fs-md);font-weight:600;min-width:0}
.ml-dlg-route{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);white-space:nowrap}
.ml-dlg-status{font-size:var(--fs-sm);color:var(--muted);margin:var(--sp-3) 0 0}
.ml-dlg-status:empty{display:none}
.ml-dlg-keylist{margin:0;padding:0}
.ml-dlg-keylist>div{display:flex;align-items:center;justify-content:space-between;gap:var(--sp-4);min-height:44px;border-bottom:1px solid var(--hairline)}
.ml-dlg-keylist>div:last-child{border-bottom:0}
.ml-dlg-keylist dd{margin:0;font-size:var(--fs-md);color:var(--muted)}
.ml-dlg-keys{font-size:var(--fs-sm);color:var(--muted);white-space:nowrap}
.ml-dlg kbd{display:inline-block;min-width:24px;padding:0 var(--sp-2);border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink);font-size:var(--fs-sm);line-height:1.6;text-align:center}
@media (max-width:600px){.ml-dlg-route{display:none}.ml-dlg{margin-top:var(--sp-5)}}
`;
// The shell stylesheet as pages send it: LEDGER_CSS without its comments,
// which are notes for this source (about a third of the sheet) and were sent,
// gzipped, on every page. LEDGER_CSS itself stays the readable text the token
// and theme suites read. One pass that steps over quoted values, so a comment
// opener inside a string is kept; an unclosed comment is kept as it is.
export function cssWithoutComments(css) {
  let out = "", i = 0, from = 0;
  while (i < css.length) {
    const c = css[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c && css[j] !== "\n") j += css[j] === "\\" ? 2 : 1;
      i = j + 1;
    } else if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) break;
      out += css.slice(from, i);
      i = from = end + 2;
    } else i++;
  }
  return (out + css.slice(from)).replace(/\n[ \t]*(?=\n)/g, "");
}
export const LEDGER_CSS_SENT = cssWithoutComments(LEDGER_CSS);

// ---------------------------------------------------------------------------
// Nav (sticky, every page)
// ---------------------------------------------------------------------------

// Three zones, divider after zone1 and after zone2: sell/x402/mpp/leaderboard
// | our tools | docs (Aug 2026 revamp — SEO-focused redesign; split into two
// top-level marketplace words 2026-08-17 so both protocols Agent402 indexes
// are equally visible, not one word doing double duty). "sell", "x402" and
// "mpp" stay hover-dropdown TRIGGERS (see PANEL_HTML below): the flat 6-item
// nav in the design spec has no dropdown markup at all, but that structure -
// by-chain rows, smart order router, playground, tollbooth, contribute - was
// itself a deliberate UI/UX pass this same month (see
// chainRowHtml/marketPanelNav/sellPanelHtml below), and dropping it would
// silently remove those pages' most direct desktop-nav path. Decision: adopt
// the new visual language and item SET, keep the dropdown mechanism. "our
// tools" is a new panel (see ourToolsPanelNav) housing catalog/skills/
// playground/pricing, which have no top-level slot in the new 6-item design.
// Ops proof pages (revenue, status) still live in the footer + mobile "More"
// group. The former combined "x402 + mpp" explainer link is gone from the
// top level now that both protocols have their own marketplace word - each
// panel's own footer carries a "what is x402/mpp" row instead (see
// marketPanelNav/mppPanelNav), keeping the top-level word count unchanged
// (was 6, now 7: sell / x402 / mpp / leaderboard / our tools / 101 / docs).
// Agent402 Decide rides the chrome only once its tools are in the catalog, so
// no page links a product that answers 404. The server sets this at boot.
let DECIDE_LIVE = false;
export function setDecideLive(v) { DECIDE_LIVE = Boolean(v); }
export function decideLive() { return DECIDE_LIVE; }
const DECIDE_NAV_ITEM = { href: "/decide", label: "Decide", section: "decide" };

const NAV_ZONES = [
  [
    // Buy side: our tools, the report products (/reports also offers
    // monitors), then every seller's.
    { href: "/tools", label: "Tools", panel: "tools" },
    // /monitors is the report products' recurring form: it lights Reports.
    { href: "/reports", label: "Reports", section: "reports" },
    // ONE marketplace word: the x402 index, the MPP index and the leaderboard
    // are three views of the same seller set and live in one dropdown.
    { href: "/marketplace", label: "Marketplace", panel: "marketplace", icon: "market", title: "x402 and MPP marketplaces" },
  ],
  [
    { href: "/sell", label: "Sell", panel: "sell" },
    // Docs carries the build pages and the concept pages. The case for paying
    // here is the home page itself (/#why), so it has no nav entry. Last item,
    // so its panel opens right-aligned.
    { href: "/docs", label: "Docs", panel: "docs", align: "end" },
  ],
  // The plain links after the dropdowns, in this order: Credits (the card path
  // for a caller with no wallet, only while credits are on sale: an item marked
  // `sales` is read from creditsSalesEnabled() on every render), Pricing,
  // Company, Status and Live. No panel repeats them. Company and Status
  // (`menu`) are rows of the tap menu and links in every page's footer, not
  // words in the desktop bar: the bar holds the keyboard budget, fewer than 15
  // Tab presses from a fresh load to the page's own content with every switch
  // on (scripts/test-a11y-controls.js counts it with Decide live and credits on sale).
  [
    { href: "/credits", label: "Credits", sales: true },
    { href: "/pricing", label: "Pricing" },
    { href: "/company", label: "Company", menu: true },
    { href: "/status", label: "Status", menu: true },
    // The live payments view (its own host): every x402 and MPP settlement as it lands.
    // The hosted service's own view, so only the hosted service links it.
    { href: "https://live.agent402.tools", label: "Live", live: true },
  ],
];

// The header's one primary action: the home hero's own primary, so a
// newcomer sees the same next step on every page. Left out on the home page,
// where the hero carries it (one primary per view).
export const NAV_PRIMARY_ACTION = Object.freeze({ href: "/start", label: "Add to your agent" });

// Fallback by-chain rows used whenever no live index-snapshot data is wired
// (offline unit tests, early boot, a throwing/null provider) - the dropdown
// and footer still get real, crawlable links, just without seller counts.
// Every rail has a live market page (/base, /solana, ..., /robinhood) - this
// fallback lists every one, read from RAILS in its order, so a rail that
// graduates (src/rails.js) is listed with no edit here.
let STATIC_CHAINS = RAILS.map((r) => ({ label: railKey(r), href: `/${railKey(r)}` }));
// A self-hosted copy links the chains it accepts (src/rails.js setOwnRails).
onOwnRails(() => { STATIC_CHAINS = liveRails().filter(railHasPage).map((r) => ({ label: railKey(r), href: `/${railKey(r)}` })); });

// Per-chain seller counts/health for the index dropdown + footer are live
// data (crawler + index snapshot), but nav() renders on every page - including
// offline unit tests with no crawler running. server.js wires a provider once
// real data exists; until then (or if it throws) nav() falls back to
// STATIC_CHAINS so it never crashes and never blocks a page render.
let navDataProvider = null;
// The brand mark (src/brand-mark.js, the art of /logo.svg), drawn inline at
// nav/footer size: no request and no font. `id` is kept for callers; the
// mark carries no ids, so two on one page never clash.
export function brandMark(size, _id) {
  // A self-hosted server with a name of its own shows a plain mark (src/site-brand.js).
  return ownSiteName() ? plainMarkInline(size) : brandMarkSvg(size);
}

export function setNavIndexProvider(fn) { navDataProvider = fn; }

// Section meta: short mono tags under a heading ("free listing · nothing
// deducted"). Each tag stays on one line and the row wraps between tags, so a
// tag never splits and nothing floats beside the heading.
export function sectionMeta(tags, style = "") {
  return `<div class="ml-meta"${style ? ` style="${style}"` : ""}>${tags.map((t) => `<span>${t}</span>`).join("")}</div>`;
}

function chainRows() {
  try {
    const data = navDataProvider && navDataProvider();
    if (data && Array.isArray(data.chains) && data.chains.length) {
      // Scale rule: EVERY live rail gets a row while the rail count stays
      // human-sized (16; twelve live rails plus room, see #469); only past that does
      // the list truncate to the top 12 with the "all sellers" row carrying
      // the rest. The previous >9 → slice(0,7) rule silently dropped Stellar,
      // Algorand, and Robinhood from the dropdown AND the mobile menu the
      // moment rail #10 shipped - the exact failure its own comment said it
      // was preventing. A ceiling must sit ABOVE the roster it protects.
      const chains = data.chains.length > 16 ? data.chains.slice(0, 16) : data.chains;
      return { chains, live: true };
    }
  } catch { /* provider threw - fall back to the static list below */ }
  return { chains: STATIC_CHAINS, live: false };
}

function chainRowHtml(c, live) {
  if (!live) {
    // No provider data at all - a plain link, never a fabricated count.
    return `<a href="${esc(c.href)}" class="mlnav-row mlc-plain">${esc(c.label)}</a>`;
  }
  const known = typeof c.sellers === "number" && c.healthy !== false;
  if (known) {
    const fmt = (n) => Number(n).toLocaleString("en-US");
    // Sellers (green health dot) + tool depth on that chain, when we have it -
    // the two numbers an agent picks a chain on. Tools omitted (not zeroed) if
    // the count is missing, never a fabricated 0.
    const toolsSpan = typeof c.tools === "number" && c.tools > 0
      ? `<span class="mlnav-faint">${fmt(c.tools)} tool${c.tools === 1 ? "" : "s"}</span>`
      : "";
    return `<a href="${esc(c.href)}" class="mlnav-row"><span class="mlc-b">${esc(c.label)}</span><span class="mlc-pair"><span class="mlc-health mlc-ok"><span class="mlc-dot"></span>${fmt(c.sellers)} seller${c.sellers === 1 ? "" : "s"}</span>${toolsSpan}</span></a>`;
  }
  // Provider returned this chain but its data failed - honesty rule:
  // "unavailable", never zero.
  return `<a href="${esc(c.href)}" class="mlnav-row"><span class="mlc-b">${esc(c.label)}</span><span class="mlc-health mlc-faint"><span class="mlc-dot"></span>unavailable</span></a>`;
}

// One source for every menu (navPanels): the desktop dropdown panels and the
// tap menu render the same rows, in the same order, with the same sentence-case
// labels, so the two never drift. A row is [href, label, note, { sep }]; a link
// off this site carries an arrow (↗) and rel="noopener". Each destination is
// listed once: Pricing and Status are header or tap-menu links, so no panel repeats them,
// and a panel's index page is its first row, not a second footer link.
const OFF_SITE = /^https?:\/\//i;
const extMark = (href) => (OFF_SITE.test(href) ? `<span class="ml-ext" aria-hidden="true"> ↗</span>` : "");
const extRel = (href) => (OFF_SITE.test(href) ? ' rel="noopener"' : "");
function navPanels() {
  const aws = awsPresence();
  return {
    tools: { width: "mlc-w280", cols: [[{ label: "OUR 500+ TOOLS", rows: [
      ["/tools", isHostedService() ? "Agent402 tools" : "All tools", "browse by category"],
      ["/skills", "Skill packs", "one payment, several tools"],
      ["/ai-chat", "AI chat", "OpenAI and Anthropic formats"],
      ["/images-and-video", "Images and video", "from a prompt"],
      ["/markets", "Blockchain data", "SQL · funding · pegs"],
      ["/tools/category/llm", "LLM gateway", "every model route"],
      ["/weather", "Weather", "forecasts · history · site risk"],
      ["/speech", "Speech and transcription", "text-to-speech · audio to text"],
      ["/alerts", "Alerts", "a signed POST when it changes"],
      ["/memory", "Memory", "state kept between runs"],
      ["/tools/category/crypto", "Crypto, DeFi and Solana", "perps · yields · token risk"],
      ["/playground", "Playground", "try free · PoW"],
    ] }]] },
    // Marketplaces only: the x402 index, the MPP index, the leaderboard and the
    // transactions ledger are views of one seller set. Explainers live under Docs.
    marketplace: { width: "mlc-w340", cols: [[{ label: "SELLERS, INDEXED AND VERIFIED", rows: [
      ["/marketplace", "Sellers by chain", "every indexed x402 seller"],
      ["/mpp-marketplace", "MPP sellers", "verified sellers"],
      ["/leaderboard", "Leaderboard", "settled on-chain"],
      ["/revenue", "Transactions", "every settlement on our rails"],
      ["/marketplace/tools", "Tool directory", "ours + third-party", { sep: true }],
      // Only while the request board is on (src/request-board-switch.js).
      ...(requestBoardOn() ? [[BOARD_PAGE_PATH, BOARD_NAV_LABEL, BOARD_NAV_NOTE]] : []),
    ] }]], foot: ["/guides/smart-order-router", "Route a task to a proven seller"] },
    sell: { width: "mlc-w330", cols: [[{ label: "FOR API SELLERS - GET PAID PER CALL", rows: [
      ["/sell", "List your API", "free · health-ranked"],
      ["/tollbooth", "Tollbooth", "pay-per-crawl"],
      ["/contribute", "Contribute a tool", "add a tool to the open catalog"],
      // Only while an ad is sold here. It stays when every place is taken: the order page says when one opens.
      ...(sellerAdsForSale() ? [[SELLER_ADS_PATH, "Advertise your service", "optional · labeled ad"]] : []),
    ] }]] },
    // Docs: Build on the left; Learn and Updates on the right.
    docs: { width: "mlc-w560", cols: [
      [{ label: "BUILD", rows: [
        [NAV_PRIMARY_ACTION.href, NAV_PRIMARY_ACTION.label, "Claude, Grok Build"],
        ["/docs", "Docs", "API, MCP, SDKs"],
        ["/quickstart", "Quickstart", "first paid call"],
        ["/how-to-pay", "How to pay", "every rail, step by step"],
        ...(aws ? [[aws.guidePath, "AWS Marketplace", "pay on your AWS bill"]] : []),
        ["/integrations", "Integrations", "frameworks"],
        ["/x402-test", "Test your client", "refusal diagnostics"],
        ["/llms.txt", "llms.txt", "for agents"],
      ] }],
      [{ label: "LEARN", rows: [
        ["/101", "x402 & MPP 101", "walkthrough"],
        ["/agentic-finance", "Agentic finance", "the category"],
        ["/glossary", "Glossary", "the terms"],
        ...(bundledDocsShown() ? [["/guides", "Guides", "hosts, router, selling"]] : []),
        ...(guideText("shown") ? [[GUIDE_SITE, GUIDE_SITE_NAME, "x402 and MPP guide"]] : []),
      ] },
      { label: "UPDATES", rows: [
        // The hosted company's own posts and release notes (src/operator-identity.js).
        ...(isHostedService() ? [["/blog", "Blog", "posts"], ["/changelog", "Changelog", "what shipped"]] : []),
        ["/proof", "Receipts", "calls vs quotes"],
      ] }],
    ] },
  };
}

function panelRowHtml([href, label, note, opts = {}]) {
  return `<a href="${esc(href)}"${extRel(href)} class="mlnav-row${opts.sep ? " mlnav-row--sep" : ""}"><span class="mlc-b">${esc(label)}${extMark(href)}</span><span class="mlnav-faint">${esc(note || "")}</span></a>`;
}
function panelHtml(name) {
  const p = navPanels()[name];
  const colHtml = (groups) => groups.map((g) => `<span class="mlnav-label">${esc(g.label)}</span>\n${g.rows.map(panelRowHtml).join("\n")}`).join("\n");
  const body = p.cols.length > 1
    ? `<span class="mlnav-cols">${p.cols.map((c) => `<span class="mlc-col">${colHtml(c)}</span>`).join("")}</span>`
    : colHtml(p.cols[0]);
  const foot = p.foot ? `\n<a href="${esc(p.foot[0])}" class="mlc-panel-foot"><span class="mlc-b">${esc(p.foot[1])}</span><span class="mlc-arrow">→</span></a>` : "";
  return `<span class="mlnav-dd">
              <span class="mlc-panel ${p.width}">
${body}${foot}
              </span>
            </span>`;
}

const PANEL_HTML = { marketplace: () => panelHtml("marketplace"), sell: () => panelHtml("sell"), tools: () => panelHtml("tools"), docs: () => panelHtml("docs") };

// Sections own URLs (sectionFor): the header lights the section a page sits in,
// the tap menu opens that section's group, and the section tabs and the
// breadcrumb read the same map. A path outside every section is top level
// (/pricing, /company, the legal pages): it lights its own link, if any.
const SECTION_RULES = [
  ["tools", /^\/(tools|skills)(\/|$)/, ["/playground", "/sdk-playground", "/weather", "/speech", "/alerts", "/memory", "/markets", "/ai-chat", "/images-and-video", "/free-tools"]],
  ["reports", /^\/(reports|monitors)(\/|$)/, []],
  ["marketplace", /^\/marketplace(\/|$)/, ["/mpp-marketplace", "/leaderboard", "/revenue"]],
  ["sell", /^\/(sell|tollbooth|contribute)(\/|$)/, []],
  ["docs", /^\/(docs|integrations|guides|learn|blog|changelog|aws)(\/|$)/, ["/start", "/quickstart", "/how-to-pay", "/101", "/what-is-x402", "/what-is-mpp", "/agentic-finance", "/glossary", "/proof", "/x402-test", "/workflows", "/recipes", "/faq", "/tempo"]],
  ["decide", /^\/decide(\/|$)/, []],
];
/** The section a path belongs to ("tools", "reports", "marketplace", "sell",
 *  "docs", "decide"), or null for a top-level page. Trailing slashes and a
 *  query are ignored; an odd value never throws. */
// A request path is caller input: it is read up to PATH_READ_MAX characters,
// cut at its query or fragment, and its trailing slashes trimmed by a loop
// (a /\/+$/ replace is quadratic on a long run of slashes, and the shell reads
// the section many times a render).
const PATH_READ_MAX = 2048;
export function pathKey(path) {
  let s = String(path ?? "");
  if (s.length > PATH_READ_MAX) s = s.slice(0, PATH_READ_MAX);
  const q = s.search(/[?#]/);
  if (q >= 0) s = s.slice(0, q);
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end) || "/";
}
// One render asks for the same path's section many times: the last answer is
// kept for a second (a chain page added since is read again after it).
let sectionMemo = { key: undefined, section: null, at: 0 };
export function sectionFor(path) {
  let p;
  try { p = pathKey(path); } catch { return null; }
  const now = Date.now();
  if (sectionMemo.key === p && now - sectionMemo.at < 1000) return sectionMemo.section;
  const section = sectionOfKey(p);
  sectionMemo = { key: p, section, at: now };
  return section;
}
function sectionOfKey(p) {
  if (!p.startsWith("/")) return null;
  for (const [name, re, exact] of SECTION_RULES) if (re.test(p) || exact.includes(p)) return name;
  // Every chain page is a marketplace view (a new rail needs no edit here).
  if (STATIC_CHAINS.some((c) => c.href === p) || chainRows().chains.some((c) => c.href === p)) return "marketplace";
  return null;
}
// Section tabs: a strip under the header on every page of a section that has
// more than one page to move between (Tools, Reports, Marketplace, Sell; Docs has
// its sidebar and Decide one page). The tabs are the section's own menu rows
// (navPanels), so a tab never leaves its section and never names a page twice.
// The tab whose page this is, or the nearest one above it (/tools for a tool
// page, Sellers by chain for a chain page), is marked current.
const REPORTS_TABS = [["/reports", "Reports"], ["/monitors", "Monitors"]];
export function sectionTabs(path) {
  const section = sectionFor(path);
  const panel = section && section !== "docs" ? navPanels()[section] : null;
  const rows = section === "reports" ? REPORTS_TABS : panel ? panel.cols.flat().flatMap((g) => g.rows).filter(([h]) => sectionFor(h) === section) : [];
  if (rows.length < 2) return "";
  const p = pathKey(path) === SELLER_AD_MANAGE_PATH ? SELLER_ADS_PATH : pathKey(path); // a seller's private ad page sits under Advertise
  const exact = rows.find(([h]) => h === p);
  const near = exact || rows.filter(([h]) => p.startsWith(`${h}/`)).sort((a, b) => b[0].length - a[0].length)[0] || (section === "marketplace" ? rows.find(([h]) => h === "/marketplace") : null);
  const name = { tools: "Tools", reports: "Reports", marketplace: "Marketplace", sell: "Sell" }[section];
  const tabs = rows.map(([h, label]) => `<a href="${esc(h)}"${near && near[0] === h ? ` aria-current="${exact && pathKey(path) === p ? "page" : "true"}"` : ""}>${esc(label)}</a>`).join("");
  return `<nav class="ml-tabs" aria-label="${esc(name)} pages"><div class="ml-tabs-in">${tabs}</div></nav>`;
}

// The path the page is rendered for: the page's own activePath when it names
// one, else the request path (renderPathStore), so a module that passes no
// activePath still lights its section.
// Tabs read the request path first (a tool page passes activePath /tools, but
// its tab is chosen from where it sits), else the page's activePath.
// A page that is no page (a 404: NOT_FOUND_PATH) is rendered for no path at
// all, never the request's: an unknown address under a section reads exactly
// as any unknown address does (no section lit, no tabs).
export const NOT_FOUND_PATH = "__notfound__";
function tabsPath(activePath) {
  if (activePath === NOT_FOUND_PATH) return "";
  let store = "";
  try { store = renderPathStore.getStore() || ""; } catch { /* no store in a unit render */ }
  return store || (activePath && activePath !== "__none__" ? activePath : "");
}
function currentPath(activePath) {
  if (activePath === NOT_FOUND_PATH) return "";
  if (activePath && activePath !== "__none__") return activePath;
  try { return renderPathStore.getStore() || ""; } catch { return ""; }
}
// The page a link names as current (aria-current="page"): the request path
// when there is one, so a page that lights its section through another
// path's activePath (/tollbooth passes "/sell") marks only its own row as the
// page and the section word as "true"; the activePath in a unit render.
function exactPath(activePath) {
  if (activePath === NOT_FOUND_PATH) return "";
  let store = "";
  try { store = renderPathStore.getStore() || ""; } catch { /* no store in a unit render */ }
  return store ? pathKey(store) : currentPath(activePath);
}

// A plain header link lights on its own page (aria-current="page") or, for a
// word that is a section (Reports, Decide), anywhere in that section
// (aria-current="true").
function directLinkHtml(l, activePath) {
  const path = currentPath(activePath);
  const exact = l.href === exactPath(activePath);
  const inSection = !exact && l.section && sectionFor(path) === l.section;
  if (l.live) return `<a class="ml-nav-link ml-nav-live" href="${l.href}" rel="noopener"><span class="ml-live-dot" aria-hidden="true"></span>${l.label}<span class="ml-ext" aria-hidden="true"> ↗</span></a>`;
  return `<a class="ml-nav-link${exact || inSection ? " ml-nav-link-on" : ""}" href="${l.href}"${exact ? ' aria-current="page"' : inSection ? ' aria-current="true"' : ""}>${l.label}</a>`;
}

// Storefront glyph marking a nav word as a MARKETPLACE (x402 / MPP indexes).
const MARKET_GLYPH = `<svg class="ml-nav-glyph" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M2 6.5 3.2 3h9.6L14 6.5"/><path d="M2 6.5c0 1.1.9 2 2 2s2-.9 2-2c0 1.1.9 2 2 2s2-.9 2-2c0 1.1.9 2 2 2s2-.9 2-2"/><path d="M3.5 8.5V13h9V8.5"/><path d="M6.5 13V10.5h3V13"/></svg>`;

// A disclosure: the section word is a plain link to its index page, and the
// caret beside it is a button that names the panel it opens (aria-controls)
// and says whether it is open (aria-expanded). The panel opens on the
// button (click, Enter, Space or ArrowDown) and on hover, never on focus
// alone, so a keyboard walks the bar word by word; Escape closes it and
// returns focus to the button (/js/site-chrome.js). With no script, hover
// opens it and the word still leads to the index page.
function groupTriggerHtml(item, active, panelHtml, current = "") {
  const glyph = item.icon === "market" ? `${MARKET_GLYPH} ` : "";
  // A title only: an aria-label would name the link something other than the word it shows (WCAG 2.5.3).
  const title = item.title ? ` title="${esc(item.title)}"` : "";
  const id = `mlnav-dd-${item.panel}`;
  const menuName = `${item.title || item.label} menu`;
  return `<span class="mlnav-g${item.align === "end" ? " mlnav-g--end" : ""} mlc-g">
        <a class="ml-nav-link${active ? " ml-nav-link-on" : ""}${item.icon ? " ml-nav-link-market" : ""}" href="${item.href}"${title}${active ? ` aria-current="${current === item.href ? "page" : "true"}"` : ""}>${glyph}${item.label}</a><button type="button" class="mlnav-toggle" tabindex="-1" aria-expanded="false" aria-controls="${id}" aria-label="${esc(menuName)}"><span aria-hidden="true" class="mlc-caret">▾</span></button>
        ${panelHtml.replace('<span class="mlnav-dd">', `<span class="mlnav-dd" id="${id}">`)}
      </span>`;
}

// A zone can mix direct links and dropdown triggers now (sell/marketplace/
// leaderboard share zone1) - render per item on whether it carries a panel,
// rather than assuming a whole zone is uniformly one or the other.
function navItemHtml(item, activePath) {
  if (!item.panel) return directLinkHtml(item, activePath);
  const path = currentPath(activePath);
  return groupTriggerHtml(item, sectionFor(path) === item.panel, PANEL_HTML[item.panel](), exactPath(activePath));
}

const mmLink = (href, label, active, extra = "") =>
  `<a href="${esc(href)}"${extRel(href)}${active ? ' aria-current="page"' : ""} class="ml-mm-link${active ? " ml-mm-active" : ""}${extra}">${esc(label)}${extMark(href)}</a>`;

// The tap menu (below 1100px, behind the burger): built from the same data as
// the header, in the header's order. The primary action first; then each
// header word: a plain link where the header has one, a collapsible group
// (<details>) holding the panel's rows where it has a dropdown, the current
// section's group open; then the plain links (Credits while on sale, Pricing,
// Company, Status, Live). Every row is at least 44px tall.
function mobileMenuHtml(activePath, credits = true) {
  const section = sectionFor(currentPath(activePath));
  const path = exactPath(activePath);
  const panels = navPanels();
  const sub = (label) => label.charAt(0) + label.slice(1).toLowerCase();
  const item = (it) => {
    if (!it.panel) return mmLink(it.href, it.label, !it.live && path === it.href, " ml-mm-top");
    const p = panels[it.panel];
    const groups = p.cols.flat();
    const rows = groups.map((g) => `${groups.length > 1 ? `<div class="ml-mm-sub">${esc(sub(g.label))}</div>` : ""}${g.rows.map(([href, label]) => mmLink(href, label, path === href)).join("")}`).join("");
    const foot = p.foot ? mmLink(p.foot[0], p.foot[1], path === p.foot[0]) : "";
    return `<details class="ml-mm-d"${section === it.panel ? " open" : ""}><summary class="ml-mm-h">${esc(it.label)}</summary><div class="ml-mm-group">${rows}${foot}</div></details>`;
  };
  const words = [...(DECIDE_LIVE ? [DECIDE_NAV_ITEM] : []), ...NAV_ZONES[0], ...NAV_ZONES[1]];
  const plain = NAV_ZONES[2].filter((it) => (!it.sales || (credits && creditsSalesEnabled())) && (!it.live || isHostedService()));
  return `<div id="ml-mobile-menu" class="ml-mobile-menu">
    ${activePath === "" ? "" : `<div class="ml-mm-cta"><a class="btn btn-primary" href="${esc(NAV_PRIMARY_ACTION.href)}">${esc(NAV_PRIMARY_ACTION.label)}</a></div>`}
    <div class="ml-mm-group">${words.map(item).join("")}</div>
    <div class="ml-mm-group ml-mm-plain">${plain.map(item).join("")}</div>
  </div>`;
}

// The header: Tools, Reports, Marketplace | Sell, Docs | Credits (while on
// sale), Pricing, Live, then the one primary action
// (NAV_PRIMARY_ACTION), which the home page leaves to its hero. `credits`
// false drops the Credits link on a page whose route credits do not pay.
function nav(activePath, credits = true) {
  const zone1 = (DECIDE_LIVE ? [DECIDE_NAV_ITEM, ...NAV_ZONES[0]] : NAV_ZONES[0]).map((item) => navItemHtml(item, activePath)).join("\n      ");
  const zone2 = NAV_ZONES[1].map((item) => navItemHtml(item, activePath)).join("\n      ");
  const zone3 = NAV_ZONES[2].filter((item) => !item.menu && (!item.sales || (credits && creditsSalesEnabled())) && (!item.live || isHostedService())).map((item) => navItemHtml(item, activePath)).join("\n      ");
  const cta = activePath === "" ? "" : `<a class="btn btn-primary btn-sm ml-nav-cta" href="${esc(NAV_PRIMARY_ACTION.href)}">${esc(NAV_PRIMARY_ACTION.label)}</a>`;
  const divider = `<span class="mlc-divider"></span>`;

  return `<nav aria-label="Main" class="mlc-nav">
  <div class="ml-nav-in mlc-navin">
    <a href="/" class="mlc-brand">
      ${brandMark(24, "n")}
      <span class="mlc-brand-name">${esc(ownSiteName() || "Agent402")}</span>
    </a>
    <div class="ml-nav-links mlc-navlinks">
      ${zone1}
      ${divider}
      ${zone2}
      ${divider}
      ${zone3}
    </div>
    <div class="mlc-navright">
      <button type="button" class="ml-theme-toggle" aria-label="Switch between dark and light theme" title="Theme">
        <svg class="ml-moon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>
        <svg class="ml-sun" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
      </button>
      ${cta}
      <button type="button" class="ml-burger" aria-label="Open menu" aria-expanded="false" aria-controls="ml-mobile-menu">
        <svg class="ml-burger-open" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18"/></svg>
        <svg class="ml-burger-close" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </div>
  </div>
  ${mobileMenuHtml(activePath, credits)}
</nav>`;
}

// ---------------------------------------------------------------------------
// Footer - compact single-row (sub-pages)
// ---------------------------------------------------------------------------

// `credits` false drops the credits link on a page whose route credits do
// not pay (a route that buys from an outside seller, an identity-bound route).
// The commit this server was built from, linked in the footer as the source
// of the running version (read once: a build's commit does not change).
const RUNNING_SOURCE = runningSourceUrl();
// `newsletter` false leaves the signup form out (a page that draws its own, or a
// notice about the newsletter itself); with it off there is none to draw.
export function ledgerFooterCompact({ credits = true, newsletter = true } = {}) {
  // Who runs this server (src/operator-identity.js): the hosted service names
  // its company; any other server names its own operator, or says it is run
  // by its operator, and carries none of the hosted company's contact links.
  const who = operatorIdentity();
  // Three rows, deliberately. The previous compact footer carried 31 links in
  // one undifferentiated wall, which is the same failure as labelling eight
  // transactions tx1..tx8: with no hierarchy nothing reads as important and
  // nothing gets clicked.
  //
  // What was dropped is still reachable - playground, skills, leaderboard,
  // integrations, transactions, glossary and agentic finance are all in the
  // sitemap and in the nav (what-is-x402 is in the sitemap and linked from the
  // glossary and learn pages), so this costs discoverability nowhere that
  // matters. `transparency` is the exception and stays: it is NOT in the
  // sitemap, so removing its only link would orphan the page outright.
  //
  // While the site names the AWS Marketplace listing (the Docs menu row on
  // every page), the footer carries AWS's mark notice on every page too.
  //
  // The agent row is untouched on purpose. Those are machine surfaces, and
  // test-mcp-self-consistency reads our published text to check an agent can
  // find what we say exists.
  return `<footer class="mlc-foot">
  <div class="mlc-foot-in">${newsletter && newsletterOn() ? `
    ${newsletterFormHtml({ source: "footer", card: false })}${newsletterScript()}` : ""}
    <div class="mlc-foot-row">
      <a href="/" class="ml-foot-brand mlc-foot-brand">${brandMark(20, "f")}<span class="mlc-foot-name">${esc(ownSiteName() || "Agent402")}</span></a>
      <span class="ml-foot-links"><a href="/reports" class="mlc-fl">reports</a><a href="/monitors" class="mlc-fl">monitors</a><a href="/tools" class="mlc-fl">tools</a>${DECIDE_LIVE ? `<a href="/decide" class="mlc-fl">decide</a>` : ""}${credits && creditsSalesEnabled() ? `<a href="/credits" class="mlc-fl">credits</a>` : ""}<a href="/pricing" class="mlc-fl">pricing</a><a href="/marketplace" class="mlc-fl">marketplace</a><a href="/revenue" class="mlc-fl">transactions</a><a href="/sell" class="mlc-fl">sell</a><a href="/docs" class="mlc-fl">docs</a><a href="/search" class="mlc-fl">search</a></span>
    </div>
    <div class="mlc-foot-row mlc-foot-rule">
      ${who.hosted ? `<span class="ml-foot-legal"><span>© ${new Date().getUTCFullYear()} <a href="https://havok.holdings" rel="noopener" class="mlc-fl-u">Havok Holdings LLC<span class="ml-ext" aria-hidden="true"> ↗</span></a></span></span>` : `<span class="ml-foot-legal"><span class="ml-foot-own">${esc(who.sentence)} It runs the open source <a href="${REPO_URL}" rel="noopener" class="mlc-fl-u">${SOFTWARE_NAME}<span class="ml-ext" aria-hidden="true"> ↗</span></a> software and is not the hosted service at ${new URL(HOSTED_ORIGIN).host}.</span></span>`}
      <span class="mlc-fgroups">
        <span class="mlc-fg"><span class="mlc-foot-kicker">help</span><span class="ml-foot-links">${who.hosted ? `<a href="mailto:help@agent402.tools" class="mlc-fl">contact</a>` : who.contactEmail ? `<a href="mailto:${esc(who.contactEmail)}" class="mlc-fl">contact</a>` : ""}<a href="/support" class="mlc-fl">support</a><a href="/refunds" class="mlc-fl">refunds</a><a href="/status" class="mlc-fl">status</a></span></span>
        <span class="mlc-fg"><span class="mlc-foot-kicker">trust</span><span class="ml-foot-links"><a href="/company" class="mlc-fl">company</a><a href="/security" class="mlc-fl">security</a><a href="/trust" class="mlc-fl">trust</a>${who.hosted ? `<a href="/transparency" class="mlc-fl">transparency</a>` : ""}<a href="/scorecard" class="mlc-fl">scorecard</a><a href="/listed" class="mlc-fl">listed</a></span></span>
        <span class="mlc-fg"><span class="mlc-foot-kicker">legal</span><span class="ml-foot-links"><a href="/privacy" class="mlc-fl">privacy</a><a href="/terms" class="mlc-fl">terms</a><a href="/terms#trademarks" class="mlc-fl">trademarks</a><a href="/accessibility" class="mlc-fl">accessibility</a><button type="button" data-analytics-choices hidden>analytics choices</button></span></span>
        <span class="mlc-fg"><span class="mlc-foot-kicker">source</span><span class="ml-foot-links">${RUNNING_SOURCE ? `<a href="${RUNNING_SOURCE}" rel="noopener" title="Source of this version" class="mlc-fl">this version<span class="ml-ext" aria-hidden="true"> ↗</span></a>` : ""}<a href="${REPO_URL}" rel="noopener" class="mlc-fl mlc-fl-icon">${GITHUB_ICON_SVG}<span>repository</span><span class="ml-ext" aria-hidden="true"> ↗</span></a>${who.hosted ? `<a href="https://x.com/Agent402Tools" rel="noopener" class="mlc-fl mlc-fl-icon">${X_ICON_SVG}<span>Follow us on X</span><span class="ml-ext" aria-hidden="true"> ↗</span></a>` : ""}</span></span>
      </span>
    </div>
    <div class="mlc-foot-row mlc-foot-gap">
      <span class="mlc-foot-kicker">for agents</span>
      <span class="ml-foot-links"><a href="/llms.txt" class="mlc-fl">llms.txt</a><a href="/openapi.json" class="mlc-fl">openapi.json</a><a href="/.well-known/x402" class="mlc-fl">.well-known/x402</a><a href="/api/pricing" class="mlc-fl">/api/pricing</a><a href="/api/stats" class="mlc-fl">/api/stats</a><a href="/api/status" class="mlc-fl">/api/status</a><a href="/x402-test" class="mlc-fl">test your client</a><a href="/crawler" class="mlc-fl">our crawler</a><a href="/SKILL.md" class="mlc-fl">SKILL.md</a><a href="/docs/webhooks" class="mlc-fl">webhooks</a></span>
    </div>${awsPresence() ? `
    <p class="ml-foot-marks">${AWS_MARK_NOTICE}</p>` : ""}
  </div>
</footer>`;
}

// ---------------------------------------------------------------------------
// Code block (DESIGN.md "Code blocks")
// ---------------------------------------------------------------------------

/**
 * One code block: a panel holding a <pre>. /js/site-chrome.js adds a copy
 * button (keyboard reachable, announced through a polite live region), so a
 * page with no script shows the plain block.
 *
 * @param {string} text           the code; escaped here unless `html` is set
 * @param {object} [o]
 * @param {string} [o.label]      a header line over the block ("terminal")
 * @param {string} [o.name]       what the copy button copies, for its accessible name
 * @param {boolean} [o.html]      `text` is markup already escaped by the caller (syntax spans)
 * @param {boolean} [o.wrap]      soft-wrap long lines instead of scrolling sideways
 * @param {string} [o.style]      inline layout for the block (margin, max-width)
 */
export function codeBlock(text, { label = "", name = "", html = false, wrap = false, style = "" } = {}) {
  // One type step for every block (--fs-sm, DESIGN.md "Code blocks"): a block takes no size of its own.
  // A block that is one address (a URL to paste, no spaces) wraps only at its seams: a <wbr> after each
  // "/" (not inside "://") and each ".", so a narrow screen never splits a word of it; copying is unchanged.
  const url = !html && /^https?:\/\/\S+$/.test(String(text));
  const cls = `ml-code${label ? " ml-code-labeled" : ""}${wrap || url ? " ml-code-wrap" : ""}`;
  const named = name || label;
  const body = url ? urlSeams(text) : html ? String(text) : esc(text);
  return `<div class="${cls}"${named ? ` data-name="${esc(named)}"` : ""}${style ? ` style="${esc(style)}"` : ""}>${label ? `<div class="ml-code-head"><span>${esc(label)}</span></div>` : ""}<pre>${body}</pre></div>`;
}
/** An address with a <wbr> after each "/" that does not start "//" and each "." between word characters, escaped. */
export function urlSeams(url) {
  return String(url).split(/(?<=[^:/]\/|\/\/|\w\.)(?=\w)/).map(esc).join("<wbr>");
}

/** Rendered markdown: every <pre> block becomes the shared code block. A
 * block codeBlock() already made is left as it is, so a page that mixes the two
 * never nests one block in another. */
const IN_CODE_BLOCK = /<div class="ml-code[^"<>]*"[^<>]*>(?:<div class="ml-code-head"><span>[^<>]*<\/span><\/div>)?$/;
export function wrapCodeBlocks(html) {
  const src = String(html);
  let out = "", at = 0;
  for (;;) {
    const open = src.indexOf("<pre", at);
    if (open < 0) break;
    if (!/[\s>]/.test(src.charAt(open + 4))) { out += src.slice(at, open + 4); at = open + 4; continue; }
    const end = src.indexOf("</pre>", open);
    if (end < 0) break;
    const wrapped = IN_CODE_BLOCK.test(src.slice(Math.max(at, open - 600), open));
    out += src.slice(at, open) + (wrapped ? src.slice(open, end + 6) : `<div class="ml-code">${src.slice(open, end + 6)}</div>`);
    at = end + 6;
  }
  return out + src.slice(at);
}

// ---------------------------------------------------------------------------
// Full HTML document shell
// ---------------------------------------------------------------------------

/**
 * Wraps page content in a complete HTML document with nav,
 * SEO metadata, design-token CSS, and optional page-specific CSS.
 *
 * @param {object} opts
 * @param {string} opts.title       - <title> tag content
 * @param {string} opts.description - meta description
 * @param {string} opts.canonical   - canonical URL
 * @param {string} opts.baseUrl     - base URL for OG image default
 * @param {string} opts.activePath  - nav link to highlight ("" for home)
 * @param {string} [opts.ogImage]   - OG image URL (defaults to baseUrl/card.png)
 * @param {object|object[]} [opts.jsonLd] - JSON-LD structured data
 * @param {string} [opts.extraCss]  - page-specific CSS
 * @param {string} [opts.robots]    - robots meta (default index,follow; pass "noindex, nofollow" for bearer-URL pages)
 * @param {string} opts.body        - main content HTML (including footer)
 */
// Social crawlers (X, Slack, Discord, …) cache the card image by its exact URL,
// so a fixed /card.png keeps showing a stale tool count long after it changes.
// The server stamps the current count here at boot; the query param makes every
// count change a new image URL, which busts those caches on the next crawl.
let ogImageVersion = "";
export function setOgImageVersion(v) { ogImageVersion = String(v || ""); }
/** The site card's address with the current version stamp, for a page that writes its own head. */
export function siteCardUrl(baseUrl) { return `${String(baseUrl || "").replace(/(?<!\/)\/+$/, "")}/card.png${ogImageVersion ? `?v=${ogImageVersion}` : ""}`; }

// Cookieless client-side analytics: $pageview + $pageleave (bounce/duration) +
// $web_vitals, loaded and ingested FIRST-PARTY through /e (the reverse proxy in
// server.js) so the browser never touches a third-party host and CSP stays at
// 'self'. persistence:'memory' means nothing is kept in the browser (no
// cookie, no storage, no per-visit id): each page view stands alone.
// autocapture + session recording are OFF. It loads only once the consent
// module grants it (assets/js/analytics-consent.js: asked first in the EU,
// the EEA, the UK and Switzerland; never with Global Privacy Control).
// Env-gated on the public project key (POSTHOG_API_KEY); renders nothing without it.
function posthogSnippet(baseUrl) {
  const key = process.env.POSTHOG_API_KEY || "";
  if (!key) return "";
  const cfg = {
    api_host: `${baseUrl}/e`,
    ui_host: "https://us.posthog.com",
    persistence: "memory",
    autocapture: false,
    capture_pageview: true,
    capture_pageleave: true,
    capture_performance: { web_vitals: true, network_timing: false },
    // Session replay is off everywhere: the counter records page views and
    // web vitals only, never what was clicked, typed or shown. The loader
    // (assets/js/posthog-loader.js) also turns it off on bearer paths, a
    // second layer should this ever change. The counter loads on bearer
    // pages too; there the loader sends no error event and no page title,
    // and on every other page it cleans an error's message and file names.
    disable_session_recording: true,
    disable_surveys: true,
  };
  // The vendor loader itself is 100% static (assets/js/posthog-loader.js);
  // only the API key and per-deployment config vary, so they ride as a JSON
  // island the loader reads at runtime instead of being templated into JS
  // text (CSP hardening, 2026-08-16).
  return jsonScriptTag("posthog-config", { key, cfg }) + `<script src="${jsSrc("posthog-loader.js")}" defer></script>`;
}
// Google Analytics 4 (2026-10-01), env-gated on GA_MEASUREMENT_ID. The loader
// (assets/js/ga-loader.js) is static and reads the id from a JSON island, as
// PostHog's does. It is left off every page whose URL is itself a bearer link
// (a paid report, a receipt, a signed alert or manage link) and off the
// operator pages, so those URLs never reach Google. Consent and
// internal-traffic tagging live in the loader.
// The bearer-page list is shared with the security headers (src/bearer-paths.js).
const GA_BEARER_PATH = BEARER_PAGE_PATH;
export function gaSnippet(canonical) {
  const id = String(process.env.GA_MEASUREMENT_ID || "").trim();
  if (!/^G-[A-Z0-9]{4,16}$/.test(id)) return "";
  let path = "/";
  try { path = new URL(canonical).pathname; } catch { /* default */ }
  // The canonical of a bearer page is its section (/reports for /r/<id>), so
  // the request path decides too (truth audit 2026-10-02: the island shipped on
  // every private-link page and only the browser loader kept Google away).
  if (GA_BEARER_PATH.test(path) || GA_BEARER_PATH.test(renderPathStore.getStore() || "")) return "";
  return '<link rel="preconnect" href="https://www.googletagmanager.com"><link rel="preconnect" href="https://www.google-analytics.com">'
    + jsonScriptTag("ga-config", { id }) + `<script src="${jsSrc("ga-loader.js")}" defer></script>`;
}

// The CDN's cookieless page-speed beacon (src/cdn-rum.js), on while
// CF_WEB_ANALYTICS_TOKEN holds a site token: the {token} island and the
// first-party loader (assets/js/cdn-rum-loader.js), which loads the beacon
// only for a visitor outside the asked-first region. The page is the same for
// every visitor, so the CDN may keep it. Never on a bearer-link or operator
// page, or a page whose query carries a credential (beaconRefusedPath): the
// beacon reports the page's address, and those addresses are credentials.
export function cdnRumSnippet(canonical) {
  const token = cdnRumToken();
  if (!token) return "";
  let path = "/";
  try { path = new URL(canonical).pathname; } catch { /* default */ }
  if (beaconRefusedPath(path) || beaconRefusedPath(renderPathStore.getStore() || "")) return "";
  return jsonScriptTag("cdn-rum-config", { token }) + `<script src="${jsSrc("cdn-rum-loader.js")}" defer></script>`;
}

// Both counters behind one consent decision (assets/js/analytics-consent.js),
// which runs first: deferred scripts run in document order, so the module is
// ready when either loader reads it. The page-speed beacon's loader keeps the
// same stored answer, so the module (its "analytics choices" button and its
// "No thanks", which /privacy offers for the beacon) renders whenever the
// beacon's loader does too. No counter and no beacon, no module.
export function analyticsSnippets(baseUrl, canonical) {
  const counters = posthogSnippet(baseUrl) + gaSnippet(canonical);
  const rum = cdnRumSnippet(canonical);
  const consent = counters || rum ? `<script src="${jsSrc("analytics-consent.js")}" defer></script>` : "";
  // The referrer class (assets/js/referrer-class.js) runs before either
  // counter reads it; it sends nothing itself.
  const referrer = counters ? `<script src="${jsSrc("referrer-class.js")}" defer></script>` : "";
  return consent + referrer + counters + rum;
}

/** The first item of every trail: the home page under its one label. */
export const HOME_CRUMB = Object.freeze(["Home", "/"]);

// Every trail runs Home / Section / [Category] / Page: a trail whose page sits
// in a section (sectionFor) and that does not already name the section's index
// gets it after Home. Applied in both breadcrumbNav and breadcrumbLd, and
// idempotent, so the visible trail and the BreadcrumbList stay one list.
const SECTION_CRUMB = { tools: ["Tools", "/tools"], reports: ["Reports", "/reports"], marketplace: ["Marketplace", "/marketplace"], sell: ["Sell", "/sell"], docs: ["Docs", "/docs"], decide: ["Decide", "/decide"] };
export function withSectionCrumb(crumbs) {
  const list = Array.isArray(crumbs) ? crumbs : [];
  if (list.length < 2 || list[0]?.[1] !== "/") return list;
  const page = String(list[list.length - 1]?.[1] || "");
  const crumb = SECTION_CRUMB[sectionFor(page)];
  if (!crumb || page.split(/[?#]/)[0] === crumb[1] || list.some((c) => c?.[1] === crumb[1])) return list;
  return [list[0], crumb, ...list.slice(1)];
}

// The shell's trail for a page that renders none (autoTrail): the page's own
// label from the menus (a panel row, a header word, a section tab, a footer
// link), else its h1. Built for the page's canonical path only when the request
// is for that path, so a bearer page (/r/<id>, canonical /reports) gets none.
const TOP_CRUMB_NAMES = { "/privacy": "Privacy", "/terms": "Terms", "/accessibility": "Accessibility", "/security": "Security", "/trust": "Trust", "/transparency": "Transparency", "/refunds": "Refunds", "/support": "Support", "/scorecard": "Scorecard", "/listed": "Where we're listed", "/faq": "FAQ", "/workflows": "Workflows", "/monitors": "Monitors", "/search": "Search", "/crawler": "Our crawler", "/dpa": "Data processing" };
function crumbNameFor(path) {
  if (TOP_CRUMB_NAMES[path]) return TOP_CRUMB_NAMES[path];
  for (const p of Object.values(navPanels())) for (const g of p.cols.flat()) for (const [h, label] of g.rows) if (h === path) return label;
  for (const it of NAV_ZONES.flat()) if (it.href === path) return it.label;
  return null;
}
// The page's first h1 as text: found with indexOf (linear on any page), its tags
// dropped by a one-pass walk, and &amp; decoded last so no entity is decoded twice.
const H1_MAX_CHARS = 4000;
export function h1Text(html) {
  const s = String(html || "");
  const lo = lowerSameLength(s);
  let i = lo.indexOf("<h1");
  while (i !== -1 && !/[\s>]/.test(lo.charAt(i + 3))) i = lo.indexOf("<h1", i + 3);
  if (i === -1) return null;
  const open = s.indexOf(">", i);
  if (open === -1) return null;
  const close = lo.indexOf("</h1>", open + 1);
  if (close === -1 || close - open > H1_MAX_CHARS) return null;
  let text = "", inTag = false;
  for (const ch of s.slice(open + 1, close)) {
    if (ch === "<") inTag = true;
    else if (ch === ">") inTag = false;
    else if (!inTag) text += ch;
  }
  const t = text.replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  return t && t.length <= 80 ? t : null;
}
// The page head (DESIGN.md "Page head"): the shell marks, once per page, the
// trail, the page's first h1 and what lies between them (and the columns the
// trail opens in, when it is the first thing on the page), so one rule set in
// LEDGER_CSS gives every page the same rhythm whatever its module set: an
// element that closes between the trail and the h1 (the trail's own wrapper)
// takes .ml-ph-out, an element the h1 sits in that opens after the trail
// takes .ml-ph-in, the h1 .ml-ph-h1 and a paragraph right under it
// .ml-ph-lede. `trailBefore`: the shell drew the trail above the content
// (autoTrail), so the content's start is the trail's end.
// Marked only when the h1 sits right under the trail (at most
// HEAD_GAP_TEXT_MAX characters of text between them), and a surface the h1
// sits in (an element that paints a background, a shadow or a border on more
// than its bottom edge) keeps its padding. One pass over the markup before the h1, linear in its length.
const HEAD_SCAN_MAX = 400_000;
const HEAD_GAP_TEXT_MAX = 240;
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TAGS = new Set(["script", "style", "textarea", "title"]);
const SURFACE_TAG = /\b(?:background(?:-color|-image)?|box-shadow|border(?:-top|-left|-right)?)\s*:|\bclass="[^"]*\b(?:report|receipt|on-panel|ml-card|ml-code|ml-cta-panel|ml-docs-main)\b/i;
function withClass(tag, cls) {
  const m = /\sclass="/i.exec(tag);
  if (m) return `${tag.slice(0, m.index + m[0].length)}${cls} ${tag.slice(m.index + m[0].length)}`;
  const name = /^<[a-zA-Z][a-zA-Z0-9-]*/.exec(tag)[0];
  return `${name} class="${cls}"${tag.slice(name.length)}`;
}
// Read the markup up to the page's first h1: where the trail and the h1 are,
// the h1's open ancestors, the trail's ancestors, and the elements that sit
// whole between the trail and the h1 beside the h1 (its siblings). null when
// the page has no h1 under a trail.
function readPageHead(s, trailBefore) {
  const h1m = /<h1(?=[\s>])[^>]*>/i.exec(s.length > HEAD_SCAN_MAX ? s.slice(0, HEAD_SCAN_MAX) : s);
  if (!h1m) return null;
  const h1At = h1m.index;
  let trailStart = -1, trailEnd = 0;
  if (!trailBefore) {
    const at = s.lastIndexOf('aria-label="Breadcrumb"', h1At);
    if (at < 0) return null;
    trailStart = s.lastIndexOf("<nav", at);
    const close = s.indexOf("</nav>", at);
    if (trailStart < 0 || close < 0 || close > h1At) return null;
    trailEnd = close + 6;
  }
  // The text between the trail and the h1: a page whose h1 is not right under its trail is left as it is.
  let gapText = 0;
  for (const part of textPartsOutsideTags(s.slice(trailEnd, h1At))) { gapText += part.replace(/&[a-z#0-9]+;/gi, " ").trim().length; if (gapText > HEAD_GAP_TEXT_MAX) return null; }
  const tags = htmlTagReader(s);
  const lower = lowerSameLength(s);
  const root = { name: "#root" };
  const stack = [];
  const outs = [];
  const between = [];
  let trailAncestors = trailBefore ? new Set() : null;
  let t, from = 0;
  while ((t = tags.nextTag(from)) && t.index < h1At) {
    from = t.end;
    if (!t.name) continue;
    const name = t.name.toLowerCase();
    const tag = s.slice(t.index, t.end);
    if (!t.closing) {
      if (t.index === trailStart) trailAncestors = new Set(stack);
      if (RAW_TAGS.has(name)) { const end = lower.indexOf(`</${name}`, from); if (end < 0) return null; from = end; continue; }
      if (VOID_TAGS.has(name) || tag.endsWith("/>")) continue;
      stack.push({ name, at: t.index, tag, parent: stack[stack.length - 1] || root });
      continue;
    }
    let i = stack.length - 1;
    while (i >= 0 && stack[i].name !== name) i--;
    if (i < 0) continue;
    for (const el of stack.splice(i)) {
      if (el.name !== name) continue;
      if (trailAncestors && trailAncestors.has(el) && t.index >= trailEnd) outs.push(el);
      else if (trailAncestors && el.at >= trailEnd) between.push({ ...el, end: t.end });
    }
  }
  if (!trailAncestors) return null;
  const parent = stack[stack.length - 1] || root;
  return { h1At, h1Tag: h1m[0], trailStart, trailEnd, trailAncestors: [...trailAncestors], outs, ins: stack.filter((el) => el.at >= trailEnd), h1Ancestors: [...stack], siblings: between.filter((el) => el.parent === parent) };
}
// A date or other meta line set above the h1 moves right under it; an eyebrow
// (an API line, a label) stays above the h1 it labels, spaced like the trail
// (.ml-ph-kept). The head reads trail, eyebrow, h1, meta, lede. Only a short
// element beside the h1 moves; anything else between the trail and the h1
// stays where it is, and so does all of it when one of them is a line of
// figures alone (a status code).
const HEAD_META = /\bclass="[^"]*(?:date|updated|meta)/i;
const PHONE_COL_EXEMPT = /<div class="[^"]*\bs101-wrap\b/;
function moveAboveH1(s, head) {
  const textOf = (el) => textOutsideTags(s.slice(el.at, el.end)).trim();
  // A bare number (an error page's status code over its h1) is the head itself and stays; a date moves.
  if (head.siblings.some((el) => /^\d{1,4}$/.test(textOf(el)))) return s;
  const short = head.siblings.filter((el) => textOf(el).length <= 80);
  if (!short.length || short.length !== head.siblings.length) return s;
  const moving = short.filter((el) => HEAD_META.test(el.tag));
  if (!moving.length) return s;
  const lower = lowerSameLength(s);
  const h1Close = lower.indexOf("</h1>", head.h1At);
  if (h1Close < 0) return s;
  const afterH1 = h1Close + 5;
  const meta = moving.map((el) => s.slice(el.at, el.end)).join("");
  let out = "", last = 0;
  for (const el of moving) { out += s.slice(last, el.at); last = el.end; }
  out += s.slice(last);
  // Everything moved sat before the h1, so the h1 moves up by what was cut.
  const a1 = afterH1 - moving.reduce((n, el) => n + el.end - el.at, 0);
  return out.slice(0, a1) + meta + out.slice(a1);
}
export function markPageHead(html, { trailBefore = false } = {}) {
  let s = String(html ?? "");
  let head = readPageHead(s, trailBefore);
  if (!head) return s;
  // A page whose text is pinned to the date it prints (the legal pages: "last updated <date>.") keeps its
  // reading order: a line above its h1 stays there, spaced like the trail (.ml-ph-kept).
  const pinnedText = /last updated \d{4}-\d{2}-\d{2}\./.test(s);
  if (head.siblings.length && !pinnedText) {
    const moved = moveAboveH1(s, head);
    if (moved !== s) { s = moved; head = readPageHead(s, trailBefore); if (!head) return s; }
  }
  const marks = [];
  for (const el of head.outs) if (!SURFACE_TAG.test(el.tag)) marks.push([el.at, el.tag, "ml-ph-out"]);
  for (const el of head.ins) if (!SURFACE_TAG.test(el.tag)) marks.push([el.at, el.tag, "ml-ph-in"]);
  if (!trailBefore) {
    // The trail itself, and the columns it opens in when nothing comes before
    // it: the outermost starts the head at --head-top under the header (as
    // the shell's own trail does), the ones inside it add nothing.
    marks.push([head.trailStart, s.slice(head.trailStart, s.indexOf(">", head.trailStart) + 1), "ml-ph-trail"]);
    const before = head.trailAncestors.filter((el) => !SURFACE_TAG.test(el.tag));
    if (before.length === head.trailAncestors.length && !textOutsideTags(s.slice(0, head.trailStart)).trim()) before.forEach((el, i) => marks.push([el.at, el.tag, i === 0 ? "ml-ph-top" : "ml-ph-top0"]));
  }
  // On a phone the h1 starts on the gutter the brand sits on: the outermost
  // column the h1 sits in takes the gutter and the columns inside it no side
  // padding of their own, up to the first surface (a card or panel keeps its
  // inset, and so does everything inside it).
  // The named exception: the /101 deck, whose slides each set their own column (.s101-in), so its wrapper
  // must not take a gutter the other slides would add to theirs.
  let colAt = 0;
  for (const el of PHONE_COL_EXEMPT.test(s.slice(0, head.h1At)) ? [] : head.h1Ancestors) {
    if (SURFACE_TAG.test(el.tag) || /^(?:table|tbody|tr|td|ul|ol|li|dl|details|figure)$/.test(el.name)) break;
    marks.push([el.at, el.tag, colAt++ === 0 ? "ml-ph-col" : "ml-ph-col0"]);
  }
  for (const el of head.siblings) if (!SURFACE_TAG.test(el.tag)) marks.push([el.at, el.tag, "ml-ph-kept"]);
  marks.push([head.h1At, head.h1Tag, "ml-ph-h1"]);
  const close = lowerSameLength(s).indexOf("</h1>", head.h1At);
  if (close > 0) {
    // The lede is the paragraph under the h1, after a date or meta line that sits between them (its
    // text, or a row of spans); that line is marked too, so h1 to meta and meta to lede are each --h1-gap.
    const at = close + 5;
    let lede = /^(\s*)(?:(<(span|div|time|p)\b[^>]*\bclass="[^"]*(?:date|updated|meta)[^"]*"[^>]*>)(?:[^<]|<(span|time|b|strong|em)\b[^>]*>[^<]*<\/\4>)*<\/\3>\s*)?(<p(?=[\s>])[^>]*>)/i.exec(s.slice(at, at + 2048));
    // A meta line with deeper markup (a row of chips), or one a module names itself with ml-ph-meta (a
    // price badge): its close is found by depth, and it is marked like the simple line above.
    if (!lede) {
      const own = /^(\s*)(<(div|span)\b[^>]*\bclass="[^"]*(?:date|updated|meta)[^"]*"[^>]*>)/i.exec(s.slice(at, at + 4096));
      if (own) {
        // The meta line's own element (div or span) is matched as a fixed name, never a pattern built from the page.
        const name = own[3].toLowerCase() === "div" ? "div" : "span";
        const tags = htmlTagReader(s);
        let depth = 1, m, from = at + own[0].length, end = -1;
        while (depth && (m = tags.nextOpenOrClose(name, from)) && m.index < at + 4096) { from = m.end; depth += m.closing ? -1 : 1; if (!depth) end = m.end; }
        const p = end > 0 ? /^\s*(<p(?=[\s>])[^>]*>)/i.exec(s.slice(end, end + 512)) : null;
        if (p) {
          if (!/\bml-ph-meta\b/.test(own[2])) marks.push([at + own[1].length, own[2], "ml-ph-meta"]);
          marks.push([end + p[0].length - p[1].length, p[1], "ml-ph-lede"]);
        }
      }
    }
    if (lede) {
      if (lede[2]) marks.push([at + lede[1].length, lede[2], "ml-ph-meta"]);
      marks.push([at + lede[0].length - lede[5].length, lede[5], "ml-ph-lede"]);
    }
  }
  // One edit per tag (a tag may take two marks), joined in page order.
  const byAt = new Map();
  for (const [at, tag, cls] of marks) { const m = byAt.get(at); if (m) m.cls.push(cls); else byAt.set(at, { tag, cls: [cls] }); }
  const parts = [];
  let last = 0;
  for (const at of [...byAt.keys()].sort((a, b) => a - b)) { const { tag, cls } = byAt.get(at); parts.push(s.slice(last, at), withClass(tag, cls.join(" "))); last = at + tag.length; }
  parts.push(s.slice(last));
  return parts.join("");
}
// External links (DESIGN.md "Controls and focus", the spec's content rule 4):
// a link in a page body that leaves this site carries the arrow (↗, after
// its text, held to its last word) and rel="noopener", whatever module wrote
// it; a link on this site never carries the arrow. One pass over the body at
// the shell: an anchor that already shows the arrow, or that is an image or
// an icon, gets rel alone, and one that ends in the on-site arrow (→) trades
// it for this one. Text in a raw element (script, style, textarea,
// pre) is not read. This site is the page's own origin and agent402.tools
// (an absolute link a module typed for production); a subdomain such as the
// live view is another site.
const OWN_HOSTS = new Set(["agent402.tools", "www.agent402.tools"]);
function hostOf(href) { try { return new URL(href).hostname.toLowerCase(); } catch { return ""; } }
export function markExternalLinks(html, baseUrl = "") {
  const s = String(html ?? "");
  // A fast exit for a page with no absolute link (the pass below answers such a page unchanged too).
  if (!/\shref="https?:/i.test(s)) return s;
  const own = new Set(OWN_HOSTS);
  const base = hostOf(baseUrl);
  if (base) own.add(base);
  // Indexes found in `lower` slice `s`, so the copy keeps every index (src/text-fold.js).
  const lower = lowerSameLength(s);
  const tags = htmlTagReader(s);
  const skips = [];
  for (let r, from = 0; (r = tags.nextRawOrComment(from)); from = r.end) skips.push([r.index, r.end]);
  let out = "", last = 0, k = 0, noAnchorClose = Infinity;
  for (let a, from = 0; (a = tags.nextAnchor(from)); from = a.end) {
    const m = { index: a.index };
    while (k < skips.length && skips[k][1] <= m.index) k++;
    if (k < skips.length && skips[k][0] <= m.index) continue;
    const tag = s.slice(a.index, a.end);
    const href = (tag.match(/\shref="(https?:\/\/[^"]*)"/i) || [])[1];
    if (!href) continue;
    const host = hostOf(href.replace(/&amp;/g, "&"));
    if (!host || own.has(host)) continue;
    // No "</a>" after one anchor means none after any later one.
    const close = m.index < noAnchorClose ? lower.indexOf("</a>", m.index + tag.length) : -1;
    if (close < 0) { noAnchorClose = Math.min(noAnchorClose, m.index); continue; }
    let inner = s.slice(m.index + tag.length, close);
    const relM = tag.match(/\srel="([^"]*)"/i);
    // The new rel is rebuilt from the old one's plain tokens (letters and hyphens only), so no quote or
    // bracket is ever carried into the attribute, and it goes in through a function so "$" in it is not read as a pattern.
    const relTokens = relM ? relM[1].split(/\s+/).filter((t) => /^[a-z-]+$/i.test(t)) : [];
    const newRel = ` rel="${[...relTokens, "noopener"].join(" ")}"`;
    const newTag = relM ? (/\bnoopener\b/i.test(relM[1]) ? tag : tag.replace(relM[0], () => newRel)) : tag.replace(/^<a\b/i, () => '<a rel="noopener"');
    // A link that ends in the on-site arrow (→) trades it for the off-site one.
    const trail = trailingArrow(inner);
    if (trail) inner = inner.slice(0, trail.index) + trail.tail;
    const arrow = /↗|&#8599;|&#x2197;|<img\b|<svg\b/i.test(inner) || !textOutsideTags(inner).trim() ? "" : '<span class="ml-out" aria-hidden="true">&#160;↗</span>';
    out += s.slice(last, m.index) + newTag + inner + arrow;
    last = close;
  }
  return last ? out + s.slice(last) : s;
}
function autoTrail(baseUrl, canonical, content) {
  if (/aria-label="Breadcrumb"/.test(content)) return null;
  const path = canonicalPath(canonical, baseUrl);
  if (!path || path === "/" || !path.startsWith("/")) return null;
  let req = "";
  try { req = renderPathStore.getStore() || ""; } catch { /* unit render */ }
  if (req && req !== path) return null;
  const name = crumbNameFor(path) || h1Text(content);
  return name ? [HOME_CRUMB, [name, path]] : null;
}

/** The visible trail from the same [name, path] pairs breadcrumbLd reads, so
 *  the trail a reader sees and the BreadcrumbList a crawler reads name the
 *  same items in the same order. The last pair is the current page: plain
 *  text, dropped on a phone where the h1 below repeats it. */
export function breadcrumbNav(crumbs, { style = "" } = {}) {
  const list = withSectionCrumb(crumbs);
  // On a phone the trail is one link up: the parent (.ml-crumb-up) shows as
  // "← Parent" with a 44px target; Home and the rest hide with the current page.
  const up = list.length - 2;
  const links = list.slice(0, -1).map(([name, path], i) => `<a href="${esc(path)}"${i === up ? ' class="ml-crumb-up"' : ""}>${esc(name)}</a>`).join('<span class="ml-crumb-sep"> / </span>');
  const last = list[list.length - 1];
  // The separator rides inside the current crumb so it drops out with it on a
  // phone. Its leading space is a no-break space: an inline-block strips plain
  // white space at the start of its line, which set the slash flush against
  // the link before it ("crypto/ Hash").
  const cur = last ? `<span class="ml-crumb-cur" aria-current="page">${links ? "&#160;/ " : ""}${esc(last[0])}</span>` : "";
  return `<nav class="ml-crumb ml-crumb-nav" aria-label="Breadcrumb"${style ? ` style="${esc(style)}"` : ""}>${links}${cur}</nav>`;
}
/** The visible trail for a page whose JSON-LD already carries a
 *  BreadcrumbList (a block of it, or a node in a @graph); "" when none. */
export function breadcrumbNavFromLd(baseUrl, jsonLd, opts) {
  const blocks = (Array.isArray(jsonLd) ? jsonLd : [jsonLd]).flatMap((j) => (j && Array.isArray(j["@graph"]) ? j["@graph"] : [j]));
  const bl = blocks.find((j) => j && j["@type"] === "BreadcrumbList" && Array.isArray(j.itemListElement));
  if (!bl) return "";
  const pathOf = (item) => { const u = String(item?.["@id"] || item || ""); return (u.startsWith(baseUrl) ? u.slice(baseUrl.length) : u) || "/"; };
  return breadcrumbNav(bl.itemListElement.map((e) => [e.name, pathOf(e.item)]), opts);
}
/** Both halves of one trail: { nav, ld }. */
export function breadcrumbTrail(baseUrl, crumbs, opts) {
  return { nav: breadcrumbNav(crumbs, opts), ld: breadcrumbLd(baseUrl, crumbs) };
}

/** BreadcrumbList JSON-LD from [name, path] pairs (path relative to baseUrl). */
export function breadcrumbLd(baseUrl, crumbs) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: withSectionCrumb(crumbs).map(([name, path], i) => ({ "@type": "ListItem", position: i + 1, name, item: `${baseUrl}${path}` })),
  };
}

/** The site path a canonical names ("/" for the home page), or null. */
function canonicalPath(canonical, baseUrl) {
  const c = String(canonical || "");
  if (!c) return null;
  if (baseUrl && c.startsWith(baseUrl)) return c.slice(baseUrl.length).split(/[?#]/)[0] || "/";
  try { return new URL(c).pathname || "/"; } catch { return null; }
}
/** Paths that carry the "Agent402 on Base" application node: the home page
 *  and the Base marketplace page, the two pages it describes. */
export const BASE_APP_LD_PATHS = new Set(["/", "/base"]);

// The header a page in the middle of a sign-in draws in place of the site nav
// (`minimal`): the brand alone, no link and no menu, so nothing on it leads
// the person away before the step is done.
function minimalHeader() {
  return `<header class="mlc-minhead">
  <div class="mlc-minhead-in">
    ${brandMark(24, "n")}
    <span class="mlc-brand-name">${esc(ownSiteName() || "Agent402")}</span>
  </div>
</header>`;
}

/** The site search endpoint and its methods, for an agent that reads only the
 *  page it landed on (src/well-known-search.js). Never on an operator page. */
export function agentSearchMeta(baseUrl) {
  return `<meta name="agent:search" content="${esc(`${baseUrl || ""}${WELL_KNOWN_SEARCH_PATH}`)}">\n<meta name="agent:search-method" content="${esc(SEARCH_ADVERTISED_METHODS)}">\n`;
}
/** A page body as its content and what follows it. Pages write the site footer
 *  at the end of their body; the shell closes <main> before it, so the footer
 *  is a landmark of its own and the order of the document stays the page's. */
function splitAtFooter(body) {
  const html = String(body ?? "");
  const at = html.lastIndexOf("<footer ");
  return at < 0 ? [html, ""] : [html.slice(0, at), html.slice(at)];
}
// A page's other representations (the markdown copy of a tool, guide or doc
// page: src/markdown-negotiation.js), one <link rel="alternate"> each.
function alternateLinks(alternates) {
  if (!Array.isArray(alternates)) return "";
  return alternates.filter((a) => a && a.href && a.type).map((a) => `<link rel="alternate" type="${esc(a.type)}" href="${esc(a.href)}">\n`).join("");
}
export function ledgerShell({ title: rawTitle, description: rawDescription, canonical, baseUrl, activePath = "", ogImage, jsonLd, extraCss = "", body, robots = "index, follow, max-image-preview:large", mpp = mppOffered(), article = null, minimal = false, credits = true, alternates = [], styleRules: movedRules = null, stylesMoved = false, splice = null }) {
  // `splice` ({ mark, html }): a large part of the body a page built in steps.
  // The body carries `mark` in its place and the shell's passes run over the
  // body alone; the part takes the mark's place after them, so the passes
  // never hold the loop over it. The page has already put the part through
  // the same passes (moveStyleAttributes with the page's rules,
  // markExternalLinks), and it sits after the page head.
  // The snippet is derived here, once, for every page (see seo-meta.js): a
  // page author writes the paragraph, the shell serves what a search result
  // and a link preview can actually show.
  const title = metaTitle(rawTitle);
  const description = metaDescription(rawDescription);
  // An operator page is never indexed, whatever its module passed.
  const operatorPage = /^(?:https?:\/\/[^/]+)?\/__operator(?:[/?#]|$)/.test(String(canonical || ""));
  if (operatorPage) robots = "noindex, nofollow";
  // A page that names its own card keeps it; otherwise the SECTION card for the
  // page's path (src/og-cards.js), and the homepage card only when no section
  // claims the path. The version stamp rides on every variant for the same
  // reason it rides on /card.png: social crawlers cache by exact image URL.
  const section = ogImage ? null : ogSectionFor(canonical);
  const og = ogImage || (baseUrl + (section ? `/og/${section}.png` : "/card.png") + (ogImageVersion ? `?v=${ogImageVersion}` : ""));
  // Base ecosystem JSON-LD, on the home page and /base only: a
  // SoftwareApplication node with no offers repeated on every page read as one
  // invalid rich-result item per page, and the two pages it describes are
  // where a crawler looks for it.
  const baseEcosystemLd = BASE_APP_LD_PATHS.has(canonicalPath(canonical, baseUrl)) ? {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "@id": `${baseUrl}/#base-app`,
    name: `${ownSiteName() || "Agent402"} on Base`,
    applicationCategory: "BlockchainApplication",
    operatingSystem: RAILS_OS,
    description: `x402 pay-per-call agent tools settling in ${RAILS_AMP}. ${isHostedService(baseUrl) ? "Available as a Base MCP plugin (app ID 6a3dd86ca341d86b910769fb). " : ""}Gas is sponsored on EVM chains - callers need only the stablecoin.`,
    url: baseUrl,
  } : null;
  // An article page (blog, guides, learn) names its dates: og:type article and
  // article:published_time / modified_time, read from the same dates its
  // JSON-LD carries.
  // `article` takes the shape articleDates() returns ({ datePublished,
  // dateModified }); an Article node on the page that lacks a date, a
  // headline or an image gets them here, so every article states the same
  // dates its meta tags do.
  const art = article && typeof article === "object" ? article : null;
  const isoDay = (d) => (/^\d{4}-\d{2}-\d{2}/.test(String(d || "")) ? String(d) : "");
  const artPublished = art ? isoDay(art.datePublished || art.published) : "";
  const artModified = art ? isoDay(art.dateModified || art.modified) : "";
  const ARTICLE_TYPES = /^(Article|TechArticle|BlogPosting|NewsArticle)$/;
  const fillArticle = (n) => {
    if (!art || !n || typeof n !== "object" || !ARTICLE_TYPES.test(String(n["@type"] || ""))) return n;
    return {
      ...n,
      ...(n.headline ? {} : { headline: n.name || title }),
      ...(n.image ? {} : { image: og }),
      ...(n.datePublished || !(artPublished || artModified) ? {} : { datePublished: artPublished || artModified }),
      ...(n.dateModified || !artModified ? {} : { dateModified: artModified }),
    };
  };
  // Each block is its own script tag, so each needs its own @context.
  // The site entity (src/site-org.js) rides on every page, defined once: a
  // page's own copy of it is dropped, so every author or publisher reference
  // resolves to the one definition.
  const orgId = siteOrgId(baseUrl);
  const pageLd = (jsonLd ? (Array.isArray(jsonLd) ? jsonLd : [jsonLd]) : [])
    .filter((j) => !(j && typeof j === "object" && j["@id"] === orgId))
    .map((j) => (j && typeof j === "object" && Array.isArray(j["@graph"]) ? { ...j, "@graph": j["@graph"].filter((n) => !(n && n["@id"] === orgId)).map(fillArticle) } : fillArticle(j)));
  // `mpp` is the server's MPP switch (mppOffered, src/site-org.js) unless a
  // page passes its own, so the site entity names MPP only where the page may.
  // A page with no trail of its own: the shell adds one, visible and as data.
  const trail = minimal || operatorPage ? null : autoTrail(baseUrl, canonical, body);
  const hasLdTrail = pageLd.some((j) => j && (j["@type"] === "BreadcrumbList" || (Array.isArray(j["@graph"]) && j["@graph"].some((n) => n && n["@type"] === "BreadcrumbList"))));
  const autoCrumbs = trail && !hasLdTrail ? breadcrumbTrail(baseUrl, trail) : null;
  const allLd = [baseEcosystemLd, siteOrgLd(baseUrl, { mpp }), ...pageLd, autoCrumbs ? autoCrumbs.ld : null].filter(Boolean)
    .map((j) => (j && typeof j === "object" && !j["@context"] ? { "@context": "https://schema.org", ...j } : j));
  // Every "<" is escaped as \u003c, exactly as jsonScriptTag does and for the
  // same reason: JSON.stringify never escapes it, so a string field carrying
  // the literal text "</script>" would close this tag early and let whatever
  // follows execute as markup. Any page whose JSON-LD embeds text we did not
  // author (a crawled seller description, a filer name off an SEC filing) is
  // exactly that case. "<" is valid inside a JSON string and round-trips
  // through JSON.parse unchanged, so this is lossless for consumers.
  const jsonLdBlock = allLd
    .map((j) => `<script type="application/ld+json">${JSON.stringify(j).replace(/</g, "\\u003c")}</script>`)
    .join("\n");
  // The page body's style attributes become rules in the page's stylesheet
  // (src/style-attributes.js), so the served markup carries none.
  const [rawContent, rawAfterMain] = splitAtFooter(body);
  // A page that moved its own body in steps (stylesMoved, with its rules)
  // is taken as it is.
  const styleRules = stylesMoved && movedRules instanceof Map ? movedRules : new Map();
  const moved = stylesMoved ? rawContent : moveStyleAttributes(rawContent, styleRules).html;
  const passed = minimal || operatorPage ? moved : markExternalLinks(markPageHead(moved, { trailBefore: !!autoCrumbs }), baseUrl);
  const spliceAt = splice && splice.mark ? passed.indexOf(splice.mark) : -1;
  const content = spliceAt < 0 ? passed : passed.slice(0, spliceAt) + String(splice.html ?? "") + passed.slice(spliceAt + splice.mark.length);
  const afterMain = stylesMoved ? rawAfterMain : moveStyleAttributes(rawAfterMain, styleRules).html;
  const page = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<script src="${jsSrc("theme-init.js")}"></script>
<script src="${jsSrc("site-chrome.js")}" defer></script>
${operatorPage ? "" : `<script src="${jsSrc("site-keys.js")}" defer></script>
<script src="${jsSrc("webmcp.js")}" defer></script>
`}<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(brandedTitle(title))}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="${esc(robots)}">
${process.env.GOOGLE_SITE_VERIFICATION ? `<meta name="google-site-verification" content="${esc(process.env.GOOGLE_SITE_VERIFICATION)}">\n` : ""}
${canonical ? `<link rel="canonical" href="${esc(canonical)}">\n` : ""}${alternateLinks(alternates)}<meta property="og:type" content="${art ? "article" : "website"}">
${artPublished ? `<meta property="article:published_time" content="${esc(artPublished)}">\n` : ""}${artModified ? `<meta property="article:modified_time" content="${esc(artModified)}">\n` : ""}${canonical ? `<meta property="og:url" content="${esc(canonical)}">` : ""}
<meta property="og:site_name" content="${esc(ownSiteName() || "Agent402")}">
<meta property="og:title" content="${esc(brandedTitle(title))}">
<meta property="og:description" content="${esc(description)}">
${ownSiteName() ? `<meta name="twitter:card" content="summary">
` : `<meta property="og:image" content="${esc(og)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
`}${isHostedService() ? `<meta name="twitter:site" content="@Agent402Tools">
` : ""}<meta name="twitter:title" content="${esc(brandedTitle(title))}">
<meta name="twitter:description" content="${esc(description)}">
${ownSiteName() ? "" : `<meta name="twitter:image" content="${esc(og)}">
`}${isHostedService() ? `<meta name="base:app_id" content="6a3dd86ca341d86b910769fb" />
` : ""}${operatorPage ? "" : agentSearchMeta(baseUrl)}${ownSiteName() ? LEDGER_HEAD.replaceAll(`?v=${FAVICON_VERSION}"`, '?v=plain"').replace("/logo.png?v=3", "/logo.png?v=plain") : LEDGER_HEAD}
${STYLE_OPEN}${LEDGER_CSS_SENT}${extraCss}${styleRules.size ? `\n${styleRulesCss(styleRules)}` : ""}</style>
${jsonLdBlock}
${analyticsSnippets(baseUrl, canonical)}
</head>
<body class="mlc-body"><!--email_off-->
<a class="ml-skip" href="#main">Skip to content</a>
${minimal ? minimalHeader() : nav(activePath, credits)}
<main id="main" tabindex="-1">${minimal || operatorPage ? "" : sectionTabs(tabsPath(activePath))}${autoCrumbs ? `<div class="ml-crumb-auto">${autoCrumbs.nav}</div>` : ""}${content}</main>
${afterMain}
<!--/email_off--></body>
</html>`;
  // A server that is not the hosted service never prints the hosted company's
  // mailboxes: where a page tells a reader to write to one, it names this
  // server's operator instead (src/operator-identity.js).
  return isHostedService() ? page : withOperatorContacts(page);
}

// The hosted company's public mailboxes, as its pages write them. On a
// non-hosted server each becomes the operator's contact address, or a link to
// the page that says who runs the server when the operator set none.
const HOSTED_MAILBOX = /(?:help|security|safety|mike|press|legal|abuse|privacy|billing)@agent402\.tools|hello@havok\.holdings/g;
const HOSTED_MAILTO = /^mailto:(?:(?:help|security|safety|mike|press|legal|abuse|privacy|billing)@agent402\.tools|hello@havok\.holdings)/;
// Each link to one of those mailboxes becomes a link to the page that says who
// runs the server. Walked by index (one pass over the page): for each
// href="mailto:..." it finds the tag that holds it and that tag's close.
function relinkHostedMailtos(html) {
  const MARK = 'href="mailto:';
  let out = "", from = 0, at;
  while ((at = html.indexOf(MARK, from)) >= 0) {
    const open = html.lastIndexOf("<a", at);
    const openEnd = html.indexOf(">", at);
    const close = openEnd < 0 ? -1 : html.indexOf("</a>", openEnd);
    if (open < from || close < 0 || html.indexOf(">", open) !== openEnd || !HOSTED_MAILTO.test(html.slice(at + 6, at + 70))) { out += html.slice(from, at + MARK.length); from = at + MARK.length; continue; }
    const text = html.slice(openEnd + 1, close);
    out += `${html.slice(from, open)}<a href="/company#contact">${text.search(HOSTED_MAILBOX) >= 0 ? "this server's operator" : text}</a>`;
    from = close + 4;
  }
  return out + html.slice(from);
}
export function withOperatorContacts(html, who = operatorIdentity()) {
  if (who.hosted) return html;
  const address = (role) => (role.startsWith("security") && who.security?.kind === "email" ? who.security.value : who.contactEmail);
  if (who.contactEmail) return String(html).replace(HOSTED_MAILBOX, (m) => esc(address(m) || who.contactEmail));
  return relinkHostedMailtos(String(html)).replace(HOSTED_MAILBOX, "this server's operator");
}
