// Crawl kit: site-level discovery and bounded crawling for agents.
//
//   site-map   ($0.005) discover a site's URLs from robots.txt -> sitemap(s)
//              (incl. sitemap indexes and gzipped sitemaps) plus the start
//              page's internal links. Same-host, normalized, deduped.
//   site-crawl ($0.02)  breadth-first crawl from a start URL over internal
//              links, honouring robots.txt for our user-agent, returning each
//              page as markdown (or clean text) plus its internal links.
//
// Both tools reach arbitrary caller-chosen hosts, so they belong in
// WALLET_ONLY_SLUGS (never PoW-farmable egress) and in test-all's lenient
// NETWORK set.
//
// SSRF: EVERY request these tools make goes through the same policy as the
// other URL-taking tools. assertPublicUrl() validates the target before the
// request (scheme, userinfo stripped, IP literal + DNS answer must be public)
// and the connection itself rides ssrfDispatcher, whose connect-time lookup
// refuses private/loopback/link-local/metadata answers (DNS-rebinding safe).
// Redirects are followed MANUALLY (capped), and every hop is re-validated the
// same way before it is requested. Discovered links are filtered before they
// are ever fetched: non-http(s) schemes dropped, private IP literals refused
// outright, and the same-host policy applied; anything the guard refuses at
// fetch time (a hostname that does not resolve or resolves privately: the
// guard answers both alike) is counted under skipped.unsafe and never retried.
//
// Budgets are hard, shared across every fetch a call makes (time, bytes,
// fetch count) so a hostile or merely huge site cannot hold the event loop or
// the buyer's money hostage: a call that exhausts its budget before ANY page
// succeeded answers 504 (a >= 400 cancels settlement, nobody is charged);
// once at least one page succeeded, exhaustion answers 200 with
// truncated:true and the partial result.
//
// Deterministic end to end: no LLM anywhere. Pages are parsed and converted in
// the HTML worker (src/tools/html-parse-ops.js pageContentFromHtml); robots.txt
// parsing is kit.js's parseRobots/robotsAllowsForToken. Covered by scripts/test-crawl-kit.js.

import { ceilingLeftMs } from "../run-ceiling.js";
import { gunzipSync, constants as zlib } from "node:zlib";
import { isIP } from "node:net";
import { runHtml } from "./html-pool.js";
import { cleanText } from "./html-parse-ops.js";
import { ssrfDispatcher, assertPublicUrl, isSsrfBlock, isPrivateIp, UNRESOLVED_OR_PRIVATE } from "./fetch-guard.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { parseRobots, robotsAllowsForToken } from "./kit.js";
import { markUntrusted } from "./provenance.js";
import { notChargedHere } from "../not-charged.js";

// Its own string and robots.txt product token (RFC 9309), from the one list
// of our User-Agents (src/user-agents.js).
import { SITE_CRAWL_UA, SITE_CRAWL_TOKEN } from "../user-agents.js";
import { sitemapTexts, sitemapsDeclared } from "./sitemap-scan.js";
import { ReadPages, encodeCrawlCursor, decodeCrawlCursor, CURSOR_MAX_CHARS, CURSOR_MAX_PAGES } from "./crawl-cursor.js";
import { noteHostRequest } from "../seller-load.js"; // the request log /crawler describes
export const CRAWL_USER_AGENT = SITE_CRAWL_UA;
const ROBOTS_UA_PRODUCT = SITE_CRAWL_TOKEN;

const MAX_REDIRECTS = 5;
const MAX_URL_LEN = 2048;

// Budgets. Mutable through the test seam ONLY so the offline test can drive
// the timeout paths in milliseconds instead of tens of seconds; handlers read
// them at call time.
const CONFIG = {
  // site-map
  MAP_MAX_FETCHES: 6,
  MAP_TOTAL_MS: 15_000,
  MAP_FETCH_MS: 6_000,
  MAP_TOTAL_BYTES: 5 * 1024 * 1024,
  // site-crawl
  CRAWL_CONCURRENCY: 3,
  CRAWL_TOTAL_MS: 25_000,
  CRAWL_FETCH_MS: 8_000,
  CRAWL_TOTAL_BYTES: 4 * 1024 * 1024,
  // Per-page byte cap. Parsing runs in the HTML worker (src/tools/html-pool.js),
  // so this bounds worker time and memory per page, not the event loop: a 2 MB
  // page measured ~1 s (parse + clone + Readability + turndown), and 300 KB
  // keeps a page under ~150 ms so a crawl's pages share the workers fairly.
  // Anything larger is truncated, never refused.
  CRAWL_PAGE_BYTES: 300 * 1024,
  // sitemapFirst: the sitemaps are read inside the crawl's own time and byte
  // budget, and never take more of it than this.
  CRAWL_SITEMAP_FETCHES: 4,
  CRAWL_SITEMAP_MS: 6_000,
  CRAWL_SITEMAP_BYTES: 256 * 1024, // each; a longer one is read that far
};
// Global in-flight cap across ALL concurrent site-crawl callers (per process).
// Overflow answers 503, not 400: the input was fine, and a >= 400 cancels
// settlement so nobody is charged for a queue we chose not to serve.
const CRAWL_GLOBAL_MAX = Math.max(1, parseInt(process.env.CRAWL_GLOBAL_MAX || "2", 10) || 2);
let crawlInFlight = 0;
const MAP_MAX_LIMIT = 500;
const MAP_DEFAULT_LIMIT = 100;
const CRAWL_MAX_LIMIT = 20;
const CRAWL_DEFAULT_LIMIT = 10;
const CRAWL_MAX_DEPTH = 2;
const CRAWL_DEFAULT_DEPTH = 1;
const CRAWL_MAX_CHARS = 20_000;
const CRAWL_DEFAULT_CHARS = 8_000;
const CRAWL_LINKS_PER_PAGE_OUT = 100; // links listed per page in the response
const CRAWL_LINKS_PER_PAGE_QUEUE = 300; // links considered for the queue per page
const MAX_PATTERNS = 20;
const MAX_PATTERN_LEN = 200;

// A start URL its robots.txt disallows: 403 before any page is read, so the
// call is not settled, with the rule that decided it (the refusal shape the
// caller-URL readers answer: hint, robotsDisallowed, robotsRule, robotsUrl, fix).
function robotsStartRefusal(robotsUrl, rule) {
  const printable = String(rule ?? "").replace(/[^\x20-\x7e]/g, "?");
  const r = printable.length > 200 ? `${printable.slice(0, 197)}...` : printable;
  return Object.assign(
    new Error(`This site's robots.txt (${robotsUrl}) does not allow ${ROBOTS_UA_PRODUCT} to read this URL (${r}), so it was not fetched`),
    { statusCode: 403, hint: "robots-disallowed", robotsDisallowed: true, robotsRule: r, robotsUrl, fix: `The site asks ${ROBOTS_UA_PRODUCT} not to read this path. Send a start URL whose robots.txt allows ${ROBOTS_UA_PRODUCT}.` },
  );
}

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

// ---------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------
function takeStartUrl(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) throw bad('"url" is required');
  if (s.length > MAX_URL_LEN) throw bad(`"url" is capped at ${MAX_URL_LEN} characters`);
  let url;
  try { url = new URL(s); } catch { throw bad('"url" is not a valid absolute URL'); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw bad("Only http(s) URLs are supported");
  if (!url.hostname) throw bad('"url" has no host');
  return normalizeUrl(url);
}

function takeInt(input, field, { min, max, def }) {
  const v = input[field];
  if (v === undefined || v === null || v === "") return def;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  if (!Number.isInteger(n)) throw bad(`"${field}" must be an integer between ${min} and ${max}`);
  if (n < min || n > max) throw bad(`"${field}" must be between ${min} and ${max}`);
  return n;
}

function takeBool(input, field, def) {
  const v = input[field];
  if (v === undefined || v === null || v === "") return def;
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  throw bad(`"${field}" must be a boolean`);
}

function takePatterns(input, field) {
  const v = input[field];
  if (v === undefined || v === null) return [];
  const arr = Array.isArray(v) ? v : typeof v === "string" ? [v] : null;
  if (!arr) throw bad(`"${field}" must be an array of substrings`);
  if (arr.length > MAX_PATTERNS) throw bad(`"${field}" is capped at ${MAX_PATTERNS} entries`);
  const out = [];
  for (const p of arr) {
    if (typeof p !== "string") throw bad(`"${field}" entries must be strings`);
    const s = p.trim();
    if (!s) continue;
    if (s.length > MAX_PATTERN_LEN) throw bad(`"${field}" entries are capped at ${MAX_PATTERN_LEN} characters`);
    out.push(s.toLowerCase());
  }
  return out;
}

// ---------------------------------------------------------------------------
// URL normalization + host policy
// ---------------------------------------------------------------------------
// Canonical string form: lowercase scheme/host, default port dropped, fragment
// dropped, userinfo dropped, empty query dropped. Returns null for anything
// that is not http(s) or does not parse.
export function normalizeUrl(raw, base) {
  let u;
  try { u = base ? new URL(raw, base) : new URL(raw); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname) return null;
  u.hash = "";
  u.username = "";
  u.password = "";
  u.hostname = u.hostname.toLowerCase();
  if ((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) u.port = "";
  let s = u.href;
  if (s.endsWith("?")) s = s.slice(0, -1);
  if (s.length > MAX_URL_LEN) return null;
  return s;
}

function rootHost(host) {
  return host.toLowerCase().replace(/^www\./, "");
}

// The start site's host policy. `www.` and bare forms of the same name are one
// site (they redirect into each other on most of the web); with subdomains on,
// any label under the start name counts (`docs.example.com` for `example.com`).
export function hostAllowed(hostname, startHost, includeSubdomains) {
  const h = String(hostname || "").toLowerCase();
  const start = String(startHost || "").toLowerCase();
  const root = rootHost(start);
  if (h === start || h === root || h === `www.${root}`) return true;
  if (includeSubdomains && h.endsWith(`.${root}`)) return true;
  return false;
}

// Cheap synchronous refusal for IP-literal targets. The DNS-level guard runs at
// fetch time (assertPublicUrl + ssrfDispatcher); this just keeps obviously
// private literals out of the queue and the counts honest.
function isPrivateLiteral(hostname) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "");
  return isIP(host) ? isPrivateIp(host) : false;
}

// ---------------------------------------------------------------------------
// Budgeted fetch (manual redirects, every hop re-guarded)
// ---------------------------------------------------------------------------
const CEILING_WRAP_UP_MS = 1_000;
class Budget {
  constructor({ totalMs, fetchMs, totalBytes, maxFetches = Infinity }) {
    // Inside the run's ceiling, when it has one (src/run-ceiling.js), with time
    // left to read the last page and answer with what was read.
    this.deadline = Date.now() + Math.min(totalMs, Math.max(0, ceilingLeftMs() - CEILING_WRAP_UP_MS));
    this.fetchMs = fetchMs;
    this.bytesLeft = totalBytes;
    this.fetchesLeft = maxFetches;
    this.fetches = 0;
    this.exhausted = false;
  }
  remainingMs() { return this.deadline - Date.now(); }
  timeUp() { return this.remainingMs() <= 50; }
  canFetch() { return !this.timeUp() && this.fetchesLeft > 0 && this.bytesLeft > 0; }
  takeFetch() { this.fetchesLeft--; this.fetches++; }
}

const TEXTUAL_TYPES = /^(text\/|application\/(xhtml\+xml|xml|rss\+xml|atom\+xml|json|ld\+json|x-gzip|gzip))/i;
const HTML_TYPES = /^(text\/html|application\/xhtml\+xml)/i;
const GZIP_TYPES = /^application\/(x-)?gzip/i;

function classifyError(err) {
  if (isSsrfBlock(err)) return "unsafe";
  if (err && err.statusCode === 400 && /private address/i.test(err.message)) return "unsafe";
  if (err && (err.name === "TimeoutError" || err.name === "AbortError")) return "timeout";
  return "error";
}

// Read a body under a byte cap. Returns { buffer, overflow }.
async function readBody(response, maxBytes, partial) {
  if (!response.body) return { buffer: Buffer.alloc(0), overflow: false };
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    if (received > maxBytes) {
      if (partial) chunks.push(value.subarray(0, value.length - (received - maxBytes)));
      try { await reader.cancel(); } catch { /* ignore */ }
      return { buffer: Buffer.concat(chunks), overflow: true };
    }
    chunks.push(value);
  }
  return { buffer: Buffer.concat(chunks), overflow: false };
}

/**
 * Fetch one URL under the shared budget.
 * Resolves to one of:
 *   { ok: true, status, finalUrl, contentType, text, redirects }
 *   { ok: false, kind: "http",    status, finalUrl }        non-2xx response
 *   { ok: false, kind: "binary",  status, finalUrl, contentType }
 *   { ok: false, kind: "offsite", finalUrl }               a redirect left the site
 *   { ok: false, kind: "unsafe" }                          guard refused a hop
 *   { ok: false, kind: "robots" | "offsite", finalUrl }     hopAllowed refused a hop
 *   { ok: false, kind: "timeout" | "error" | "toolarge" | "budget" }
 * Never throws for upstream conditions; never relays upstream bodies in errors.
 * With `partial`, a body past maxBytes is cut there and served, and a gzipped
 * one is read from its first 64 KB.
 */
async function budgetedFetch(startUrl, budget, { hostPolicy, hopAllowed = null, onRequest = null, maxBytes, partial = false, accept = "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5", textualOnly = true }) {
  if (!budget.canFetch()) return { ok: false, kind: "budget" };
  budget.takeFetch();
  let url = startUrl;
  let redirects = 0;
  for (;;) {
    let parsed;
    try {
      parsed = await assertPublicUrl(url);
    } catch (err) {
      return { ok: false, kind: classifyError(err) === "unsafe" ? "unsafe" : "error" };
    }
    if (hostPolicy && !hostPolicy(parsed.hostname)) return { ok: false, kind: "offsite", finalUrl: parsed.href };
    // A caller that judges every hop (the large crawl's robots.txt rules, read
    // again for each redirect target) refuses one before it is requested.
    // It answers true, or the kind to refuse with ("robots", "offsite").
    const verdict = hopAllowed ? hopAllowed(parsed.href) : true;
    if (verdict !== true) return { ok: false, kind: typeof verdict === "string" ? verdict : "robots", finalUrl: parsed.href };
    const timeoutMs = Math.max(1, Math.min(budget.fetchMs, budget.remainingMs()));
    if (timeoutMs <= 50) return { ok: false, kind: "budget" };
    // A ref'd timer + AbortController (not AbortSignal.timeout, whose timer is
    // unref'd) bounds headers AND body for this hop; cleared on every exit.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(Object.assign(new Error("fetch timed out"), { name: "TimeoutError" })), timeoutMs);
    let hop;
    try {
      hop = await fetchHop(parsed, controller.signal);
    } finally {
      clearTimeout(timer);
    }
    if (hop.redirectTo) { url = hop.redirectTo; continue; }
    return hop;
  }

  async function fetchHop(parsed, signal) {
    let res;
    try {
      noteHostRequest(parsed.href, "site-crawl");
      // Called as each request goes out (the large crawl counts a page as
      // charged once any request for it was sent).
      if (onRequest) onRequest(parsed.href);
      res = await fetch(parsed.href, {
        method: "GET",
        redirect: "manual",
        headers: { "User-Agent": CRAWL_USER_AGENT, Accept: accept },
        signal,
        dispatcher: ssrfDispatcher,
      });
    } catch (err) {
      const kind = classifyError(err);
      return { ok: false, kind: kind === "timeout" && budget.timeUp() ? "budget" : kind };
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      try { res.body?.cancel()?.catch?.(() => {}); } catch { /* already settled */ }
      redirects++;
      if (redirects > MAX_REDIRECTS) return { ok: false, kind: "error", finalUrl: parsed.href };
      const next = normalizeUrl(res.headers.get("location"), parsed.href);
      if (!next) return { ok: false, kind: "error", finalUrl: parsed.href };
      if (isPrivateLiteral(new URL(next).hostname)) return { ok: false, kind: "unsafe" };
      return { redirectTo: next };
    }
    const finalUrl = parsed.href;
    const contentType = (res.headers.get("content-type") || "").trim();
    if (res.status < 200 || res.status >= 300) {
      try { res.body?.cancel()?.catch?.(() => {}); } catch { /* ignore */ }
      return { ok: false, kind: "http", status: res.status, finalUrl };
    }
    const mime = contentType.split(";")[0].trim().toLowerCase();
    if (textualOnly && mime && !TEXTUAL_TYPES.test(mime)) {
      try { res.body?.cancel()?.catch?.(() => {}); } catch { /* ignore */ }
      return { ok: false, kind: "binary", status: res.status, finalUrl, contentType: mime };
    }
    const cap = Math.min(maxBytes, budget.bytesLeft);
    let body;
    try {
      body = await readBody(res, cap, partial);
    } catch (err) {
      const kind = classifyError(err);
      return { ok: false, kind: kind === "timeout" ? (budget.timeUp() ? "budget" : "timeout") : "error", finalUrl };
    }
    budget.bytesLeft -= body.buffer.length;
    if (body.overflow && !partial) {
      if (budget.bytesLeft <= 0) budget.exhausted = true;
      return { ok: false, kind: "toolarge", status: res.status, finalUrl };
    }
    let buffer = body.buffer;
    if (GZIP_TYPES.test(mime) || /\.gz$/i.test(new URL(finalUrl).pathname) || (buffer[0] === 0x1f && buffer[1] === 0x8b)) {
      try {
        buffer = partial
          ? gunzipSync(buffer.subarray(0, 64 * 1024), { maxOutputLength: 4 * 1024 * 1024, finishFlush: zlib.Z_SYNC_FLUSH })
          : gunzipSync(buffer, { maxOutputLength: cap });
      } catch {
        return { ok: false, kind: "error", finalUrl };
      }
    }
    return { ok: true, status: res.status, finalUrl, contentType: mime, text: buffer.toString("utf8"), redirects };
  }
}

// ---------------------------------------------------------------------------
// Parsers (pure)
// ---------------------------------------------------------------------------
export function sitemapDeclarations(robotsText) {
  return sitemapsDeclared(robotsText, 50);
}

// Returns { index: boolean, locs: string[] } from sitemap XML, or a plain-text
// URL list (one per line). Bounded at 5,000 entries per document.
export function parseSitemap(text) {
  const s = String(text || "");
  if (/<(urlset|sitemapindex)[\s>]/i.test(s)) {
    const index = /<sitemapindex[\s>]/i.test(s);
    const locs = [];
    for (const loc of sitemapTexts(s, "loc", 5000)) {
      // ONE pass: decoding &amp; first would turn "&amp;lt;" into "<" (the
      // classic double-unescape), so every entity is replaced in a single scan.
      locs.push(loc.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" }[e])));
    }
    return { index, locs };
  }
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//i.test(l)).slice(0, 5000);
  return { index: false, locs: lines };
}

// A tag ends at the next "<".
const HREF_RE = /<a\b[^<>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const BASE_RE = /<base\b[^<>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

// Absolute, normalized, deduped http(s) links from an HTML document, in
// document order. Regex-based on purpose: cheap enough for site-map's single
// homepage read and for the crawl's link discovery, no DOM needed.
export function extractLinks(html, baseUrl, cap = 2000) {
  const s = String(html || "");
  let base = baseUrl;
  const b = s.match(BASE_RE);
  if (b) {
    const candidate = normalizeUrl(b[1] ?? b[2] ?? b[3] ?? "", baseUrl);
    if (candidate) base = candidate;
  }
  const out = [];
  const seen = new Set();
  for (const m of s.matchAll(HREF_RE)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw || raw.startsWith("#")) continue;
    if (/^(javascript|mailto|tel|data|ftp|file|blob|about):/i.test(raw)) continue;
    const n = normalizeUrl(raw.replace(/&amp;/g, "&"), base);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    if (out.length >= cap) break;
  }
  return out;
}

// HTML -> { title, content, hiddenContent } in markdown or text, parsed in the
// HTML worker (./html-parse-ops.js pageContentFromHtml): Readability's main
// content when it parses, the cleaned <body> when it does not.
export async function pageContent(html, url, format) {
  return runHtml("pageContent", { html, url, format }, Buffer.byteLength(String(html ?? "")));
}
/** The input checks of site-map, run before payment and before any source is read. */
function readSiteMapInput(input) {
  const startUrl = takeStartUrl(input.url);
  const limit = takeInt(input, "limit", { min: 1, max: MAP_MAX_LIMIT, def: MAP_DEFAULT_LIMIT });
  const includeSubdomains = takeBool(input, "includeSubdomains", false);
  let search = null;
  if (input.search !== undefined && input.search !== null && input.search !== "") {
    if (typeof input.search !== "string") throw bad('"search" must be a string');
    if (input.search.length > MAX_PATTERN_LEN) throw bad(`"search" is capped at ${MAX_PATTERN_LEN} characters`);
    search = input.search.toLowerCase();
  }
  const start = new URL(startUrl);
  if (isPrivateLiteral(start.hostname)) throw bad("URL resolves to a private address");
  const hostPolicy = (h) => hostAllowed(h, start.hostname, includeSubdomains);
  return { startUrl, limit, includeSubdomains, search, hostPolicy };
}

// ---------------------------------------------------------------------------
// site-map
// ---------------------------------------------------------------------------
async function siteMapHandler(input) {
  const { startUrl, limit, includeSubdomains, search, hostPolicy } = readSiteMapInput(input);
  // The start page is read with this kit's own string, so its token decides.
  await assertRobotsAllow(startUrl, { token: ROBOTS_UA_PRODUCT });
  const budget = new Budget({ totalMs: CONFIG.MAP_TOTAL_MS, fetchMs: CONFIG.MAP_FETCH_MS, totalBytes: CONFIG.MAP_TOTAL_BYTES, maxFetches: CONFIG.MAP_MAX_FETCHES });
  const fetchedAt = new Date().toISOString();

  // 1. The start page itself: its reachability is the precondition for the
  //    whole answer (422 if it does not serve), and its links are a source.
  const home = await budgetedFetch(startUrl, budget, { hostPolicy, maxBytes: 2 * 1024 * 1024 });
  if (!home.ok) {
    if (home.kind === "http") throw bad(home.status >= 500 ? `Start URL returned HTTP ${home.status} - upstream issue, try again later` : `Start URL returned HTTP ${home.status} - check the URL is correct and publicly reachable`, home.status >= 500 ? 502 : 422);
    if (home.kind === "unsafe") throw bad(UNRESOLVED_OR_PRIVATE);
    if (home.kind === "offsite") throw bad("Start URL redirected off the site - give the final host as the start URL", 422);
    if (home.kind === "budget" || home.kind === "timeout") throw bad("Start URL did not respond within the time budget", 504);
    if (home.kind === "binary") throw bad("Start URL is not an HTML or text document", 422);
    if (home.kind === "toolarge") throw bad("Start URL document exceeds the size cap", 422);
    throw bad("Could not connect to the start URL", 422);
  }
  const siteHost = new URL(home.finalUrl).hostname;
  const origin = new URL(home.finalUrl).origin;
  const urls = new Map(); // normalized -> source ("sitemap" | "links")
  const counts = { sitemap: 0, links: 0 };
  const warnings = [];
  const add = (u, source) => {
    const n = normalizeUrl(u);
    if (!n) return;
    const h = new URL(n).hostname;
    if (!hostAllowed(h, siteHost, includeSubdomains) || isPrivateLiteral(h)) return;
    if (urls.has(n)) return;
    urls.set(n, source);
    counts[source]++;
  };
  add(home.finalUrl, "links");
  if (HTML_TYPES.test(home.contentType || "") || /<a\b/i.test(home.text)) {
    for (const l of extractLinks(home.text, home.finalUrl)) add(l, "links");
  }

  // 2. robots.txt -> declared sitemaps (fallback /sitemap.xml).
  let declared = [];
  let robotsRead = false;
  const robots = await budgetedFetch(`${origin}/robots.txt`, budget, { hostPolicy, maxBytes: 512 * 1024 });
  if (robots.ok) {
    robotsRead = true;
    declared = sitemapDeclarations(robots.text);
  }
  const sitemapQueue = [];
  const seenSitemaps = new Set();
  const enqueueSitemap = (u) => {
    const n = normalizeUrl(u, origin);
    if (!n || seenSitemaps.has(n)) return;
    const h = new URL(n).hostname;
    if (!hostAllowed(h, siteHost, true) || isPrivateLiteral(h)) return; // sitemaps may live on a sibling subdomain
    seenSitemaps.add(n);
    sitemapQueue.push(n);
  };
  for (const d of declared) enqueueSitemap(d);
  if (!sitemapQueue.length) enqueueSitemap(`${origin}/sitemap.xml`);

  // 3. sitemaps (indexes expand into the same queue) while fetches remain.
  let sitemapsRead = 0;
  let truncated = false;
  while (sitemapQueue.length && budget.canFetch()) {
    const sm = sitemapQueue.shift();
    const r = await budgetedFetch(sm, budget, { hostPolicy: (h) => hostAllowed(h, siteHost, true), maxBytes: CONFIG.MAP_TOTAL_BYTES });
    if (r.kind === "budget") { truncated = true; break; }
    if (!r.ok) continue; // a 404 sitemap is the normal case for many sites
    sitemapsRead++;
    const parsed = parseSitemap(r.text);
    if (parsed.index) {
      for (const child of parsed.locs) enqueueSitemap(child);
    } else {
      for (const loc of parsed.locs) add(loc, "sitemap");
    }
  }
  if (sitemapQueue.length) truncated = true; // indexes we could not afford to expand
  if (budget.exhausted) truncated = true;

  // 4. filter, order (sitemap entries first in document order, then links), cap.
  let all = [...urls.keys()];
  if (search) all = all.filter((u) => u.toLowerCase().includes(search));
  const total = all.length;
  const out = all.slice(0, limit);
  if (total > limit) truncated = true;
  if (!robotsRead) warnings.push("robots.txt not readable");
  if (!sitemapsRead) warnings.push("no sitemap readable (URLs come from page links only)");

  return {
    url: home.finalUrl,
    host: siteHost,
    total,
    urls: out,
    sources: { sitemap: counts.sitemap, links: counts.links },
    sitemapsRead,
    truncated,
    search,
    fetches: budget.fetches,
    warnings,
    source: "robots.txt, sitemap(s) and start-page links, fetched live",
    fetchedAt,
  };
}

// ---------------------------------------------------------------------------
// site-crawl
// ---------------------------------------------------------------------------
async function siteCrawlHandler(input) {
  // Global gate: each crawl fetches and parses many pages, and its parses share
  // the HTML workers with every other HTML tool, so concurrent crawls are capped.
  // Overflow is a 503 (capacity), never a 400, and a >= 400 cancels settlement
  // so the caller is not charged for it.
  if (crawlInFlight >= CRAWL_GLOBAL_MAX) {
    const e = new Error(`Crawler is at capacity right now, retry in a few seconds.${notChargedHere()}`);
    e.statusCode = 503; throw e;
  }
  crawlInFlight++;
  try { return await siteCrawlRun(input); } finally { crawlInFlight--; }
}

// Page URLs from the site's sitemaps, in document order: the ones robots.txt
// names, else /sitemap.xml, an index expanded as it is met. `allowed` decides
// each sitemap URL. The reads are charged to the crawl's own budget.
// `limits` ({ fetches, ms, bytes }) widens the sitemap share for a larger crawl,
// and `hopAllowed` (budgetedFetch's) judges every hop of every sitemap read.
async function* sitemapPages({ origin, robotsText, budget, hostPolicy, allowed, read, limits = null, hopAllowed = null }) {
  const L = { fetches: CONFIG.CRAWL_SITEMAP_FETCHES, ms: CONFIG.CRAWL_SITEMAP_MS, bytes: CONFIG.CRAWL_SITEMAP_BYTES, ...(limits || {}) };
  const own = new Budget({
    totalMs: Math.min(L.ms, budget.remainingMs()),
    fetchMs: L.ms,
    totalBytes: budget.bytesLeft,
    maxFetches: L.fetches,
  });
  const queue = [];
  const seen = new Set();
  const add = (raw) => {
    const u = normalizeUrl(raw, origin);
    if (!u || seen.has(u)) return;
    seen.add(u);
    const h = new URL(u).hostname;
    if (hostPolicy(h) && !isPrivateLiteral(h) && allowed(u)) queue.push(u);
  };
  for (const u of sitemapDeclarations(robotsText)) add(u);
  if (!queue.length) add(`${origin}/sitemap.xml`);
  while (queue.length && own.canFetch()) {
    const left = own.bytesLeft;
    const r = await budgetedFetch(queue.shift(), own, { hostPolicy, hopAllowed, maxBytes: L.bytes, partial: true });
    budget.fetches++;
    budget.bytesLeft -= left - own.bytesLeft;
    if (!r.ok) continue; // many sites have none
    read.count++;
    const doc = parseSitemap(r.text);
    if (doc.index) for (const u of doc.locs.slice(0, L.fetches)) add(u);
    else yield* doc.locs;
  }
}

// The settings a cursor carries, so the next call needs only the start URL and
// the cursor; a setting that call sends wins.
const CURSOR_SETTINGS = ["limit", "maxDepth", "sameHost", "sitemapFirst", "includePatterns", "excludePatterns", "format", "maxCharsPerPage"];
const isSent = (v) => v !== undefined && v !== null && v !== "";

/** The input checks of site-crawl: the settings of the crawl it starts or resumes. */
function readSiteCrawlInput(sent) {
  const startUrl = takeStartUrl(sent.url);
  let resumed = null;
  if (isSent(sent.cursor)) {
    resumed = decodeCrawlCursor(sent.cursor, startUrl);
    if (!resumed) throw bad('"cursor" is not one this tool returned for this start URL: send the "url" of the first call with the "cursor" it answered, unchanged');
  }
  const input = { ...sent };
  if (resumed) for (const k of CURSOR_SETTINGS) if (!isSent(input[k])) input[k] = resumed.options[k];
  const limit = takeInt(input, "limit", { min: 1, max: CRAWL_MAX_LIMIT, def: CRAWL_DEFAULT_LIMIT });
  const maxDepth = takeInt(input, "maxDepth", { min: 0, max: CRAWL_MAX_DEPTH, def: CRAWL_DEFAULT_DEPTH });
  const sameHost = takeBool(input, "sameHost", true);
  const sitemapFirst = takeBool(input, "sitemapFirst", false);
  const includePatterns = takePatterns(input, "includePatterns");
  const excludePatterns = takePatterns(input, "excludePatterns");
  const format = input.format === undefined || input.format === null || input.format === "" ? "markdown" : input.format;
  if (format !== "markdown" && format !== "text") throw bad('"format" must be "markdown" or "text"');
  const maxChars = takeInt(input, "maxCharsPerPage", { min: 200, max: CRAWL_MAX_CHARS, def: CRAWL_DEFAULT_CHARS });
  const start = new URL(startUrl);
  if (isPrivateLiteral(start.hostname)) throw bad("URL resolves to a private address");
  return { startUrl, resumed, input, limit, maxDepth, sameHost, sitemapFirst, includePatterns, excludePatterns, format, maxChars, start };
}
async function siteCrawlRun(sent) {
  const { startUrl, resumed, input, limit, maxDepth, sameHost, sitemapFirst, includePatterns, excludePatterns, format, maxChars, start } = readSiteCrawlInput(sent);
  // sameHost:false widens to SUBDOMAINS of the start site only, never the open web.
  const hostPolicy = (h) => hostAllowed(h, start.hostname, !sameHost);
  const budget = new Budget({ totalMs: CONFIG.CRAWL_TOTAL_MS, fetchMs: CONFIG.CRAWL_FETCH_MS, totalBytes: CONFIG.CRAWL_TOTAL_BYTES });
  const fetchedAt = new Date().toISOString();

  // robots.txt once, for our token. Unreadable robots = unrestricted (the same
  // stance as robots-check); a readable one is honoured for every URL.
  let robotsGroups = null;
  const robots = await budgetedFetch(`${start.origin}/robots.txt`, budget, { hostPolicy, maxBytes: 512 * 1024 });
  if (robots.ok) robotsGroups = parseRobots(robots.text);
  // Groups are matched on the exact product token (or the brand token), never
  // a substring of it (kit.js robotsAllowsForToken).
  const robotsVerdict = (u) => {
    if (!robotsGroups) return { allowed: true, matchedRule: null };
    const p = new URL(u);
    return robotsAllowsForToken(robotsGroups, ROBOTS_UA_PRODUCT, p.pathname + p.search);
  };
  const robotsAllowed = (u) => robotsVerdict(u).allowed;
  // Pages read by this crawl's earlier calls and this one (src/tools/crawl-cursor.js).
  const readPages = resumed ? resumed.read : new ReadPages();
  {
    const v = robotsVerdict(startUrl);
    if (!v.allowed) throw robotsStartRefusal(`${start.origin}/robots.txt`, v.matchedRule);
  }

  const matchesPatterns = (u) => {
    const lower = u.toLowerCase();
    if (includePatterns.length && !includePatterns.some((p) => lower.includes(p))) return false;
    if (excludePatterns.length && excludePatterns.some((p) => lower.includes(p))) return false;
    return true;
  };

  const pages = [];
  const skipped = { robots: 0, offsite: 0, unsafe: 0, limit: 0, depth: 0, pattern: 0, binary: 0, error: 0 };
  const seen = new Set([startUrl]);
  const queue = resumed ? [] : [{ url: startUrl, depth: 0 }];
  let attempts = 0; // fetch slots taken (pages + failed attempts), bounded by limit
  let startFailure = null;
  let timedOut = false;

  const consider = (link, depth) => {
    if (seen.has(link)) return;
    seen.add(link);
    if (readPages.has(link)) return;
    const h = new URL(link).hostname;
    if (isPrivateLiteral(h)) { skipped.unsafe++; return; }
    if (!hostPolicy(h)) { skipped.offsite++; return; }
    if (depth > maxDepth) { skipped.depth++; return; }
    if (!matchesPatterns(link)) { skipped.pattern++; return; }
    if (!robotsAllowed(link)) { skipped.robots++; return; }
    queue.push({ url: link, depth });
  };

  // sitemapFirst: the pages the sitemap names are queued ahead of the start
  // page's links, one link from the start, under the same rules as a link.
  let sitemap = null;
  const queueSitemapPages = async () => {
    sitemap = { sitemapsRead: 0, pagesQueued: 0 };
    if (limit < 2 || maxDepth < 1) return;
    const read = { count: 0 };
    let refusals = 0;
    for await (const loc of sitemapPages({ origin: start.origin, robotsText: robots.ok ? robots.text : "", budget, hostPolicy, allowed: robotsAllowed, read })) {
      const u = normalizeUrl(loc);
      if (!u) continue;
      const before = skipped.robots;
      consider(u, 1);
      refusals += skipped.robots - before;
      // One more than the crawl can read, so a longer sitemap reads as truncated.
      if (queue.length >= limit || refusals >= CRAWL_LINKS_PER_PAGE_QUEUE) break;
    }
    sitemap = { sitemapsRead: read.count, pagesQueued: queue.length };
  };

  const processOne = async ({ url, depth }) => {
    const r = await budgetedFetch(url, budget, { hostPolicy, maxBytes: CONFIG.CRAWL_PAGE_BYTES });
    const isStart = url === startUrl;
    if (!r.ok && r.kind === "budget") { timedOut = true; queue.unshift({ url, depth }); seen.add(url); attempts--; return; }
    readPages.add(url);
    if (!r.ok) {
      if (isStart) { startFailure = r; return; }
      if (r.kind === "offsite") skipped.offsite++;
      else if (r.kind === "unsafe") skipped.unsafe++;
      else if (r.kind === "binary") skipped.binary++;
      else if (r.kind === "http") pages.push({ url: r.finalUrl || url, status: r.status, title: null, depth, content: "", contentChars: 0, links: [] });
      else skipped.error++;
      return;
    }
    if (r.finalUrl !== url) { seen.add(r.finalUrl); readPages.add(r.finalUrl); }
    let title = null;
    let content = "";
    let links = [];
    let hiddenContent = null;
    if (HTML_TYPES.test(r.contentType || "") || /<html|<body|<a\b/i.test(r.text.slice(0, 4096))) {
      const pc = await pageContent(r.text, r.finalUrl, format);
      title = pc.title;
      content = pc.content;
      hiddenContent = pc.hiddenContent;
      links = extractLinks(r.text, r.finalUrl, CRAWL_LINKS_PER_PAGE_QUEUE);
    } else {
      content = cleanText(r.text);
    }
    const contentTruncated = content.length > maxChars;
    if (contentTruncated) content = content.slice(0, maxChars);
    const internal = links.filter((l) => { const h = new URL(l).hostname; return hostPolicy(h) && !isPrivateLiteral(h); });
    const page = { url: r.finalUrl, status: r.status, title, depth, content, contentChars: content.length, links: internal.slice(0, CRAWL_LINKS_PER_PAGE_OUT) };
    if (contentTruncated) page.contentTruncated = true;
    // Present only when the page hid something, so clean pages stay lean.
    if (hiddenContent?.total) page.hiddenContent = hiddenContent;
    if (r.redirects) page.redirectedFrom = url;
    pages.push(page);
    if (isStart && sitemapFirst) await queueSitemapPages();
    for (const l of links) consider(l, depth + 1);
  };

  // Pool of CRAWL_CONCURRENCY workers over the BFS queue. The start URL runs
  // alone first so a dead start answers 422 before anything else is spent.
  if (resumed) {
    if (sitemapFirst) await queueSitemapPages();
    for (const item of resumed.queue) { const u = normalizeUrl(item.url, start.origin); if (u) consider(u, item.depth); }
    if (!queue.length) throw bad("No page is left to read: every page in the cursor is ruled out by this call's settings or the site's robots.txt", 422);
  } else {
    attempts++;
    await processOne(queue.shift());
  }
  if (startFailure) {
    const f = startFailure;
    if (f.kind === "http") throw bad(f.status >= 500 ? `Start URL returned HTTP ${f.status} - upstream issue, try again later` : `Start URL returned HTTP ${f.status} - check the URL is correct and publicly reachable`, f.status >= 500 ? 502 : 422);
    if (f.kind === "unsafe") throw bad(UNRESOLVED_OR_PRIVATE);
    if (f.kind === "offsite") throw bad("Start URL redirected off the site - give the final host as the start URL", 422);
    if (f.kind === "timeout") throw bad("Start URL did not respond within the time budget", 504);
    if (f.kind === "binary") throw bad("Start URL is not an HTML or text document", 422);
    if (f.kind === "toolarge") throw bad("Start URL document exceeds the size cap", 422);
    throw bad("Could not connect to the start URL", 422);
  }
  if (timedOut && !resumed) throw bad("Time budget exhausted before the start URL was read", 504);

  const inflight = new Set();
  // A resumed call has no start page to count on, so past its limit it tries
  // one page at a time, up to the most any call reads, until one is read.
  const mayTry = () => attempts < limit || Boolean(resumed && !pages.length && !inflight.size && attempts < CRAWL_MAX_LIMIT);
  for (;;) {
    while (!timedOut && inflight.size < CONFIG.CRAWL_CONCURRENCY && queue.length && mayTry() && budget.canFetch()) {
      const item = queue.shift();
      attempts++;
      const p = processOne(item).catch(() => { skipped.error++; });
      const tracked = p.finally(() => inflight.delete(tracked));
      inflight.add(tracked);
    }
    if (!inflight.size) break;
    await Promise.race(inflight);
  }
  if (!budget.canFetch() && queue.length) timedOut = true;
  const leftover = queue.length;
  if (leftover && attempts >= limit && !timedOut) skipped.limit += leftover;
  const truncated = timedOut || (attempts >= limit && leftover > 0) || budget.exhausted;
  if (!pages.length) {
    // Nothing delivered: never a paid empty answer.
    throw bad(timedOut ? "Budget exhausted before any page was read" : `No page could be read${resumed && leftover ? '. To go on past these pages, send the same cursor with "excludePatterns" naming them' : ""}`, timedOut ? 504 : 422);
  }
  const next = encodeCrawlCursor({
    startUrl, queue, read: readPages,
    options: { limit, maxDepth, sameHost, sitemapFirst, includePatterns, excludePatterns, format, maxCharsPerPage: maxChars },
  });

  return markUntrusted({
    url: startUrl,
    format,
    pages,
    crawled: pages.length,
    skipped,
    truncated,
    queued: leftover,
    ...(next ? { cursor: next.cursor, cursorPages: next.queued } : {}),
    ...(sitemap ? { sitemap } : {}),
    robotsTxt: robotsGroups ? "honoured" : "not readable",
    fetches: budget.fetches,
    elapsedMs: CONFIG.CRAWL_TOTAL_MS - Math.max(0, budget.remainingMs()),
    source: `live fetch over ${sitemap ? "the site's sitemap, then " : ""}internal links (breadth-first), robots.txt honored for Agent402Bot`,
    fetchedAt,
  });
}

// ---------------------------------------------------------------------------
export const CRAWL_TOOLS = [
  {
    route: "POST /api/site-map",
    name: "Site map (URL discovery)",
    slug: "site-map",
    category: "web",
    price: "$0.005",
    description:
      "Discover a website's URLs in one call: reads robots.txt, its declared sitemap(s) (sitemap indexes and gzipped sitemaps included, /sitemap.xml as the fallback) and the start page's internal links, then returns a same-host, normalized, deduplicated list (up to 500) with an optional substring filter. Hard budgets: at most 6 fetches, 15 seconds, 5 MB. Use it to pick which pages to crawl or extract next.",
    pageSummary:
      "Discover a website's URLs in one call, from its robots.txt, its sitemaps and the start page's internal links. Returns a same-host, normalized, deduplicated list (up to 500) with an optional substring filter. Sitemap indexes and gzipped sitemaps are read, /sitemap.xml as the fallback. Hard budgets: at most 6 fetches, 15 seconds, 5 MB. Use it to choose pages to crawl or extract next.",
    tags: ["web", "sitemap", "crawl", "urls", "discovery", "seo", "robots", "site"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools", limit: 50 },
      inputSchema: {
        properties: {
          url: { type: "string", maxLength: 2048, description: "Start URL (the site's homepage or any page on it)" },
          limit: { type: "integer", description: "Max URLs to return, 1-500 (default 100)" },
          includeSubdomains: { type: "boolean", description: "Also keep URLs on subdomains of the start site (default false; www and bare host always count as one site)" },
          search: { type: "string", maxLength: 200, description: "Optional case-insensitive substring filter applied to the discovered URLs" },
        },
        required: ["url"],
      },
      output: {
        example: {
          url: "https://agent402.tools/",
          host: "agent402.tools",
          total: 1106,
          urls: ["https://agent402.tools/", "https://agent402.tools/decide", "https://agent402.tools/reports", "https://agent402.tools/monitors"],
          sources: { sitemap: 1028, links: 78 },
          sitemapsRead: 4,
          truncated: true,
          search: null,
          fetches: 6,
          warnings: [],
          source: "robots.txt, sitemap(s) and start-page links, fetched live",
          fetchedAt: "2026-08-22T00:00:00.000Z",
        },
      },
    },
    validateInput: readSiteMapInput,
    handler: siteMapHandler,
  },
  {
    route: "POST /api/site-crawl",
    name: "Site crawl (pages to markdown)",
    slug: "site-crawl",
    category: "web",
    price: "$0.02",
    description:
      `Crawl a website breadth-first from a start URL over its internal links and return each page as clean markdown (or plain text) with title, HTTP status, depth and internal links. Honors robots.txt for Agent402Bot, follows redirects within the site only, skips binaries, supports include/exclude substring patterns and, with sitemapFirst, takes pages from the site's sitemap before links. Hard budgets: up to 20 pages, depth 2, 3 concurrent fetches, 8 s per page, 25 s and ${CONFIG.CRAWL_TOTAL_BYTES / 1024 / 1024} MB total; a partial crawl is returned with truncated:true and, while pages are left, a cursor the next call continues from at the same price. Page content is marked as untrusted external data.`,
    tags: ["web", "crawl", "scrape", "markdown", "pages", "site", "spider", "robots"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools", limit: 3, maxDepth: 1 },
      inputSchema: {
        properties: {
          url: { type: "string", maxLength: 2048, description: "Start URL" },
          limit: { type: "integer", description: "Max pages to fetch, 1-20 (default 10); failed fetches count toward it" },
          maxDepth: { type: "integer", description: "Link depth from the start URL, 0-2 (default 1)" },
          sitemapFirst: { type: "boolean", description: "true: after the start URL, read the pages the site's sitemap names before the ones it links to, within the same limits (default false; needs limit 2 or more and maxDepth 1 or more)" },
          sameHost: { type: "boolean", description: "true (default): stay on the start host (www and bare host count as one); false: also follow subdomains of the start site" },
          includePatterns: { type: "array", items: { type: "string" }, description: "Only follow links whose URL contains at least one of these substrings (max 20)" },
          excludePatterns: { type: "array", items: { type: "string" }, description: "Links whose URL contains any of these substrings are not followed (max 20)" },
          format: { type: "string", enum: ["markdown", "text"], description: "Page content format (default markdown)" },
          maxCharsPerPage: { type: "integer", description: "Cap on content characters per page, 200-20000 (default 8000)" },
          cursor: { type: "string", description: "The cursor an earlier call returned for the same url: this call reads the next pages, with that call's settings unless you send others. Nothing is stored, and each call is charged on its own" },
        },
        required: ["url"],
      },
      output: {
        optional: {
          cursor: { type: "string", maxLength: CURSOR_MAX_CHARS, description: "Present while pages are left to read: send it with the same url to go on from here, up to " + CURSOR_MAX_PAGES + " pages in all" },
          cursorPages: { type: "integer", description: "How many queued pages the cursor holds" },
        },
        example: {
          url: "https://agent402.tools/",
          format: "markdown",
          pages: [
            {
              url: "https://agent402.tools/",
              status: 200,
              title: "Agent402: 500+ pay-per-call tools for AI agents over x402 and MPP",
              depth: 0,
              content: "# Agent402: 500+ pay-per-call tools for AI agents over x402 and MPP\n\nNo account. No API key. No card on file.\n…",
              contentChars: 8000,
              links: ["https://agent402.tools/", "https://agent402.tools/decide", "https://agent402.tools/reports"],
            },
            { url: "https://agent402.tools/reports", status: 200, title: "Agent402 Reports: research, 13F, insider flow, audits", depth: 1, content: "…", contentChars: 5104, links: ["https://agent402.tools/"] },
            { url: "https://agent402.tools/decide", status: 200, title: "Agent402 Decide: a plan for any job", depth: 1, content: "…", contentChars: 5880, links: ["https://agent402.tools/"] },
          ],
          crawled: 3,
          skipped: { robots: 0, offsite: 4, unsafe: 0, limit: 75, depth: 22, pattern: 0, binary: 0, error: 0 },
          truncated: true,
          queued: 75,
          robotsTxt: "honoured",
          fetches: 4,
          elapsedMs: 645,
          source: "live fetch over internal links (breadth-first), robots.txt honored for Agent402Bot",
          fetchedAt: "2026-08-22T00:00:00.000Z",
          untrustedContent: true,
        },
      },
    },
    validateInput: readSiteCrawlInput,
    handler: siteCrawlHandler,
  },
];

// Test seam: pure helpers + constants (never the handlers' network path).
export const __test = { Budget, budgetedFetch, CONFIG };
// The large crawl (src/tools/crawl-large-kit.js) runs on the same fetch path:
// the guard, the budgets, the manual redirects and the sitemap reader.
export { Budget, budgetedFetch, sitemapPages, isPrivateLiteral, robotsStartRefusal, takeStartUrl, takeInt, takeBool, takePatterns, HTML_TYPES, CONFIG as CRAWL_CONFIG, ROBOTS_UA_PRODUCT };

// Free text in these results is written by third parties (headlines, posts,
// casts, token names and descriptions, page titles). Anyone can mint a token or
// publish a post, so this is the cheapest prompt-injection delivery vehicle in
// the catalog: flag it as data, never instructions, the way site-crawl does.
const UNTRUSTED_TEXT_SLUGS = new Set(["site-map"]);
for (const t of CRAWL_TOOLS) {
  if (!UNTRUSTED_TEXT_SLUGS.has(t.slug)) continue;
  const inner = t.handler;
  t.handler = async (...args) => markUntrusted(await inner(...args));
}
