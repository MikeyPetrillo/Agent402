// Large site crawl: one site, up to 500 pages, run as a job.
//
//   site-crawl-large  ($0.002 a page, quoted from maxPages) crawls one origin
//              from a start URL, the site's sitemap first, then its internal
//              links breadth-first, and returns each page as markdown (or
//              text). It is the many-page twin of site-crawl (crawl-kit.js),
//              on the same fetch path: assertPublicUrl before every hop, the
//              connect-time pin (ssrfDispatcher), redirects followed by hand
//              and each hop judged again.
//
// RUNS AS A JOB. Its run budget (EVM_RUN_SECONDS, src/evm-validity.js) makes
// it a slow route: a paid call sends Prefer: respond-async, gets 202 and a job
// link at once, and collects the answer from GET /api/jobs/:id
// (src/async-jobs.js); the payment settles only on that final 200. It is a
// long-running route (src/composite-spend-guard.js), so x402 offers EVM only.
//
// PRICE. Per page: the 402 quotes maxPages times the page price, read from the
// body before payment. A payment that lets the server name the amount (x402
// upto, prepaid credits) is settled for the pages actually read
// (setActualCharge); an exact payment settles the quote it signed. A run that
// reads no page answers 4xx/5xx and nobody is charged.
//
// ROBOTS. robots.txt for Agent402Bot is read before any page, and every hop is
// judged against it, a redirect target included (budgetedFetch's hopAllowed).
// A robots.txt that answers a server error, or cannot be read at all, stops
// the crawl before any page (RFC 9309 reads an unreachable robots.txt as a
// full disallow); a 4xx robots.txt is no rule at all.
//
// SAME ORIGIN. Only the start URL's own scheme, host and port: a start URL
// that redirects to another origin is refused (send that origin), and a link
// or redirect to anything else is skipped, never fetched.
//
// HARD CAPS (LARGE below): pages, depth, bytes downloaded, time, characters
// per page and links per page, so the stored answer stays well inside the job
// store's result limit. One large crawl runs per process at a time; another
// is answered 503 with Retry-After, before any fetch, and is not charged.
//
// Deterministic: no model. Covered by scripts/test-crawl-large.js.

import {
  Budget, budgetedFetch, sitemapPages, isPrivateLiteral, robotsStartRefusal, takeStartUrl, takeInt, takeBool, takePatterns,
  HTML_TYPES, ROBOTS_UA_PRODUCT, normalizeUrl, extractLinks, pageContent,
} from "./crawl-kit.js";
import { cleanText } from "./html-parse-ops.js";
import { parseRobots, robotsAllowsForToken } from "./kit.js";
import { UNRESOLVED_OR_PRIVATE } from "./fetch-guard.js";
import { markUntrusted } from "./provenance.js";
import { notChargedHere } from "../not-charged.js";
import { setActualCharge } from "../actual-charge.js";
import { reportProgress } from "../job-progress.js";

/** The price of one page read, in USD. */
export const PER_PAGE_USD = 0.002;

// Mutable only through the test seam, so the offline suite can drive the
// budget paths in milliseconds; the handler reads it at call time.
export const LARGE = {
  MIN_PAGES: 10,
  MAX_PAGES: 500,
  DEFAULT_PAGES: 100,
  MAX_DEPTH: 5,
  DEFAULT_DEPTH: 3,
  MAX_CHARS: 8_000,
  DEFAULT_CHARS: 3_000,
  LINKS_OUT: 20,             // links listed per page in the answer
  LINKS_QUEUE: 300,          // links considered for the queue per page
  CONCURRENCY: 4,            // fetches in flight to the one origin
  TOTAL_MS: 150_000,         // the whole crawl, inside the 180 s run budget
  FETCH_MS: 10_000,          // one page, headers and body
  TOTAL_BYTES: 48 * 1024 * 1024,
  PAGE_BYTES: 300 * 1024,    // a longer page is cut there (parsed in the HTML worker)
  SITEMAP: { fetches: 12, ms: 20_000, bytes: 1024 * 1024 },
};
const GLOBAL_MAX = 1;
let inFlight = 0;

const usd = (n) => Math.round(n * PER_PAGE_USD * 1e6) / 1e6;
const usdText = (n) => `$${usd(n).toFixed(3)}`;

/** Pages the 402 quotes: maxPages when it is one the handler takes, else the
 *  default (a body the handler refuses is answered 400, uncharged). */
export function pagesQuoted(body) {
  const v = body?.maxPages;
  if (v === undefined || v === null || v === "") return LARGE.DEFAULT_PAGES;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  return Number.isInteger(n) && n >= LARGE.MIN_PAGES && n <= LARGE.MAX_PAGES ? n : LARGE.DEFAULT_PAGES;
}

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

async function handler(input, req) {
  if (inFlight >= GLOBAL_MAX) {
    throw Object.assign(new Error(`A large crawl is already running here, retry in a minute.${notChargedHere()}`), { statusCode: 503, retryAfter: 60 });
  }
  inFlight++;
  try { return await run(input || {}, req); } finally { inFlight--; }
}

async function run(input, req) {
  const startUrl = takeStartUrl(input.url);
  const maxPages = takeInt(input, "maxPages", { min: LARGE.MIN_PAGES, max: LARGE.MAX_PAGES, def: LARGE.DEFAULT_PAGES });
  const maxDepth = takeInt(input, "maxDepth", { min: 0, max: LARGE.MAX_DEPTH, def: LARGE.DEFAULT_DEPTH });
  const sitemapFirst = takeBool(input, "sitemapFirst", true);
  const includePatterns = takePatterns(input, "includePatterns");
  const excludePatterns = takePatterns(input, "excludePatterns");
  const format = input.format === undefined || input.format === null || input.format === "" ? "markdown" : input.format;
  if (format !== "markdown" && format !== "text") throw bad('"format" must be "markdown" or "text"');
  const maxChars = takeInt(input, "maxCharsPerPage", { min: 200, max: LARGE.MAX_CHARS, def: LARGE.DEFAULT_CHARS });
  const start = new URL(startUrl);
  if (isPrivateLiteral(start.hostname)) throw bad("URL resolves to a private address");
  const origin = start.origin;
  const hostPolicy = (h) => h === start.hostname;
  const budget = new Budget({ totalMs: LARGE.TOTAL_MS, fetchMs: LARGE.FETCH_MS, totalBytes: LARGE.TOTAL_BYTES });
  const startedAt = Date.now();
  const fetchedAt = new Date(startedAt).toISOString();
  reportProgress({ stage: "robots.txt", done: 0, total: maxPages }, req);

  // robots.txt first. A 4xx is no rule; anything else that is not a 2xx stops
  // the crawl here, before any page and uncharged.
  const robotsUrl = `${origin}/robots.txt`;
  const robots = await budgetedFetch(robotsUrl, budget, { hostPolicy, maxBytes: 512 * 1024 });
  let groups = null;
  if (robots.ok) groups = parseRobots(robots.text);
  else if (robots.kind === "http" && robots.status >= 400 && robots.status < 500) groups = null;
  else if (robots.kind === "unsafe") throw bad(UNRESOLVED_OR_PRIVATE);
  else throw bad(`${robotsUrl} could not be read (${robots.kind === "http" ? `HTTP ${robots.status}` : robots.kind}), and a robots.txt that cannot be read is treated as disallowing every page, so nothing was crawled. Retry later.${notChargedHere()}`, 503);
  const robotsVerdict = (u) => {
    if (!groups) return { allowed: true, matchedRule: null };
    const p = new URL(u);
    return robotsAllowsForToken(groups, ROBOTS_UA_PRODUCT, p.pathname + p.search);
  };
  const sameOrigin = (u) => { try { return new URL(u).origin === origin; } catch { return false; } };
  // Every hop of every page fetch: the origin, then robots.txt.
  const hopAllowed = (u) => (!sameOrigin(u) ? "offsite" : robotsVerdict(u).allowed ? true : "robots");
  {
    const v = robotsVerdict(startUrl);
    if (!v.allowed) throw robotsStartRefusal(robotsUrl, v.matchedRule);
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
  const queue = [];
  let attempts = 0;
  let read = 0;
  let timedOut = false;
  let startFailure = null;
  let sitemap = null;

  const consider = (link, depth) => {
    if (seen.has(link)) return;
    seen.add(link);
    let u;
    try { u = new URL(link); } catch { return; }
    if (isPrivateLiteral(u.hostname)) { skipped.unsafe++; return; }
    if (u.origin !== origin) { skipped.offsite++; return; }
    if (depth > maxDepth) { skipped.depth++; return; }
    if (!matchesPatterns(link)) { skipped.pattern++; return; }
    if (!robotsVerdict(link).allowed) { skipped.robots++; return; }
    queue.push({ url: link, depth });
  };

  const readSitemaps = async () => {
    sitemap = { sitemapsRead: 0, pagesQueued: 0 };
    if (maxDepth < 1) return;
    const count = { count: 0 };
    const before = queue.length;
    for await (const loc of sitemapPages({ origin, robotsText: robots.ok ? robots.text : "", budget, hostPolicy, allowed: (u) => robotsVerdict(u).allowed, read: count, limits: LARGE.SITEMAP, hopAllowed: (u) => (robotsVerdict(u).allowed ? true : "robots") })) {
      const u = normalizeUrl(loc);
      if (u) consider(u, 1);
      if (queue.length >= maxPages) break;
    }
    sitemap = { sitemapsRead: count.count, pagesQueued: queue.length - before };
  };

  const processOne = async ({ url, depth }) => {
    const r = await budgetedFetch(url, budget, { hostPolicy, hopAllowed, maxBytes: LARGE.PAGE_BYTES, partial: true });
    const isStart = url === startUrl;
    if (!r.ok && r.kind === "budget") { timedOut = true; return; }
    if (!r.ok) {
      if (isStart) { startFailure = r; return; }
      if (r.kind === "offsite") skipped.offsite++;
      else if (r.kind === "robots") skipped.robots++;
      else if (r.kind === "unsafe") skipped.unsafe++;
      else if (r.kind === "binary") skipped.binary++;
      else if (r.kind === "http") pages.push({ url: r.finalUrl || url, status: r.status, title: null, depth, content: "", contentChars: 0, links: [] });
      else skipped.error++;
      return;
    }
    if (r.finalUrl !== url) seen.add(r.finalUrl);
    let title = null, content = "", links = [], hiddenContent = null;
    if (HTML_TYPES.test(r.contentType || "") || /<html|<body|<a\b/i.test(r.text.slice(0, 4096))) {
      const pc = await pageContent(r.text, r.finalUrl, format);
      title = pc.title;
      content = pc.content;
      hiddenContent = pc.hiddenContent;
      links = extractLinks(r.text, r.finalUrl, LARGE.LINKS_QUEUE);
    } else {
      content = cleanText(r.text);
    }
    const contentTruncated = content.length > maxChars;
    if (contentTruncated) content = content.slice(0, maxChars);
    const internal = links.filter(sameOrigin);
    const page = { url: r.finalUrl, status: r.status, title, depth, content, contentChars: content.length, links: internal.slice(0, LARGE.LINKS_OUT) };
    if (contentTruncated) page.contentTruncated = true;
    if (hiddenContent?.total) page.hiddenContent = hiddenContent;
    if (r.redirects) page.redirectedFrom = url;
    pages.push(page);
    read++;
    reportProgress({ stage: "crawling", done: Math.min(attempts, maxPages), total: maxPages }, req);
    if (isStart && sitemapFirst) await readSitemaps();
    for (const l of links) consider(l, depth + 1);
  };

  // The start page alone first: a dead start answers before anything else is spent.
  attempts++;
  await processOne({ url: startUrl, depth: 0 });
  if (startFailure) {
    const f = startFailure;
    if (f.kind === "http") throw bad(f.status >= 500 ? `Start URL returned HTTP ${f.status} - upstream issue, try again later` : `Start URL returned HTTP ${f.status} - check the URL is correct and publicly reachable`, f.status >= 500 ? 502 : 422);
    if (f.kind === "unsafe") throw bad(UNRESOLVED_OR_PRIVATE);
    if (f.kind === "offsite") throw bad(`Start URL redirected to another origin (${f.finalUrl ? new URL(f.finalUrl).origin : "elsewhere"}) - this crawl stays on one origin, so send the final URL as the start URL`, 422);
    if (f.kind === "robots") throw robotsStartRefusal(robotsUrl, robotsVerdict(f.finalUrl).matchedRule);
    if (f.kind === "timeout") throw bad("Start URL did not respond within the time budget", 504);
    if (f.kind === "binary") throw bad("Start URL is not an HTML or text document", 422);
    throw bad("Could not connect to the start URL", 422);
  }
  if (timedOut) throw bad("Time budget exhausted before the start URL was read", 504);

  const inflight = new Set();
  for (;;) {
    while (!timedOut && inflight.size < LARGE.CONCURRENCY && queue.length && attempts < maxPages && budget.canFetch()) {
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
  if (leftover && attempts >= maxPages && !timedOut) skipped.limit += leftover;
  const truncated = timedOut || (attempts >= maxPages && leftover > 0) || budget.exhausted;
  if (!read) throw bad(timedOut ? `Budget exhausted before any page was read.${notChargedHere()}` : `No page could be read.${notChargedHere()}`, timedOut ? 504 : 422);
  reportProgress({ stage: "finishing", done: maxPages, total: maxPages }, req);

  const answer = markUntrusted({
    url: startUrl,
    origin,
    format,
    pages,
    crawled: pages.length,
    pagesRead: read,
    skipped,
    truncated,
    queued: leftover,
    ...(sitemap ? { sitemap } : {}),
    robotsTxt: groups ? "honoured" : "none (no rules)",
    fetches: budget.fetches,
    bytes: LARGE.TOTAL_BYTES - Math.max(0, budget.bytesLeft),
    elapsedMs: Date.now() - startedAt,
    pricing: {
      perPageUsd: PER_PAGE_USD,
      maxPages,
      quotedUsd: usd(maxPages),
      pagesRead: read,
      pagesReadUsd: usd(read),
      rule: "The 402 quotes maxPages times the page price. An x402 upto or prepaid-credits payment is settled for the pages read (pagesReadUsd); an x402 exact payment settles the quote it signed.",
    },
    source: `live fetch of one origin${sitemap ? ", the site's sitemap first," : ""} over internal links (breadth-first), robots.txt honored for Agent402Bot on every fetch`,
    fetchedAt,
  });
  // A run that read fewer pages than it quoted names the lower amount.
  return read < maxPages ? setActualCharge(answer, usd(read), req, { credits: true }) : answer;
}

export const CRAWL_LARGE_TOOLS = [
  {
    route: "POST /api/site-crawl-large",
    name: "Large site crawl (up to 500 pages, as a job)",
    slug: "site-crawl-large",
    category: "web",
    price: usdText(LARGE.MIN_PAGES),
    quote: (body) => usd(pagesQuoted(body)),
    quoteBasis: (body) => ({ pages: pagesQuoted(body) }),
    quoteMinUsd: usd(LARGE.MIN_PAGES),
    quoteMaxUsd: usd(LARGE.MAX_PAGES),
    fromInput: { url: "https://agent402.tools", maxPages: LARGE.MIN_PAGES },
    // Upto accepts come first, so a buyer that can sign one pays for the pages read.
    chargesActualSpend: true,
    description:
      `Crawl up to ${LARGE.MAX_PAGES} pages of one website and return each as clean markdown (or plain text) with title, HTTP status, depth and internal links. Reads the site's sitemap first, then follows internal links breadth-first; stays on the start URL's origin; honors robots.txt for Agent402Bot on every fetch, redirects included, and stops before any page when robots.txt cannot be read. Priced per page: ${usdText(1)} a page, quoted in the 402 for the maxPages you send (${LARGE.MIN_PAGES} to ${LARGE.MAX_PAGES}, default ${LARGE.DEFAULT_PAGES}); an x402 upto or prepaid-credits payment is settled for the pages actually read, an x402 exact payment for the quote. Hard budgets: depth ${LARGE.MAX_DEPTH}, ${LARGE.CONCURRENCY} concurrent fetches, ${LARGE.FETCH_MS / 1000} s per page, ${LARGE.TOTAL_MS / 1000} s and ${LARGE.TOTAL_BYTES / 1024 / 1024} MB in all, ${LARGE.MAX_CHARS} characters a page. For up to 20 pages in one quick call use site-crawl. Page content is marked as untrusted external data.`,
    tags: ["web", "crawl", "scrape", "markdown", "pages", "site", "spider", "robots", "sitemap", "bulk"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools", maxPages: LARGE.MIN_PAGES, maxDepth: 1 },
      startingInput: { url: "https://agent402.tools", maxPages: LARGE.MIN_PAGES },
      inputSchema: {
        properties: {
          url: { type: "string", maxLength: 2048, description: "Start URL; the crawl stays on its origin (scheme, host and port)" },
          maxPages: { type: "integer", description: `Most pages to fetch, ${LARGE.MIN_PAGES}-${LARGE.MAX_PAGES} (default ${LARGE.DEFAULT_PAGES}); the 402 quotes this many pages, failed fetches count toward it` },
          maxDepth: { type: "integer", description: `Link depth from the start URL, 0-${LARGE.MAX_DEPTH} (default ${LARGE.DEFAULT_DEPTH}); sitemap pages count as depth 1` },
          sitemapFirst: { type: "boolean", description: "true (default): after the start URL, read the pages the site's sitemap names before the ones it links to" },
          includePatterns: { type: "array", items: { type: "string" }, description: "Only follow links whose URL contains at least one of these substrings (max 20)" },
          excludePatterns: { type: "array", items: { type: "string" }, description: "Links whose URL contains any of these substrings are not followed (max 20)" },
          format: { type: "string", enum: ["markdown", "text"], description: "Page content format (default markdown)" },
          maxCharsPerPage: { type: "integer", description: `Cap on content characters per page, 200-${LARGE.MAX_CHARS} (default ${LARGE.DEFAULT_CHARS})` },
        },
        required: ["url"],
      },
      output: {
        example: {
          url: "https://agent402.tools/",
          origin: "https://agent402.tools",
          format: "markdown",
          pages: [
            { url: "https://agent402.tools/", status: 200, title: "Agent402: 500+ pay-per-call tools for AI agents over x402 and MPP", depth: 0, content: "# Agent402\n\nNo account. No API key. No card on file.\n…", contentChars: 3000, contentTruncated: true, links: ["https://agent402.tools/decide", "https://agent402.tools/reports"] },
            { url: "https://agent402.tools/reports", status: 200, title: "Agent402 Reports", depth: 1, content: "…", contentChars: 3000, links: ["https://agent402.tools/"] },
          ],
          crawled: 10,
          pagesRead: 10,
          skipped: { robots: 0, offsite: 4, unsafe: 0, limit: 640, depth: 0, pattern: 0, binary: 0, error: 0 },
          truncated: true,
          queued: 640,
          sitemap: { sitemapsRead: 4, pagesQueued: 650 },
          robotsTxt: "honoured",
          fetches: 15,
          bytes: 912384,
          elapsedMs: 4210,
          pricing: { perPageUsd: PER_PAGE_USD, maxPages: LARGE.MIN_PAGES, quotedUsd: usd(LARGE.MIN_PAGES), pagesRead: 10, pagesReadUsd: usd(10), rule: "The 402 quotes maxPages times the page price. An x402 upto or prepaid-credits payment is settled for the pages read (pagesReadUsd); an x402 exact payment settles the quote it signed." },
          source: "live fetch of one origin, the site's sitemap first, over internal links (breadth-first), robots.txt honored for Agent402Bot on every fetch",
          fetchedAt: "2026-12-05T00:00:00.000Z",
          untrustedContent: true,
        },
      },
    },
    handler,
  },
];

// Test seam: the limits (mutable) and the in-flight count.
export const __test = { LARGE, inFlight: () => inFlight };
