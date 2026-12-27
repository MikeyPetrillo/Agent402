// Capability gaps: tasks this host's own catalog does not do, for which a
// near-named tool would otherwise be picked. One explicit list, read by
// /api/find (src/find.js), /api/route (src/x402-index.js) and route-and-execute
// (src/tools/route-execute.js), so the three agree.
//
// A gap is narrow on purpose. A query is in a family only when it asks for
// that capability in so many words; every other query is ranked and served
// exactly as before. A query in a family is a miss ONLY when no candidate row
// is NAMED for the capability (its slug or name; a description never clears
// it, so text a listing adds to its description cannot take the pick). A row
// that is named for it, an outside seller's included, is the pick.
//
// Adding a family: an `asks` that reads the query, a `covers` that reads a
// row's slug and its name (each alone), `terms` the ranking also looks rows up by, and a case
// with controls in scripts/test-capability-gaps.js. Deterministic, bounded
// patterns over bounded text; no model, no network.

import { stockToolServed, stockQuoteEnabled } from "./tools/stock-provider.js";
import { segmentWords, routeExcludedCategory } from "./route-category.js";
import { asksAspectAlone, namesAspect } from "./find-scope.js";
import { HAND_OFF_LICENSED, LICENSED_MARKET_DATA_FAMILY, RESTRICTED_VENUE_KIND, licensedMarketDataKind, mayNameMarketData, marketDataSellerCleared, marketDataRouteCleared, marketDataClearedCount } from "./licensed-market-data.js";

const TEXT_MAX = 500;
// Lowercase, every run of other characters one space, padded with a space at
// each end so a pattern can ask for whole words.
const norm = (s) => ` ${String(s ?? "").slice(0, TEXT_MAX).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

// An IPv4 literal in the raw text reads as one word, so "where is 8.8.8.8"
// and "where is this IP" are one shape.
const IP_LITERAL_RE = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const LIT = "ipaddrlit";
const normQuery = (raw) => norm(String(raw ?? "").slice(0, TEXT_MAX).replace(IP_LITERAL_RE, ` ${LIT} `));

const IP_WORD = "(?:ip|ips|ipv4|ipv6)";
const ANY_IP_RE = new RegExp(` (?:${IP_WORD}|${LIT}) `);
// The thing asked about: "ip", "this IP address", "the ip 8.8.8.8", a literal.
// It ends the phrase or is followed by a word that keeps it the subject, so
// "ip camera", "ip whitelist", "ipv6 prefix" and "ip-info" are other things.
const DET = "(?:(?:an?|the|this|that|these|those|any|given|some|my|your|its) )?";
const IP_NOUN = `(?:${IP_WORD} (?:(?:address|addresses|addr) )?(?:${LIT} )?|${LIT} )`;
const AFTER = `(?=$|(?:${LIT}|lookup|lookups|is|are|was|in|on|by|with|using|via|from|and|or|to|located|location|geolocation|api|tool|service|please|now|come|comes|originate|originates|belong|belongs|based|geographically|physically|country|city|region|coordinates) )`;
const TARGET = `${DET}${IP_NOUN}${AFTER}`;
// What IP geolocation answers with (and, below, the time zone it implies).
const ATTR = "(?:country|countries|city|cities|region|continent|coordinates|coords|latitude|longitude|lat|latlong|latlng|lat long|lat lon|lat lng)";
const LOCATE = "(?:location|locations|locate|locating|locator|whereabouts)";
// The time zone or local time of an IP is read off its location: the same
// lookup. Asked of a place ("local time in Tokyo") or converted, it is not.
const TZ = "(?:time ?zones?|local time)";

// One word says both halves: geoip, geo ip, ip geo, ipgeo, ip2location.
const GEOIP_RE = / (?:geo ?ips?|geoip2|ip ?geo|ip2location|ip2geo|ip2country|ip2city) /;
// Geolocation in so many words (and its spelling in other languages), read
// with an IP word or literal anywhere in the query.
const GEOLOCATE_RE = / (?:geolocat[a-z]{1,8}|geo locat[a-z]{1,8}|geolo[ck]ali[sz][a-z]{0,10}) /;
const ASK_RES = [
  // "ip location", "ip address location", "ip lookup location", "ip based location"; never "ip location header".
  new RegExp(` ${IP_NOUN}(?:(?:based|lookup|to|physical|geographic|geographical|approximate) )?(?:geo )?(?:location|locations|locator) (?!headers? )`),
  // "location of an ip address", "locate this ip", "locate 8.8.8.8".
  new RegExp(` ${LOCATE} (?:(?:of|for|from|by) )?${TARGET}`),
  // "where is this IP", "where is 8.8.8.8", "where's this ip address from".
  new RegExp(` where (?:is|are|s|was|does|do) (?:(?:an?|the|this|that|these|those|any|given|some) )?${IP_NOUN}${AFTER}`),
  // "this ip is located", "ip addresses located in".
  new RegExp(` ${IP_NOUN}(?:(?:is|are|was) )?(?:(?:physically|geographically) )?(?:located|geolocated|situated) `),
  // "ip to city", "ip address to country code", "map an ip to coordinates".
  new RegExp(` ${IP_NOUN}(?:to|into|2) (?:(?:a|the|its) )?${ATTR} `),
  // "country of an ip", "lat long for an ip address", "latitude and longitude of ip".
  new RegExp(` ${ATTR} (?:(?:code|name|codes|names) )?(?:of|for|from|by) ${TARGET}`),
  // "which country is this IP in", "what city is 1.1.1.1 in".
  new RegExp(` (?:which|what) ${ATTR} (?:is|are|s|does|do|did) ${TARGET}`),
  // "ip country lookup", "ip city".
  new RegExp(` ${IP_NOUN}${ATTR} (?=$|(?:lookup|lookups|code|codes|name|finder|detection|check|api|and|or) )`),
  // "timezone of an ip address", "local time for ip 8.8.8.8", "time zone of 1.1.1.1".
  new RegExp(` ${TZ} (?:of|for|from|by|at) ${TARGET}`),
  // "what timezone is this ip in".
  new RegExp(` (?:which|what) ${TZ} (?:is|are|s|does|do|did) ${TARGET}`),
  // "ip to timezone", "ip timezone lookup".
  new RegExp(` ${IP_NOUN}(?:(?:to|into|2) (?:(?:a|the|its) )?)?${TZ} (?=$|(?:lookup|lookups|finder|detection|check|api|and|or) )`),
];
// A row named for it, slug or name each read alone: any wording above, or
// the short forms a slug takes ("ip-geo", "ip-to-country", "country-by-ip").
const NAMED_RES = [
  new RegExp(` ${IP_WORD} (?:(?:address|addr) )?(?:(?:to|2) )?(?:geo|location|locations|locator|locate|${ATTR}) (?!headers? )`),
  new RegExp(` (?:geo|${LOCATE}|${ATTR}) (?:of|for|from|by) (?:(?:an?|the) )?${IP_WORD} (?:(?:address|addresses|addr) )?$`),
  new RegExp(` (?:geo|locate) ${IP_WORD} (?:(?:address|addresses|addr) )?$`),
];
const asksIpGeolocation = (n) => GEOIP_RE.test(n) || (GEOLOCATE_RE.test(n) && ANY_IP_RE.test(n)) || ASK_RES.some((re) => re.test(n));

// ---- a coin's price on a past date ----
// The look-back tools here answer computed statistics (a return, a drawdown,
// a volatility) and never a past price itself, so a task that asks what a
// coin cost on a date has no tool.
//
// THE QUERY IS READ AS A POSITIVE SHAPE, word by word: one coin word, a price
// word, a past date (or "historical"), and the few function words in
// ASK_WORDS. ANY other word means the task is another job (a gas price, a
// peg, a chart, candles, a price history, a search, filings, news, SQL, a
// comparison, a token on a named chain) and it is ranked and served exactly
// as before. A missed gap is acceptable; a served task read as a gap is not,
// so a word is added to these lists only with controls in
// scripts/test-capability-gaps.js.
const COIN = "(?:coins?|crypto|cryptos|cryptocurrency|cryptocurrencies|altcoins?|tokens?|bitcoin|btc|ethereum|eth|ether|solana|sol|dogecoin|doge|litecoin|ltc|xrp|cardano|ada|bnb|usdc|usdt)";
const COIN_RE = new RegExp(` ${COIN} `);
const COIN_PRICE_RE = / (?:price|prices|priced|snapshot|snapshots) /;
const MONTH = "(?:january|february|march|april|may|june|july|august|september|october|november|december)";
const YEAR = "(?:19|20)\\d\\d";
const COIN_WORD_RE = new RegExp(`^${COIN}$`);
const PRICE_WORD_RE = /^(?:price|prices|priced|snapshot|snapshots)$/;
const HISTORICAL_WORD_RE = /^(?:historical|historic)$/;
const MONTH_WORD_RE = new RegExp(`^${MONTH}$`);
const YEAR_WORD_RE = new RegExp(`^${YEAR}$`);
const DAY_NUM_RE = /^\d{1,2}$/;
const COUNT_RE = /^\d{1,4}$/;
const SPAN_RE = /^(?:days?|weeks?|months?|years?)$/;
// "on a date", "at a given date", "of a specific day", "on date" (a slug).
// "the" is not one of these: "price of the day" is today's price.
const DATE_PREP = new Set(["on", "at", "of", "for"]);
const DATE_DET = new Set(["a", "an", "any", "given", "specific", "certain", "particular", "past", "that"]);
// The function words a past-price question is written with. Nothing else.
const ASK_WORDS = new Set(["a", "an", "the", "of", "for", "on", "at", "in", "as", "what", "was", "is", "were", "s", "did", "back", "get", "give", "me", "show", "find", "lookup", "usd"]);
const ASK_MAX_WORDS = 16;
/** How many words a past date takes at `i`, or 0 when none starts there.
 *  A date that names year `thisYear` or a later one is not read as past
 *  ("eth price in <this year>" asks about now, or about what is to come). */
function pastDateAt(w, i, thisYear) {
  const at = (k) => w[i + k] ?? "";
  const pastYear = (t) => YEAR_WORD_RE.test(t) && Number(t) < thisYear;
  const span = pastDateSpanAt(w, i, at);
  for (let k = 0; k < span; k++) if (YEAR_WORD_RE.test(at(k)) && !pastYear(at(k))) return 0;
  return span;
}
function pastDateSpanAt(w, i, at) {
  // A written date: 2021-01-01, 01/02/2021.
  if (YEAR_WORD_RE.test(at(0)) && DAY_NUM_RE.test(at(1)) && DAY_NUM_RE.test(at(2))) return 3;
  if (DAY_NUM_RE.test(at(0)) && DAY_NUM_RE.test(at(1)) && YEAR_WORD_RE.test(at(2))) return 3;
  // "June 2021", "June 5 2021".
  if (MONTH_WORD_RE.test(at(0))) {
    if (YEAR_WORD_RE.test(at(1))) return 2;
    if (DAY_NUM_RE.test(at(1)) && YEAR_WORD_RE.test(at(2))) return 3;
    return 0;
  }
  // "last June", "in June 2021", "in 2021", "during 2021". A month with no
  // year after "in" or "during" is not past: it can be this month or a later one.
  if (at(0) === "last" || at(0) === "in" || at(0) === "during") {
    if (MONTH_WORD_RE.test(at(1))) {
      const dated = pastDateSpanAt(w, i + 1, (k) => w[i + 1 + k] ?? "");
      if (dated) return 1 + dated;
      return at(0) === "last" ? 2 : 0;
    }
    if (at(0) !== "last" && YEAR_WORD_RE.test(at(1))) return 2;
    // "last year", "last month", "last week".
    if (at(0) === "last" && /^(?:year|month|week)$/.test(at(1))) return 2;
    return 0;
  }
  // "3 months ago", "yesterday".
  if (COUNT_RE.test(at(0)) && SPAN_RE.test(at(1)) && at(2) === "ago") return 3;
  if (at(0) === "yesterday") return 1;
  // "on a date", "at a given date", "for a specific day".
  if (DATE_PREP.has(at(0))) {
    let k = 1;
    while (k <= 3 && DATE_DET.has(at(k))) k++;
    if (at(k) === "date" || at(k) === "day") return k + 1;
  }
  return 0;
}
function asksPastCoinPrice(n, now = Date.now()) {
  const thisYear = new Date(now).getUTCFullYear();
  const w = n.trim().split(" ");
  if (w.length < 2 || w.length > ASK_MAX_WORDS) return false;
  let coins = 0, prices = 0, past = 0;
  for (let i = 0; i < w.length;) {
    const span = pastDateAt(w, i, thisYear);
    if (span) { past++; i += span; continue; }
    const t = w[i++];
    if (COIN_WORD_RE.test(t)) coins++;
    else if (PRICE_WORD_RE.test(t)) prices++;
    else if (HISTORICAL_WORD_RE.test(t)) past++;
    else if (!ASK_WORDS.has(t)) return false; // any other word: another job
  }
  // One coin word: "token price on solana yesterday" names a token on a chain.
  return coins === 1 && prices >= 1 && past >= 1;
}

// A ROW'S NAME IS READ LOOSELY, the other way round: a row clears the miss
// when its slug or its name holds a coin word, a price word and a past date
// (or "historical") and names no statistic, forecast or alert, whatever
// other words it carries ("Historical coin price API"). Reading a name
// loosely can only serve a task; it never makes one a miss.
const OTHER_JOB_RE = / (?:statistic|statistics|stats|volatility|drawdown|change|changes|changed|return|returns|performance|trend|trends|since|gain|gains|loss|losses|average|indicator|indicators|prediction|predictions|predict|forecast|forecasts|target|targets|alert|alerts|webhook|convert|conversion) /;
const PAST_RES = [
  / (?:on|at|of|for) (?:(?:a|an|any|given|specific|certain|particular|past|that) ){0,3}(?:date|day) /,
  new RegExp(` (?:${YEAR} \\d{1,2} \\d{1,2}|\\d{1,2} \\d{1,2} ${YEAR}) `),
  new RegExp(` (?:last|in|during) ${MONTH} | ${MONTH} (?:\\d{1,2} )?${YEAR} | (?:in|during) ${YEAR} `),
  / (?:last (?:year|month|week)|\d{1,4} (?:days?|weeks?|months?|years?) ago|yesterday) /,
];
const HISTORICAL_RE = / (?:historical|historic) /;
const namedForPastCoinPrice = (n) => COIN_RE.test(n) && COIN_PRICE_RE.test(n) && !OTHER_JOB_RE.test(n) && (HISTORICAL_RE.test(n) || PAST_RES.some((re) => re.test(n)));

// ---- a stock's price history ----
// The price-history tools here read coins and tokens. With no stock tool
// listed, a task that asks for a stock's price history shared the words
// "price" and "history" with them and was answered with a token tool.
//
// Read as a POSITIVE SHAPE, like the coin family: a stock word (or one of
// the listed tickers), a price word, a history word, and the function words
// below. ANY other word is another job (a token, a coin, news, filings,
// yields, a company name the filings tools take) and is ranked and served
// exactly as before.
//
// A ticker is read from a CLOSED list, never from its look: an all-caps
// token is as often a coin symbol the token tools serve ("LINK price
// history", "UNI price history"), so only tickers that are no coin symbol
// the crypto tools take, no currency code and no English word are listed
// (scripts/test-capability-gaps.js holds the list to that).
//
// The family is ON only while no stock history tool is listed
// (src/tools/stock-provider.js): once one is, the task has a tool and the
// query is ranked like any other.
export const STOCK_TICKERS = Object.freeze(new Set(["aapl", "msft", "googl", "goog", "amzn", "tsla", "nvda", "nflx", "intc", "ibm", "orcl", "csco", "qcom", "avgo", "adbe", "pypl", "sbux", "wmt", "xom", "cvx", "pfe", "jnj", "jpm", "qqq", "voo"]));
const STOCK_WORD_RE = /^(?:stock|stocks|share|shares|equity|equities)$/;
const STOCK_PRICE_WORD_RE = /^(?:price|prices)$/;
const STOCK_HISTORY_WORD_RE = /^(?:history|historical|historic)$/;
// Beside ASK_WORDS: how the series is asked for, never what it is of.
const STOCK_ASK_WORDS = new Set(["daily", "past", "data"]);
function asksStockPriceHistory(n) {
  const w = n.trim().split(" ");
  if (w.length > ASK_MAX_WORDS) return false;
  let stocks = 0, prices = 0, history = 0;
  for (const t of w) {
    if (STOCK_WORD_RE.test(t) || STOCK_TICKERS.has(t)) stocks++;
    else if (STOCK_PRICE_WORD_RE.test(t)) prices++;
    else if (STOCK_HISTORY_WORD_RE.test(t)) history++;
    else if (!ASK_WORDS.has(t) && !STOCK_ASK_WORDS.has(t)) return false; // any other word: another job
  }
  return stocks >= 1 && prices >= 1 && history >= 1;
}
// A row named for it, read loosely: a stock word and a history or bars word
// in its slug or its name, no coin word, and none of the other things a
// stock has a history of.
const STOCK_NAME_RE = / (?:stock|stocks|equity|equities|share prices?) /;
const STOCK_SERIES_NAME_RE = / (?:history|historical|historic|bars|candles|candlesticks?|ohlc|ohlcv|eod) /;
const STOCK_OTHER_JOB_RE = / (?:split|splits|dividend|dividends|earnings|insider|insiders|filing|filings|news|sentiment|forecast|forecasts|prediction|predictions|option|options|holdings|ownership|buyback|buybacks|screener|tokenized|token|tokens) /;
const namedForStockPriceHistory = (n) => STOCK_NAME_RE.test(n) && STOCK_SERIES_NAME_RE.test(n) && !COIN_RE.test(n) && !STOCK_OTHER_JOB_RE.test(n);

// ---- a stock's current price ----
// No tool here answers a stock's price now (stock-quote is never listed,
// src/tools/stock-provider.js). The listed tokenized-stock tools read a
// TOKEN's pool price on a chain, which trades around the clock and can differ
// from the share price, so a task that asks for the stock's own price is a
// miss, never answered with a token price as if it were the share's.
// The same positive shape: a stock word or a listed ticker, a price or quote
// word, and only words that say when ("current", "live") or function words.
// Any other word (token, tokenized, chain, history, news) is another job and
// is ranked and served as before, so "stock token price" still reaches the
// token tool.
const STOCK_QUOTE_WORD_RE = /^(?:price|prices|quote|quotes)$/;
const STOCK_NOW_WORDS = new Set(["current", "currently", "latest", "live", "now", "today", "todays", "realtime", "real", "time", "intraday", "right", "trading", "per", "how", "much", "s"]);
function asksStockPrice(n) {
  const w = n.trim().split(" ");
  if (w.length > ASK_MAX_WORDS) return false;
  let stocks = 0, prices = 0;
  for (const t of w) {
    if (STOCK_WORD_RE.test(t) || STOCK_TICKERS.has(t)) stocks++;
    else if (STOCK_QUOTE_WORD_RE.test(t)) prices++;
    else if (!ASK_WORDS.has(t) && !STOCK_NOW_WORDS.has(t)) return false; // any other word: another job
  }
  return stocks >= 1 && prices >= 1;
}
// A row named for it: a stock word and a price or quote word in its slug or
// name, and no coin, token, series or other-job word (a token's pool price
// is not a stock's price).
const STOCK_QUOTE_NAME_RE = / (?:price|prices|quote|quotes) /;
const namedForStockPrice = (n) => STOCK_NAME_RE.test(n) && STOCK_QUOTE_NAME_RE.test(n) && !COIN_RE.test(n) && !STOCK_SERIES_NAME_RE.test(n) && !STOCK_OTHER_JOB_RE.test(n);

// ---- tasks whose data or delivery this host does not sell ----
// Each of these is a job an outside seller may sell and this catalog does
// not: a YouTube video's transcript, Reddit's posts and comments, Google Maps
// places and reviews, a person's work email or profile, and delivery to a
// phone or a mailbox (an SMS, a voice call, a letter). Without a family, a
// near-named tool of ours took the pick ("youtube video transcript" ranked the
// video search, "make a voice call" the speech tools, "find work email of a
// person" the email validators), so the caller was handed a tool that cannot
// do the job and the router hand-off (/api/find's routeAcross, /api/route's
// named-first order, route-and-execute's named-only external pick) never ran.
// Each `asks` needs the task's defining words together; a word alone (a
// "transcript" of audio, a "call" of a contract, a "letter" count) is another
// job and is ranked as before. A row is named for one only by its slug or
// name. Whether the router then BUYS from a named seller is its own rule
// (src/route-category.js: a seller of personal data about individuals is
// listed, never bought); a family only says that no tool of ours does it.
const YOUTUBE_RE = / (?:youtube|youtu be|yt) /;
const TRANSCRIPT_RE = / (?:transcripts?|transcribe|transcribed|transcribing|transcriptions?|captions?|closed captions?|subtitles?|subs) /;
const asksYoutubeTranscript = (n) => YOUTUBE_RE.test(n) && TRANSCRIPT_RE.test(n);

const REDDIT_RE = / (?:reddit|reddits|subreddit|subreddits|redditor|redditors) /;
const asksReddit = (n) => REDDIT_RE.test(n);

const GOOGLE_MAPS_RE = / google (?:maps?|places|place|my business|business profiles?|reviews?|local) /;
const asksGoogleMaps = (n) => GOOGLE_MAPS_RE.test(n);

// Businesses and sights around a place ("restaurants near me", "places near an
// address"). place-lookup turns a place's NAME into coordinates; no tool here
// lists what stands around one. Both halves are needed: a kind of place and a
// word of nearness. "points of interest" is the whole ask on its own.
const NEARBY_KIND = "(?:places?|points? of interest|pois?|business(?:es)?|restaurants?|cafes?|coffee shops?|bars?|pubs?|shops?|stores?|supermarkets?|grocery stores?|pharmac(?:y|ies)|hospitals?|clinics?|dentists?|doctors?|gyms?|parks?|hotels?|atms?|gas stations?|petrol stations?|charging stations?|ev chargers?|parking|attractions?|museums?|schools?|plumbers?|salons?|bakeries)";
const NEARNESS = "(?:near|nearby|nearest|closest|around|close to|within walking distance)";
const NEARBY_RES = [
  new RegExp(` ${NEARBY_KIND} (?:[a-z0-9]+ ){0,3}?${NEARNESS} `),
  // "near my hotel" names where the caller is, so here only the words that rank.
  new RegExp(` (?:nearby|nearest|closest) (?:[a-z0-9]+ ){0,2}?${NEARBY_KIND} `),
  / (?:points? of interest|pois?) /,
  / (?:search|find|list) (?:for )?local business(?:es)? /,
];
const asksNearbyPlaces = (n) => NEARBY_RES.some((re) => re.test(n));
const namedForNearbyPlaces = (n) => / (?:nearby|places? search|search places?|places? api|points? of interest|pois?|local business(?:es)?) /.test(n);

// A street address checked or completed: the address checks here read an email
// address, a wallet address or an IP address, never a postal one.
const POSTAL = "(?:postal|mailing|street|shipping|delivery|billing|home|residential|physical)";
const ADDRESS_CHECK = "(?:validate|validates|validating|validation|validator|verify|verifies|verifying|verification|check|checks|checking|checker|standardize|standardization|normalize|autocomplete|exists?|real|deliverable)";
const POSTAL_RES = [
  new RegExp(` ${ADDRESS_CHECK} (?:[a-z0-9]+ ){0,3}?${POSTAL} address(?:es)? `),
  new RegExp(` ${POSTAL} address(?:es)? (?:[a-z0-9]+ ){0,2}?${ADDRESS_CHECK} `),
];
const asksPostalAddress = (n) => POSTAL_RES.some((re) => re.test(n));

// Sending, not reading: a text message's sentiment or an SMS's length is a
// text job this catalog serves.
const SEND = "(?:send|sends|sending|sent|deliver|delivers|delivering|blast|blasts|broadcast|broadcasts|dispatch|text)";
const SMS_WORD = "(?:sms|smses|mms|text messages?)";
const SMS_DET = "(?:(?:an?|the|bulk|mass|this|my|our|automated|transactional) )*";
// A bare "text" is a message only beside a phone ("send text to a phone
// number"); "send text to the summarizer" is another job.
const PHONE_RE = / (?:phone|phones|mobile|cell|cellphone|number|numbers) /;
const SMS_RES = [
  new RegExp(` ${SEND} ${SMS_DET}${SMS_WORD} `),
  / (?:bulk|mass) (?:sms|mms|text messages?) /,
  / (?:sms|mms) (?:api|gateway|gateways|provider|providers|delivery|sender|sending|notifications?|alerts?|otp|verification codes?|2fa|campaigns?) /,
  / (?:send|text) (?:an? |the )?(?:otp|verification code|one time code|2fa code) (?:by|via|over|as) (?:sms|text) /,
];
const BARE_TEXT_RE = new RegExp(` ${SEND} ${SMS_DET}texts? `);
const asksSms = (n) => SMS_RES.some((re) => re.test(n)) || (BARE_TEXT_RE.test(n) && PHONE_RE.test(n));

// Placing a call, never transcribing or summarizing one a caller recorded.
const CALL_VERB = "(?:make|makes|making|place|places|placing|dial|dials|dialing|initiate|initiates|start|starts|automate|automates|trigger|triggers)";
const VOICE_RES = [
  new RegExp(` ${CALL_VERB} (?:(?:an?|the|automated|outbound|ai|robo) )*(?:phone|voice|telephone|outbound) calls? `),
  / (?:robocall|robocalls|robo calls?) /,
  / call (?:a |an |the |this |my )?(?:phone|mobile|cell|telephone|landline) (?:numbers? )?/,
  / (?:outbound|automated|ai) (?:phone|voice) calls? /,
];
const NOT_PLACING_RE = / (?:transcrib[a-z]*|transcripts?|recordings?|recorded|summar[a-z]*|analy[sz][a-z]*|sentiment) /;
const asksVoiceCall = (n) => VOICE_RES.some((re) => re.test(n)) && !NOT_PLACING_RE.test(n);

const MAIL_RES = [
  / (?:physical|snail|postal|certified|direct|paper|printed) mail /,
  / (?:send|sends|sending|mail|mails|mailing|print and mail|print and send|post) (?:an? |the |this |my )?(?:physical |paper |printed |certified )?(?:letters?|postcards?) (?!(?:of|count|counts|frequency|case|grade|template|templates|writing|writer)\b)/,
  / (?:mail|mails|mailing) (?:it|them|this|a document|documents|an invoice|invoices) (?:to|by) (?:post|mail|an address|a street address) /,
];
const asksPhysicalMail = (n) => MAIL_RES.some((re) => re.test(n));

// A person's or a domain's work email, found; never an address checked.
const EMAIL_FINDER_RES = [
  / emails? (?:address(?:es)? )?(?:finder|finders|lookup|look up|discovery) /,
  / (?:find|finds|finding|get|gets|lookup|look up|discover|guess) (?:(?:a|an|the|someones|someone s|a persons|a person s|their|his|her|my|the persons|employees|people s|peoples) )?(?:work |business |professional |corporate |company )?emails? (?:address(?:es)? )?(?:of|for|by|from|at) /,
  / (?:work|business|professional|corporate) emails? (?:address(?:es)? )?(?:of|for|lookup|look up|finder|search|discovery) /,
];
const asksEmailFinder = (n) => EMAIL_FINDER_RES.some((re) => re.test(n));
const namedForEmailFinder = (n) => / (?:find|finds|finder|lookup|discovery|search) (?:work )?emails? /.test(n) || / emails? (?:address )?(?:finder|lookup|discovery|search) /.test(n);

const ENRICH_RE = / (?:enrich|enriches|enriching|enrichment|enriched) /;
const PERSON_RE = / (?:person|persons|people|peoples|contact|contacts|lead|leads|prospect|prospects|individual|individuals|candidate|candidates|linkedin) /;
const asksPersonEnrichment = (n) => ENRICH_RE.test(n) && PERSON_RE.test(n);

// ---- travel prices, flight tracking and parcel status ----
// Data whose source bars automated reading or resale, and which no tool here
// answers. Two readings, on purpose of different width. `asks` is narrow: the
// task's defining words together, and none of the words that make it another
// job (an npm "package", a hotel company's shares, a "flight" in a game, a
// published average fare). `covers` reads a listing's slug or name wider,
// since it decides what the router never buys whatever the task said.
const words = (list) => new RegExp(` (?:${list}) `);
// Published figures about the past, not a price anyone can buy at now.
const PUBLISHED = "average|averages|averaged|median|historical|historic|history|benchmark|benchmarks|statistic|statistics|stats|trend|trends|index|inflation|cpi";
const COMPANY = "stock|stocks|share|shares|equity|ticker|sec|filing|filings|10k|10q|earnings|revenue|insider|investor|investors|dividend|company|domain|whois";
const GAME = "game|games|gaming|simulator|simulators|simulation|unity|unreal|drone|drones|rocket|rockets|spaceflight|satellite|satellites|launch|preflight|inflight|prefetch|request|requests";
// A task about the subject, not for the data: news on hotel prices, a refund
// policy, a message to read or write.
const ABOUT = "news|headlines|article|articles|blog|essay|write|draft|translate|summarize|summary|sentiment|tweet|tweets|post|posts|sql|csv|json|regex|chart|image|logo|email|emails|policy|refund|refunds|law|regulation|weather|parse|extract|forecast|predict|prediction";
const DET1 = "(?:(?:an?|the|my|your|our|this|that|these|some|any|live|current|cheap|cheapest) ){0,2}";
const AIRFARE = "(?:airfares?|air fares?|plane tickets?|airline tickets?|flight tickets?)";

const NOT_FARE_RE = words(`${PUBLISHED}|${COMPANY}|${GAME}|${ABOUT}`);
const FARE_ASK_RES = [
  / flights? (?:price|prices|pricing|fare|fares|cost|costs|offer|offers|deal|deals|search) /,
  new RegExp(` ${AIRFARE} (?:$|(?:price|prices|cost|costs|search|deals|from|to|for|between) )`),
  new RegExp(` (?:price|prices|cost|fare|fares) (?:of|for) ${DET1}(?:flight|flights) `),
  new RegExp(` (?:search|search for|find|compare|get) ${DET1}flights `),
  / (?:cheap|cheapest) flights? /,
  / flights (?:from|between) /,
  new RegExp(` how much (?:is|are|does|do) ${DET1}flights? `),
];
const asksFlightFare = (n) => FARE_ASK_RES.some((re) => re.test(n)) && !NOT_FARE_RE.test(n);
const FARE_NAMED_RES = [
  / flights? (?:(?:and|ticket|tickets|live) )?(?:search|searches|price|prices|pricing|fare|fares|airfare|offer|offers|deal|deals|finder|availability) /,
  / (?:airfare|airfares|air fares?) /,
  / (?:search|find|compare|travel) (?:(?:for|live|current|cheap) ){0,2}flights? /,
];

// "pre-flight" and "in-flight" are a request's, not an aircraft's.
const NOT_TRACK_RE = words(`${PUBLISHED}|${COMPANY}|${GAME}|${ABOUT}|(?:pre|in) flights?`);
const FLIGHT_NO = "(?:[a-z0-9]{2,8} (?:\\d{1,4} )?)?";
const FLIGHT_TRACK_ASK_RES = [
  new RegExp(` flights? ${FLIGHT_NO}(?:status|tracker|tracking|arrivals|departures) `),
  new RegExp(` (?:track|tracking|status of|status for) ${DET1}flights? `),
  new RegExp(` (?:is|was) ${DET1}flight ${FLIGHT_NO}(?:delayed|on time|late|cancelled|canceled|landed) `),
  new RegExp(` where is ${DET1}flight `),
];
const asksFlightTracking = (n) => FLIGHT_TRACK_ASK_RES.some((re) => re.test(n)) && !NOT_TRACK_RE.test(n);
const FLIGHT_TRACK_NAMED_RES = [
  /(?<! pre) flights? (?:live )?(?:status|statuses|track|tracks|tracker|tracking|position|positions|arrivals|departures|radar|history) /,
  / (?:track|live) flights? /,
  / airports? (?:arrivals|departures|flights) /,
  / aircraft (?:track|tracker|tracking|position|positions) /,
];

const HOTEL = "(?:hotels?|motels?|lodging)";
const NOT_HOTEL_RE = words(`${PUBLISHED}|${COMPANY}|${GAME}|${ABOUT}|target|tax|taxes|wifi`);
const HOTEL_ASK_RES = [
  / (?:hotel|motel|lodging) (?:rooms? )?(?:price|prices|pricing|rate|rates|cost|costs|deal|deals|offer|offers|availability|search) /,
  / hotels (?:prices|rates|deals|search) /,
  new RegExp(` (?:price|prices|rates?|cost) (?:of|for) ${DET1}${HOTEL} `),
  new RegExp(` (?:search|search for|compare|cheap|cheapest) ${HOTEL} `),
  new RegExp(` how much (?:is|are|does|do) ${DET1}${HOTEL} `),
];
const asksHotelPrice = (n) => HOTEL_ASK_RES.some((re) => re.test(n)) && !NOT_HOTEL_RE.test(n);
const HOTEL_NAMED_RES = [
  new RegExp(` ${HOTEL} (?:(?:room|rooms|stay|nightly) )?(?:search|searches|price|prices|pricing|rate|rates|offer|offers|deal|deals|finder|availability) `),
  new RegExp(` (?:search|find|compare|travel) (?:(?:for|live|current|cheap) ){0,2}${HOTEL} `),
];

// A "package" is software as often as a box, and a "parcel" can be land.
const NOT_PARCEL_RE = words("npm|npx|pypi|pip|python|node|nodejs|javascript|typescript|cargo|crate|crates|rust|gem|gems|ruby|maven|nuget|packagist|composer|golang|debian|apt|homebrew|brew|conda|docker|software|dependency|dependencies|library|libraries|registry|version|versions|release|releases|download|downloads|install|installs|mcp|sdk|github|repo|vulnerability|vulnerabilities|cve|land|property|county|zoning|tax|gis|apn|stimulus|aid");
const ABOUT_RE = words(`${ABOUT}|link|links|carrier`);
const BOX = "(?:package|packages|parcel|parcels|shipment|shipments)";
const PARCEL_ASK_RES = [
  new RegExp(` (?:track|tracking) ${DET1}${BOX} `),
  new RegExp(` (?:track|tracking) my [a-z0-9]{2,12} ${BOX} `),
  new RegExp(` (?:${BOX}|courier) (?:tracking|tracker|delivery status) `),
  / (?:parcel|shipment) status /,
  new RegExp(` (?:where is|where s|wheres|status of|delivery status of|delivery status for) ${DET1}${BOX} `),
  / (?:status of|status for|track|lookup|look up) (?:(?:a|the|my|this|by) )?tracking number /,
  / tracking number (?:status|lookup) /,
];
const asksParcelStatus = (n) => PARCEL_ASK_RES.some((re) => re.test(n)) && !NOT_PARCEL_RE.test(n) && !ABOUT_RE.test(n);
// A software package is another noun ("npm package", "land parcel"): read on
// the noun itself, so the same word elsewhere in a name changes nothing.
const SOFTWARE = "(?:npm|pypi|pip|python|node|nuget|maven|cargo|debian|software)";
const PARCEL_NAMED_RES = [
  / track (?:[a-z0-9]+ ){0,4}(?:parcels?|shipments?) /,
  new RegExp(` track (?:(?!${SOFTWARE} )[a-z0-9]+ ){0,4}packages? `),
  / (?:parcels?|shipments?|shipping|courier) (?:track|tracks|tracker|tracking|delivery status) /,
  new RegExp(`(?<! ${SOFTWARE}) packages? (?:track|tracks|tracker|tracking|delivery status) `),
  /(?<! land) (?:parcel|shipment) status /,
];

// PUBLISHED FIGURES AND FORMATS. The router may still buy past average fares
// and room rates, or the carrier link a tracking number's format gives, under
// a name these families read, but only for a BUYER whose own request asks for
// that. A seller writes its own name, so no word in one lifts a refusal: with
// no such request the listing is refused, and with one the name can only keep
// it refused, by offering anything past the published figure (the live guards
// hold the families' own product words).
const PUB = "(?:average|averages|median|benchmark|benchmarks|statistic|statistics|stats)";
const PUB_NOUN = "(?:(?:flights?|hotels?|rooms?|air) ){0,2}(?:airfares?|fares?|prices?|rates?)";
const PUBLISHED_PHRASE = new RegExp(` (?:${PUB} ${PUB_NOUN}|${PUB_NOUN} ${PUB})(?= )`, "g");
const BARE_PUBLISHED = new RegExp(`^ ${PUB_NOUN} $`);
const LINK_PHRASE = / (?:parcel|package|shipment|shipping) track(?:ing)? links?(?= )/g;
const BARE_LINK = /^ (?:(?:x402|api|v\d) ){0,3}(?:parcel|package|shipment|shipping) track(?:ing)? $/;
const LIVE_RE = words("live|current|realtime|real time|offer|offers|itinerary|itineraries|book|booking|availability|nightly|tonight|today|fare|fares|airfare|airfares|price|prices|pricing|rate|rates|cost|costs|quote|quotes|ticket|tickets|cheap|cheapest|deal|deals|search|searches|find|finder|compare|track|tracks|tracker|tracking|delivery|status|statuses|event|events|scan|scans|history|estimate|eta|location|arrivals|departures");
const onlyOffers = (phrase, bare) => (slug, name) => {
  const rest = norm(splitCase(name)).replace(phrase, " ");
  const s = norm(splitCase(slug));
  return rest !== norm(splitCase(name)) && !LIVE_RE.test(rest) && (bare.test(s) || !LIVE_RE.test(s.replace(phrase, " ")));
};
const PUBLISHED_ONLY = Object.freeze({ asked: (n) => words(PUB).test(n), offers: onlyOffers(PUBLISHED_PHRASE, BARE_PUBLISHED) });
const LINK_ONLY = Object.freeze({ asked: (n) => words("link|links").test(n), offers: onlyOffers(LINK_PHRASE, BARE_LINK) });

// HAND-OFF ONLY. A family that carries `handOff` is listed and never bought:
// /api/find and /api/route still name the outside sellers named for the job,
// so a buyer can pay one directly, and route-and-execute never buys one with
// this host's wallet, whatever the task's wording (the task's family, or a
// candidate's slug or name named for one). Four reasons, each said in the
// refusal: delivery to a phone or a mailbox the router cannot check consent
// for, data whose source does not allow automated access or resale,
// personal data about an individual, and licensed market data (a family
// marked `licensed`, src/licensed-market-data.js: the one reason a seller can
// be cleared of, by the operator's clearance list and nothing a listing says).
const HAND_OFF_MESSAGING = "the router does not send messages, calls or mail for a buyer, since it cannot check that the people reached agreed to be contacted";
const HAND_OFF_SOURCE = "the router does not buy that data for a buyer, since its source does not allow automated access or resale";
// A person's work email or profile is personal data about that person. The
// category rule (src/route-category.js) also reads such a listing's words, but
// a family named for the job is never left to how a seller words its product.
const HAND_OFF_PERSONAL = "the router does not buy personal data about an individual for a buyer, such as a person's email address or profile";

export const CAPABILITY_GAPS = Object.freeze([
  Object.freeze({
    id: "ip-geolocation",
    label: "IP geolocation",
    // Words the ranking also looks rows up by, so a row named for the
    // capability is a candidate however the query worded it ("geolocate
    // 8.8.8.8" writes neither "geolocation" nor an IP word).
    terms: Object.freeze(["geolocat", "geolocation", "geoip", "ip"]),
    asks: asksIpGeolocation,
    covers(n) {
      return asksIpGeolocation(n) || NAMED_RES.some((re) => re.test(n));
    },
  }),
  Object.freeze({
    id: "coin-price-on-date",
    label: "a coin's price on a past date",
    terms: Object.freeze(["historical", "price"]),
    asks: asksPastCoinPrice,
    // A row's slug or name ("historical-coin-price", "Coin price on a date");
    // a row named for statistics never covers it.
    covers: namedForPastCoinPrice,
  }),
  Object.freeze({
    id: "stock-price-history",
    label: "stock price history",
    terms: Object.freeze(["stock", "history"]),
    // The shape first: the switch is read only for a query that has it.
    asks: (n) => asksStockPriceHistory(n) && !stockToolServed("stock-history"),
    covers: namedForStockPriceHistory,
    handOff: HAND_OFF_LICENSED,
    licensed: true,
  }),
  Object.freeze({
    id: "stock-price",
    label: "a stock's current price",
    terms: Object.freeze(["stock", "quote"]),
    // The shape first: the switch is read only for a query that has it.
    asks: (n) => asksStockPrice(n) && !stockQuoteEnabled(),
    covers: namedForStockPrice,
    handOff: HAND_OFF_LICENSED,
    licensed: true,
  }),
  Object.freeze({
    id: "youtube-transcript",
    handOff: HAND_OFF_SOURCE,
    label: "a YouTube video's transcript",
    terms: Object.freeze(["youtube", "transcript"]),
    asks: asksYoutubeTranscript,
    covers: asksYoutubeTranscript,
  }),
  Object.freeze({
    id: "reddit",
    handOff: HAND_OFF_SOURCE,
    label: "Reddit posts and comments",
    terms: Object.freeze(["reddit", "subreddit"]),
    asks: asksReddit,
    covers: asksReddit,
  }),
  Object.freeze({
    id: "google-maps",
    handOff: HAND_OFF_SOURCE,
    label: "Google Maps places and reviews",
    terms: Object.freeze(["google", "maps", "places"]),
    asks: asksGoogleMaps,
    covers: asksGoogleMaps,
  }),
  Object.freeze({
    id: "nearby-places",
    label: "places near a location",
    terms: Object.freeze(["nearby", "places"]),
    asks: asksNearbyPlaces,
    covers: namedForNearbyPlaces,
  }),
  Object.freeze({
    id: "postal-address",
    label: "checking a postal address",
    terms: Object.freeze(["postal", "address"]),
    asks: asksPostalAddress,
    covers: (n) => / (?:postal|mailing|street) address(?:es)? /.test(n) || / address (?:validation|verification|standardization|autocomplete) /.test(n) && !/ (?:email|wallet|ip|mail) /.test(n),
  }),
  Object.freeze({
    id: "sms",
    handOff: HAND_OFF_MESSAGING,
    label: "sending an SMS",
    terms: Object.freeze(["sms", "text"]),
    asks: asksSms,
    // A slug or name says SMS in so many words ("sms-send", "Send SMS").
    covers: (n) => / (?:sms|mms|text messages?) /.test(n),
  }),
  Object.freeze({
    id: "voice-call",
    handOff: HAND_OFF_MESSAGING,
    label: "placing a phone call",
    terms: Object.freeze(["call", "voice", "phone"]),
    asks: asksVoiceCall,
    covers: (n) => / (?:phone|voice|telephone|outbound) calls? /.test(n) || / (?:robocall|dialer|call phone|place call|make call) /.test(n),
  }),
  Object.freeze({
    id: "physical-mail",
    handOff: HAND_OFF_MESSAGING,
    label: "sending physical mail",
    terms: Object.freeze(["mail", "letter", "postcard"]),
    asks: asksPhysicalMail,
    covers: (n) => / (?:postcards?|letters? mail|mail letters?|send letters?|physical mail|postal mail|print mail|certified mail|direct mail) /.test(n),
  }),
  Object.freeze({
    id: "email-finder",
    handOff: HAND_OFF_PERSONAL,
    // Its sellers are personal data, which /api/route never ranks.
    routeListed: false,
    label: "finding a person's work email",
    terms: Object.freeze(["email", "finder"]),
    asks: asksEmailFinder,
    covers: namedForEmailFinder,
  }),
  Object.freeze({
    id: "person-enrichment",
    handOff: HAND_OFF_PERSONAL,
    // Its sellers are personal data, which /api/route never ranks.
    routeListed: false,
    label: "enriching a person's profile",
    terms: Object.freeze(["enrich", "enrichment", "person", "contact"]),
    asks: asksPersonEnrichment,
    covers: asksPersonEnrichment,
  }),
  Object.freeze({
    id: "flight-fares",
    wide: true, // `covers` also reads a seller's own description
    handOff: HAND_OFF_SOURCE,
    label: "a live flight fare",
    terms: Object.freeze(["flight", "fare"]),
    asks: asksFlightFare,
    covers: (n) => FARE_NAMED_RES.some((re) => re.test(n)),
    onRequest: PUBLISHED_ONLY,
  }),
  Object.freeze({
    id: "flight-tracking",
    wide: true, // `covers` also reads a seller's own description
    handOff: HAND_OFF_SOURCE,
    label: "live flight status or tracking",
    terms: Object.freeze(["flight", "status"]),
    asks: asksFlightTracking,
    covers: (n) => FLIGHT_TRACK_NAMED_RES.some((re) => re.test(n)),
  }),
  Object.freeze({
    id: "hotel-prices",
    wide: true, // `covers` also reads a seller's own description
    handOff: HAND_OFF_SOURCE,
    label: "a hotel price",
    terms: Object.freeze(["hotel", "price"]),
    asks: asksHotelPrice,
    covers: (n) => HOTEL_NAMED_RES.some((re) => re.test(n)),
    onRequest: PUBLISHED_ONLY,
  }),
  Object.freeze({
    id: "parcel-status",
    wide: true, // `covers` also reads a seller's own description
    handOff: HAND_OFF_SOURCE,
    label: "a parcel's delivery status",
    terms: Object.freeze(["parcel", "tracking"]),
    asks: asksParcelStatus,
    covers: (n) => PARCEL_NAMED_RES.some((re) => re.test(n)),
    onRequest: LINK_ONLY,
  }),
  Object.freeze({
    // An accessibility (WCAG) check asked for alone: no tool here makes one.
    // Beside another website check ("accessibility, seo and page speed")
    // the query is not in the family: /api/find sets the part aside and
    // answers the rest (src/find-scope.js, the same word lists).
    id: "accessibility",
    label: "an accessibility (WCAG) check",
    terms: Object.freeze(["accessibility", "wcag"]),
    asks: (n) => asksAspectAlone("accessibility", n),
    covers: (n) => namesAspect("accessibility", n),
  }),
]);

/** The gap family a query asks for, or null (nearly every query). `now` is
 *  the clock a date in the query is read against (a test passes its own). */
export function capabilityGap(query, now = Date.now()) {
  const n = normQuery(query);
  for (const gap of CAPABILITY_GAPS) if (gap.asks(n, now)) return gap;
  return null;
}

// A listing's slug or name read as words, two ways: as written (norm, which
// splits snake and kebab case and keeps a brand like "YouTube" one word), and
// with an identifier (sendSms, SendSMS, bulkSMS, SMSSender) split at each case
// boundary. A row is named for the gap when either reading covers it. Linear
// passes over bounded text.
const splitCase = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
// A name is read in segments (src/route-category.js segmentWords): a phrase
// never spans a comma, semicolon, pipe, bracket or sentence end, so "DNS
// lookup, email security" is not named for finding an email; a slash and a
// colon ("Email/finder", "Work email: lookup") join words and break nothing.
const normName = (s) => segmentWords(s.toLowerCase(), (seg) => seg.replace(/[^a-z0-9]+/g, " ").trim());
// The readings of one field, and of a row's slug and name (each read alone).
const readingsOf = (raw, max) => {
  const s = String(raw ?? "").slice(0, max);
  const split = splitCase(s);
  return split !== s ? [normName(s), normName(split)] : [normName(s)];
};
const rowReadings = (slug, name) => [...readingsOf(slug, 120), ...readingsOf(name, 200)];

/** Whether a row is named for the gap's capability: slug and name only. */
export function gapNamedBy(gap, slug, name) {
  return !!gap && rowReadings(slug, name).some((n) => gap.covers(n));
}

/** The hand-off-only family a task asks for, or null: route-and-execute buys
 *  nothing for it (the family's `handOff` says why). */
export function handOffGap(query) {
  const gap = capabilityGap(query);
  if (!gap || !gap.handOff) return null;
  // A licensed family is refused outright only while no seller and no route
  // is cleared for it; with one cleared, each candidate is judged by
  // handOffFamilyOf.
  return gap.licensed && marketDataClearedCount() > 0 ? null : gap;
}

/** The hand-off-only family a listing is NAMED for (its slug or its name,
 *  each alone), or null: such a listing is never bought by the router,
 *  whatever task brought it up. `request` is the BUYER's own words, never a
 *  seller's: only they can ask for published figures (`onRequest` above).
 *  Licensed market data (src/licensed-market-data.js) is read on the
 *  seller-declared category as well, and is the one family a seller can be
 *  cleared of: `seller` (else the row's own url, seller or origin) is looked
 *  up on the operator's clearance list, and the row's own url and method on
 *  the operator's list of single routes. */
export function handOffFamilyOf(row, request = "", { seller = null, otherSlug = "" } = {}) {
  if (!row || typeof row !== "object") return null;
  // A router row carries the seller's own slug as matchSlug (the ranking
  // scores it, src/router-envelope.js): the gate reads it as well as the
  // served slug, so a listing the ranking surfaces by its slug meets the gate.
  if (typeof row.matchSlug === "string" && row.matchSlug && row.matchSlug !== row.slug) {
    const { matchSlug, ...rest } = row;
    // Each slug is judged with the name alone; the licensed reading is told
    // the other slug as well, for the words that set a listing aside.
    return handOffFamilyOf(rest, request, { seller, otherSlug: matchSlug }) || handOffFamilyOf({ ...rest, slug: matchSlug }, request, { seller, otherSlug: typeof row.slug === "string" ? row.slug : "" });
  }
  const slug = typeof row.slug === "string" ? row.slug : "", name = typeof row.name === "string" ? row.name : "";
  // Read once: a page labels hundreds of rows against every family.
  const readings = rowReadings(slug, name);
  // Licensed market data is read over the slug, the name and the category
  // the seller declared (src/licensed-market-data.js). Read lazily: nearly
  // every row is in no licensed family.
  let kind;
  const licensedKind = () => {
    if (kind !== undefined) return kind;
    const hasCategory = typeof row.category === "string" && row.category !== "";
    const other = otherSlug ? readingsOf(otherSlug, 120) : [];
    kind = licensedMarketDataKind(readings, [], other);
    // The category is read when it may name the data itself, and whenever
    // the slug or the name does (its words can set the listing aside).
    if (hasCategory && (kind !== null || mayNameMarketData(row.category))) kind = licensedMarketDataKind(readings, readingsOf(row.category, 80), other);
    return kind;
  };
  let cleared;
  // The seller's clearance, or this one route's (its own URL and method).
  // No clearance lifts a listing named for a restricted venue.
  const sellerCleared = () => (cleared ??= licensedKind() !== RESTRICTED_VENUE_KIND && (marketDataSellerCleared(seller || row.url || row.seller || row.origin) || marketDataRouteCleared(row)));
  // A licensed family answers only when no other family names the listing
  // (a name can carry a stock word beside another family's product).
  let licensed = null;
  for (const gap of CAPABILITY_GAPS) {
    if (!gap.handOff || !readings.some((n) => gap.covers(n))) continue;
    // A licensed family also has to pass the category's own reading, which
    // sets aside "stock" as goods on a shelf and a listing whose other
    // fields say coins or tokens.
    if (gap.licensed) {
      if (!licensed && licensedKind() && !sellerCleared()) licensed = gap;
      continue;
    }
    if (gap.onRequest && request && gap.onRequest.asked(normQuery(request)) && gap.onRequest.offers(slug.slice(0, 120), name.slice(0, 200))) continue;
    // A lead's or a LinkedIn page's enrichment whose listing states company
    // outputs and no person's data is not a person's enrichment: the category
    // rule reads the whole listing (src/route-category.js leadExempt) and
    // refuses every other listing this family names.
    if (gap.id === "person-enrichment" && routeExcludedCategory(row) === null) continue;
    return gap;
  }
  if (licensed) return licensed;
  // Licensed market data no narrower family names (options, currency-market
  // rates, a quote by ticker), read on the category the seller declared too.
  if (licensedKind() && !sellerCleared()) return LICENSED_MARKET_DATA_FAMILY;
  return null;
}

/** The hand-off-only family an endpoint sells, read from what the endpoint
 *  itself says: its path (read as the slug the index would give it) and the
 *  descriptions its own 402 carries. A description is free text, so it is read
 *  as a task is (the narrow `asks`), its first clause only, and never lifts
 *  what the path says. For a seller no listing
 *  describes (src/tools/seller-payability-kit.js). */
export function handOffFamilyOfEndpoint({ path = "", descriptions = [] } = {}) {
  const texts = descriptions.filter((d) => typeof d === "string" && d.trim()).slice(0, 8).map((d) => d.slice(0, TEXT_MAX).split(/[.;:!?(\n]/)[0]);
  const slug = String(path).replace(/^\/+/, "").replace(/\/+/g, "-");
  const byPath = handOffFamilyOf({ slug, name: "" });
  if (byPath) return byPath;
  for (const t of texts) {
    // A word that makes a buyer's task another job lifts nothing here.
    const named = CAPABILITY_GAPS.find((g) => g.wide && g.covers(normName(t)));
    if (named) return named;
    const gap = handOffGap(t);
    // A company's enrichment is not a person's (the exception above).
    if (gap && !(gap.id === "person-enrichment" && routeExcludedCategory({ name: t }) === null)) return gap;
  }
  return null;
}

/** The words a refusal names a gap by (its label), from the id an answer carries. */
export function capabilityGapLabel(id) {
  if (id === LICENSED_MARKET_DATA_FAMILY.id) return LICENSED_MARKET_DATA_FAMILY.label;
  return CAPABILITY_GAPS.find((g) => g.id === id)?.label || "that capability";
}
