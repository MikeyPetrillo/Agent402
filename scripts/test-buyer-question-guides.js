#!/usr/bin/env node
// Nine guides written in the words buyers search with: an SEC filings API, a
// crypto price API and a web scraping API for AI agents, each paid per call,
// one API for search, screenshots, PDF and OCR, adding paid tools to an
// MCP client, a headless browser API, a web search API with citations, a
// barcode decoding API and the tools an agent calls with no API key. Each answers 200 with its own
// canonical, is listed on /guides, in the sitemap and in /llms-full.txt,
// leads with a short answer, quotes only catalog prices (and the right one
// for each route it names), carries FAQPage JSON-LD whose every question and
// answer is on the page as shown, and is linked from the tool pages it names.
// Every curl it prints runs against this server and answers 200 (FREE_MODE
// serves the call without the payment step; a tool that draws a page in a
// browser is sent to a render worker this suite stands in for, as the unit
// lanes install no Chromium; the web answer's upstream and the food product
// database are stood in for by preloads, so no curl here calls either). A second boot with credits on
// sale holds the card wording to that switch, and /credits says plainly that
// card credits need no crypto. That boot also reads the two landing pages that
// answer the card and connector-for-Claude questions (/pay-per-call-api,
// /paid-mcp-tools): the answer, the price range and the card in the first two
// sentences, only catalog prices, and a FAQ that is the visible text.
//
//   node scripts/test-buyer-question-guides.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { stripTags, stripElements, decodeEntities, jsonLdBlocks } from "./lib/html-text.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://agent402.tools";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const words = (s) => s.split(/\s+/).filter(Boolean).length;
const canonOf = (html) => (html.match(/<link rel="canonical" href="([^"]*)"/) || [])[1] || null;
const titleOf = (html) => decodeEntities((html.match(/<title>([^<]*)<\/title>/) || [])[1] || "");
const h1Of = (html) => decodeEntities(stripTags((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || "", " ")).trim();
const flat = (s) => decodeEntities(stripTags(s, " ")).replace(/\s+/g, " ").trim();
function proseOf(html) {
  const start = html.search(/class="(?:[^"]* )?gp-wrap[" ]/);
  if (start < 0) return "";
  const end = html.indexOf("<footer", start);
  return flat(stripElements(html.slice(start, end > start ? end : undefined), ["script", "style", "pre"]));
}

// slug -> the buyer's words its title and h1 carry, and the routes it must price.
const GUIDES = {
  "sec-filings-api-for-ai-agents": { words: /SEC filings API for AI agents, pay per call/, routes: ["edgar-filings", "edgar-company-facts", "edgar-search", "edgar-insider-trades"] },
  "crypto-price-api-for-ai-agents": { words: /Crypto price API for AI agents, pay per request/, routes: ["crypto-price", "coin-price-by-contract", "sol-price"] },
  "web-scraping-api-for-ai-agents": { words: /Web scraping API for AI agents, pay per call/, routes: ["extract", "render", "site-crawl", "pdf-to-markdown"] },
  "one-api-for-search-screenshots-pdf-ocr": { words: /One API(?: with hundreds of tools)?: search, screenshots, PDF, OCR, pay per call/, routes: ["search", "screenshot", "pdf", "pdf-to-markdown", "image-ocr", "extract", "render", "answer"] },
  "add-paid-tools-to-mcp-client": { words: /Add paid tools to your MCP client, pay per use/, routes: ["edgar-filings"] },
  "headless-browser-api-for-llm-agents": { words: /Headless browser API for LLM agents, pay per call/, routes: ["render", "screenshot", "browser-session", "extract"] },
  "web-search-api-with-citations-for-ai": { words: /Web search API with citations for AI agents/, routes: ["answer", "search", "search-lite", "search-news", "extract"] },
  "barcode-decoding-api-for-ai-agents": { words: /Barcode decoding API for AI agents/, routes: ["barcode-decode", "barcode-lookup", "gtin-validate", "qr"] },
  "tools-for-ai-agents-no-api-key": { words: /Tools for AI agents with no API key/, routes: ["hash", "json-format", "barcode-decode", "qr"] },
};
const ENV = { FREE_MODE: "true", BASE_URL: SITE, X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" };
const CREDITS_ON = { CREDITS_SALES: "on", MCP_OAUTH: "on", CREDITS_GUARDS_FILE: join(ROOT, "docs/example-credits-guards.json"), CREDITS_GUARDS_JSON: "" };

// path -> the buyer's words its title and h1 carry, and what only the card path says.
const LANDINGS = {
  "/pay-per-call-api": { title: /Pay-per-call API for AI agents by credit card/, h1: /Pay-per-call API for AI agents, by credit card/, card: /by credit card, with no crypto wallet/, tool: "extract" },
  "/paid-mcp-tools": { title: /Connector for Claude with pay-per-call tools/, h1: /Connector for Claude with pay-per-call tools/, card: /paid by card from prepaid credits/, tool: "render" },
};
const mainOf = (html) => (html.match(/<main\b[\s\S]*?<\/main>/i) || [html])[0];

/** The FAQPage on a page: [{ q, a }], or null. */
function faqOf(html) {
  for (const block of jsonLdBlocks(html)) {
    let doc; try { doc = JSON.parse(block); } catch { continue; }
    for (const d of Array.isArray(doc) ? doc : [doc]) if (d && d["@type"] === "FAQPage") return (d.mainEntity || []).map((e) => ({ q: e?.name, a: e?.acceptedAnswer?.text, ok: e?.["@type"] === "Question" && e?.acceptedAnswer?.["@type"] === "Answer" }));
  }
  return null;
}

{
  // The render worker (src/worker-client.js): it takes the job a guide's curl
  // sends to a browser tool and answers a PNG, and counts what it was asked.
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const drawn = [];
  const worker = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      let job = null; try { job = JSON.parse(raw); } catch { /* answered below */ }
      drawn.push(`${req.method} ${req.url} ${job?.slug} ${job?.input?.url}`);
      const call = req.method === "POST" && req.url === "/call";
      const known = call && (job?.slug === "screenshot" || job?.slug === "render");
      // render: the article the browser read returns for a page too short to be read from its served HTML (example.com).
      const article = { url: job?.input?.url, title: "Example Domain", byline: null, siteName: null, excerpt: "This domain is for use in documentation examples.", lang: "en", wordCount: 17, markdown: "# Example Domain\n\nThis domain is for use in documentation examples without needing permission.", rendered: true };
      res.writeHead(known ? 200 : 500, { "content-type": "application/json" });
      res.end(JSON.stringify(!known ? { error: `no stand-in for ${job?.slug}` } : job.slug === "render" ? article : { __binary: PNG, contentType: "image/png" }));
    });
  });
  await new Promise((r) => worker.listen(0, "127.0.0.1", r));
  // The web answer's upstream and the food product database are stood in for
  // (the search key is a placeholder the answer stand-in never sends).
  const srv = await bootServer({ stores: "buyer-question-guides", args: ["--import", "./scripts/lib/brave-answer-stub-preload.js", "--import", "./scripts/lib/product-lookup-stub-preload.js"], env: { ...ENV, BRAVE_API_KEY: "stub-never-sent", BRAVE_ANSWERS_API_KEY: "", RENDER_WORKER_URL: `http://127.0.0.1:${worker.address().port}`, RENDER_WORKER_TOKEN: "buyer-question-guides-worker-token" } });
  const get = async (p) => { const r = await fetch(`${srv.url}${p}`, { redirect: "manual" }); return { status: r.status, text: await r.text() }; };
  try {
    const pricing = JSON.parse((await get("/api/pricing")).text);
    const prices = new Set(pricing.endpoints.map((e) => e.price));
    const price = new Map(pricing.endpoints.map((e) => [e.slug, e.price]));
    const sitemaps = (await Promise.all(["/sitemap.xml", "/sitemap-pages.xml", "/sitemap-guides.xml"].map(get))).map((r) => r.text).join("\n");
    const llmsFull = (await get("/llms-full.txt")).text;
    const index = (await get("/guides")).text;

    for (const [slug, { words: buyer, routes }] of Object.entries(GUIDES)) {
      const path = `/guides/${slug}`;
      const r = await get(path);
      ok(r.status === 200, `${path} answers 200 (${r.status})`);
      ok(canonOf(r.text) === `${SITE}${path}`, `${path} is canonical to itself`);
      ok(buyer.test(h1Of(r.text)) && buyer.test(titleOf(r.text)), `${path} carries the buyer's words in its h1 and title ("${titleOf(r.text)}")`);
      ok(sitemaps.includes(`<loc>${SITE}${path}</loc>`), `${path} is in the sitemap`);
      ok(llmsFull.includes(`${SITE}${path}`), `${path} is listed in /llms-full.txt`);
      ok(index.includes(`href="${path}"`), `/guides lists ${path}`);
      ok(!/\{\{[a-zA-Z]+/.test(r.text), `${path} leaves no guide token unresolved`);
      ok(!r.text.includes("—"), `${path} has no em dash`);
      const prose = proseOf(r.text);
      const first = flat((r.text.match(/<div class="gp-body">\s*<p>([\s\S]*?)<\/p>/) || [])[1] || "");
      ok(first && words(first) <= 70, `${path} answers in a short first paragraph (${words(first)} words)`);
      const quoted = [...prose.matchAll(/\$\d+(?:\.\d+)?/g)].map((m) => m[0]);
      ok(quoted.length > 0 && quoted.every((q) => prices.has(q)), `${path} quotes only catalog prices (${[...new Set(quoted)].join(", ")})`);
      for (const route of routes) ok(price.has(route) && prose.includes(price.get(route)) && r.text.includes(`href="/tools/${route}"`), `${path} links ${route} and quotes its catalog price (${price.get(route)})`);
      // FAQPage: valid, and every question and answer is on the page as shown.
      const faq = faqOf(r.text);
      ok(Array.isArray(faq) && faq.length >= 3 && faq.every((e) => e.ok && typeof e.q === "string" && typeof e.a === "string"), `${path} carries a FAQPage with typed questions and answers (${faq?.length || 0})`);
      ok((faq || []).every(({ q, a }) => prose.includes(q) && prose.includes(a)), `${path}: every FAQ question and answer in the JSON-LD is the visible text`);
      ok((faq || []).every(({ a }) => !/\$\d/.test(a) || [...a.matchAll(/\$\d+(?:\.\d+)?/g)].every((m) => prices.has(m[0]))), `${path}: FAQ answers quote only catalog prices`);
      ok(!/\bcard\b/i.test((faq || []).map((e) => e.a).join(" ").replace(/Not on this server today[^.]*\./, "")) || /Not on this server today/.test(prose), `${path}: with credits off, no answer offers a card`);
      // The markdown copy carries the FAQ too.
      const md = (await get(`${path}.md`)).text;
      ok(/\n## FAQ\n/.test(md) && (faq || []).every(({ q }) => md.includes(`### ${q}`)), `${path}.md carries the FAQ`);
      // Every curl the guide prints runs here.
      const curls = [...r.text.matchAll(/<pre[^>]*>[\s\S]*?<\/pre>/g)].map((m) => decodeEntities(stripTags(m[0], ""))).flatMap((block) => block.replace(/\\\n\s*/g, " ").split("\n")).map((l) => l.trim()).filter((l) => /^curl /.test(l) && !/Authorization: Bearer a402_/.test(l));
      for (const cmd of curls) {
        const url = (cmd.match(/"?(https:\/\/agent402\.tools[^"'\s]+)"?/) || [])[1];
        const method = (cmd.match(/-X (\w+)/) || [])[1] || "GET";
        const body = (cmd.match(/-d '([^']*)'/) || [])[1];
        const res = await fetch(url.replace(SITE, srv.url), { method, headers: body ? { "Content-Type": "application/json" } : {}, body });
        ok(res.status === 200, `${path}: its curl runs (${method} ${new URL(url).pathname} -> ${res.status})`);
        // A screenshot is the worker's picture of the page the curl named.
        // A rendered page is the worker's read of the page the curl named, with the fields the guide names.
        if (new URL(url).pathname === "/api/render") { const j = await res.clone().json().catch(() => null); ok(typeof j?.title === "string" && Number.isFinite(j?.wordCount) && typeof j?.markdown === "string" && drawn.includes(`POST /call render ${JSON.parse(body).url}`), `${path}: ...and the page it renders answers a title, a word count and markdown (${j && Object.keys(j).join(", ")})`); }
        if (new URL(url).pathname === "/api/screenshot") ok(/^image\/png/.test(res.headers.get("content-type") || "") && drawn.includes(`POST /call screenshot ${new URL(url).searchParams.get("url")}`), `${path}: ...and the screenshot it asks for is a PNG of the page it names (${res.headers.get("content-type")}; ${drawn.join(", ")})`);
      }
      ok(curls.length >= (slug === "add-paid-tools-to-mcp-client" ? 0 : 1), `${path} prints a curl example (${curls.length})`);
      // A tool page it names links back to it.
      const tool = (await get(`/tools/${routes[0]}`)).text;
      ok(tool.includes(`href="/guides/${slug}"`), `/tools/${routes[0]} links ${path}`);
    }
    {
      const prose = proseOf((await get("/guides/add-paid-tools-to-mcp-client")).text);
      const { AGENT402_MCP_VERSION } = await import("../src/mcp-flagship.js");
      ok(prose.includes("AGENT402_MAX_PER_CALL") && prose.includes("AGENT402_BUDGET") && (await get("/guides/add-paid-tools-to-mcp-client")).text.includes(`agent402-mcp@${AGENT402_MCP_VERSION} init`), "the MCP guide pins the package version and names both spend caps");
      ok(!/AGENT402_CREDITS_KEY/.test(prose), "credits off: the MCP guide offers no credits key");
    }
    {
      const prose = proseOf((await get("/guides/crypto-price-api-for-ai-agents")).text);
      ok(/not a market-data feed/.test(prose) && /Information only, not investment advice\./.test(prose), "the crypto guide says checked prices, not a feed, and information only");
    }
    {
      const prose = proseOf((await get("/guides/sec-filings-api-for-ai-agents")).text);
      ok(/Agent402 is not affiliated with or endorsed by the SEC\./.test(prose), "the SEC guide carries the non-affiliation line");
    }
    for (const p of Object.keys(LANDINGS)) {
      const html = (await get(p)).text;
      ok(!/credit card|by card|\/mcp\/credits/i.test(flat(mainOf(html))) && !faqOf(html), `credits off: ${p} offers no card and no card FAQ`);
    }
    for (const p of [...Object.keys(LANDINGS), "/guides/one-api-for-search-screenshots-pdf-ocr"]) {
      ok(sitemaps.includes(`<loc>${SITE}${p}</loc>`) && llmsFull.includes(`${SITE}${p})`) && (p.startsWith("/guides/") || (await get("/llms.txt")).text.includes(`](${p})`)), `${p} is in the sitemap and /llms-full.txt${p.startsWith("/guides/") ? "" : ", and in /llms.txt"}`);
      for (const from of ["/", "/tools"]) ok(mainOf((await get(from)).text).includes(`href="${p}"`), `${from} links ${p}`);
    }
    ok((await get("/paid-mcp-tools")).text.includes('href="/guides/add-paid-tools-to-mcp-client"'), "/paid-mcp-tools links the MCP guide");
    {
      // /markets links the crypto price guide under the guide's own title (src/markets.js types it).
      const guideH1 = h1Of((await get("/guides/crypto-price-api-for-ai-agents")).text);
      const link = ((await get("/markets")).text.match(/<a href="\/guides\/crypto-price-api-for-ai-agents">([^<]*)<\/a>/) || [])[1];
      ok(guideH1 && decodeEntities(link || "") === guideH1, `/markets links the crypto price guide under its title ("${link}")`);
      ok((await get("/crypto-history-stats-api")).text.includes('href="/markets"'), "/crypto-history-stats-api links /markets");
    }
  } finally {
    await srv.stop();
    worker.closeAllConnections?.(); await new Promise((r) => worker.close(r));
  }
}

// Credits on sale: the card is offered, scoped, and /credits says no crypto is needed.
{
  const srv = await bootServer({ stores: "buyer-question-guides-credits", env: { ...ENV, ...CREDITS_ON } });
  const get = async (p) => (await fetch(`${srv.url}${p}`)).text();
  try {
    for (const slug of Object.keys(GUIDES)) {
      const html = await get(`/guides/${slug}`);
      const prose = proseOf(html);
      const faq = faqOf(html) || [];
      ok(/credits key/.test(prose) && /debited only when the call succeeds|debited at its list price only when it succeeds/.test(prose), `credits on: /guides/${slug} offers a credits key and says when it is debited`);
      ok(faq.every(({ q, a }) => prose.includes(q) && prose.includes(a)), `credits on: /guides/${slug} FAQ JSON-LD matches the visible text`);
      ok(/outside seller/.test(prose), `credits on: /guides/${slug} says routes that buy from an outside seller take a wallet`);
    }
    const { TYPICAL_PRICE_RANGE } = await import("../src/typical-price-range.js");
    const pricing = JSON.parse(await get("/api/pricing"));
    const listed = new Map(pricing.endpoints.map((e) => [e.slug, e.price]));
    const creditsHtml = await get("/credits");
    for (const [p, want] of Object.entries(LANDINGS)) {
      const html = await get(p), text = flat(mainOf(html)), faq = faqOf(html) || [];
      const lead = flat((html.match(/<p class="(?:[^"]* )?sl-lead">([\s\S]*?)<\/p>/) || [])[1] || "");
      ok(want.title.test(titleOf(html)) && want.h1.test(h1Of(html)) && titleOf(html).length <= 60, `credits on: ${p} carries the buyer's words in its title and h1 ("${titleOf(html)}")`);
      ok(want.card.test(lead) && lead.includes(TYPICAL_PRICE_RANGE.text) && (lead.match(/[.](?:\s|$)/g) || []).length === 2, `credits on: ${p} gives the answer, the price range and the card in two sentences`);
      ok(faq.length >= 5 && faq.every((e) => e.ok && text.includes(e.q) && text.includes(e.a)), `credits on: ${p} FAQ JSON-LD is the visible text (${faq.length})`);
      ok(html.includes(`href="/tools/${want.tool}"`) && text.includes(listed.get(want.tool)), `credits on: ${p} links ${want.tool} at its catalog price`);
      ok(!text.includes("\u2014") && !/\b(?:guaranteed|secure)\b/i.test(text), `credits on: ${p} has no em dash and no promise`);
      ok(mainOf(creditsHtml).includes(`href="${p}"`) && (await get("/tools/render")).includes(`href="${p}"`), `credits on: /credits and /tools/render link ${p}`);
    }
    ok(mainOf(creditsHtml).includes('href="/guides/one-api-for-search-screenshots-pdf-ocr"'), "credits on: /credits links the one-API guide");
    const credits = await get("/credits");
    const answer = flat((credits.match(/<p class="[^"]*cr-answer"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "");
    ok(/^Pay-per-call tools for AI agents, paid by credit card with no crypto needed\.$/.test(answer) && credits.indexOf("cr-answer") < credits.indexOf('class="lede"'), `credits on: /credits says plainly, above the lede, that card credits need no crypto ("${answer}")`);
    ok(/calls that buy from an outside seller, are paid from a crypto wallet \(an account that holds digital dollars\), not from credits/.test(flat(credits)), "credits on: /credits keeps the scope (outside-seller routes take a wallet), and says what a wallet is");
    ok(/Pay-per-call tools for AI agents by card/.test(titleOf(credits)), `credits on: the /credits title carries the buyer's words ("${titleOf(credits)}")`);
  } finally {
    await srv.stop();
  }
}

// Credits on sale with crypto checkout on: the answer line does not say "no crypto" beside a lede that offers crypto.
{
  const srv = await bootServer({ stores: "buyer-question-guides-credits-crypto", env: { ...ENV, ...CREDITS_ON, CREDITS_CRYPTO: "on" } });
  try {
    const credits = await (await fetch(`${srv.url}/credits`)).text();
    const answer = flat((credits.match(/<p class="[^"]*cr-answer"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "");
    const lede = flat((credits.match(/<p class="lede">([\s\S]*?)<\/p>/) || [])[1] || "");
    ok(/^Buy credits once by card, crypto or another method/.test(lede) && !/USDC/.test(lede), `crypto checkout on: the /credits lede offers crypto after the card, in plain words ("${lede.slice(0, 60)}")`);
    ok(answer === "Pay-per-call tools for AI agents, paid by credit card. Crypto is an option, not a requirement." && !/no crypto/i.test(answer), `crypto checkout on: the answer line names the card and calls crypto an option ("${answer}")`);
  } finally {
    await srv.stop();
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
