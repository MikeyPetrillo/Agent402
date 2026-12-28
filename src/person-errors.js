// A tool's refusal as a person reads it on a page. The API keeps its own
// sentence (tests, clients and src/crawl-error-cause.js read that one); a page
// that runs a tool for a person says the same thing in everyday words and
// passes the machine's `code` on beside it, unchanged.
import { UNRESOLVED_OR_PRIVATE } from "./tools/fetch-guard.js";

/** What a page says for a web address that names no site we can reach. */
export const SITE_NOT_FOUND = "We could not find that website.";

// What a browser says when a page did not open: "page.goto: net::ERR_... at
// https://... Call log: ...". Nothing in it is meant for a person.
const BROWSER_RE = /\b(?:page|frame|browser|browserContext|context)\.[a-zA-Z]+: |\bnet::ERR_|\bCall log:/;
function browserWords(text) {
  if (/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/.test(text)) return SITE_NOT_FOUND;
  if (/ERR_CERT_|ERR_SSL_/.test(text)) return "That website's security certificate is not valid, so we did not open it.";
  if (/Timeout \d+ ?ms|ERR_(?:CONNECTION_)?TIMED_OUT/i.test(text)) return "That website took too long to answer.";
  if (/ERR_(?:EMPTY_RESPONSE|CONNECTION|ADDRESS|HTTP2|QUIC|SOCKET|INVALID_RESPONSE|INVALID_HTTP|TOO_MANY_REDIRECTS|ABORTED|FAILED|TUNNEL)/.test(text)) return "That website did not answer our visit, so the page could not be opened.";
  return "The page could not be opened.";
}

// A tool's own word that a refused call cost nothing: the page says what was
// taken from the balance itself, so it is not said twice.
const FREE_SENTENCE_RE = /(^|[.!?;]\s{1,4}|\s[-(]\s?|,?\s{1,4}(?:so|and)\s{1,4})(?:nothing (?:was|is|has been) (?:charged|taken)|(?:you|this call|the call|it) (?:was|were|is|are) not charged|not charged)\)?(?=[.!?;]|$)[.!?;]?/gi;

/** `text` with the sentences written for a program replaced by a person's. */
export function personWords(text) {
  const said = String(text ?? "");
  if (BROWSER_RE.test(said)) return browserWords(said);
  return said.replace(FREE_SENTENCE_RE, (_m, before) => (/^[.!?]/.test(before) ? before.trim() : "")).trim().split(UNRESOLVED_OR_PRIVATE).join(SITE_NOT_FOUND.slice(0, -1));
}
