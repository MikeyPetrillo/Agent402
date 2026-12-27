// Phrase aliases: names a tool of this catalog answers to ONLY when the query
// writes the whole name. Read by /api/find (src/find.js) and /api/route
// (src/x402-index.js), so the two agree.
//
// Why a second kind of alias. A curated `aliases` entry scores word by word on
// /api/route: any query word found inside the alias takes slug credit, so an
// alias written for "current bitcoin price" would also lift its tool for
// "current gold price" and "current stock price", and one written for a
// coin's volatility would take "jpy volatility" and "implied volatility".
// Those are other jobs. A phrase alias earns nothing for one of its words.
//
// THE RULE. A phrase alias counts when its words stand NEXT TO EACH OTHER in
// the query, in any order, once the function words in PHRASE_SKIP are set
// aside: "current bitcoin price", "what is the current price of bitcoin" and
// "volatility of bitcoin" each write a whole phrase. A word between them that
// is not a function word is a qualifier and makes it another task ("bitcoin
// implied volatility", "current bitcoin etf price"), so the phrase does not
// count there and the query is ranked exactly as it is without this list.
// The full word set anywhere in the query was the looser choice: it reads a
// qualified task as the plain one. A fixed word order was the stricter one:
// it misses "price of bitcoin, current".
//
// A hit scores each of the phrase's words like a word of a name the query
// covers whole (the weight a curated alias or a compound slug already takes
// there), never added to a slug hit. Every existing `aliases` entry is read
// exactly as before: this list is a separate, opt-in table.
//
// Adding a phrase: two words or more, on a slug in the catalog, with a case
// for it and for its neighbors in scripts/test-phrase-aliases.js (or, for the
// corpus rows below, in the corpus). Bounded work per query (a query with no
// phrase word is done in one pass; the table is about two hundred phrases);
// no model, no network.
import { splitTokens } from "./query-terms.js";

export const PHRASE_ALIASES = Object.freeze({
  // The live price of the two coins buyers name most, asked as "current".
  "crypto-price": Object.freeze(["current-bitcoin-price", "current-btc-price", "current-ethereum-price", "current-eth-price"]),
  // crypto-history computes a coin's volatility over a look-back window.
  "crypto-history": Object.freeze(["bitcoin-volatility", "btc-volatility", "ethereum-volatility", "eth-volatility"]),
  // A base64-encoded string is what base64 decodes. Its record writes "encode",
  // never "encoded" or "string", so without the phrase it led a tool the query
  // names only as the string's source ("scanned from a qr code") by a sliver
  // that any new tool writing "base64" closed.
  "base64": Object.freeze(["decode-base64-encoded-string"]),
  // Join codes, written in the plural: the generator's own alias is the
  // singular "join-code". The two words apart are other jobs (a SQL join on
  // a code column).
  "password": Object.freeze(["join-codes"]),
  // An exchange's holiday calendar is the trading calendar, by the venue's
  // name or as "market", "exchange" or "trading": a plain "holiday calendar"
  // reads as a country's public holidays (src/find-synonyms.js), and these
  // keep the venue's own.
  // A summary of the whole crypto market is crypto-global's structure read
  // (dominance, breadth, turnover, regime flags). Phrased whole only: "stock
  // market overview" and "market summary" keep their own reading.
  // The marketplace search queries the hero tools did not come back for
  // (src/hero-descriptions.js), phrased whole: a page read as markdown is
  // extract's, the model gateway's default is the metered route, a
  // wallet's holdings across chains are wallet-positions' and the weather
  // now is weather-current's ("current weather" is left out: the two words
  // apart are another job). One word of a phrase earns nothing.
  "extract": Object.freeze(["scrape-url", "scrape-webpage", "scrape-web-page", "scrape-website", "url-markdown", "webpage-markdown",
    // A page fetched or read as text is the same read (find-misses, 2026-12-15):
    // "fetch" alone is fetch-json's, "clean text" or "plain text" alone is
    // html-strip's or the hygiene pack's, so only the words together count.
    "fetch-web-page", "fetch-webpage", "get-webpage-text", "get-web-page-text", "url-as-text", "fetch-url-as-text", "page-as-text", "page-as-plain-text", "read-as-clean-text"]),
  "v1-chat-metered": Object.freeze(["llm-chat-completion", "llm-chat", "chat-completion-api"]),
  "wallet-positions": Object.freeze(["wallet-portfolio", "evm-wallet-portfolio"]),
  "weather-current": Object.freeze(["weather-now", "weather-right-now"]),
  "crypto-global": Object.freeze(["crypto-market-summary", "crypto-market-overview", "crypto-market-intelligence"]),
  "market-calendar": Object.freeze(["market-holiday-calendar", "exchange-holiday-calendar", "trading-holiday-calendar", "nyse-holiday-calendar", "lse-holiday-calendar", "xetra-holiday-calendar", "jpx-holiday-calendar", "hkex-holiday-calendar",
    // Whether a venue is open now, and its hours, is the same calendar's read.
    "nyse-open", "market-open", "market-hours", "trading-hours", "exchange-open"]),
  // The phrasings of the search-quality corpus (scripts/fixtures/find-quality-corpus.json,
  // 2026-12-07) whose words each belong to other tools: the corpus is their cases,
  // and every other case in it is their neighbors' control.
  "unshorten-url": Object.freeze(["shortened-link", "shortened-url", "short-link", "expand-link", "bit-ly"]),
  "page-speed": Object.freeze(["page-load", "load-time"]),
  "search-images": Object.freeze(["find-images", "find-pictures", "find-photos"]),
  "search-videos": Object.freeze(["video-search", "find-videos"]),
  "multi-search": Object.freeze(["several-web-searches", "multiple-web-searches", "several-searches", "multiple-searches", "searches-once"]),
  "whois": Object.freeze(["owns-domain", "domain-owner", "when-domain-registered"]),
  "dns-lookup": Object.freeze(["resolve-domain", "domain-ip"]),
  "asn-info": Object.freeze(["owns-ip", "ip-owner"]),
  "cidr": Object.freeze(["subnet-calculator", "ip-calculator", "netmask-calculator"]),
  "skill-fraud-signals": Object.freeze(["phishing-site", "phishing-domain", "scam-site", "scam-website"]),
  "url-code": Object.freeze(["percent-decode", "percent-encode", "percent-encoding"]),
  "jwt-decode": Object.freeze(["inside-jwt", "jwt-claims", "jwt-payload"]),
  "totp": Object.freeze(["2fa-code", "otp-code", "authenticator-code"]),
  "json-validate": Object.freeze(["against-schema", "schema-validation"]),
  "json-query": Object.freeze(["json-by-path", "value-from-json", "json-path"]),
  "docx-create": Object.freeze(["word-document", "word-doc", "word-file"]),
  "csv-aggregate": Object.freeze(["summarize-columns", "csv-columns", "column-summary"]),
  "openapi-security-summary": Object.freeze(["openapi-authentication", "openapi-auth"]),
  "count": Object.freeze(["count-words", "many-words", "many-characters", "character-count", "count-characters"]),
  "readability": Object.freeze(["reading-level"]),
  "token-count": Object.freeze(["many-tokens", "prompt-tokens", "count-tokens"]),
  "moderate": Object.freeze(["toxic-content", "harmful-content", "hate-speech", "content-moderation"]),
  "levenshtein": Object.freeze(["edit-distance", "string-similarity", "fuzzy-match"]),
  "dedupe-lines": Object.freeze(["duplicate-lines", "remove-duplicates"]),
  "text-chunk": Object.freeze(["chunks-embeddings", "split-into-chunks", "text-chunks"]),
  "time": Object.freeze(["current-time", "local-time", "time-now"]),
  "date-diff": Object.freeze(["days-until", "days-left", "days-since"]),
  "age": Object.freeze(["how-old", "calculate-age", "years-old"]),
  "relative-time": Object.freeze(["hours-ago", "days-ago", "minutes-ago", "time-ago"]),
  "loan-payment": Object.freeze(["mortgage-calculator", "loan-calculator", "mortgage-payment"]),
  "skill-loan-comparison": Object.freeze(["loan-offers", "compare-loans"]),
  "weather-window": Object.freeze(["good-hours", "dry-hours", "best-hours"]),
  "place-lookup": Object.freeze(["city-coordinates", "longitude-city", "latitude-city"]),
  "company-financials": Object.freeze(["income-statement", "balance-sheet", "cash-flow-statement"]),
  "coin-search": Object.freeze(["coin-id"]),
  "token-safety": Object.freeze(["rug-pull"]),
  "nft-holdings": Object.freeze(["nfts-owned", "owned-nfts", "wallet-nfts"]),
  "erc721-owner": Object.freeze(["owns-nft", "owns-token"]),
  "token-metadata": Object.freeze(["token-decimals"]),
  "x402-quote": Object.freeze(["payment-required", "402-response"]),
  "my-usage": Object.freeze(["purchase-history", "spending-history", "payment-history"]),
  "route-execute": Object.freeze(["buy-call", "another-seller"]),
  "bestsellers": Object.freeze(["agents-paying", "agents-pay", "agents-buy", "best-selling"]),
  "tts": Object.freeze(["read-aloud", "text-aloud", "speak-text", "out-loud"]),
  "skill-subtitle-pipeline": Object.freeze(["make-subtitles", "generate-subtitles", "subtitles-from-audio"]),
  "image-ocr": Object.freeze(["text-from-screenshot", "screenshot-text", "text-from-image"]),
  "barcode-decode": Object.freeze(["read-qr", "scan-qr", "decode-qr", "read-qr-code"]),
  "media-info": Object.freeze(["video-codec", "video-duration", "audio-duration"]),
  "pdf-info": Object.freeze(["pdf-metadata"]),
  "password-strength": Object.freeze(["how-strong"]),
  "gtin-validate": Object.freeze(["barcode-check-digit", "ean-check-digit", "upc-check-digit"]),
  "captcha-generate": Object.freeze(["make-captcha", "create-captcha", "generate-captcha"]),
  // A list of published digests is what the checksum tool is compared with.
  "checksum": Object.freeze(["manifest-digests"]),
  // A logo is drawn; favicon-grab only fetches one.
  "image-gen": Object.freeze(["generate-logo", "create-logo", "make-logo", "design-logo", "logo-generator",
    // Making an image, not reading or resizing one.
    "make-image", "create-image", "generate-image", "image-generator", "make-picture", "draw-picture"]),
  // Making a video, not joining clips (video-join).
  "v1-videos": Object.freeze(["make-video", "create-video", "generate-video", "video-generator", "video-generation", "video-from-prompt", "video-from-description"]),
  "email-validate": Object.freeze(["email-address-real", "real-email", "email-exists",
    // Checking an ADDRESS, not reading a message (email-guard).
    "verify-email-address", "validate-email-address", "check-email-address", "email-address-valid", "email-verification", "email-validation", "verify-email", "validate-email", "email-verifier", "email-validator", "email-address-validator", "email-address-verification", "email-checker", "email-address-exist"]),
  "email-deliverability": Object.freeze(["land-spam", "spam-folder"]),
  // Plain task wordings for tools a first search did not come back with
  // (scripts/test-find-task-phrasings.js holds a case for each). A page that
  // needs its scripts run is the browser render's; how a site looks is a
  // screenshot; a domain's mail servers are its MX records; text read out
  // loud is speech; a text's key points are its summary.
  "render": Object.freeze(["single-page-app", "needs-javascript", "scripts-run"]),
  "screenshot": Object.freeze(["website-looks", "page-looks", "picture-website"]),
  "dns": Object.freeze(["mail-servers"]),
  "summarize": Object.freeze(["key-points"]),
});

// DIRECTED NAMES: "X-to-Y" jobs a tool answers to that its tags do not write,
// read in that order only (src/find.js reads them beside the tags), because the
// same two words the other way round are another tool's job: "text to video"
// makes one, "video to text" writes down what is said in one. transcribe reads
// the sound of an mp4, mov or webm file as it reads an audio file.
export const DIRECTED_NAMES = Object.freeze({
  // A page is read by its link; html-to-markdown takes the page's source.
  "extract": Object.freeze(["page-to-markdown", "webpage-to-markdown", "url-to-markdown", "link-to-markdown"]),
  "transcribe": Object.freeze(["video-to-text", "audio-to-text", "video-to-transcript", "recording-to-text"]),
  // A PDF given by its link is still the PDF reader's, not the page reader's.
  "pdf-to-markdown": Object.freeze(["pdf-link-to-markdown", "pdf-url-to-markdown"]),
  "v1-videos": Object.freeze(["prompt-to-video", "script-to-video", "description-to-video"]),
});

// Function words a phrase is read across. Nothing that names a thing or
// qualifies one belongs here.
export const PHRASE_SKIP = Object.freeze(new Set(["a", "an", "the", "of", "for", "in", "on", "at", "to", "is", "are", "was", "s", "what", "whats", "me", "my",
  // Determiners and the auxiliary "do": "who owns this domain", "what
  // authentication does this openapi spec require".
  "this", "these", "those", "its", "your", "our", "their", "do", "does", "did",
  // The pronoun a follow-up step names its object by: "read it as clean text".
  "it"]));

// BOUNDED PHRASES: everyday words that name a tool only when nothing beside
// them makes them part of another task. Reading one web page's content is the
// class here (find-misses, 2026-12-15: "fetch a web page" and "read it as
// clean text" each led with a tool beside the reader): a fetching verb next to
// a page ("get a web page", "download the article"), a content noun next to a
// page or a url ("page text", "text of a web page", "article text"), or the
// content from one ("text from a url"). Those words also stand inside other
// jobs, as a qualifier of another noun: "get website favicon", "download
// website sitemap", "page content changes", "linkedin article text", "pdf page
// text", "hidden text from a web page", "encode text for a url". So a bounded
// phrase counts only when the word right after its window is absent or in
// PHRASE_BOUNDS, and the word right before it is absent, in PHRASE_BOUNDS, or
// not needed because the window opens on its own verb ("how do i get a web
// page"). A link written in the query (http, https or www) is set aside
// first: it is the page, never a qualifier. A "url" takes no verb ("fetch the
// url and parse json" is fetch-json's), and a verb, a noun or a page alone
// earns nothing, as with every phrase here.
const READ_VERBS = ["fetch", "get", "read", "open", "download", "grab", "load", "retrieve"];
const READ_VERB_PAGES = ["web-page", "webpage", "page", "website", "article"];
const READ_NOUNS = ["text", "content"];
const READ_NOUN_PAGES = ["web-page", "page", "webpage", "website", "article", "url"];
// A page turned into its text is the same read, asked as a conversion: "a web
// page to clean text", "turn a page into text", "the link as plain text". The
// joining word ("to" is a function word, set aside before the window is read)
// and the kind of text asked for stand between the page and the content noun,
// so each form is a phrase of its own; the bounds decide as before whether
// the words around it make it another task ("pdf page as text"). A "link"
// counts only in these joined forms: "link text" alone is a link's anchor.
const READ_KINDS = ["clean", "plain", "readable"];
const READ_JOINS = ["as", "into"];
const READ_JOINED_PAGES = [...READ_NOUN_PAGES, "link"];
export const READ_PAGE_PHRASES = Object.freeze([
  ...READ_VERBS.flatMap((v) => READ_VERB_PAGES.map((p) => `${v}-${p}`)),
  ...READ_NOUNS.flatMap((n) => READ_NOUN_PAGES.map((p) => `${p}-${n}`)),
  ...READ_NOUNS.flatMap((n) => READ_NOUN_PAGES.map((p) => `${n}-from-${p}`)),
  ...READ_NOUNS.flatMap((n) => READ_NOUN_PAGES.flatMap((p) => READ_KINDS.map((k) => `${p}-${k}-${n}`))),
  // A form the plain table already holds ("page as text") counts anywhere and stays there.
  ...READ_NOUNS.flatMap((n) => READ_JOINED_PAGES.flatMap((p) => READ_JOINS.flatMap((j) => [`${p}-${j}-${n}`, ...READ_KINDS.map((k) => `${p}-${j}-${k}-${n}`)]))).filter((p) => !PHRASE_ALIASES.extract.includes(p)),
]);
export const BOUNDED_PHRASE_ALIASES = Object.freeze({
  "extract": READ_PAGE_PHRASES,
});
// The words that may stand beside a bounded phrase: the fetching verbs, the
// verb of a conversion ("convert a web page to text", "turn a page into text"), what
// a buyer asks the read for (clean, plain or readable text, as markdown), and
// the words a request is put in ("i need", "how can i", "give me", "then", "from").
export const PHRASE_BOUNDS = Object.freeze(new Set([...READ_VERBS, "extract", "scrape", "pull", "copy", "convert", "turn", "need", "want", "give", "show", "return", "i", "how", "can", "please", "just", "only", "all", "then", "as", "from", "into", "with",
  "clean", "plain", "readable", "raw", "full", "main", "whole", "entire", "text", "content", "contents", "markdown"]));
const BOUND_OPENERS = new Set(READ_VERBS);
// A link the query writes, set aside before the bounds are read.
const LINK_RE = /\b(?:https?:\/\/|www\.)\S*/gi;

const QUERY_MAX = 500;
const WORDS_MAX = 64;
// slug -> its phrases as word lists, built once.
const asTable = (table) => Object.entries(table).map(([slug, phrases]) => [slug, phrases.map((p) => splitTokens(p)).filter((ws) => ws.length >= 2)]);
const TABLE = asTable(PHRASE_ALIASES);
const BOUNDED_TABLE = asTable(BOUNDED_PHRASE_ALIASES);
// Every word any phrase holds: a query with none of them is done in one pass.
const ANY_WORD = new Set([...TABLE, ...BOUNDED_TABLE].flatMap(([, phrases]) => phrases.flat()));

/** The first place at or after `from` where `words` (a phrase) is one
 *  contiguous window of `q` (the query's words with the function words set
 *  aside), in any order; -1 when there is none. */
function windowAt(q, words, from = 0) {
  const n = words.length;
  for (let i = from; i + n <= q.length; i++) {
    let all = true;
    for (let j = 0; j < n && all; j++) {
      let found = false;
      for (let k = 0; k < n && !found; k++) found = q[i + k] === words[j];
      all = found;
    }
    if (all) return i;
  }
  return -1;
}

/** Whether a bounded phrase stands in `q` with nothing beside it that makes
 *  it part of another task (BOUNDED PHRASES, above). */
function boundedWindowHolds(q, words) {
  const n = words.length;
  for (let i = windowAt(q, words); i >= 0; i = windowAt(q, words, i + 1)) {
    const before = i === 0 || BOUND_OPENERS.has(q[i]) || PHRASE_BOUNDS.has(q[i - 1]);
    const after = i + n === q.length || PHRASE_BOUNDS.has(q[i + n]);
    if (before && after) return true;
  }
  return false;
}

/** The tool a query asks for whole by one of its bounded phrases: every
 *  word of the query (function words and links set aside) is in that phrase's
 *  window or is a bound ("fetch a page", "please get the page text", "fetch
 *  the page, then read it as clean text"). The ask names the tool, as a query
 *  that is a tool's slug does: /api/find ranks it first. Any other word
 *  ("fetch page speed", "load a page in a browser") leaves it null, and the query
 *  is ranked by its words. Two tools asked whole read as none.
 * @param {string} query
 * @returns {string|null} */
export function boundedPhraseNames(query) {
  if (typeof query !== "string") return null;
  const text = query.slice(0, QUERY_MAX);
  const raw = splitTokens(text).slice(0, WORDS_MAX);
  let any = false;
  for (let i = 0; i < raw.length && !any; i++) any = ANY_WORD.has(raw[i]);
  if (!any) return null;
  const q = splitTokens(text.replace(LINK_RE, " ")).slice(0, WORDS_MAX).filter((w) => !PHRASE_SKIP.has(w));
  const qWords = new Set(q);
  let named = null;
  for (const [slug, phrases] of BOUNDED_TABLE) {
    for (const words of phrases) {
      if (!words.every((w) => qWords.has(w)) || !boundedWindowHolds(q, words)) continue;
      if (!q.every((w) => words.includes(w) || PHRASE_BOUNDS.has(w))) continue;
      if (named !== null && named !== slug) return null;
      named = slug;
    }
  }
  return named;
}

const addHit = (hits, slug, words) => {
  let set = hits.get(slug);
  if (!set) hits.set(slug, (set = new Set()));
  for (const w of words) set.add(w);
};

/**
 * The phrase aliases a query writes out whole.
 * @param {string} query
 * @returns {Map<string, Set<string>>|null} slug -> the words of its phrases
 *   the query writes; null for a query that writes none (nearly every query)
 */
export function phraseAliasHits(query) {
  if (typeof query !== "string") return null;
  const text = query.slice(0, QUERY_MAX);
  const raw = splitTokens(text).slice(0, WORDS_MAX);
  let any = false;
  for (let i = 0; i < raw.length && !any; i++) any = ANY_WORD.has(raw[i]);
  if (!any) return null;
  const q = raw.filter((w) => !PHRASE_SKIP.has(w));
  // A phrase is looked for in order only when the query holds every one of its words.
  const qWords = new Set(q);
  let hits = null;
  for (const [slug, phrases] of TABLE) {
    for (const words of phrases) {
      if (!words.every((w) => qWords.has(w)) || windowAt(q, words) < 0) continue;
      addHit((hits ||= new Map()), slug, words);
    }
  }
  // The bounded table reads the query with its links set aside.
  let qb = null;
  for (const [slug, phrases] of BOUNDED_TABLE) {
    for (const words of phrases) {
      if (!words.every((w) => qWords.has(w))) continue;
      qb ||= splitTokens(text.replace(LINK_RE, " ")).slice(0, WORDS_MAX).filter((w) => !PHRASE_SKIP.has(w));
      if (!boundedWindowHolds(qb, words)) continue;
      addHit((hits ||= new Map()), slug, words);
    }
  }
  return hits;
}
