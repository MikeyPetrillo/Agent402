#!/usr/bin/env node
// Seven pages written for buyer questions that had no page to answer them:
// six guides (paying for an API without signing up, signed receipts, seller
// reliability, pay-per-crawl, the model gateway, x402 vs MPP) and
// /sec-filings-and-crypto-stats-for-claude. Each answers 200 with its own
// canonical, is listed in the sitemap and /llms.txt (the guides also on
// /guides), keeps its lead short, quotes only prices the catalog serves, and
// names no market-price route. The receipts guide's claims follow the signing
// switch, and the model gateway guide marks the gateway model-backed.
//
//   node scripts/test-aeo-pages-2026-12.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { stripTags, stripElements } from "./lib/html-text.js";

const SITE = "https://agent402.tools";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const decode = (s) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const canonOf = (html) => (html.match(/<link rel="canonical" href="([^"]*)"/) || [])[1] || null;
function proseOf(html, wrapClass) {
  // The wrap class may carry others beside it ("sl-wrap ml-col"); a page
  // without it is no prose at all, never the whole page.
  const start = html.search(new RegExp(`class="(?:[^"]* )?${wrapClass}[" ]`));
  if (start < 0) return "";
  const end = html.indexOf("<footer", start);
  const part = stripElements(html.slice(start, end > start ? end : undefined), ["script", "style", "pre"]);
  return decode(stripTags(part, " ")).replace(/\s+/g, " ").trim();
}
const words = (s) => s.split(/\s+/).filter(Boolean).length;

const GUIDES = ["pay-for-an-api-without-signing-up", "verify-signed-receipts", "x402-seller-reliability", "charge-ai-crawlers", "usdc-model-gateway", "x402-vs-mpp", "proof-of-work-free-tier"];
const CLAUDE_PAGE = "/sec-filings-and-crypto-stats-for-claude";

const srv = await bootServer({
  stores: "aeo-pages-2026-12",
  env: { FREE_MODE: "true", BASE_URL: SITE, X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" },
});
const get = async (p) => { const r = await fetch(`${srv.url}${p}`, { redirect: "manual" }); return { status: r.status, text: await r.text() }; };
try {
  const pricing = JSON.parse((await get("/api/pricing")).text);
  const prices = new Set(pricing.endpoints.map((e) => e.price));
  const price = new Map(pricing.endpoints.map((e) => [e.slug, e.price]));
  const sitemaps = (await Promise.all(["/sitemap.xml", "/sitemap-pages.xml", "/sitemap-guides.xml"].map(get))).map((r) => r.text).join("\n");
  // The short index stays inside its byte budgets (scripts/test-front-door.js):
  // it carries the guides index and two guides; every guide and the task page
  // are in /llms-full.txt, the /guides index and the sitemap.
  const llms = (await get("/llms.txt")).text;
  const llmsFull = (await get("/llms-full.txt")).text;
  ok(llms.includes("- [/guides](/guides)") && llmsFull.includes(`${SITE}/guides)`), "/llms.txt and /llms-full.txt link the guides index");
  const index = (await get("/guides")).text;

  for (const slug of GUIDES) {
    const path = `/guides/${slug}`;
    const r = await get(path);
    ok(r.status === 200, `${path} answers 200 (${r.status})`);
    ok(canonOf(r.text) === `${SITE}${path}`, `${path} is canonical to itself`);
    ok(sitemaps.includes(`<loc>${SITE}${path}</loc>`), `${path} is in the sitemap`);
    ok(llmsFull.includes(`${SITE}${path}`), `${path} is listed in /llms-full.txt`);
    ok(index.includes(`href="${path}"`), `/guides lists ${path}`);
    const prose = proseOf(r.text, "gp-wrap");
    const first = decode(stripTags((r.text.match(/<div class="gp-body">\s*<p>([\s\S]*?)<\/p>/) || [])[1] || "", " ")).replace(/\s+/g, " ").trim();
    ok(first && words(first) <= 70, `${path} answers in a short first paragraph (${words(first)} words)`);
    ok(!/\{\{[a-zA-Z]+/.test(r.text), `${path} leaves no guide token unresolved`);
    const quoted = [...prose.matchAll(/\$\d+(?:\.\d+)?/g)].map((m) => m[0]);
    ok(quoted.every((q) => prices.has(q)), `${path} quotes only catalog prices (${quoted.join(", ") || "none"})`);
  }

  // The answer page's first sentence carries the question's words.
  {
    const html = (await get("/guides/pay-for-an-api-without-signing-up")).text;
    const prose = proseOf(html, "gp-wrap");
    ok(/pay per request from its own wallet, over x402( or MPP)?, with no account and no API key/.test(prose), "the answer page leads with the answer");
    ok(prose.includes(`costs ${price.get("extract")} a call`), "the answer page quotes extract at its catalog price");
    // The refreshed text: the offer's amount read in base units, the price check before signing, and the client's cap.
    const units = String(Math.round(Number(price.get("extract").slice(1)) * 1e6));
    ok(prose.includes(`so ${units} is ${price.get("extract")}`), `the answer page reads the offer's amount in base units (${units})`);
    ok(/Read the price: the 402 names the amount, asset and network before anything is signed/.test(prose) && /refuses any quote above maxPerCallUsd before it signs/.test(prose), "the answer page says to read the price and names the client's cap");
    ok(/Payment also works inside MCP\. Add https:\/\/agent402\.tools\/mcp as a remote MCP server/.test(prose), "the answer page's MCP section names the remote server");
  }
  // The five-minute guide: the accepts entry explained, a spend ceiling set in the library, and a recap.
  {
    const html = (await get("/guides/x402-in-5-minutes")).text;
    const prose = proseOf(html, "gp-wrap");
    const units = String(Math.round(Number(price.get("extract").slice(1)) * 1e6));
    ok(/^An autonomous agent cannot sign up for an API key in the middle of a task\./.test(prose.replace(/^.*?(An autonomous agent)/, "$1")) && /open-source \(AGPL-3\.0-or-later\) x402 server/.test(prose), "the five-minute guide leads with the refreshed text");
    ok(prose.includes(`so ${units} is ${price.get("extract")}`) && /Each entry in accepts is one way to pay/.test(prose), "the five-minute guide explains an accepts entry and reads its amount from the catalog price");
    ok(html.includes('client.setSpendControls({ maxAmountPerPayment: &quot;$0.05&quot; })') || html.includes('client.setSpendControls({ maxAmountPerPayment: "$0.05" })'), "the five-minute guide sets a spend ceiling in the client");
    ok(/Recap/.test(prose) && /Sign with a client that enforces your own spend ceiling/.test(prose), "the five-minute guide ends its steps with a recap");
  }
  // The proof-of-work free tier guide quotes the difficulty and its cost from the code.
  {
    const { POW_DIFFICULTY, powCostPhrase } = await import("../src/pow.js");
    const prose = proseOf((await get("/guides/proof-of-work-free-tier")).text, "gp-wrap");
    ok(prose.includes(`At the current difficulty of ${POW_DIFFICULTY} bits that is ${powCostPhrase()}`), "the free tier guide quotes the difficulty and its cost from pow.js");
    ok(/\d+ pure-CPU tools? on Agent402/.test(prose) && /X-Pow-Solution/.test(prose) && /single-use and scoped to one tool/.test(prose) && /computePayable: true/.test(prose), "the free tier guide counts the tools from the catalog and names the header, the single-use rule and the pricing flag");
  }
  // Receipts: this FREE_MODE boot signs nothing, and the guide says so.
  {
    const prose = proseOf((await get("/guides/verify-signed-receipts")).text, "gp-wrap");
    ok(/This instance does not sign receipts now/.test(prose) && !/Every settled paid answer this server sends carries a receipt/.test(prose), "the receipts guide follows the signing switch (off on this boot)");
    for (const f of ["Agent402-Receipt", "/.well-known/agent402-receipt-key.json", "/api/receipts/verify", "requestSha256", "responseSha256"]) ok(prose.includes(f), `the receipts guide names ${f}`);
  }
  {
    const prose = proseOf((await get("/guides/usdc-model-gateway")).text, "gp-wrap");
    ok(/model-backed: third-party models write the answers/i.test(prose), "the model gateway guide marks the gateway model-backed");
    ok(/OpenAI-compatible wire format/.test(prose), "the model gateway guide names the OpenAI-compatible wire format");
  }
  {
    const prose = proseOf((await get("/guides/x402-seller-reliability")).text, "gp-wrap");
    ok(/reads no payment count, buyer count or settlement total/.test(prose), "the reliability guide says the record reads no payment or buyer count");
  }

  // The Claude page: its routes at catalog prices, the credits, no price route.
  {
    const r = await get(CLAUDE_PAGE);
    ok(r.status === 200, `${CLAUDE_PAGE} answers 200 (${r.status})`);
    ok(canonOf(r.text) === `${SITE}${CLAUDE_PAGE}`, `${CLAUDE_PAGE} is canonical to itself`);
    ok(sitemaps.includes(`<loc>${SITE}${CLAUDE_PAGE}</loc>`), `${CLAUDE_PAGE} is in the sitemap`);
    ok(llmsFull.includes(`${SITE}${CLAUDE_PAGE}`), `${CLAUDE_PAGE} is listed in /llms-full.txt`);
    const prose = proseOf(r.text, "sl-wrap");
    for (const slug of ["edgar-filings", "edgar-company-facts", "token-diligence", "stablecoin-depeg-watch"]) ok(prose.includes(price.get(slug)), `${CLAUDE_PAGE} quotes ${slug} at its catalog price (${price.get(slug)})`);
    const quoted = [...prose.matchAll(/\$\d+(?:\.\d+)?/g)].map((m) => m[0]);
    ok(quoted.every((q) => prices.has(q)), `${CLAUDE_PAGE} quotes only catalog prices (${quoted.join(", ")})`);
    ok(/Agent402 is not affiliated with or endorsed by the SEC\./.test(prose) && /not affiliated with or endorsed by CoinGecko/.test(prose), `${CLAUDE_PAGE} carries both non-affiliation lines`);
    ok(/Information only, not investment advice\./.test(prose), `${CLAUDE_PAGE} says information only`);
    ok(r.text.includes('href="https://www.coingecko.com/en/api"'), `${CLAUDE_PAGE} links the market-data credit`);
    for (const slug of ["crypto-price", "coin-price-by-contract", "token-price", "sol-price", "perp-markets"]) ok(!r.text.includes(`/api/${slug}`) && !r.text.includes(`/tools/${slug}"`), `${CLAUDE_PAGE} names no market-price route (${slug})`);
  }
} finally {
  await srv.stop();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
