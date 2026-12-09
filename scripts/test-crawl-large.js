// scripts/test-crawl-large.js
// Offline suite for src/tools/crawl-large-kit.js (site-crawl-large), against a
// stub site served by a stubbed globalThis.fetch under https://example.com, the
// real address guard in the path (its name lookups answered by
// ./lib/guard-dns-offline.js). Covers: the catalog entry and its per-page
// quote, input bounds (refused before any fetch), robots.txt read first and
// honored on every fetch and every redirect hop, a robots.txt that cannot be
// read stopping the crawl before any page, one origin only, the page, byte,
// time and concurrency caps, the one-crawl-at-a-time gate, and the actual
// charge named for the pages read.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.REFUND_DB_DIR = mkdtempSync(join(tmpdir(), "crawl-large-refunds-")); // the refund ledger the owed tests book into
import { CRAWL_LARGE_TOOLS, PER_PAGE_USD, pagesQuoted, answerByteBudget, __test } from "../src/tools/crawl-large-kit.js";
import { createTaskStore, TASK_MAX_RESULT_DEFAULT_BYTES } from "../src/mcp-tasks.js";
import { CRAWL_USER_AGENT } from "../src/tools/crawl-kit.js";
import { EVM_RUN_SECONDS } from "../src/evm-validity.js";
import { isLongRunningSlug } from "../src/composite-spend-guard.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };
async function refused(promise, status, label) {
  try { await promise; ok(false, `${label} (answered instead of ${status})`); return null; }
  catch (e) { ok(e.statusCode === status, `${label} -> ${status} (got ${e.statusCode}: ${String(e.message).slice(0, 140)})`); return e; }
}
const tool = CRAWL_LARGE_TOOLS.find((t) => t.slug === "site-crawl-large");
const crawl = (input) => tool.handler(input, null);
const L = __test.LARGE;
const DEFAULTS = JSON.parse(JSON.stringify(L));
const resetLimits = () => Object.assign(L, JSON.parse(JSON.stringify(DEFAULTS)));

// ---------------------------------------------------------------- catalog
ok(CRAWL_LARGE_TOOLS.length === 1 && tool, "one tool: site-crawl-large");
ok(tool.route === "POST /api/site-crawl-large" && tool.category === "web", "POST /api/site-crawl-large, category web");
ok(tool.price === "$0.020" && Math.abs(tool.quote({}) - 100 * PER_PAGE_USD) < 1e-9, `list price is ${L.MIN_PAGES} pages, the default body quotes ${L.DEFAULT_PAGES} pages (${tool.price}, ${tool.quote({})})`);
ok(Math.abs(tool.quote({ maxPages: 500 }) - 1) < 1e-9 && Math.abs(tool.quote({ maxPages: 37 }) - 37 * PER_PAGE_USD) < 1e-9, "the 402 quotes maxPages times the page price");
ok(pagesQuoted({ maxPages: 501 }) === L.DEFAULT_PAGES && pagesQuoted({ maxPages: "x" }) === L.DEFAULT_PAGES && pagesQuoted({ maxPages: "250" }) === 250, "a maxPages the handler refuses quotes the default; a numeric string is read");
ok(tool.quoteMinUsd === Number(tool.price.slice(1)) && tool.quoteMaxUsd === L.MAX_PAGES * PER_PAGE_USD, "the published range runs from the list price to maxPages at its ceiling");
ok(tool.quote(tool.fromInput) <= Number(tool.price.slice(1)) + 1e-9, "fromInput quotes at the list price");
ok(tool.chargesActualSpend === true, "settles what the run read on an upto payment (upto accepts listed first)");
ok(EVM_RUN_SECONDS["site-crawl-large"] * 1000 > L.TOTAL_MS + 20_000, "the run budget outlasts the crawl budget, so the route is slow and runs as a job");
ok(isLongRunningSlug("site-crawl-large"), "long-running: x402 offers EVM only");
ok(WALLET_ONLY_SLUGS.has("site-crawl-large"), "wallet-only: no proof-of-work tier");
ok(tool.description.includes(`${L.CONCURRENCY} concurrent fetches, ${L.FETCH_MS / 1000} s per page, ${L.TOTAL_MS / 1000} s and ${L.TOTAL_BYTES / 1024 / 1024} MB in all`), "the description states the limits the code holds");
ok(!/—/.test(tool.description + tool.pageSummary), "no em dash");

// ---------------------------------------------------------------- validation
const realFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async () => { calls++; throw new Error("no network in validation"); };
await refused(crawl({}), 400, "missing url");
await refused(crawl({ url: "ftp://example.com/" }), 400, "non-http scheme");
await refused(crawl({ url: "https://example.com", maxPages: L.MIN_PAGES - 1 }), 400, "maxPages under the minimum");
await refused(crawl({ url: "https://example.com", maxPages: L.MAX_PAGES + 1 }), 400, "maxPages over the cap");
await refused(crawl({ url: "https://example.com", maxDepth: L.MAX_DEPTH + 1 }), 400, "maxDepth over the cap");
await refused(crawl({ url: "https://example.com", maxCharsPerPage: L.MAX_CHARS + 1 }), 400, "maxCharsPerPage over the cap");
await refused(crawl({ url: "https://example.com", format: "pdf" }), 400, "bad format");
await refused(crawl({ url: "http://10.0.0.1/" }), 400, "private IP literal");
ok(calls === 0, "every refused input is refused before any fetch");

// ---------------------------------------------------------------- stub site
const SITE = "https://example.com";
const html = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const N = 80; // pages /p/0 .. /p/79, a chain of links, plus the sitemap's own
const ROBOTS = "User-agent: *\nDisallow: /\n\nUser-agent: Agent402Bot\nDisallow: /private/\nSitemap: https://example.com/sitemap-index.xml\n";
const routes = new Map();
const reset = () => {
  routes.clear();
  routes.set("/robots.txt", { type: "text/plain", body: ROBOTS });
  routes.set("/sitemap-index.xml", { type: "application/xml", body: "<sitemapindex><sitemap><loc>https://example.com/sm-1.xml</loc></sitemap><sitemap><loc>https://example.com/sm-moved.xml</loc></sitemap></sitemapindex>" });
  routes.set("/sm-moved.xml", { status: 301, location: "/private/sm.xml" }); // a sitemap redirected into a disallowed path
  routes.set("/private/sm.xml", { type: "application/xml", body: "<urlset><url><loc>https://example.com/s/never</loc></url></urlset>" });
  routes.set("/sm-1.xml", { type: "application/xml", body: `<urlset>${["/s/a", "/s/b", "/private/s", "https://other.test/x", "http://example.com/s/plain"].map((p) => `<url><loc>${p.startsWith("http") ? p : SITE + p}</loc></url>`).join("")}</urlset>` });
  routes.set("/", { type: "text/html", body: html("Home", '<p>Home page.</p><a href="/p/0">first</a> <a href="/to-private">r1</a> <a href="/to-other-origin">r2</a> <a href="https://www.example.com/w">www</a> <a href="https://docs.example.com/d">sub</a> <a href="http://10.0.0.5/x">ip</a> <a href="/file.bin">bin</a> <a href="/private/a">p</a> ' + Array.from({ length: N }, (_, i) => `<a href="/p/${i}">${i}</a>`).join(" ")) });
  for (let i = 0; i < N; i++) routes.set(`/p/${i}`, { type: "text/html", body: html(`P${i}`, `<p>Page ${i} ${"words ".repeat(800)}</p><a href="/p/${i + 1}">next</a> <a href="/q/${i}">side</a>`) });
  for (let i = 0; i < N; i++) routes.set(`/q/${i}`, { type: "text/html", body: html(`Q${i}`, `<p>Side ${i}.</p>`) });
  routes.set("/s/a", { type: "text/html", body: html("SA", "<p>From the sitemap.</p>") });
  routes.set("/s/b", { type: "text/html", body: html("SB", "<p>From the sitemap too.</p>") });
  routes.set("/to-private", { status: 301, location: "/private/landing" });
  routes.set("/to-other-origin", { status: 302, location: "http://example.com/elsewhere" });
  routes.set("/file.bin", { type: "application/octet-stream", body: "bytes" });
  routes.set("/private/a", { type: "text/html", body: html("Private", "<p>never</p>") });
  routes.set("/private/landing", { type: "text/html", body: html("Private", "<p>never</p>") });
};
reset();
// Four pages: the start page and three it links.
const small4 = () => { reset(); routes.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nAllow: /\n" }); routes.set("/", { type: "text/html", body: html("Home", '<a href="/q/1">1</a> <a href="/q/2">2</a> <a href="/q/3">3</a>') }); };
let fetched = [];
let inflight = 0, peak = 0;
let delayMs = 0;
async function stubFetch(url, init = {}) {
  const u = new URL(String(url));
  fetched.push(u.href);
  if (init.headers?.["User-Agent"] !== CRAWL_USER_AGENT) ok(false, `fetch ${u.href}: carries the Agent402Bot user-agent`);
  if (u.origin !== SITE) return new Response(html("Other", "<p>other origin</p>"), { status: 200, headers: { "content-type": "text/html" } });
  inflight++; peak = Math.max(peak, inflight);
  try {
    const r = routes.get(u.pathname);
    if (r?.hang || delayMs) {
      await new Promise((resolve, reject) => {
        const sig = init.signal;
        const t = r?.hang ? null : setTimeout(resolve, delayMs);
        sig?.addEventListener("abort", () => { if (t) clearTimeout(t); reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })); }, { once: true });
      });
    }
    if (!r) return new Response("<p>nope</p>", { status: 404, headers: { "content-type": "text/html" } });
    if (r.status >= 300 && r.status < 400) return new Response("", { status: r.status, headers: { location: r.location } });
    return new Response(r.body, { status: r.status || 200, headers: { "content-type": r.type } });
  } finally { inflight--; }
}
globalThis.fetch = stubFetch;
const paths = () => fetched.map((h) => new URL(h).pathname);
const fetchedOff = () => fetched.filter((h) => new URL(h).origin !== SITE);

// ---------------------------------------------------------------- a crawl
{
  fetched = []; peak = 0; delayMs = 5;
  const r = await crawl({ url: SITE, maxPages: 40, maxDepth: 5 });
  delayMs = 0;
  ok(paths()[0] === "/robots.txt" && paths()[1] === "/", "robots.txt is read first, then the start page");
  ok(paths().includes("/sitemap-index.xml") && paths().includes("/sm-1.xml"), "the sitemap (index and child) is read after the start page");
  ok(r.sitemap?.sitemapsRead === 2 && r.pages.some((p) => p.url === `${SITE}/s/a`) && r.pages.some((p) => p.url === `${SITE}/s/b`), `sitemap pages are crawled (${JSON.stringify(r.sitemap)})`);
  ok(!paths().some((p) => p.startsWith("/private/")), "no path robots.txt disallows is fetched, a page's or a sitemap's redirect target included");
  ok(r.skipped.robots >= 2, `robots refusals are counted (${r.skipped.robots})`);
  ok(fetchedOff().length === 0, `nothing off the start origin is fetched (${fetchedOff().join(", ")})`);
  ok(r.skipped.offsite >= 3, `other origins (www, a subdomain, http, a redirect) are skipped (${r.skipped.offsite})`);
  ok(r.skipped.unsafe >= 1 && r.skipped.binary >= 1, `a private address and a binary are skipped (${r.skipped.unsafe}, ${r.skipped.binary})`);
  const attempts = fetched.filter((h) => !/robots\.txt|sitemap|\/sm-/.test(h)).length;
  ok(attempts <= 40 && r.crawled <= 40 && r.pagesRead <= 40, `at most maxPages page fetches (${attempts}, crawled ${r.crawled}, read ${r.pagesRead})`);
  ok(r.truncated === true && r.queued > 0 && r.skipped.limit === r.queued, `stops at maxPages with the rest counted (queued ${r.queued})`);
  ok(peak <= L.CONCURRENCY && peak >= 2, `fetches in flight stay within ${L.CONCURRENCY} (peak ${peak})`);
  ok(r.pages.every((p) => p.links.length <= L.LINKS_OUT && p.contentChars <= L.DEFAULT_CHARS), "links and characters per page are capped");
  ok(r.pages.some((p) => p.contentTruncated), "a long page says its content was cut");
  ok(r.untrustedContent === true && r.robotsTxt === "honoured" && r.origin === SITE, "untrusted marker, robots honored, origin named");
  ok(r.pricing.perPageUsd === PER_PAGE_USD && r.pricing.quotedUsd === 40 * PER_PAGE_USD && r.pricing.pagesRead === r.pagesRead && r.pricing.pagesRequested === 40 && r.pricing.payment === "none" && r.pricing.owedUsd === 0, `pricing block: every page slot was requested (${JSON.stringify(r.pricing)})`);
  ok(r.__actualChargeUsd === undefined, `all 40 pages requested: no lower charge is named (${r.__actualChargeUsd})`);
  ok(Object.keys(r).every((k) => k !== "__actualChargeUsd"), "the charge never appears in the buyer's JSON");
}
{
  // Fewer pages than the quote: the charge names the pages read.
  fetched = [];
  routes.set("/", { type: "text/html", body: html("Home", '<p>Home.</p><a href="/q/1">one</a>') });
  routes.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nAllow: /\n" });
  const r = await crawl({ url: SITE, maxPages: 100, sitemapFirst: false });
  ok(r.pagesRead === 2 && r.pricing.pagesRequested === 2 && Math.abs(r.__actualChargeUsd - 2 * PER_PAGE_USD) < 1e-9 && r.truncated === false, `2 pages requested of 100 quoted: charge ${r.__actualChargeUsd}`);
  ok(!paths().includes("/sitemap-index.xml"), "sitemapFirst:false reads no sitemap");
  reset();
}
{
  // maxDepth 0: the start page only.
  const r = await crawl({ url: SITE, maxDepth: 0 });
  ok(r.pagesRead === 1 && r.skipped.depth > 0, `maxDepth 0 reads the start page only (${r.pagesRead}, depth skips ${r.skipped.depth})`);
}

// ---------------------------------------------------------------- robots.txt
{
  fetched = [];
  routes.set("/robots.txt", { status: 503, type: "text/plain", body: "down" });
  const e = await refused(crawl({ url: SITE }), 503, "a robots.txt answering a server error stops the crawl");
  ok(paths().join() === "/robots.txt" && /treated as disallowing every page/.test(e?.message || ""), `nothing but robots.txt is fetched (${paths().join()})`);
  fetched = [];
  routes.set("/robots.txt", { hang: true });
  L.FETCH_MS = 100;
  await refused(crawl({ url: SITE }), 503, "a robots.txt that does not answer stops the crawl");
  ok(paths().join() === "/robots.txt", "and no page is fetched");
  resetLimits();
  fetched = [];
  routes.delete("/robots.txt"); // 404: no rules
  const r = await crawl({ url: SITE, maxPages: 10 });
  ok(r.robotsTxt === "none (no rules)" && r.pagesRead >= 2, `a 404 robots.txt is no rule (${r.robotsTxt}, ${r.pagesRead} read)`);
  reset();
  fetched = [];
  const d = await refused(crawl({ url: `${SITE}/private/a` }), 403, "a start URL robots.txt disallows");
  ok(d?.robotsRule === "Disallow: /private/" && !paths().includes("/private/a"), "with the rule, and the start page is not fetched");
  fetched = [];
  await refused(crawl({ url: `${SITE}/to-private` }), 403, "a start URL that redirects into a disallowed path");
  ok(!paths().includes("/private/landing"), "the disallowed redirect target is not fetched");
}

// ---------------------------------------------------------------- one origin
{
  fetched = [];
  const e = await refused(crawl({ url: `${SITE}/to-other-origin` }), 422, "a start URL that redirects to another origin");
  ok(/another origin \(http:\/\/example\.com\)/.test(e?.message || "") && fetchedOff().length === 0, "names that origin and fetches nothing there");
}

// ---------------------------------------------------------------- caps
{
  // Bytes: a small total stops the crawl with what was read.
  L.TOTAL_BYTES = 6 * 1024;
  const r = await crawl({ url: SITE, maxPages: 60, maxDepth: 5 });
  ok(r.truncated === true && r.pagesRead >= 1 && r.bytes <= L.TOTAL_BYTES, `byte cap: truncated after ${r.bytes} bytes, ${r.pagesRead} pages`);
  resetLimits();
}
{
  // Time: pages that hang end the crawl at the budget with what was read.
  for (let i = 0; i < N; i++) routes.set(`/p/${i}`, { hang: true });
  L.TOTAL_MS = 400; L.FETCH_MS = 300;
  const t0 = Date.now();
  const r = await crawl({ url: SITE, maxPages: 60, sitemapFirst: false });
  ok(Date.now() - t0 < 2000 && r.truncated === true && r.pagesRead >= 1, `time budget: answered in ${Date.now() - t0} ms, truncated, ${r.pagesRead} read`);
  // A start page that hangs: nothing read, 504, nobody charged.
  routes.set("/", { hang: true });
  await refused(crawl({ url: SITE }), 504, "a start page past the budget");
  resetLimits();
  reset();
}
{
  // One crawl at a time per process: the second is 503 before any fetch.
  routes.set("/", { hang: true });
  L.TOTAL_MS = 500; L.FETCH_MS = 450;
  const first = crawl({ url: SITE }).catch((e) => e);
  await Promise.resolve();
  fetched = [];
  const e = await refused(crawl({ url: SITE }), 503, "a second large crawl while one runs");
  ok(fetched.length === 0 && e?.retryAfter === 60, "is refused before any fetch, with Retry-After");
  await first;
  ok(__test.inFlight() === 0, "the slot is released when the crawl ends");
  resetLimits();
  reset();
}
{
  // The largest answer stays inside the job store's result limit (8 MB).
  for (let i = 0; i < 520; i++) routes.set(`/p/${i}`, { type: "text/html", body: html(`P${i}`, `<p>${"x\"y\n".repeat(4000)}</p>` + Array.from({ length: 40 }, (_, k) => `<a href="/p/${i + 1}?k=${k}">l</a>`).join("") + `<a href="/p/${i + 1}">n</a>`) });
  const r = await crawl({ url: SITE, maxPages: 500, maxDepth: 5, maxCharsPerPage: L.MAX_CHARS, sitemapFirst: false });
  const bytes = Buffer.byteLength(JSON.stringify(r));
  ok(r.crawled <= 500 && bytes < 7 * 1024 * 1024, `a ${r.crawled}-page answer at the character cap is ${(bytes / 1048576).toFixed(2)} MB`);
  reset();
}

// ---------------------------------------------------------------- what an exact payment is owed back
// Rules: a page is charged once a request for it went out; only pages never
// requested are owed; one owed row per settlement transaction; only a settled
// final 200 books; the row names the settlement's own payer. Booked through
// the real refund ledger (a temp directory) where the rule is the ledger's.
{
  const { recordRefundOwed, listRefunds, __resetRefunds } = await import("../src/refund-ledger.js");
  __resetRefunds();
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const SIGNER = "0x00000000000000000000000000000000000000aa";
  const RECEIPT_PAYER = "0x00000000000000000000000000000000000000bb";
  const NAMED = "0x00000000000000000000000000000000000000cc";
  const payHeader = (scheme) => b64({ x402Version: 2, accepted: { scheme, network: "eip155:8453" }, payload: { authorization: { from: SIGNER } } });
  const mkReq = ({ scheme = "exact", quote = null, credits = false } = {}) => {
    const headers = { "x-agent402-wallet": NAMED, ...(scheme ? { "payment-signature": payHeader(scheme) } : {}) };
    return { headers, header: (n) => headers[String(n).toLowerCase()], ...(quote ? { __meteredQuoteUsd: quote } : {}), ...(credits ? { creditsSettled: true } : {}) };
  };
  let txN = 0;
  const mkRes = ({ status = 200, success = true, tx = `0x${(++txN).toString(16).padStart(64, "0")}`, payer = RECEIPT_PAYER } = {}) => ({ statusCode: status, getHeader: (n) => (String(n).toLowerCase() === "payment-response" ? b64({ success, transaction: tx, network: "eip155:8453", ...(payer ? { payer } : {}) }) : undefined), tx });
  const settle = (req, ok, res) => { for (const fn of req.__onSettled || []) fn(ok, res); };
  const flush = () => new Promise((r) => setTimeout(r, 30));
  const rows = () => listRefunds({ status: "owed" }).filter((x) => x.slug === "site-crawl-large");
  const small = () => { // 4 pages: the start page and three it links
    reset();
    routes.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nAllow: /\n" });
    routes.set("/", { type: "text/html", body: html("Home", '<a href="/q/1">1</a> <a href="/q/2">2</a> <a href="/q/3">3</a>') });
  };

  // (1) Pages never requested are owed; pages requested are charged.
  small();
  let req = mkReq({ quote: 100 * PER_PAGE_USD });
  let r = await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, req);
  const owed = Math.round((100 - 4) * PER_PAGE_USD * 1e6) / 1e6;
  ok(r.pricing.payment === "exact" && r.pricing.pagesRequested === 4 && r.pricing.chargedUsd === 100 * PER_PAGE_USD && r.pricing.owedUsd === owed && r.pricing.refund === "owed" && /\/api\/refunds\?tx=\{transaction\}$/.test(r.pricing.refundStatusUrl), `exact: the answer names pages requested, the charge, the amount owed and the refund status URL (${JSON.stringify(r.pricing)})`);
  ok(r.__actualChargeUsd !== undefined && req.__onSettled?.length === 1, "exact: one post-settlement hook is armed");
  const res1 = mkRes();
  settle(req, true, res1);
  await flush();
  ok(rows().length === 1 && Math.abs(rows()[0].priceUsd - owed) < 1e-9 && String(rows()[0].tx || rows()[0].evidence).toLowerCase().includes(res1.tx.slice(2)) && rows()[0].note.startsWith("site-crawl-large-unread: 4 of 100"), `exact, 4 of 100 requested: exactly the difference is owed, keyed on the settlement transaction (${JSON.stringify(rows()[0])})`);
  // (4) The settlement's own payer, never the address the request names.
  ok(rows()[0]?.payer?.toLowerCase() === RECEIPT_PAYER && rows()[0]?.payer?.toLowerCase() !== NAMED, `owed to the settlement's payer, not the X-Agent402-Wallet address (${rows()[0]?.payer})`);
  // Keyed apart from any whole-charge debt of the settlement, so a resend that
  // serves the stored answer (voidOwedOnResend on the transaction) leaves it owed.
  {
    const { voidOwedOnResend } = await import("../src/refund-ledger.js");
    const { RESEND_SERVED_NOTE } = await import("../src/idempotency.js");
    ok(rows()[0]?.evidence === `${res1.tx.toLowerCase()}#unread`, `the unread pages are keyed <tx>#unread (${rows()[0]?.evidence})`);
    await recordRefundOwed({ slug: "site-crawl-large", network: "eip155:8453", payer: RECEIPT_PAYER, priceUsd: 100 * PER_PAGE_USD, tx: res1.tx, httpStatus: 499, hangupReason: "client gone" });
    await voidOwedOnResend(res1.tx, RESEND_SERVED_NOTE);
    const left = listRefunds({ status: "owed" }).filter((x) => x.evidence.startsWith(res1.tx.toLowerCase())).reduce((a, x) => a + x.priceUsd, 0);
    ok(Math.abs(left - owed) < 1e-9, `hang-up after settlement, then a resend served from the stored answer: the $${owed} it promised is still owed ($${left})`);
  }
  // (2) The same settlement again books nothing: a resend, a replay, a second final.
  settle(req, true, res1);
  await flush();
  const again = mkReq({ quote: 100 * PER_PAGE_USD });
  await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, again);
  settle(again, true, res1);
  await flush();
  ok(rows().length === 1, `a resend or replay of the same settlement books nothing more (${rows().length} row)`);
  // (2) Two finals of one payment at once book once.
  {
    const a = mkReq({ quote: 100 * PER_PAGE_USD }), b = mkReq({ quote: 100 * PER_PAGE_USD });
    await Promise.all([tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, a), Promise.resolve()]);
    await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, b);
    const shared = mkRes();
    await Promise.all([Promise.resolve().then(() => settle(a, true, shared)), Promise.resolve().then(() => settle(b, true, shared))]);
    await flush();
    ok(rows().length === 2, `two parallel finals of one settlement book one row (${rows().length} rows in all)`);
    // Control: a different settlement is a different debt.
    const c = mkReq({ quote: 100 * PER_PAGE_USD });
    await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, c);
    settle(c, true, mkRes());
    await flush();
    ok(rows().length === 3, "control: another settlement books its own row");
  }
  // A Tempo charge settled the quote too: the pages never requested are owed
  // to the chain-read sender, keyed <tx>#unread; a card payment keeps the
  // quote and says so (src/unread-share.js).
  small();
  {
    const TEMPO_TX = `0x${"7e".repeat(32)}`, TEMPO_PAYER = "0x00000000000000000000000000000000000000dd";
    const tq = { headers: {}, header: () => undefined, tempoSettled: true, mppTempoPushHash: TEMPO_TX, mppTempoLedgerPayer: TEMPO_PAYER, __meteredQuoteUsd: 100 * PER_PAGE_USD };
    const tr = await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, tq);
    ok(tr.pricing.payment === "tempo" && tr.pricing.chargedUsd === 100 * PER_PAGE_USD && tr.pricing.owedUsd === owed && tr.pricing.refund === "owed" && tq.__onSettled?.length === 1, `tempo: the pages never requested are owed (${JSON.stringify(tr.pricing)})`);
    settle(tq, true, { statusCode: 200, getHeader: () => undefined });
    await flush(); await flush();
    const trow = listRefunds({ status: "owed" }).find((x) => x.evidence === `${TEMPO_TX}#unread`);
    ok(trow && Math.abs(trow.priceUsd - owed) < 1e-9 && trow.payer === TEMPO_PAYER && trow.note.startsWith("site-crawl-large-unread: 4 of 100"), `tempo: booked owed to the sender under <tx>#unread (${JSON.stringify(trow)})`);
    const cq = { headers: {}, header: () => undefined, stripeSettled: true, __meteredQuoteUsd: 100 * PER_PAGE_USD };
    const cr = await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, cq);
    ok(cr.pricing.payment === "card" && cr.pricing.owedUsd === 0 && cr.pricing.refund === "not-repayable-on-this-rail" && !cq.__onSettled, `control: a card payment keeps the quote and says so (${JSON.stringify(cr.pricing)})`);
  }
  // (4) Control: with no payer in the receipt, the signed authorization's signer.
  {
    const q = mkReq({ quote: 100 * PER_PAGE_USD });
    await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, q);
    const res = mkRes({ payer: null });
    settle(q, true, res);
    await flush();
    const row = listRefunds({ status: "owed" }).find((x) => x.slug === "site-crawl-large" && x.payer && x.payer.toLowerCase() === SIGNER);
    ok(!!row, "with no payer in the receipt the row goes to the signer of the authorization");
  }
  const before = rows().length;
  // (3) Nothing paid, nothing owed: an unsettled payment, a final that is not a 200, an unproven receipt.
  for (const [label, okFlag, res] of [["an unsettled payment", false, mkRes()], ["a final that is not a 200", true, mkRes({ status: 502 })], ["a receipt that does not prove a charge", true, mkRes({ success: false })], ["a settled final with no receipt at all", true, { statusCode: 200, getHeader: () => undefined }]]) {
    const q = mkReq({ quote: 100 * PER_PAGE_USD });
    await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, q);
    settle(q, okFlag, res);
    await flush();
    ok(rows().length === before, `${label} books nothing`);
  }
  // (5) A settled receipt that names no transaction: the answer said owed, so
  // it is booked on the request's own key with a note, never dropped.
  {
    const q = mkReq({ quote: 100 * PER_PAGE_USD });
    q.debtKey = "crawl-no-tx-request-1";
    const out = await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, q);
    settle(q, true, mkRes({ tx: "" }));
    await flush();
    const row = rows().find((x) => String(x.evidence || "").includes("crawl-no-tx-request-1"));
    ok(out.pricing.refund === "owed" && !!row && Math.abs(row.priceUsd - out.pricing.owedUsd) < 1e-9 && /no transaction in the receipt/.test(row.note || "") && row.payer?.toLowerCase() === RECEIPT_PAYER, `a settled receipt with no transaction is still booked owed, on the request's key (${JSON.stringify(row || null)})`);
    settle(q, true, mkRes({ tx: "" }));
    await flush();
    ok(rows().filter((x) => String(x.evidence || "").includes("crawl-no-tx-request-1")).length === 1, "and the same request's hook again books nothing more");
  }
  // (3) A call refused before the crawl arms nothing.
  {
    routes.set("/robots.txt", { status: 500, type: "text/plain", body: "x" });
    const q = mkReq({ quote: 100 * PER_PAGE_USD });
    await refused(tool.handler({ url: SITE, maxPages: 100 }, q), 503, "exact: robots.txt unreadable");
    ok(!q.__onSettled, "a call refused before any page arms no booking");
    small();
  }
  // A full crawl books nothing.
  {
    const q = mkReq({ quote: 10 * PER_PAGE_USD });
    reset();
    routes.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nAllow: /\n" });
    const full = await tool.handler({ url: SITE, maxPages: 10, maxDepth: 5, sitemapFirst: false }, q);
    ok(full.pricing.pagesRequested === 10 && full.pricing.owedUsd === 0 && !full.pricing.refundStatusUrl && !q.__onSettled, `every page slot requested: nothing owed, no hook (${JSON.stringify(full.pricing)})`);
    small();
  }
  // upto and credits are settled for the pages requested and book nothing.
  for (const [label, q] of [["upto", mkReq({ scheme: "upto", quote: 100 * PER_PAGE_USD })], ["credits", mkReq({ scheme: null, credits: true, quote: 100 * PER_PAGE_USD })]]) {
    const out = await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, q);
    ok(out.pricing.payment === label && out.pricing.owedUsd === 0 && Math.abs(out.pricing.chargedUsd - 4 * PER_PAGE_USD) < 1e-9 && Math.abs(out.__actualChargeUsd - 4 * PER_PAGE_USD) < 1e-9 && !q.__onSettled, `${label}: charged for the 4 pages requested, nothing owed, no booking (${JSON.stringify(out.pricing)})`);
  }
  // (1) A buyer's site that errors, stalls or redirects off the origin is
  // charged for every page requested: none of it becomes a refund.
  {
    reset();
    routes.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nAllow: /\n" });
    routes.set("/", { type: "text/html", body: html("Home", '<a href="/e1">e</a> <a href="/e2">e</a> <a href="/stall">s</a> <a href="/off">o</a> <a href="/bin">b</a>') });
    routes.set("/e1", { status: 500, type: "text/html", body: "x" });
    routes.set("/e2", { status: 404, type: "text/html", body: "x" });
    routes.set("/stall", { hang: true });
    routes.set("/off", { status: 302, location: "https://elsewhere.example/x" });
    routes.set("/bin", { type: "application/octet-stream", body: "b" });
    L.FETCH_MS = 200;
    const q = mkReq({ quote: 10 * PER_PAGE_USD });
    const g = await tool.handler({ url: SITE, maxPages: 10, sitemapFirst: false }, q);
    ok(g.pagesRead === 1 && g.pricing.pagesRequested === 6 && g.pricing.owedUsd === Math.round(4 * PER_PAGE_USD * 1e6) / 1e6, `errors, a stall, an off-origin redirect and a binary are charged; only the 4 slots never requested are owed (${JSON.stringify(g.pricing)})`);
    // Control: a page refused before any request (robots.txt) is not charged.
    routes.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nDisallow: /e1\nDisallow: /e2\n" });
    const q2 = mkReq({ quote: 10 * PER_PAGE_USD });
    const g2 = await tool.handler({ url: SITE, maxPages: 10, sitemapFirst: false }, q2);
    ok(g2.pricing.pagesRequested === 4 && g2.pricing.owedUsd === Math.round(6 * PER_PAGE_USD * 1e6) / 1e6, `control: pages robots.txt refused before any request are owed (${g2.pricing.pagesRequested} requested)`);
    resetLimits();
    reset();
  }
  // Never more than was paid, never negative.
  ok(rows().every((x) => x.priceUsd > 0 && x.priceUsd <= 100 * PER_PAGE_USD), "every owed row is positive and under the quote");
}

// ---------------------------------------------------------------- the answer's byte budget and a lost answer
{
  const { recordRefundOwed, refundsByTransaction } = await import("../src/refund-ledger.js");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const budgetBytes = answerByteBudget();
  ok(budgetBytes === Math.floor(TASK_MAX_RESULT_DEFAULT_BYTES * L.ANSWER_SHARE) && budgetBytes < TASK_MAX_RESULT_DEFAULT_BYTES, `the answer budget is a share of the job store's limit (${budgetBytes} of ${TASK_MAX_RESULT_DEFAULT_BYTES})`);
  const bigSite = (linkLen) => {
    reset();
    routes.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nAllow: /\n" });
    const tail = "q".repeat(linkLen);
    for (let i = 0; i < 520; i++) routes.set(`/p/${i}`, { type: "text/html", body: html(`頁${i}`, `<p>${"漢字テキスト\"\\n".repeat(1500)}</p>` + Array.from({ length: 25 }, (_, k) => `<a href="/p/${i + 1}?k=${k}&${tail}">l</a>`).join("") + `<a href="/p/${i + 1}">n</a>`) });
    routes.set("/", { type: "text/html", body: html("Home", Array.from({ length: 520 }, (_, i) => `<a href="/p/${i}">${i}</a>`).join(" ")) });
  };
  const dir = mkdtempSync(join(tmpdir(), "crawl-large-jobs-"));
  for (const linkLen of [2000, 450]) {
    bigSite(linkLen);
    const r = await crawl({ url: SITE, maxPages: 500, maxDepth: 5, maxCharsPerPage: L.MAX_CHARS, sitemapFirst: false });
    const bytes = Buffer.byteLength(JSON.stringify(r));
    ok(bytes <= budgetBytes && r.answerBytes.used <= budgetBytes, `multibyte text, ${linkLen}-char links, 500 pages asked: ${(bytes / 1048576).toFixed(2)} MB answer, inside the ${(budgetBytes / 1048576).toFixed(2)} MB budget (${r.crawled} pages)`);
    ok(r.stoppedBy === "answer-size" && r.truncated === true && r.skipped.byteBudget > 0 && r.pricing.pagesRequested === r.crawled, `stops at the budget and says so (${r.stoppedBy}, ${r.skipped.byteBudget} not requested)`);
    ok(r.pages.every((p) => p.status !== 200 || p.contentChars > 0), "no page that was read is emptied to fit: pages past the budget are never requested");
    ok(r.pages.every((p) => p.links.every((l) => l.length <= L.LINK_CHARS)) && (linkLen > L.LINK_CHARS ? r.pages.some((p) => p.linksOmitted > 0) : r.pages.some((p) => p.links.length > 0)), "links over the cap are left out of the answer and counted");
    const store = createTaskStore({ dir, label: "t-crawl-large", log: () => {} });
    const rec = await store.create({ slug: "site-crawl-large", controller: new AbortController(), runKey: "a".repeat(32) });
    await store.complete(rec.taskId, { httpStatus: 200, body: r }, { receipt: null, priceUsd: 0 });
    ok((await store.get(rec.taskId))?.status === "completed", "and the job store keeps it (completed, not failed as unretained)");
  }
  {
    // A settled exact payment whose answer the store cannot keep: owed what
    // was paid less the pages delivered (none), as one row, however often.
    small4();
    const quote = 100 * PER_PAGE_USD;
    const payer = "0x00000000000000000000000000000000000000ab";
    const hdr = b64({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { authorization: { from: payer } } });
    const req = { headers: { "payment-signature": hdr }, header: (n) => (String(n).toLowerCase() === "payment-signature" ? hdr : undefined), __meteredQuoteUsd: quote };
    const out = await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, req);
    const tx = `0x${"d1".repeat(32)}`;
    const receipt = { success: true, transaction: tx, network: "eip155:8453", payer };
    const res = { statusCode: 200, getHeader: (n) => (String(n).toLowerCase() === "payment-response" ? b64(receipt) : undefined) };
    for (const fn of req.__onSettled) fn(true, res);
    await new Promise((r) => setTimeout(r, 30));
    ok(refundsByTransaction(tx).length === 1 && Math.abs(refundsByTransaction(tx)[0].priceUsd - out.pricing.owedUsd) < 1e-9, `settled: the unread pages are owed ($${out.pricing.owedUsd})`);
    // The server's booking of a lost answer (src/server.js bookAsyncChargedFailure).
    const book = async ({ slug, receipt: rc, priceUsd }) => { await recordRefundOwed({ slug, network: rc?.network ?? null, payer: rc?.payer ?? null, priceUsd, tx: rc?.transaction ?? null, httpStatus: 500 }); return true; };
    const tiny = createTaskStore({ dir, label: "t-crawl-tiny", log: () => {}, limits: { maxResultBytes: 1000 }, onChargedFailure: book });
    const rec = await tiny.create({ slug: "site-crawl-large", controller: new AbortController(), runKey: "b".repeat(32) });
    await tiny.complete(rec.taskId, { httpStatus: 200, body: out }, { receipt, priceUsd: quote });
    await new Promise((r) => setTimeout(r, 30));
    ok((await tiny.get(rec.taskId))?.status === "failed", "a result the store cannot keep fails the job");
    let rows = refundsByTransaction(tx);
    const sumOwed = (rs) => Math.round(rs.filter((r) => r.status === "owed").reduce((a, r) => a + r.priceUsd, 0) * 1e6) / 1e6;
    const unreadRow = (rs) => rs.find((r) => r.evidence.endsWith("#unread"));
    const baseRow = (rs) => rs.find((r) => r.evidence.toLowerCase() === tx.toLowerCase());
    ok(rows.length === 2 && Math.abs(unreadRow(rows)?.priceUsd - out.pricing.owedUsd) < 1e-9 && Math.abs(baseRow(rows)?.priceUsd - (quote - out.pricing.owedUsd)) < 1e-9 && Math.abs(sumOwed(rows) - quote) < 1e-9 && rows.every((r) => r.note.startsWith("site-crawl-large-unread: ")), `the settlement owes the whole charge less the pages delivered (none), as its unread-pages row and the rest: ${JSON.stringify(rows.map((r) => [r.evidence.slice(-8), r.priceUsd]))}`);
    // Resend: the same payment's job again, and the same loss booked twice more.
    await book({ slug: "site-crawl-large", receipt, priceUsd: quote });
    for (const fn of req.__onSettled) fn(true, res);
    await new Promise((r) => setTimeout(r, 30));
    rows = refundsByTransaction(tx);
    ok(rows.length === 2 && Math.abs(sumOwed(rows) - quote) < 1e-9, `a resend books nothing more and never lowers it (${sumOwed(rows)})`);
    // Control: a crawl that is delivered keeps only the unread pages owed.
    small4();
    const req2 = { headers: { "payment-signature": hdr }, header: (n) => (String(n).toLowerCase() === "payment-signature" ? hdr : undefined), __meteredQuoteUsd: quote };
    const out2 = await tool.handler({ url: SITE, maxPages: 100, sitemapFirst: false }, req2);
    const tx2 = `0x${"d2".repeat(32)}`;
    const res2 = { statusCode: 200, getHeader: (n) => (String(n).toLowerCase() === "payment-response" ? b64({ ...receipt, transaction: tx2 }) : undefined) };
    for (const fn of req2.__onSettled) fn(true, res2);
    const big = createTaskStore({ dir, label: "t-crawl-big", log: () => {}, onChargedFailure: book });
    const rec2 = await big.create({ slug: "site-crawl-large", controller: new AbortController(), runKey: "c".repeat(32) });
    await big.complete(rec2.taskId, { httpStatus: 200, body: out2 }, { receipt: { ...receipt, transaction: tx2 }, priceUsd: quote });
    await new Promise((r) => setTimeout(r, 30));
    ok(refundsByTransaction(tx2).length === 1 && Math.abs(refundsByTransaction(tx2)[0].priceUsd - out2.pricing.owedUsd) < 1e-9, "control: a delivered crawl owes only the pages never requested");
  }
  reset();
}

globalThis.fetch = realFetch;
console.log(`\ntest-crawl-large: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
