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
import { CRAWL_LARGE_TOOLS, PER_PAGE_USD, pagesQuoted, __test } from "../src/tools/crawl-large-kit.js";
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
  ok(r.pricing.perPageUsd === PER_PAGE_USD && r.pricing.quotedUsd === 40 * PER_PAGE_USD && r.pricing.pagesRead === r.pagesRead && Math.abs(r.pricing.pagesReadUsd - r.pagesRead * PER_PAGE_USD) < 1e-9, `pricing block (${JSON.stringify(r.pricing)})`);
  ok(r.pagesRead === 40 ? r.__actualChargeUsd === undefined : Math.abs(r.__actualChargeUsd - r.pagesRead * PER_PAGE_USD) < 1e-9, `the answer names the pages read as its charge when under the quote (${r.__actualChargeUsd})`);
  ok(Object.keys(r).every((k) => k !== "__actualChargeUsd"), "the charge never appears in the buyer's JSON");
}
{
  // Fewer pages than the quote: the charge names the pages read.
  fetched = [];
  routes.set("/", { type: "text/html", body: html("Home", '<p>Home.</p><a href="/q/1">one</a>') });
  routes.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nAllow: /\n" });
  const r = await crawl({ url: SITE, maxPages: 100, sitemapFirst: false });
  ok(r.pagesRead === 2 && Math.abs(r.__actualChargeUsd - 2 * PER_PAGE_USD) < 1e-9 && r.truncated === false, `2 pages read of 100 quoted: charge ${r.__actualChargeUsd}`);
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

globalThis.fetch = realFetch;
console.log(`\ntest-crawl-large: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
