// Licensed market data: listed, never resold by the router unless cleared.
//
// A stock, option or currency-market price usually starts at an exchange or a
// data vendor whose license decides who may pass it on. A buyer who pays a
// listed seller directly buys the data from that seller. The router is
// different: it takes the buyer's payment, pays the seller and hands the
// answer on, which is reselling it. So a listing in this category stays in the
// index for direct purchase, and the router buys it only from a seller whose
// data license this host's operator has read and cleared.
//
// THE RULE (read by handOffFamilyOf in src/capability-gaps.js, which
// dispatchEligibility, the resolver and route-and-execute all ask):
//   - a listing whose slug, name or seller-declared category names licensed
//     market data (licensedMarketDataNamed below) is not router-dispatchable;
//   - unless its seller is on the clearance list (marketDataSellerCleared)
//     or the route itself is on the route list (marketDataRouteCleared).
// A listing named for an exchange in a country under comprehensive sanctions
// is never cleared, by this list or any other (RESTRICTED_VENUE below).
// The default is NOT cleared. A listing cannot clear itself: the index holds
// no verified source field, and a source a seller writes in its own text (or
// leaves out) is a claim nobody here has read a license for, so a stated
// source, a scraped or consumer-site source and no source at all are treated
// alike. Only the operator's lists clear a seller or a route.
//
// THE CLEARANCE LIST names no one: each entry is the sha256 (first 20 hex) of
// a lowercased registrable domain, the digest src/router-listed-only.js uses.
// It ships empty. ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES adds digests (comma
// separated) at runtime. A host matches when it, or any parent of it with at
// least two labels, hashes to a listed digest.
//
// ONE ROUTE can be cleared without its seller: a seller that sells a public
// source's figures beside a licensed feed is cleared route by route, so the
// first does not carry the second. The route list is read beside the seller
// list and is as anonymous: each entry is the sha256 (first 20 hex) of
// "<METHOD> <origin><path>" (marketDataRouteKey below: the method in capitals,
// the scheme and host lowercased, the path as served, no query). It ships
// empty; ROUTER_MARKET_DATA_CLEARED_ROUTE_HASHES adds digests (comma
// separated). A route on it is cleared whatever its seller's standing on the
// seller list, and no other route of that seller is. An operator prints
// either digest with scripts/market-data-clearance-hash.js.
//
// WHAT IS IN THE CATEGORY, read on one field at a time (never a description
// and never the tags, which are free text a seller can stuff):
//   equities   a stock, equity, share-price or ETF word beside a price, quote
//              or series word ("stock-quote", "Equity EOD bars", "ETF prices")
//   quotes     a market, ticker, symbol or security quote ("market-quote",
//              "Quote by ticker")
//   options    an options chain, greeks, flow, quotes, contracts, strikes or
//              expirations, or stock, equity, index or ETF options
//   currencies a forex or FX word beside a live-market word (quotes, ticks,
//              candles, spot, a live board) or a currency pair's quotes
// WHAT IS NOT (each has a control in scripts/test-licensed-market-data.js):
//   - coins and tokens, tokenized stocks included, read on every field of
//     the listing: an on-chain pool price is read from a public chain, not
//     from an exchange feed (this host's own stock-token-price reads pools,
//     src/tools/stock-token-kit.js);
//   - other jobs about a stock that are not its price: filings, news,
//     earnings, dividends, splits, insiders, holdings, sentiment, forecasts;
//   - "stock" as goods on a shelf (a product's price and stock) and stock
//     photos or footage;
//   - an exchange rate, a currency rate or a currency conversion: most such
//     listings serve a central bank's public reference rates;
//   - an options calculator or pricing model, which computes from inputs,
//     and an expiration calendar, a guide, a course or a worksheet for sale;
//   - "stock" and "equity" in another sense: a cutting-stock plan, grain
//     stocks, a shop's price and stock, shipping and suppliers, home equity,
//     a trading model's equity curve, figures the caller supplies, a survey;
//   - a listing whose slug or name (never its category) names a public
//     source kind and no live-feed word (PUBLIC_RECORDS, PUBLIC_RATES and
//     LIVE_FEED below): a securities regulator's filings and statistics, a
//     deposit insurer's bank figures, an on-chain pool's or vault's price,
//     and for a currency listing a treasury's or a reserve bank's rates;
//   - options and prices named for a venue that lists only coins.
// WHAT STAYS IN WHATEVER ELSE THE LISTING SAYS (RESTRICTED_VENUE below): a
// listing named for an exchange in a country under comprehensive sanctions,
// or for that country's market, beside a market-data word. No coin word, no
// public-source word and no clearance list lifts it.
// WHEN A LISTING SAYS BOTH, IT STAYS IN: a set-aside reads the field that
// names the data, so a second field that names it with no set-aside of its
// own keeps the listing in, and a public-source word beside a live-feed word
// (quotes, ticks, bars, a chain) lifts nothing.
// The patterns stay narrow: a served listing read as licensed data by mistake is
// a buyer turned away.
// A change here changes what the router buys: add a positive AND a control.
import { createHash } from "node:crypto";
import { hostOf } from "./router-listed-only.js";

const digest = (s) => createHash("sha256").update(s).digest("hex").slice(0, 20);

// One entry per cleared registrable domain, as a digest and nothing else.
// Empty at ship: no seller's market-data license has been read yet.
const CLEARED = Object.freeze([]);

export const MARKET_DATA_CLEARED_ENV = "ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES";
// One entry per cleared route, as a digest and nothing else. Empty at ship.
const CLEARED_ROUTES = Object.freeze([]);
export const MARKET_DATA_CLEARED_ROUTES_ENV = "ROUTER_MARKET_DATA_CLEARED_ROUTE_HASHES";

let envRaw = null, envSet = new Set(CLEARED);
const cache = new Map();
const CACHE_MAX = 5000;
function clearedSet(env = process.env) {
  const raw = String(env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES || "");
  if (raw !== envRaw) {
    envRaw = raw;
    envSet = new Set([...CLEARED, ...raw.split(",").map((s) => s.trim().toLowerCase()).filter((s) => /^[0-9a-f]{20}$/.test(s))]);
    cache.clear();
  }
  return envSet;
}

let routeEnvRaw = null, routeEnvSet = new Set(CLEARED_ROUTES);
function clearedRouteSet(env = process.env) {
  const raw = String(env.ROUTER_MARKET_DATA_CLEARED_ROUTE_HASHES || "");
  if (raw !== routeEnvRaw) {
    routeEnvRaw = raw;
    routeEnvSet = new Set([...CLEARED_ROUTES, ...raw.split(",").map((s) => s.trim().toLowerCase()).filter((s) => /^[0-9a-f]{20}$/.test(s))]);
  }
  return routeEnvSet;
}

/** How many clearances the operator has given, sellers and single routes
 *  together (the shipped lists plus the env). */
export function marketDataClearedCount({ env = process.env } = {}) {
  return clearedSet(env).size + clearedRouteSet(env).size;
}

const KEY_MAX = 2048;
/** The text a route is cleared by: "<METHOD> <origin><path>", or "" when the
 *  route cannot be read. `ref` is a listing ({ url, method }, or { seller or
 *  origin, route, method }) or a URL string; the method defaults to GET. The
 *  scheme and host are lowercased and a default port dropped (the URL
 *  parser's own origin), the path is kept as served, and a query or a
 *  fragment is not part of it. */
export function marketDataRouteKey(ref, methodArg) {
  const row = ref && typeof ref === "object" ? ref : { url: ref };
  const method = String(methodArg ?? row.method ?? "GET").trim().toUpperCase();
  if (!/^[A-Z]{1,12}$/.test(method)) return "";
  const text = (v) => (typeof v === "string" && v.length <= KEY_MAX ? v.trim() : "");
  let u = null;
  try {
    const full = text(row.url), base = text(row.seller) || text(row.origin), route = text(row.route);
    if (/^https?:\/\//i.test(full)) u = new URL(full);
    else if (/^https?:\/\//i.test(base) && route.startsWith("/") && !route.startsWith("//")) u = new URL(new URL(base).origin + route);
  } catch { return ""; }
  if (!u || !/^https?:$/.test(u.protocol) || !u.hostname || u.username || u.password) return "";
  return `${method} ${u.origin}${u.pathname}`;
}

/** The digest a route is listed by, or "" when the route cannot be read. */
export function marketDataRouteDigest(ref, method) {
  const key = marketDataRouteKey(ref, method);
  return key ? digest(key) : "";
}

/** True when the operator has cleared this one route. Read from the
 *  listing's own URL and method: nothing a listing says clears it. */
export function marketDataRouteCleared(ref, { env = process.env } = {}) {
  const set = clearedRouteSet(env);
  if (!set.size) return false;
  const d = marketDataRouteDigest(ref);
  return d !== "" && set.has(d);
}

/** True when the operator has read and cleared this seller's market-data
 *  license. `ref` is a URL, an origin, a seller key or a bare host. */
export function marketDataSellerCleared(ref, { env = process.env } = {}) {
  const set = clearedSet(env);
  if (!set.size) return false;
  const host = hostOf(ref);
  if (!host) return false;
  const hit = cache.get(host);
  if (hit !== undefined) return hit;
  const labels = host.split(".");
  let out = false;
  for (let i = 0; i <= labels.length - 2 && !out; i++) out = set.has(digest(labels.slice(i).join(".")));
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(host, out);
  return out;
}

// ---- the classifier ----
// Each pattern reads one normalized field: lowercase words separated by one
// space, padded with a space at each end (src/capability-gaps.js normName).
// A cheap gate first: no pattern below matches text with none of these.
const STEM_GATE = /stock|equit|share|etf|option|forex|fx|currency pair|quote/;
// Coins and tokens, tokenized stocks included, and markets that are not
// securities markets: a different category. Read on EVERY field of the
// listing, so a slug that says "market-quote" beside a name that says
// "Crypto spot quote" is not matched.
const NOT_SECURITIES = / (?:coins?|crypto|cryptos|cryptocurrency|cryptocurrencies|altcoins?|tokens?|tokenized|tokenised|bitcoin|btc|ethereum|eth|ether|solana|sol|dogecoin|doge|litecoin|ltc|xrp|cardano|ada|bnb|usdc|usdt|stablecoins?|defi|dex|onchain|on chain|nft|nfts|memecoins?|perps?|perpetuals?|prediction|predictions|polymarket|betting|odds|deribit|okx|bybit|binance|xstocks) /;
// Another job about a stock, or "stock" meaning goods or pictures.
const OTHER_STOCK_JOB = / (?:split|splits|dividend|dividends|earnings|insider|insiders|filing|filings|news|sentiment|forecast|forecasts|holdings|portfolio|portfolios|ownership|buyback|buybacks|screener|photo|photos|image|images|footage|video|videos|inventory|warehouse|availability|restock|product|products|sku|skus|item|items|store|shop|retail|supply|livestock|buy box|ecom|ecommerce|e commerce|commerce|shipping|delivery price|freight|suppliers?|serial numbers?|cutting stock|grain stocks?|prices? and stock|surveys?|closed positions?|trading models?|equity curves?|home equity|negative equity|caller supplied|stock checks?|stock levels?|stock status|in stock|out of stock|price targets?|analyst|analysts|consensus) /;
const EQUITY = / (?:stock|stocks|equity|equities|share prices?|etf|etfs) /;
const PRICE_DATA = / (?:price|prices|quote|quotes|history|historical|historic|bars|candles|candlesticks?|ohlc|ohlcv|eod|intraday|realtime|real time|tick|ticks|snapshot|snapshots|market data|chart|charts) /;
const MARKET_QUOTE = / (?:market|ticker|symbol|security|securities) quotes? | quotes? (?:by|for) (?:a |the )?(?:ticker|symbol) /;
const OPTIONS = / options? (?:chain|chains|greeks|flow|quote|quotes|contract|contracts|expiration|expirations|expiry|strike|strikes|open interest|implied volatility) | (?:stock|stocks|equity|equities|index|etf) options? /;
// A pricing model or a calculator computes from the caller's inputs, and an
// expiration calendar or a guide is not a price: no market data.
const OPTIONS_MATH = / (?:calculator|calculators|calculate|calculates|pricer|pricers|black scholes|simulator|simulation|backtest|backtests|calendar|calendars|guide|guides|workbook|spreadsheet|worksheet|tutorial|tutorials|course|courses|how to|explained) /;
// Currency MARKET data: a forex or FX word beside a live-market word, or a
// currency pair's quote. An exchange rate, a currency rate and a conversion
// are not matched: most such listings serve a central bank's public reference
// rates, and the listing's name does not say which it is (a known gap).
const FX_WORD = / (?:forex|fx) /;
const FX_MARKET = / (?:quote|quotes|tick|ticks|candles|candlesticks?|ohlc|ohlcv|spot|live|realtime|real time|intraday|bid|ask|board) /;
const FX_PAIR = / currency pairs? (?:quote|quotes|price|prices|tick|ticks|candles) /;
// Read on EVERY field: a slug that says "live-fx-rates" beside a name that
// says the rates are a central bank's reference rates is not matched.
const FX_REFERENCE = / (?:ecb|reference|central bank|national bank|official|convert|converts|conversion|converter) /;

// A public source kind, read on the slug and the name only. For a stock, a
// quote or an options listing: a securities regulator, a deposit insurer, a
// housing or farm agency, and an on-chain pool or vault (a dark pool is an
// equities venue, and "sec" after a number is seconds). For a currency listing: a treasury's or a reserve bank's
// published rates (FX_REFERENCE above already reads a central bank's).
const PUBLIC_RECORDS = / (?:(?<! [0-9] | [0-9][0-9] )sec|edgar|fdic|fhfa|usda|(?<!dark )pools?|vaults?) /;
const PUBLIC_RATES = / (?:treasury|federal reserve) /;
// The words of a live exchange feed. A listing that carries one is not set
// aside for a public-source word: it says both, so it stays in.
const LIVE_FEED = / (?:quote|quotes|ticker|tickers|symbol|symbols|realtime|real time|intraday|tick|ticks|candles|candlesticks?|ohlc|ohlcv|bars|eod|bid|ask|chain|chains|greeks|flow|order book|level 2) /;
// An exchange in a country under comprehensive sanctions, or that country's
// market. Beside a market-data word it keeps the listing in the category
// whatever else the listing says, and no clearance list lifts it.
const RESTRICTED_VENUE = / (?:moex|spbex|moscow|russia|russian|tehran|iran|iranian|damascus|syria|syrian|pyongyang|north korea|north korean|havana|cuba|cuban|minsk|belarus|belarusian) /;
const RESTRICTED_EXCHANGE = / (?:moex|spbex) /;
const MARKET_WORD = / (?:stock|stocks|equity|equities|shares?|etf|etfs|securities|bonds?|futures|options?|forex|fx|index|indices) /;
const QUOTE_WORD = / quotes? /;
/** The kind licensedMarketDataKind answers for such a listing. */
export const RESTRICTED_VENUE_KIND = "restricted-venue";

/** A cheap gate on a raw field: false means no reading of it can name the
 *  category, so the caller need not normalize it. */
export const mayNameMarketData = (raw) => typeof raw === "string" && /stock|equit|share|etf|option|forex|fx|currency|quote|moex|spbex|mosc|russia|tehran|iran|damasc|syria|pyongyang|korea|havana|cuba|minsk|belarus/i.test(raw);

/** The part of the category ONE normalized field names, or null. */
export function licensedMarketDataNamed(n) {
  if (typeof n !== "string" || !STEM_GATE.test(n) || NOT_SECURITIES.test(n)) return null;
  if (OPTIONS.test(n) && !OPTIONS_MATH.test(n)) return "options";
  if (EQUITY.test(n) && PRICE_DATA.test(n) && !OTHER_STOCK_JOB.test(n)) return "equities";
  if (MARKET_QUOTE.test(n)) return "quotes";
  if ((FX_WORD.test(n) && FX_MARKET.test(n)) || FX_PAIR.test(n)) return FX_REFERENCE.test(n) ? null : "currencies";
  return null;
}

/** True when a listing is named for an exchange in a country under
 *  comprehensive sanctions, or for that country's market, beside a
 *  market-data word, read over every field: the exchange's own name or a
 *  securities word in one field, and a price, quote or series word in one.
 *  Such a listing is in the category whatever else it says, and neither
 *  clearance list lifts it. */
export function restrictedVenueNamed(readings) {
  const all = readings.filter((n) => typeof n === "string");
  if (!all.some((n) => RESTRICTED_VENUE.test(n))) return false;
  return all.some((n) => RESTRICTED_EXCHANGE.test(n) || MARKET_WORD.test(n)) && all.some((n) => PRICE_DATA.test(n) || QUOTE_WORD.test(n) || FX_MARKET.test(n));
}

/** The part of the category a listing names, read over all its fields (its
 *  slug and name in `readings`, its seller-declared category in
 *  `categoryReadings`, each normalized), or null: one field names it and no
 *  field says coins, tokens or another market. A public-source word is read
 *  on the slug and the name only, never the category. `otherSlugReadings`
 *  is the listing's second slug when it carries two (the served one and the
 *  seller's own): it names nothing here, and is read for the words that set
 *  a listing aside or keep it in. */
export function licensedMarketDataKind(readings, categoryReadings = [], otherSlugReadings = []) {
  const str = (n) => typeof n === "string";
  const named = categoryReadings.length ? [...readings, ...categoryReadings] : readings;
  const all = otherSlugReadings.length ? [...named, ...otherSlugReadings] : named;
  if (restrictedVenueNamed(all)) return RESTRICTED_VENUE_KIND;
  let kind = null;
  for (const n of named) if ((kind = licensedMarketDataNamed(n))) break;
  if (!kind) return null;
  // A public source named in a slug or the name, and no live-feed word in
  // any field: the listing says where its figures come from, and that is not
  // an exchange's feed. With a live-feed word it says both, and stays in.
  const source = kind === "currencies" ? PUBLIC_RATES : PUBLIC_RECORDS;
  if ([...readings, ...otherSlugReadings].some((n) => str(n) && source.test(n)) && !all.some((n) => str(n) && LIVE_FEED.test(n))) return null;
  readings = named;
  // What sets the whole listing aside, read on every field: coins or tokens,
  // and for a currency or options listing the words that make it a reference
  // rate or a calculator.
  const aside = kind === "currencies" ? FX_REFERENCE : kind === "options" ? OPTIONS_MATH : null;
  return readings.some((n) => typeof n === "string" && (NOT_SECURITIES.test(n) || (aside !== null && aside.test(n)))) ? null : kind;
}

// ---- the words every refusal uses ----
/** Why the router does not buy it, in the shape the other hand-off reasons take. */
export const HAND_OFF_LICENSED = "the router does not resell market data such as stock, option or currency-market prices from a seller whose data license it has not read and cleared";

const DIRECTORY_PATH = "/marketplace/tools";
// One pass from the end: a pattern for the same job reads a long run of
// slashes that does not end the text again from every slash in it.
const withoutClosingSlashes = (v) => { let i = v.length; while (i > 0 && v.charCodeAt(i - 1) === 47) i--; return v.slice(0, i); };
/** The index page that lists sellers a buyer pays directly, searched for `query`. */
export function marketDataDirectoryUrl(query = "stock price", baseUrl = "") {
  const q = String(query || "stock price").trim().slice(0, 120).split(/\s+/).map(encodeURIComponent).join("+");
  return `${withoutClosingSlashes(String(baseUrl || ""))}${DIRECTORY_PATH}?q=${q}`;
}
/** The one sentence pair that points a buyer to the directory. It names no
 *  seller and vouches for none. */
export function marketDataDirectoryNote(query = "stock price", baseUrl = "") {
  return `Independent sellers listed in the marketplace offer this kind of data; each is responsible for its own data and terms, and a listing is not an endorsement. A buyer pays a listed seller directly: ${marketDataDirectoryUrl(query, baseUrl)}`;
}

/** The family handOffFamilyOf answers for a listing in the category that no
 *  narrower family names. Not a member of CAPABILITY_GAPS: it reads listings,
 *  never a buyer's task. */
export const LICENSED_MARKET_DATA_FAMILY = Object.freeze({
  id: "licensed-market-data",
  label: "licensed market data",
  handOff: HAND_OFF_LICENSED,
  licensed: true,
});

export const __digestForTests = digest;
/** Test seam: how many digests the shipped lists hold (sellers, then routes). */
export const __shippedClearedCountForTests = () => CLEARED.length;
export const __shippedClearedRouteCountForTests = () => CLEARED_ROUTES.length;
