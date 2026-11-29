// The thing a task asks for: the head of its object phrase.
//
// "youtube video transcript" asks for a transcript, "google maps places" for
// places, "a person's work email" for an email OF a person. The words before
// the head only narrow it, so a tool that covers them and not the head ("video"
// and "youtube" in a video search) answers a different task. /api/find reads
// these words (src/find.js) and calls the top hit a weak match when it covers
// neither the head nor, where the query names one, the possessor.
//
// English puts the head of a noun phrase last, so the head is the last
// content word. It is read only where the task IS one noun phrase: a query
// with a linking word after its first word ("decode a base64 string
// into plaintext", "a month of solana instructions") is a sentence whose last
// noun before the link is as often a container ("string", "file", "rows") or
// a quantity ("month") as the thing asked for, and gives no head. A word that
// names the act of looking rather than the thing looked for ("lookup",
// "checker", "api", "tool") is skipped for the one before it: "dns lookup"
// asks for DNS records. A value written in the task (a URL, an address, a
// file name, a number) is never the head. No head, and the rule reads
// nothing. Deterministic and bounded: no model, no network, at most the first
// 500 characters of the first clause.

const TEXT_MAX = 500;
const WORDS_MAX = 24;

// Words that end the object phrase: what follows them is another phrase
// (a source, a topic, a target, a condition).
const LINK_WORDS = new Set([
  "to", "into", "onto", "from", "about", "of", "for", "in", "on", "with", "without",
  "by", "via", "using", "and", "or", "at", "as", "that", "which", "who", "whose",
  "if", "whether", "than", "like", "per", "over", "under", "between", "across",
  "through", "within", "when", "where", "while", "is", "are", "was", "were",
]);

// Words never the head: articles and pronouns, and words that name the act of
// asking or the kind of answer rather than the thing asked for.
const NOT_HEAD = new Set([
  "a", "an", "the", "this", "that", "these", "those", "my", "your", "our", "their", "his", "her", "its",
  "me", "i", "we", "you", "it", "some", "any", "all", "each", "every", "one", "s",
  "do", "does", "did", "can", "could", "will", "would", "should", "please", "now", "today",
  "get", "give", "show", "find", "need", "want", "make", "fetch", "return", "list", "lists",
  "lookup", "lookups", "look", "check", "checks", "checker", "search", "searches", "finder",
  "tool", "tools", "api", "apis", "service", "services", "endpoint", "endpoints", "app",
  "info", "information", "data", "details", "detail", "result", "results", "status",
  "generator", "generate", "converter", "convert", "conversion", "validator", "validation", "validate",
  "calculator", "calculate", "query", "queries", "analysis", "analyzer", "analyze",
  "parser", "parse", "parsing", "extractor", "extraction", "extract", "scanner", "scan",
  "test", "tester", "online", "free", "fast", "quick", "simple", "best", "good", "new",
  "way", "thing", "things", "stuff", "something", "help",
]);

const WORD_RE = /^[a-z][a-z0-9]*$/;

/**
 * The key nouns of a task: the head of its object phrase and, when the phrase
 * names an owner ("a person's work email"), the owner.
 * @param {string} q  the task as written
 * @returns {{ head: string|null, possessor: string|null }}
 */
export function taskKeyNouns(q) {
  const text = String(q ?? "").slice(0, TEXT_MAX).toLowerCase().replace(/[‘’]/g, "'");
  // A value (a URL, an email or host, a path, a file name) is not a word of the phrase.
  const plain = text.split(/\s+/).filter((tok) => tok && !/[/@]|[a-z0-9][.:][a-z0-9]/.test(tok)).join(" ");
  // The first clause only: a second sentence is another task.
  const clause = plain.split(/[.;:!?()\n]+/).find((c) => /[a-z]/.test(c)) || "";
  const raw = clause.split(/[^a-z0-9']+/).filter(Boolean).slice(0, WORDS_MAX);
  const words = [], owned = new Set();
  for (const w of raw) {
    const m = /^([a-z][a-z0-9]*)'s?$/.exec(w);
    if (m && w.includes("'")) { words.push(m[1]); owned.add(words.length - 1); continue; }
    words.push(w.replace(/'/g, ""));
  }
  // A linking word after the first word makes the task a sentence: no head.
  if (words.slice(1).some((w) => LINK_WORDS.has(w))) return { head: null, possessor: null };
  let head = null, headAt = -1;
  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i];
    if (LINK_WORDS.has(w)) break;
    if (owned.has(i) || NOT_HEAD.has(w) || w.length < 3 || !WORD_RE.test(w) || /\d/.test(w)) continue;
    head = w; headAt = i; break;
  }
  let possessor = null;
  if (headAt > 0) {
    for (let i = headAt - 1; i >= 0; i--) {
      if (LINK_WORDS.has(words[i])) break;
      if (owned.has(i) && words[i].length >= 3 && !NOT_HEAD.has(words[i]) && WORD_RE.test(words[i])) { possessor = words[i]; break; }
    }
  }
  return { head, possessor };
}
