// Smoke test for the /api/find lexical ranker against the *live* catalog.
//
// scripts/test-find.js exercises the ranking math on a small synthetic
// catalog — useful but blind to whether the real live catalog still
// returns the intuitive tool for agent-style task descriptions. A tool rename,
// a description rewording, or a category shuffle could silently bump the
// expected top-1 out of place, and the discovery surface (HTTP /api/find +
// MCP find_tool) degrades without anyone noticing until an agent complains.
//
// This test boots a FREE_MODE server with the live catalog and locks the
// top-1 (or top-N) slug for a curated set of natural-language queries that
// real agents send. Each lock is a falsifiable claim that the obviously-right
// tool wins for that phrasing. If a rank changes, this test will tell you
// before an agent does.
//
//   node scripts/test-find-ranking.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { STOCK_SLUGS, stockToolServed, stockQuoteEnabled } from "../src/tools/stock-provider.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";
import { RECIPES } from "../src/recipes-page.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); proc.kill("SIGKILL"); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// Port 0, read back (scripts/lib/boot-server.js): a fixed port collides with
// another suite's when lanes run side by side (scripts/test-port-hygiene.js).
const srv = await bootServer({ env: { FREE_MODE: "true", X402_SYNC_ON_START: "false" } });
const proc = srv.child;
const BASE = srv.url;

// top1: the slug an agent would obviously expect at rank 1 for this phrasing.
// topN: a looser lock — the slug must appear in the top N. Useful when a
// reasonable tie-breaker (e.g. shorter-then-alpha) could legitimately put a
// near-synonym first, but the intent-tool should still be visible. Don't
// loosen a top1 into a topN just because it currently fails — first ask
// whether the ranker is doing the right thing.
const TOP1 = [
  ["extract article from URL",     "extract"],
  // A page or a text goes to summarize; a PDF still goes to pdf-summarize.
  ["what is in this photo",        "image-describe"],
  ["is there a cat in this picture", "image-describe"],
  ["image understanding",          "image-describe"],
  ["get all images from a web page", "page-images"],
  ["summarize a news article about renewable energy", "summarize"],
  ["summarize a web page url",      "summarize"],
  // Several ways to ask for one tool ("capital letters" tied with password).
  ["uppercase text",                "case"],
  ["capital letters",               "case"],
  ["text in capital letters",       "case"],
  ["write in all caps",             "case"],
  ["password with capital letters", "password"],
  ["summarize text",                "summarize"],
  ["summarize this pdf report",     "pdf-summarize"],
  ["summarize this pdf",            "pdf-summarize"],
  ["pdf summary",                   "pdf-summarize"],
  ["make a qr code",                "qr"],
  // Named chain-read primitives (2026-07-29): before these existed, "block
  // number" ranked number-format and "event logs" ranked kalshi-event - the
  // first-buy chain-read queries agents actually type.
  ["block number",                  "block-number"],
  ["latest block",                  "block-number"],
  ["event logs",                    "event-logs"],
  // Solana instructions and Base both read through onchain-sql (the day-walk
  // routes retired 2026-11-23).
  ["query a month of solana instructions", "onchain-sql"],
  ["run sql on solana",             "onchain-sql"],
  ["query base with sql",           "onchain-sql"],
  ["nft owner",                     "erc721-owner"],
  // Discovery probe (2026-07-29): 20 alias task phrases
  // tested against live find; 17 ranked right, these 3 were the misses,
  // fixed with targeted tags. Locked so they stay fixed.
  ["extract text from image",       "image-ocr"],
  ["token balance",                 "wallet-balance"],
  ["ens lookup",                    "ens-resolve"],
  ["lookup whois for a domain",    "whois"],
  // A question or "search for" opening goes to the web tools only when no
  // tool answers the rest strongly (2026-11-22): this one names a tool.
  ["what is my ip",                 "ip-info"],
  // ...and a question several tools only share a word of stays the answer's.
  ["what is x402",                  "answer"],
  ["how do solar panels work",      "answer"],
  // ...whatever the shared word scored: tools named for the word (two solar
  // tools, three jwt tools) that miss what the question asks do not lead it.
  ["how does a jwt work",           "answer"],
  ["what is the solar forecast for phoenix", "solar-forecast"],
  ["geocode a city",                "place-lookup"],
  ["validate an email address",    "email-validate"],
  ["stock price for AAPL",         "stock-quote"],
  ["current weather forecast",     "weather-forecast"],
  ["decode a JWT token",            "jwt-decode"],
  ["OCR an image",                  "image-ocr"],
  ["generate a UUID",               "uuid"],
  ["convert HTML to markdown",     "html-to-markdown"],
  ["PDF metadata info",             "pdf-info"],
  ["check SPF record",              "spf-check"],
  ["hash some text with sha256",   "hash"],
  ["compute HMAC signature",       "hmac"],
  ["current price of bitcoin",     "crypto-price"],
  ["earthquake feed",               "earthquakes"],
  // The ~970 pairwise convert-<from>-to-<to> slugs are retired — every unit
  // conversion phrasing must now resolve to the single parametric survivor.
  // The unit-word synonym expansion in findTools() (any unit word appends the
  // "units" term, which hits unit-convert's curated tag) is what breaks the
  // tie against base-convert/case-convert/time-convert. Locking top-1 for a
  // tag-covered pair, both directions, AND a long-tail pair with no direct
  // tag/description hit ("stones"/"kg") guards that expansion — remove it and
  // the tail queries tie at the generic *-convert score and alpha-sort wins.
  ["convert miles to kilometers",   "unit-convert"],
  ["convert kilometers to miles",   "unit-convert"],
  ["convert stones to kg",          "unit-convert"],
  // Contract-tool discoverability: these exact phrasings were logged as
  // find-misses (unmet demand) before the contract kit shipped. The tools
  // exist now — lock that the lexical ranker actually surfaces them, so a
  // tag/description rewording can't quietly turn these back into misses.
  ["solidity auditor",              "solidity-scan"],
  ["solidity",                      "solidity-scan"],
  // html-frames speaks the motion-design vocabulary (2026-10-20): the render
  // contract (window.renderAt), the contact sheet, a frame check, freeze
  // frames. Locked against the live catalog, where contract-*, render and
  // the image tools compete for these words.
  ["render contract",               "html-frames"],
  ["renderAt",                      "html-frames"],
  ["contact sheet",                 "html-frames"],
  ["motion design frame check",     "html-frames"],
  ["freeze frames of my animation", "html-frames"],
  // A plural or a spelled-out version (2026-11-22): "uuids" matched no slug,
  // tag or alias word of uuid, so "generate" carried captcha-generate to the
  // top. A plural reads as the singular the catalog names, and "version 7"
  // reads as "v7". The demand board's shapes live in find-misses.json.
  ["make some version 7 uuids",     "uuid"],
  ["generate uuids",                "uuid"],
  ["uuid v7",                       "uuid"],
  ["uuid version 7",                "uuid"],
  ["time ordered ids",              "uuid"],
  // A plural beside its written singular counts once: "PDFs" and "PDF" both
  // named the pdf tool, which carried it over the page tool this text names.
  ["Turn arbitrary URLs and PDFs into clean structured text - articles, page metadata, PDF pages, OCR'd images, browser-rendered SPAs.", "pdf-extract-pages"],
];

const TOPN = [
  // "smart contract" legitimately ties contract-abi and contract-source at the
  // top (shorter-slug tie-break puts contract-abi first) — the intent is
  // satisfied as long as the contract tools own the top of the list.
  ["smart contract",                "contract-source", 3],
  ["audit a contract",              "contract-source", 3],
];

// Pack locks: /api/find returns up to 2 skill packs alongside the tool results.
// An agent asking a *task-shaped* question ("scrape a website", "decode a JWT")
// should see the matching workflow pack as the obvious first pack, not just
// the highest-scoring single tool. Regression target: a future pack-ranker
// tweak (or a new pack that swamps the tag space) silently demotes the
// intent-pack out of the top slot.
const PACK_TOP1 = [
  ["scrape a website",              "structured-scrape"],
  ["decode a JWT",                  "jwt-toolkit"],
  ["convert anything to markdown",  "any-to-markdown"],
  ["trip planning",                 "trip-planner"],
  ["investment decision",           "macro-context"],
  ["site status snapshot",          "status-snapshot"],
  // The contract-audit pack is the whole-workflow answer to audit-shaped
  // contract queries — it must ride along as the top pack, including for the
  // single-word "solidity" phrasing (which scores exactly at the pack ranker's
  // minScore via the tagline/useCase/workflow mentions).
  ["audit a contract",              "contract-audit"],
  ["solidity auditor",              "contract-audit"],
  ["solidity",                      "contract-audit"],
];

// Picks that rest on a phrase alias (src/phrase-aliases.js), the arithmetic
// shape (src/query-terms.js arithmeticAsk) or neither, read on /api/route
// over this server's own catalog and on /api/find. "current bitcoin price"
// tied crypto-price with four other tools on the word "price"; "bitcoin
// volatility last 90 days" ranked the holiday tools on "days"; "5 plus 7"
// went to the tool named for a tier. The neighbors keep the queries that
// name them: a failure there means a phrase took a pick that was not its own.
const ROUTE_TOP1 = [
  ["current bitcoin price",         "crypto-price"],
  ["what is the current price of bitcoin", "crypto-price"],
  ["current eth price",             "crypto-price"],
  ["bitcoin volatility last 90 days", "crypto-history"],
  ["bitcoin volatility",            "crypto-history"],
  ["volatility of ethereum",        "crypto-history"],
  ["what is 5 plus 7",              "calc"],
  ["5 plus 7",                      "calc"],
  ["seven plus five",               "calc"],
  ["10 minus 3",                    "calc"],
  ["6 times 7",                     "calc"],
  // Neighbors: every one of these was the pick before the phrases existed.
  ["bond price",                    "bond-price"],
  ["current bond price",            "bond-price"],
  ["current gold price",            "bond-price"],
  ["current price",                 "bond-price"],
  ["token price",                   "token-price"],
  ["token price history",           "token-price-history"],
  ["gas estimate",                  "gas-estimate"],
  ["current gas price",             "gas-estimate"],
  ["current weather",               "weather-current"],
  ["current time",                  "time"],
  ["business days",                 "business-days"],
  ["bank holidays",                 "bank-holidays"],
  ["next holidays",                 "next-holidays"],
  ["public holidays",               "public-holidays"],
  ["sharpe ratio",                  "sharpe-ratio"],
  ["option volatility",             "black-scholes"],
  ["implied volatility",            "sharpe-ratio"],
  ["jpy volatility",                "sharpe-ratio"],
  ["coin ohlc",                     "coin-ohlc"],
  ["bitcoin price",                 "crypto-price"],
  ["route execute plus",            "route-execute-plus"],
  ["plus tier",                     "route-execute-plus"],
  ["plus",                          "route-execute-plus"],
  ["sun times",                     "sun-times"],
  ["tip calculator dollars",        "calc"],
];
const FIND_TOP1 = [
  ["current bitcoin price",         "crypto-price"],
  ["current ethereum price",        "crypto-price"],
  ["bitcoin volatility last 90 days", "crypto-history"],
  ["bitcoin volatility",            "crypto-history"],
  ["what is 5 plus 7",              "calc"],
  ["5 plus 7",                      "calc"],
  ["seven plus five",               "calc"],
  // Neighbors.
  ["bond price",                    "bond-price"],
  ["token price",                   "token-price"],
  ["current weather",               "weather-current"],
  ["current gas price",             "gas-estimate"],
  ["business days",                 "business-days"],
  ["public holidays",               "public-holidays"],
  ["bitcoin price",                 "crypto-price"],
  ["route execute plus",            "route-execute-plus"],
  ["plus tier",                     "route-execute-plus"],
  ["sun times",                     "sun-times"],
];
// Answers that read as a miss before the phrases and still do: a phrase never
// turns a qualified or a neighboring task into a confident pick.
const FIND_STILL_WEAK = ["current gold price", "current stock price", "current price", "jpy volatility", "implied volatility", "bitcoin implied volatility", "tip calculator dollars"];
// THE THING ASKED FOR (src/find-key-noun.js): the top hit covers the task's
// modifiers ("youtube", "video", "work") and not the head of its object phrase
// or the owner it names, so the answer is a miss with every row weak. (A
// YouTube transcript is a capability family, src/capability-gaps.js, which
// decides it first: a miss there, test-capability-gaps.js.)
const KEY_NOUN_WEAK = [["youtube video likes", "likes"], ["google maps places", null], ["person's work email", "person"]];
// Controls: the head is covered, the answer stays strong and its tool first.
const KEY_NOUN_STRONG = [["dns lookup", "dns-lookup"], ["web search", "search"], ["pdf to markdown", "pdf-to-markdown"], ["youtube video search", "search-videos"], ["email validation", "email-validate"]];
// A stock's price history has no tool while no stock tool is listed: a miss
// on both surfaces, named as the gap, never a coin tool as a confident pick.
const STOCK_GAP = ["stock price history", "historical stock prices", "AAPL price history"];
// A stock's current price: no tool here answers it (stock-quote is never
// listed), and the tokenized-stock token tools read a token's pool price, not
// the share's. So the query is a miss on find and route, every row weak, and
// the token tool is never the served pick; a query that names the token still
// reaches it.
const STOCK_PRICE_GAP = ["current stock price", "stock price", "AAPL price", "NVDA stock price today", "stock quote"];
const STOCK_TOKEN_SERVED = ["stock token price", "tokenized stock price NVDA"];

const routeAnswer = async (q, k = 5) => {
  const r = await fetch(`${BASE}/api/route?q=${encodeURIComponent(q)}&include=local&top=${k}`);
  if (!r.ok) throw new Error(`/api/route returned ${r.status} for "${q}"`);
  return r.json();
};
const findAnswer = async (q, k = 3) => {
  const r = await fetch(`${BASE}/api/find?q=${encodeURIComponent(q)}&k=${k}`);
  if (!r.ok) throw new Error(`/api/find returned ${r.status} for "${q}"`);
  return r.json();
};
const findMiss = (j) => j.weakMatches === true || j.rarestTermCovered === false || (j.results || []).some((x) => x.weak === true);

const slugs = async (q, k = 3) => {
  const r = await fetch(`${BASE}/api/find?q=${encodeURIComponent(q)}&k=${k}`);
  if (!r.ok) throw new Error(`/api/find returned ${r.status} for "${q}"`);
  const j = await r.json();
  return (j.results || []).map((x) => x.slug);
};

const packSlugs = async (q) => {
  const r = await fetch(`${BASE}/api/find?q=${encodeURIComponent(q)}&k=1`);
  if (!r.ok) throw new Error(`/api/find returned ${r.status} for "${q}"`);
  const j = await r.json();
  return (j.packs || []).map((p) => p.slug);
};

try {
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  // Sanity: catalog is loaded.
  const pricing = await fetch(`${BASE}/api/pricing`).then((r) => r.json());
  ok((pricing.endpoints || []).length > 400, `live catalog has >400 endpoints (got ${(pricing.endpoints || []).length})`);

  // A stock tool is listed only with an active stock provider (this boot's env).
  for (const [q, expected] of TOP1.filter(([, slug]) => stockToolServed(slug) || !STOCK_SLUGS.has(slug))) {
    const found = await slugs(q, 3);
    ok(found[0] === expected, `top-1 for "${q}" is ${expected} (got ${found.join(",") || "none"})`);
  }
  for (const [q, expected, k] of TOPN) {
    const found = await slugs(q, k);
    ok(found.includes(expected), `top-${k} for "${q}" includes ${expected} (got ${found.join(",") || "none"})`);
  }

  // Every task /recipes names finds the tool it names in /api/find's first
  // five rows, read from the page's own list, so a task added there is held
  // here too. A person reads the task as the heading and may type it as is.
  for (const { task, slug } of RECIPES) {
    const found = await slugs(task, 5);
    ok(found.includes(slug), `the /recipes task "${task}" finds ${slug} in the top 5 (got ${found.join(",") || "none"})`);
  }

  for (const [q, expected] of ROUTE_TOP1) {
    const j = await routeAnswer(q);
    const found = (j.results || []).map((x) => x.slug);
    ok(found[0] === expected && j.weakMatches !== true, `route top-1 for "${q}" is ${expected} (got ${found.slice(0, 4).join(",") || "none"})`);
  }
  for (const [q, expected] of FIND_TOP1) {
    const j = await findAnswer(q);
    const found = (j.results || []).map((x) => x.slug);
    ok(found[0] === expected && !findMiss(j), `find top-1 for "${q}" is ${expected}, read as served (got ${found.join(",") || "none"}, rarest ${j.rarestTerm} covered ${j.rarestTermCovered})`);
  }
  for (const q of FIND_STILL_WEAK) {
    const j = await findAnswer(q);
    ok(findMiss(j), `find "${q}" still reads as a miss (top ${j.results?.[0]?.slug || "none"}, covered ${j.rarestTermCovered})`);
  }
  let keyNounsRead = 0;
  for (const [q, word] of KEY_NOUN_WEAK) {
    const j = await findAnswer(q);
    if (word !== null && j.keyNouns !== undefined) keyNounsRead++;
    ok(j.weakMatches === true && (j.results || []).length > 0 && j.results.every((x) => x.weak === true) && j.rarestTermCovered === false
      // The miss is decided either by the key noun or, earlier, by the rarest
      // term itself (a catalog that grows can move which term is rarest); a
      // key noun that is read must be the one asked for and be uncovered. With
      // none read, the rarest term is the miss: uncovered, and the top row weak.
      && (word === null || (j.keyNouns === undefined
        ? j.rarestTermCovered === false && j.results[0]?.weak === true
        : (j.keyNouns || []).includes(word) && j.keyNounsCovered === false)),
      `find "${q}" is a weak match, every row weak${word ? `, "${word}" uncovered` : ""} (top ${j.results?.[0]?.slug || "none"}, key ${JSON.stringify(j.keyNouns)}, weak ${j.weakMatches})`);
  }
  // The key-noun rule itself still runs: at least one listed miss is decided by it.
  ok(keyNounsRead > 0, `key nouns are read on at least one listed key-noun miss (${keyNounsRead} of ${KEY_NOUN_WEAK.filter(([, w]) => w !== null).length})`);
  for (const [q, expected] of KEY_NOUN_STRONG) {
    const j = await findAnswer(q);
    ok(j.results?.[0]?.slug === expected && !findMiss(j) && j.keyNounsCovered !== false, `find "${q}" stays strong on ${expected} (got ${j.results?.[0]?.slug}, key ${JSON.stringify(j.keyNouns)} covered ${j.keyNounsCovered})`);
  }
  if (!stockToolServed("stock-history")) {
    for (const q of STOCK_GAP) {
      const f = await findAnswer(q), r = await routeAnswer(q);
      ok(f.capabilityGap === "stock-price-history" && f.capabilityGapCovered === false && findMiss(f), `find "${q}" is a miss named stock-price-history (top ${f.results?.[0]?.slug || "none"}, gap ${f.capabilityGap})`);
      ok(r.capabilityGap === "stock-price-history" && r.weakMatches === true && (r.results || []).every((x) => x.weak === true), `route "${q}" is a miss named stock-price-history (top ${r.results?.[0]?.slug || "none"}, gap ${r.capabilityGap})`);
    }
    for (const q of ["token price history", "crypto price history", "BTC price history", "treasury yield history"]) {
      const f = await findAnswer(q), r = await routeAnswer(q);
      ok(!("capabilityGap" in f) && !("capabilityGap" in r) && !findMiss(f) && r.weakMatches !== true, `"${q}" carries no gap field and reads as served on find and route`);
    }
  }

  // stock-quote is never listed (src/tools/stock-provider.js), whatever the provider switch says.
  if (!stockQuoteEnabled()) {
    for (const q of STOCK_PRICE_GAP) {
      const f = await findAnswer(q), r = await routeAnswer(q);
      ok(f.capabilityGap === "stock-price" && f.capabilityGapCovered === false && findMiss(f), `find "${q}" is a miss named stock-price (top ${f.results?.[0]?.slug || "none"}, gap ${f.capabilityGap})`);
      ok(r.capabilityGap === "stock-price" && r.weakMatches === true && (r.results || []).every((x) => x.weak === true) && /a stock's current price/.test(r.hint || ""),
        `route "${q}" is a miss named stock-price, every row weak, a token price never the pick (top ${r.results?.[0]?.slug || "none"}, gap ${r.capabilityGap}, weak ${r.weakMatches})`);
    }
    for (const q of STOCK_TOKEN_SERVED) {
      const f = await findAnswer(q), r = await routeAnswer(q);
      ok(!("capabilityGap" in f) && !("capabilityGap" in r) && f.results?.[0]?.slug === "stock-token-price" && r.results?.[0]?.slug === "stock-token-price" && r.weakMatches !== true,
        `"${q}" names the token: stock-token-price is served on find and route (find ${f.results?.[0]?.slug}, route ${r.results?.[0]?.slug}, weak ${r.weakMatches})`);
    }
  }

  for (const [q, expected] of PACK_TOP1) {
    const found = await packSlugs(q);
    ok(found[0] === expected, `pack top-1 for "${q}" is ${expected} (got ${found.join(",") || "none"})`);
  }

  // Field-shape lock: assert the same discovery-prominence guarantees the unit
  // test (test-find.js) makes on a synthetic catalog still hold on the live
  // catalog. callExample/example/required must precede description, and
  // required is always an array — never undefined.
  const shape = (await fetch(`${BASE}/api/find?q=extract%20article&k=1`).then((r) => r.json())).results?.[0];
  ok(shape && Array.isArray(shape.required), `live: required is an array (got ${JSON.stringify(shape?.required)})`);
  const keys = shape ? Object.keys(shape) : [];
  ok(keys.indexOf("callExample") < keys.indexOf("description"), `live: callExample precedes description (keys: ${keys.join(",")})`);
  ok(keys.indexOf("example") < keys.indexOf("description"), `live: example precedes description (keys: ${keys.join(",")})`);

  console.log(`\n${pass} passed`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
