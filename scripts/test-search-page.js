#!/usr/bin/env node
// /search: one box over the tools, the guides and the docs (src/search-page.js).
//
// Booted FREE_MODE on port 0 with its own stores, read with plain HTTP (no
// browser, so every result here is one a reader with no script gets):
//   - the bare page: a GET form, example searches that each find something,
//     indexable, its own canonical, cached;
//   - a tool query, a guide query and a docs query each list a page of that
//     kind, linked, with no script needed;
//   - a hostile query is echoed escaped in the title, the heading and the
//     field, and cut to the cap; a repeated or nested q is no query;
//   - a result page is noindex (meta and header), canonical to the bare page;
//   - the sitemap holds no /search URL; robots.txt leaves /search? open, so a
//     crawler reads the result page's noindex;
//   - a search writes no wish (the demand board's count does not move), and a
//     client past the uncached-search allowance gets the page with a retry
//     line and Retry-After, never a result.
//
//   node scripts/test-search-page.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { stripScripts } from "./lib/html-text.js";
import { SEARCH_PATH, SEARCH_QUERY_MAX, SEARCH_GROUP_MAX, SEARCH_EXAMPLES, searchQueryOf, searchTerms, searchPages, searchPage } from "../src/search-page.js";

const BASE = "http://127.0.0.1:10402"; // printed, never dialed
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };
const eq = (a, b, msg) => ok(a === b, `${msg}${a === b ? "" : ` (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`}`);

// ---- offline: the query reader and the bounded page match ----------------------
eq(searchQueryOf("  pdf \n to\tmarkdown  "), "pdf to markdown", "a query is trimmed and its spaces collapsed");
eq(searchQueryOf(["a", "b"]), "", "a repeated q is no query");
eq(searchQueryOf({ a: "b" }), "", "a nested q is no query");
eq(searchQueryOf(undefined), "", "a missing q is no query");
eq(searchQueryOf("x".repeat(5000)).length, SEARCH_QUERY_MAX, "a long query is cut to the cap");
ok(searchTerms("word ".repeat(400) + Array.from({ length: 200 }, (_, i) => `t${i}`).join(" ")).length <= 12, "a query is matched by a bounded number of terms");
{
  const wide = searchPages(searchTerms("x402"));
  ok(wide.guides.length > 0 && wide.guides.length <= SEARCH_GROUP_MAX && wide.docs.length <= SEARCH_GROUP_MAX, `each group is capped at ${SEARCH_GROUP_MAX} rows`);
  const none = searchPages(searchTerms("zzzqqqxxy"));
  ok(none.guides.length === 0 && none.docs.length === 0, "a word on no page matches nothing");
  const html = searchPage(BASE, { q: "zzzqqqxxy", catalog: {} });
  {
    // The ad place left empty: our own line, only under results, never labeled as an ad.
    const adSpace = { price: "$10", days: 7, href: "/sell/ads" };
    const own = searchPage(BASE, { q: "x402", catalog: {}, adSpace }), plain = searchPage(BASE, { q: "x402", catalog: {} });
    const at = own.indexOf('<section class="sp-group sp-house"'), card = own.slice(at, own.indexOf("</section>", at) + 10);
    ok(at > 0 && /aria-label="Advertise here"/.test(card) && /<span class="sp-house-fig">\$10<\/span> for 7 days, paid by card</.test(card) && /<a class="btn btn-secondary" href="\/sell\/ads">See how ads work<\/a>/.test(card) && !/aria-label="Ad"/.test(own) && !/class="[^"]*\bsp-ad\b/.test(own), "an empty ad place says it is for sale, in our own name");
    {
      // Its words: the heading is ours, nothing reads as a paid placement, and it promises nothing.
      const words = card.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      ok((card.match(/<h[1-6][^>]*>[^<]*<\/h[1-6]>/g) || []).join("") === "<h2>Advertise here</h2>" && !/\bAds?\b|\bAD\b/.test(words) && !/sponsor|promoted|paid for by/i.test(words) && !/rel="sponsored/.test(card), "the card's one heading is exactly Advertise here, and it carries no Ad label");
      ok(/For businesses based in the United States/.test(words) && /one labeled ad that can show after the results of matching tool searches/.test(words) && /paid by card/.test(words) && !/can place/.test(words), "the card says who it is for, what is sold and how it is paid, as an offer");
      ok(!/visitor|reader|impression|view|click|sale|traffic|reach|guarantee|best|top\b|only|now\b|today|limited|hurry/i.test(words) && (words.match(/\d[\d,.]*/g) || []).join(" ") === "10 7", "the card holds no number of visitors, no promise and no number but the price and the days");
      // The price, the days and the link are the caller's, escaped; a typed literal fails here.
      const otherPage = searchPage(BASE, { q: "x402", catalog: {}, adSpace: { price: "$25<b>", days: 14, href: "/sell/ads?a=1&b=<2>" } });
      const o = otherPage.slice(otherPage.indexOf('<section class="sp-group sp-house"'));
      const other = o.slice(0, o.indexOf("</section>"));
      ok(/<span class="sp-house-fig">\$25&lt;b&gt;<\/span> for 14 days, paid by card</.test(other) && /href="\/sell\/ads\?a=1&amp;b=&lt;2&gt;"/.test(other) && !/\$10|7 days|<b>|href="\/sell\/ads"/.test(other), "the card's price, days and link come from the server, escaped");
      ok(at > own.lastIndexOf('<ul class="sp-list">') && at > own.lastIndexOf("</ul>") && !/\u2014|\sstyle=|<img|<script|url\(/.test(card), "the card is after the last result list, with no em dash, style attribute, image or script");
      const css = own.slice(own.indexOf(".sp-house{"), own.indexOf("}}", own.indexOf(".sp-house{")));
      ok(/\.sp-house\{[^}]*border:1px dashed var\(--dash\)/.test(css) && !/background|var\(--accent|var\(--card\)|radius-pill|#[0-9a-f]{3,8}\b|rgb/i.test(css) && !/\.sp-house/.test(plain) && !/\.sp-ad\{/.test(own), "the card is a dashed outline on the page ground: no fill, no accent, no color of its own, and its CSS ships only with it");
    }
    ok(!/Advertise here/.test(plain) && !/Advertise here/.test(searchPage(BASE, { q: "zzzqqqxxy", catalog: {}, adSpace })) && !/Advertise here/.test(searchPage(BASE, { adSpace })), "control: nothing while none is sold, on a search that matched nothing, or before one");
  }
  ok(/Nothing matched zzzqqqxxy\./.test(html) && !/class="sp-group"/.test(html), "a query with no match says so and lists nothing");
}

// ---- booted ---------------------------------------------------------------------
const PER_MIN = 6;
const srv = await bootServer({ stores: "search-page", env: { BASE_URL: BASE, FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0", DISCOVERY_COMPUTE_PER_MIN: String(PER_MIN) } });
try {
  // A direct local connection is exempt from the search allowance, as it is on
  // /api/find; a forwarded address is an outside client and is limited.
  const page = async (path, { from } = {}) => {
    const r = await fetch(`${srv.url}${path}`, { redirect: "manual", headers: from ? { "X-Forwarded-For": from } : {} });
    return { r, html: await r.text() };
  };
  // Matched by class token: the shell adds its own head marks to the class list.
  const mainOf = (html) => html.slice(html.search(/<div class="(?:[^"]*\s)?sp-wrap(?:\s[^"]*)?">/), html.lastIndexOf("<footer"));
  const noScript = (html) => stripScripts(mainOf(html), "");
  const groupOf = (html, label) => (noScript(html).match(new RegExp(`<section class="sp-group" aria-label="${label}">[\\s\\S]*?</section>`)) || [""])[0];
  const robotsOf = (html) => (html.match(/<meta name="robots" content="([^"]*)">/) || [])[1] || "";
  const canonOf = (html) => (html.match(/<link rel="canonical" href="([^"]*)">/) || [])[1] || "";
  const wishes = async () => JSON.stringify(await (await fetch(`${srv.url}/api/wishes`)).json());

  // The bare page.
  const bare = await page(SEARCH_PATH);
  eq(bare.r.status, 200, "/search answers 200");
  ok(/<form class="sp-form" method="get" action="\/search" role="search">/.test(bare.html) && /<input id="sp-q" name="q" type="search" value=""/.test(bare.html) && /<label for="sp-q">/.test(bare.html), "the bare page is a GET form with a labeled q field");
  ok(/^index, follow/.test(robotsOf(bare.html)) && !bare.r.headers.get("x-robots-tag"), "the bare page is indexable");
  eq(canonOf(bare.html), `${BASE}/search`, "the bare page is its own canonical");
  ok(/max-age=300/.test(bare.r.headers.get("cache-control") || ""), "the bare page is cached like its sibling pages");
  ok(!/<script(?![^>]*\bsrc=)[^>]*>(?!\s*<\/script>)[\s\S]*?<\/script>/.test(mainOf(bare.html)), "the page's own markup carries no inline script");
  const examples = [...mainOf(bare.html).matchAll(/<li><a href="(\/search\?q=[^"]+)" rel="nofollow">/g)].map((m) => m[1]);
  eq(examples.length, SEARCH_EXAMPLES.length, "the bare page links its example searches, nofollow");
  for (const header of ["x-content-type-options", "referrer-policy", "strict-transport-security"]) ok(bare.r.headers.get(header), `the page carries ${header}`);
  eq((await page(`${SEARCH_PATH}?q=`)).r.headers.get("x-robots-tag"), null, "an empty q is the bare page");
  eq((await page(`${SEARCH_PATH}?q=a&q=b`)).r.headers.get("x-robots-tag"), null, "a repeated q is the bare page");

  const before = await wishes();

  // Each example finds something, and the three kinds each answer.
  for (const href of examples) {
    const { r, html } = await page(href);
    ok(r.status === 200 && /class="sp-group"/.test(noScript(html)), `the example ${decodeURIComponent(href.split("=")[1])} lists results`);
  }
  const tool = await page(`${SEARCH_PATH}?q=${encodeURIComponent("sha256 hash")}`);
  ok(/<h3><a href="\/tools\/hash">/.test(groupOf(tool.html, "Tools")), "a tool query lists the tool, linked to its page, with no script");
  ok(/<span class="sp-price">\$[0-9.]+ a call<\/span>/.test(groupOf(tool.html, "Tools")), "a tool row carries the tool's own listed price");
  const guide = await page(`${SEARCH_PATH}?q=${encodeURIComponent("charge ai crawlers")}`);
  ok(/<h3><a href="\/guides\/charge-ai-crawlers">/.test(groupOf(guide.html, "Guides")), "a guide query lists the guide, linked, with no script");
  const docs = await page(`${SEARCH_PATH}?q=${encodeURIComponent("self hosting")}`);
  ok(/<h3><a href="\/docs\/Self-Hosting">/.test(groupOf(docs.html, "Docs")), "a docs query lists the docs page, linked, with no script");
  for (const [name, res] of [["tool", tool], ["guide", guide], ["docs", docs]]) {
    const hrefs = [...noScript(res.html).matchAll(/<h3><a href="([^"]+)">/g)].map((m) => m[1]);
    const dead = [];
    for (const h of hrefs) { const lr = await fetch(`${srv.url}${h}`, { redirect: "manual" }); if (lr.status !== 200) dead.push(`${h} ${lr.status}`); await lr.arrayBuffer(); }
    ok(hrefs.length > 0 && dead.length === 0, `every result of the ${name} query answers 200${dead.length ? `: ${dead.join(", ")}` : ""}`);
    ok(!/\b\d+ (?:results?|matches|found)\b/i.test(noScript(res.html)), `the ${name} result page types no result count`);
  }

  // A result page: noindex, canonical to the bare page.
  ok(/noindex/.test(robotsOf(tool.html)) && /noindex/.test(tool.r.headers.get("x-robots-tag") || ""), "a result page is noindex in its meta tag and its header");
  eq(canonOf(tool.html), `${BASE}/search`, "a result page names the bare page as canonical");

  // A hostile query.
  const probe = `"><script>alert(1)</script><img src=x onerror=alert(2)>'`;
  const xss = await page(`${SEARCH_PATH}?q=${encodeURIComponent(probe)}`);
  eq(xss.r.status, 200, "a hostile query answers 200");
  ok(!xss.html.includes("<script>alert(1)") && !xss.html.includes("<img src=x") && !/value="[^"]*"><script/.test(xss.html), "the query is never echoed as markup");
  const escaped = "&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;&#39;";
  ok((xss.html.match(/<title>([^<]*)<\/title>/) || [])[1]?.includes("&lt;script&gt;"), "the title echoes it escaped");
  ok(new RegExp(`<h1 class="(?:[^"]*\\s)?sp-h1(?:\\s[^"]*)?">Search: ${escaped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</h1>`).test(xss.html), "the heading echoes it escaped");
  ok(xss.html.includes(`value="${escaped}"`), "the field echoes it escaped");
  const long = await page(`${SEARCH_PATH}?q=${"a".repeat(3000)}`);
  const echoed = (long.html.match(/<input id="sp-q" name="q" type="search" value="([^"]*)"/) || [])[1] || "";
  ok(long.r.status === 200 && echoed.length === SEARCH_QUERY_MAX && !long.html.includes("a".repeat(SEARCH_QUERY_MAX + 1)), `a long query is cut to ${SEARCH_QUERY_MAX} characters everywhere it is echoed`);

  // Sitemap and robots.
  for (const sm of ["/sitemap.xml", "/sitemap-pages.xml"]) {
    const locs = [...(await page(sm)).html.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    ok(locs.length > 0, `${sm} lists pages`);
    eq(locs.filter((l) => l === `${BASE}/search`).length, 0, `${sm} leaves the bare search page out`);
    eq(locs.filter((l) => l.startsWith(`${BASE}/search?`) || l.startsWith(`${BASE}/search/`)).length, 0, `${sm} holds no search result URL`);
  }
  ok(!/^Disallow: \/search/m.test((await page("/robots.txt")).html), "robots.txt leaves the result URLs open, so their noindex is read");
  ok(/href="\/search"/.test((await page("/")).html), "the site footer links the page");

  // Nothing recorded: the misses above (and a query no tool answers) left the demand board as it was.
  await page(`${SEARCH_PATH}?q=${encodeURIComponent("teleport a walrus to the moon")}`);
  eq(await wishes(), before, "a search records no wish");
  // Control: the same words sent to /api/find are a recorded miss, so the
  // board read above would have shown one.
  await (await fetch(`${srv.url}/api/find?q=${encodeURIComponent("teleport a walrus to the moon")}`)).arrayBuffer();
  ok((await wishes()) !== before, "control: the same query on /api/find does record a miss");

  // The uncached-search allowance, as an outside client.
  const from = "203.0.113.77";
  let served = 0, refused = null;
  for (let i = 0; i < PER_MIN + 3 && !refused; i++) {
    const res = await page(`${SEARCH_PATH}?q=${encodeURIComponent(`hash ${i}`)}`, { from });
    if (res.r.status === 200) served++; else refused = res;
  }
  ok(served === PER_MIN && refused && refused.r.status === 429, `an outside client is served its ${PER_MIN} searches a minute, then answered 429 (served ${served}, then ${refused?.r.status})`);
  ok(refused && refused.r.headers.get("retry-after") === "60" && /no-store/.test(refused.r.headers.get("cache-control") || ""), "the refusal carries Retry-After and is not cached");
  ok(refused && /role="status">Too many searches/.test(refused.html) && !/class="sp-group"/.test(refused.html) && /<form class="sp-form"/.test(refused.html), "the refusal is the page with a retry line and no result");
  eq((await page(SEARCH_PATH, { from })).r.status, 200, "the bare page spends no search allowance");
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
