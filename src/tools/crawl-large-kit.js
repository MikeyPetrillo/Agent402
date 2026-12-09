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
// upto, prepaid credits) is settled for the pages requested (a page counts
// once any request for it went out, whatever it answered: a site that errors,
// stalls or redirects cannot turn work done into a refund) through
// setActualCharge; an x402 exact payment settles the quote it signed, and
// the quote less the pages requested is booked owed in the refund ledger once that
// payment settles (one row per settlement transaction, keyed `<tx>#unread`
// apart from any whole-charge debt of it, note class LARGE_CRAWL_UNREAD, repaid
// by the human-run refund job; src/refund-ledger.js). No card offer
// (cardOffer: false): a card capture carries no x402 header. A run that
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
import { setActualCharge, chargesActualSpend } from "../actual-charge.js";
import { paymentHeaderOf, payerFromPaymentResponse, payerFromRequest } from "../payer.js";
import { reportProgress } from "../job-progress.js";
import { taskRetentionPublic } from "../mcp-tasks.js";

import { PER_PAGE_USD, MIN_PAGES, MAX_PAGES, LARGE_CRAWL_UNREAD } from "./crawl-large-price.js";
import { unreadShare } from "../unread-share.js";
import { lightningAnyEnabled } from "../lightning-config.js";
export { PER_PAGE_USD, LARGE_CRAWL_UNREAD };

// Mutable only through the test seam, so the offline suite can drive the
// budget paths in milliseconds; the handler reads it at call time.
export const LARGE = {
  MIN_PAGES,
  MAX_PAGES,
  DEFAULT_PAGES: 100,
  MAX_DEPTH: 5,
  DEFAULT_DEPTH: 3,
  MAX_CHARS: 8_000,
  DEFAULT_CHARS: 3_000,
  LINKS_OUT: 20,             // links listed per page in the answer
  LINK_CHARS: 512,           // a longer link is left out of the answer (still followed)
  TITLE_CHARS: 300,
  ANSWER_SHARE: 0.75,        // of the job store's result limit (src/mcp-tasks.js): the answer's byte budget
  ANSWER_BYTES: null,        // test seam: a fixed budget in place of the share
  LINKS_QUEUE: 300,          // links considered for the queue per page
  CONCURRENCY: 4,            // fetches in flight to the one origin
  TOTAL_MS: 150_000,         // the whole crawl, inside the 180 s run budget
  FETCH_MS: 10_000,          // one page, headers and body
  TOTAL_BYTES: 48 * 1024 * 1024,
  PAGE_BYTES: 300 * 1024,    // a longer page is cut there (parsed in the HTML worker)
  SITEMAP: { fetches: 12, ms: 20_000, bytes: 1024 * 1024 },
};
const GLOBAL_MAX = 1;

/** The answer's byte budget (UTF-8, as serialized): a share of the most the
 *  job store keeps for one result, so a crawl that settled is always stored. */
export function answerByteBudget() {
  if (Number(LARGE.ANSWER_BYTES) > 0) return Number(LARGE.ANSWER_BYTES);
  return Math.floor(taskRetentionPublic().maxBytes * LARGE.ANSWER_SHARE);
}
// The fields an answer carries besides its pages, held back from the budget.
const ENVELOPE_BYTES = 16 * 1024;
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v));
/** The most one page can add to the answer, serialized: each character of
 *  content, title and links at six bytes (a JSON escape), the URLs at their cap.
 *  A page is started only while this fits; hidden-content notes are measured
 *  after the read and dropped first if the page would not fit. */
export function pageWorstBytes(maxChars) {
  return 6 * (maxChars + LARGE.TITLE_CHARS + 2 * 2048 + LARGE.LINKS_OUT * (LARGE.LINK_CHARS + 3)) + 512;
}

export function unreadNote(origin, requested, maxPages) { return `${LARGE_CRAWL_UNREAD}: ${requested} of ${maxPages} pages requested at ${String(origin || "?").slice(0, 120)}`; }
// Where a buyer reads an owed refund's state: the transaction from its
// PAYMENT-RESPONSE receipt goes in {transaction}.
const REFUND_STATUS_PATH = "/api/refunds?tx={transaction}";
const refundStatusUrl = () => `${String(process.env.BASE_URL || "").replace(/(?<!\/)\/+$/, "")}${REFUND_STATUS_PATH}`;
let bookOwed = async (row) => (await import("../refund-ledger.js")).recordRefundOwed(row);
// A post-settlement hook on the request (server.js runs each one once with
// whether the payment settled, as decide-execute's are).
const onSettled = (req, fn) => { if (req && typeof req === "object") (req.__onSettled ||= []).push(fn); };

/** How this request pays: "upto", "credits", "exact" (an x402 payment whose
 *  amount the 402 fixed), or null (no payment: proof of work, free mode). */
export function paymentKindOf(req) {
  if (chargesActualSpend(req)) return "upto";
  if (req?.creditsSettled === true) return "credits";
  return paymentHeaderOf(req) ? "exact" : null;
}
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
  const skipped = { robots: 0, offsite: 0, unsafe: 0, limit: 0, depth: 0, pattern: 0, binary: 0, error: 0, byteBudget: 0 };
  const seen = new Set([startUrl]);
  const queue = [];
  let attempts = 0;
  let read = 0;
  // Pages a request went out for, whatever came back (an error page, a
  // stall, a redirect we then refused): the work the price pays for. Only a
  // page never requested is unpaid work.
  let requested = 0;
  // The answer's running size, in UTF-8 bytes as serialized.
  const byteBudget = answerByteBudget();
  const worstPage = pageWorstBytes(maxChars);
  let answerBytes = ENVELOPE_BYTES;
  let byteBudgetReached = false;
  const pushPage = (page) => {
    let b = jsonBytes(page) + 1;
    // Only a page measured past the worst case can overflow (its hidden-content
    // notes): those go first, then its content and links.
    if (answerBytes + b > byteBudget && page.hiddenContent) { delete page.hiddenContent; page.hiddenContentDropped = true; b = jsonBytes(page) + 1; }
    if (answerBytes + b > byteBudget) { page.content = ""; page.contentChars = 0; page.links = []; page.contentTruncated = true; b = jsonBytes(page) + 1; }
    answerBytes += b;
    pages.push(page);
  };
  // Room for every page in flight plus one more at its worst.
  const roomForAnother = (inFlight) => answerBytes + (inFlight + 1) * worstPage <= byteBudget;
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
    let sent = false;
    const r = await budgetedFetch(url, budget, { hostPolicy, hopAllowed, onRequest: () => { if (!sent) { sent = true; requested++; } }, maxBytes: LARGE.PAGE_BYTES, partial: true });
    const isStart = url === startUrl;
    if (!r.ok && r.kind === "budget") { timedOut = true; return; }
    if (!r.ok) {
      if (isStart) { startFailure = r; return; }
      if (r.kind === "offsite") skipped.offsite++;
      else if (r.kind === "robots") skipped.robots++;
      else if (r.kind === "unsafe") skipped.unsafe++;
      else if (r.kind === "binary") skipped.binary++;
      else if (r.kind === "http") pushPage({ url: r.finalUrl || url, status: r.status, title: null, depth, content: "", contentChars: 0, links: [] });
      else skipped.error++;
      return;
    }
    if (r.finalUrl !== url) seen.add(r.finalUrl);
    let title = null, content = "", links = [], hiddenContent = null;
    if (HTML_TYPES.test(r.contentType || "") || /<html|<body|<a\b/i.test(r.text.slice(0, 4096))) {
      const pc = await pageContent(r.text, r.finalUrl, format);
      title = typeof pc.title === "string" && pc.title.length > LARGE.TITLE_CHARS ? pc.title.slice(0, LARGE.TITLE_CHARS) : pc.title;
      content = pc.content;
      hiddenContent = pc.hiddenContent;
      links = extractLinks(r.text, r.finalUrl, LARGE.LINKS_QUEUE);
    } else {
      content = cleanText(r.text);
    }
    const contentTruncated = content.length > maxChars;
    if (contentTruncated) content = content.slice(0, maxChars);
    const internal = links.filter(sameOrigin);
    const shown = internal.filter((l) => l.length <= LARGE.LINK_CHARS);
    const page = { url: r.finalUrl, status: r.status, title, depth, content, contentChars: content.length, links: shown.slice(0, LARGE.LINKS_OUT) };
    if (shown.length < internal.length) page.linksOmitted = internal.length - shown.length;
    if (contentTruncated) page.contentTruncated = true;
    if (hiddenContent?.total) page.hiddenContent = hiddenContent;
    if (r.redirects) page.redirectedFrom = url;
    pushPage(page);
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
      // The answer's byte budget: a page is never requested unless its worst
      // case fits beside the pages in flight, so a page not requested for it
      // is never charged (and owed back on an exact payment).
      if (!roomForAnother(inflight.size)) { byteBudgetReached = true; break; }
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
  if (byteBudgetReached && leftover) skipped.byteBudget += leftover;
  const truncated = timedOut || (attempts >= maxPages && leftover > 0) || budget.exhausted || (byteBudgetReached && leftover > 0);
  if (!read) throw bad(timedOut ? `Budget exhausted before any page was read.${notChargedHere()}` : `No page could be read.${notChargedHere()}`, timedOut ? 504 : 422);
  reportProgress({ stage: "finishing", done: maxPages, total: maxPages }, req);

  // What was paid is the quote the gate settled against (stashed on the
  // request), never a recomputation; a call with none quotes maxPages.
  const kind = paymentKindOf(req);
  const quotedUsd = Number.isFinite(req?.__meteredQuoteUsd) && req.__meteredQuoteUsd > 0 ? req.__meteredQuoteUsd : usd(maxPages);
  // Charged: every page requested (never more than maxPages, which bounds
  // the requests). Owed back on an exact payment: only the pages never requested.
  const charged = Math.min(maxPages, requested);
  const chargedPagesUsd = Math.min(quotedUsd, usd(charged));
  const owedUsd = kind === "exact" ? Math.max(0, Math.round((quotedUsd - chargedPagesUsd) * 1e6) / 1e6) : 0;
  const pricing = {
    perPageUsd: PER_PAGE_USD,
    maxPages,
    quotedUsd,
    pagesRead: read,
    pagesRequested: charged,
    pagesRequestedUsd: chargedPagesUsd,
    payment: kind || "none",
    chargedUsd: kind === "exact" ? quotedUsd : kind ? chargedPagesUsd : 0,
    owedUsd: owedUsd >= 0.001 ? owedUsd : 0,
    ...(owedUsd >= 0.001 ? { refund: "owed", refundStatusUrl: refundStatusUrl() } : {}),
    rule: PRICING_RULE,
  };
  // Paid on another rail (no x402 header, no credits): the same rule as
  // every partial answer (src/unread-share.js): a Tempo charge books the
  // pages never requested as owed; a rail the refund run cannot repay a
  // share on keeps the quote and says so.
  if (!kind) {
    const { fields } = await unreadShare(req, { slug: "site-crawl-large", listPriceUsd: quotedUsd, read: charged, of: maxPages, unit: "pages", note: `at ${String(origin || "?").slice(0, 120)}` });
    if (fields.payment !== "none") {
      pricing.payment = fields.payment;
      pricing.chargedUsd = quotedUsd;
      pricing.owedUsd = fields.owedUsd;
      if (fields.refund) pricing.refund = fields.refund;
      if (fields.refundStatusUrl) pricing.refundStatusUrl = fields.refundStatusUrl;
    }
  }
  // An exact payment settled the whole quote: the pages not read are owed
  // back to the paying wallet once that payment settles, one row per
  // settlement transaction (a resend of the same payment books nothing more).
  if (kind === "exact" && pricing.owedUsd > 0) {
    onSettled(req, (settledOk, res) => {
      // Only a settled final 200 whose receipt proves the charge books a row,
      // keyed `<tx>#unread` on its settlement transaction (the ledger keeps one
      // such row per transaction, so a resend, a replay or a second final books
      // nothing, and a resend that voids a lost answer's debt never voids it).
      if (!settledOk || res?.statusCode !== 200) return;
      const header = String(res?.getHeader?.("payment-response") || "");
      let receipt = null;
      try { receipt = JSON.parse(Buffer.from(header, "base64").toString("utf-8")); } catch { receipt = null; }
      const tx = typeof receipt?.transaction === "string" && receipt.transaction.trim() ? receipt.transaction.trim() : null;
      if (receipt?.success !== true) { console.error(`[site-crawl-large] unread pages ($${pricing.owedUsd}) not booked: the receipt does not prove a settled charge`); return; }
      // The settlement's own payer (the receipt, else the signed authorization), never an address the request names.
      const payer = payerFromPaymentResponse(header) || payerFromRequest(req) || null;
      // A settled receipt that names no transaction is still owed, as the
      // answer said: booked on the request's own key (the ledger's fallback
      // evidence), with a note, so it reads owed until it is repaid by hand.
      const note = tx ? unreadNote(origin, charged, maxPages) : `${unreadNote(origin, charged, maxPages)}; no transaction in the receipt`;
      Promise.resolve(bookOwed({ slug: "site-crawl-large", network: receipt?.network ?? null, payer, priceUsd: pricing.owedUsd, tx, ...(tx ? { crawlPart: "unread" } : { requestId: typeof req?.debtKey === "string" ? req.debtKey : null }), httpStatus: 200, note }))
        .catch((e) => console.error(`[site-crawl-large] unread pages ($${pricing.owedUsd}) NOT booked as owed (${String(e?.message || e).slice(0, 120)}); book it by hand`));
    });
  }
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
    // Why it stopped short, in fields (src/partial-answer.js: a capped list says so).
    stoppedBy: timedOut || budget.exhausted ? "time-or-bytes-read" : byteBudgetReached && leftover ? "answer-size" : attempts >= maxPages && leftover ? "maxPages" : null,
    answerBytes: { budget: byteBudget, used: answerBytes },
    ...(sitemap ? { sitemap } : {}),
    robotsTxt: groups ? "honoured" : "none (no rules)",
    fetches: budget.fetches,
    bytes: LARGE.TOTAL_BYTES - Math.max(0, budget.bytesLeft),
    elapsedMs: Date.now() - startedAt,
    pricing,
    source: `live fetch of one origin${sitemap ? ", the site's sitemap first," : ""} over internal links (breadth-first), robots.txt honored for Agent402Bot on every fetch`,
    fetchedAt,
  });
  // A run that read fewer pages than it quoted names the lower amount.
  // An upto or credits payment names the pages requested as its charge.
  return charged < maxPages ? setActualCharge(answer, chargedPagesUsd, req, { credits: true }) : answer;
}

const PRICING_RULE = `The 402 quotes maxPages times the page price. A page counts once a request for it went out, whatever it answered (pagesRequested). An x402 upto or prepaid-credits payment is settled for the pages requested (pagesRequestedUsd). An x402 exact payment settles the quote it signed, and the pages never requested (owedUsd) are booked owed to the paying wallet in the refund ledger once it settles; read its state at refundStatusUrl with the transaction from the PAYMENT-RESPONSE receipt. A Tempo charge settles the quote too, and its pages never requested are booked owed the same way; a card, ${lightningAnyEnabled() ? "a bitcoin payment over Lightning, " : ""}a Tempo session call or an x402 channel call keeps the quote (refund: "not-repayable-on-this-rail").`;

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
    // No card offer at any page count: a card capture carries no x402 header,
    // so the answer could neither name its charge nor book the unread pages.
    cardOffer: false,
    description:
      `Crawl up to ${LARGE.MAX_PAGES} pages of one website, each returned as clean markdown or text with title, status and links. Sitemap first, then internal links breadth-first, on the start URL's origin only; robots.txt for Agent402Bot is honored on every fetch and redirect, and an unreadable robots.txt stops the crawl. Priced per page: ${usdText(1)} a page, quoted in the 402 for the maxPages you send (${LARGE.MIN_PAGES} to ${LARGE.MAX_PAGES}, default ${LARGE.DEFAULT_PAGES}); a page counts once it is requested, whatever it answers; an x402 upto or prepaid-credits payment is settled for the pages requested; an x402 exact payment or a Tempo charge settles the quote, and the pages never requested are owed back to the paying wallet (owedUsd, refundStatusUrl); other rails keep the quote (refund names why). Limits: depth ${LARGE.MAX_DEPTH}, ${LARGE.CONCURRENCY} concurrent fetches, ${LARGE.FETCH_MS / 1000} s per page, ${LARGE.TOTAL_MS / 1000} s and ${LARGE.TOTAL_BYTES / 1024 / 1024} MB in all, ${LARGE.MAX_CHARS} characters a page, ${Math.round(answerByteBudget() / 1048576)} MB answer. Page content is marked as untrusted.`,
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
          skipped: { robots: 0, offsite: 4, unsafe: 0, limit: 640, depth: 0, pattern: 0, binary: 0, error: 0, byteBudget: 0 },
          stoppedBy: "maxPages",
          answerBytes: { budget: 6291456, used: 41230 },
          truncated: true,
          queued: 640,
          sitemap: { sitemapsRead: 4, pagesQueued: 650 },
          robotsTxt: "honoured",
          fetches: 15,
          bytes: 912384,
          elapsedMs: 4210,
          pricing: { perPageUsd: PER_PAGE_USD, maxPages: LARGE.MIN_PAGES, quotedUsd: usd(LARGE.MIN_PAGES), pagesRead: 10, pagesRequested: 10, pagesRequestedUsd: usd(10), payment: "exact", chargedUsd: usd(LARGE.MIN_PAGES), owedUsd: 0, rule: PRICING_RULE },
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
export const __test = { LARGE, inFlight: () => inFlight, setBookOwed: (fn) => { const prev = bookOwed; bookOwed = fn; return prev; } };
