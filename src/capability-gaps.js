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
import { segmentWords, namedBusinessLeadOnly, ENRICH_GAP_WORD } from "./route-category.js";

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
// A detector or redactor "finds emails" in the text it is given: not a finder.
const DETECTOR_RE = / (?:pii|detector|detectors|detect|detects|detection|redact|redacts|redactor|redaction|mask|masks|masking|anonymize|anonymizes|anonymizer|scrub|scrubs|scrubber) /;
const namedForEmailFinder = (n) => !DETECTOR_RE.test(n) && (/ (?:find|finds|finder|lookup|discovery|search) (?:work )?emails? /.test(n) || / emails? (?:address )?(?:finder|lookup|discovery|search) /.test(n));

const ENRICH_RE = / (?:enrich|enriches|enriching|enrichment|enriched) /;
const PERSON_RE = / (?:person|persons|people|peoples|contact|contacts|lead|leads|prospect|prospects|individual|individuals|candidate|candidates|linkedin) /;
const asksPersonEnrichment = (n) => ENRICH_RE.test(n) && PERSON_RE.test(n);
// A listing is named for it when the two words stand together ("Person Enrich",
// "Bulk Contact Enrichment") or the enrichment comes first with up to two
// words before the person ("Enrich a person", "Enrich Sales Contact List"),
// never when they merely share a name or a company word stands between them
// ("Enrich a company: firmographics, contacts"); the same shape as
// NAMED_PERSON_ENRICH in src/route-category.js. A query still asks
// in any word order ("enrich this person's profile").
const ENRICH_WORD = "(?:enrich|enriches|enriching|enrichment|enriched)";
const PERSON_WORD = "(?:person|persons|people|peoples|contact|contacts|lead|leads|prospect|prospects|individual|individuals|candidate|candidates|linkedin)";
const PERSON_ENRICH_NAMED = new RegExp(` ${PERSON_WORD}(?: s)?(?: (?:and|or))?(?: (?:company|companies|business|businesses|organization|organizations))?(?: (?:list|lists|data|profile|profiles|record|records|details|info))? ${ENRICH_WORD} | ${ENRICH_WORD}(?: ${ENRICH_GAP_WORD}){0,2} ${PERSON_WORD} `);
const namedForPersonEnrichment = (n) => PERSON_ENRICH_NAMED.test(n);

// HAND-OFF ONLY. A family that carries `handOff` is listed and never bought:
// /api/find and /api/route still name the outside sellers named for the job,
// so a buyer can pay one directly, and route-and-execute never buys one with
// this host's wallet, whatever the task's wording (the task's family, or a
// candidate's slug or name named for one). Three reasons, each said in the
// refusal: delivery to a phone or a mailbox the router cannot check consent
// for, data whose source does not allow automated access or resale, and
// personal data about an individual.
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
  }),
  Object.freeze({
    id: "stock-price",
    label: "a stock's current price",
    terms: Object.freeze(["stock", "quote"]),
    // The shape first: the switch is read only for a query that has it.
    asks: (n) => asksStockPrice(n) && !stockQuoteEnabled(),
    covers: namedForStockPrice,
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
    covers: namedForPersonEnrichment,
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
const namedAs = (gap, raw, max) => {
  const s = String(raw ?? "").slice(0, max);
  if (gap.covers(normName(s))) return true;
  const split = splitCase(s);
  return split !== s && gap.covers(normName(split));
};

/** Whether a row is named for the gap's capability: slug and name only. */
export function gapNamedBy(gap, slug, name) {
  return !!gap && (namedAs(gap, slug, 120) || namedAs(gap, name, 200));
}

/** The hand-off-only family a task asks for, or null: route-and-execute buys
 *  nothing for it (the family's `handOff` says why). */
export function handOffGap(query) {
  const gap = capabilityGap(query);
  return gap && gap.handOff ? gap : null;
}

/** The hand-off-only family a listing is NAMED for (its slug or its name,
 *  each alone), or null: such a listing is never bought by the router,
 *  whatever task brought it up. */
export function handOffFamilyOf(row) {
  if (!row || typeof row !== "object") return null;
  for (const gap of CAPABILITY_GAPS) {
    if (!gap.handOff || !gapNamedBy(gap, typeof row.slug === "string" ? row.slug : "", typeof row.name === "string" ? row.name : "")) continue;
    // "Enrich lead details" for places: a business lead, not a person.
    if (gap.id === "person-enrichment" && namedBusinessLeadOnly(row)) continue;
    return gap;
  }
  return null;
}

/** The words a refusal names a gap by (its label), from the id an answer carries. */
export function capabilityGapLabel(id) {
  return CAPABILITY_GAPS.find((g) => g.id === id)?.label || "that capability";
}
