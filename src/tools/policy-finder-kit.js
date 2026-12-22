// policy-finder: find a site's policy pages, date them, pick the version that
// is current as of a date, and read the policy as fields with quotes.
//
//   POST /api/policy-finder { "url": "https://…/", "topics": "lodging", "asOf": "2026-12-10" }
//
// FIND. From the page the caller names: the links it carries (nav, footer and
// body) and the site's /sitemap.xml (with its lastmod dates), ranked by the
// words policy, terms, conditions, FAQ, fees, returns, refund, cancellation,
// rules, information and the topic's own words; linked PDFs included. Only
// pages of the same registrable domain (siteOf, src/page-status.js) are read,
// plus hosts the caller lists in allowHosts (a booking engine). `pages` reads
// the caller's own list instead. There is no web search: discovery is the
// site's own links and sitemap.
//
// READ. Each page goes through robots.txt (assertRobotsAllow) and safeFetch
// (the public-address guard on the URL and every redirect hop). Three pages
// are read at once, or one at a time with `polite` (src/tools/polite-hosts.js);
// once the site refuses a read (401, 403, 429) no further page is requested.
// A page that could not be read is listed in notReached with its reason
// (robots_disallowed, blocked, rate_limited, login, pdf_too_large, not_found,
// timeout, time_budget, …). The run starts no read once less than
// RUN.PAGE_RESERVE_MS of its RUN.TOTAL_MS budget is left, so it answers
// inside the synchronous window (no job needed).
//
// DATE AND PICK. Every date signal is reported per page (effective and last
// updated text, JSON-LD dateModified and datePublished, the sitemap's lastmod,
// HTTP Last-Modified, PDF metadata, years and seasons in the URL or title),
// then src/tools/policy-finder-text.js judges each page and each field as of
// asOf: a window that covers the date wins, a later start is `upcoming`, an
// ended one is superseded, and two current pages that disagree are a conflict
// with both quotes. Deterministic: fixed text patterns, no model.
//
// PRICE: PER PAGE READ, as room-types-batch (src/tools/room-types-multi.js):
// the 402 quotes the pages the call may read (maxPages, or the pages listed)
// as a ceiling, paid with x402 upto or prepaid credits; the charge is the
// pages read (robots.txt and the sitemap are not pages read). A payment whose
// amount is final before the run (exact, card, any MPP credential) is refused
// before every gate (paymentRefusal), uncharged. With no page read the call
// answers an error and nothing settles.
//
// Egress on a caller URL: wallet-only (src/pow.js), never on the free tier.
// Covered offline by scripts/test-policy-finder.js.
import { safeFetch } from "./fetch-guard.js";
import { EVIDENCE_SCALE } from "../evidence-scale.js";
import { lowerSameLength } from "../text-fold.js";
import { assertRobotsAllow, isRobotsRefusal } from "./robots-gate.js";
import { runHtml } from "./html-pool.js";
import { runPdfText } from "./pdf-offthread.js";
import { politeTurnFor } from "./polite-hosts.js";
import { siteOf, allowHostsInput, statusOfAnswer, readBlockedReason } from "../page-status.js";
import { setActualCharge } from "../actual-charge.js";
import { multiPaymentKindOf, multiPagePaymentRefusal, UPTO_MCP_MIN_VERSION, UPTO_PERMIT2_SENTENCE } from "./room-types-multi.js";
import { notChargedHere } from "../not-charged.js";
import {
  fieldsForTopics, asOfInput, sentencesOf, textDates, scopeOf, dayOf, kindOf, fieldsOnPage, judgePages,
  chooseCurrent, noticesOn, changesSince, dateKeyOf, PACKS, TOPICS, PAGE_KINDS,
} from "./policy-finder-text.js";

export const POLICY_FINDER_SLUG = "policy-finder";
export const POLICY_FINDER_ROUTE = "POST /api/policy-finder";
/** The price of one page read (the 402's ceiling is this times the pages it may read). */
export const POLICY_PAGE_USD = 0.008;
export const MAX_PAGES = 12;
export const DEFAULT_PAGES = 8;
export const RUN = { TOTAL_MS: 18_000, PAGE_RESERVE_MS: 7_000, FETCH_MS: 7_000, SITEMAP_MS: 5_000, PARALLEL: 3 };
export const HTML_MAX_BYTES = 3 * 1024 * 1024;
export const PDF_MAX_BYTES = 10 * 1024 * 1024;
const SITEMAP_MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINKS = 3_000;
const MAX_SITEMAP_URLS = 5_000;

const bad = (message, statusCode = 400, fields = {}) => Object.assign(new Error(message), { statusCode, ...fields });
const usd6 = (n) => Math.round(n * 1e6) / 1e6;
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };

function urlInput(raw, field = "url") {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) throw bad(`"${field}" is required: a page of the site`);
  if (s.length > 2048) throw bad(`"${field}" is capped at 2048 characters`);
  let u;
  try { u = new URL(s); } catch { throw bad(`"${field}" is not a valid absolute URL`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw bad(`"${field}": only http and https pages are read`);
  u.hash = "";
  return u.href;
}

/** The checked input: { url, site, allow, pages, maxPages, fields, words, pack, asOf, polite, previous }. */
export function policyInput(input = {}, today = new Date()) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("Send a JSON object with url");
  const url = urlInput(input.url);
  const site = siteOf(hostOf(url));
  const allow = allowHostsInput(input.allowHosts).filter((h) => h !== "*");
  const inScope = (u) => { const h = hostOf(u); return siteOf(h) === site || allow.some((a) => h === a || h.endsWith(`.${a}`)); };
  let maxPages = DEFAULT_PAGES;
  if (input.maxPages !== undefined && input.maxPages !== null) {
    if (!Number.isInteger(input.maxPages) || input.maxPages < 1 || input.maxPages > MAX_PAGES) throw bad(`"maxPages" must be a whole number from 1 to ${MAX_PAGES}`);
    maxPages = input.maxPages;
  }
  let pages = null;
  if (input.pages !== undefined && input.pages !== null) {
    if (!Array.isArray(input.pages) || !input.pages.length || input.pages.length > MAX_PAGES) throw bad(`"pages" must be a list of 1 to ${MAX_PAGES} page URLs of the site`);
    pages = [];
    for (const p of input.pages) {
      const h = urlInput(p, "pages");
      if (!inScope(h)) throw bad(`"pages" holds ${h.slice(0, 200)}, which is not on ${site}: list pages of the site's own domain, or name a booking host in allowHosts`);
      if (!pages.includes(h)) pages.push(h);
    }
    maxPages = pages.length;
  }
  if (input.polite !== undefined && typeof input.polite !== "boolean") throw bad('"polite" must be true or false');
  if (input.render !== undefined && typeof input.render !== "boolean") throw bad('"render" must be true or false');
  if (input.previous !== undefined && input.previous !== null && (typeof input.previous !== "object" || Array.isArray(input.previous))) throw bad('"previous" must be the current object an earlier answer returned');
  const { fields, words, pack } = fieldsForTopics(input.topics);
  return { url, site, allow, inScope, pages, maxPages, fields, words, pack, asOf: asOfInput(input.asOf, today), polite: input.polite === true, render: input.render === true, previous: input.previous || null };
}

/** Pages a body may read (the quote's count): its pages listed, else maxPages; 1 for a body the run refuses. */
export function pagesQuoted(body) {
  try { return policyInput(body).maxPages; } catch { return 1; }
}
/** Renders a body may run: MAX_RENDERS with render: true, else none. */
export function rendersQuoted(body) {
  try { return policyInput(body).render ? MAX_RENDERS : 0; } catch { return 0; }
}
/** The 402's ceiling for a body: the pages it may read, plus the renders it may run. */
export const policyQuoteUsd = (body) => usd6(pagesQuoted(body) * POLICY_PAGE_USD + rendersQuoted(body) * renderPageUsd);

// ---- discovery ------------------------------------------------------------------

/** Anchors in raw HTML: [{ href, text }] resolved against `base`. A linear scan
 *  (indexOf), never a regex over the whole document. */
export function linksOf(html, base) {
  const s = String(html ?? "").slice(0, HTML_MAX_BYTES);
  const lower = lowerSameLength(s);
  const out = [];
  // Each search result is kept while it lies ahead (the next ">", "<" or
  // "</a" after one anchor is the same for every anchor before it), and a
  // search that found nothing ends the scan. An anchor's tag ends at its own
  // ">" or at the next "<", whichever comes first, so no two anchors read the
  // same span (many "<a " sharing one ">" each read only up to the next):
  // every position is read a bounded number of times, whatever the page holds.
  let gt = -2, lt = -2, endA = -2;
  for (let i = lower.indexOf("<a"); i !== -1 && out.length < MAX_LINKS; i = lower.indexOf("<a", i + 2)) {
    const c = lower.charCodeAt(i + 2);
    if (!(c === 32 || c === 9 || c === 10 || c === 13)) continue;
    if (gt < i) gt = lower.indexOf(">", i);
    if (gt === -1) break;
    if (lt !== -1 && lt <= i) lt = lower.indexOf("<", i + 1);
    // The tag's end (exclusive) and where its text starts.
    const own = lt === -1 || gt < lt;
    const tagEnd = own ? gt + 1 : lt;
    if (tagEnd - i > 2002) continue;
    const tag = s.slice(i, tagEnd);
    const m = /\shref\s{0,3}=\s{0,3}(?:"([^"]{1,2048})"|'([^']{1,2048})'|([^\s>"']{1,2048}))/i.exec(tag);
    if (!m) continue;
    if (endA !== -1 && endA < tagEnd) endA = lower.indexOf("</a", tagEnd);
    const end = endA;
    const inner = end === -1 ? "" : s.slice(tagEnd, Math.min(end, tagEnd + 600));
    // A tag inside the text ends at its ">" and never crosses a "<", so a run
    // of "<" with no ">" fails each start at once (linear on any window).
    const text = inner.replace(/<[^<>]{0,500}>/g, " ").replace(/&amp;/g, "&").replace(/&#?\w{1,8};/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    let href;
    try { const u = new URL((m[1] ?? m[2] ?? m[3]).replace(/&amp;/g, "&"), base); if (u.protocol !== "http:" && u.protocol !== "https:") continue; u.hash = ""; href = u.href; } catch { continue; }
    out.push({ href, text });
  }
  return out;
}

/** <loc> and <lastmod> pairs of a sitemap or a sitemap index. */
export function sitemapEntries(xml) {
  const s = String(xml ?? "").slice(0, SITEMAP_MAX_BYTES);
  const out = [];
  const lower = lowerSameLength(s);
  for (let i = lower.indexOf("<loc>"); i !== -1 && out.length < MAX_SITEMAP_URLS; i = lower.indexOf("<loc>", i + 5)) {
    const e = lower.indexOf("</loc>", i);
    if (e === -1 || e - i > 2100) continue;
    const loc = s.slice(i + 5, e).trim().replace(/^<!\[CDATA\[|\]\]>$/g, "").replace(/&amp;/g, "&");
    const next = lower.indexOf("<loc>", e);
    const block = s.slice(e, next === -1 ? Math.min(s.length, e + 600) : Math.min(next, e + 600));
    const lm = /<lastmod>\s{0,3}([^<]{4,40})<\/lastmod>/i.exec(block);
    out.push({ loc, lastmod: lm ? dayOf(lm[1]) : null });
  }
  return out;
}

// Words that name a policy page, and words that only hint at one (each hint counts once, and
// all hints together never outrank one policy word).
const POLICY_WORDS = ["polic", "terms", "condition", "faq", "fee", "refund", "cancel", "rules", "regulation", "return", "shipping", "deposit", "legal", "important-information", "know-before"];
const HINT_WORDS = ["information", "info", "booking", "guest", "check-in", "checkin"];
const PACK_WORDS = {
  lodging: ["resort", "hotel", "pets", "parking", "amenit", "stay"],
  retail: ["exchange", "warranty", "price"],
  subscription: ["billing", "subscription", "renew", "pricing", "trial"],
  events: ["ticket", "event", "weather"],
  rental: ["rental", "requirement", "insurance", "mileage", "fuel"],
};
// Privacy and cookie pages are read when a topic asks for them; else they rank as hints.
const PRIVACY_WORDS = ["privacy", "cookie"];
const NOISE = /\.(?:jpe?g|png|gif|webp|svg|css|js|ico|mp4|mp3|zip|xml)(?:$|\?)|\/(?:wp-json|feed|tag|author|cart|checkout|login|signin|account)\b|[?&](?:replytocom|share)=/i;

/** One key per page: host lowercased, no trailing slash, no fragment. */
export function pageKey(u) {
  try {
    const x = new URL(u);
    // Trailing slashes trimmed by a loop: a /\/+$/ replace is quadratic on a run of them.
    const p = x.pathname;
    let end = p.length;
    while (end > 0 && p.charCodeAt(end - 1) === 47) end--;
    return `${x.protocol}//${x.host.toLowerCase().replace(/^www\./, "")}${p.slice(0, end) || "/"}${x.search}`;
  } catch { return String(u ?? ""); }
}

/** Ranked candidate pages: [{ url, text, score, pdf }]. */
export function rankCandidates(links, sitemap, opts) {
  const it = rankSteps(links, sitemap, opts);
  let r = it.next();
  while (!r.done) r = it.next();
  return r.value;
}

/** The same ranking in slices: it gives the event loop a turn about every
 *  RANK_SLICE_MS (thousands of long links and sitemap entries took 170 ms in
 *  one call). The run's handler awaits this one. */
export const RANK_SLICE_MS = 8;
export async function rankCandidatesInSlices(links, sitemap, opts, { sliceMs = RANK_SLICE_MS, yieldTurn = () => new Promise((r) => setImmediate(r)) } = {}) {
  const it = rankSteps(links, sitemap, opts);
  let t0 = performance.now();
  for (let r = it.next(); ; r = it.next()) {
    if (r.done) return r.value;
    if (performance.now() - t0 >= sliceMs) { await yieldTurn(); t0 = performance.now(); }
  }
}

// Yields after each entry ranked, so a caller may give way between entries.
function* rankSteps(links, sitemap, { inScope, words, pack, startUrl }) {
  const asked = words.map((w) => w.replace(/s$/, ""));
  const strong = [...POLICY_WORDS, ...asked.filter((w) => !Object.hasOwn(PACK_WORDS, w)), ...(asked.some((w) => /privacy|cookie|terms/.test(w)) ? PRIVACY_WORDS : [])];
  const hints = [...HINT_WORDS, ...(pack ? PACK_WORDS[pack] : []), ...PRIVACY_WORDS.filter((w) => !strong.includes(w))];
  const seen = new Map();
  const start = pageKey(startUrl);
  const add = (raw, text, fromSitemap) => {
    const url = String(raw);
    if (!inScope(url) || NOISE.test(url) || pageKey(url) === start) return;
    let path = "";
    try { path = decodeURIComponent(new URL(url).pathname).toLowerCase(); } catch { return; }
    const hay = `${path} ${String(text).toLowerCase()}`.replace(/\s+/g, "-");
    const strongHits = strong.filter((w) => hay.includes(w)).length;
    const hintHits = Math.min(3, hints.filter((w) => hay.includes(w)).length);
    if (!strongHits && !hintHits) return;
    let score = strongHits * 4 + hintHits;
    const pdf = /\.pdf$/i.test(path);
    if (pdf) score += 1;
    // Deep paths (blog posts, products) rank under section pages.
    score -= Math.max(0, path.split("/").filter(Boolean).length - 1);
    if (/\/(?:blog|news|posts?)\//.test(path)) score -= 3;
    const key = pageKey(url);
    const prev = seen.get(key);
    if (!prev || prev.score < score) seen.set(key, { url: prev?.url || url, text: text || prev?.text || "", score, pdf, fromSitemap: fromSitemap || prev?.fromSitemap || false });
  };
  for (const l of links) { add(l.href, l.text, false); yield; }
  for (const e of sitemap) { add(e.loc, "", true); yield; }
  return [...seen.values()].sort((a, b) => b.score - a.score || a.url.length - b.url.length);
}

// ---- reading one page -----------------------------------------------------------

/** Metadata dates in raw HTML: JSON-LD dateModified/datePublished and the article meta tags. */
export function htmlDates(html) {
  const s = String(html ?? "").slice(0, HTML_MAX_BYTES);
  const pick = (re) => { const m = re.exec(s); return m ? dayOf(m[1]) : null; };
  return {
    modified: pick(/"dateModified"\s{0,3}:\s{0,3}"([^"]{4,40})"/) || pick(/<meta[^<>]{0,200}(?:article:modified_time|og:updated_time)[^<>]{0,200}content=["']([^"']{4,40})["']/i),
    published: pick(/"datePublished"\s{0,3}:\s{0,3}"([^"]{4,40})"/) || pick(/<meta[^<>]{0,200}article:published_time[^<>]{0,200}content=["']([^"']{4,40})["']/i),
  };
}
/** Sitemaps of pages first, then everything else, posts and products last. */
export const sitemapRank = (loc) => (/page|polic|legal|info/i.test(loc) ? 0 : /post|product|blog|news|image|video|tag|categor|author/i.test(loc) ? 2 : 1);

/** "Question? Answer." lines from a page's JSON-LD FAQPage blocks (at most
 *  MAX_FAQ blocks of MAX_FAQ_BYTES each, parsed as JSON, never evaluated). */
const MAX_FAQ = 10, MAX_FAQ_BYTES = 200_000, MAX_FAQ_ITEMS = 200, FAQ_TEXT_READ = 4 * 1200;
export function faqLines(html) {
  const s = String(html ?? "").slice(0, HTML_MAX_BYTES);
  const lower = lowerSameLength(s);
  const out = [];
  // Each string is cut to a few times its kept length before its tags go, and
  // a tag never crosses a "<": the strip is linear on any string.
  const textOf = (v) => String(typeof v === "string" ? v : v?.text ?? "").slice(0, FAQ_TEXT_READ).replace(/<[^<>]{0,300}>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1200);
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 6 || out.length >= MAX_FAQ_ITEMS) return;
    if (Array.isArray(node)) { for (const n of node) visit(n, depth + 1); return; }
    const type = [].concat(node["@type"] || []).join(" ");
    if (/\bQuestion\b/.test(type)) {
      const q = textOf(node.name), a = textOf(node.acceptedAnswer);
      if (q && a) out.push(`${/[?.!]$/.test(q) ? q : `${q}?`} ${a}`);
      return;
    }
    for (const k of ["mainEntity", "@graph", "hasPart"]) if (node[k]) visit(node[k], depth + 1);
  };
  let blocks = 0;
  // As in linksOf: a ">" or "</script" found ahead is kept for the next block,
  // and a search that finds nothing ends the scan (linear on any page).
  let gt = -2, endS = -2;
  for (let i = lower.indexOf("application/ld+json"); i !== -1 && blocks < MAX_FAQ; i = lower.indexOf("application/ld+json", i + 19)) {
    if (gt < i) gt = lower.indexOf(">", i);
    if (endS !== -1 && endS < i) endS = lower.indexOf("</script", i);
    if (gt === -1 || endS === -1) break;
    const open = gt, close = endS;
    if (close < open || close - open > MAX_FAQ_BYTES) { if (close < open) i = close; continue; }
    blocks++;
    const body = s.slice(open + 1, close);
    if (!/faqpage|"question"/i.test(body)) continue;
    try { visit(JSON.parse(body), 0); } catch { /* not JSON */ }
  }
  return out;
}

const LOGIN_PATH = /\/(?:login|log-in|signin|sign-in|account\/login|auth)\b/i;

/** The real network reads, replaced in the offline suite. */
export const realDeps = {
  robots: (url) => assertRobotsAllow(url),
  fetch: (url, { maxBytes, timeoutMs }) => safeFetch(url, { binary: true, maxBytes, timeoutMs }),
  visibleText: (html, url) => runHtml("visibleText", { html, url }, Buffer.byteLength(html)),
  pdfText: (buffer) => runPdfText(buffer),
  politeTurn: (url, signal) => politeTurnFor(url, signal),
  render: (url, opts) => {
    if (!renderer) throw bad("Rendering is not available on this server", 503);
    return renderer(url, opts);
  },
};

// The browser read (render: true), wired by server.js to the same browser the
// render tool uses (the browser worker when one is configured), and the price
// of one rendered page: the render tool's own list price.
let renderer = null;
let renderPageUsd = 0;
export function setPolicyRenderer(fn, { perPageUsd = 0 } = {}) {
  renderer = typeof fn === "function" ? fn : null;
  renderPageUsd = Number(perPageUsd) > 0 ? Number(perPageUsd) : 0;
}
export const policyRenderUsd = () => renderPageUsd;
/** Shell pages a call may render at most, and the time a render needs left in the budget. */
export const MAX_RENDERS = 2;
export const RENDER_RESERVE_MS = 5_000;
/** A served page with fewer words than this is a shell its scripts fill. */
export const SHELL_WORDS = 60;

/** Markdown from the render as plain lines (headings, emphasis and link targets dropped). */
export function markdownText(md) {
  return String(md ?? "").slice(0, 400_000)
    .replace(/!\[[^\]]{0,300}\]\([^)]{0,2048}\)/g, " ")
    .replace(/\[([^\]]{0,300})\]\([^)]{0,2048}\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|[-*+]|\d{1,3}\.)\s+/gm, "")
    .replace(/[*_`]{1,3}/g, "");
}

/** Re-read a page from new text (a rendered page), keeping its metadata dates. */
function withText(page, text) {
  const { lines, sentences } = sentencesOf(text);
  const td = textDates(lines);
  return { ...page, sentences, dates: { ...page.dates, effective: td.effective || page.dates.effective, updated: td.updated || page.dates.updated } };
}

/** Whether a body is no page to read: a content type that is neither HTML,
 *  text nor PDF (an absent type is read as HTML), or one with nothing but
 *  whitespace in it. */
function notAPage(type, buffer) {
  if (!buffer.length || !buffer.toString("utf-8", 0, 4096).trim()) return true;
  if (!type) return false;
  return !/html|text\/|xhtml/.test(type);
}

/** One notReached entry: the page, its reason and, for a page the site
 *  refused (blocked or robots_disallowed), the blockedReason it was refused
 *  with (src/page-status.js BLOCKED_REASONS). */
export function notReachedOf(url, err) {
  const reason = reasonOf(err);
  const blockedReason = reason === "blocked" || reason === "robots_disallowed" ? readBlockedReason(err) : null;
  // A bot check keeps the HTTP status the site answered it with.
  const up = Number(err?.upstreamStatus);
  return { url, reason, ...(blockedReason ? { blockedReason } : {}), ...(blockedReason === "bot_check" && Number.isInteger(up) ? { upstreamStatus: up } : {}) };
}

/** A failed read's notReached reason. */
export function reasonOf(err) {
  if (isRobotsRefusal(err)) return "robots_disallowed";
  if (err?.reason) return err.reason;
  if (/exceeds \d+MB limit/i.test(String(err?.message))) return "too_large";
  const up = Number(err?.upstreamStatus);
  if (Number.isInteger(up)) return statusOfAnswer(up, { challenge: err?.challenge === true || err?.hint === "bot-challenge" });
  if (err?.hint === "source-timeout") return "timeout";
  if (err?.hint === "source-unreachable") return "unreachable";
  if (err?.hint === "polite-stop" || err?.hint === "polite-wait") return "rate_limited";
  return "error";
}

async function readPage(url, deps, { meta = {}, lastmod = null, polite, signal }) {
  if (polite) await deps.politeTurn(url, signal);
  await deps.robots(url);
  const isPdfUrl = /\.pdf(?:$|\?)/i.test(new URL(url).pathname);
  let got;
  try {
    got = await deps.fetch(url, { maxBytes: isPdfUrl ? PDF_MAX_BYTES : HTML_MAX_BYTES, timeoutMs: RUN.FETCH_MS });
  } catch (e) {
    if (/exceeds \d+MB limit/i.test(String(e?.message))) throw Object.assign(e, { reason: isPdfUrl ? "pdf_too_large" : "too_large" });
    throw e;
  }
  const finalUrl = got.finalUrl || url;
  const type = String(got.contentType || "").toLowerCase();
  const buffer = Buffer.isBuffer(got.buffer) ? got.buffer : Buffer.from(got.buffer || "");
  const pdf = type.includes("pdf") || buffer.subarray(0, 5).toString("latin1") === "%PDF-";
  if (!pdf && buffer.length > HTML_MAX_BYTES) throw Object.assign(new Error("page too large"), { reason: "too_large" });
  // A body that is no page (JSON, XML that is not HTML, an image): not read,
  // so it is never a page charged for, and a site that serves nothing else
  // answers the no-page error, uncharged.
  if (!pdf && notAPage(type, buffer)) throw Object.assign(new Error("the URL did not answer a page (HTML, text or PDF)"), { reason: "not_a_page" });
  if (LOGIN_PATH.test(new URL(finalUrl).pathname) && finalUrl !== url) throw Object.assign(new Error("the page sends readers to a sign-in"), { reason: "login" });
  let title = null, text = "", dates = {};
  if (pdf) {
    const r = await deps.pdfText(buffer);
    title = r?.info?.title || null;
    text = String(r?.text || "");
    dates = { pdfCreated: dayOf(r?.info?.creationDate), pdfModified: dayOf(r?.modDate) };
  } else {
    const html = buffer.toString("utf-8");
    if (html.length < 60_000 && /<input[^<>]{0,200}type\s{0,2}=\s{0,2}["']?password/i.test(html)) throw Object.assign(new Error("the page is a sign-in form"), { reason: "login" });
    const v = await deps.visibleText(html, finalUrl);
    title = v?.title || null;
    text = String(v?.text || "");
    dates = htmlDates(html);
    // FAQ answers a page keeps in its FAQPage data (often folded away in the page itself).
    const faq = faqLines(html);
    if (faq.length) text = `${text}\n${faq.join("\n")}`;
  }
  const { lines, sentences } = sentencesOf(text);
  const td = textDates(lines);
  const scope = scopeOf(finalUrl, title || meta.text);
  const { kind, family } = kindOf(finalUrl, `${title || ""} ${meta.text || ""}`, { pdf });
  const words = text.split(/\s+/).filter(Boolean).length;
  return {
    url: finalUrl,
    shell: !pdf && words < SHELL_WORDS,
    requestedUrl: url,
    title,
    kind,
    family,
    pageStatus: "ok",
    dates: {
      effective: td.effective, updated: td.updated, modified: dates.modified || null, published: dates.published || null,
      lastmod, httpLastModified: dayOf(got.validators?.lastModified), ...(pdf ? { pdfCreated: dates.pdfCreated || null, pdfModified: dates.pdfModified || null } : {}),
      inUrl: scope ? { years: scope.years, season: scope.season } : null, scope,
    },
    sentences,
  };
}

// ---- the run ----------------------------------------------------------------------

/** Run one call. `deps` are the network reads (realDeps in production). */
export async function runPolicyFinder(input, req, { deps = realDeps, perPageUsd = POLICY_PAGE_USD, renderUsd = null, now = () => Date.now(), today = new Date(), timers = { setTimeout, clearTimeout } } = {}) {
  const inp = policyInput(input, today);
  const kind = multiPaymentKindOf(req);
  if (kind === "final") throw bad(POLICY_PAYMENT_HINT, 402, { code: POLICY_PAYMENT_ERROR });
  const startedAt = now();
  const left = () => RUN.TOTAL_MS - (now() - startedAt);
  const signal = req?.signal;
  const read = [], notReached = [];
  let stoppedBy = null;
  let duplicates = 0;
  let robotsRefusal = null;
  const lastmods = new Map();
  let queue;
  let discovery = null;

  if (inp.pages) {
    queue = inp.pages.map((u) => ({ url: u, text: "" }));
  } else {
    // The start page and the sitemap, side by side; the start page is a page read.
    const origin = new URL(inp.url).origin;
    const sitemapP = deps.fetch(`${origin}/sitemap.xml`, { maxBytes: SITEMAP_MAX_BYTES, timeoutMs: RUN.SITEMAP_MS })
      .then(async (r) => {
        let entries = sitemapEntries(Buffer.from(r.buffer || "").toString("utf-8"));
        // An index: read its first few child sitemaps of the same site.
        const children = entries.filter((e) => /\.xml(?:$|\?)/i.test(e.loc) && inp.inScope(e.loc)).sort((a, b) => sitemapRank(a.loc) - sitemapRank(b.loc)).slice(0, 3);
        if (children.length && children.length === entries.length) {
          const kids = await Promise.all(children.map((c) => deps.fetch(c.loc, { maxBytes: SITEMAP_MAX_BYTES, timeoutMs: RUN.SITEMAP_MS }).then((x) => sitemapEntries(Buffer.from(x.buffer || "").toString("utf-8"))).catch(() => [])));
          entries = kids.flat();
        }
        return { entries, read: true };
      })
      .catch(() => ({ entries: [], read: false }));
    let startLinks = [];
    try {
      const start = await readStart(inp.url, deps, inp.polite, signal);
      startLinks = start.links;
      if (start.page) read.push(start.page);
    } catch (e) {
      if (isRobotsRefusal(e)) robotsRefusal = e;
      notReached.push(notReachedOf(inp.url, e));
      if (["blocked", "rate_limited"].includes(reasonOf(e))) stoppedBy = `site-${reasonOf(e) === "blocked" ? "blocked" : "rate-limited"}`;
    }
    const sm = await sitemapP;
    for (const e of sm.entries) if (e.lastmod) lastmods.set(e.loc, e.lastmod);
    const ranked = await rankCandidatesInSlices(startLinks, sm.entries, { inScope: inp.inScope, words: inp.words, pack: inp.pack, startUrl: read[0]?.url || inp.url });
    queue = ranked.slice(0, Math.max(0, inp.maxPages - 1)).map((c) => ({ url: c.url, text: c.text }));
    discovery = { linksSeen: startLinks.length, sitemapRead: sm.read, sitemapUrls: sm.entries.length, candidates: ranked.length };
  }

  // Read the queue: RUN.PARALLEL at a time (one with polite), until the budget's reserve.
  const parallel = inp.polite ? 1 : RUN.PARALLEL;
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const item = queue[next++];
      if (stoppedBy) { notReached.push({ url: item.url, reason: stoppedBy }); continue; }
      if (left() < RUN.PAGE_RESERVE_MS) { notReached.push({ url: item.url, reason: "time_budget" }); continue; }
      try {
        const page = await readPage(item.url, deps, { meta: item, lastmod: lastmods.get(item.url) || null, polite: inp.polite, signal });
        // Two links that land on one page are one page read.
        if (read.some((p) => pageKey(p.url) === pageKey(page.url))) { duplicates++; continue; }
        read.push(page);
      } catch (e) {
        if (isRobotsRefusal(e)) robotsRefusal = robotsRefusal || e;
        const reason = reasonOf(e);
        notReached.push(notReachedOf(item.url, e));
        if (reason === "blocked" || reason === "rate_limited") stoppedBy = stoppedBy || `site-${reason === "blocked" ? "blocked" : "rate-limited"}`;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, Math.max(1, queue.length)) }, worker));

  // render: true: up to MAX_RENDERS shell pages read again in the browser, each
  // only while RENDER_RESERVE_MS of the budget is left and aborted at its end.
  let rendered = 0;
  if (inp.render) {
    for (const [i, p] of read.entries()) {
      if (!p.shell) continue;
      if (rendered >= MAX_RENDERS) { p.renderSkipped = "render_limit"; continue; }
      if (left() < RENDER_RESERVE_MS) { p.renderSkipped = "time_budget"; continue; }
      const ac = new AbortController();
      const stop = () => ac.abort();
      signal?.addEventListener?.("abort", stop, { once: true });
      // The run's budget end, on the run's own clock and timers (a test drives both).
      const timer = timers.setTimeout(stop, Math.max(1_000, left() - 500));
      try {
        const r = await deps.render(p.url, { signal: ac.signal });
        read[i] = { ...withText(p, markdownText(r?.markdown || r?.text || "")), shell: false, rendered: true };
        rendered++;
      } catch (e) {
        p.renderSkipped = ac.signal.aborted ? "time_budget" : reasonOf(e);
      } finally { timers.clearTimeout(timer); signal?.removeEventListener?.("abort", stop); }
    }
  }

  if (!read.length) {
    // Every page refused by robots.txt: the gate's own 403, as every robots-gated tool answers.
    if (robotsRefusal && notReached.every((n) => n.reason === "robots_disallowed")) throw robotsRefusal;
    const reasons = {};
    for (const n of notReached) reasons[n.reason] = (reasons[n.reason] || 0) + 1;
    throw bad(`No page of ${inp.site} could be read (${Object.entries(reasons).map(([k, v]) => `${v} ${k}`).join(", ") || "no candidate page found"}), so there is nothing to return.${notChargedHere()}`, 422, { notReached });
  }

  // Lastmod for pages read from links whose sitemap entry differs only by the trailing slash.
  for (const p of read) if (!p.dates.lastmod) p.dates.lastmod = lastmods.get(p.url) || lastmods.get(p.url.replace(/\/$/, "")) || lastmods.get(`${p.url}/`) || null;
  judgePages(read, inp.asOf);
  const candidates = read.flatMap((p) => fieldsOnPage(p.sentences, p.url, inp.fields, { family: p.family }));
  // A resort fee that another sentence says includes parking.
  const parkingInFee = read.some((p) => p.sentences.some((t) => /parking[^.]{0,60}\bincluded?\b[^.]{0,30}resort fee|resort fee[^.]{0,80}\b(?:includes?|covers?)\b[^.]{0,80}parking/i.test(t)));
  if (parkingInFee) for (const c of candidates) if (c.field === "resortFee" && c.value.includesParking === null) c.value.includesParking = true;
  const policyPageRead = read.some((p) => p.family !== "other");
  const { current, upcoming, superseded, conflicts } = chooseCurrent(candidates, read, inp.fields, inp.asOf, { complete: notReached.length === 0, policyPageRead });
  const readDay = new Date(startedAt).toISOString().slice(0, 10);
  // A site-wide banner repeats on every page: one notice per text.
  const notices = [...new Map(read.flatMap((p) => (p.status === "superseded" ? [] : noticesOn(p.sentences, p.url, inp.asOf, dateKeyOf(p.dates) || readDay))).reverse().map((n) => [n.quote, n])).values()].reverse();
  for (const n of notices) if (n.status === "future") upcoming.push({ field: "notice", value: null, quote: n.quote, url: n.url, effectiveFrom: n.effectiveFrom, effectiveTo: n.effectiveTo });

  const pagesRead = read.length;
  const perRenderUsd = renderUsd ?? renderPageUsd;
  const quotedUsd = Number.isFinite(req?.__meteredQuoteUsd) && req.__meteredQuoteUsd > 0 ? req.__meteredQuoteUsd : usd6(inp.maxPages * perPageUsd + (inp.render ? MAX_RENDERS * perRenderUsd : 0));
  const chargedUsd = Math.min(quotedUsd, usd6(pagesRead * perPageUsd + rendered * perRenderUsd));
  const answer = {
    url: inp.url,
    site: inp.site,
    asOf: inp.asOf,
    topics: inp.pack ? { pack: inp.pack, fields: inp.fields } : { fields: inp.fields },
    pagesFound: read.map((p) => ({
      url: p.url, title: p.title, kind: p.kind, status: p.status, pageStatus: p.pageStatus,
      dates: { effective: p.dates.effective, updated: p.dates.updated, modified: p.dates.modified, published: p.dates.published, lastmod: p.dates.lastmod, httpLastModified: p.dates.httpLastModified, ...(p.kind === "pdf" ? { pdfCreated: p.dates.pdfCreated, pdfModified: p.dates.pdfModified } : {}), inUrl: p.dates.inUrl },
      ...(p.window.from || p.window.to ? { effectiveFrom: p.window.from, effectiveTo: p.window.to } : {}),
      ...(p.supersededBy ? { supersededBy: p.supersededBy } : {}),
      ...(p.rendered ? { rendered: true } : p.shell ? { needsRender: true, ...(p.renderSkipped ? { renderSkipped: p.renderSkipped } : {}) } : {}),
    })),
    current,
    // Each current field's evidence word, on the one scale the extraction packs share.
    evidenceScale: EVIDENCE_SCALE,
    upcoming,
    superseded,
    conflicts,
    notices,
    notReached,
    ...(inp.previous ? { changes: changesSince(inp.previous, current) } : {}),
    ...(discovery ? { discovery } : {}),
    summary: { pagesRead, pagesNotReached: notReached.length, fieldsPosted: Object.values(current).filter((f) => f.state === "posted").length, fieldsAsked: inp.fields.length, conflicts: conflicts.length, ...(duplicates ? { duplicatesNotCharged: duplicates } : {}), ...(stoppedBy ? { stoppedBy } : {}) },
    pricing: { perPageUsd, pagesQuoted: inp.maxPages, quotedUsd, pagesRead, ...(inp.render ? { perRenderUsd, rendersQuoted: MAX_RENDERS, pagesRendered: rendered } : {}), chargedUsd: kind ? chargedUsd : 0, payment: kind || "none", rule: PRICING_RULE },
    partial: { returned: pagesRead, matched: pagesRead + notReached.length, complete: notReached.length === 0, truncated: notReached.length > 0 },
    method: "deterministic",
    elapsedMs: now() - startedAt,
    untrustedContent: true,
  };
  return chargedUsd < quotedUsd ? setActualCharge(answer, chargedUsd, req, { credits: true }) : answer;
}

async function readStart(url, deps, polite, signal) {
  if (polite) await deps.politeTurn(url, signal);
  await deps.robots(url);
  const got = await deps.fetch(url, { maxBytes: HTML_MAX_BYTES, timeoutMs: RUN.FETCH_MS });
  const buffer = Buffer.isBuffer(got.buffer) ? got.buffer : Buffer.from(got.buffer || "");
  const finalUrl = got.finalUrl || url;
  const type = String(got.contentType || "").toLowerCase();
  if (type.includes("pdf") || buffer.subarray(0, 5).toString("latin1") === "%PDF-") {
    // The caller named a PDF: it is the one page.
    const page = await readPage(url, { ...deps, robots: async () => {}, politeTurn: async () => {}, fetch: async () => got }, { polite: false });
    return { links: [], page };
  }
  // The start page is read as a candidate too (a policies page named directly).
  // It is read first: a start page that sends readers to a sign-in (or is no
  // page) throws there, and its links, which the caller drops then, are never scanned.
  const page = await readPage(url, { ...deps, robots: async () => {}, politeTurn: async () => {}, fetch: async () => got }, { polite: false });
  const links = linksOf(buffer.toString("utf-8"), finalUrl);
  return { links, page };
}

const PRICING_RULE = "Priced per page read. The 402 quotes maxPages (or the pages listed) times the page price as a ceiling; an x402 upto payment settles the pages read times that price, and a prepaid credits key is debited the same. robots.txt and the sitemap are not pages read; a page that was blocked, failed or not reached adds nothing. With render: true the ceiling adds two rendered pages at the render tool's price, and only pages actually rendered are charged. With no page read the call answers an error and an x402 upto payment does not settle.";
/** The refusal of a payment final before the run (exact, card, an MPP
 *  credential): every call here is priced per page read, one page included. */
export const POLICY_PAYMENT_ERROR = "per_page_needs_upto_or_credits";
export const POLICY_PAYMENT_HINT = `policy-finder is priced per page read, so it is paid with x402 upto or a prepaid credits key: sign one of the upto accepts in this 402 (PAYMENT-REQUIRED; its amount is a ceiling) or send a credits key. An exact payment, or any payment that is final before the run, is not taken here. The agent402-mcp package signs upto from version ${UPTO_MCP_MIN_VERSION}: an older one cannot pay this route, so update it. ${UPTO_PERMIT2_SENTENCE}`;

/** Listed where a buyer can pay per page read (X402_UPTO_NETWORKS), or on a
 *  free-mode server, where no payment is asked. */
export function policyFinderListed(env = process.env) {
  return env.FREE_MODE === "true" || String(env.X402_UPTO_NETWORKS ?? "").trim() !== "";
}

const label = (n) => `$${n.toFixed(3).replace(/(?<!0)0+$/, "").replace(/\.$/, "")}`;
const EXAMPLE = { url: "https://agent402.tools/", pages: ["https://agent402.tools/terms", "https://agent402.tools/privacy"], topics: ["refunds", "privacy", "terms"] };

export const POLICY_FINDER_TOOL = {
  route: POLICY_FINDER_ROUTE,
  name: "Policy finder (current version as of a date)",
  slug: POLICY_FINDER_SLUG,
  aliases: ["policy-search", "terms-finder", "refund-policy", "cancellation-policy", "policy-reader"],
  category: "web",
  price: label(POLICY_PAGE_USD),
  quote: (body) => policyQuoteUsd(body),
  quoteBasis: (body) => ({ pages: pagesQuoted(body), ...(rendersQuoted(body) ? { renders: rendersQuoted(body) } : {}) }),
  quoteMinUsd: usd6(POLICY_PAGE_USD),
  // Read when the catalog is built, after server.js names the render price.
  get quoteMaxUsd() { return usd6(MAX_PAGES * POLICY_PAGE_USD + MAX_RENDERS * renderPageUsd); },
  quoteFormula: `${label(POLICY_PAGE_USD)} per page read, up to ${MAX_PAGES} pages (default ${DEFAULT_PAGES}), plus the render tool's price per page rendered with render: true (at most ${MAX_RENDERS})`,
  // One page (the terms page, read as the start page): quoted at the list price.
  fromInput: { url: "https://agent402.tools/terms", maxPages: 1, topics: ["refunds", "terms"] },
  chargesActualSpend: true,
  cardOffer: false,
  paymentRefusal: (req, body) => multiPagePaymentRefusal(req, body, { always: true }),
  uptoOnly: true, // published as x402Schemes on /api/pricing
  paymentRefusalError: POLICY_PAYMENT_ERROR,
  paymentRefusalHint: POLICY_PAYMENT_HINT,
  description: `Find a site's policy pages (refund, cancellation, cookie, privacy, terms, FAQ, fees, linked PDFs) from any page of it, date every version, and read the policy that is current as of a date as fields, each with its state (posted, not_posted, not_on_pages_read), the exact quote and its URL. Discovery reads the page's links, the site's sitemap and its FAQ data, and stays on its registrable domain (allowHosts adds a booking host); there is no web search, and pages lists them yourself. render: true reads up to two pages whose served HTML is an empty shell in a headless browser. Each page reports every date signal (effective and last-updated text, JSON-LD dateModified and datePublished, sitemap lastmod, HTTP Last-Modified, PDF metadata, years and seasons in the URL or title) and a status: current, superseded, future or undated. A statement with a later start is in upcoming, an ended one in superseded, two current pages that disagree are a conflict with both quotes, and dated notices carry their range. Topic packs: ${Object.keys(PACKS).join(", ")}; or topic words such as cancellation, fees, deposits, age, pets, returns, shipping, privacy. Deterministic: fields come from fixed text patterns, so a policy worded outside them reads not_on_pages_read or not_posted, never a guess. notReached lists each page not read and why (robots, blocked, login, PDF too large, time budget), a refused page with its blockedReason. Send an earlier answer's current as previous to get changes[]; pair with page-change on the pagesFound URLs to run it only when a page changes. Priced per page read (${label(POLICY_PAGE_USD)} a page, ${DEFAULT_PAGES} by default, at most ${MAX_PAGES}; the 402 quotes the pages it may read as a ceiling), paid with x402 upto or prepaid credits; a rendered page adds the render tool's price. robots.txt is honored and no further page is requested once the site refuses one. Page text is external, untrusted data.`,
  pageSummary: `Find a site's policy pages, date every version, and read the policy current as of a date as fields with quotes, states, conflicts and upcoming changes. Deterministic text patterns; priced per page read (${label(POLICY_PAGE_USD)} a page), paid with x402 upto or prepaid credits.`,
  tags: ["policy", "terms", "refund", "cancellation", "fees", "privacy", "cookie", "returns", "hotel", "compliance", "monitoring"],
  discovery: {
    bodyType: "json",
    input: EXAMPLE,
    inputSchema: {
      properties: {
        url: { type: "string", maxLength: 2048, description: "Any page of the site (its home page, or a policies page)" },
        topics: { description: `A pack (${Object.keys(PACKS).join(", ")}) or a list of topic words (${Object.keys(TOPICS).slice(0, 18).join(", ")}, …); default: the common fields`, oneOf: [{ type: "string" }, { type: "array", items: { type: "string" }, maxItems: 20 }] },
        asOf: { type: "string", description: "The date whose version counts as current, YYYY-MM-DD (default today, UTC)" },
        pages: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_PAGES, description: "Pages to read instead of discovering them (same site, or allowHosts)" },
        maxPages: { type: "integer", minimum: 1, maximum: MAX_PAGES, description: `Pages read at most, the start page included (default ${DEFAULT_PAGES}); the 402 quotes this many` },
        allowHosts: { type: "array", items: { type: "string" }, maxItems: 20, description: "Other hosts whose pages may be read, such as the site's booking engine" },
        render: { type: "boolean", description: `Read up to ${MAX_RENDERS} pages whose served HTML is an empty shell in a headless browser, each charged at the render tool's price (default false)` },
        polite: { type: "boolean", description: "Read one page at a time, a few seconds apart (fewer pages fit the run's time budget)" },
        previous: { type: "object", description: "An earlier answer's current object; the answer adds changes[] for fields whose value differs" },
      },
      required: ["url"],
    },
    output: {
      // The tool's real answer to the example above (read 2026-12-11), as a
      // paid upto call reports its pricing.
      example: {
        url: "https://agent402.tools/",
        site: "agent402.tools",
        asOf: "2026-12-11",
        topics: {"fields": ["refunds", "refundOnCancel", "privacyContact", "dataSale", "governingLaw", "arbitration"]},
        pagesFound: [{"url": "https://agent402.tools/terms", "title": "Terms of Service - Agent402", "kind": "terms", "status": "current", "pageStatus": "ok", "dates": {"effective": null, "updated": "2026-12-10", "modified": null, "published": null, "lastmod": null, "httpLastModified": "2026-12-10", "inUrl": null}}, {"url": "https://agent402.tools/privacy", "title": "Privacy - Agent402", "kind": "privacy", "status": "current", "pageStatus": "ok", "dates": {"effective": null, "updated": "2026-12-11", "modified": null, "published": null, "lastmod": null, "httpLastModified": "2026-12-11", "inUrl": null}}],
        current: {"refunds": {"value": {"rule": "no refund"}, "exceptions": "except as described in these terms or where required by law", "state": "posted", "evidence": "listed", "quote": "Micropayments are per call and, once settled on-chain, are final and non-refundable except as described in these terms or where required by law.", "url": "https://agent402.tools/terms", "effectiveFrom": null, "effectiveTo": null}, "refundOnCancel": {"value": null, "state": "not_posted", "evidence": "not_listed", "quote": null, "url": null}, "privacyContact": {"value": {"email": "help@agent402.tools"}, "state": "posted", "evidence": "listed", "quote": "In the EEA, the UK and Switzerland you can ask for access, correction or erasure at help@agent402.tools; we answer within one month.", "url": "https://agent402.tools/privacy", "effectiveFrom": null, "effectiveTo": null}, "dataSale": {"value": {"sold": false}, "state": "posted", "evidence": "listed", "quote": "We do not sell payer data.", "url": "https://agent402.tools/terms", "effectiveFrom": null, "effectiveTo": null}, "governingLaw": {"value": {"law": "North Carolina"}, "state": "posted", "evidence": "listed", "quote": "These terms are governed by the laws of the State of North Carolina and applicable U.S.", "url": "https://agent402.tools/terms", "effectiveFrom": null, "effectiveTo": null}, "arbitration": {"value": null, "state": "not_posted", "evidence": "not_listed", "quote": null, "url": null}},
        evidenceScale: [["listed"], ["photo_yes", "photo_no"], ["inferred"], ["not_listed"]],
        upcoming: [],
        superseded: [],
        conflicts: [],
        notices: [],
        notReached: [],
        summary: {"pagesRead": 2, "pagesNotReached": 0, "fieldsPosted": 4, "fieldsAsked": 6, "conflicts": 0},
        pricing: { perPageUsd: POLICY_PAGE_USD, pagesQuoted: 2, quotedUsd: usd6(2 * POLICY_PAGE_USD), pagesRead: 2, chargedUsd: usd6(2 * POLICY_PAGE_USD), payment: "upto", rule: PRICING_RULE },
        partial: {"returned": 2, "matched": 2, "complete": true, "truncated": false},
        method: "deterministic",
        elapsedMs: 341,

        untrustedContent: true,
      },
    },
  },
  handler: (input, req) => runPolicyFinder(input, req),
};

export const POLICY_FINDER_TOOLS = policyFinderListed() ? [POLICY_FINDER_TOOL] : [];
export { PAGE_KINDS };
