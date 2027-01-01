// The demand radar's topics, in our own words. A request whose wording may not
// be shown (src/demand-radar.js) is counted under one of these labels, so a
// label never quotes a caller. The first topic, in this order, with the most
// matches in a request's wordings takes it; none, and it is "other".
// Two lists each. `own` words say the topic by themselves ("base64", "pdf"). A
// `loose` word belongs to other trades too ("decode" a vehicle number, "grant"
// access, "search" a register): it can place a caller's request, which may hold
// nothing better, but it never files one of our tools here on its own.
const words = (list) => new RegExp(`\\b(${list})\\b`, "gi");
const t = (id, label, own, loose = null, extra = {}) => ({ id, label, own: words(own), loose: loose ? words(loose) : null, ...extra });
// `worked`: the answer is worked out from what the caller sends, so a tool that
// looks things up on the web does no part of it.
const WORKED = { worked: true };
export const TOPICS = Object.freeze([
  t("crypto-prices", "Crypto prices and indicators", "(?:bitcoin|btc|ethereum|eth|sol|solana|crypto\\w*|coin|token)[ -](?:prices?|markets?)|coins?|ohlcv?|candles?|rsi|ema|macd|moving averages?|order ?books?|funding rates?|perps?|perpetuals?", "bitcoin|btc|ethereum|eth|crypto\\w*|liquidity"),
  t("stocks-filings", "Stocks, funds and company filings", "stocks?|etf|sec filings?|filings|insider|earnings|dividends?|10-k|13f|edgar|company financials|financial statements?", "shares?|ticker|equit(?:y|ies)|portfolio"),
  t("economic-data", "Economic statistics", "cpi|inflation|unemployment|gdp|bls|labor statistics|macro series|interest rates?|treasury|lns\\d+|cusr\\w+"),
  t("forecasts-markets", "Forecasts and prediction markets", "kalshi|polymarket|prediction[ -]markets?|falsifier|betting|exponential smoothing|holt(?:-winters)?|backtest\\w*|forecast (?:accuracy|errors?|eval\\w*)", "odds|forecast(?:s|ing)?"),
  t("time-zones", "Time zones and timestamps", "time ?-?zones?|timezones?|timestamps?|epoch|iana|datetime", "unix|utc", WORKED),
  t("dates", "Dates, durations and calendars", "durations?|weekday|day of (?:the )?(?:week|year)|days? (?:until|since|from now)|leap years?|iso weeks?|business days?|holidays?|calendars?|date (?:math|format\\w*|diff\\w*|arithmetic|range|pars\\w*)|days between", "dates?|days?|schedul(?:e|es|ing)|minutes", WORKED),
  t("hashing", "Hashes, checksums and integrity checks", "sha-?\\d+|md5|crc-?32|hash(?:es|ing)?|checksums?|content-addressed", "digests?|fingerprint|integrity", WORKED),
  t("encoding", "Encoding and decoding", "base ?-?(?:16|32|58|64)|hex|url-safe|utf-8|percent-encod\\w*|url[ -]encod\\w*|character encoding|charsets?", "encod(?:e|ed|er|ing)|decod(?:e|ed|er|ing)|binary", WORKED),
  t("sign-in-tokens", "Sign-in tokens and claims", "jwt|jti|oauth|auth proof|2fa|totp|one-time (?:code|password)s?", "claims?|bearer|expiration|authentication", WORKED),
  t("unique-ids", "Unique IDs and codes", "uuids?|guids?|unique (?:ids?|identifiers?)|ulid|join codes|passwords?", "identifiers?", WORKED),
  t("units", "Unit conversion", "gallons?|lit(?:er|re)s?|miles?|kilomet(?:er|re)s?|feet|foot|met(?:er|re)s?|pounds?|stones?|kg|psi|kilopascals?|watts?|kilowatts?|btu|joules?|horsepower|unit conver\\w+|celsius|fahrenheit|pood", "units?|altitude", WORKED),
  t("math-statistics", "Math and statistics", "math\\w*|arithmetic|lcm|gcd|least common multiple|fractions?|percent(?:age)?s?|statistics|outliers?|modular|number words?|correlation|regression", "calculat(?:e|or|ion)|mean|sum|digits", WORKED),
  t("tables", "Spreadsheets and tables", "csv|xlsx?|excel|spreadsheets?|delimit(?:ed|er)|semicolon\\S*|tabular", "columns?|rows?", WORKED),
  t("json", "JSON checks and formatting", "json(?!-rpc)|pretty-?print", "schema|indent(?:ation)?|manifest", WORKED),
  t("log-analysis", "Log files and incident data", "(?:server|build|error|access|application|ci) logs?|log (?:files?|lines?|analysis|pars\\w+)|stack traces?|forensics", "logs?|incident|payloads", WORKED),
  t("writing", "Writing, rewriting and text clean-up", "rewrite|human voice|lowercase|uppercase|proofread|grammar|clean up|plain text|clean text|translate|translation", "draft"),
  t("research", "Research and summaries", "summar(?:ize|ise|ization)|briefing|research|due diligence|teardown", "summary|briefs?|cited|competitors?|intelligence"),
  t("web-search", "Web search and news", "web[ -]search|search the web|serp|search suggest\\w*|web results|news|reverse search|top results|results record", "search|specifications?"),
  t("web-pages", "Reading and checking web pages", "web ?pages?|websites?|urls?|html|browser|scrape|crawl|fetch a|what changed", "canonical|slug"),
  t("social-media", "Social media profiles and posts", "instagram|tiktok|twitter|tweets?|linkedin|facebook|reddit|followers?|social media|x (?:posts?|users?|profiles?|accounts?)", "posts?|engagement"),
  t("images-codes", "Images, QR codes and barcodes", "images?|photos?|pictures?|qr|barcodes?|ocr|screenshots?|logos?|pixels?|heic"),
  t("audio-video", "Audio, video and live streams", "audio|videos?|podcasts?|youtube|transcri(?:be|pt|ption)|webcast|live stream|speech|music", "overlay"),
  t("documents", "PDFs and documents", "pdfs?|docx?|invoices?", "documents?|contracts?|legal|forms?|shipping"),
  t("jobs", "Jobs and hiring", "job (?:search|postings?|listings?|board)s?|hiring|vacanc(?:y|ies)|recruit\\w*|remote work", "jobs?|resumes?|postings?"),
  t("travel", "Travel and bookings", "flights?|hotels?|itinerary|airfare|restaurants?|travel", "book a|booking|trains?"),
  t("shopping", "Shopping and product questions", "headphones|buy a|shopping|under \\$\\d+|bestsellers?", "products?|reviews?|cars?"),
  t("site-building", "Building and running a website", "blog|static site|website builder|cms|wordpress|landing page", "hosting|deploy|cdn"),
  t("weather", "Weather and environment", "weather|rain|temperature|storms?|air quality|aqi|climate|tides?|degree[ -]days?|heat index", "solar|wind|flood|marine|outlook"),
  t("network", "Networks, domains and email setup", "ip|cidr|dns|domains?|edge server|network ranges?|dkim|dmarc|spf|waf|geolocate"),
  t("agent-safety", "Safety of agent tools and servers", "prompt injection|tool poisoning|supply chain|mcp (?:server|package|tool)s?", "mcp"),
  t("security", "Security checks and known flaws", "cve|nvd|epss|vulnerabilit(?:y|ies)|breach|security|malware|phishing"),
  t("receipts-proofs", "Receipts, signatures and proofs", "signatures?|signed|sign a|proofs?|attest\\w*|verify identity", "receipts?|approval|evidence"),
  t("wallets-chains", "Wallets and on-chain records", "wallets?|on-?chain|blockchain|transactions?|nfts?|smart[ -]contracts?|defi|escrow|erc-?\\d+|evm|solana|calldata", "contracts?|token (?:balances?|holders?|contracts?|transfers?)|event logs?"),
  t("agent-payments", "Payments between agents and sellers", "x402|402|usdc|paywall|facilitator", "payments?|refunds?|sellers?"),
  t("ai-models", "AI models and agents", "llm|gpt\\S*|chat (?:endpoint|completions?|models?)|language models?|inference|embeddings?|rerank\\w*", "models?|agents?|prompts?|eval"),
  t("code", "Running and checking code", "javascript|python|run code|execute code|regex|sql|compile", "code|lint"),
  t("public-records", "Public records and registries", "fcc|patents?|(?:company|business|public|court|property) (?:records?|regist(?:er|ry|ries))|companies house|legal entit(?:y|ies)|(?:federal|government) (?:grants?|awards?|contracts?|spending)", "licen[cs]es?|device id|fleet|registry|grants?|court|permits?"),
]);
export const OTHER_TOPIC = Object.freeze({ id: "other", label: "Other requests" });

const found = (re, text) => new Set((re ? String(text).match(re) || [] : []).map((m) => m.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").replace(/(?<=\w{3})s$/, "")));
const TOPIC_OF = new Map(TOPICS.map((x) => [x.id, x]));
const textOf = (wordings) => (wordings || []).slice(0, 5).join("\n").slice(0, 2500);

/** The topic id for one request's wordings: most words of it wins, one of its
 *  own counting as two loose ones, then this list's order. */
export function topicOf(wordings) {
  const text = textOf(wordings);
  let best = OTHER_TOPIC.id, most = 0;
  for (const { id, own, loose } of TOPICS) {
    const n = 2 * found(own, text).size + found(loose, text).size;
    if (n > most) { most = n; best = id; }
  }
  return best;
}
/** Does a request stand in its topic on loose words alone? Then the tool that
 *  does it says better what it is about ("decode" a vehicle number). */
export function restsOnLooseWords(id, wordings) {
  const topic = TOPIC_OF.get(id);
  return !!topic && !found(topic.own, textOf(wordings)).size;
}
/** Is the topic's answer worked out from what the caller sends? */
export const isWorkedOut = (id) => TOPIC_OF.get(id)?.worked === true;

// The same word, or one that differs only in its ending.
const near = (a, b) => {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return a === b || (n >= 5 && n >= Math.min(a.length, b.length) - 2);
};
/** Does a tool's own listing use any of the topic words this request uses? One
 *  of the topic's own words is enough; a shared loose word counts only for a
 *  tool that belongs to the topic, or a request that holds nothing else of it.
 *  True for a request in no named topic: there is nothing to compare. */
export function sharesTopicWords(id, wordings, listing) {
  const topic = TOPIC_OF.get(id);
  if (!topic) return true;
  const shares = (re) => { const has = [...found(re, listing)]; return [...found(re, textOf(wordings))].some((w) => has.some((h) => near(w, h))); };
  return shares(topic.own) || (shares(topic.loose) && (found(topic.own, listing).size > 0 || restsOnLooseWords(id, wordings)));
}
/** Does a tool belong under a topic: its slug or name uses one of the topic's
 *  own words, or its whole listing uses two of its words, one of them its own? */
export function toolFits(id, name, listing) {
  const topic = TOPIC_OF.get(id);
  if (!topic) return false;
  const own = found(topic.own, listing).size;
  return found(topic.own, name).size > 0 || (own > 0 && own + found(topic.loose, listing).size >= 2);
}
/** The topic a tool of ours sits in: the one its listing uses most words of, a
 *  word in its slug or name counting more. A tool whose name says no topic is
 *  in none: one word of a long text files it under anything. Nor is one whose
 *  name has only a loose word of it, unless its listing uses one of its own. */
export function topicOfTool(name, listing) {
  let best = OTHER_TOPIC.id, most = 0;
  for (const { id, own, loose } of TOPICS) {
    const named = found(own, name).size, hinted = found(loose, name).size, said = found(own, listing).size;
    if (!named && !(hinted && said)) continue;
    const n = 4 * named + 2 * hinted + said;
    if (n > most) { most = n; best = id; }
  }
  return best;
}
