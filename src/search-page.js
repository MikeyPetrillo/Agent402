// /search: one box over the tools, the guides and the docs.
//
// The results are rendered on the server from a GET form, so the page works
// with no script. The tool half is the catalog ranking /api/find serves
// (findTools, in process); the guide and docs half is a term match over each
// page's title, description and headings, read once into a small index.
// Work per request is bounded: the query is cut to SEARCH_QUERY_MAX
// characters and SEARCH_TERMS_MAX terms, the index holds one entry per guide,
// explainer and docs page, and each group shows at most SEARCH_GROUP_MAX rows.
//
// The page records nothing about a query: no wish, no miss, no log line (the
// /api/find miss record is for agents asking for a tool; a reader's search
// here is not demand for one). The browser counters receive the path only,
// since their loaders drop every query parameter that is not a campaign tag.
//
// The bare /search is indexable and in the sitemap. A result URL is noindex,
// names the bare page as its canonical and is never in the sitemap.
import { freePreviewLinkHtml } from "./seller-free-preview-copy.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { findTools } from "./find.js";
import { guideSearchEntries } from "./guides.js";
import { docsSearchEntries } from "./docs.js";
import { LEARN } from "./learn.js";
import { sentenceFit } from "./seo-meta.js";
import { priceLabel, sellerOriginHref } from "./index-tools-page.js";
import { AD_BUYERS } from "./ad-countries.js";
import { AUDIENCE_DAYS } from "./ad-audience-copy.js";
import { siteOrgRef } from "./site-org.js";

export const SEARCH_PATH = "/search";
export const SEARCH_QUERY_MAX = 120;
export const SEARCH_TERMS_MAX = 12;
export const SEARCH_GROUP_MAX = 8;
// Example searches on the empty page: one that lands on tools, one on a
// guide, one on the docs.
export const SEARCH_EXAMPLES = ["pdf to markdown", "charge ai crawlers", "self hosting"];

/** The query a request carries: a string only (a repeated or nested `q` is
 *  no query), control characters dropped, spaces collapsed, cut to the cap. */
export function searchQueryOf(raw) {
  if (typeof raw !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return raw.slice(0, SEARCH_QUERY_MAX * 4).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, SEARCH_QUERY_MAX).trim();
}

const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "for", "in", "on", "with", "is", "are", "how", "do", "does", "what", "my", "i", "it", "this", "that", "by", "from", "at", "as", "be", "can"]);
// One spelling per word: lower case, a plural's "s" dropped.
const fold = (w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const wordsOf = (text) => (String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).map(fold);
/** The terms a query is matched by (bounded). */
export function searchTerms(q) {
  const out = [];
  for (const w of wordsOf(q)) {
    if (w.length < 2 || STOP.has(w) || out.includes(w)) continue;
    out.push(w);
    if (out.length >= SEARCH_TERMS_MAX) break;
  }
  return out;
}

// The page index: built on first use, one entry per page.
let pageIndex = null;
function pagesIndexed() {
  if (pageIndex) return pageIndex;
  const entry = (group, href, title, description, more = "") => ({ group, href, title, description, titleWords: new Set(wordsOf(title)), textWords: new Set(wordsOf(`${description} ${more}`)) });
  pageIndex = [
    ...guideSearchEntries().map((g) => entry("guides", `/guides/${g.slug}`, g.title, g.description, g.headings)),
    ...LEARN.map((l) => entry("guides", `/learn/${l.slug}`, l.title, l.description, `${l.term || ""} ${(l.alt || []).join(" ")}`)),
    ...docsSearchEntries().map((d) => entry("docs", d.path, d.title, d.description, d.headings)),
  ];
  return pageIndex;
}
/** Guide and docs pages matching the terms, best first, at most `max` per group. */
export function searchPages(terms, { max = SEARCH_GROUP_MAX } = {}) {
  const out = { guides: [], docs: [] };
  if (!terms.length) return out;
  // Most of the query's words must be on the page: one of one, two of three.
  const need = Math.max(1, Math.ceil(terms.length * 0.6));
  const scored = [];
  pagesIndexed().forEach((e, order) => {
    let hits = 0, score = 0;
    for (const t of terms) {
      const inTitle = e.titleWords.has(t);
      if (!inTitle && !e.textWords.has(t)) continue;
      hits++;
      score += inTitle ? 3 : 1;
    }
    if (hits >= need) scored.push({ e, score, order });
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  for (const { e } of scored) if (out[e.group].length < max) out[e.group].push({ href: e.href, title: e.title, description: e.description });
  return out;
}

/** Catalog tools for the query, from the ranking /api/find serves. A weak
 *  answer (nothing scored, or the top row misses the word that defines the
 *  task) is no result here. */
export function searchTools(q, { catalog, powSlugs, weakScore = 3, max = SEARCH_GROUP_MAX } = {}) {
  if (!catalog) return [];
  let r;
  try { r = findTools(catalog, q, { k: max, baseUrl: "", powSlugs }); } catch { return []; }
  const rows = Array.isArray(r?.results) ? r.results : [];
  if (!rows.length || !(rows[0].score >= weakScore) || r.rarestTermCovered === false) return [];
  return rows.slice(0, max).map((t) => ({ slug: t.slug, href: `/tools/${t.slug}`, title: t.name, description: sentenceFit(t.description, 200) || "", price: t.price || "" }));
}

// The sponsored card (src/sponsored-listing.js): its own labeled section after
// the results, written only when the server hands the page an ad. Its CSS is
// added with it, so a page without an ad is the same bytes as before.
// Three bands on one bordered, raised surface: the label, which is the card's
// heading and its first text ("Ad: paid for by ..."), so a reader by eye or by
// screen reader meets "Ad" before anything the payer wrote; the name, price and
// words; the disclosure. The name is the size of a result's title, never larger.
// A seller's words sit behind a rule, as a quotation; our own catalog words do not.
export const AD_CSS = `
.sp-ad{border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);}
.sp-ad h2.sp-ad-label{font-family:var(--font-body);font-size:var(--fs-sm);font-weight:700;line-height:1.4;color:var(--ink);margin:0;padding:var(--sp-3) var(--sp-5);border-bottom:1px solid var(--hairline);overflow-wrap:break-word;}
.sp-ad-body{padding:var(--sp-4h) var(--sp-5) var(--sp-5);}
.sp-ad-body h3{font-size:var(--fs-lg);font-weight:600;line-height:1.25;margin:0 0 var(--sp-1);overflow-wrap:break-word;}
.sp-ad-body h3 a{color:var(--ink);text-decoration:underline;text-decoration-color:var(--control);text-underline-offset:3px;}
.sp-ad-body h3 a:hover{text-decoration-color:var(--accent);}
.sp-ad .sp-price{white-space:normal;font-family:var(--font-body);font-size:var(--fs-base);line-height:1.4;margin:0;overflow-wrap:break-word;}
.sp-ad .sp-ad-ours{color:var(--muted);}
.sp-ad-fig{font-family:var(--font-mono);font-weight:500;color:var(--accent);}
.sp-ad-words{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:var(--sp-3) 0 0;overflow-wrap:break-word;}
.sp-ad-says{border-left:2px solid var(--control);padding-left:var(--sp-3);}
.sp-ad-who{font-weight:600;color:var(--ink);}
.sp-ad-note{font-size:var(--fs-sm);line-height:1.55;color:var(--muted);margin:0;padding:var(--sp-3) var(--sp-5) var(--sp-3h);border-top:1px solid var(--hairline);overflow-wrap:break-word;}
.sp-ad-note a{white-space:nowrap;}
@media (max-width:640px){.sp-ad h2.sp-ad-label{padding:var(--sp-3) var(--sp-4);}.sp-ad-body{padding:var(--sp-4) var(--sp-4) var(--sp-4h);}.sp-ad-note{padding:var(--sp-3) var(--sp-4) var(--sp-3h);}}
@media (pointer:coarse){.sp-ad-body h3 a{display:inline-flex;align-items:center;min-height:var(--tap-min);max-width:100%;overflow-wrap:anywhere;}}
`;
export function adCard(ad) {
  if (!ad || !Array.isArray(ad.sponsored) || !ad.sponsored[0]) return "";
  const r = ad.sponsored[0];
  const note = `<p class="sp-ad-note">${esc(r.disclosure)} <a href="${esc(ad.sponsoredPolicy)}">About ads</a></p>`;
  // A seller ad (src/seller-ads.js): the seller's own service, its words named as its own, its price in one voice with the words that say whose it is.
  if (r.outsideService === true) return `<section class="sp-group sp-ad" aria-label="Ad"><h2 class="sp-ad-label">${esc(r.label)}: ${r.freePlacement === true ? "free placement for" : "paid for by"} ${esc(r.sellerProvided.sellerName)} (${esc(r.sponsor.domain)})</h2><div class="sp-ad-body"><h3><a href="${esc(r.link)}" rel="sponsored nofollow noopener">${esc(r.sellerProvided.name)}</a></h3><p class="sp-price">${esc(r.endpoint.price)} a call when we read it, paid to that seller</p><p class="sp-ad-words sp-ad-says"><span class="sp-ad-who">The seller says:</span> ${esc(r.sellerProvided.description)}</p></div>${note}</section>`;
  // A sponsored tool of our own catalog: our price figure as a catalog row sets it, our description with no quote rule.
  return `<section class="sp-group sp-ad" aria-label="Ad"><h2 class="sp-ad-label">${esc(r.label)}: paid for by ${esc(r.sponsor?.name)}</h2><div class="sp-ad-body"><h3><a href="${esc(`/tools/${r.slug}`)}">${esc(r.name || r.slug)}</a></h3>${r.price ? `<p class="sp-price sp-ad-ours"><span class="sp-ad-fig">${esc(r.price)}</span> a call, first call free for a new wallet</p>` : ""}${r.description ? `<p class="sp-ad-words">${esc(r.description)}</p>` : ""}</div>${note}</section>`;
}

// The place left empty: our own notice that it is for sale, never labeled as a
// seller's ad, here and on the pages of src/market-ad.js (an API or MCP answer
// carries none). It is a
// dashed outline on the page ground (the rule of an empty place), with no fill
// and no accent, so the paid card's solid raised surface outranks it. Its CSS
// is added with it.
export const HOUSE_CSS = `
.sp-house{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:var(--sp-6);row-gap:var(--sp-4);border:1px dashed var(--dash);border-radius:var(--radius);padding:var(--sp-4h) var(--sp-5);}
.sp-house h2{font-size:var(--fs-lg);font-weight:700;margin:0 0 var(--sp-2);padding-bottom:0;border-bottom:0;}
.sp-house-text{min-width:0;}
.sp-house-text p{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0;overflow-wrap:break-word;}
.sp-house-reach{display:flex;flex-wrap:wrap;gap:var(--sp-3) var(--sp-6);margin:var(--sp-4) 0 0;}
.sp-house-reach div{display:flex;flex-direction:column-reverse;justify-content:flex-end;min-width:0;}
.sp-house-reach dt{font-size:var(--fs-sm);line-height:1.4;color:var(--muted);}
.sp-house-reach dd{margin:0;font-size:var(--fs-xl);font-weight:600;line-height:1.25;color:var(--ink);font-variant-numeric:tabular-nums;}
.sp-house-text p.sp-house-scope{font-size:var(--fs-sm);margin:var(--sp-2) 0 0;}
.sp-house-offer{display:flex;flex-wrap:wrap;align-items:center;gap:var(--sp-3) var(--sp-5);min-width:0;border-left:1px dashed var(--dash);padding-left:var(--sp-6);}
.sp-house-price{min-width:0;margin:0;font-size:var(--fs-sm);line-height:1.4;color:var(--muted);overflow-wrap:break-word;}
.sp-house-fig{display:block;font-size:var(--fs-xl);font-weight:600;line-height:1.25;color:var(--ink);font-variant-numeric:tabular-nums;}
@media (max-width:480px){.sp-house-reach{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));}}
@media (max-width:900px){.sp-house{grid-template-columns:minmax(0,1fr);padding:var(--sp-4) var(--sp-4);}.sp-house-offer{justify-content:space-between;border-left:0;padding-left:0;border-top:1px dashed var(--dash);padding-top:var(--sp-4);}}
`;
/** Why advertise here: this site's own counted totals (src/ad-audience.js), or "" while none is held. */
const REACH = [["pageViews", "page views"], ["toolSearches", "tool searches"], ["paidCalls", "paid calls"], ["payingWallets", "paying wallets"]];
export function houseReach(audience) {
  const held = REACH.filter(([k]) => audience?.[k]?.count > 0);
  if (!held.length) return "";
  // The line under the figures names the last AUDIENCE_DAYS days. A figure over
  // other days says which: page views by their dates (the entered figure's do
  // not move), the rest by how many.
  const n = (k) => audience[k], day = (s) => new Date(`${s}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const own = (k) => n(k).days !== AUDIENCE_DAYS || n(k).source === "analytics";
  const over = (k) => !own(k) ? "" : k === "pageViews" ? `, ${day(n(k).from)} to ${day(n(k).to)}` : `, last ${n(k).days} days`;
  const noted = held.filter(([k]) => own(k)).length;
  const span = !noted ? ` over the last ${AUDIENCE_DAYS} days` : noted < held.length ? `, last ${AUDIENCE_DAYS} days unless noted` : "";
  return `<dl class="sp-house-reach">${held.map(([k, what]) => `<div><dt>${what}${over(k)}</dt><dd>${n(k).count.toLocaleString("en-US")}</dd></div>`).join("")}</dl><p class="sp-house-scope">Whole site${span}, by agents and people. Not a promise of ad views.</p>`;
}
export const houseCard = (o) => `<section class="sp-group sp-house" aria-label="Advertise here"><div class="sp-house-text"><h2>Advertise to AI agents</h2><p>One labeled ad for your paid service. It can show to agents after matching tool searches on our API and MCP connector, and to people on this site. For ${AD_BUYERS}.</p>${houseReach(o.audience)}</div><div class="sp-house-offer"><p class="sp-house-price"><span class="sp-house-fig">${esc(o.price)}</span> for ${esc(o.days)} days, paid ${esc(o.pay || "by card")}</p><a class="btn btn-secondary" href="${esc(o.href)}">See how ads work</a></div></section>`;

const SEARCH_CSS = `
.sp-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);}
.sp-h1{font-family:var(--font-body);font-weight:800;letter-spacing:-.02em;font-size:var(--fs-3xl);line-height:1.02;margin:0 0 var(--sp-5);color:var(--ink);text-wrap:balance;overflow-wrap:break-word;}
.sp-form{display:flex;gap:var(--sp-2);flex-wrap:wrap;align-items:flex-end;max-width:820px;margin:0;}
.sp-form label{flex:1 0 100%;font-size:var(--fs-sm);font-weight:500;color:var(--ink);}
.sp-form input{flex:1 1 280px;min-width:0;font-family:var(--font-body);font-size:var(--fs-md);padding:var(--sp-3) var(--sp-3);border:1px solid var(--control);border-radius:var(--radius);background:var(--card);color:var(--ink);}
.sp-group{margin:var(--sp-7) 0 0;max-width:var(--measure);}
.sp-group h2{font-size:var(--fs-xl);font-weight:700;margin:0 0 var(--sp-1);padding-bottom:var(--sp-2);border-bottom:1px solid var(--hairline);color:var(--ink);}
.sp-list{list-style:none;margin:0;padding:0;}
.sp-list li{padding:var(--sp-4) 0;border-bottom:1px solid var(--hairline);}
.sp-list h3{font-size:var(--fs-lg);font-weight:600;margin:0 0 var(--sp-1);overflow-wrap:break-word;}
.sp-list h3 a{color:var(--ink);text-decoration:underline;text-decoration-color:var(--control);text-underline-offset:3px;}
.sp-list h3 a:hover{text-decoration-color:var(--accent);}
.sp-list p{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0;max-width:var(--measure);}
.sp-price{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);white-space:nowrap;margin:0 0 var(--sp-1);display:block;}
.sp-none{font-size:var(--fs-lg);line-height:1.55;color:var(--muted);margin:var(--sp-7) 0 0;max-width:var(--measure);overflow-wrap:break-word;}
.sp-try{margin:var(--sp-7) 0 0;}
.sp-try h2{font-size:var(--fs-xl);font-weight:700;margin:0 0 var(--sp-1);color:var(--ink);}
.sp-try ul{list-style:none;margin:0;padding:0;}
.sp-try li{padding:var(--sp-1) 0;}
.sp-try a{font-size:var(--fs-base);color:var(--ink);text-decoration:underline;text-decoration-color:var(--control);text-underline-offset:3px;}
@media (max-width:640px){.sp-wrap{padding:var(--sp-7) var(--sp-4) var(--sp-7);}.sp-form .btn{flex:1 0 100%;}}
`;

const GROUPS = [["tools", "Tools"], ["guides", "Guides"], ["docs", "Docs"]];
const row = (r) => `<li><h3><a href="${esc(r.href)}">${esc(r.title)}</a></h3>${r.price ? `<span class="sp-price">${esc(r.price)} a call</span>` : ""}${r.description ? `<p>${esc(r.description)}</p>` : ""}</li>`;
const exampleLinks = () => `<div class="sp-try"><h2>Try a search</h2><ul>${SEARCH_EXAMPLES.map((x) => `<li><a href="${SEARCH_PATH}?q=${encodeURIComponent(x)}" rel="nofollow">${esc(x)}</a></li>`).join("")}</ul></div>`;

/** Whether a page searchPage wrote found nothing of ours: then other sellers may be asked. */
export const searchMatchedNothing = (html) => html.includes(NOTHING);
const NOTHING = '<p class="sp-none" role="status">Nothing matched ';
/** The most rows of other sellers this page shows. */
export const SEARCH_OTHERS_MAX = 5;
const OTHERS_CSS = `
.sp-others-note{font-size:var(--fs-sm);line-height:1.55;color:var(--muted);margin:var(--sp-1) 0 0;}
.sp-list .sp-other{font-size:var(--fs-lg);font-weight:600;overflow-wrap:break-word;}
`;
// Rows of the tool directory (src/index-tools-page.js), in its order and by its rules: each seller's words from its
// envelope and escaped, its host, its price, and a link to the seller's origin. No rank, no verdict.
const otherRow = (t) => {
  const own = t.sellerProvided && typeof t.sellerProvided === "object" ? t.sellerProvided : {}, name = typeof own.name === "string" && own.name ? own.name : t.name;
  const calls = typeof own.sellerName === "string" && own.sellerName && own.sellerName.toLowerCase() !== String(t.sellerName).toLowerCase() ? ` (calls itself: ${esc(own.sellerName)})` : "";
  const words = typeof own.description === "string" && own.description !== name ? sentenceFit(own.description, 200) || "" : "";
  return `<li><h3 class="sp-other">${esc(name)}</h3><span class="sp-price">${esc(priceLabel(t))}, paid to that seller</span>${words ? `<p>${esc(words)}</p>` : ""}<p>Seller: <a href="${esc(sellerOriginHref(t))}" rel="noopener nofollow ugc">${esc(t.sellerName)}</a>${calls}${t.freePreview ? `. ${freePreviewLinkHtml(t.freePreview, esc)}` : ""}</p></li>`;
};
function otherSellers(others, query) {
  const rows = (Array.isArray(others?.results) ? others.results : []).filter((t) => t && t.ours !== true).slice(0, SEARCH_OTHERS_MAX);
  if (!rows.length) return "";
  return `<section class="sp-group" aria-label="Other sellers"><h2>Other sellers</h2><p class="sp-others-note">Run by other people. We do not operate or test them, and a listing is no endorsement. The words are the sellers' own.</p><ul class="sp-list">${rows.map(otherRow).join("")}</ul><p><a href="/marketplace/tools?q=${encodeURIComponent(query)}&amp;source=third-party" rel="nofollow">See them in the tool directory</a>.</p></section>`;
}

/**
 * The search page. With no query: the box and example searches. With one: the
 * matching tools, guides and docs, or a line saying nothing matched.
 *
 * @param {string} baseUrl
 * @param {object} [o]
 * @param {string} [o.q]          the query, already read by searchQueryOf
 * @param {object} [o.catalog]    the live catalog (route -> tool)
 * @param {Set<string>} [o.powSlugs]
 * @param {number} [o.weakScore]  the find score under which a tool answer is a miss
 * @param {{ results: object[], matched: number }} [o.others]  directory rows of other sellers, shown where nothing of ours matched
 * @param {string} [o.notice]     shown in place of results (a search refused for load)
 */
export function searchPage(baseUrl, { q = "", catalog = null, powSlugs, weakScore, notice = "", sponsoredFor = null, adSpace = null, others = null } = {}) {
  const query = searchQueryOf(q);
  const canonical = `${baseUrl}${SEARCH_PATH}`;
  const title = query ? `Search: ${query}` : "Search Agent402";
  const description = "Search Agent402: the tool catalog, the guides and the docs from one box.";
  let results = "";
  let adCss = "";
  if (query && notice) {
    results = `<p class="sp-none" role="status">${esc(notice)}</p>`;
  } else if (query) {
    const pages = searchPages(searchTerms(query));
    const found = { tools: searchTools(query, { catalog, powSlugs, weakScore }), guides: pages.guides, docs: pages.docs };
    const groups = GROUPS.filter(([key]) => found[key].length)
      .map(([key, label]) => `<section class="sp-group" aria-label="${label}"><h2>${label}</h2><ul class="sp-list">${found[key].map(row).join("")}</ul></section>`).join("");
    const rest = groups ? "" : otherSellers(others, query);
    results = groups || (rest ? `<p class="sp-none" role="status">None of our own tools, guides or docs matched ${esc(query)}.</p>${rest}`
      : `${NOTHING}${esc(query)}. This page searches our own tools, guides and docs. <a href="/marketplace/tools?q=${encodeURIComponent(query)}" rel="nofollow">Search other sellers for the same words</a>.</p>${exampleLinks()}`);
    if (rest) adCss = OTHERS_CSS;
    if (groups && found.tools.length && typeof sponsoredFor === "function") {
      let ad = null;
      try { ad = sponsoredFor({ query, organicSlugs: found.tools.map((t) => t.slug), weak: false, rowFields: (row) => ({ slug: row.slug, name: row.name, price: row.price, description: sentenceFit(row.description, 200) || "" }) }); } catch { ad = null; }
      const card = adCard(ad);
      if (card) { results += card; adCss = AD_CSS; }
    }
    if (groups && !adCss && adSpace) { results += houseCard(adSpace); adCss = HOUSE_CSS; }
  } else {
    results = exampleLinks();
  }
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Search", SEARCH_PATH]]);
  const body = `<div class="sp-wrap">
  ${crumbs.nav}
  <h1 class="sp-h1">${query ? `Search: ${esc(query)}` : "Search"}</h1>
  <form class="sp-form" method="get" action="${SEARCH_PATH}" role="search">
    <label for="sp-q">Search tools, guides and docs</label>
    <input id="sp-q" name="q" type="search" value="${esc(query)}" maxlength="${SEARCH_QUERY_MAX}" placeholder="e.g. pdf to markdown" autocomplete="off" required>
    <button class="btn btn-secondary" type="submit">Search</button>
  </form>
  ${results}
</div>
${ledgerFooterCompact()}`;
  const jsonLd = [
    crumbs.ld,
    { "@type": "SearchResultsPage", "@id": canonical, name: "Search Agent402", description, publisher: siteOrgRef(baseUrl) },
  ];
  return ledgerShell({
    title, description, canonical, baseUrl, activePath: "__none__", extraCss: SEARCH_CSS + adCss, jsonLd, body,
    // A result page is one of an open set of URLs: never indexed.
    ...(query ? { robots: "noindex, follow" } : {}),
  });
}
