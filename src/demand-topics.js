// The demand radar's topics, in our own words. A request whose wording may not
// be shown (src/demand-radar.js) is counted under one of these labels, so a
// label never quotes a caller. The first topic, in this order, with the most
// matches in a request's wordings takes it; none, and it is "other".
const t = (id, label, re) => ({ id, label, re: new RegExp(re, "gi") });
export const TOPICS = Object.freeze([
  t("crypto-prices", "Crypto prices and indicators", "\\b(bitcoin|btc|ethereum|eth|crypto\\w*|coins?|tokens? price|ohlcv|candles?|rsi|ema|macd|orderbook|funding rate|liquidity)\\b"),
  t("stocks-filings", "Stocks, funds and company filings", "\\b(stocks?|shares?|ticker|equit(y|ies)|etf|sec filings?|filings|insider|earnings|dividends?|10-k|13f|portfolio)\\b"),
  t("economic-data", "Economic statistics", "\\b(cpi|inflation|unemployment|gdp|bls|labor statistics|macro series|interest rates?|treasury|lns\\d+|cusr\\w+)\\b"),
  t("forecasts-markets", "Forecasts and prediction markets", "\\b(kalshi|polymarket|prediction[ -]markets?|odds|falsifier|forecast(ing)?|betting)\\b"),
  t("time-zones", "Time zones and timestamps", "\\b(time ?-?zones?|timezones?|timestamps?|unix|epoch|utc|iana|datetime)\\b"),
  t("dates", "Dates, durations and calendars", "\\b(dates?|durations?|days?|weekday|day of week|holidays?|calendar|schedul(e|ing)|minutes)\\b"),
  t("hashing", "Hashes, checksums and integrity checks", "\\b(sha-?\\d+|md5|crc32|hash(es|ing)?|checksums?|digests?|fingerprint|integrity|content-addressed)\\b"),
  t("encoding", "Encoding and decoding", "\\b(base ?-?(16|32|58|64)|hex|encod(e|ed|ing)|decod(e|ed|ing)|url-safe|utf-8|binary)\\b"),
  t("sign-in-tokens", "Sign-in tokens and claims", "\\b(jwt|jti|claims?|oauth|bearer|expiration|auth proof|authentication)\\b"),
  t("unique-ids", "Unique IDs and codes", "\\b(uuids?|guids?|unique (ids?|identifiers?)|identifiers?|ulid|join codes|passwords?)\\b"),
  t("units", "Unit conversion", "\\b(gallons?|lit(er|re)s?|miles?|kilomet(er|re)s?|feet|foot|met(er|re)s?|pounds?|stones?|kg|psi|kilopascals?|watts?|kilowatts?|btu|joules?|horsepower|units?|altitude|celsius|fahrenheit|pood)\\b"),
  t("math-statistics", "Math and statistics", "\\b(calculat(e|or|ion)|math\\w*|arithmetic|lcm|least common multiple|fractions?|percent(age)?|statistics|mean|outliers?|sum|modular|number words?|digits)\\b"),
  t("tables", "Spreadsheets and tables", "\\b(csv|xlsx?|excel|spreadsheets?|columns?|rows?|delimit(ed|er)|semicolon\\S*|tabular)\\b"),
  t("json", "JSON checks and formatting", "\\b(json|schema|pretty-?print|indent(ation)?|manifest)\\b"),
  t("log-analysis", "Log files and incident data", "\\b(logs?|incident|payloads|forensics)\\b"),
  t("writing", "Writing, rewriting and text clean-up", "\\b(rewrite|human voice|lowercase|uppercase|proofread|grammar|clean up|plain text|clean text|translate|translation|draft)\\b"),
  t("research", "Research and summaries", "\\b(summar(y|ize|ise|ization)|briefs?|briefing|research|due diligence|cited|teardown|competitors?|intelligence)\\b"),
  t("web-search", "Web search and news", "\\b(search|news|reverse search|top results|specifications?|results record)\\b"),
  t("web-pages", "Reading and checking web pages", "\\b(web ?pages?|websites?|urls?|html|scrape|crawl|fetch a|canonical|slug|browser|what changed)\\b"),
  t("social-media", "Social media profiles and posts", "\\b(instagram|tiktok|twitter|linkedin|facebook|reddit|posts?|engagement|followers?|social media)\\b"),
  t("images-codes", "Images, QR codes and barcodes", "\\b(images?|photos?|pictures?|qr|barcodes?|ocr|screenshots?|logos?|pixels?|heic)\\b"),
  t("audio-video", "Audio and video", "\\b(audio|videos?|podcasts?|youtube|transcri(be|pt|ption)|webcast|live stream|speech|music|overlay)\\b"),
  t("documents", "PDFs and documents", "\\b(pdfs?|docx?|documents?|invoices?|contracts?|legal|forms?|shipping)\\b"),
  t("jobs", "Jobs and hiring", "\\b(jobs?|hiring|vacanc(y|ies)|recruit\\w*|resumes?|postings?|remote work)\\b"),
  t("travel", "Travel and bookings", "\\b(flights?|hotels?|book a|booking|trains?|itinerary|airfare|restaurants?|travel)\\b"),
  t("shopping", "Shopping and product questions", "\\b(headphones|buy a|products?|shopping|reviews?|under \\$\\d+|cars?)\\b"),
  t("site-building", "Building and running a website", "\\b(blog|static site|hosting|deploy|website builder|cms|wordpress|cdn|landing page)\\b"),
  t("weather", "Weather and environment", "\\b(weather|rain|temperature|storms?|air quality|climate|tides?)\\b"),
  t("network", "Networks, domains and email setup", "\\b(ip|cidr|dns|domains?|edge server|network ranges?|dkim|dmarc|waf|geolocate)\\b"),
  t("agent-safety", "Safety of agent tools and servers", "\\b(mcp|prompt injection|tool poisoning|supply chain)\\b"),
  t("security", "Security checks and known flaws", "\\b(cve|nvd|epss|vulnerabilit(y|ies)|breach|security|malware|phishing)\\b"),
  t("receipts-proofs", "Receipts, signatures and proofs", "\\b(receipts?|signatures?|signed|sign a|approval|proofs?|attest\\w*|verify identity|evidence)\\b"),
  t("wallets-chains", "Wallets and on-chain records", "\\b(wallets?|on-?chain|blockchain|transactions?|nfts?|smart contracts?|defi|escrow)\\b"),
  t("agent-payments", "Payments between agents and sellers", "\\b(x402|402|payments?|usdc|paywall|refunds?|facilitator|sellers?)\\b"),
  t("ai-models", "AI models and agents", "\\b(llm|gpt\\S*|models?|chat endpoint|inference|embeddings?|agents?|prompts?|eval)\\b"),
  t("code", "Running and checking code", "\\b(javascript|python|run code|execute code|regex|sql|lint|compile|code)\\b"),
  t("public-records", "Public records and registries", "\\b(fcc|licen[cs]es?|device id|fleet|registry|patents?|grants?|court|permits?|company records?)\\b"),
]);
export const OTHER_TOPIC = Object.freeze({ id: "other", label: "Other requests" });

/** The topic id for one request's wordings: most matches wins, then this list's order. */
export function topicOf(wordings) {
  const text = (wordings || []).slice(0, 5).join("\n").slice(0, 2500);
  let best = OTHER_TOPIC.id, most = 0;
  for (const { id, re } of TOPICS) {
    const n = new Set((text.match(re) || []).map((m) => m.toLowerCase())).size;
    if (n > most) { most = n; best = id; }
  }
  return best;
}

const found = (re, text) => new Set((String(text).match(re) || []).map((m) => m.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").replace(/(?<=\w{3})s$/, "")));
const RE_OF = new Map(TOPICS.map((x) => [x.id, x.re]));
// The same word, or one that differs only in its ending.
const near = (a, b) => {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return a === b || (n >= 5 && n >= Math.min(a.length, b.length) - 2);
};
/** Does a tool's own listing use any of the topic words this request uses?
 *  True for a request in no named topic: there is nothing to compare. */
export function sharesTopicWords(id, wordings, listing) {
  const re = RE_OF.get(id);
  if (!re) return true;
  const has = [...found(re, listing)];
  return [...found(re, (wordings || []).slice(0, 5).join("\n"))].some((w) => has.some((h) => near(w, h)));
}
/** Does a tool belong under a topic: its slug or name uses a word of it, or its
 *  whole listing uses two? */
export function toolFits(id, name, listing) {
  const re = RE_OF.get(id);
  return !!re && (found(re, name).size > 0 || found(re, listing).size >= 2);
}
/** The topic a tool of ours sits in: the one its listing uses most words of,
 *  a word in its slug or name counting three times. A tool whose name says no
 *  topic is in none: one word of a long text files it under anything. */
export function topicOfTool(name, listing) {
  let best = OTHER_TOPIC.id, most = 0;
  for (const { id, re } of TOPICS) {
    const named = found(re, name).size;
    if (!named) continue;
    const n = 2 * named + found(re, listing).size;
    if (n > most) { most = n; best = id; }
  }
  return best;
}
