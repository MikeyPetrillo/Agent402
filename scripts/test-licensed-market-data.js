// test-licensed-market-data - the router lists licensed market data and
// resells it only from a seller the operator has cleared
// (src/licensed-market-data.js).
//
//   (a) the classifier: listings named for stock, option and currency-market
//       prices are in the category; coins, tokenized stocks, other jobs about
//       a stock, goods on a shelf, exchange and reference rates, calculators
//       and every unrelated listing are not;
//   (b) this host's own tokenized-stock and crypto tools are not in it;
//   (c) dispatch eligibility: a listing in the category is listed_only with
//       the licensed_market_data detail whatever its evidence; the same
//       evidence on any other listing is eligible as before;
//   (d) the clearance list ships empty, and a digest on it (the environment
//       variable) makes that seller, and no other, eligible again; it lifts
//       no other hand-off family;
//   (e) listing visibility is untouched: the category rule that hides a route
//       from /api/route does not read these listings;
//   (f) the refusal text: the stock tools' not-offered answer and the
//       directory note name no seller, vouch for none and link the directory
//       page a buyer pays sellers from directly.
//
//   node scripts/test-licensed-market-data.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { oursMs } from "./lib/ours-clock.js";

const savedEnv = { cleared: process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES, provider: process.env.STOCK_DATA_PROVIDER };
delete process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES;
delete process.env.STOCK_DATA_PROVIDER;

const LMD = await import("../src/licensed-market-data.js");
const { handOffFamilyOf, handOffGap, capabilityGapLabel, CAPABILITY_GAPS } = await import("../src/capability-gaps.js");
const { dispatchEligibility, DISPATCH_DETAILS, DISPATCH_REASONS } = await import("../src/dispatch-eligibility.js");
const { routeExcludedCategory } = await import("../src/route-category.js");
const SP = await import("../src/tools/stock-provider.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SELLER = "https://quotes.seller-a.example";
const OTHER = "https://seller-b.example";
const rowOf = (slug, name, extra = {}) => ({ slug, name, route: `/api/${slug}`, url: `${SELLER}/api/${slug}`, seller: SELLER, ...extra });
const familyOf = (slug, name, extra) => handOffFamilyOf(rowOf(slug, name, extra))?.id ?? null;

// ------------------------------------------------------------------ (a) the classifier
const POSITIVE = [
  // equities
  ["stock-quote", "Stock quote"], ["stock-price", "GET /stock-price"], ["x", "Stock price: live quote by ticker symbol"], ["finance-stock-price", "GET /finance/stock-price"],
  ["stock-history", "Stock historical bars"], ["equity-eod", "Equity EOD bars"], ["x", "Share price history"], ["stock-ohlc", "x"], ["stockQuote", "x"], ["stock_candles", "x"],
  ["etf-prices", "ETF prices"], ["x", "Realtime equities snapshot"], ["stocks-intraday", "x"], ["v1-stock-prices", "Stock prices"], ["hotel-co", "Hotel stock prices"],
  // quotes
  ["market-quote", "x"], ["x", "Quote by ticker"], ["ticker-quotes", "x"], ["x", "Securities quotes"],
  // options
  ["options-chain", "Options chain"], ["x", "Option greeks"], ["stock-options", "x"], ["x", "Options flow"], ["equity-options-quotes", "x"], ["optionsChain", "x"],
  // currencies
  ["fx-quote", "FX quote"], ["x", "Currency pair prices"], ["x", "Live forex ticks"], ["fx-spot", "x"], ["forex-candles", "Forex OHLC bars"], ["fx-live-board", "Live FX board"], ["x", "Realtime forex bid and ask"],
];
for (const [slug, name] of POSITIVE) ok(familyOf(slug, name) !== null, `a listing ${slug} / "${name}" is licensed market data, never resold (${familyOf(slug, name) ?? "none"})`);

const CONTROLS = [
  // coins and tokens, tokenized stocks included
  ["stock-token-price", "Tokenized stock token pool price"], ["tokenized-stock-price", "Tokenized stock price"], ["crypto-price", "Crypto price"], ["token-price-history", "Token price history statistics (USD)"],
  ["btc-exchange-rate", "Bitcoin exchange rate"], ["dex-quote", "DEX quote"], ["crypto-options-chain", "Crypto options chain"], ["eth-usd-rate", "ETH price in USD"], ["stablecoin-fx-rates", "Stablecoin FX rates"],
  ["crypto-history", "Crypto price history statistics"], ["coin-quote", "Coin quote"], ["x", "On chain stock token quote"],
  // other jobs about a stock
  ["stock-news", "Stock news"], ["stock-price-target", "Analyst price target for a stock"], ["watch-field", "Watch a price or stock status on a page"], ["stock-split-history", "Stock split history"], ["dividend-history", "Stock dividend history"], ["insider-history", "Stock insider trade history"], ["etf-holdings", "ETF holdings"],
  ["stock-sentiment", "Stock sentiment"], ["stock-price-forecast", "Stock price forecast"], ["sec-filings", "SEC filings for a ticker"], ["ticker-lookup", "Ticker symbol lookup"], ["stock-screener", "Stock screener"],
  ["stock-price-prediction", "Stock price prediction"],
  // "stock" as goods or pictures
  ["product-stock", "Product price and stock"], ["inventory", "Stock availability and prices by SKU"], ["stock-photos", "Stock photo prices"], ["store-stock", "Store stock and price check"],
  // exchange rates, reference rates and conversion; an options calculator or calendar
  ["exchange-rates", "Exchange rates"], ["forex-rates", "Forex rates"], ["currency-rates", "Currency rates"], ["fx-rate", "Currency exchange rate"], ["fx-historical", "Historical FX rate by date"],
  ["live-fx-rates", "Live central bank reference rates"], ["fx-quote", "Convert currencies at live reference rates"], ["fx-convert", "FX conversion"],
  ["option-greeks", "Option price and greeks calculator"], ["options-expiry", "Options expiration calendar"], ["x", "Options chain (Black Scholes pricer)"],
  // a coin word in another field of the same listing
  ["market-quote", "Crypto spot quote"], ["stocks-price", "On chain stock price feed"], ["options-greeks", "BTC options greeks"], ["stock-quote", "Stock quote", { category: "crypto" }],
  // unrelated words
  ["currency-convert", "Currency converter"], ["sound-fx", "Sound FX generator"], ["shipping-options", "Shipping options price"], ["quote", "GET /quote"], ["price-quote", "Insurance price quote"],
  ["quote-of-the-day", "Quote of the day"], ["exchange-email", "Exchange mailbox rates of delivery"], ["interest-rates", "Interest rates"], ["mortgage-rates", "Mortgage rates"],
  // other categories
  ["weather", "Weather forecast"], ["gas-price", "Gas price"], ["treasury-yield-history", "Treasury yield history"], ["gold-price", "Gold price"], ["company-financials", "Company financials"],
  ["prediction-market-odds", "Prediction market prices"], ["market-data", "Market data"], ["price", "Price"], ["ticker", "Ticker"], ["share-of-voice", "Share of voice history"], ["api-call-options", "Call options for the API"],
];
for (const [slug, name, extra] of CONTROLS) ok(familyOf(slug, name, extra) === null, `CONTROL a listing ${slug} / "${name}"${extra ? ` ${JSON.stringify(extra)}` : ""} is bought as before (${familyOf(slug, name, extra) ?? "none"})`);

// The seller-declared category is read; a description and the tags are not.
ok(familyOf("quote", "Quote", { category: "stock price" }) === "licensed-market-data", "a listing whose seller-declared category is \"stock price\" is in the category");
ok(familyOf("quote", "Quote", { category: "finance" }) === null && familyOf("quote", "Quote", { category: "crypto price" }) === null, "CONTROL a category of finance or crypto price is not");
ok(familyOf("quote", "Quote", { description: "Live stock quotes and options chains for any ticker.", tags: ["stock quote", "options chain", "forex rates"] }) === null, "the rule reads the slug, the name and the category, not the description or the tags");
// A router row carries the seller's own slug as matchSlug.
ok(handOffFamilyOf({ slug: "tool-1", matchSlug: "stock-quote", name: "x", url: `${SELLER}/a` })?.licensed === true, "a router row is read on the seller's own slug (matchSlug) too");
// Another family's product with a stock word keeps its own family.
ok(familyOf("x", "stock Flight fare prices") === "flight-fares", "a name another family names keeps that family");
// Never throws, and stays bounded on hostile text.
for (const bad of [null, undefined, 7, "stock quote", {}, { slug: 5, name: {} }, { slug: ["stock-quote"], category: 9 }]) {
  let threw = null, v;
  try { v = handOffFamilyOf(bad); } catch (e) { threw = e; }
  ok(!threw && v === null, `a malformed row ${JSON.stringify(bad)} is read without throwing`);
}
{
  const t0 = oursMs();
  for (const s of [`${"stock ".repeat(400)}quote`, `${"options ".repeat(300)}chain`, `fx ${"rates ".repeat(400)}`, `${"forex ".repeat(300)}quote`]) { LMD.licensedMarketDataNamed(` ${s} `); LMD.licensedMarketDataKind([` ${s} `, ` ${s} `]); handOffFamilyOf(rowOf(s, s, { category: s })); }
  const tookMs = oursMs() - t0; // this thread's own time, so a loaded host does not widen it
  ok(tookMs < 200, `hostile repeats are read in bounded time (${Math.round(tookMs)} ms)`);
}
// The narrow stock families are inside the category, so nothing they name escapes its controls.
for (const id of ["stock-price", "stock-price-history"]) {
  const g = CAPABILITY_GAPS.find((x) => x.id === id);
  ok(g?.licensed === true && g.handOff === LMD.HAND_OFF_LICENSED, `${id} is a licensed hand-off family`);
}
ok(capabilityGapLabel("licensed-market-data") === "licensed market data", "the family has a label for refusals");

// ------------------------------------------------------------------ (b) this host's own tools
{
  const { STOCK_TOKEN_TOOLS } = await import("../src/tools/stock-token-kit.js");
  const { CRYPTO_TOOLS } = await import("../src/tools/crypto-kit.js");
  const own = [...STOCK_TOKEN_TOOLS, ...CRYPTO_TOOLS];
  const hit = own.filter((t) => handOffFamilyOf({ slug: t.slug, name: t.name, category: t.category })).map((t) => t.slug);
  ok(own.some((t) => t.slug === "stock-token-price") && own.length >= 5 && hit.length === 0, `none of this host's ${own.length} tokenized-stock and crypto tools reads as licensed market data (${hit.join(", ") || "none"})`);
  // Our own rows never reach the rule at all: a local row is local_catalog.
  const local = dispatchEligibility({ local: true, routeText: { slug: "stock-quote", name: "Stock quote" } });
  ok(local.eligible === true && local.reason === "local_catalog", "a local catalog row is local_catalog whatever it is named");
}

// ------------------------------------------------------------------ (c) dispatch eligibility
const PASSING = { routable: true, networks: ["eip155:8453", "solana"], settled: 500, payers: 40, priceUsd: 0.01, spendChains: ["base", "solana"] };
const verdictOf = (slug, name, extra = {}, origin = SELLER) => dispatchEligibility({ ...PASSING, routeText: { slug, name, route: `/api/${slug}`, url: `${origin}/api/${slug}`, ...extra } });
{
  const control = verdictOf("tide-tables", "Tide tables");
  ok(control.eligible === true, `CONTROL a listing in no family with passing evidence is eligible (${control.reason})`);
  for (const [slug, name] of [["stock-quote", "Stock quote"], ["stock-price-history", "Stock price history"], ["options-chain", "Options chain"], ["fx-spot-quotes", "Forex spot quotes"], ["market-quote", "Market quote"]]) {
    const v = verdictOf(slug, name);
    ok(v.eligible === false && v.reason === "listed_only" && v.detail === "licensed_market_data" && v.chains.base?.reason === "listed_only" && v.chains.base?.detail === "licensed_market_data" && v.chains.solana?.eligible === false && !v.chains.base.unprovenTier,
      `${slug} with passing evidence is listed_only with the licensed_market_data detail on every chain (${v.reason}/${v.detail})`);
  }
  ok(verdictOf("stock-quote", "Stock quote", {}, SELLER).reason === "listed_only" && dispatchEligibility({ ...PASSING, settled: 0, payers: 0, routeText: rowOf("stock-quote", "Stock quote") }).chains.base?.unprovenTier !== true, "a thin history is not admitted to the unproven lane either");
  ok(dispatchEligibility({ ...PASSING, routable: false, routeText: rowOf("stock-quote", "Stock quote") }).reason === "listed_only", "the rule outranks a failed crawl");
  // A seller that states a source in its own words is not cleared by it.
  for (const description of ["Sourced under license from the exchange. Redistribution permitted.", "Scraped from a consumer finance site.", ""]) {
    const v = verdictOf("stock-quote", "Stock quote", { description });
    ok(v.eligible === false && v.detail === "licensed_market_data", `a listing that says ${JSON.stringify(description.slice(0, 40))} about its source is not eligible: a listing cannot clear itself`);
  }
  for (const [slug, name] of [["stock-token-price", "Tokenized stock token pool price"], ["crypto-price", "Crypto price"], ["currency-convert", "Currency converter"], ["exchange-rates", "Exchange rates"], ["stock-news", "Stock news"], ["weather", "Weather forecast"]]) {
    const v = verdictOf(slug, name);
    ok(v.eligible === true && v.detail === undefined, `CONTROL ${slug} with the same evidence is eligible as before (${v.reason})`);
  }
  // A seller-level verdict (no route row) is never decided by one route's category.
  ok(dispatchEligibility({ ...PASSING, seller: SELLER }).eligible === true, "CONTROL a seller-level verdict is not touched by the rule");
  ok(typeof DISPATCH_DETAILS.licensed_market_data === "string" && /pay the seller directly/.test(DISPATCH_DETAILS.licensed_market_data) && !/https?:/.test(DISPATCH_DETAILS.licensed_market_data), "the detail is documented, says the listing stays and names no host");
  ok(typeof DISPATCH_REASONS.listed_only === "string", "listed_only keeps its documented reason");
}

// ------------------------------------------------------------------ (d) the clearance list
{
  ok(LMD.__shippedClearedCountForTests() === 0 && LMD.marketDataClearedCount() === 0, "the clearance list ships empty");
  ok(LMD.marketDataSellerCleared(SELLER) === false && LMD.marketDataSellerCleared("") === false && LMD.marketDataSellerCleared(null) === false, "no seller is cleared by default");
  ok(handOffGap("aapl stock price")?.id === "stock-price" && handOffGap("stock price history")?.id === "stock-price-history", "with none cleared, a stock price task is refused before any seller is resolved");
  process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES = ` ${LMD.__digestForTests("seller-a.example")} , not-a-digest, `;
  try {
    ok(LMD.marketDataClearedCount() === 1, "one well-formed digest is read from the environment; a malformed entry is ignored");
    ok(LMD.marketDataSellerCleared(SELLER) && LMD.marketDataSellerCleared("seller-a.example") && LMD.marketDataSellerCleared("https://seller-a.example/x?y=1"), "the cleared domain and its subdomains match");
    ok(!LMD.marketDataSellerCleared(OTHER) && !LMD.marketDataSellerCleared("https://seller-a.example.evil.example") && !LMD.marketDataSellerCleared("https://notseller-a.example"), "CONTROL another seller and a lookalike host do not");
    for (const [slug, name] of [["stock-quote", "Stock quote"], ["options-chain", "Options chain"], ["fx-spot-quotes", "Forex spot quotes"], ["stock-price-history", "Stock price history"]]) {
      const cleared = verdictOf(slug, name), other = verdictOf(slug, name, {}, OTHER);
      ok(cleared.eligible === true && cleared.detail === undefined, `cleared seller: ${slug} is eligible (${cleared.reason})`);
      ok(other.eligible === false && other.reason === "listed_only" && other.detail === "licensed_market_data", `CONTROL an uncleared seller's ${slug} is still listed_only (${other.reason})`);
    }
    // An explicit seller argument is read when the row carries no url.
    ok(dispatchEligibility({ ...PASSING, seller: SELLER, routeText: { slug: "stock-quote", name: "Stock quote" } }).eligible === true, "the seller passed beside a row with no url is looked up on the list");
    ok(handOffFamilyOf({ slug: "tool-1", matchSlug: "stock-quote", name: "x", url: `${SELLER}/a` }) === null, "a cleared seller's router row (matchSlug) is cleared too");
    // Clearance lifts this category only.
    ok(handOffFamilyOf(rowOf("sms-send", "Send SMS"))?.id === "sms" && handOffFamilyOf(rowOf("youtube-transcript", "YouTube transcript"))?.id === "youtube-transcript", "CONTROL clearance lifts no other hand-off family");
    ok(handOffGap("aapl stock price") === null && handOffGap("bulk sms")?.id === "sms", "with a seller cleared, a stock price task goes on to the candidates (each judged alone); other hand-off tasks are refused as before");
  } finally { delete process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES; }
  ok(LMD.marketDataClearedCount() === 0 && verdictOf("stock-quote", "Stock quote").eligible === false, "with the variable unset the list is empty again");
}

// ------------------------------------------------------------------ (e) listing visibility
for (const [slug, name] of POSITIVE.slice(0, 12)) {
  ok(routeExcludedCategory(rowOf(slug, name, { description: "Returns the latest price for a ticker symbol." })) === null, `${slug} / "${name}" is in no excluded category: /api/route and the index keep listing it`);
}

// ------------------------------------------------------------------ (f) the refusal text
{
  const note = LMD.marketDataDirectoryNote("stock quote", "https://host.example/");
  ok(/Independent sellers/.test(note) && /each is responsible for its own data and terms/.test(note) && /a listing is not an endorsement/.test(note) && /pays a listed seller directly/.test(note), `the note says the sellers are independent, responsible for their own data and terms, and not endorsed (${note})`);
  ok(note.endsWith("https://host.example/marketplace/tools?q=stock+quote") && LMD.marketDataDirectoryUrl("stock price history") === "/marketplace/tools?q=stock+price+history", "it ends with the directory link, absolute with a base and relative without");
  ok(!/\/api\/route|route-execute|route-and-execute/.test(note), "it links the directory page a buyer pays sellers from, not the surface that offers a routed purchase");
  ok(LMD.marketDataDirectoryUrl("a&b <c>", "https://host.example") === "https://host.example/marketplace/tools?q=a%26b+%3Cc%3E", "the search words are encoded");
  ok(LMD.marketDataDirectoryUrl("x", "https://host.example///") === "https://host.example/marketplace/tools?q=x" && LMD.marketDataDirectoryUrl("x", "https://host.example/a//b") === "https://host.example/a//b/marketplace/tools?q=x" && LMD.marketDataDirectoryUrl("x", "///") === "/marketplace/tools?q=x", "a base's closing slashes are dropped, and only those");
  {
    const t1 = oursMs();
    const long = LMD.marketDataDirectoryUrl("x", `${"/".repeat(200_000)}a`);
    const tookMs = oursMs() - t1;
    ok(long.endsWith("a/marketplace/tools?q=x") && tookMs < 200, `a base that is a long run of slashes not at its end is read in one pass (${Math.round(tookMs)} ms)`);
  }
  const hosts = (s) => (s.match(/https?:\/\/[^\s/"']+/g) || []).filter((h) => h !== "https://host.example");
  ok(hosts(note).length === 0 && !/\b(?:recommend|trusted|verified|vetted|best|reliable|accurate|official)\b/i.test(note), "it names no seller and vouches for none");
  ok(!/\u2014|\u2013/.test(note + LMD.HAND_OFF_LICENSED + DISPATCH_DETAILS.licensed_market_data), "no dash punctuation in the public wording");

  for (const [slug, q] of [["stock-quote", "stock+quote"], ["stock-history", "stock+price+history"], ["skill-anything", "stock+price"]]) {
    const e = SP.stockNotOffered({ slug, baseUrl: "https://host.example" });
    ok(e.statusCode === 503 && e.notOffered === true && /^This tool is not currently offered on this server\. /.test(e.message), `${slug}: still the 503 not-offered refusal (${e.statusCode})`);
    ok(e.directory === `https://host.example/marketplace/tools?q=${q}` && e.message.includes(e.directory) && /Independent sellers/.test(e.message) && hosts(e.message).length === 0, `${slug}: it points to the directory search for it and names no seller (${e.directory})`);
  }
  const bare = SP.stockNotOffered();
  ok(bare.statusCode === 503 && bare.directory === "/marketplace/tools?q=stock+price" && bare.message.includes(bare.directory), "with no slug or base the link is relative and searches stock price");
  // The handlers' own refusal (an in-process call) carries the same words.
  for (const [name, fn] of [["quote", () => SP.quote("AAPL")], ["dailyBars", () => SP.dailyBars("AAPL", { sessions: 5 })]]) {
    let e = null;
    try { await fn(); } catch (err) { e = err; }
    ok(e?.statusCode === 503 && e.notOffered === true && /Independent sellers/.test(e.message) && /\/marketplace\/tools\?q=/.test(e.message), `${name} with no provider refuses 503 and points to the directory (${e?.statusCode})`);
  }
}

if (savedEnv.cleared !== undefined) process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES = savedEnv.cleared;
if (savedEnv.provider !== undefined) process.env.STOCK_DATA_PROVIDER = savedEnv.provider;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
