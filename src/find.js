// One-call tool resolver. Instead of an agent spending tokens searching the web
// and reading pages just to discover how to do something, it sends a task
// description here and gets back the best-matching tool(s) with everything needed
// to call them directly: route, price, input schema, and a ready example.
// Deterministic ranking (no LLM, no tokens): the words a query shares with a tool,
// joined with how close the two are in meaning (src/find-meaning.js). Every search
// surface reads it: /api/find, /.well-known/search, /search and the connector's
// catalog.find and catalog.search.
import { capabilityGap, gapNamedBy } from "./capability-gaps.js";
import { partialFields, clampFields } from "./partial-answer.js";
import { toolList } from "./pages.js";
import { queryTerms, singularCandidates, versionTerms, arithmeticAsk, TERM_FALSE_FRIENDS } from "./query-terms.js";
import { phraseAliasHits, boundedPhraseNames, DIRECTED_NAMES } from "./phrase-aliases.js";
import { applySynonyms, FIND_OPERATION_WORDS, FIND_OPERATION_SAME } from "./find-synonyms.js";
import { notOfferedIn, notOfferedField, NOT_TYPOS, offWebScope } from "./find-scope.js";
import { withoutAttributions } from "./data-attribution.js";
import { taskKeyNouns } from "./find-key-noun.js";
import { meaningScores, warmMeaning } from "./find-meaning.js";
// An advice disclaimer ("Information, not investment advice.") is a notice,
// not what a tool does: like an attribution sentence it is left out of the
// text a tool is ranked on, so "investment decision" never finds a report by
// the sentence that says it is not investment advice.
const ADVICE_NOTICE_RE = /\b(?:information, )?not (?:investment|financial|trading|legal|tax|medical)(?:, (?:investment|financial|trading|legal|tax|medical))*(?:,? or (?:investment|financial|trading|legal|tax|medical))? advice\.?/gi;
export function withoutAdviceNotices(text) { return String(text ?? "").replace(ADVICE_NOTICE_RE, " "); }
import { rankSkillPacks } from "./skills.js";
import { findOutputFields } from "./find-output.js";
import { quotedFields } from "./quoted-from.js";
import { UNIT_CATEGORIES } from "./tools/convert-gen.js";
import { UNIT_ALIASES } from "./tools/kit2.js";

// Common English stopwords that contribute noise instead of intent. Kept short
// on purpose — every word here matches many tool descriptions, so dropping it
// from the query sharpens ranking without affecting recall on the intent words.
// Words that are values rather than capabilities: anything carrying a digit,
// a long unbroken token (an encoded payload), or a part of an IANA zone name.
// A fiat currency code or name is a value only inside a currency-conversion
// query (applyCurrencyTerms below): there it is the amount's unit, which no
// tool describes, while the tool that converts it carries "forex". Anywhere
// else ("yuan devaluation", "pay in euros") it can still define the task.
const TIMEZONE_WORDS = (() => {
  const set = new Set();
  try {
    for (const z of Intl.supportedValuesOf("timeZone")) for (const w of z.toLowerCase().split(/[/_-]+/)) if (w.length > 2) set.add(w);
  } catch { /* older runtimes: no zone list, nothing excluded */ }
  return set;
})();
// A month or a weekday names WHEN, never what: "public holidays in june"
// asks for the holidays tool, and no tool describes June. "tomorrow" and
// "tonight" are the same kind of word ("will it rain tomorrow").
const CALENDAR_WORDS = new Set([
  "tomorrow", "tonight",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
]);
export function isValueTerm(term) {
  const t = String(term || "");
  return /\d/.test(t) || t.length >= 16 || TIMEZONE_WORDS.has(t) || CALENDAR_WORDS.has(t);
}

// A query word found inside a slug, a name or a tool's text. The words on
// the shared false-friend list (src/query-terms.js TERM_FALSE_FRIENDS, the
// rule /api/route reads: "add" is not "address") match only where the text
// does not go on as the other word; every other word is a plain substring.
const inText = (str, term) => (Object.hasOwn(TERM_FALSE_FRIENDS, term) ? TERM_FALSE_FRIENDS[term].test(str) : str.includes(term));

// Shared with the connector's catalog.search (src/mcp-http.js), so both read
// a task's words the same way.
export const FIND_STOPWORDS = Object.freeze(new Set([
  "a", "an", "the", "of", "in", "on", "to", "for", "with", "by", "and", "or",
  "is", "are", "was", "were", "be", "been", "this", "that", "it", "as", "at",
  "from", "into", "onto", "my", "me", "i", "you", "your", "we", "our",
  "do", "does", "did", "can", "will", "would", "should",
]));
const STOPWORDS = FIND_STOPWORDS;

// Every unit word the retired ~970 pairwise convert-<from>-to-<to> slugs used
// to lexical-match, derived from the live conversion table (full ids split on
// hyphens, e.g. "nautical-miles" → nautical + miles) plus the short aliases
// unit-convert accepts (km, kg, mph, …). A query containing any of these words
// gets the synthetic term "units" appended, which maps it onto unit-convert's
// curated "units" tag — so "convert stones to kg"-style tasks still resolve to
// the one surviving converter instead of tying across unrelated *-convert
// tools. "per"/"us" are dropped: they appear inside compound ids
// (miles-per-hour, us-gallons) but are far too generic as standalone triggers.
// Known tradeoff: generic time words (days/hours/years/seconds/light) stay in
// the set, adding mild recall noise for date-ish queries. Deliberate — the
// find suite locks the current behavior; trim later if it bites.
const UNIT_WORDS = new Set(
  [
    ...Object.values(UNIT_CATEGORIES).flatMap((cat) => Object.keys(cat.units).flatMap((id) => id.split("-"))),
    ...Object.keys(UNIT_ALIASES),
  ].filter((w) => w.length > 1 && !STOPWORDS.has(w) && w !== "per" && w !== "us")
);

// Fiat-currency intent, the same mechanism as "units": "convert currency" and
// "convert usd to eur" ranked the *-convert tools on "convert" ("currency" also
// sits inside "cryptocurrency" across the crypto kits, so it narrows little)
// and read as a miss while fx-rate does the task. A query that names money
// gets the synthetic "forex" term (a curated tag on the fx tools); a verb form
// of "convert" (or "exchange") also adds "convert" (a curated fx-rate tag). Currency codes and
// names count only when two appear, and a crypto word anywhere keeps the query
// with the crypto tools ("convert eth to usd" names one fiat code). The query
// must also ask for a conversion ("convert" or one of its forms): a text that
// only names money ("a G10 FX dashboard" inside a pack's description) keeps
// its own words, so a tool's own description still finds that tool. Returns
// true when the rule fired; only then do fiat words stop defining the task.
const CURRENCY_WORDS = new Set(["currency", "currencies", "forex", "fx", "fiat"]);
const FIAT_CODES = new Set([
  "usd", "eur", "jpy", "gbp", "chf", "cad", "aud", "nzd", "sek", "nok", "dkk", "pln", "czk", "huf", "ron",
  "bgn", "isk", "brl", "cny", "hkd", "idr", "ils", "inr", "krw", "mxn", "myr", "sgd", "thb", "zar",
  "dollar", "dollars", "euro", "euros", "yen", "peso", "pesos", "rupee", "rupees", "yuan", "franc", "francs", "sterling",
]);
const FIAT_NAME_CODES = { dollar: "usd", dollars: "usd", euro: "eur", euros: "eur", yen: "jpy", rupee: "inr", rupees: "inr", yuan: "cny", franc: "chf", francs: "chf", sterling: "gbp" };
const CRYPTO_WORDS = new Set(["crypto", "cryptocurrency", "cryptocurrencies", "coin", "coins", "token", "tokens", "bitcoin", "btc", "eth", "ether", "ethereum", "sol", "solana", "usdc", "usdt", "stablecoin", "stablecoins", "onchain", "chain", "wallet"]);
const CONVERT_FORMS = new Set(["exchange", "converter", "converters", "conversion", "conversions", "converting", "converts", "converted"]);
// Two DIFFERENT currencies are also a conversion when the query joins them
// ("rupee to peso", "eur/jpy", "euro vs yen") or asks for their rate ("euro
// yen rate"); listed side by side with neither ("a currency usd eur
// dashboard") or joined by "and" ("translate it in dollars and euros") they
// stay words of the task. A name and its code are one currency.
const PAIR_JOIN_RE = /^\s*(?:to|into|in|vs\.?|versus|per|against|for|\/|->|=>|→)\s*$/u;
const RATE_WORDS = new Set(["rate", "rates", "fx", "forex", "exchange"]);
// "currency rates", "exchange rate today", "fx rates": nothing but money and
// rate words is the everyday question, what one currency is worth in another.
// A crypto word, or any other word, keeps its own reading.
const RATE_TALK = new Set([...CURRENCY_WORDS, ...RATE_WORDS, "today", "todays", "live", "current", "latest", "foreign", "money", "daily", "now"]);
function asksForRates(terms) {
  return terms.some((t) => t === "rate" || t === "rates") && terms.some((t) => t === "exchange" || CURRENCY_WORDS.has(t)) && terms.every((t) => RATE_TALK.has(t));
}
function currencyOf(t) { return FIAT_NAME_CODES[t] || (t === "pesos" ? "peso" : t); }
function joinedPair(q) {
  const s = String(q || "").toLowerCase();
  if (!s || s.length > 512) return false;
  const runs = [...s.matchAll(/[\p{L}\p{N}]+/gu)];
  for (let i = 0; i < runs.length; i++) {
    if (!FIAT_CODES.has(runs[i][0])) continue;
    for (let j = i + 1; j < runs.length && j <= i + 2; j++) {
      if (!FIAT_CODES.has(runs[j][0])) continue;
      if (currencyOf(runs[i][0]) === currencyOf(runs[j][0])) continue;
      if (j === i + 1 && PAIR_JOIN_RE.test(s.slice(runs[i].index + runs[i][0].length, runs[j].index))) return true;
      if (j === i + 2 && /^(?:to|into|vs|versus|per|against)$/.test(runs[i + 1][0])
        && /^\s+$/.test(s.slice(runs[i].index + runs[i][0].length, runs[i + 1].index))
        && /^\s+$/.test(s.slice(runs[i + 1].index + runs[i + 1][0].length, runs[j].index))) return true;
    }
  }
  return false;
}
export function applyCurrencyTerms(terms, q) {
  if (terms.some((t) => CRYPTO_WORDS.has(t))) return false;
  const rates = asksForRates(terms);
  const pair = new Set(terms.filter((t) => FIAT_CODES.has(t)).map(currencyOf)).size >= 2;
  const asked = rates || terms.includes("convert") || terms.some((t) => CONVERT_FORMS.has(t))
    || (pair && (joinedPair(q) || terms.some((t) => RATE_WORDS.has(t))));
  if (!asked) return false;
  if (!rates && !terms.some((t) => CURRENCY_WORDS.has(t)) && terms.filter((t) => FIAT_CODES.has(t)).length < 2) return false;
  if (!terms.includes("forex")) terms.push("forex");
  // A conversion asked by a joined pair or a rate word is the same task as
  // "convert": it reads the converter's curated tag too.
  if (!terms.includes("convert")) terms.push("convert");
  // A currency the fx tools do not spell out ("rupees to pesos") leaves only
  // "forex" and "convert", and "convert" is a whole slug word on every
  // *-convert tool: "currency" (an fx-rate tag) is the task's own word.
  if (!terms.includes("currency")) terms.push("currency");
  // A currency named in words also reads as its code, which the fx tools describe.
  for (const t of [...terms]) { const code = FIAT_NAME_CODES[t]; if (code && !terms.includes(code)) terms.push(code); }
  return true;
}

// Delegated-purchase intent (see the synthetic "sor" term below). Both sets
// must hit for the term to be appended - "buy bitcoin price" stays a crypto
// query, and "pay an EXTERNAL api" becomes a router query.
// A ROOM THAT IS NOT A PLACE TO STAY: "a hospital room", "a conference
// room", "an escape room". The room-types pack reads the rooms of a hotel or
// rental page, so in such a query the word "room" names no tool: it never
// counts as a word naming the top hit when the rules below decide whether an
// uncovered word left the query unserved. A narrow named list; every other
// query reads "room" as before (scripts/test-find.js holds the controls).
export const NOT_LODGING_ROOMS = Object.freeze(["hospital", "conference", "meeting", "escape", "chat", "server", "operating", "emergency", "waiting", "class", "court", "board", "break", "war", "panic", "locker", "dressing", "fitting", "boiler", "control"]);
const NOT_LODGING_ROOM_RE = new RegExp(`\\b(?:${NOT_LODGING_ROOMS.join("|")}) rooms?\\b`);
const ROOM_WORDS = new Set(["room", "rooms"]);

const DELEGATION_VERBS = new Set(["buy", "purchase", "pay", "order", "hire", "rent", "outsource", "delegate", "call"]);
const THIRD_PARTY_MARKERS = new Set(["external", "another", "other", "others", "someone", "somebody", "seller", "sellers", "vendor", "third", "party", "third-party", "behalf", "elsewhere", "ecosystem", "marketplace"]);

/**
 * The front-door term a query's OPENING asks for, or null: "search for X" /
 * "look up X" is a web search for X, and a question about how or why the
 * world works ("how does X work", "what is X", "explain X") is the cited
 * answer's job. Weaker than the phrase rules in applyFrontDoorTerms: "what
 * is my ip" and "what is the price of ethereum" open the same way and name a
 * tool that answers them, so findTools adds this term only when no tool
 * answers the rest of the query strongly.
 * @param {string[]} terms  the query's terms so far (a term already there is not added again)
 * @param {string} q
 * @returns {{ term: string, rest: string, words: string[] }|null} the term, the query after its
 *   opening, and the opening's own words
 */
export function openingDoorTerm(terms, q) {
  const ql = String(q || "").toLowerCase();
  let m;
  // "search for videos about X" names the kind of search (the video, image and
  // news searches are tools of their own), so it is not the web search's opening.
  if (!terms.includes("web-search") && !terms.includes("breaking-news")
    && (m = /^\s*(?:search|look\s+up|lookup)\s+(?:for|the\s+web|web|online|about)\b(?!\s+(?:(?:some|the|a|an)\s+)?(?:videos?|images?|pictures?|photos?|news|gifs?)\b)/.exec(ql))) return openingOf("web-search", ql, m[0]);
  if (!terms.includes("answer") && (m = /^\s*(?:how\s+(?:does|do|did|can|is|are)|what\s+(?:is|are|was|were)|why\s+(?:does|do|did|is|are)|explain)\s+(?=\S)/.exec(ql))) return openingOf("answer", ql, m[0]);
  return null;
}

const openingOf = (term, ql, opening) => ({ term, rest: ql.slice(opening.length), words: opening.split(/[^a-z0-9]+/).filter(Boolean) });

// A tool answers the rest of an opening query strongly when, ranked on the
// words after the opening, it is not itself the front-door tool, it covers
// their rarest word, and it leads at OPENING_CLEAR_SCORE or more, or at
// OPENING_STRONG_SCORE or more ahead of the next tool by OPENING_LEAD ("my
// ip"). A query whose defining word no tool covers ("a domain name
// availability"), a world question whose words a tool only grazes ("how do
// solar panels work" against sun-times) or one that several tools share
// alike ("what is x402") stays the web tool's.
const OPENING_STRONG_SCORE = 12;
const OPENING_LEAD = 1.2;
const OPENING_CLEAR_SCORE = 30;

// The words a picture question asks about that another tool reads: its printed
// text, its codes, its colors, its file data.
const OTHER_PICTURE_READS = /\b(?:text|words|ocr|qr|barcodes?|colou?rs?|exif|metadata|gps)\b/;
const PICTURE_QUESTION = /^\s*(?:what|is|are|does|do|how many|which|can you see|describe|tell me)\b.{0,120}\b(?:in|on|about) (?:this|that|the|my|an?|these|those) (?:photos?|pictures?|images?|pics?)\b/;
/** True when a task asks a question about a picture, or for image understanding by name. */
export const picturesAsked = (ql) => /\b(?:image|photo|picture|visual) understanding\b/.test(ql) || (PICTURE_QUESTION.test(ql) && !OTHER_PICTURE_READS.test(ql));

// Text read out of a picture ("read the text in a screenshot"): the reader's
// job. "screenshot" alone is another tool's whole name, so without this the
// tool that takes screenshots led. A reading verb is needed: "add text on an
// image" and "remove text from a photo" are other jobs.
const TEXT_IN_PICTURE = /\b(?:read|extract|get|copy|pull|grab|recogni[sz]e|transcribe) (?:out )?(?:(?:the|all|any|some|its) ){0,2}(?:text|words|writing) (?:(?:out|off) )?(?:in|on|from|of|off|inside|within) (?:(?:a|an|the|this|that|my|these|some|scanned) ){0,2}(?:screenshots?|photos?|pictures?|images?|pics?)\b/;
/** True when a task asks for the text a picture shows. */
export const pictureTextAsked = (ql) => TEXT_IN_PICTURE.test(ql);

// A site status question: a status word ("down", "up", "offline") with a verb
// of being ("is", "are", "went") and a site word or a host name in the four
// words before it. "is bitcoin down today", "break down revenue" and "sign up"
// name no site and stay as they were. Bounded: 64 words, each read at most
// 100 characters long.
const STATUS_WORDS = new Set(["down", "up", "offline", "online", "unreachable", "reachable", "responding"]);
const STATUS_VERBS = new Set(["is", "are", "was", "were", "isnt", "goes", "went", "gone"]);
const SITE_WORDS = new Set(["site", "sites", "website", "websites", "webpage", "server", "servers", "api", "endpoint", "url", "domain", "host", "app", "service"]);
const HOST_RE = /^[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,6}\.[a-z]{2,24}$/;
// `w` cut at its path's first "/" (what /\/.*$/ removed: the first "/" after
// the last line break), in one pass; the pattern retried from every "/".
function beforePathSlash(w) {
  let from = 0;
  for (let i = w.length - 1; i >= 0; i--) if ("\n\r\u2028\u2029".includes(w[i])) { from = i + 1; break; }
  const k = w.indexOf("/", from);
  return k < 0 ? w : w.slice(0, k);
}
export function siteStatusAsked(ql) {
  const words = String(ql || "").slice(0, 500).split(/\s+/).slice(0, 64)
    .map((w) => w.slice(0, 100).replace(/'/g, "").replace(/^[^a-z0-9]+/, "").replace(/[^a-z0-9]+$/, "").replace(/^https?:\/\//, "")).map(beforePathSlash)
    .filter(Boolean);
  for (let j = 1; j < words.length; j++) {
    if (!STATUS_WORDS.has(words[j])) continue;
    const before = words.slice(Math.max(0, j - 4), j);
    if (before.some((w) => STATUS_VERBS.has(w)) && before.some((w) => SITE_WORDS.has(w) || HOST_RE.test(w))) return true;
  }
  return false;
}

/**
 * Append curated front-door tags for web-search / answer / news phrasing.
 * Shared by /api/find and the hosted MCP search_tools lexical scorer so both
 * surfaces agree on the default job. Mutates `terms` in place; safe no-op when
 * the query is not front-door shaped.
 * @param {string[]} terms
 * @param {string} q
 * @param {{ opening?: boolean }} [opts]  opening: false leaves out the
 *   question and "search for" openings (openingDoorTerm), which findTools
 *   adds only when no tool answers the rest of the query strongly
 * @returns {{ term: string, rest: string, words: string[] }|null} the opening (openingDoorTerm), its term added or not
 */
export function applyFrontDoorTerms(terms, q, { opening = true } = {}) {
  const ql = String(q || "").toLowerCase();
  // A question about a picture ("what is in this photo", "is there a dog in
  // this picture") is image understanding, not a web question.
  if (picturesAsked(ql)) {
    if (!terms.includes("image-describe")) terms.push("image-describe");
    return null;
  }
  if (!terms.includes("image-ocr") && pictureTextAsked(ql)) terms.push("image-ocr");
  // Web search: "search the web", "google X", "look up online", "web search for".
  // "google" or "bing" before one of its own products ("google maps places",
  // "bing maps") names that product, not a web search.
  if (!terms.includes("web-search") && (
    /\b(search\s+the\s+(?:web|internet)|web\s+search|internet\s+search|search\s+online|(?:google|bing)\s+(?!(?:maps?|places|sheets?|docs?|drive|calendar|ads|analytics|cloud|play|photos|translate|flights|workspace|gmail|firebase|fonts|my\s+business|business\s+profile|search\s+console)\b)|look\s+up\s+online|look\s+up\s+on\s+the\s+(?:web|internet)|find\s+on\s+the\s+(?:web|internet)|look\s+(?:it|this|that|something|things)\s+up\s+(?:online|on\s+the\s+(?:web|internet)))\b/.test(ql)
    || /\b(search|look\s+up)\s+(for\s+)?(pages?|sites?|urls?|links?)\b/.test(ql)
  )) {
    terms.push("web-search");
  }
  // Cited answer: "answer this question", "with citations", "grounded answer"
  if (!terms.includes("answer") && (
    /\b(answer\s+(this\s+)?(question|me)|answer\s+with\s+citations|cited?\s+answer|grounded\s+answer|question\s+with\s+citations)\b/.test(ql)
    || /\b(what\s+is|who\s+is|explain)\b.+\b(with\s+sources|with\s+citations|cite\s+sources)\b/.test(ql)
  )) {
    terms.push("answer");
  }
  // A PDF summary: "summarize this pdf", "pdf summary". Without it the page
  // and text summarizer's exact slug ("summarize") outranks the PDF one.
  if (!terms.includes("pdf-summarize") && /\bpdfs?\b/.test(ql) && /\bsummar(?:y|ies|ize|izes|izing)\b/.test(ql)) {
    terms.push("pdf-summarize");
  }
  // A status question about a site ("is my site down", "is example.com up
  // right now"): the uptime check's job, which no word of the question names.
  if (!terms.includes("http-check") && siteStatusAsked(ql)) terms.push("http-check");
  const openingDoor = openingDoorTerm(terms, q);
  if (opening && openingDoor) terms.push(openingDoor.term);
  // News: "latest news", "breaking news", "headlines about"
  if (!terms.includes("breaking-news") && (
    /\b(latest\s+news|breaking\s+news|news\s+(about|on|for|headlines)|headlines\s+(about|on|for)|current\s+events)\b/.test(ql)
    // "<topic> news": the topic is the value, the news is the job.
    || /[\p{L}\p{N}]\s+news[\s?.!]*$/u.test(ql)
  )) {
    terms.push("breaking-news");
  }
  return openingDoor;
}

/**
 * Rank catalog tools against a free-text task description.
 * @param {object} catalog  CATALOG map (route -> def)
 * @param {string} query    natural-language task / keywords
 * @param {object} [opts]
 * @param {number} [opts.k=5]        max results
 * @param {string} [opts.baseUrl=""] base for docs links
 * @param {Set<string>} [opts.powSlugs] compute-payable slugs (for the free flag)
 * @returns {{query:string, count:number, results:Array}}
 */
// Most rows one /api/find answer carries, and the default when none is asked
// for. Published on every answer so the ceiling is never read as the match count.
// CONVERSION DIRECTION. "convert markdown to pdf" names a source and a
// target; a tool named pdf-to-markdown shares every word and does the
// opposite. The words around each "to" / "into" (source before, target
// after) and each "from" (target before, source after) are candidate pairs:
// up to two kept terms on each side, stopping at the next direction word.
// A pair only ever matters when some tool's own name states it reversed, so
// "want to convert" or "how to" produce pairs that match nothing.
const DIRECTION_WORDS = new Set(["to", "into", "from"]);
// A clause that removes something ("strip html tags from text", "remove
// duplicates from a list") names what is taken out and what it is taken out
// of, never a source and a target: its "from" is not a conversion, so it
// states no pair (html-strip, whose name reads "html strip to text", read as
// the reverse of that query and ranked last). Its "to" and "into" still read.
const REMOVAL_VERBS = new Set(["strip", "remove", "delete", "drop", "erase", "trim", "dedupe", "deduplicate"]);
// Said of making one thing out of another: "turn X into a Y", "convert X
// into Y". What follows "into" is then the thing asked for, so a tool that
// starts from a Y cannot be it, whatever X is called.
const MAKING_VERBS = new Set(["turn", "turning", "convert", "converting", "make", "making", "change", "transform", "render", "save"]);
export function conversionPairs(q, terms) {
  const kept = new Set(terms);
  const pairs = [];
  // One clause at a time: a pair never spans a sentence or a parenthesis.
  for (const clause of String(q || "").toLowerCase().split(/[.;:!?()\n]+/).slice(0, 16)) {
    const tokens = clause.split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 96);
    const removal = tokens.some((t) => REMOVAL_VERBS.has(t));
    // Up to two kept terms walking away from i, and the direction word that ended the walk.
    const side = (i, step) => {
      const out = [];
      let j = i + step;
      for (; j >= 0 && j < tokens.length && out.length < 2; j += step) {
        if (DIRECTION_WORDS.has(tokens[j])) return { out, stop: tokens[j] };
        if (kept.has(tokens[j])) out.push(tokens[j]);
      }
      return { out, stop: tokens[j] && DIRECTION_WORDS.has(tokens[j]) ? tokens[j] : null };
    };
    for (let i = 0; i < tokens.length && pairs.length < 8; i++) {
      if (!DIRECTION_WORDS.has(tokens[i])) continue;
      const before = side(i, -1), after = side(i, 1);
      if (!before.out.length || !after.out.length) continue;
      if (tokens[i] !== "from") pairs.push({ from: before.out, to: after.out, ...(tokens[i] === "into" && tokens.slice(0, i).some((t) => MAKING_VERBS.has(t)) ? { into: true } : {}) });
      // "from X to Y" is the "to" pair; only a bare "Y from X" reads the other way round.
      else if (!removal && after.stop !== "to" && after.stop !== "into") pairs.push({ from: after.out, to: before.out });
    }
  }
  return pairs;
}
// The directions a tool's own names state: its slug ("pdf-to-markdown"), its
// name ("PDF to Markdown", "Text-to-speech") and its aliases, each read as
// hyphenated words and split once on "to".
let statedReads = 0;
/** Test seam: how many times a tool's names were read for their stated directions. */
export function _statedDirectionReads() { return statedReads; }
function readStatedDirections(t) {
  statedReads++;
  const out = [];
  const add = (text) => {
    const parts = String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").split("-to-");
    if (parts.length !== 2) return;
    const [l, r] = parts.map((x) => new Set(x.split("-").filter(Boolean)));
    if (l.size && r.size) out.push([l, r]);
  };
  add(t.slug);
  add(t.name);
  for (const al of t.aliases || []) add(al);
  return out;
}
// Read once per catalog entry, not once per scored tool per query. The key is
// the entry object the catalog holds (findTools scores a fresh copy of each
// entry on every query, so the copy itself is never seen twice). The slug,
// name and aliases the value was read from are kept beside it and compared on
// every use, so an entry whose names or aliases change (replaced, or edited
// in place) is read again.
const statedMemo = new WeakMap();
function statedDirections(t, entry) {
  const al = t.aliases;
  const keyed = entry !== null && typeof entry === "object" && (al == null || Array.isArray(al));
  if (!keyed) return readStatedDirections(t);
  const m = statedMemo.get(entry);
  if (m && m.slug === t.slug && m.name === t.name && m.aliases.length === (al ? al.length : 0)) {
    let same = true;
    for (let i = 0; i < m.aliases.length; i++) if (m.aliases[i] !== al[i]) { same = false; break; }
    if (same) return m.out;
  }
  const out = readStatedDirections(t);
  statedMemo.set(entry, { slug: t.slug, name: t.name, aliases: al ? al.slice() : [], out });
  return out;
}
/** "reverse" when the tool's names state a pair backwards and never forwards, "forward" when one states it as asked,
 *  "consumes" when one starts from what "turn X into a Y" asks to be made, else null. */
function directionOf(t, pairs, entry) {
  let reverse = null, consumes = null;
  for (const [l, r] of statedDirections(t, entry)) {
    for (const p of pairs) {
      if (p.from.some((x) => l.has(x)) && p.to.some((x) => r.has(x))) return { way: "forward" };
      const to = p.to.find((x) => l.has(x)), from = p.from.find((x) => r.has(x));
      if (to && from && !reverse) reverse = { way: "reverse", from, to };
      // "turn my web page into a pdf": PDF to text reads one, it makes none.
      else if (p.into && to && to === p.to[0] && !p.to.some((x) => r.has(x))) consumes = { way: "consumes" };
    }
  }
  return reverse || consumes;
}

// A question about calling a tool, not a task: "simple example of how to use
// this tool" names no job, so ranking its words picked whatever tool a word
// grazed ("simple" is forecast-ses's). Every kept word is a usage word and at
// least one asks how or for an example; any other word ("how to use
// csv-to-json") is a task and is ranked as before, and "usage" is left out:
// "show my usage" is my-usage's.
const USAGE_CUES = new Set(["example", "examples", "use", "using", "how", "sample", "samples", "demo", "tutorial", "howto"]);
const USAGE_WORDS = new Set([...USAGE_CUES, "simple", "simplest", "basic", "quick", "minimal", "tool", "tools", "call", "calls", "calling",
  "show", "give", "request", "requests", "endpoint", "endpoints", "api", "help", "docs", "documentation", "guide",
  "get", "getting", "started", "start", "quickstart", "code", "snippet", "please", "these", "those", "one", "any", "work", "works"]);
/** True when every kept term of a query is a usage word and one of them asks how or for an example. */
export function usageQuestion(terms) {
  return terms.length > 0 && terms.length <= 12 && terms.every((t) => USAGE_WORDS.has(t)) && terms.some((t) => USAGE_CUES.has(t));
}
// The usage answer's worked sample: a free, pure-CPU tool, and the task that finds it.
export const USAGE_SAMPLE_SLUG = "csv-to-json";
export const USAGE_SAMPLE_TASK = "convert csv to json";

// A tool's description as it is ranked: attribution and advice notices left out.
const rankedText = (t) => withoutAdviceNotices(withoutAttributions(t.description));
/** Reads what the meaning leg needs of a catalog before its first search. */
export const warmFind = (catalog) => warmMeaning(toolList(catalog).map((t) => ({ t, ...normalizedTool(t, catalog[t.route]) })), catalog);

// A tool as the ranking reads it: lower-cased names, word sets and the text
// its words are looked up in. Built once per catalog entry and kept beside it;
// every text it was built from is compared on use, so an entry that is
// replaced or edited in place is read again.
const normalMemo = new WeakMap();
function normalizedTool(t, entry) {
  const tags = (t.tags || []).join("\n"), aliases = (t.aliases || []).join("\n");
  const key = entry !== null && typeof entry === "object" ? entry : t;
  const m = normalMemo.get(key);
  if (m && m.from[0] === t.slug && m.from[1] === t.name && m.from[2] === t.description && m.from[3] === t.category && m.from[4] === tags && m.from[5] === aliases) return m.made;
  const text = rankedText(t);
  const made = {
    text,
    slug: t.slug.toLowerCase(),
    name: (t.name || "").toLowerCase(),
    segs: new Set(t.slug.toLowerCase().split("-")),
    tagSet: new Set((t.tags || []).map((tg) => String(tg).toLowerCase())),
    // Each alias as the words it is made of (stopwords and 1-letter parts
    // dropped, the same filter the query terms go through).
    aliasWords: (t.aliases || []).map((a) => String(a).toLowerCase().split(/[-\s]+/).filter((w) => w.length > 1 && !STOPWORDS.has(w))).filter((ws) => ws.length),
    // Aliases are in the haystack because /api/route already scores them and
    // the two resolvers disagreeing about the same tool is a defect a buyer
    // meets as "your search cannot find the endpoint your own URL serves".
    // Deliberately in `hay` rather than beside the slug: an alias is a name the
    // tool also answers to, not a stronger claim than its own name, and the
    // tag cap on the 402 challenge means aliases can never live in `tags`.
    // Attribution notices (src/data-attribution.js) are not ranked on.
    hay: `${t.name} ${text} ${t.category} ${(t.tags || []).join(" ")} ${(t.aliases || []).join(" ")}`.toLowerCase(),
  };
  normalMemo.set(key, { from: [t.slug, t.name, t.description, t.category, tags, aliases], made });
  return made;
}

export const FIND_TOP_MAX = 25;
export const FIND_TOP_DEFAULT = 5;

// THE TWO LEGS. A row's place is its word score as a share of the best word score,
// plus its closeness in meaning as a share of the closest tool's. Joined by
// rank alone, a runaway word score and a photo finish count the same; measured
// on recorded searches, shares put the right tool first more often.
// All four numbers were set on one half of a labeled set of recorded searches
// and checked on the other half.
//   SURE      at this closeness the top row answers the task although it lacks the query's rarest word
//   ANSWERS   at this one it does although it lacks the word that names the thing asked for
//   DOUBT     under it, no word rule makes the top row an answer
//   RELATED   on a miss, a row under it is an unrelated tool and is not returned
//   JOIN      at this closeness one of the JOIN_MAX closest tools joins though it shares no word with the query
const MAKING_WORDS = new Set(["generate", "create", "make", "build", "design", "draw"]);
const MEANING_NAMED = 0.25; // what a reviewed phrase the query writes adds to its tool
const MEANING_MARGIN = 0.1;
const MEANING_MARGIN_WIDE = 0.25;
const MEANING_SURE = 0.62;
const MEANING_ANSWERS = 0.66;
const MEANING_DOUBT = 0.34;
const MEANING_RELATED = 0.3;
const MEANING_JOIN = 0.45;
const MEANING_JOIN_MAX = 15;

export function findTools(catalog, query, { k = 5, baseUrl = "", powSlugs, opening = true, meaning = true, scope = true } = {}) {
  // Cap the query length so a pathological input can't drive unbounded work.
  const q = String(query || "").slice(0, 500);
  // A part of the task this catalog does not do yet (src/find-scope.js): its
  // words are set aside and the rest is ranked and judged as its own query,
  // so the tools for the other parts are not marked weak for it. Asked for
  // alone, it is a capability gap. Either way the answer names the part.
  const aspect = scope ? notOfferedIn(q) : null;
  // A query in a capability gap as written (an IP literal read from the raw
  // text, a date) keeps the gap's verdict: its rest, read in normalized
  // words, could lose what put it there. It is ranked whole, with the note.
  const rawGap = aspect?.restHasTask ? capabilityGap(q) : null;
  if (aspect && rawGap) return { ...findTools(catalog, q, { k, baseUrl, powSlugs, opening, meaning, scope: false }), notOffered: notOfferedField(aspect, { baseUrl }) };
  if (aspect) {
    const opts = { k, baseUrl, powSlugs, opening, meaning, scope: false };
    if (aspect.restHasTask) return { ...findTools(catalog, aspect.rest, opts), query: q, notOffered: notOfferedField(aspect, { baseUrl }) };
    // Asked for alone, it is the capability gap of the same name
    // (src/capability-gaps.js), judged below like every other gap.
    return { ...findTools(catalog, q, opts), notOffered: notOfferedField(aspect, { alone: true, baseUrl }) };
  }
  // Strip stopwords + 1-char tokens — they match thousands of tools and add noise
  // without signal. Keep the cap tight so each scoring pass is bounded.
  // Unicode-aware (src/query-terms.js): CJK runs become bigrams + the run;
  // Latin runs are unchanged.
  // A pasted description's attribution notice is not part of the task.
  const rawTerms = queryTerms(withoutAttributions(q), { max: 64 });
  const terms = rawTerms.filter((t) => t.length > 1 && !STOPWORDS.has(t)).slice(0, 32);
  if (usageQuestion(terms)) {
    const row = findTools(catalog, USAGE_SAMPLE_SLUG, { k: 1, baseUrl, powSlugs }).results[0];
    const sample = row?.slug === USAGE_SAMPLE_SLUG ? row : null;
    return {
      query: q, count: 0, topMax: FIND_TOP_MAX, truncated: false, ...partialFields(0, 0), results: [],
      usageQuestion: {
        note: "This asks how to call a tool and names no task. Send the task itself (what the tool should do) and every result carries callExample (method, path, and body or query), example, required and docs. The sample below is a worked call.",
        findExample: `${baseUrl}/api/find?q=${encodeURIComponent(USAGE_SAMPLE_TASK)}`,
        guide: `${baseUrl}/llms.txt`,
        ...(sample ? { sample: { slug: sample.slug, route: sample.route, price: sample.price, callExample: sample.callExample, required: sample.required, docs: sample.docs } } : {}),
      },
    };
  }
  // Arithmetic written in words ("5 plus 7", src/query-terms.js): the
  // expression is the value the calculator takes, so its words are set aside
  // and the calculator's own name stands for them. The operator outside an
  // expression ("plus tier") is a word like any other.
  const arithmetic = arithmeticAsk(q);
  if (arithmetic) {
    for (let i = terms.length - 1; i >= 0; i--) if (arithmetic.words.includes(terms[i])) terms.splice(i, 1);
    if (!terms.includes(arithmetic.term)) terms.push(arithmetic.term);
  }
  // Unit-word synonym: "convert miles to kilometers"-style tasks used to hit a
  // dedicated pairwise slug; now they must resolve to unit-convert. One
  // synthetic "units" term (a curated unit-convert tag) is enough to break the
  // score tie against the other *-convert tools without distorting queries
  // that never mention a unit.
  if (!terms.includes("units") && terms.some((t) => UNIT_WORDS.has(t))) terms.push("units");
  const currencyIntent = applyCurrencyTerms(terms, q);
  // Same mechanism for DELEGATED PURCHASE intent: "buy a tool from another
  // seller", "pay an external api on my behalf" are asking for the Smart Order
  // Router (it resolves a seller, pays them over x402, relays the result), but
  // lexically they lose to unrelated tools - "api" matches every openapi-*
  // slug and "pay" matches "payload" (audited 2026-07-28). Requires BOTH a
  // delegation verb AND a third-party marker, so ordinary "buy"/"pay" queries
  // are untouched; the synthetic "sor" term is a curated route-execute tag.
  if (!terms.includes("sor")
    && terms.some((t) => DELEGATION_VERBS.has(t))
    && terms.some((t) => THIRD_PARTY_MARKERS.has(t))) terms.push("sor");
  // "layer 2" is the spelled-out form of the tag every L2 tool already carries,
  // but neither token survives to match on: the digit is a 1-char token dropped
  // above, leaving bare "layer" - which reached nothing ("layer 2 updates"
  // resolved to sql-guard at 4). Matched as a PHRASE, never as the word alone:
  // tagging "layer" on the L2 tools was tried first and sent "osi model layer"
  // and "layer of encryption" to an L2 tool at high confidence. "layer" is ordinary
  // English; "layer 2" is not.
  if (!terms.includes("l2") && /\blayer[\s-]*2\b/.test(q.toLowerCase())) terms.push("l2");
  // An SEC form named by its number ("the latest 10-K", "an 8-K", "S-1"): its
  // digit and its letter are both dropped above, so the form reads as what it
  // is, a filing (a curated tag on the EDGAR filing tools). Hyphenated only:
  // "10k" and "8k" are also counts and resolutions.
  if (!terms.includes("filings") && /(?<![\p{L}\p{N}])(?:10-[kq]|8-k|20-f|s-1)(?![\p{L}\p{N}])/iu.test(q)) terms.push("filings");
  // Front-door bias (search / answer / news): common agent jobs should land on
  // the flagship web tools first. Phrase-gated like "layer 2" so ordinary words
  // ("search" inside "search tools catalog", bare "question") do not hijack
  // unrelated tasks. Tags appended are curated on search / answer / search-news.
  const frontDoor = new Set(terms);
  const openingDoor = applyFrontDoorTerms(terms, q, { opening: false });
  // Set when the opening's term joins over tools that only graze the rest
  // (they rank on it, and the leader misses its defining word): the
  // front-door tool then leads them whatever a shared word scored.
  let doorLeads = null;
  // The opening's term ("what is X", "search for X") joins only when no other
  // tool answers the rest strongly: ranked once without it, a tool that leads
  // on the remaining words keeps its place ("what is my ip" is ip-info's).
  if (opening && openingDoor) {
    const openingTerm = openingDoor.term;
    const plain = findTools(catalog, openingDoor.rest, { k: 2, opening: false, meaning: false });
    const lead = plain.results?.[0];
    const leadDef = lead && Object.values(catalog).find((t) => t && t.slug === lead.slug);
    const isDoor = !!leadDef && (leadDef.slug === openingTerm || (leadDef.tags || []).some((tg) => String(tg).toLowerCase() === openingTerm));
    const runnerUp = plain.results?.[1]?.score || 0;
    const strong = !!lead && !isDoor && plain.rarestTermCovered !== false
      && (lead.score >= OPENING_CLEAR_SCORE || (lead.score >= OPENING_STRONG_SCORE && lead.score >= OPENING_LEAD * runnerUp));
    if (!strong) {
      terms.push(openingTerm);
      if (lead && !isDoor && plain.rarestTermCovered === false) doorLeads = openingTerm;
    }
    else {
      // The tool is ranked on the rest: the opening's own words ("search",
      // "what") no longer lift the front-door tool over it.
      const restWords = new Set(openingDoor.rest.split(/[^a-z0-9]+/));
      for (let i = terms.length - 1; i >= 0; i--) if (openingDoor.words.includes(terms[i]) && !restWords.has(terms[i])) terms.splice(i, 1);
    }
  }
  // The front-door terms this query added (web-search, answer, breaking-news).
  const doorTerms = terms.filter((t) => !frontDoor.has(t));
  // Synonyms (src/find-synonyms.js): the catalog's word for the buyer's.
  const synFrom = applySynonyms(terms);
  const standsFor = new Map(); // a query word -> the catalog words added for it
  for (const [added, words] of synFrom) for (const w of words) standsFor.set(w, [...(standsFor.get(w) || []), added]);
  // The default is FIVE and the ceiling is 25, and `count` below reports what
  // this answer carries - so a caller reading `count: 5` for a broad query was
  // being told five tools match when five is simply what we return. Publish the
  // ceiling and whether the ranking was cut by it, the same disclosure
  // /api/route and /api/index now carry (2026-09-22).
  const limit = Math.min(Math.max(parseInt(k, 10) || 5, 1), FIND_TOP_MAX);
  // The miss carries the same envelope as the hit: one shape to learn.
  if (!terms.length) return { query: q, count: 0, topMax: FIND_TOP_MAX, truncated: false, ...partialFields(0, 0), results: [] };

  // Directional alignment: how many adjacent (q[i], q[i+1]) query-term pairs
  // appear in the slug *in the same order*. Historically this broke the tie
  // between the symmetric pairwise convert slugs (miles-to-km vs km-to-miles —
  // both retired in favor of unit-convert); it still helps any directional
  // slug family (html-to-markdown vs markdown-to-html). Cheap to compute
  // (O(terms) per tool) and contributes only to the tiebreak, so it never
  // overrides a stronger lexical match.
  const directionScore = (slug) => {
    let s = 0;
    for (let i = 0; i < terms.length - 1; i++) {
      const a = slug.indexOf(terms[i]);
      const b = slug.indexOf(terms[i + 1]);
      if (a !== -1 && b !== -1 && a < b) s++;
    }
    return s;
  };

  // How INFORMATIVE is each query term? A term that matches half the catalog
  // ("check", "data", "text") says almost nothing about which tool is wanted; a
  // term that matches three ("sessions", "website", "transcribe") says almost
  // everything. Scoring them equally is why "check if a website is up" resolved
  // to `spf-check` — three tools share the word "check", the one distinguishing
  // word "website" counted for one point, and the common word decided it.
  //
  // Standard inverse-document-frequency, computed live from the catalog itself
  // so it needs no tuning table and cannot go stale as tools are added. Fully
  // deterministic: same catalog and same query give the same ranking, which the
  // no-LLM contract requires.
  //
  // Each tool is normalized ONCE here. The document-frequency pass is
  // O(terms x tools), so anything rebuilt inside it is rebuilt up to ~17,000
  // times per request (32 terms x 527 tools); concatenating the haystack per
  // pair measured 23ms p50 on a worst-case query. Hoisting it is the difference
  // between a scoring improvement and a latency regression on the entry point
  // we tell every agent to use.
  // Kept beside the catalog entry between queries (normalizedTool).
  const all = toolList(catalog).map((t) => ({ t, ...normalizedTool(t, catalog[t.route]) }));
  const N = all.length || 1;
  // A spelled-out version ("version 7") also reads as the short form a tool
  // names ("v7", as in the alias uuid-v7): the lone digit was dropped above.
  for (const v of versionTerms(q)) if (!terms.includes(v) && terms.length < 32) terms.push(v);
  // A plural also reads as the singular the catalog NAMES a tool by ("uuids"
  // -> "uuid", "ids" -> "id"): a word that is no slug word, tag or alias word
  // of any tool, while its singular is one. Description text is still read
  // for the word as written, so "ids" keeps its own weight rather than taking
  // the weight of "id" inside "valid". A plural the catalog itself uses as a
  // name ("news", "units") stays as written. The singular counts in two places
  // only, both of which name ONE tool: it completes an alias ("time ordered
  // ids" -> time-ordered-id) or it is a tool's whole slug ("uuids" -> uuid).
  // A slug word or a tag is shared across tools, so it is not read. A word's
  // -s form is as often a verb ("validates", "transcribes"), so a singular the
  // catalog also writes as a verb ("validating", "transcribed") is not read
  // either: read as names they lifted json-format and transcribe over the
  // tool a pasted description was about. Nor is a word the catalog writes in
  // more tools than its singular ("https" against "http"): that is a word of
  // its own, not a plural.
  // The catalog's word lists are built only for a query that has a plural.
  const nameForm = new Map();
  const plurals = terms.filter((t) => singularCandidates(t).length);
  const ix = plurals.length ? pluralIndex(all) : null;
  for (const term of plurals) {
    if (ix.names.has(term)) continue;
    // A singular the query also writes ("PDFs ... PDF pages") already names
    // its tool through that word: read again through the plural, it scored
    // the same name twice and lifted that tool over one the query named more.
    // A singular a synonym added stands in for the plural; it is not written.
    if (singularCandidates(term).some((c) => terms.includes(c) && !synFrom.has(c))) continue;
    const one = singularCandidates(term).find((c) => ix.names.has(c));
    if (one && !verbForms(one, ix.written) && (ix.written.get(term) || 0) < (ix.written.get(one) || 0)) nameForm.set(term, one);
  }
  // ONE-LETTER TYPOS. A word no tool mentions anywhere ("danctions") used to
  // score nothing and answer an empty list, which a caller reads as "no tool
  // does this". When a word of six or more letters matches nothing, it is
  // replaced by the catalog word one same-length edit away (two edits of any
  // kind for nine letters or more),
  // the most common one on a tie, and the answer says what it corrected.
  const corrected = {};
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i];
    if (term.length < 6 || !/^[a-z]+$/.test(term) || nameForm.has(term) || NOT_TYPOS.has(term)) continue;
    if (all.some((e) => e.slug.includes(term) || e.hay.includes(term))) continue;
    const fix = closestCatalogWord(term, catalogVocabulary(all));
    if (fix) { corrected[term] = fix; terms[i] = fix; }
  }
  const idf = new Map();
  for (const term of terms) {
    let df = 0;
    const form = nameForm.get(term);
    for (const e of all) if (inText(e.slug, term) || inText(e.hay, term) || (form && formNames(e, form))) df++;
    // log((N+1)/(df+1)): ~5.6 for a term unique to one tool, ~1.0 for one that
    // matches 200. Floored so a ubiquitous term still nudges rather than
    // flipping sign or vanishing entirely.
    idf.set(term, Math.max(0.25, Math.log((N + 1) / (df + 1))));
  }

  const writtenSet = new Set(terms);
  const termSet = new Set(terms);
  for (const form of nameForm.values()) termSet.add(form);
  // Empty for a query that names no direction, so the passes below cost nothing.
  const pairs = conversionPairs(q, terms);
  // A query that is exactly a tool's slug, or one of its multi-part aliases
  // (an identifier with - or _), names that tool: it ranks first
  // ("id-validate", "eth_getbalance"), whatever the shared words score for
  // its neighbors. A one-word alias ("rate") is a word, ranked as before.
  const wholeQuery = q.trim().toLowerCase();
  // A bounded phrase that is the whole ask ("fetch a page") names its tool the
  // same way (src/phrase-aliases.js boundedPhraseNames).
  const askNames = boundedPhraseNames(q);
  const namesTool = (e) => e.slug === wholeQuery || e.slug === askNames || (/[-_]/.test(wholeQuery) && Array.isArray(e.t.aliases) && e.t.aliases.some((a) => String(a).toLowerCase() === wholeQuery));
  const wayOf = new Map(); // slug -> { way, from, to }, only for tools that state one of the pairs
  // Phrase aliases the query writes out whole (src/phrase-aliases.js): null
  // for nearly every query.
  const phraseHits = phraseAliasHits(q);
  // A tag of three words or more the query writes out in order ("text to video")
  // is a name of the tool's job: its words score like an alias's. In order
  // only: "video to text" is the opposite job. "text into a video" and "a video
  // from text" say the same as "text to video".
  const writtenOut = `-${q.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}-`.replace(/-(?:an?|the|my|this|some)(?=-)/g, "").replace(/-into(?=-)/g, "-to");
  const saysTag = (tg) => {
    if (writtenOut.includes(`-${tg}-`)) return true;
    const ends = tg.split("-to-");
    return ends.length === 2 && writtenOut.includes(`-${ends[1]}-from-${ends[0]}-`);
  };
  // Only in a query of a few words: a pasted description names its neighbors' jobs too.
  const tagNames = new Map(); // slug -> the tags the query writes out
  if (rawTerms.length <= 12) for (const e of all) for (const tg of [...e.tagSet, ...(DIRECTED_NAMES[e.slug] || [])]) if (tg.indexOf("-") !== tg.lastIndexOf("-") && saysTag(tg)) tagNames.set(e.slug, [...(tagNames.get(e.slug) || []), tg]);
  const scored = [];
  for (const e of all) {
    const { t, slug, name, tagSet, hay, aliasWords } = e;
    // An alias counts only when EVERY word of it is in the query: "website
    // history" hits the alias website-history, but "chat" alone does not hit
    // chat-completions-nano-tier. Word-by-word credit let generic aliases
    // outrank a tool's own name.
    const aliasHitWords = new Set(aliasWords.filter((ws) => ws.every((w) => writtenSet.has(w))).flat());
    // An alias the query completes only through a plural's singular: each of
    // its words scores like a tag (formPart), never like the written alias.
    // The singular must also name this tool on its own (a slug word or a
    // tag): "time ordered ids" completes uuid's time-ordered-id and "id" is
    // a uuid tag, while "unix timestamps" completing epoch-convert's
    // unix-timestamp does not lift it over date-diff for "difference between
    // two unix timestamps".
    const aliasFormWords = nameForm.size
      ? new Set(aliasWords.filter((ws) => ws.every((w) => writtenSet.has(w) || (termSet.has(w) && (e.segs.has(w) || tagSet.has(w))))).flat())
      : aliasHitWords;
    // Slugs are hyphenated words, so a WHOLE segment matching a query term is a
    // real signal while an incidental substring is usually an accident:
    // "check" sits inside "checksum", "data" inside "wikidata-entity", "detect"
    // inside "base-detect". Those accidents used to score the same +4 as a
    // genuine match, which is how "check if a website is up" resolved to
    // `checksum`/`spf-check` while `http-check` lost, and "store data between
    // sessions" resolved to `wikidata-entity` while the memory tools lost.
    //
    // A wrong top result is not a cosmetic problem here: /api/find is the entry
    // point we advertise everywhere, and an agent that trusts it pays for the
    // wrong tool and gets something useless on its first call.
    const segs = e.segs;
    const tagNameWords = new Set((tagNames.get(slug) || []).flatMap((tg) => tg.split("-")));
    let score = 0;
    for (const term of terms) {
      let s = 0;
      // A curated alias is a name the tool also answers to (/api/route scores
      // it like the slug). It scores like a word of the slug, never above the
      // tool's own exact name, and never ADDED to a slug hit (max, not sum).
      // At +1 in the haystack an alias moved nothing: "md5" ranked `hash`
      // below `checksum` although hash carries the alias (2026-09-25).
      const form = nameForm.get(term);
      const slugPart = slug === term ? 10 : segs.has(term) ? 6 : inText(slug, term) ? 2 : 0;
      const aliasPart = aliasHitWords.has(term) || (phraseHits !== null && phraseHits.get(slug)?.has(term)) || tagNameWords.has(term) ? 6 : 0;
      // A plural read as its singular names a tool one step below the word
      // as written: a singular that IS the slug scores like a slug word (6,
      // "uuids" for uuid); an alias it completes scores like a tag (3) for
      // each of the alias's words ("time ordered ids" on time-ordered-id). The
      // buyer did not write that name, so it never outweighs a word they did.
      const formPart = form && slug === form ? 6 : aliasFormWords.has(form || term) ? 3 : 0;
      s += Math.max(slugPart, aliasPart, formPart);
      if (inText(name, term)) s += 2;
      // A curated tag is a stronger signal than a stray hit in the description.
      if (tagSet.has(term)) s += 3;
      if (inText(hay, term)) s += 1;
      score += s * idf.get(term);           // weight by how much the term narrows things
    }
    const named = wholeQuery.length > 1 && namesTool(e);
    if (score > 0 || named) {
      scored.push([score, t, directionScore(slug), named ? 1 : 0]);
      if (pairs.length) { const d = directionOf(t, pairs, catalog[t.route]); if (d) wayOf.set(t.slug, d); }
    }
  }
  // "consumes": it starts from the thing the query asks to be made (directionOf).
  // It ranks low, just above a tool that states both ends backwards.
  const reversed = (t) => wayOf.get(t.slug)?.way === "reverse";
  const backwards = (t) => (reversed(t) ? 2 : wayOf.get(t.slug)?.way === "consumes" ? 1 : 0);
  // A tool whose own name states the query's direction backwards ranks below
  // every tool that does not, whatever it scored on the shared words; then
  // highest score first; then more in-order term pairs win (directional intent);
  // then shorter slug (more specific); then alpha for full determinism.
  // A world question whose words a tool only grazes is the web tool's: "how do
  // solar panels work" names no solar tool's job, though two of them carry
  // "solar" in their slug and outscore the front-door term on it.
  // A website question that names no chain, payment or API word ranks those
  // families below every other row (src/find-scope.js); null for other queries.
  const offWebOf = offWebScope(q);
  const offWebMemo = offWebOf ? new Map() : null; // slug -> 0 or 1, read once per row
  const offWeb = offWebOf ? (t) => { let v = offWebMemo.get(t.slug); if (v === undefined) { v = offWebOf(t); offWebMemo.set(t.slug, v); } return v; } : null;
  const isDoorTool = doorLeads ? (t) => (t.slug === doorLeads || (t.tags || []).some((tg) => String(tg).toLowerCase() === doorLeads) ? 1 : 0) : () => 0;
  let joined = null; // slug -> the two legs together, once there is a meaning
  let pinned = null; // the slug that keeps the first place whatever meaning says
  const inOrder = (a, b) =>
    b[3] - a[3] ||
    isDoorTool(b[1]) - isDoorTool(a[1]) ||
    backwards(a[1]) - backwards(b[1]) ||
    (offWeb ? offWeb(a[1]) - offWeb(b[1]) : 0) ||
    (pinned ? (b[1].slug === pinned ? 1 : 0) - (a[1].slug === pinned ? 1 : 0) : 0) ||
    (joined ? joined.get(b[1].slug) - joined.get(a[1].slug) : 0) ||
    b[0] - a[0] ||
    b[2] - a[2] ||
    a[1].slug.length - b[1].slug.length ||
    a[1].slug.localeCompare(b[1].slug);
  scored.sort(inOrder);
  const near = meaning ? meaningScores(all, catalog, withoutAttributions(q)) : null;
  const nearOf = new Map(); // slug -> closeness in meaning
  let margin = MEANING_MARGIN; // how much closer another tool must be to pass the word leader
  let reviewed = null; // the same, when a reviewed rule chose it
  if (near) {
    all.forEach((e, i) => nearOf.set(e.t.slug, near[i]));
    const closest = all.map((e, i) => i).sort((a, b) => near[b] - near[a]).slice(0, MEANING_JOIN_MAX);
    const have = new Set(scored.map((x) => x[1].slug));
    // Among tools whose tag the query writes out when there are any: "image from
    // text" is the image maker's, whatever the text reader's words score.
    const wordTop = (tagNames.size && scored.find((x) => tagNames.has(x[1].slug))) || scored[0] || null;
    // A reviewed rule (a phrase alias, a whole tag, a word this function or a
    // synonym added for the query, like "units" or the calculator) already says
    // which tool it is: meaning does not move it.
    const topEntry = wordTop && all.find((e) => e.t === wordTop[1]);
    if (topEntry && ((phraseHits?.get(topEntry.slug)?.size ?? 0) > 0 || tagNames.has(topEntry.slug)
      || topEntry.aliasWords.some((ws) => ws.length > 1 && ws.every((w) => writtenSet.has(w)))
      || terms.some((w) => (w === "units" || !rawTerms.includes(w)) && (topEntry.slug === w || topEntry.tagSet.has(w))))) pinned = reviewed = topEntry.t.slug;
    // The words alone answer a query of one word, a version ("version 7") and a
    // money word outside a currency conversion ("convert eth to usd", "translate
    // it in dollars"): those read alike in meaning whatever the number or the coin.
    const size = rawTerms.length;
    const wordsDecide = size <= 1 || versionTerms(q).length > 0 || (!currencyIntent && terms.some((t) => FIAT_CODES.has(t)));
    for (const i of closest) {
      const t = all[i].t;
      if (have.has(t.slug) || near[i] < MEANING_JOIN || wordsDecide) continue;
      scored.push([0, t, directionScore(all[i].slug), 0]);
      if (pairs.length) { const d = directionOf(t, pairs, catalog[t.route]); if (d) wayOf.set(t.slug, d); }
    }
    const best = Math.max(near[closest[0]] ?? 0, 0.3), words = scored.reduce((m, x) => Math.max(m, x[0]), 0) || 1;
    // The word leader keeps the first place unless another tool is closer in
    // meaning by a clear margin: a short query that names its tool ("whois
    // lookup") is not reordered by a photo finish. A few words say little
    // to compare meanings by, and a pasted description says what every neighbor
    // says, so there the margin is wider; one word is the words' to answer.
    // And where the leader is named for the thing asked for ("ethereum staking
    // news" and the news search) the topic must not outweigh it.
    const askedFor = taskKeyNouns(q).head;
    const namesAsk = !!askedFor && !!topEntry && (topEntry.segs.has(askedFor) || topEntry.tagSet.has(askedFor));
    margin = wordsDecide ? Infinity : size <= 2 || size > 20 || namesAsk ? MEANING_MARGIN_WIDE : MEANING_MARGIN;
    if (pinned === null && wordTop && near[closest[0]] - nearOf.get(wordTop[1].slug) < margin) pinned = wordTop[1].slug;
    joined = new Map(scored.map((x) => [x[1].slug, x[0] / words + nearOf.get(x[1].slug) / best + (phraseHits?.has(x[1].slug) ? MEANING_NAMED : 0)]));
  }
  if (joined) scored.sort(inOrder);

  // A row's score is its word score, and never less than a row's ranked under it
  // (in the same tier), so the numbers fall down the list whichever leg placed a
  // row. A tool that shares no word scores its closeness, out of ten.
  if (joined) {
    for (const x of scored) if (x[0] === 0) x[0] = 10 * nearOf.get(x[1].slug);
    for (let i = scored.length - 2; i >= 0; i--) if (backwards(scored[i][1]) === backwards(scored[i + 1][1])) scored[i][0] = Math.max(scored[i][0], scored[i + 1][0]);
  }

  const results = scored.slice(0, limit).map(([score, t]) => {
    const example = t.discovery?.input ?? t.discovery?.example;
    const required = Array.isArray(t.discovery?.inputSchema?.required) ? t.discovery.inputSchema.required : [];
    // Pre-assemble the call so an agent doesn't have to split the route string
    // and decide body-vs-query itself. Body for write methods, query for the rest.
    // Skipped when there's no example — `callExample` should always be runnable.
    let callExample;
    if (example && t.route) {
      const [method, path] = t.route.split(" ");
      callExample = ["POST", "PUT", "PATCH"].includes(method)
        ? { method, path, body: example }
        : { method, path, query: example };
    }
    return {
      slug: t.slug,
      name: t.name,
      route: t.route,
      price: t.price,
      // Served alongside `price` so a consumer moving between /api/find,
      // /api/route and /api/index/tools reads the same field names everywhere.
      // These three surfaces disagreed on the spelling, and a missing key is
      // indistinguishable from a missing value.
      priceUsd: (() => { const n = Number(String(t.price ?? "").replace(/[^0-9.]/g, "")); return Number.isFinite(n) && String(t.price ?? "") !== "" ? n : null; })(),
      // A route quoted per request: `price` is its list price and fromUsd the
      // least its 402 can ask (the /api/pricing mark, src/quoted-from.js).
      ...quotedFields(t),
      // Discovery up top: the answer to "how do I call this" should be visible
      // before the verbose description/schema/score fields.
      callExample,
      example,
      required,
      inputSchema: t.discovery?.inputSchema,
      // What the answer looks like, sized for a listing; `openapi` has it whole.
      ...findOutputFields(t, baseUrl),
      category: t.category,
      description: t.description,
      score,
      computePayable: powSlugs ? powSlugs.has(t.slug) : undefined,
      docs: baseUrl ? `${baseUrl}/tools/${t.slug}` : undefined,
      // This tool's name states the opposite conversion to the one asked for.
      ...(reversed(t) ? { reversed: true } : {}),
    };
  });
  // Cross-surface: also recommend the matching skill pack(s) so an agent asking
  // about a multi-tool task (e.g. "audit a domain") sees the whole workflow,
  // not just the highest-scoring single tool. Empty array when nothing matches
  // strongly — packs only show up when the lexical signal is real.
  // Price each pack's steps from the SAME catalog we just ranked, so the
  // a la carte comparison is live rather than a second copy of the price list.
  const priceIndex = new Map();
  for (const t of toolList(catalog)) {
    const n = Number(String(t.price ?? "").replace(/[^0-9.]/g, ""));
    if (Number.isFinite(n)) priceIndex.set(String(t.slug).toLowerCase(), n);
  }
  const packs = rankSkillPacks(q, {
    k: 2, baseUrl,
    toolPriceUsd: (slug) => priceIndex.get(String(slug).toLowerCase()) ?? null,
    ...(powSlugs ? { toolFree: (slug) => powSlugs.has(slug) } : {}),
  });
  // DID WE ACTUALLY SERVE THE QUERY, or just score well on its common words?
  //
  // The absolute score cannot answer that. Measured against the live catalog,
  // eighteen tasks this service genuinely cannot do — "order me a pizza",
  // "call my mother", "write my thesis", "detect the language of text" — every
  // one returned a confident top hit scoring 4 to 42, far above the weak-match
  // floor of 3. "call" matched `eth-call`, "car" matched `card-validate`,
  // "write" matched `memory-write`. Nothing was ever recorded as a miss.
  //
  // Two consequences, and the second is the expensive one:
  //   * a buyer who trusts the top hit pays for a tool that cannot help;
  //   * the demand board's find-miss signal can NEVER fire for a capability
  //     gap phrased in everyday words, so it only ever captured gibberish
  //     ("undefined", "[object object]") and is structurally blind to what we
  //     should build next. "No demand for X" was unfalsifiable.
  //
  // The rarest term is the one that defines the task: "language" in "detect the
  // language of text", "pizza" in "order me a pizza". If the top result does
  // not mention it ANYWHERE — slug, name, description, tags, category — we did
  // not serve the query, however high the score climbed on "detect" or "order".
  //
  // This is ADDITIVE. Ranking is untouched and every result is still returned;
  // it only lets the caller tell a real answer from a lexical coincidence.
  let rarestTerm = null, rarestTermCovered = true, coverageShare = null;
  // A DATA VALUE is never the word that defines a task: "1767200000" in
  // "convert unix timestamp 1767200000 to ...", "400x400", an encoded payload,
  // or a time-zone city ("auckland"). No tool describes those, so each made a
  // correct top hit read as a miss and filed a wish (replayed from the demand
  // board 2026-10-06). They still count toward ranking; they just never decide.
  // The buyer's own words: a synonym's catalog word or a front-door term
  // stands in for words already in the query and never decides on its own.
  const own = terms.filter((t) => !synFrom.has(t) && !doorTerms.includes(t));
  // The words of a question or search opening ("what is", "search for") ask
  // how, never what: they never define the task either.
  const defining = own.filter((t) => !isValueTerm(t) && !(currencyIntent && FIAT_CODES.has(t)) && !(openingDoor && openingDoor.words.includes(t)));
  const top = results.length ? all.find((e) => e.t.slug === results[0].slug) : null;
  // Check the FULL catalog record, tags included: the API response omits
  // `tags`, so a tool whose match lives in a tag would read as a miss there.
  // A word of a phrase alias the query writes whole (src/phrase-aliases.js)
  // is a word of a name the tool answers to, so it is covered too.
  const coversWord = (term) => !!top && (inText(top.slug, term) || inText(top.hay, term) || top.tagSet.has(term) || (nameForm.has(term) && formNames(top, nameForm.get(term))) || (phraseHits !== null && phraseHits.get(top.slug)?.has(term) === true)
    || (tagNames.get(top.slug) || []).some((tg) => tg.split("-").includes(term)));
  // A word a synonym stands in for is covered when its catalog word is.
  const covers = (term) => coversWord(term) || (standsFor.get(term) || []).some(coversWord);
  // A web search, a cited answer or the news, asked as such: the rest of the
  // query is the topic, a value the tool takes.
  const doorTop = !!top && doorTerms.some((d) => top.tagSet.has(d) || top.slug === d);
  if (results.length && defining.length) {
    rarestTerm = defining.reduce((a, b) => (idf.get(b) > idf.get(a) ? b : a));
    rarestTermCovered = covers(rarestTerm);
    // An uncovered rarest term is often an incidental word that no tool
    // mentions ("claims" in "decode jwt token and extract claims", "statute" in
    // "convert statute miles to kilometers"): the top hit IS the answer, yet
    // every such query was told to file a wish and recorded as a miss - 346 of
    // the 359 live clusters on the demand board read that way on 2026-09-25.
    // So the rarest term decides only when the top hit carries little of the
    // query's weight: to count as served it must cover at least two terms,
    // enough of the query's idf weight (below), and at least one term in its own slug
    // or name (a description-only overlap is how "excel data jobs" reached an
    // unemployment tool). "call my mother" (covers "call" only) and "order me
    // a pizza" stay misses.
    if (!rarestTermCovered && top) {
      let coveredW = 0, totalW = 0, coveredN = 0, namedN = 0, named = false;
      const roomNamesNothing = NOT_LODGING_ROOM_RE.test(String(query || "").toLowerCase().replace(/[^a-z0-9]+/g, " "));
      for (const term of own) {
        const w = idf.get(term) || 0;
        totalW += w;
        if (covers(term) && !(roomNamesNothing && ROOM_WORDS.has(term))) {
          coveredW += w; coveredN++;
          // In its slug or name (a plural by its singular), or in an alias the query writes out whole
          // ("least common multiple" names gcd-lcm by least-common-multiple).
          const nw = nameForm.get(term) || term;
          if (top.slug.includes(nw) || top.name.includes(nw) || top.aliasWords.some((ws) => ws.includes(term) && ws.every((w) => writtenSet.has(w))) || phraseHits?.get(top.slug)?.has(term)) named = true;
          // A covered term that is a complete name of the tool: its whole slug or a whole alias.
          if (completeName(top, term) || (nameForm.has(term) && completeName(top, nameForm.get(term)))) namedN++;
        }
      }
      coverageShare = totalW > 0 ? coveredW / totalW : 0;
      // A longer task spreads its weight over incidental words the catalog
      // writes rarely ("integrity", "synchronized", "various"), so the share
      // the top hit covers falls as the query grows while the hit stays the
      // tool (the wish board, 2026-11-22: hash, gcd-lcm and epoch-convert ranked
      // first and were filed as misses). Three covered terms carry the same
      // proof as two at half the weight; two that are each a complete name of
      // the tool (its slug or a whole alias: "md5" and "hash" for hash) need
      // 0.4 of it.
      if (named && ((coveredN >= 2 && coverageShare >= 0.5) || (namedN >= 2 && coverageShare >= 0.4) || (coveredN >= 3 && coverageShare >= 0.25))) rarestTermCovered = true;
      // A strong top hit the query names: it scores 40 or more and two query
      // words of three letters or more name it (slug, name, tag or alias), or
      // one does and it leads the runner-up by 1.2 times. An incidental word no tool
      // writes ("plaintext", "integrity", "compliance") then carries the most
      // weight and must not turn the tool the query named into a miss.
      // "call my mother" (9) and "book a flight" (one name word) stay misses.
      const s1 = results[0].score, s2 = scored[1]?.[0] || 0;
      if (!rarestTermCovered && s1 >= 40) {
        let names = 0;
        for (const term of own) {
          if (term.length < 3 || !covers(term) || (roomNamesNothing && ROOM_WORDS.has(term))) continue;
          const w = nameForm.get(term) || term;
          if (inText(top.slug, w) || inText(top.name, w) || top.tagSet.has(w) || top.aliasWords.some((ws) => ws.includes(w)) || phraseHits?.get(top.slug)?.has(w)) names++;
        }
        // A money word the hit does not cover still defines the task outside
        // a conversion ("tip calculator dollars"), as it does above.
        const moneyLeft = own.some((t) => FIAT_CODES.has(t) && !covers(t));
        if (!moneyLeft && (names >= 2 || (names >= 1 && s1 >= 1.2 * s2))) rarestTermCovered = true;
      }
    }
    // Close enough in meaning, the top hit answers the task though it lacks the
    // query's rarest word. The rules below (an operation it never mentions, a
    // conversion no tool makes, a capability not offered, the thing asked for)
    // still hold, and a money word outside a conversion still defines the task.
    // A request to make something is not answered by a tool that only finds or
    // reads it ("generate a logo" and the site icon).
    const makes = own.some((t) => MAKING_WORDS.has(t));
    // Not when that word is another tool's name ("gold" beside exchange rates).
    const namedElsewhere = all.some((x) => x.segs.has(rarestTerm) || x.tagSet.has(rarestTerm));
    if (!rarestTermCovered && !namedElsewhere && near && nearOf.get(results[0].slug) >= MEANING_SURE && !makes && (currencyIntent || !own.some((t) => FIAT_CODES.has(t)))) rarestTermCovered = true;
    // A web search, a cited answer or the news, asked as such ("search for X",
    // "how does X work"): the rest of the query is the topic, a value the
    // tool takes, so its words never decide whether the query was served.
    if (!rarestTermCovered && doorTop) rarestTermCovered = true;
    // An operation the top hit never mentions, in its own word or one a tool
    // doing it writes instead (src/find-synonyms.js), keeps the query a miss,
    // whichever rule above read it as served.
    if (rarestTermCovered && own.some((t) => FIND_OPERATION_WORDS.has(t) && !covers(t) && !FIND_OPERATION_SAME.get(t).some(coversWord))) rarestTermCovered = false;
  }

  // A stated direction that only a reversed tool matches. When some tool's
  // name states the opposite conversion, none states the one asked for, and
  // the top result does not mention both the source and the target, no tool
  // here converts that way: the answer says so in `direction.served` and
  // reads as a miss (rarestTermCovered false is the one switch every caller
  // of this function already reads to mark the rows weak and record the need).
  let direction = null;
  const firstReversed = scored.find((x) => reversed(x[1]));
  if (firstReversed && results.length) {
    const { from, to } = wayOf.get(firstReversed[1].slug);
    const forward = scored.some((x) => wayOf.get(x[1].slug)?.way === "forward");
    const top = all.find((e) => e.t.slug === results[0].slug);
    const mentions = (term) => !!top && (inText(top.slug, term) || inText(top.hay, term) || top.tagSet.has(term));
    // Without a tool named for the direction, the top result still serves it
    // when it mentions both ends (a general converter, a tool whose name
    // does not spell the direction out): a tool that may do the task is
    // never marked as a miss.
    const served = forward || (!reversed(results[0]) && mentions(from) && mentions(to));
    direction = { from, to, served, reversed: scored.filter((x) => reversed(x[1])).slice(0, 5).map((x) => x[1].slug) };
    if (!served) rarestTermCovered = false;
  }

  // A capability this catalog does not offer (src/capability-gaps.js, the
  // list /api/route and route-and-execute read too): a query that asks for
  // one is a miss unless a matching tool is NAMED for it (slug or name).
  const gap = results.length ? capabilityGap(query) : null;
  const gapCovered = !!gap && scored.some((x) => gapNamedBy(gap, x[1].slug, x[1].name));
  if (gap && !gapCovered) rarestTermCovered = false;

  // THE THING ASKED FOR (src/find-key-noun.js). "youtube video transcript"
  // ranked a video search first on "youtube" and "video" and read as served:
  // every rule above weighs the query's words, and the two that narrow the
  // task outweighed the one that names it. The head of the task's object
  // phrase, and the owner a possessive names ("a person's work email"), must
  // each be covered by the top hit (slug, name, description, tags, a
  // synonym's catalog word); otherwise the hit answers another task and the
  // query reads as a miss, which marks the rows weak and, where an indexed
  // seller covers it, points at the router. A front-door tool asked as such
  // takes the rest of the query as its topic and is not read, and neither is a
  // capability family a named tool covers (the family's list decided it).
  let keyNouns = null;
  if (results.length && rarestTermCovered && !doorTop && !gapCovered) {
    const { head, possessor } = taskKeyNouns(q);
    const ownSet = new Set(own);
    const needs = [head, possessor]
      .map((w) => (w && Object.hasOwn(corrected, w) ? corrected[w] : w))
      .filter((w) => w && ownSet.has(w) && !isValueTerm(w) && !(currencyIntent && FIAT_CODES.has(w)));
    if (needs.length) {
      // A plural is covered by its singular ("prices" by a tool about a price).
      const missing = needs.filter((w) => !covers(w) && !singularCandidates(w).some(coversWord) && !(FIND_OPERATION_SAME.get(w) || []).some(coversWord));
      keyNouns = { words: needs, covered: missing.length === 0 };
      if (missing.length) rarestTermCovered = false;
    }
  }

  // Far off in meaning, sharing a word with the top row was an accident: no word
  // rule makes it an answer, unless the query writes the tool's own name.
  if (near && results.length && !doorTop && rawTerms.length > 1 && nearOf.get(results[0].slug) < MEANING_DOUBT
    && results[0].slug !== reviewed && !namesTool(top) && !own.some((t) => completeName(top, t))) rarestTermCovered = false;
  // NO MATCH. On a miss the shared words were an accident, so meaning alone
  // orders the rows the caller marks weak, and a tool about something else is
  // not offered at all.
  if (near && !rarestTermCovered && !(direction && !direction.served)) {
    const near1 = results.reduce((m, r) => Math.max(m, nearOf.get(r.slug)), 0);
    const first = results[0]?.slug; // it stays first when it is about as close as any
    const lead = (r) => (r.slug === first && (first === reviewed || (!gap && near1 - nearOf.get(first) < margin)) ? 1 : 0);
    // A short query whose every word the row writes ("plus tier") names it.
    const wrote = (r) => { const x = own.length > 1 && own.length <= 3 && all.find((y) => y.t.slug === r.slug); return !!x && own.every((w) => inText(x.slug, w) || inText(x.hay, w)); };
    const kept = results.filter((r) => nearOf.get(r.slug) >= MEANING_RELATED || r.slug === reviewed || wrote(r)).sort((a, b) => lead(b) - lead(a) || nearOf.get(b.slug) - nearOf.get(a.slug));
    results.splice(0, results.length, ...kept);
    for (let i = results.length - 2; i >= 0; i--) results[i].score = Math.max(results[i].score, results[i + 1].score);
    if (!results.length) scored.length = 0;
    // The closest row may still be the answer ("legal entity" and the LEI
    // registry, once "wikidata entity" no longer leads on a word): very close,
    // and nothing the query names rules it out.
    const e = results.length && nearOf.get(results[0].slug) >= MEANING_ANSWERS ? all.find((x) => x.t.slug === results[0].slug) : null;
    const says = (w) => inText(e.slug, w) || inText(e.hay, w);
    // The thing asked for, or its owner, is missing from it ("youtube video
    // likes" beside the video search): another job, however close.
    const { head, possessor } = taskKeyNouns(q);
    const elsewhere = !e || [head, possessor].some((w) => w && !says(w) && !singularCandidates(w).some(says));
    if (!elsewhere && !own.some((w) => MAKING_WORDS.has(w) && !says(w)) && !(gap && !gapCovered) && (currencyIntent || !own.some((w) => FIAT_CODES.has(w)))
      && !own.some((w) => FIND_OPERATION_WORDS.has(w) && !says(w) && !FIND_OPERATION_SAME.get(w).some(says))) rarestTermCovered = true;
  }

  return {
    query: String(query),
    // `count` is what this answer CARRIES. It read as "this is how many tools
    // can do that" - `count: 5` against a 600-row catalog is the same silence
    // that had one page of /api/index read as the whole index. `matched` is the
    // number a caller concluding "there is no tool for this" actually needs.
    count: results.length,
    topMax: FIND_TOP_MAX,
    ...partialFields(scored.length, results.length),
    ...clampFields(k, FIND_TOP_MAX, "k"),
    truncated: results.length >= limit && scored.length > results.length,
    results,
    packs,
    rarestTerm,
    rarestTermCovered,
    ...(coverageShare != null ? { coverageShare: Math.round(coverageShare * 100) / 100 } : {}),
    ...(Object.keys(corrected).length ? { corrected } : {}),
    ...(direction ? { direction } : {}),
    ...(gap ? { capabilityGap: gap.id, capabilityGapCovered: gapCovered } : {}),
    ...(keyNouns ? { keyNouns: keyNouns.words, keyNounsCovered: keyNouns.covered } : {}),
  };
}

// What the plural reading needs from the catalog, built once per catalog
// list (keyed on its slugs, as catalogVocabulary is): the words tools are
// NAMED by (slug words, tags, alias words; description text is not a name),
// and in how many tools' own text each word stands as a whole word.
const pluralCache = new Map();
function pluralIndex(all) {
  const key = all.length ? all.map((e) => e.slug).join(",") : "";
  if (key && pluralCache.has(key)) return pluralCache.get(key);
  const names = new Set(), written = new Map();
  for (const e of all) {
    for (const w of e.segs) names.add(w);
    for (const tg of e.tagSet) names.add(tg);
    for (const ws of e.aliasWords) for (const w of ws) names.add(w);
    for (const w of new Set(`${e.slug} ${e.hay}`.split(/[^\p{L}\p{N}]+/u))) if (w) written.set(w, (written.get(w) || 0) + 1);
  }
  const ix = { names, written };
  if (key) {
    if (pluralCache.size >= 4) pluralCache.delete(pluralCache.keys().next().value);
    pluralCache.set(key, ix);
  }
  return ix;
}
// A word the catalog also writes as a verb ("transcribing", "validated"): its
// -s form in a query is as likely the verb ("transcribes") as a plural.
function verbForms(w, written) {
  const stem = w.endsWith("e") ? w.slice(0, -1) : w;
  return written.has(`${stem}ing`) || written.has(`${w}ing`) || written.has(`${stem}ed`) || written.has(`${w}ed`);
}
// Is the word a complete name of the tool: its whole slug or a whole alias?
function completeName(e, w) {
  return e.slug === w || (Array.isArray(e.t.aliases) && e.t.aliases.some((a) => String(a).toLowerCase() === w));
}
// Does a plural's singular name this one tool: its whole slug or an alias word?
function formNames(e, w) {
  return e.slug === w || e.aliasWords.some((ws) => ws.includes(w));
}

// Every word the catalog uses, with how many tools use it. Built once per
// catalog list and reused, so a typo costs one scan of the vocabulary, not of
// every tool's text.
// Keyed on the list's slugs: the catalog list is rebuilt per call, so an
// object key would never hit.
const vocabCache = new Map();
function catalogVocabulary(all) {
  const key = all.length ? all.map((e) => e.slug).join(",") : "";
  if (key && vocabCache.has(key)) return vocabCache.get(key).words;
  const words = new Map();
  for (const e of all) {
    for (const w of new Set(`${e.slug.replace(/-/g, " ")} ${e.hay}`.split(/[^a-z]+/))) {
      if (w.length >= 4) words.set(w, (words.get(w) || 0) + 1);
    }
  }
  if (key) {
    if (vocabCache.size >= 4) vocabCache.delete(vocabCache.keys().next().value);
    vocabCache.set(key, { words });
  }
  return words;
}

/** The catalog word within one edit of `term` (two at nine letters or more),
 *  the most common on a tie; null when there is none. Edits are insert,
 *  delete, substitute and swap of two neighbors; under nine letters only a
 *  same-length edit counts. */
export function closestCatalogWord(term, words) {
  const max = term.length >= 9 ? 2 : 1;
  let best = null, bestD = max + 1, bestN = 0;
  for (const [w, n] of words) {
    // Under nine letters only a same-length slip counts (one letter replaced
    // or two neighbors swapped): adding or dropping a letter turns real words
    // into other real words ("mother" into "other") and would hide a miss.
    if (max === 1 ? w.length !== term.length : Math.abs(w.length - term.length) > max) continue;
    const d = editDistance(term, w, max);
    if (d < bestD || (d === bestD && n > bestN)) { best = w; bestD = d; bestN = n; }
  }
  return bestD <= max && bestD > 0 ? best : null;
}

/** The names a mistyped tool name may mean, closest first: a slip of one letter
 *  (two at eight or more), then a name that holds it or that it holds, word for word. */
export function closeNames(name, names) {
  const want = String(name || "").slice(0, 80).toLowerCase().replace(/[\s_.]+/g, "-").replace(/^-+|-+$/g, "");
  if (want.length < 3) return [];
  const cap = want.length >= 8 ? 2 : 1, parts = want.split("-"), out = [];
  const within = (a, b) => a.every((w) => b.includes(w));
  for (const n of names) {
    const own = n.split("-");
    const d = Math.abs(n.length - want.length) > cap ? cap + 1 : editDistance(want, n, cap);
    if (d <= cap) out.push([d, n]);
    else if (within(parts, own) || within(own, parts)) out.push([3 + Math.abs(own.length - parts.length), n]);
  }
  return out.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || (a[1] < b[1] ? -1 : 1)).map(([, n]) => n);
}

function editDistance(a, b, cap) {
  const m = a.length, n = b.length;
  let prev2 = null, prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > cap) return cap + 1;
    prev2 = prev; prev = cur;
  }
  return prev[n];
}

/**
 * A query no catalog tool serves still returns its nearest word matches
 * ("book a flight" ranked the order-book tools on "book"). Mark every row weak
 * so a caller that reads only `results` does not pay for one; the rows stay.
 */
export function markMissRows(result) {
  if (!result || typeof result !== "object") return result;
  result.weakMatches = true;
  result.results = (Array.isArray(result.results) ? result.results : []).map((r) => ({ ...r, weak: true }));
  return result;
}

/**
 * When no catalog tool does the task but an indexed seller does, the rows /api/find
 * still returns are its nearest word matches, not answers ("book a flight" ranked
 * the order-book tools on the word "book"). An agent that reads only `results`
 * would pay for one. Mark every row weak and lead the hint with the router link;
 * the rows stay, so a client that reads them keeps working.
 */
export function markWeakMatches(result, routeAcross) {
  if (!result || typeof result !== "object") return result;
  result.weakMatches = true;
  result.results = (Array.isArray(result.results) ? result.results : []).map((r) => ({ ...r, weak: true }));
  result.hint = "none of these results does this task; an indexed seller does - call routeAcross";
  result.routeAcross = routeAcross;
  return result;
}

/**
 * The find->seller bridge: does this query look like the NAME of an indexed
 * x402 seller rather than (or as well as) a task? Agents search /api/find for
 * sellers by name - a cluster of recorded "misses" were hunts for one indexed
 * seller by its host label (2026-07-28). Pure lexical matching over the
 * routable-seller summaries; returns AT MOST max sellers as {host, origin,
 * toolCount} - no third-party display text rides along, by construction.
 *
 * Match rules (tuned against false positives on task-shaped queries):
 *  - exact host-label match at >=4 chars ("acmeagent" === label of acmeagent.example),
 *    excluding generic labels: "api" exactly matches api.example.com's label
 *    but an agent searching "api" wants tools, not that seller
 *  - substring either way at >=5 chars against the compacted host or the
 *    compacted query ("bigworldmodel" vs www.bigworldmodel.example)
 * Exact label matches rank first, then higher toolCount.
 */
const GENERIC_HOST_LABELS = new Set([
  "api", "apis", "app", "apps", "web", "www", "tool", "tools", "agent",
  "agents", "x402", "mcp", "data", "test", "demo", "dev", "io", "ai", "server",
]);
export function findRelatedSellers(query, sellers, { max = 3 } = {}) {
  const qcompact = String(query || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (qcompact.length < 4 || !Array.isArray(sellers) || GENERIC_HOST_LABELS.has(qcompact)) return [];
  const scored = [];
  for (const s of sellers) {
    const host = String(s.host || "").toLowerCase();
    if (!host) continue;
    const labels = host.split(".").filter((l) => l && l !== "www");
    const hostcompact = labels.join("");
    const exact = labels.some((l) => l.replace(/[^a-z0-9]/g, "") === qcompact);
    const substr = qcompact.length >= 5 && (hostcompact.includes(qcompact) || (hostcompact.length >= 5 && qcompact.includes(hostcompact)));
    if (!exact && !substr) continue;
    scored.push([exact ? 1 : 0, s.toolCount || 0, { host: s.host, origin: s.origin, toolCount: s.toolCount || 0 }]);
  }
  scored.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  return scored.slice(0, max).map((x) => x[2]);
}
