// The words buyers use for a task that the catalog names another way, for the
// /api/find lexical ranker. A rule fires when every word it lists is in the
// query; it appends the catalog's own words (a slug, a slug word or a curated
// tag), the same mechanism as the "units" and "forex" terms in src/find.js.
// The buyer's words stay in the query: a synonym adds, it never replaces.
//
// Kept to words that name ONE capability whatever surrounds them, measured
// against the demand board's find-misses (2026-11-22). A word that also means
// something else in the catalog ("add", "difference", "duration" alone) is
// listed only beside the second word that makes it this task.
// scripts/test-find-synonyms.js checks every rule's targets against the live
// catalog, so a renamed tool or tag fails there instead of going quiet here.

export const FIND_SYNONYMS = Object.freeze([
  // Weather questions the catalog answers under another name: a frost (or
  // heat) forecast is a threshold check on the forecast, wave height and surf
  // are the marine forecast, and a pollen forecast is the air quality one.
  { when: ["frost"], add: ["weather-thresholds"] },
  { when: ["wave", "height"], add: ["marine-forecast"] },
  { when: ["waves"], add: ["marine-forecast"] },
  { when: ["surf"], add: ["marine-forecast"] },
  { when: ["pollen"], add: ["air-quality-forecast"] },
  // base64 and friends decode to "plain text"; the catalog says decode.
  { when: ["plaintext"], add: ["decode"] },
  // The calculator's operations name it. "calculator" itself is its alias: a
  // rule adding the slug for it outranked the tool a query's other words name
  // ("mortgage calculator", "subnet calculator", "cagr calculator").
  { when: ["multiply"], add: ["calc"] },
  { when: ["divide"], add: ["calc"] },
  { when: ["subtract"], add: ["calc"] },
  // The span between two dates is date-diff (duration parses "2h30m").
  { when: ["duration", "between"], add: ["date-diff"] },
  { when: ["time", "difference"], add: ["date-diff"] },
  // Measurement units, and a unit the converter knows by its plural only.
  { when: ["measurement"], add: ["units"] },
  { when: ["stone"], add: ["units"] },
  // Counting a table's rows is the lint tools' structure check (csv-lint
  // returns row and column counts).
  { when: ["count", "rows"], add: ["lint"] },
  // A briefing is a brief.
  { when: ["briefing"], add: ["brief"] },
  { when: ["briefings"], add: ["brief"] },
  // "time zones" and "timezones" are the catalog's "timezone".
  { when: ["time", "zones"], add: ["timezone"] },
  { when: ["time", "zone"], add: ["timezone"] },
  { when: ["timezones"], add: ["timezone"] },
  // "readclean" names a reader-mode tool: the article extractor, which reads
  // one URL as clean markdown (demand board, 2026-11-26). Its words split
  // ("read" and "clean") are not a rule: they also mean reading and cleaning
  // a csv, a json document or a pdf.
  { when: ["readclean"], add: ["extract", "scraping", "markdown"] },
  // Junk in a text or a log dump is what the text hygiene pack removes (it
  // redacts, dedupes and sorts a dump: its tagline says log dumps). "junk"
  // alone is not a rule: junk mail is an email question. Cleaning junk names
  // the same pack, so the "clean" operation reads covered by it, never by the
  // line deduper alone (which only removes duplicates).
  { when: ["junk", "text"], add: ["skill-text-hygiene", "hygiene"] },
  { when: ["junk", "lines"], add: ["skill-text-hygiene", "hygiene"] },
  { when: ["junk", "log"], add: ["skill-text-hygiene", "hygiene"] },
  { when: ["junk", "logs"], add: ["skill-text-hygiene", "hygiene"] },
  { when: ["clean", "junk"], add: ["skill-text-hygiene", "hygiene"] },
  // Find-misses for tools the catalog sells under another word (demand
  // board, 2026-11-22 stale review). Each rule names the tool by its slug.
  // Text read out loud is speech made from text, not text statistics.
  { when: ["read", "loud"], add: ["tts"] },
  { when: ["read", "aloud"], add: ["tts"] },
  // A voiceover is speech made from text.
  { when: ["voiceover"], add: ["tts"] },
  // Watching a website for changes is the page-change tool ("monitor" alone
  // is the monitor products; "changes" alone is a diff of anything).
  { when: ["website", "changes"], add: ["page-change"] },
  { when: ["website", "changed"], add: ["page-change"] },
  // Judging an MCP server before installing it is the package check.
  { when: ["mcp", "risk"], add: ["mcp-package-check"] },
  { when: ["mcp", "assessment"], add: ["mcp-package-check"] },
  { when: ["mcp", "evaluation"], add: ["mcp-package-check"] },
  // An hour named beside a place is a conversion ("3pm New York in Tokyo"),
  // not a reading of the clock.
  ...["am", "pm"].flatMap((h) => Array.from({ length: 12 }, (_, i) => ({ when: [`${i + 1}${h}`], add: ["timezone", "convert"], unless: ["cron", "schedule", "remind"] }))),
  // Asking whether a statement carries an injection is the guard's job too.
  { when: ["sql", "injection"], add: ["sql-guard"] },
  // Translating written text is a model's job; the dub tool speaks it.
  { when: ["translate", "text"], add: ["llm"], unless: ["voice", "audio", "speech", "video", "speak"] },
  // So is translating anything into a named language ("translate a sign into Spanish").
  ...["spanish", "french", "german", "italian", "portuguese", "dutch", "polish", "turkish", "russian", "ukrainian", "arabic", "hebrew", "hindi", "chinese", "mandarin", "japanese", "korean", "vietnamese", "english"].map((lang) => ({ when: ["translate", lang], add: ["llm", "inference", "chat"], unless: ["voice", "audio", "speech", "video", "speak", "aloud", "loud"] })),
  // A SQL statement checked before it runs is sql-guard, unless the query is
  // over chain data or names the signed approval.
  { when: ["sql", "safe"], add: ["sql-guard"], unless: ["onchain", "chain", "blockchain", "certificate"] },
  { when: ["check", "sql"], add: ["sql-guard"], unless: ["onchain", "chain", "blockchain", "certificate"] },
  // A statement checked before it writes is sql-guard.
  { when: ["postgres", "write"], add: ["sql-guard"] },
  // Reading a 402 before paying it is the x402 audit.
  { when: ["x402", "compatibility"], add: ["x402-audit"] },
  { when: ["x402", "diagnostics"], add: ["x402-audit"] },
  // Profiling a table (missing values, duplicates, type conflicts) is csv-lint.
  { when: ["csv", "profiling"], add: ["csv-lint"] },
  { when: ["tabular"], add: ["csv-lint"] },
  { when: ["tabular", "audit"], add: ["csv-lint"] },
  // Canonical JSON (sorted keys) is json-format's canonical mode.
  { when: ["canonicalize", "json"], add: ["json-format"] },
  // Auditing a website is the domain audit, unless the query names the SEO,
  // launch or page-speed check (those tools' own words then rank them). Only
  // those three: beside "links" or "performance" the domain audit is what
  // keeps the query served.
  { when: ["website", "audit"], add: ["domain-audit"], unless: ["seo", "launch", "speed"] },
  { when: ["summarization"], add: ["summarize"] },
  { when: ["whale", "transfers"], add: ["asset-transfers"] },
  { when: ["cited", "answer"], add: ["answer"] },
  { when: ["utm"], add: ["url-parse"] },
  // Demand-board rows the rules above left missed (2026-12-01 review).
  // A seller's integrity, or whether it can be trusted, is its trust evidence.
  { when: ["seller", "integrity"], add: ["seller-trust"] },
  { when: ["seller", "trustworthy"], add: ["seller-trust"] },
  // Asked as an audit of that integrity: the audit is the same evidence read.
  { when: ["seller", "integrity", "audit"], add: ["seller-trust"] },
  // A statement that mutates data is what sql-guard reviews before it runs
  // ("mutating" beside "sql": a mutating webhook or API call is another job).
  { when: ["mutating", "sql"], add: ["sql-guard"] },
  // Asked as a gate before the statement executes: the guard is that gate.
  { when: ["mutating", "sql", "execute"], add: ["sql-guard"] },
  // The 402 challenge a URL answers is what x402-quote decodes, without paying.
  { when: ["x402", "challenge"], add: ["x402-quote"] },
  // Inspecting it before paying is the same read: the quote does not pay.
  { when: ["x402", "challenge", "paying"], add: ["x402-quote"] },
  // Validating a purchase BEFORE paying is the audit of the seller's 402
  // (after paying, it is x402-verify: "paying" keeps the two apart).
  { when: ["validate", "x402", "paying"], add: ["x402-audit"] },
  // A holiday calendar is a list of public holidays unless the query names
  // another calendar: the one word added lifts public-holidays over its
  // siblings on these two words alone and leaves a query that names the
  // exchange, bank, school or settlement calendar with that tool.
  { when: ["holiday", "calendar"], add: ["public"] },
  // The search-quality corpus (scripts/fixtures/find-quality-corpus.json,
  // 2026-12-07): words buyers write for a capability the catalog writes
  // another way.
  // Rain, snow and storms are weather; the word alone names no other tool here.
  { when: ["rain"], add: ["weather", "forecast"] },
  { when: ["raining"], add: ["weather", "forecast"] },
  { when: ["rainy"], add: ["weather", "forecast"] },
  { when: ["snow"], add: ["weather", "forecast"] },
  { when: ["snowing"], add: ["weather", "forecast"] },
  { when: ["storm"], add: ["weather", "forecast"] },
  { when: ["umbrella"], add: ["weather", "forecast"] },
  // A forecast by the day or the week is the weather's ("7 day forecast"); a
  // forecast alone is also a time series method.
  { when: ["day", "forecast"], add: ["weather"] },
  { when: ["week", "forecast"], add: ["weather"] },
  { when: ["weekend", "forecast"], add: ["weather"] },
  // A PDF of a web page is made from its picture: the page is captured, then the
  // images are put in a PDF. Reading a PDF that a page links to is another job.
  ...["web", "website"].map((w) => ({ when: [w, "page", "pdf"], add: ["images-to-pdf", "screenshot", "visual", "png"], unless: ["read", "text", "extract", "markdown", "summarize", "summary", "find", "link", "links", "linked", "from"] })),
  // "webpage" is the catalog's "web page".
  { when: ["webpage"], add: ["web", "page"] },
  { when: ["webpages"], add: ["web", "pages"] },
  // Open Graph tags are what the catalog writes as "opengraph".
  { when: ["open", "graph"], add: ["opengraph"] },
  { when: ["og", "tags"], add: ["opengraph"] },
  // Time zone abbreviations name the zone converter.
  ...["est", "edt", "pst", "pdt", "cst", "cdt", "mst", "mdt", "cet", "cest", "bst", "jst", "aest", "ist"].map((z) => ({ when: [z], add: ["timezone"] })),
  // Vulnerabilities, in the plural, are CVEs.
  { when: ["vulnerabilities"], add: ["cve"] },
  // A coin still pegged is the peg check's question.
  { when: ["pegged"], add: ["peg"] },
  // Mail that lands in spam is a deliverability question.
  { when: ["emails", "spam"], add: ["deliverability"] },
  { when: ["email", "spam"], add: ["deliverability"] },
  // A chat log is what the text hygiene pack cleans.
  { when: ["chat", "log"], add: ["skill-text-hygiene", "hygiene"] },
  { when: ["chat", "logs"], add: ["skill-text-hygiene", "hygiene"] },
  // The /recipes tasks, as a person reads their headings (2026-12-14). How
  // easy a text is to read is its readability; "read" alone is any reader.
  { when: ["easy", "read"], add: ["readability"] },
  { when: ["easy", "reading"], add: ["readability"] },
  // Researching a topic is a cited web answer about it; "research" alone
  // keeps the research reports first.
  { when: ["research", "topic"], add: ["answer"] },
  // Plain task wordings (scripts/test-find-task-phrasings.js). Shortening a
  // report, an article or a text is a summary of it ("shorten" beside a link
  // is the short-link tools' word).
  { when: ["shorten", "report"], add: ["summarize"] },
  { when: ["shorten", "article"], add: ["summarize"] },
  { when: ["shorten", "text"], add: ["summarize"] },
  { when: ["shorten", "document"], add: ["summarize"] },
  // A recording put into words, or what is said in one, is a transcription.
  { when: ["recording", "words"], add: ["transcribe"] },
  { when: ["recording", "written"], add: ["transcribe"] },
  { when: ["said", "recording"], add: ["transcribe"] },
  { when: ["said", "audio"], add: ["transcribe"] },
  { when: ["said", "mp3"], add: ["transcribe"] },
  // A summary of a CSV is its columns' statistics, and validating one is the
  // structure check, unless the query names the schema it is mapped onto.
  { when: ["summarize", "csv"], add: ["csv-aggregate"] },
  { when: ["validate", "csv"], add: ["csv-lint"], unless: ["schema", "import", "map", "mapping"] },
].map((r) => Object.freeze({ when: Object.freeze(r.when), add: Object.freeze(r.add), ...(r.unless ? { unless: Object.freeze(r.unless) } : {}) })));

/**
 * Append the catalog words the query's synonyms name. Mutates `terms`;
 * returns a map from each added word to the query words that brought it in,
 * so coverage can read an added word as covering the words it stands for.
 * @param {string[]} terms
 * @returns {Map<string, string[]>}
 */
export function applySynonyms(terms) {
  const have = new Set(terms);
  const from = new Map();
  for (const rule of FIND_SYNONYMS) {
    if (!rule.when.every((w) => have.has(w)) || (rule.unless && rule.unless.some((w) => have.has(w)))) continue;
    for (const a of rule.add) {
      if (!have.has(a)) { terms.push(a); have.add(a); }
      from.set(a, [...new Set([...(from.get(a) || []), ...rule.when])]);
    }
  }
  return from;
}

// OPERATION WORDS: what a task asks to compute or check. A top hit whose own
// text (slug, name, description, tags, aliases) never mentions the operation
// does not do the job, however strongly the rest of the query names it: "sum
// the totals of a csv" reaches csv-to-json on "csv" and "parse", and csv-to-json
// sums nothing (the demand board's real gaps, 2026-11-22). /api/find keeps
// such a query a miss, so the need is still recorded. Each word lists the
// words a tool that does the operation writes instead ("clean html" is what
// html-strip does, "total word count" what count does, "the sun's position"
// what sun-times gives as elevation and azimuth): the word vetoes only when
// the top hit mentions none of them.
export const FIND_OPERATION_SAME = Object.freeze(new Map([
  ["sum", ["sums"]], ["sums", ["sum"]],
  ["total", ["totals", "sum", "count", "calc", "calculate"]], ["totals", ["total", "sum", "count", "calc", "calculate"]],
  ["aggregate", ["aggregation"]],
  ["distinct", ["unique"]],
  ["signature", ["signatures"]], ["signatures", ["signature"]],
  ["position", ["elevation", "azimuth", "coordinates", "location"]],
  ["validity", ["valid", "validate", "validation"]],
  ["adjusted", ["adjustment"]],
  ["headers", ["header"]],
  ["clean", ["strip", "sanitize", "scrub"]],
].map(([w, same]) => [w, Object.freeze(same)])));
export const FIND_OPERATION_WORDS = Object.freeze(new Set(FIND_OPERATION_SAME.keys()));
