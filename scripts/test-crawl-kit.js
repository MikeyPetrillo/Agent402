// scripts/test-crawl-kit.js
// Tests for src/tools/crawl-kit.js (site-map, site-crawl). Pattern matches
// scripts/test-web-kit.js / test-b2b-enrich-kit.js:
//   - Catalog envelope + input validation + pure parsers run with no network.
//   - Every upstream call is served by a stubbed globalThis.fetch hosting a
//     tiny fake site under https://example.com (robots disallow path, sitemap
//     index + gzipped child, links, in-site redirect, redirect into a private
//     IP, private-IP link, offsite link, binary page, a page that hangs).
//     example.com is used as the fake site's name so the real SSRF guard
//     (assertPublicUrl's DNS lookup) stays in the path; the only network touch
//     is that one DNS query, exactly as scripts/test-fetch-guard.js does.
//   - Budget paths are driven through the kit's __test.CONFIG seam so the
//     timeout cases take milliseconds instead of tens of seconds.
//   - Live checks against the real example sites are opt-in: CRAWL_LIVE_TEST=1.

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import { pushAll } from "./lib/spread-safe.js";
import { gzipSync } from "node:zlib";
import { CRAWL_TOOLS, CRAWL_USER_AGENT, normalizeUrl, hostAllowed, parseSitemap, sitemapDeclarations, extractLinks, pageContent, __test } from "../src/tools/crawl-kit.js";
import { hostOf, isHost } from "./lib/url-host.js";

const h = (slug) => CRAWL_TOOLS.find((t) => t.slug === slug).handler;
let fail = 0, pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };
async function throws(promise, status, label) {
  try { await promise; fail++; console.error(`ASSERT FAIL - ${label} (did not throw)`); }
  catch (e) {
    if (e.statusCode === status) { pass++; console.log(`ok - ${label} -> ${status}`); }
    else { fail++; console.error(`ASSERT FAIL - ${label}: expected ${status}, got ${e.statusCode} (${e.message})`); }
  }
}

// ----------------------------------------------------------------------------
// Catalog envelope
// ----------------------------------------------------------------------------
ok(CRAWL_TOOLS.length === 2, `2 tools exported (got ${CRAWL_TOOLS.length})`);
const SPEC = { "site-map": { price: "$0.005" }, "site-crawl": { price: "$0.02" } };
for (const t of CRAWL_TOOLS) {
  const spec = SPEC[t.slug];
  ok(!!spec, `${t.slug}: is an expected slug`);
  if (!spec) continue;
  ok(t.route === `POST /api/${t.slug}`, `${t.slug}: POST /api/${t.slug} route`);
  ok(t.price === spec.price, `${t.slug}: priced ${spec.price} (got ${t.price})`);
  ok(t.category === "web", `${t.slug}: category=web`);
  ok(typeof t.handler === "function", `${t.slug}: has handler`);
  const d = t.discovery;
  ok(d && d.bodyType === "json" && d.input && d.inputSchema && d.output?.example, `${t.slug}: full discovery envelope`);
  ok(!/\u2014/.test(t.description), `${t.slug}: description has no em dash`);
}
{
  const d = CRAWL_TOOLS.find((t) => t.slug === "site-crawl").description;
  const c = __test.CONFIG;
  ok(d.includes(`${c.CRAWL_CONCURRENCY} concurrent fetches, ${c.CRAWL_FETCH_MS / 1000} s per page, ${c.CRAWL_TOTAL_MS / 1000} s and ${c.CRAWL_TOTAL_BYTES / 1024 / 1024} MB total`), `site-crawl: the description states the limits the code holds (${/Hard budgets:[^;]*/.exec(d)?.[0]})`);
}
ok(CRAWL_USER_AGENT === "Agent402Bot/1.0 (+https://agent402.tools/crawler)", "user-agent string: its own token, linking to /crawler");

// ----------------------------------------------------------------------------
// Pure helpers
// ----------------------------------------------------------------------------
ok(normalizeUrl("HTTPS://Example.com:443/a/?#frag") === "https://example.com/a/", "normalizeUrl: lowercases host, drops default port, fragment, empty query");
ok(normalizeUrl("http://user:pw@example.com:80/x?y=1") === "http://example.com/x?y=1", "normalizeUrl: strips userinfo, keeps query");
ok(normalizeUrl("/rel/path", "https://example.com/dir/") === "https://example.com/rel/path", "normalizeUrl: resolves relative against base");
ok(normalizeUrl("mailto:a@b.c") === null && normalizeUrl("javascript:void(0)", "https://example.com") === null, "normalizeUrl: non-http(s) -> null");
ok(hostAllowed("example.com", "www.example.com", false) && hostAllowed("www.example.com", "example.com", false), "hostAllowed: www and bare are one site");
ok(!hostAllowed("docs.example.com", "example.com", false) && hostAllowed("docs.example.com", "example.com", true), "hostAllowed: subdomains only when enabled");
ok(!hostAllowed("notexample.com", "example.com", true) && !hostAllowed("example.com.evil.test", "example.com", true), "hostAllowed: suffix tricks refused");
ok(sitemapDeclarations("User-agent: *\nSitemap: https://example.com/a.xml\n sitemap:https://example.com/b.xml").length === 2, "sitemapDeclarations: both lines");
const sm = parseSitemap('<?xml version="1.0"?><urlset><url><loc>https://example.com/x?a=1&amp;b=2</loc></url><url><loc> https://example.com/y </loc></url></urlset>');
ok(!sm.index && sm.locs.length === 2 && sm.locs[0] === "https://example.com/x?a=1&b=2", "parseSitemap: urlset locs, entity-decoded, trimmed");
ok(parseSitemap("<sitemapindex><sitemap><loc>https://example.com/s1.xml</loc></sitemap></sitemapindex>").index === true, "parseSitemap: index detected");
ok(parseSitemap("https://example.com/p1\nnot a url\nhttps://example.com/p2\n").locs.length === 2, "parseSitemap: plain-text sitemap");
const links = extractLinks('<base href="https://example.com/base/"><a href="a">A</a><a href=\'/b#x\'>B</a><a href=c>C</a><a href="#top">T</a><a href="mailto:x@y.z">M</a><a href="javascript:void(0)">J</a><a href="https://other.test/q?x=1&amp;y=2">O</a><a href="/b">dup</a>', "https://example.com/");
ok(links.join(" ") === "https://example.com/base/a https://example.com/b https://example.com/base/c https://other.test/q?x=1&y=2", `extractLinks: base honoured, quotes/unquoted, fragments dropped, schemes filtered, deduped (${links.join(" ")})`);
const pcMd = await pageContent("<html><head><title> Hello  World </title></head><body><script>alert(1)</script><h1>Hi</h1><p>Some <b>bold</b> text.</p></body></html>", "https://example.com/", "markdown");
ok(pcMd.title === "Hello World" && /Hi/.test(pcMd.content) && /\*\*bold\*\*/.test(pcMd.content) && !/alert/.test(pcMd.content), `pageContent markdown: title normalized, markdown produced, script dropped (${JSON.stringify(pcMd.content)})`);
const pcTx = await pageContent("<html><body><style>.x{}</style><p>Plain   text</p><p>here</p></body></html>", "https://example.com/", "text");
ok(/Plain text/.test(pcTx.content) && !/\.x\{\}/.test(pcTx.content) && !/[#*]/.test(pcTx.content), `pageContent text: clean text, no style, no markdown marks (${JSON.stringify(pcTx.content)})`);

// ----------------------------------------------------------------------------
// Input validation (no fetch)
// ----------------------------------------------------------------------------
const realFetch = globalThis.fetch;
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("no network in validation phase"); };
for (const slug of ["site-map", "site-crawl"]) {
  await throws(h(slug)({}), 400, `${slug}: missing url`);
  await throws(h(slug)({ url: "   " }), 400, `${slug}: blank url`);
  await throws(h(slug)({ url: "not a url" }), 400, `${slug}: unparseable url`);
  await throws(h(slug)({ url: "ftp://example.com/x" }), 400, `${slug}: non-http scheme`);
  await throws(h(slug)({ url: "https://example.com/" + "a".repeat(2100) }), 400, `${slug}: url over 2048 chars`);
  await throws(h(slug)({ url: "http://127.0.0.1/" }), 400, `${slug}: loopback start refused`);
  await throws(h(slug)({ url: "http://10.0.0.5/" }), 400, `${slug}: RFC1918 start refused`);
  await throws(h(slug)({ url: "http://169.254.169.254/latest/meta-data" }), 400, `${slug}: metadata IP start refused`);
  await throws(h(slug)({ url: "http://[::1]/" }), 400, `${slug}: IPv6 loopback start refused`);
  await throws(h(slug)({ url: "https://example.com", limit: 0 }), 400, `${slug}: limit 0`);
  await throws(h(slug)({ url: "https://example.com", limit: "x" }), 400, `${slug}: limit non-integer`);
}
await throws(h("site-map")({ url: "https://example.com", limit: 501 }), 400, "site-map: limit over 500");
await throws(h("site-map")({ url: "https://example.com", includeSubdomains: "maybe" }), 400, "site-map: bad boolean");
await throws(h("site-map")({ url: "https://example.com", search: 42 }), 400, "site-map: search not a string");
await throws(h("site-crawl")({ url: "https://example.com", limit: 21 }), 400, "site-crawl: limit over 20");
await throws(h("site-crawl")({ url: "https://example.com", maxDepth: 3 }), 400, "site-crawl: maxDepth over 2");
await throws(h("site-crawl")({ url: "https://example.com", format: "pdf" }), 400, "site-crawl: bad format");
await throws(h("site-crawl")({ url: "https://example.com", maxCharsPerPage: 20001 }), 400, "site-crawl: maxCharsPerPage over 20000");
await throws(h("site-crawl")({ url: "https://example.com", includePatterns: "x".repeat(201) }), 400, "site-crawl: pattern too long");
await throws(h("site-crawl")({ url: "https://example.com", excludePatterns: Array.from({ length: 21 }, () => "a") }), 400, "site-crawl: too many patterns");
await throws(h("site-crawl")({ url: "https://example.com", includePatterns: [1] }), 400, "site-crawl: non-string pattern");
ok(fetchCalls === 0, "validation failures never fetch");

// ----------------------------------------------------------------------------
// Fake site under https://example.com served by a stubbed fetch
// ----------------------------------------------------------------------------
const SITE = "https://example.com";
const html = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const ROUTES = new Map(Object.entries({
  "/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /private/\n\nUser-agent: Agent402Bot\nDisallow: /private/\nDisallow: /bot-only/\nSitemap: https://example.com/sitemap-index.xml\n" },
  "/sitemap-index.xml": { type: "application/xml", body: "<sitemapindex><sitemap><loc>https://example.com/sitemap-a.xml</loc></sitemap><sitemap><loc>https://example.com/sitemap-b.xml.gz</loc></sitemap></sitemapindex>" },
  "/sitemap-a.xml": { type: "application/xml", body: "<urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/about</loc></url><url><loc>https://example.com/blog/1</loc></url><url><loc>https://example.com/private/secret</loc></url><url><loc>https://other.test/x</loc></url><url><loc>https://docs.example.com/p</loc></url><url><loc>http://10.0.0.9/internal</loc></url></urlset>" },
  "/sitemap-b.xml.gz": { type: "application/gzip", body: gzipSync(Buffer.from("<urlset><url><loc>https://example.com/blog/2</loc></url><url><loc>https://example.com/docs</loc></url></urlset>")) },
  "/": { type: "text/html", body: html("Fake Home", '<h1>Welcome</h1><p>This is the home page of the fake site, with enough words to be a document.</p><a href="/about">About</a> <a href="/blog/1">Blog</a> <a href="/private/secret">Private</a> <a href="/redirect">R</a> <a href="/redirect-private">RP</a> <a href="http://10.0.0.5/admin">Admin</a> <a href="https://www.iana.org/domains">Offsite</a> <a href="/file.pdf">PDF</a> <a href="mailto:a@b.c">Mail</a> <a href="#top">Top</a> <a href="/about#x">About again</a> <a href="https://docs.example.com/p">Docs sub</a> <a href="/bot-only/x">Bot only</a>') },
  "/about": { type: "text/html; charset=utf-8", body: html("About Us", '<h1>About</h1><p>We are a fake company and this paragraph exists so the page has some real content to convert.</p><a href="/">Home</a> <a href="/deep/x">Deep</a>') },
  "/deep/x": { type: "text/html", body: html("Deep X", '<p>Deep page one with a bit of text in it.</p><a href="/deep/y">Deeper</a>') },
  "/deep/y": { type: "text/html", body: html("Deep Y", "<p>Deep page two.</p>") },
  "/blog/1": { type: "text/html", body: html("Blog 1", "<article><h2>Post one</h2><p>" + "Lorem ipsum dolor sit amet. ".repeat(200) + "</p></article>") },
  "/blog/2": { type: "text/html", body: html("Blog 2", "<p>Post two.</p>") },
  "/docs": { type: "text/html", body: html("Docs", "<p>Docs.</p>") },
  "/target": { type: "text/html", body: html("Target", "<p>You were redirected here.</p>") },
  "/redirect": { status: 301, location: "/target" },
  "/redirect-private": { status: 302, location: "http://127.0.0.1/secret" },
  "/file.pdf": { type: "application/pdf", body: "%PDF-1.4 binary" },
  "/private/secret": { type: "text/html", body: html("Secret", "<p>should never be fetched</p>") },
  "/bot-only/x": { type: "text/html", body: html("Bot only", "<p>should never be fetched</p>") },
  "/missing": { status: 404, type: "text/html", body: "<p>nope</p>" },
  "/broken": { status: 500, type: "text/html", body: "<p>boom: secret upstream detail</p>" },
  "/hang": { hang: true },
}));

let fetched = [];
let hangUntilAbort = true;
function stubFetch(url, init = {}) {
  const u = new URL(String(url));
  fetched.push(u.href);
  ok(init.headers?.["User-Agent"] === CRAWL_USER_AGENT, `fetch ${u.pathname}: carries the Agent402Bot user-agent`);
  if (u.host === "docs.example.com") return new Response(html("Docs sub", "<p>Subdomain page.</p>"), { status: 200, headers: { "content-type": "text/html" } });
  if (u.host !== "example.com" && u.host !== "www.example.com") throw Object.assign(new Error("stub: offsite fetch attempted " + u.href), { code: "ESTUB_OFFSITE" });
  const r = ROUTES.get(u.pathname);
  if (!r) return new Response("<p>not found</p>", { status: 404, headers: { "content-type": "text/html" } });
  if (r.hang) {
    return new Promise((_, reject) => {
      const sig = init.signal;
      if (sig?.aborted) return reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }));
      sig?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })), { once: true });
      if (!hangUntilAbort) setTimeout(() => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })), 50);
    });
  }
  if (r.status >= 300 && r.status < 400) return new Response("", { status: r.status, headers: { location: r.location } });
  return new Response(r.body, { status: r.status || 200, headers: { "content-type": r.type } });
}
globalThis.fetch = stubFetch;
const fetchedPaths = () => fetched.map((u) => new URL(u).pathname);

// ---- site-map --------------------------------------------------------------
fetched = [];
const map = await h("site-map")({ url: SITE });
ok(map.url === "https://example.com/" && map.host === "example.com", "site-map: url + host echoed");
ok(map.fetches === 5 && map.fetches <= 6, `site-map: home + robots + index + 2 children = 5 fetches (got ${map.fetches})`);
// The robots gate (src/tools/robots-gate.js) reads robots.txt for the start
// URL first, outside the map's own budget; then the start page, then robots.txt
// again for its sitemaps.
ok(fetchedPaths()[0] === "/robots.txt" && fetchedPaths()[1] === "/" && fetchedPaths()[2] === "/robots.txt", "site-map: the robots gate's read, then the start page, then robots for the sitemaps");
fetched = [];
{
  let refused = null;
  try { await h("site-map")({ url: SITE + "/bot-only/x" }); } catch (e) { refused = e; }
  ok(refused?.statusCode === 403 && refused?.robotsRule === "Disallow: /bot-only/", `site-map: a start URL robots.txt disallows for Agent402Bot answers 403 with the rule (${refused?.statusCode} ${refused?.robotsRule})`);
  ok(!fetchedPaths().includes("/bot-only/x"), "site-map: the disallowed start page is never fetched");
}
ok(map.sitemapsRead === 3, `site-map: index + gz child + plain child read (got ${map.sitemapsRead})`);
ok(map.urls.some((u) => u === "https://example.com/blog/2") && map.urls.some((u) => u === "https://example.com/docs"), "site-map: gzipped child sitemap URLs present");
ok(map.urls.some((u) => u === "https://example.com/about") && !map.urls.some((u) => u === "https://example.com/target"), "site-map: link + sitemap URLs merged (redirect target not fetched here)");
ok(!map.urls.some((u) => { const h = new URL(u).host; return h === "other.test" || h.endsWith(".other.test") || h === "iana.org" || h.endsWith(".iana.org"); }), "site-map: offsite URLs filtered");
ok(!map.urls.some((u) => /^10\.0\.0\./.test(hostOf(u)) || hostOf(u) === "127.0.0.1"), "site-map: private-IP URLs filtered");
ok(!map.urls.some((u) => new URL(u).host === "docs.example.com"), "site-map: subdomain excluded by default");
ok(!map.urls.some((u) => u.includes("#") || u.startsWith("mailto")), "site-map: fragments + non-http dropped");
ok(new Set(map.urls).size === map.urls.length, "site-map: deduped");
ok(map.sources.sitemap + map.sources.links === map.total && map.sources.sitemap >= 2 && map.sources.links >= 5, `site-map: sources add up (${JSON.stringify(map.sources)} total ${map.total})`);
ok(map.truncated === false && map.warnings.length === 0, "site-map: not truncated, no warnings");
ok(fetched.every((u) => u.startsWith(SITE + "/")), "site-map: never fetched anything off example.com");
ok(!fetchedPaths().includes("/private/secret"), "site-map: discovery never fetches discovered pages");
ok(typeof map.fetchedAt === "string" && typeof map.source === "string", "site-map: source + fetchedAt");

fetched = [];
const mapSub = await h("site-map")({ url: "https://www.example.com/", includeSubdomains: true, limit: 3, search: "DOCS" });
ok(mapSub.urls.length <= 3 && mapSub.truncated === (mapSub.total > 3), `site-map: limit + truncated flag (${mapSub.total} total, ${mapSub.urls.length} returned)`);
ok(mapSub.urls.every((u) => u.toLowerCase().includes("docs")), "site-map: search is a case-insensitive substring filter");
ok(mapSub.urls.some((u) => u === "https://docs.example.com/p"), "site-map: includeSubdomains keeps subdomain URLs");
ok(mapSub.host === "www.example.com" && mapSub.urls.some((u) => isHost(u, "example.com")), "site-map: www start counts bare host as the same site");

// fetch-count bound: a sitemap index with many children stops at 6 fetches and says so
ROUTES.set("/sitemap-index.xml", { type: "application/xml", body: "<sitemapindex>" + Array.from({ length: 12 }, (_, i) => `<sitemap><loc>https://example.com/child-${i}.xml</loc></sitemap>`).join("") + "</sitemapindex>" });
for (let i = 0; i < 12; i++) ROUTES.set(`/child-${i}.xml`, { type: "application/xml", body: `<urlset><url><loc>https://example.com/c${i}</loc></url></urlset>` });
fetched = [];
const mapBig = await h("site-map")({ url: SITE, limit: 500 });
ok(mapBig.fetches === 6 && mapBig.truncated === true, `site-map: at most 6 fetches, truncated when the index could not be fully expanded (fetches ${mapBig.fetches})`);
ROUTES.set("/sitemap-index.xml", { type: "application/xml", body: "<sitemapindex><sitemap><loc>https://example.com/sitemap-a.xml</loc></sitemap><sitemap><loc>https://example.com/sitemap-b.xml.gz</loc></sitemap></sitemapindex>" });

// start URL failures
await throws(h("site-map")({ url: SITE + "/missing" }), 422, "site-map: start URL 404");
await throws(h("site-map")({ url: SITE + "/broken" }), 502, "site-map: start URL 500");
await throws(h("site-map")({ url: SITE + "/file.pdf" }), 422, "site-map: start URL is binary");
await throws(h("site-map")({ url: SITE + "/redirect-private" }), 400, "site-map: start URL redirecting into loopback refused");
try { await h("site-map")({ url: SITE + "/broken" }); } catch (e) { ok(!/secret upstream detail/.test(e.message), "site-map: upstream error body never relayed"); }
globalThis.fetch = async () => { throw new Error("ECONNREFUSED stub"); };
await throws(h("site-map")({ url: SITE }), 422, "site-map: unreachable start URL");
globalThis.fetch = stubFetch;

// time budget: start page hangs -> 504 (nothing delivered, nobody charged)
__test.CONFIG.MAP_TOTAL_MS = 250;
await throws(h("site-map")({ url: SITE + "/hang" }), 504, "site-map: budget exhausted before the start page");
// start page fine, robots hangs -> 200 with partial discovery and truncated:true
ROUTES.set("/robots.txt", { hang: true });
const mapPartial = await h("site-map")({ url: SITE });
ok(mapPartial.urls.length >= 5 && mapPartial.truncated === true && mapPartial.warnings.includes("robots.txt not readable"), `site-map: budget exhaustion after the start page -> 200 + truncated (${mapPartial.urls.length} urls)`);
ROUTES.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nDisallow: /private/\n\nUser-agent: Agent402Bot\nDisallow: /private/\nDisallow: /bot-only/\nSitemap: https://example.com/sitemap-index.xml\n" });
__test.CONFIG.MAP_TOTAL_MS = 15_000;

// ---- site-crawl ------------------------------------------------------------
fetched = [];
const crawl = await h("site-crawl")({ url: SITE, limit: 20, maxDepth: 1 });
const byUrl = Object.fromEntries(crawl.pages.map((p) => [p.url, p]));
ok(crawl.url === "https://example.com/" && crawl.format === "markdown" && crawl.untrustedContent === true, "site-crawl: echo + format + untrusted marker");
ok(fetchedPaths()[0] === "/robots.txt" && fetchedPaths()[1] === "/", "site-crawl: robots first, then the start page");
ok(byUrl["https://example.com/"]?.depth === 0 && byUrl["https://example.com/"].title === "Fake Home" && byUrl["https://example.com/"].status === 200, "site-crawl: start page at depth 0 with title + status");
ok(/Welcome/.test(byUrl["https://example.com/"].content) && /About/.test(byUrl["https://example.com/"].content), "site-crawl: start page markdown has heading + body text");
ok(byUrl["https://example.com/about"]?.depth === 1 && byUrl["https://example.com/blog/1"]?.depth === 1, "site-crawl: linked pages at depth 1");
ok(byUrl["https://example.com/target"]?.redirectedFrom === "https://example.com/redirect", "site-crawl: in-site redirect followed, redirectedFrom recorded");
ok(!byUrl["https://example.com/deep/x"], "site-crawl: depth 2 page not fetched at maxDepth 1");
ok(crawl.skipped.depth >= 1, `site-crawl: depth-bounded links counted (${crawl.skipped.depth})`);
ok(!fetchedPaths().includes("/private/secret") && !fetchedPaths().includes("/bot-only/x") && crawl.skipped.robots === 2, `site-crawl: robots.txt disallow honoured for Agent402Bot, never fetched (robots=${crawl.skipped.robots})`);
ok(crawl.skipped.offsite >= 2, `site-crawl: offsite links (iana.org, docs subdomain) skipped (${crawl.skipped.offsite})`);
ok(crawl.skipped.unsafe === 2, `site-crawl: private-IP link + redirect into loopback refused (unsafe=${crawl.skipped.unsafe})`);
ok(!fetched.some((u) => /10\.0\.0\.|127\.0\.0\.1|iana\.org|docs\.example/.test(u)), "site-crawl: never fetched a private or offsite URL");
ok(crawl.skipped.binary === 1 && !byUrl["https://example.com/file.pdf"], "site-crawl: binary page dropped, counted");
ok(crawl.pages.every((p) => p.links.every((l) => l.startsWith("https://example.com/"))), "site-crawl: per-page links are internal only");
ok(crawl.pages.every((p) => p.contentChars === p.content.length), "site-crawl: contentChars matches content");
ok(crawl.crawled === crawl.pages.length && crawl.truncated === false && crawl.skipped.limit === 0, `site-crawl: crawled=${crawl.crawled}, not truncated`);
ok(crawl.robotsTxt === "honoured" && typeof crawl.fetchedAt === "string" && typeof crawl.source === "string", "site-crawl: robotsTxt + source + fetchedAt");

// robots.txt groups are matched on the exact product token (or the brand
// token Agent402), never a substring of Agent402Bot; a disallowed start URL is
// a 403 in the caller-URL refusal shape before any page is read (not charged).
{
  const { robotsAllowsForToken, parseRobots } = await import("../src/tools/kit.js");
  const { toolErrorFields } = await import("../src/tool-error-fields.js");
  const verdict = (txt, path = "/") => robotsAllowsForToken(parseRobots(txt), "Agent402Bot", path);
  ok(verdict("User-agent: Bot\nDisallow: /\n\nUser-agent: *\nAllow: /\n").allowed, "robots: a group for `Bot` (a part of our token) is not ours");
  ok(verdict("User-agent: agent\nDisallow: /\n").allowed && verdict("User-agent: Agent402Bot-Extra\nDisallow: /\n").allowed, "robots: `agent` and `Agent402Bot-Extra` are other products");
  ok(!verdict("User-agent: Agent402Bot/1.0\nDisallow: /\n").allowed && !verdict("User-agent: AGENT402BOT\nDisallow: /x\n", "/x/y").allowed, "robots: our exact token, with a version or in another case, is ours");
  ok(!verdict("User-agent: Agent402\nDisallow: /\n\nUser-agent: *\nAllow: /\n").allowed, "robots: the brand token names every one of our agents");
  ok(verdict("User-agent: Agent402Bot\nAllow: /\n\nUser-agent: *\nDisallow: /\n").allowed && !verdict("User-agent: Other\nAllow: /\n\nUser-agent: *\nDisallow: /\n").allowed, "robots: a group naming us replaces `*`; with none, `*` applies");
  const saved = ROUTES.get("/robots.txt");
  ROUTES.set("/robots.txt", { type: "text/plain", body: "User-agent: Bot\nDisallow: /\n\nUser-agent: *\nDisallow: /private/\n" });
  const loose = await h("site-crawl")({ url: SITE, maxDepth: 0 }).catch((e) => ({ refused: e.statusCode }));
  ok(loose.pages?.length === 1 && loose.robotsTxt === "honoured", `site-crawl: a \`Bot\` group does not refuse the crawl (the substring read refused it here; ${loose.refused || "served"})`);
  for (const [label, body] of [["our token", "User-agent: Agent402Bot\nDisallow: /\n"], ["the brand token", "User-agent: Agent402\nDisallow: /\n"]]) {
    ROUTES.set("/robots.txt", { type: "text/plain", body });
    fetched = [];
    let err = null;
    try { await h("site-crawl")({ url: SITE }); } catch (e) { err = e; }
    ok(err?.statusCode === 403 && err.robotsDisallowed === true && err.hint === "robots-disallowed" && err.robotsRule === "Disallow: /" && err.robotsUrl === "https://example.com/robots.txt", `site-crawl: ${label} disallowing the start URL -> 403 robots refusal (${err?.statusCode}, ${err?.robotsRule})`);
    ok(/does not allow Agent402Bot to read this URL \(Disallow: \/\), so it was not fetched$/.test(err?.message || ""), `site-crawl: ${label}: the refusal names the token and the rule`);
    ok(JSON.stringify(fetchedPaths()) === '["/robots.txt"]', `site-crawl: ${label}: nothing but robots.txt was read (${JSON.stringify(fetchedPaths())})`);
    const fields = toolErrorFields(err);
    ok(fields.hint === "robots-disallowed" && typeof fields.fix === "string" && /Agent402Bot/.test(fields.fix), "site-crawl: the answer carries the refusal's hint and fix");
  }
  ROUTES.set("/robots.txt", saved);
}

// cursor: a crawl that stops with pages left answers one, and the next call
// goes on from it under the same rules, with nothing kept in this process.
{
  const { decodeCrawlCursor, encodeCrawlCursor, ReadPages, CURSOR_MAX_CHARS, CURSOR_MAX_PAGES } = await import("../src/tools/crawl-cursor.js");
  const saved = new Map(["/", "/robots.txt"].map((k) => [k, ROUTES.get(k)]));
  const N = 45;
  ROUTES.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nDisallow: /private/\n" });
  ROUTES.set("/", { type: "text/html", body: html("Rooms", Array.from({ length: N }, (_, i) => `<a href="/room/${i}">Room ${i}</a>`).join(" ")) });
  for (let i = 0; i < N; i++) ROUTES.set(`/room/${i}`, { type: "text/html", body: html(`Room ${i}`, `<p>Room ${i}.</p><a href="/">Home</a><a href="/room/${(i + 1) % N}">Next</a>`) });
  const read = [];
  let calls = 0, r = null, cursor = null;
  do {
    r = await h("site-crawl")(cursor ? { url: SITE, cursor } : { url: SITE, limit: 20, format: "text" });
    pushAll(read, r.pages.map((p) => p.url));
    cursor = r.cursor; calls++;
    if (cursor) ok(cursor.length <= CURSOR_MAX_CHARS && r.truncated === true && r.cursorPages === r.queued, `site-crawl: call ${calls} answers a cursor of ${cursor.length} characters holding all ${r.queued} queued pages`);
  } while (cursor && calls < 10);
  ok(calls === 3 && read.length === N + 1 && new Set(read).size === N + 1, `site-crawl: three calls read all ${N + 1} pages, none twice (${read.length} in ${calls})`);
  ok(r.format === "text" && r.truncated === false && !("cursor" in r), "site-crawl: a resumed call keeps the first call's settings, and the last one answers no cursor");

  const first = await h("site-crawl")({ url: SITE, limit: 5 });
  fetched = [];
  const own = await h("site-crawl")({ url: SITE, cursor: first.cursor, limit: 2, excludePatterns: ["/room/4"] });
  ok(own.pages.length === 2 && !fetchedPaths().some((p) => /^\/room\/4/.test(p)) && fetchedPaths()[0] === "/robots.txt" && !fetchedPaths().includes("/"), `site-crawl: settings the resumed call sends win, and the start page is not read again (${fetchedPaths()})`);
  // The rules are applied again, whatever the cursor says.
  ROUTES.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nDisallow: /room/\n" });
  fetched = [];
  await throws(h("site-crawl")({ url: SITE, cursor: first.cursor }), 422, "site-crawl: pages robots.txt disallows since the first call are not read");
  ok(fetchedPaths().join() === "/robots.txt", `site-crawl: only robots.txt was read (${fetchedPaths()})`);
  ROUTES.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nDisallow: /private/\n" });
  const forged = encodeCrawlCursor({ startUrl: `${SITE}/`, options: { limit: 99, maxDepth: 1 }, read: new ReadPages(), queue: [{ url: "https://other.test/x", depth: 1 }, { url: "http://127.0.0.1/x", depth: 1 }, { url: `${SITE}/private/secret`, depth: 1 }, { url: `${SITE}/room/1`, depth: 9 }, { url: `${SITE}/room/2`, depth: 1 }] }).cursor;
  fetched = [];
  await throws(h("site-crawl")({ url: SITE, cursor: forged }), 400, "site-crawl: a setting out of range in a cursor is refused as in a first call");
  const f = await h("site-crawl")({ url: SITE, cursor: forged, limit: 1 });
  ok(f.pages.length === 1 && f.pages[0].url === `${SITE}/room/2` && f.skipped.offsite === 1 && f.skipped.unsafe === 1 && f.skipped.robots === 1 && f.skipped.depth >= 1 && fetched.every((u) => u.startsWith(`${SITE}/`)), `site-crawl: a page put into a cursor by hand meets the host, address, robots and depth rules (${JSON.stringify(f.skipped)})`);
  fetched = [];
  for (const [label, input] of [["another start URL", { url: `${SITE}/about`, cursor: first.cursor }], ["changed text", { url: SITE, cursor: first.cursor.slice(0, -6) }], ["not a cursor", { url: SITE, cursor: "zzzzzzzzzzzz" }], ["a number", { url: SITE, cursor: 7 }], ["too long", { url: SITE, cursor: "A".repeat(CURSOR_MAX_CHARS + 1) }]]) await throws(h("site-crawl")(input), 400, `site-crawl: a cursor with ${label}`);
  ok(fetched.length === 0, "site-crawl: a refused cursor reads nothing");
  // A resumed call whose first pages are files goes on past its limit until one page is read.
  const files = encodeCrawlCursor({ startUrl: `${SITE}/`, options: {}, read: new ReadPages(), queue: [...Array.from({ length: 6 }, (_, i) => ({ url: `${SITE}/menu/${i}`, depth: 1 })), { url: `${SITE}/room/2`, depth: 1 }] }).cursor;
  for (let i = 0; i < 6; i++) ROUTES.set(`/menu/${i}`, { type: "application/pdf", body: "%PDF-1.4" });
  const past = await h("site-crawl")({ url: SITE, cursor: files, limit: 2 });
  ok(past.pages.length === 1 && past.skipped.binary === 6, `site-crawl: six files ahead of a page do not end a resumed call (${JSON.stringify(past.skipped)})`);
  for (let i = 0; i < 6; i++) ROUTES.delete(`/menu/${i}`);
  // Bounds: long queues are cut to fit, a large crawl ends, and a small text cannot inflate.
  const { randomBytes } = await import("node:crypto");
  const long = encodeCrawlCursor({ startUrl: `${SITE}/`, options: {}, read: new ReadPages(), queue: Array.from({ length: 300 }, () => ({ url: `${SITE}/${randomBytes(60).toString("hex")}`, depth: 1 })) });
  ok(long.cursor.length <= CURSOR_MAX_CHARS && long.queued > 20 && long.queued < 300 && decodeCrawlCursor(long.cursor, `${SITE}/`).queue.length === long.queued, `site-crawl: a queue too long for a cursor is cut and the count says so (${long.queued} of 300)`);
  const full = new ReadPages(); for (let i = 0; i < CURSOR_MAX_PAGES; i++) full.add(String(i));
  ok(encodeCrawlCursor({ startUrl: `${SITE}/`, options: {}, read: full, queue: [{ url: `${SITE}/a`, depth: 1 }] }) === null, `site-crawl: after ${CURSOR_MAX_PAGES} pages no cursor is issued`);
  const { deflateRawSync } = await import("node:zlib");
  const bomb = Buffer.concat([Buffer.from([1, 0, 0]), deflateRawSync(Buffer.alloc(3_000_000, 32))]).toString("base64url");
  ok(bomb.length < CURSOR_MAX_CHARS && decodeCrawlCursor(bomb, `${SITE}/`) === null, "site-crawl: a small text that inflates past the bound is refused");
  for (let i = 0; i < N; i++) ROUTES.delete(`/room/${i}`);
  for (const [k, v] of saved) ROUTES.set(k, v);
}

// sitemapFirst: off by default, pages from the sitemap before links, the same limits and rules
{
  const strip = (r) => JSON.stringify({ ...r, elapsedMs: 0, fetchedAt: "" });
  const saved = new Map(["/robots.txt", "/sitemap-a.xml", "/sitemap-b.xml.gz", "/sitemap-index.xml"].map((k) => [k, ROUTES.get(k)]));
  const set = (path, type, body) => ROUTES.set(path, { type, body });
  const locs = (...urls) => `<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
  const run = async (input) => { fetched = []; return h("site-crawl")({ url: SITE, limit: 3, ...input }); };
  const lanes = __test.CONFIG.CRAWL_CONCURRENCY;
  __test.CONFIG.CRAWL_CONCURRENCY = 1; // two answers compare only when their pages finish in one order
  const plain = await run({});
  const plainReads = fetchedPaths().join();
  ok(strip(await run({ sitemapFirst: false })) === strip(plain) && fetchedPaths().join() === plainReads && !("sitemap" in plain) && !/sitemap/.test(plainReads), "site-crawl: without sitemapFirst no sitemap is read and the answer is the same");
  __test.CONFIG.CRAWL_CONCURRENCY = lanes;

  set("/sitemap-a.xml", "application/xml", locs(`${SITE}/`, `${SITE}/private/secret`, `${SITE}/bot-only/x`, "https://iana.org/x", "http://10.0.0.5/x", `${SITE}/deep/y`));
  const sm = await run({ sitemapFirst: true });
  ok(sm.pages.map((p) => new URL(p.url).pathname).sort().join() === "/,/blog/2,/deep/y" && sm.pages.every((p) => p.depth <= 1), `site-crawl: sitemapFirst reads the sitemap's pages before the linked ones (${sm.pages.map((p) => p.url).join(" ")})`);
  ok(sm.sitemap.sitemapsRead === 3 && sm.sitemap.pagesQueued === 3 && sm.truncated === true && sm.pages.length === 3, `site-crawl: the index and both its sitemaps are read, the gzipped one too, inside the same page limit (${JSON.stringify(sm.sitemap)})`);
  ok(fetched.every((u) => u.startsWith(`${SITE}/`)) && !fetchedPaths().some((p) => /private|bot-only/.test(p)) && sm.skipped.robots >= 2 && sm.skipped.offsite >= 1 && sm.skipped.unsafe >= 1, `site-crawl: a sitemap URL robots.txt disallows, on another host or at a private address is never fetched (${JSON.stringify(sm.skipped)})`);
  ok(sm.fetches === fetched.length, `site-crawl: every sitemap read is counted (${sm.fetches})`);

  set("/robots.txt", "text/plain", "User-agent: *\nDisallow: /sitemap.xml\nSitemap: https://iana.org/sitemap.xml\n");
  const off = await run({ sitemapFirst: true });
  ok(off.sitemap.sitemapsRead === 0 && off.pages.length === 3 && !fetched.some((u) => /sitemap/.test(u)), "site-crawl: a sitemap on another host, or one robots.txt disallows, is not read; the links are crawled");

  set("/robots.txt", "text/plain", `User-agent: *\nDisallow: /sitemap.xml\nSitemap: ${SITE}/sitemap.xml\n`);
  set("/sitemap.xml", "application/xml", locs(`${SITE}/deep/y`));
  const closed = await run({ sitemapFirst: true });
  ok(closed.sitemap.sitemapsRead === 0 && !fetched.some((u) => /sitemap/.test(u)), "site-crawl: the site's own sitemap is not read where robots.txt disallows it");

  set("/robots.txt", "text/plain", "User-agent: *\n");
  set("/sitemap.xml", "application/xml", locs(`${SITE}/deep/y`, ...Array.from({ length: 20_000 }, (_, i) => `${SITE}/many/${i}`)));
  const big = await run({ sitemapFirst: true, limit: 2 });
  ok(big.pages.some((p) => p.url === `${SITE}/deep/y`) && big.pages.length === 2, "site-crawl: a sitemap longer than its read limit is read that far");
  set("/sitemap.xml", "application/gzip", gzipSync(Buffer.from(locs(`${SITE}/deep/y`, ...Array.from({ length: 60_000 }, (_, i) => `${SITE}/many/${(i * 7919) % 100_003}`)))));
  const gz = await run({ sitemapFirst: true, limit: 2 });
  ok(gz.pages.some((p) => p.url === `${SITE}/deep/y`), "site-crawl: so is a long gzipped one");
  set("/robots.txt", "text/plain", `User-agent: *\nDisallow: /many/\n`);
  set("/sitemap.xml", "application/xml", locs(...Array.from({ length: 4_000 }, (_, i) => `${SITE}/many/${i}`)));
  const barred = await run({ sitemapFirst: true });
  ok(barred.skipped.robots === 300 && barred.pages.length === 3, `site-crawl: a sitemap of disallowed pages stops being checked at 300, and the links are crawled (${barred.skipped.robots})`);
  ROUTES.set("/sitemap.xml", { hang: true });
  const ms = __test.CONFIG.CRAWL_SITEMAP_MS;
  __test.CONFIG.CRAWL_SITEMAP_MS = 150;
  const slow = await run({ sitemapFirst: true });
  __test.CONFIG.CRAWL_SITEMAP_MS = ms;
  ok(slow.pages.length === 3 && slow.sitemap.sitemapsRead === 0, "site-crawl: a sitemap that does not answer costs its share of the time, not the crawl");
  for (const none of [{ maxDepth: 0 }, { limit: 1 }]) { const r = await run({ sitemapFirst: true, ...none }); ok(r.pages.length === 1 && !fetched.some((u) => /sitemap/.test(u)), `site-crawl: ${JSON.stringify(none)} reads the start page only and no sitemap`); }
  await throws(run({ sitemapFirst: "maybe" }), 400, "site-crawl: sitemapFirst not a boolean");
  ROUTES.delete("/sitemap.xml");
  for (const [k, v] of saved) ROUTES.set(k, v);
}

// limit + truncated + skipped.limit
const small = await h("site-crawl")({ url: SITE, limit: 2, maxDepth: 2 });
ok(small.pages.length === 2 && small.truncated === true && small.skipped.limit >= 1 && small.queued >= 1, `site-crawl: limit 2 -> 2 pages, truncated, ${small.skipped.limit} left in queue`);

// depth 0 = only the start page
const d0 = await h("site-crawl")({ url: SITE, maxDepth: 0 });
ok(d0.pages.length === 1 && d0.skipped.depth >= 3, "site-crawl: maxDepth 0 fetches only the start page");

// depth 2 reaches /deep/x
const d2 = await h("site-crawl")({ url: SITE, maxDepth: 2, limit: 20 });
ok(d2.pages.some((p) => p.url === "https://example.com/deep/x" && p.depth === 2), "site-crawl: maxDepth 2 reaches depth-2 pages");

// patterns
const inc = await h("site-crawl")({ url: SITE, includePatterns: ["/blog/"], limit: 20 });
ok(inc.pages.length === 2 && inc.pages.some((p) => p.url === "https://example.com/blog/1") && inc.skipped.pattern >= 3, `site-crawl: includePatterns keeps only matching links (${inc.pages.length} pages)`);
const exc = await h("site-crawl")({ url: SITE, excludePatterns: ["blog", "REDIRECT"], limit: 20 });
ok(!exc.pages.some((p) => /blog|target/.test(p.url)) && exc.skipped.pattern >= 3, "site-crawl: excludePatterns drop matching links (case-insensitive)");

// sameHost:false widens to subdomains only
fetched = [];
const sub = await h("site-crawl")({ url: SITE, sameHost: false, limit: 20 });
// An unresolvable subdomain is refused by the guard like a private one (one
// answer for both), so it lands under unsafe rather than error.
ok(fetched.some((u) => isHost(u, "docs.example.com")) || sub.skipped.error + sub.skipped.unsafe >= 1, "site-crawl: sameHost:false admits the docs subdomain (fetched or refused, never offsite)");
ok(!fetched.some((u) => /iana\.org/.test(u)), "site-crawl: sameHost:false still never leaves the site");

// format text + maxCharsPerPage
const txt = await h("site-crawl")({ url: SITE + "/blog/1", maxDepth: 0, format: "text", maxCharsPerPage: 300 });
ok(txt.pages[0].contentChars === 300 && txt.pages[0].contentTruncated === true && !/[#*\[]/.test(txt.pages[0].content), "site-crawl: text format + maxCharsPerPage truncation flagged");
const md = await h("site-crawl")({ url: SITE + "/blog/1", maxDepth: 0 });
ok(md.pages[0].contentChars <= 8000 && md.pages[0].contentTruncated === undefined, "site-crawl: default cap not hit on a 5.6k page");

// start URL failures
await throws(h("site-crawl")({ url: SITE + "/missing" }), 422, "site-crawl: start URL 404");
await throws(h("site-crawl")({ url: SITE + "/broken" }), 502, "site-crawl: start URL 500");
await throws(h("site-crawl")({ url: SITE + "/file.pdf" }), 422, "site-crawl: start URL is binary");
await throws(h("site-crawl")({ url: SITE + "/private/secret" }), 403, "site-crawl: start URL disallowed by robots.txt (the robots refusal, not charged)");
await throws(h("site-crawl")({ url: SITE + "/redirect-private" }), 400, "site-crawl: start URL redirecting into loopback refused");
try { await h("site-crawl")({ url: SITE + "/broken" }); } catch (e) { ok(!/secret upstream detail/.test(e.message), "site-crawl: upstream error body never relayed"); }
globalThis.fetch = async () => { throw new Error("ECONNREFUSED stub"); };
await throws(h("site-crawl")({ url: SITE }), 422, "site-crawl: unreachable start URL");
globalThis.fetch = stubFetch;

// non-2xx pages inside the crawl are recorded with status, no content
const with404 = await h("site-crawl")({ url: SITE + "/about", maxDepth: 1, limit: 20 });
ok(with404.pages.every((p) => p.status === 200), "site-crawl: healthy site has only 200 pages");
ROUTES.set("/about", { type: "text/html", body: html("About", '<p>About page linking a dead page with some words.</p><a href="/missing">Dead</a>') });
const dead = await h("site-crawl")({ url: SITE + "/about", maxDepth: 1, limit: 20 });
const deadPage = dead.pages.find((p) => p.url === "https://example.com/missing");
ok(deadPage && deadPage.status === 404 && deadPage.content === "" && deadPage.contentChars === 0, "site-crawl: a 404 inside the crawl is recorded with status 404 and no content");
ROUTES.set("/about", { type: "text/html; charset=utf-8", body: html("About Us", '<h1>About</h1><p>We are a fake company and this paragraph exists so the page has some real content to convert.</p><a href="/">Home</a> <a href="/deep/x">Deep</a>') });

// time budget
__test.CONFIG.CRAWL_TOTAL_MS = 300;
await throws(h("site-crawl")({ url: SITE + "/hang" }), 504, "site-crawl: start page hangs past the budget");
ROUTES.set("/", { type: "text/html", body: html("Home", '<p>Home with a hanging link and a good one.</p><a href="/hang">Hang</a> <a href="/blog/2">Two</a>') });
const partial = await h("site-crawl")({ url: SITE, limit: 20 });
ok(partial.pages.length >= 1 && partial.truncated === true, `site-crawl: budget exhausted after the start page -> 200 + truncated (${partial.pages.length} pages)`);
ok(!partial.pages.some((p) => p.url.endsWith("/hang")), "site-crawl: the hanging page is not reported as a page");
__test.CONFIG.CRAWL_TOTAL_MS = 25_000;

// byte budget: a page over the per-page cap is dropped, not served truncated
__test.CONFIG.CRAWL_PAGE_BYTES = 1024;
const bigDrop = await h("site-crawl")({ url: SITE + "/about", maxDepth: 1, limit: 20 });
ok(!bigDrop.pages.some((p) => p.url.endsWith("/blog/1")), "site-crawl: a page over the per-page byte cap is skipped");
__test.CONFIG.CRAWL_PAGE_BYTES = 2 * 1024 * 1024;

globalThis.fetch = realFetch;

// ----------------------------------------------------------------------------
// Live (opt-in): the catalog examples against the real stable sites
// ----------------------------------------------------------------------------
if (process.env.CRAWL_LIVE_TEST === "1") {
  for (const t of CRAWL_TOOLS) {
    try {
      const r = await t.handler(t.discovery.input);
      const missing = Object.keys(t.discovery.output.example).filter((k) => !(k in r));
      ok(missing.length === 0, `live ${t.slug}: answers its own example (missing: ${missing.join(",") || "none"})`);
      if (t.slug === "site-map") ok(r.urls.length >= 5 && r.urls.every((u) => /iana\.org/.test(u)), `live site-map: ${r.urls.length} iana.org URLs`);
      if (t.slug === "site-crawl") ok(r.pages[0].title === "Example Domain" && r.pages[0].contentChars > 50, `live site-crawl: example.com title + content (${r.pages[0].contentChars} chars)`);
    } catch (e) {
      fail++; console.error(`ASSERT FAIL - live ${t.slug}: ${e.statusCode} ${e.message}`);
    }
  }
}

console.log(`\ncrawl-kit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
