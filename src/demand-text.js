// Whose request text the paid demand report may show (src/demand-radar.js). A
// wording is shown only when all of these hold; anything else is counted under
// a topic in our own words:
//   - it was sent on or after the one recorded go-live time (src/demand-notices.js textShownSince),
//   - the check below finds nothing personal, private or secret in it,
//   - an operator read it and approved it (wordingState), and has not held or
//     removed it since (src/wish.js markWording, removeWording).
import { FIND_STOPWORDS } from "./find.js";
import { wordingMark } from "./wish.js";

// --- the check -----------------------------------------------------------------
/** `text` with the emails, links, wallet addresses, long numbers and codes in it replaced. */
export function scrubText(text) {
  return String(text || "")
    .replace(/[^\s@]{1,64}@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "[link]")
    .replace(/\b(?:[a-z0-9-]+\.)+(?:com|sh|dev|app|xyz|tools|io|net|org|ai|co|me|eth|sol|uk|de|fr|eu|us|info|biz|gov|edu)\b(?:[/:?]\S*)?/gi, "[link]")
    .replace(/\b0x[0-9a-f]{16,}\b/gi, "[address]")
    .replace(/(?<![\w])\+?\d[\d ().-]{7,}\d(?![\w])/g, (m) => (m.replace(/\D/g, "").length >= 9 ? "[number]" : m))
    .replace(/(?<![\w])[\w+/=-]{12,}/g, (m) => (m.length >= 40 || (/[a-z]/i.test(m) && (m.match(/\d/g) || []).length >= 3) ? "[code]" : m));
}
// Given names, common ones, without those that are everyday words (mark, will, grace).
const GIVEN = new Set(("james john robert michael david william richard joseph thomas charles christopher daniel matthew anthony steven paul andrew joshua kenneth kevin brian george timothy ronald edward jason jeffrey ryan jacob gary nicholas eric jonathan stephen larry justin scott brandon benjamin samuel gregory alexander patrick jack dennis jerry tyler aaron jose adam nathan henry zachary douglas peter kyle noah ethan jeremy walter christian keith roger terry austin sean gerald carl harold dylan arthur lawrence jordan jesse bryan billy bruce gabriel joe logan alan juan albert willie elijah wayne randy vincent mason roy ralph bobby russell bradley philip eugene liam oliver lucas leo omar ali ahmed mohammed muhammad mohamed hassan ibrahim yusuf wei ming raj arjun ravi sanjay amit carlos luis miguel jorge pedro pablo diego javier fernando ivan sergei dmitri vladimir pierre hans klaus giovanni marco luca "
  + "mary patricia jennifer linda elizabeth barbara susan jessica sarah karen lisa nancy betty sandra margaret ashley kimberly emily donna michelle carol amanda melissa deborah stephanie rebecca sharon laura cynthia dorothy amy kathleen angela shirley emma brenda pamela nicole anna samantha katherine christine debra rachel carolyn janet maria olivia heather helen catherine diane julie victoria joyce lauren kelly christina ruth joan virginia judith evelyn hannah andrea megan cheryl jacqueline madison teresa abigail sophia martha sara gloria janice kathryn ann isabella judy charlotte julia amber alice jean denise frances danielle marilyn natalie beverly diana brittany theresa kayla alexis doris lori tiffany fatima aisha priya ananya mei ling yuki svetlana olga natasha elena carmen lucia sofia ana ingrid jane tom mike bob jim steve dave chris matt dan ben sam alex kate katie jen jenny liz sue").split(" "));
const MONTH = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const DATE_RE = new RegExp(`\\b\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}\\b|\\b\\d{1,2}[-/.]\\d{1,2}[-/.](?:\\d{4}|\\d{2})\\b|\\b(?:${MONTH})\\.? \\d{1,2}(?:st|nd|rd|th)?\\b|\\b\\d{1,2}(?:st|nd|rd|th)?(?: of)? (?:${MONTH})\\b`, "i");
const BORN_RE = /\b(born|birthday|birth ?date|date of birth|d\.?o\.?b)\b/i;
const SECRET_RE = /\b(?:sk|pk|rk)[_-](?:live|test|ant|proj|or)[_-]?\S*|\b(?:ghp|gho|ghs|glpat|github_pat|xox[abprs]|whsec|akia|eyj)[_-]?\w{4,}|\b(?:password|passwd|passphrase|passcode|pwd|api[ _-]?key|secret|private key|seed phrase|bearer|access token)\b\s*(?:is\b|[:=])\s*\S+|\bbearer\s+\S*\d\S*/i;
const ID_RE = /\b(?:ssn|social security|passport|driv(?:er'?s?|ing) licen[cs]e|iban|sort code|national insurance|tax id|medicare|nhs)\b.*\d/i;
const IP_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const NOT_STREET = "(?!(?:to|in|into|of|per|and|from|for|by|on|at|the|a|an|x|times|is|are|as|or)\\b)";
const STREET_RE = new RegExp(`\\b\\d{1,5}[a-z]?,?\\s+(?:${NOT_STREET}[a-z0-9.'-]+\\s+){1,3}(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd|court|ct|close|terrace|crescent|highway|hwy|parkway|pkwy|place|square|way)\\b`, "i");
const PLACE_RE = /\bp\.?\s?o\.? box\s*\d|\b(?:apt|apartment|flat|suite)\.?\s*#?\d+|\b[a-z]{1,2}\d[a-z\d]?\s\d[a-z]{2}\b|\b(?:al|ak|az|ar|ca|co|ct|de|fl|ga|ia|il|ks|ky|ma|md|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy),?\s+\d{5}(?:-\d{4})?\b/i;
const PHONE_RE = /(?<![\w.])\(?\+?\d{1,4}\)?(?:[ .-]?\(?\d{2,4}\)?){1,5}(?![\w])/g;
const CALL_RE = /\b(?:phone|tel(?:ephone)?|mobile|cell|call|text|sms|whatsapp|ext(?:ension)?)\b\D{0,12}\d{3,}/i;
const ACCOUNT_RE = /@[a-z0-9_]{2,}|\b(?:user(?:name| ?id)?|handle|login|log-?in|account|profile|screen ?name|gamertag|discord|telegram|instagram|tiktok|twitter|snapchat)\b\s*(?:is|of|for|named|called|id|:|=|#)?\s*(?=[\w.-]*[\d_.])[a-z][\w.-]{2,}/i;
// Digits or an underscore inside a word: a username, unless it names a format, a standard or a version.
const HANDLE_RE = /(?<![\w.-])(?=[a-z._-]*[a-z])[a-z][a-z.]*(?:_[a-z0-9_.]+|\d{2,}[a-z_]*)(?![\w-])/gi;
const TECH_RE = /^(?:sha|md|base|utf|ascii|latin|hex|h|mp|x|gpt|ipv|iso|cp|web|rfc|crc|aes|rsa|ed|secp|int|float|uint|win|es|py|python|node|php|java|top|s|ec|eip|erc|bip|k|cve|co|pm|form|q|fy|cusr|lns)\d+[a-z]?\d*$/i;
const FILE_RE = /\.(?:csv|tsv|json|jsonl|pdf|txt|md|js|ts|py|xlsx?|docx?|pptx?|html?|xml|ya?ml|toml|png|jpe?g|gif|svg|webp|heic|mp3|mp4|wav|zip|sql|log|gs|env)$/i;
const DOTTED_RE = /(?<![\w.@/-])[a-z]{2,}\.[a-z]{3,}(?![\w-])/gi;
const PRIVATE_RE = /\b(?:lives?|home address|address|phone|salary|arrest(?:ed|s)?|criminal record|divorced?|medical|diagnos\w+|patient|affair|pregnan\w+|bankrupt\w*|my (?:ex|wife|husband|boss|son|daughter|mother|father|mom|mum|dad|neighbou?r|doctor|girlfriend|boyfriend|partner))\b/i;
/**
 * What looks personal, private or secret in `text`, as one plain name for it,
 * or null. `known(word)` says a word is one our own catalog uses, so a word it
 * does not know can be a name; without it every uncommon word is taken for one.
 * Patterns only: it misses some, as /privacy says, and it holds back harmless
 * wording too, which is the side to err on.
 */
export function personalDetailsIn(text, { known = null } = {}) {
  const t = String(text || "").normalize("NFKC").toLowerCase();
  if (SECRET_RE.test(t)) return "a key or password";
  const scrubbed = scrubText(t);
  if (scrubbed !== t) return { email: "an email address", link: "a link", address: "a wallet address", number: "a long number" }[/\[(email|link|address|number|code)\]/.exec(scrubbed)?.[1]] || "a code";
  if (ID_RE.test(t)) return "an identity number";
  if (IP_RE.test(t)) return "an IP address";
  if (STREET_RE.test(t) || PLACE_RE.test(t)) return "a street address";
  const undated = t.replace(new RegExp(DATE_RE.source, "gi"), " , ");
  if (CALL_RE.test(undated) || (undated.match(PHONE_RE) || []).some((m) => m.replace(/\D/g, "").length >= 7)) return "a phone number";
  if (ACCOUNT_RE.test(t)) return "a username";
  const knows = (w) => FIND_STOPWORDS.has(w) || !!known?.(w);
  if ((t.match(HANDLE_RE) || []).some((w) => !TECH_RE.test(w) && !knows(w))) return "a username";
  if ((t.match(DOTTED_RE) || []).some((w) => !FILE_RE.test(w) && !knows(w))) return "a username";
  const words = t.match(/[\p{L}\p{M}'’-]+/gu) || [];
  const months = new RegExp(`^(?:${MONTH})$`, "i");
  const strange = (w) => w.length > 2 && !months.test(w) && !knows(w) && !knows(w.replace(/['’]?s$/, ""));
  const named = words.some((w, i) => GIVEN.has(w.replace(/['’]s$/, "")) && i + 1 < words.length && strange(words[i + 1]));
  if (named) return "a person's name";
  const maybeName = words.some((w) => strange(w) || GIVEN.has(w));
  if (maybeName && (DATE_RE.test(t) || (BORN_RE.test(t) && /\d/.test(t)))) return "a name beside a date";
  if (maybeName && PRIVATE_RE.test(t)) return "a name beside a private matter";
  if (words.some((w) => w.length >= 24 && !knows(w))) return "a code";
  return null;
}

// --- one wording ---------------------------------------------------------------
/** Whether a wording sent since `since` may be shown: { state, why }.
 *  shown (an operator approved it); private (the check found `why`); held (an
 *  operator held it); waiting (no operator has read it, however many callers
 *  sent it: a name the check misses can come twice). The check comes before an
 *  operator's yes, so a yes never shows what the check finds. */
export function wordingState(text, { since, known = null } = {}) {
  if (since === null || since === undefined) return { state: "closed", why: null };
  const why = personalDetailsIn(text, { known });
  if (why) return { state: "private", why };
  const mark = wordingMark(text);
  if (mark === "hold" || mark === "gone") return { state: "held", why: null };
  return { state: mark === "ok" ? "shown" : "waiting", why: null };
}
