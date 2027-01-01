#!/usr/bin/env node
// Phrase aliases (src/phrase-aliases.js) and arithmetic written in words
// (src/query-terms.js arithmeticAsk), read by /api/find and /api/route.
//
// A curated alias scores word by word on /api/route, so an alias written for
// "current bitcoin price" also lifted its tool for "current gold price", and
// one written for a coin's volatility took "jpy volatility". A phrase alias
// earns its credit only when the query writes the whole phrase: its words
// next to each other, in any order, function words set aside.
//   - the rule, word by word;
//   - the table: every slug is a catalog tool, every phrase two words or more
//     and not already one of the tool's aliases;
//   - /api/route and /api/find over the kits: the phrases pick their tool, a
//     query holding one word of a phrase scores that tool exactly as a slug
//     substring does, and an outside seller's row of the same slug takes no
//     phrase credit;
//   - "5 plus 7" is the calculator's on both; "plus" outside an expression
//     stays the word of the tool named for it.
// Offline: routeQuery and findTools over kits and a seeded seller cache.
//
//   node scripts/test-phrase-aliases.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serverSource } from "./lib/server-source.js";
import { oursMs } from "./lib/ours-clock.js";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { SKILL_PACKS } = await import("../src/skills.js");
const { EXEC_TIERS } = await import("../src/tools/route-execute.js");
const { routeQuery, _cacheForTests } = await import("../src/x402-index.js");
const { findTools } = await import("../src/find.js");
const { PHRASE_ALIASES, PHRASE_SKIP, phraseAliasHits, BOUNDED_PHRASE_ALIASES, PHRASE_BOUNDS, READ_PAGE_PHRASES, boundedPhraseNames } = await import("../src/phrase-aliases.js");
const { arithmeticAsk } = await import("../src/query-terms.js");
const { KIT: KIT1 } = await import("../src/tools/kit.js");
const { KIT2 } = await import("../src/tools/kit2.js");
const { CRYPTO_TOOLS } = await import("../src/tools/crypto-kit.js");
const { CRYPTO_MARKETS_TOOLS } = await import("../src/tools/crypto-markets-kit.js");
const { ALCHEMY_DATA_TOOLS } = await import("../src/tools/alchemy-data-kit.js");
const { CHAIN_TOOLS } = await import("../src/tools/chain-kit.js");
const { HOLIDAY_TOOLS } = await import("../src/tools/holidays-kit.js");
const { DATA_TOOLS } = await import("../src/tools/data-kit.js");
const finMath = await import("../src/tools/finance-math-kit.js");
const weatherCalc = await import("../src/tools/weather-calc-kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const kitOf = (mod) => Object.values(mod).filter((v) => Array.isArray(v) && v.length && v.every((t) => t && typeof t.slug === "string" && typeof t.route === "string")).flat();

// A tool named for a tier, as the live catalog holds one: the word "plus" is its own.
const TIER = { route: "POST /api/route-execute-plus", slug: "route-execute-plus", name: "Route and execute (plus)", category: "x402", price: "$0.05", description: "Resolve a task to a tool and run it, plus tier.", tags: ["sor", "router"], discovery: { input: { task: "x" } }, handler: async () => ({}) };
const TOOLS = [...KIT1, ...KIT2, ...CRYPTO_TOOLS, ...CRYPTO_MARKETS_TOOLS, ...ALCHEMY_DATA_TOOLS, ...CHAIN_TOOLS, ...HOLIDAY_TOOLS, DATA_TOOLS.find((t) => t.slug === "public-holidays"), ...kitOf(finMath), ...kitOf(weatherCalc), TIER];
const catalog = {};
for (const t of TOOLS) catalog[t.route] = t;
const has = (slug) => TOOLS.some((t) => t.slug === slug);
const cache = _cacheForTests();
cache.clear();
const CTX = { baseUrl: "https://agent402.tools", catalog, prices: {}, network: "base", toolCount: Object.keys(catalog).length, walletName: "w" };
const route = (q, include = "local") => routeQuery({ query: q, top: 25, include, ...CTX }).results;
const slugPart = (r) => r?.why?.matchedOn?.slug ?? r?.matchedOn?.slug ?? null;
const find = (q) => findTools(catalog, q, { k: 5 });

// ---- the rule ----
const hit = (q, slug) => { const h = phraseAliasHits(q); return h ? [...(h.get(slug) || [])].sort().join(" ") : ""; };
for (const [q, slug, words] of [
  ["current bitcoin price", "crypto-price", "bitcoin current price"],
  ["Current BTC price?", "crypto-price", "btc current price"],
  ["what is the current price of bitcoin", "crypto-price", "bitcoin current price"],
  ["price of bitcoin, current", "crypto-price", "bitcoin current price"],
  ["current eth price in usd", "crypto-price", "current eth price"],
  ["bitcoin volatility", "crypto-history", "bitcoin volatility"],
  ["volatility of bitcoin", "crypto-history", "bitcoin volatility"],
  ["bitcoin volatility last 90 days", "crypto-history", "bitcoin volatility"],
  ["what was the ethereum volatility", "crypto-history", "ethereum volatility"],
  ["decode a base64 encoded string", "base64", "base64 decode encoded string"],
  ["decode the base64-encoded string scanned from a qr code", "base64", "base64 decode encoded string"],
  ["base64 encoded string to decode", "base64", "base64 decode encoded string"],
  ["single-use join codes", "password", "codes join"],
  ["generate join codes for a lobby", "password", "codes join"],
  ["nyse holiday calendar", "market-calendar", "calendar holiday nyse"],
  ["the trading holiday calendar for 2027", "market-calendar", "calendar holiday trading"],
  ["stock market holiday calendar", "market-calendar", "calendar holiday market"],
  ["crypto market summary", "crypto-global", "crypto market summary"],
  ["summary of the crypto market", "crypto-global", "crypto market summary"],
  ["crypto market overview", "crypto-global", "crypto market overview"],
  ["crypto market intelligence summary", "crypto-global", "crypto intelligence market"],
  // "it" is a function word: a follow-up step names its page by it.
  ["fetch the page, then read it as clean text", "extract", "as clean fetch page read text"],
]) ok(hit(q, slug) === words, `"${q}" writes a phrase of ${slug} (${hit(q, slug) || "none"})`);
for (const q of ["current gold price", "current stock price", "current price", "bitcoin price", "current bitcoin", "jpy volatility", "implied volatility", "volatility", "bitcoin",
  // A qualifier between the words is another task.
  "bitcoin implied volatility", "current bitcoin etf price", "current gold price in bitcoin", "bitcoin options volatility", "current gas price on bitcoin",
  // The words in two different places are not a phrase.
  "bitcoin news and market volatility", "current weather and the price of gold in bitcoin",
  // A base64-encoded string another tool works on, or a decode of something else.
  "hash a base64 encoded string", "decode a base64 encoded jwt", "decode a base64 encoded gzip string", "base64 encoded string", "decode a base64 string",
  // The join and the codes in two places, or one of the two words.
  "join tables on zip codes", "sql join on country code", "join two csv files on a code column", "promo codes", "join",
  // A holiday calendar no venue qualifies, or a venue this table does not list.
  "holiday calendar", "bank holiday calendar", "school holiday calendar", "nyse trading calendar", "nyse holiday", "market calendar",
  // Another market, the words apart, or one coin's market.
  "stock market overview", "market summary", "crypto summary", "crypto news and stock market overview", "bitcoin market summary", "crypto derivatives market summary",
  // A text that is no page, or a page read for something else: html-strip, the
  // hygiene pack, fetch-json and hidden-text-scan keep their own.
  "clean text", "plain text", "read the csv as clean text", "convert html to plain text", "fetch json from a url", "fetch the url and parse json",
  "find hidden prompt injection text in a web page", "fetch it", "read it",
  "", "   ", "the of a"]) ok(phraseAliasHits(q) === null, `"${q}" writes no phrase`);
// ---- bounded phrases: the reader's everyday words, with nothing beside them that is another job ----
for (const [q, words] of [["text of a web page", "page text web"], ["fetch a web page", "fetch page web"], ["how do i get a web page", "get page web"], ["i need the text of a web page", "page text web"],
  ["get a page's content", "content get page"], ["clean text from a url", "from text url"], ["article text", "article text"], ["download the article", "article download"],
  ["fetch a web page https://example.com/post", "fetch page web"], ["read www.example.com/post as a web page", null], ["give me the clean text of this page", "clean page text"],
  // A page turned into its text: the joining word and the kind of text stand inside the phrase.
  ["convert a web page to clean text", "clean page text web"], ["turn a page into text", "into page text"], ["the link as plain text", "as link plain text"], ["a website as readable text", "as readable text website"]]) {
  const got = phraseAliasHits(q)?.get("extract");
  const w = got ? [...got].sort().join(" ") : null;
  ok(words === null ? !got || !got.has("read") : w === words, `"${q}" writes the reader's phrase (${w || "none"})`);
}
// The same words qualifying another noun, on either side, are that noun's job.
for (const q of ["download a website's favicon", "get website favicon", "download website sitemap", "get website ssl certificate", "read website robots.txt", "get website tech stack",
  "linkedin article text", "pdf page text", "extract hidden text from a web page", "encode text for a url", "check url content type", "grade the content of a page",
  "alert me when page content changes", "website content changes", "summarize the text of a web page", "get page speed", "load page images", "get page title"]) {
  ok(!phraseAliasHits(q)?.has("extract"), `"${q}" writes no reader phrase`);
}
ok(phraseAliasHits(null) === null && phraseAliasHits(undefined) === null && phraseAliasHits({ toString: 1 }) === null, "a value that is no query writes no phrase");
{
  const t0 = oursMs();
  for (const s of ["current ".repeat(600), "bitcoin price ".repeat(300), "volatility of ".repeat(300) + "bitcoin", "current bitcoin ".repeat(200) + "price"]) phraseAliasHits(s);
  ok(oursMs() - t0 < 50, "hostile repeats are read in bounded time");
}

// ---- the table ----
ok(Object.keys(PHRASE_ALIASES).length >= 2, `the table lists ${Object.keys(PHRASE_ALIASES).length} tools`);
// The rows these cases cover, as they stand; a new phrase here adds its own case and its neighbors' controls.
const CASED_HERE = { "crypto-price": ["current-bitcoin-price", "current-btc-price", "current-ethereum-price", "current-eth-price"], "crypto-history": ["bitcoin-volatility", "btc-volatility", "ethereum-volatility", "eth-volatility"], "base64": ["decode-base64-encoded-string"],
  "password": ["join-codes"],
  "crypto-global": ["crypto-market-summary", "crypto-market-overview", "crypto-market-intelligence"],
  "market-calendar": ["market-holiday-calendar", "exchange-holiday-calendar", "trading-holiday-calendar", "nyse-holiday-calendar", "lse-holiday-calendar", "xetra-holiday-calendar", "jpx-holiday-calendar", "hkex-holiday-calendar"] };
ok(Object.entries(CASED_HERE).every(([slug, ps]) => ps.every((p) => PHRASE_ALIASES[slug]?.includes(p))), "the table holds the phrases these cases cover");
// Every other phrase is a row of the search-quality corpus: some case there whose
// answers name the phrase's tool writes the phrase whole, so a phrase with no case
// fails here, and the corpus's other cases (scripts/test-find-quality.js, with
// its per-area floors) are its neighbors' controls.
{
  const corpus = JSON.parse(readFileSync(join(ROOT, "scripts", "fixtures", "find-quality-corpus.json"), "utf8"));
  const cases = Object.values(corpus.areas || {}).flat();
  for (const [slug, phrases] of Object.entries(PHRASE_ALIASES)) {
    for (const p of phrases) {
      if (CASED_HERE[slug]?.includes(p)) continue;
      const words = p.split("-");
      const hit = cases.find(([q, slugs]) => slugs.includes(slug) && words.every((w) => phraseAliasHits(q)?.get(slug)?.has(w)));
      ok(!!hit, `${slug}: "${p}" has its case in the search-quality corpus${hit ? ` ("${hit[0]}")` : ""}`);
    }
  }
}
// Every tool the kits define, and every skill pack as its catalog slug.
const ALL = new Map(TOOLS.map((t) => [t.slug, t]));
for (const f of readdirSync(join(ROOT, "src", "tools")).filter((f) => f.endsWith(".js") && !f.endsWith("-worker.js")).sort()) {
  const m = await import(pathToFileURL(join(ROOT, "src", "tools", f)).href);
  for (const v of Object.values(m)) if (Array.isArray(v)) for (const t of v) if (t && typeof t === "object" && typeof t.route === "string" && typeof t.slug === "string" && !ALL.has(t.slug)) ALL.set(t.slug, t);
}
for (const p of SKILL_PACKS) if (!ALL.has(`skill-${p.slug}`)) ALL.set(`skill-${p.slug}`, { slug: `skill-${p.slug}`, aliases: [] });
// A few tools are written in src/server.js itself (extract): read from its source.
{
  const serverSrc = serverSource(ROOT);
  for (const slug of Object.keys(PHRASE_ALIASES)) if (!ALL.has(slug) && serverSrc.includes(`slug: "${slug}",`)) ALL.set(slug, { slug, aliases: [] });
}
// The route-and-execute tiers are built by a factory the server wires.
for (const t of EXEC_TIERS) if (!ALL.has(t.slug)) ALL.set(t.slug, { slug: t.slug, aliases: [] });
for (const [slug, phrases] of Object.entries(PHRASE_ALIASES)) {
  const tool = ALL.get(slug);
  ok(!!tool, `${slug} is a catalog tool`);
  for (const p of phrases) {
    const words = p.split("-");
    ok(/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(p) && words.length >= 2 && !words.some((w) => PHRASE_SKIP.has(w)), `${slug}: "${p}" is two words or more, none a function word`);
    ok(!(tool?.aliases || []).includes(p), `${slug}: "${p}" is not also a word-by-word alias`);
  }
}
ok(has("password") && has("market-calendar") && has("public-holidays") && has("bank-holidays") && has("base64") && has("qr") && has("hash") && has("jwt-decode") && has("crypto-price") && has("crypto-history") && has("bond-price") && has("token-price") && has("business-days") && has("calc") && has("sun-times") && has("sharpe-ratio"), "the kits hold the tools and the neighbors these cases name");

// Every bounded phrase, generated: it counts written alone, after a fetching
// verb or a request, and before "as markdown"; it does not count with a noun
// qualifying it after its window, nor (a phrase that opens on its noun) before it.
ok(Object.keys(BOUNDED_PHRASE_ALIASES).every((slug) => ALL.has(slug)) && READ_PAGE_PHRASES.length >= 40, `the bounded table names catalog tools (${READ_PAGE_PHRASES.length} reader phrases)`);
// A page is never a bound: "website" beside "get website" would let the page qualify itself.
ok(!["web", "page", "webpage", "website", "article", "url", "link", "site"].some((w) => PHRASE_BOUNDS.has(w)), "no page noun is a bound word");
for (const [slug, phrases] of Object.entries(BOUNDED_PHRASE_ALIASES)) {
  for (const p of phrases) {
    const words = p.split("-"), text = words.join(" ");
    const has = (q) => words.every((w) => phraseAliasHits(q)?.get(slug)?.has(w));
    ok(/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(p) && !words.some((w) => PHRASE_SKIP.has(w)), `${slug}: bounded "${p}" is two words or more, none a function word`);
    ok(!(PHRASE_ALIASES[slug] || []).includes(p) || ["fetch-web-page", "fetch-webpage"].includes(p), `${slug}: bounded "${p}" is not also a plain phrase (the two plain reader rows excepted)`);
    const opensOnVerb = /^(?:fetch|get|read|open|download|grab|load|retrieve)-/.test(p);
    ok(has(text) && has(`please ${text}`) && has(`${text} as markdown`) && has(`i need ${text} https://example.com/a`), `${slug}: "${p}" counts alone, after a request and before "as markdown"`);
    // The two plain reader rows count anywhere, as every plain phrase does ("fetch the web page at this link").
    const plain = (PHRASE_ALIASES[slug] || []).includes(p);
    ok(plain || (!has(`${text} favicon`) && !has(`${text} changes`) && !has(`${text} sitemap`)), `${slug}: "${p}" does not count with a noun after it${plain ? " (also a plain phrase: counts anywhere)" : ""}`);
    ok(opensOnVerb ? has(`how to ${text}`) && has(`agent should ${text}`) : !has(`pdf ${text}`) && !has(`hidden ${text}`), `${slug}: "${p}" ${opensOnVerb ? "opens on its verb whatever precedes it" : "does not count with a noun before it"}`);
  }
}

// A bounded phrase that is the whole ask names its tool; any other word leaves the ask to its words.
for (const q of ["fetch a page", "grab a page", "load a page", "get a page", "open a page", "read the page", "download a page", "retrieve a page", "fetch page", "how to fetch a page",
  "how can i get a page", "please fetch the page https://example.com/a", "fetch the page, then read it as clean text", "page text", "article text", "text of a web page", "get a web page"]) {
  ok(boundedPhraseNames(q) === "extract", `"${q}" asks for extract whole`);
}
for (const q of ["get page speed", "page speed", "load time of a page", "page change", "watch a page for changes", "page images", "get images from a page", "pdf page", "fetch json",
  "fetch json from an api", "next page of results", "get the next page of results", "landing page", "build a landing page", "fetch an a2a agent card", "load a page in a browser",
  "open a page in a headless browser", "render a page", "get page title", "fetch a page and summarize it",
  // The phrase stands (bounded) but the ask holds another job's word.
  "fetch the page then summarize it", "fetch a page then take a screenshot", "", "page", "fetch", null, undefined, { toString: 1 }]) {
  ok(boundedPhraseNames(q) === null, `${JSON.stringify(q) ?? String(q)} asks for no tool whole`);
}
{
  const t0 = oursMs();
  for (const s of ["fetch page ".repeat(300), "fetch ".repeat(600) + "page", "page text ".repeat(200) + "favicon"]) boundedPhraseNames(s);
  ok(oursMs() - t0 < 50, "a whole ask is read in bounded time on hostile repeats");
}
// ---- /api/route ----
for (const [q, want] of [["current bitcoin price", "crypto-price"], ["what is the current price of bitcoin", "crypto-price"], ["current eth price", "crypto-price"],
  ["bitcoin volatility last 90 days", "crypto-history"], ["bitcoin volatility", "crypto-history"], ["volatility of ethereum", "crypto-history"],
  // One query per listed phrase, so a phrase taken off the table fails here.
  ["current btc price", "crypto-price"], ["current ethereum price", "crypto-price"], ["btc volatility", "crypto-history"], ["eth volatility last 30 days", "crypto-history"],
  ["decode a base64 encoded string scanned from a qr code", "base64"],
  ["single-use join codes", "password"],
  ["market holiday calendar", "market-calendar"], ["exchange holiday calendar", "market-calendar"], ["trading holiday calendar 2027", "market-calendar"], ["nyse holiday calendar", "market-calendar"],
  ["lse holiday calendar", "market-calendar"], ["xetra holiday calendar", "market-calendar"], ["jpx holiday calendar", "market-calendar"], ["hkex holiday calendar 2027", "market-calendar"]]) {
  const r = route(q);
  ok(r[0]?.slug === want, `route "${q}" picks ${want} (${r.slice(0, 4).map((x) => `${x.slug}:${x.score}`).join(", ")})`);
}
{
  // Each word of the phrase scores once, at the weight of a covered name.
  const r = route("current bitcoin price").find((x) => x.slug === "crypto-price");
  ok(slugPart(r) === 30, `the three words of the phrase score 10 each on crypto-price, never more (${slugPart(r)})`);
}
// One word of a phrase earns that tool nothing beyond what its slug earns.
for (const [q, slug, want] of [["current gold price", "crypto-price", 4], ["current stock price", "crypto-price", 4], ["current price", "crypto-price", 4], ["bond price", "crypto-price", 4],
  ["jpy volatility", "crypto-history", 0], ["implied volatility", "crypto-history", 0], ["bitcoin implied volatility", "crypto-history", 0], ["current bitcoin etf price", "crypto-price", 4]]) {
  const row = route(q).find((x) => x.slug === slug);
  ok((slugPart(row) ?? 0) === want, `route "${q}": ${slug} takes ${want} for its slug and nothing for a phrase (${slugPart(row) ?? "not ranked"})`);
}
for (const [q, want] of [["bond price", "bond-price"], ["token price", "token-price"], ["token price history", "token-price-history"], ["business days", "business-days"], ["sharpe ratio", "sharpe-ratio"], ["bitcoin price", "crypto-price"]]) {
  ok(route(q)[0]?.slug === want, `CONTROL route "${q}" picks ${want} (${route(q).slice(0, 3).map((x) => x.slug).join(", ")})`);
}
ok(route("current gold price")[0]?.slug !== "crypto-price" && route("jpy volatility")[0]?.slug !== "crypto-history" && route("implied volatility")[0]?.slug !== "crypto-history", "a neighbor's query is not the phrase's tool's");
// An outside seller's row with the same slug is not this catalog's tool.
{
  const origin = "https://coins.example";
  cache.set(origin, { manifest: { name: "s", homepage: origin }, tools: [{ seller: origin, method: "GET", route: "/api/crypto-price", slug: "crypto-price", name: "Crypto price", description: "A coin price.", category: "data", tags: [], price: 0.001, networks: ["eip155:8453"] }], fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
  const rows = routeQuery({ query: "current bitcoin price", top: 25, include: "all", ...CTX }).results.filter((x) => (x.sellerProvided?.slug ?? x.slug) === "crypto-price");
  const ours = rows.find((x) => x.seller !== origin), theirs = rows.find((x) => x.seller === origin);
  ok(ours && theirs && slugPart(ours) === 30 && slugPart(theirs) === 4, `the phrase scores this catalog's tool (${slugPart(ours)}) and not an outside row of the same slug (${slugPart(theirs)})`);
  cache.clear();
}

// A whole reader ask names the extractor on /api/route by the rule /api/find reads
// (boundedPhraseNames): over a catalog with the extractor and the page-speed
// tool as the server defines them ("page load" is page-speed's plain phrase), the
// bare ask goes to the extractor and the speed asks stay page-speed's, on a fresh
// query and on a memo hit; an outside row with the extractor's slug is not lifted.
{
  const EXTRACT = { route: "POST /api/extract", slug: "extract", name: "Extract article", category: "web", price: "$0.001", description: "Extract the main article content from any public URL as clean markdown.", tags: ["scraping", "markdown", "content-extraction"], aliases: ["reader-mode", "readable-text", "page-to-markdown", "web-page-to-markdown"], discovery: { input: { url: "https://example.com" } }, handler: async () => ({}) };
  const SPEED = { route: "GET /api/page-speed", slug: "page-speed", name: "Page speed", category: "web", price: "$0.002", description: "Time a page load: time to first byte, total load time and size.", tags: ["performance", "page", "speed"], discovery: { input: { url: "https://example.com" } }, handler: async () => ({}) };
  const cat = { ...catalog, [EXTRACT.route]: EXTRACT, [SPEED.route]: SPEED };
  const ctx = { ...CTX, catalog: cat, toolCount: Object.keys(cat).length };
  const top = (q, include = "local") => routeQuery({ query: q, top: 25, include, ...ctx }).results.map((x) => x.sellerProvided?.slug ?? x.slug);
  for (const q of ["load a page", "fetch a page", "grab a page", "get a page", "open a page", "load a page"]) {
    const r = top(q);
    ok(r[0] === "extract", `route "${q}" -> extract first, as /api/find ranks it (${r.slice(0, 3).join(", ")})`);
  }
  for (const q of ["page load time", "how fast does a page load", "page speed", "load time of a page", "get page speed"]) {
    const r = top(q);
    ok(r[0] === "page-speed", `CONTROL route "${q}" -> page-speed (${r.slice(0, 3).join(", ")})`);
  }
  const origin = "https://reader.example";
  cache.set(origin, { manifest: { name: "s", homepage: origin }, tools: [{ seller: origin, method: "POST", route: "/api/extract", slug: "extract", name: "Extract", description: "Read a page.", category: "web", tags: [], price: 0.0001, networks: ["eip155:8453"] }], fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
  const rows = routeQuery({ query: "load a page", top: 25, include: "all", ...ctx }).results;
  ok(rows[0]?.slug === "extract" && rows[0]?.seller !== origin, `route "load a page" names this host's extractor, not an outside row of its slug (${rows[0]?.seller})`);
  cache.clear();
  // Outside rows only: one named for the words leads, and the outside row with the extractor's slug is not lifted over it.
  cache.set(origin, { manifest: { name: "s", homepage: origin }, tools: [
    { seller: origin, method: "POST", route: "/api/extract", slug: "extract", name: "Extract", description: "Read a page.", category: "web", tags: [], price: 0.0001, networks: ["eip155:8453"] },
    { seller: origin, method: "GET", route: "/api/timer", slug: "timer", name: "Page load", description: "Time a page load.", category: "web", tags: [], price: 0.0001, networks: ["eip155:8453"] }], fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
  const outside = routeQuery({ query: "load a page", top: 25, include: "external", ...ctx }).results;
  ok(outside.length === 2 && (outside[0]?.sellerProvided?.slug ?? outside[0]?.slug) !== "extract", `route "load a page" over outside rows lifts no row by the extractor's slug (${outside.map((x) => x.sellerProvided?.slug ?? x.slug).join(", ")})`);
  cache.clear();
  // On include=all the extractor goes first among this host's rows only, and
  // never above an outside row that outranks it.
  const label = (rows) => rows.map((x) => `${x.seller === origin ? "outside" : "local"}:${x.sellerProvided?.slug ?? x.slug}:${x.score}`).join(", ");
  const outsideRow = (slug, name, description, tags = []) => ({ seller: origin, method: "POST", route: `/api/${slug}`, slug, name, description, category: "web", tags, price: 0.0001, networks: ["eip155:8453"] });
  const seed = (...tools) => { cache.clear(); cache.set(origin, { manifest: { name: "s", homepage: origin }, tools, fetchedAt: Date.now(), error: null, history: [1, 1, 1, 1, 1] }); };
  const routeAll = (q, c = ctx) => routeQuery({ query: q, top: 25, include: "all", ...c }).results;
  {
    // An outside row that outranks every local row keeps the lead.
    seed(outsideRow("fetch-web-page", "Fetch web page", "Fetch a web page and return its page text and content.", ["fetch", "web", "page", "text"]));
    const q = "fetch a web page", all = routeAll(q);
    const ext = all.find((x) => x.seller !== origin && x.slug === "extract");
    ok(boundedPhraseNames(q) === "extract" && all[0]?.seller === origin && all[0].score > ext?.score, `route "${q}" include=all keeps the higher-scoring outside row first (${label(all.slice(0, 3))})`);
    ok(all.find((x) => x.seller !== origin)?.slug === "extract", `route "${q}" include=all still puts the extractor first among this host's rows (${label(all.slice(0, 3))})`);
  }
  {
    // An outside row between a higher local row and the extractor: the
    // extractor passes the local row only, so the outside row now leads it.
    const FWP = { route: "POST /api/fetch-web-page", slug: "fetch-web-page", name: "Fetch web page", category: "web", price: "$0.001", description: "Fetch a web page and return its page text and content.", tags: ["fetch", "web", "page", "text"], discovery: { input: { url: "https://example.com" } }, handler: async () => ({}) };
    const cat3 = { ...cat, [FWP.route]: FWP };
    const ctx3 = { ...ctx, catalog: cat3, toolCount: Object.keys(cat3).length };
    seed(outsideRow("web-page", "Fetch page", "Fetch a page."));
    const q = "fetch a web page", all = routeAll(q, ctx3);
    const s = (slug, mine) => all.find((x) => (x.seller !== origin) === mine && (x.sellerProvided?.slug ?? x.slug) === slug)?.score;
    const outIdx = all.findIndex((x) => x.seller === origin);
    ok(s("fetch-web-page", true) > s("web-page", false) && s("web-page", false) > s("extract", true), `fixture: a local row outranks the outside row, which outranks the extractor (${label(all.slice(0, 4))})`);
    ok(outIdx === 0 && all[1]?.slug === "extract" && all[1]?.seller !== origin && all[2]?.slug === "fetch-web-page", `route "${q}" include=all lifts the extractor over this host's row and never over the outside row that outranks it (${label(all.slice(0, 4))})`);
  }
  // Control: an outside row the extractor outranks stays under it, and the
  // extractor still leads the local rows it is lifted over.
  seed(outsideRow("page-meta", "Page meta", "A page's title."));
  for (const q of ["load a page", "fetch a page"]) {
    const all = routeAll(q);
    const theirs = all.findIndex((x) => x.seller === origin);
    ok(all[0]?.slug === "extract" && all[0]?.seller !== origin && theirs > 0, `CONTROL route "${q}" include=all: the extractor leads an outside row it outranks (${label(all.slice(0, 4))})`);
  }
  {
    const all = routeAll("load a page");
    ok(all.findIndex((x) => x.slug === "page-speed") > 0 && all.find((x) => x.slug === "page-speed").score > all[0].score, `CONTROL route "load a page" include=all: the extractor passes a higher-scoring local row (${label(all.slice(0, 3))})`);
  }
  cache.clear();
}

// /api/find's answer leads this host's rows (searchLead) when the row holding
// the lead is not one /api/find ranks near the task, below every outside row
// that outranks it.
{
  const { searchLeadOf } = await import("../src/search-counts.js");
  const origin = "https://fx.example", out = (slug, name, description) => ({ seller: origin, method: "POST", route: `/api/${slug}`, slug, name, description, category: "data", tags: [], price: 0.0001, networks: ["eip155:8453"] });
  const row = (slug, name, description, tags) => ({ route: `GET /api/${slug}`, slug, name, category: "data", price: "$0.001", description, tags, discovery: { input: {} }, handler: async () => ({}) });
  const defs = [row("audio-convert", "Convert audio", "Convert an audio file to another format.", ["convert"]), row("srt-convert", "Convert subtitles", "Convert subtitles.", ["convert"]), row("fx-rate", "Currency exchange rate", "Live currency conversion, convert USD and EUR.", ["forex"]), row("weather-now", "Weather", "Weather now.", ["weather"])];
  const cat = Object.fromEntries(defs.map((t) => [t.route, t]));
  cache.clear();
  cache.set(origin, { manifest: { name: "s", homepage: origin }, tools: [out("usd-convert", "Convert USD to EUR", "Convert usd to eur."), out("eur", "EUR", "Dollars.")], fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
  const run = (searchLead, include = "all", query = "convert usd to eur") => routeQuery({ query, top: 25, include, ...CTX, catalog: cat, toolCount: defs.length, searchLead });
  const names = (r) => r.results.map((x) => `${x.seller === origin ? "out" : "own"}:${x.sellerProvided?.slug ?? x.slug}`);
  const outside = (r) => r.results.map((x, i) => (x.seller === origin ? `${i}:${x.sellerProvided?.slug ?? x.slug}:${x.score}` : null)).filter(Boolean).join();
  const own = (r) => names(r).filter((n) => n.startsWith("own:"));
  const plain = run(null), led = run({ slug: "fx-rate", near: ["fx-rate"] });
  ok(own(plain)[0] === "own:audio-convert" && own(led)[0] === "own:fx-rate", `route: the tool /api/find answers with leads this host's rows (${names(plain)} -> ${names(led)})`);
  // No outside row ends below a row of ours that scored lower than it, and none
  // ends lower than it was.
  const unfair = (r) => r.results.some((x, i) => x.seller === origin && r.results.slice(0, i).some((o) => o.seller !== origin && o.score < x.score));
  const places = (r) => r.results.map((x, i) => (x.seller === origin ? i : -1)).filter((i) => i >= 0);
  const noneLower = (a, b) => places(a).length === places(b).length && places(b).every((p, i) => p <= places(a)[i]);
  ok(places(plain).length === 2 && !unfair(led) && noneLower(plain, led), `no outside row loses a place (${outside(plain)} -> ${outside(led)})`);
  ok(/^our own rows are not in score order here: .* no outside row lost a place to it$/.test(led.neutrality.ownRows || "") && !("ownRows" in plain.neutrality), "an answer whose own rows were moved says so, and no other does");
  ok([...names(plain)].sort().join() === [...names(led)].sort().join(), "no row is added or dropped");
  ok(names(run({ slug: "fx-rate", near: ["fx-rate", "audio-convert"] })).join() === names(plain).join(), "a lead /api/find also ranks near the task keeps its place");
  ok(names(run({ slug: "fx-rate", near: ["fx-rate"] }, "external")).join() === names(run(null, "external")).join(), "include=external is untouched");
  const meant = run({ slug: "weather-now", near: ["weather-now"] });
  ok(names(meant).join() === names(plain).join() && !("ownRows" in meant.neutrality), `a tool found by meaning alone scored nothing, so beside outside rows nothing moves (${names(meant)})`);
  const meantLocal = run({ slug: "weather-now", near: ["weather-now"] }, "local"), plainLocal = run(null, "local");
  ok(plainLocal.matched > 0 && names(meantLocal).join() === names(plainLocal).join(), `nor beside rows of ours alone (${names(meantLocal)})`);
  for (const inc of ["all", "local"]) {
    const none = run(null, inc, "zqxv"), only = run({ slug: "weather-now", near: ["weather-now"] }, inc, "zqxv");
    ok(none.count === 0 && names(only).join() === "own:weather-now" && only.results[0].score === 0 && only.matched === 1 && only.count === 1 && !("ownRows" in only.neutrality), `include=${inc}: when no row matched at all it is the answer, at score 0 (${names(only)})`);
  }
  ok(run({ slug: "weather-now", near: ["weather-now"] }, "external", "zqxv").count === 0, "include=external stays empty: the tool is ours");
  {
    const d = run({ slug: "weather-now", near: ["weather-now"] }, "all", "dollars");
    ok(names(d).join() === "out:eur", `one outside row that matched is enough to keep it out (${names(d)})`);
  }
  ok(names(run({ slug: "no-such-tool", near: ["no-such-tool"] })).join() === names(plain).join(), "a slug this host does not list changes nothing");
  {
    // The case the rule is for: a row of ours leads on score, outside rows come
    // next, and the tool that does the task scored lowest.
    const d2 = [row("convert-usd-to-eur-audio", "Convert USD to EUR audio", "Convert usd to eur audio", ["convert"]), row("fx-rate", "Currency exchange rate", "Live currency rates for USD and EUR.", ["forex"])];
    cache.set(origin, { manifest: { name: "s", homepage: origin }, tools: [out("usd-eur", "USD EUR", "Usd eur"), out("eur", "EUR", "Dollars")], fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
    const r = routeQuery({ query: "convert usd to eur", top: 25, include: "all", ...CTX, catalog: Object.fromEntries(d2.map((t) => [t.route, t])), toolCount: 2, searchLead: { slug: "fx-rate", near: ["fx-rate"] } });
    ok(names(r).join() === "out:usd-eur,out:eur,own:fx-rate,own:convert-usd-to-eur-audio" && !unfair(r), `our lead tool goes first of ours and below every outside row that outranked it (${r.results.map((x) => x.score).join()})`);
  }
  {
    // The rule over many mixes of rows, leads and both ways a row of ours is
    // moved (a search lead, a bounded phrase). Sellers hold one row each, so the
    // per-seller cap moves nothing.
    let seed = 7; const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
    const W = ["convert", "usd", "eur", "load", "page", "web", "fetch", "rate"], text = () => Array.from({ length: 1 + rnd(4) }, () => W[rnd(W.length)]).join(" ");
    let bad = 0, moved = 0, mixed = 0, lost = 0;
    for (let n = 0; n < 400; n++) {
      const mine = [...new Set([...Array.from({ length: 1 + rnd(5) }, () => text().replace(/ /g, "-")), "extract", "fx-rate"])].map((s) => row(s, text(), text(), [W[rnd(W.length)]]));
      cache.clear();
      const os = Array.from({ length: 1 + rnd(8) }, (_, i) => `https://s${i}.example`);
      for (const o of os) { const s = text(); cache.set(o, { manifest: { name: "s", homepage: o }, tools: [{ ...out(s.replace(/ /g, "-"), text(), text()), seller: o }], fetchedAt: Date.now(), error: null, history: [1, 1, 1] }); }
      const lead = mine[rnd(mine.length)].slug, theirs = (x) => os.includes(x.seller);
      const ask = (searchLead) => routeQuery({ query: ["convert usd to eur", "load a page", "web page rate"][n % 3], top: 50, include: "all", ...CTX, catalog: Object.fromEntries(mine.map((t) => [t.route, t])), toolCount: mine.length, searchLead });
      const before = ask(null), r = ask({ slug: lead, near: [lead] });
      if (r.neutrality.ownRows) moved++;
      if (r.results.some(theirs)) mixed++;
      if (r.results.some((x, i) => theirs(x) && r.results.slice(0, i).some((o) => !theirs(o) && o.score < x.score))) bad++;
      if (before.results.some((x, i) => theirs(x) && r.results.findIndex((y) => y.seller === x.seller && y.route === x.route) > i)) lost++;
    }
    ok(bad === 0 && lost === 0 && moved > 100 && mixed > 300, `no outside row ever ends below a row of ours that scored lower than it (${bad} of 400 mixes; ${lost} lost a place; ${moved} moved our rows, ${mixed} held outside rows)`);
  }
  {
    // The judge's extra pass over this host's rows cannot see the outside rows,
    // so it is never given the lead: else a tool that matched no word could be
    // offered beside outside rows that did match.
    const { serverSource } = await import("./lib/server-source.js");
    ok(/const localRoute = \(await computeRoute\(q, 50, "local", net, null, meter\)\)\.results/.test(serverSource()), "the judge's own-rows pass is given no search lead");
  }
  const hit = { results: [{ slug: "fx-rate", score: 9 }, { slug: "b", score: 4 }] };
  ok(searchLeadOf(hit)?.near.join() === "fx-rate,b" && searchLeadOf({ ...hit, rarestTermCovered: false }) === null && searchLeadOf({ ...hit, plan: { steps: [{ match: "strong" }] } }) === null && searchLeadOf({ results: [] }) === null && searchLeadOf(null) === null, "a miss, a task of several steps and an empty answer name no lead");
  const tied = (n) => ({ results: ["a", "b", "c", "d", "e"].map((slug, i) => ({ slug, score: i < n ? 17 : 9 })) });
  ok(searchLeadOf(tied(5)) === null && searchLeadOf(tied(4))?.slug === "a", "near tools that all tie name no lead");
  cache.clear();
}

// ---- /api/find ----
for (const [q, want] of [["current bitcoin price", "crypto-price"], ["current ethereum price", "crypto-price"], ["bitcoin volatility last 90 days", "crypto-history"], ["bitcoin volatility", "crypto-history"], ["volatility of bitcoin", "crypto-history"]]) {
  const r = find(q);
  ok(r.results[0]?.slug === want && r.rarestTermCovered !== false, `find "${q}" picks ${want}, read as served (${r.results.slice(0, 3).map((x) => x.slug).join(", ")}; rarest ${r.rarestTerm} covered ${r.rarestTermCovered})`);
}
{
  // The same words, the same weights: only the phrase standing whole differs.
  const score = (q) => find(q).results.find((x) => x.slug === "crypto-history")?.score ?? 0;
  ok(score("bitcoin volatility implied") > score("bitcoin implied volatility"), `find credits the phrase only where its words stand together (${Math.round(score("bitcoin volatility implied"))} vs ${Math.round(score("bitcoin implied volatility"))})`);
  const price = (q) => find(q).results.find((x) => x.slug === "crypto-price")?.score ?? 0;
  ok(price("current bitcoin price gold") > price("current gold bitcoin price"), "and the same for the price phrase");
}
for (const [q, want] of [["bond price", "bond-price"], ["token price", "token-price"], ["business days", "business-days"], ["bitcoin price", "crypto-price"]]) {
  ok(find(q).results[0]?.slug === want, `CONTROL find "${q}" picks ${want} (${find(q).results.slice(0, 3).map((x) => x.slug).join(", ")})`);
}
{
  // The string a query decodes is base64's job even where the query names the string's source.
  const q = "decode a base64 encoded string scanned from a qr code";
  const r = find(q);
  ok(r.results[0]?.slug === "base64" && r.rarestTermCovered !== false, `find "${q}" picks base64, read as served (${r.results.slice(0, 3).map((x) => x.slug).join(", ")}; rarest ${r.rarestTerm} covered ${r.rarestTermCovered})`);
  const score = (s) => find(s).results.find((x) => x.slug === "base64")?.score ?? 0;
  ok(score("decode a base64 encoded string gzip") > score("decode a base64 encoded gzip string"), `find credits the base64 phrase only where its words stand together (${Math.round(score("decode a base64 encoded string gzip"))} vs ${Math.round(score("decode a base64 encoded gzip string"))})`);
}
for (const [q, want] of [["hash a base64 encoded string", "hash"], ["decode a base64 encoded jwt", "jwt-decode"]]) {
  // These write no phrase (above), so find ranks them as before; route names the tool on this partial catalog.
  ok(route(q)[0]?.slug === want, `CONTROL route "${q}" stays ${want}'s (${route(q).slice(0, 2).map((x) => x.slug).join(", ")})`);
}
// Join codes in the plural are the generator's, as the singular already was;
// a venue's holiday calendar is the trading calendar, and the plain, bank and
// school ones keep their own tools.
for (const [q, want] of [["single-use join codes", "password"], ["generate join codes", "password"], ["nyse holiday calendar", "market-calendar"], ["trading holiday calendar 2027", "market-calendar"], ["hkex holiday calendar 2027", "market-calendar"]]) {
  const r = find(q);
  ok(r.results[0]?.slug === want && r.rarestTermCovered !== false, `find "${q}" picks ${want}, read as served (${r.results.slice(0, 3).map((x) => x.slug).join(", ")}; rarest ${r.rarestTerm} covered ${r.rarestTermCovered})`);
}
for (const [q, want] of [["holiday calendar", "public-holidays"], ["holiday calendar for germany 2027", "public-holidays"], ["bank holiday calendar uk", "bank-holidays"], ["school holiday calendar", "school-holidays"], ["settlement holiday calendar", "settlement-calendar"], ["business days excluding the holiday calendar", "country-business-days"], ["long weekends from the holiday calendar", "long-weekends"]]) {
  ok(find(q).results[0]?.slug === want, `CONTROL find "${q}" picks ${want} (${find(q).results.slice(0, 3).map((x) => x.slug).join(", ")})`);
}
{
  // The words of the phrase apart earn the generator no phrase credit: what is left is the word of its own alias.
  const pw = (q) => find(q).results.find((x) => x.slug === "password")?.score ?? 0;
  ok(pw("join codes") > 5 * pw("join tables on zip codes") && pw("join tables on zip codes") === pw("join tables on zip"), `find credits the join-codes phrase only where its words stand together (${Math.round(pw("join codes"))} vs ${Math.round(pw("join tables on zip codes"))} and ${Math.round(pw("join tables on zip"))})`);
}
for (const q of ["jpy volatility", "implied volatility", "tip calculator dollars"]) ok(find(q).rarestTermCovered === false, `CONTROL find "${q}" stays a weak match`);
// A summary of the whole crypto market is crypto-global's, read as served: the
// phrase's words are covered by the name the tool answers to.
for (const q of ["crypto market intelligence summary", "crypto market overview", "summary of the crypto market"]) {
  const r = find(q);
  ok(r.results[0]?.slug === "crypto-global" && r.rarestTermCovered !== false, `find "${q}" picks crypto-global, read as served (${r.results.slice(0, 3).map((x) => x.slug).join(", ")}; rarest ${r.rarestTerm} covered ${r.rarestTermCovered})`);
}
for (const [q, notSlug] of [["stock market overview", "crypto-global"], ["crypto market board", "crypto-global"], ["top coins by market cap", "crypto-global"]]) {
  ok(find(q).results[0]?.slug !== notSlug, `CONTROL find "${q}" is not ${notSlug}'s (${find(q).results.slice(0, 2).map((x) => x.slug).join(", ")})`);
}

// ---- arithmetic written in words ----
for (const q of ["5 plus 7", "what is 5 plus 7", "seven plus five", "10 minus 3", "6 times 7", "what is 6 multiplied by 7", "1.5 plus 2"]) {
  const r = route(q), f = find(q);
  ok(arithmeticAsk(q)?.term === "calc" && r[0]?.slug === "calc" && f.results[0]?.slug === "calc" && f.rarestTermCovered !== false,
    `"${q}" is the calculator's on route and find (route ${r.slice(0, 2).map((x) => x.slug).join(", ")}; find ${f.results[0]?.slug}, covered ${f.rarestTermCovered})`);
  ok(!r.some((x) => x.slug === "route-execute-plus"), `"${q}": the tier tool is not ranked for an operator inside an expression`);
}
for (const [q, want] of [["plus tier", "route-execute-plus"], ["route execute plus", "route-execute-plus"], ["plus", "route-execute-plus"], ["sun times", "sun-times"]]) {
  const r = route(q), f = find(q);
  ok(arithmeticAsk(q) === null && r[0]?.slug === want && f.results[0]?.slug === want, `CONTROL "${q}" is no expression and stays ${want}'s (route ${r[0]?.slug}, find ${f.results[0]?.slug})`);
}
for (const q of ["5 plus", "plus 7", "a plus b", "c plus plus", "3 times a day", "two times", "v1.5 plus 2", "5 plus 7days", "1,000 plus 5", "iphone 15 plus specs", "disney plus 4k", "tip calculator dollars", "plus codes", "five star plus rating"]) {
  ok(arithmeticAsk(q) === null, `"${q}" is no expression`);
}
{
  const t0 = oursMs();
  for (const s of ["5 plus ".repeat(70), "1".repeat(400) + " plus 2", "seven ".repeat(80) + "plus", "5 multiplied ".repeat(40)]) arithmeticAsk(s);
  ok(oursMs() - t0 < 50, "hostile arithmetic text is read in bounded time");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
