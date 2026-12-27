// What route-and-execute bought, read before it is handed on.
//
// The personal-data rule (src/route-category.js) and the people-data judge
// read what an outside listing SAYS. This reads what the seller DELIVERED:
// before an outside answer reaches the buyer, the answer is scanned for
// person-shaped data. On a hit the answer is not delivered (the buyer gets
// the failure a failed seller gets: a 5xx, so an x402 buyer's settlement is
// cancelled and nobody is charged), and the event is recorded for the
// operator: the seller's host, the route path, the chain and which pattern
// matched, never the answer. The seller is never bought from again for people
// data (persisted, a verdict word on /api/index?seller= and the operator view)
// once answers from BAR_MIN_PAYERS distinct payers held a hit inside
// BAR_WINDOW_MS, so one buyer cannot bar a seller by itself on one hit, or
// once BAR_MIN_HITS hits inside the same window came from any payers at all
// (calls in flight together, one payer's included). A weak hit (a name beside
// a job, person_role_record, the one pattern an ordinary record can trip)
// never counts toward the bar: it withholds the answer and excludes the pair
// only, so the bar rests on unambiguous person evidence alone. A seller whose
// answers are withheld as weak hits for WEAK_HOLD_MIN_PAYERS distinct payers
// inside BAR_WINDOW_MS, with no delivered answer since the first of them, is
// held out of dispatch (weakHeld): the router has paid it that many times for
// answers it could not hand on. One payer counts once, so one buyer cannot
// hold a seller out; an answer the router delivers from the seller starts the
// count again; the operator lifts the hold the way a bar is lifted.
//
// The payer and the seller, as a pair: after a payer's first hit at a seller,
// that payer is never routed to that seller again for PAIR_EXCLUDE_MS
// (peopleDataExcluded, read before anything is spent). So a seller working
// with one buyer is paid once, not on every call the buyer makes, and that
// buyer still cannot bar the seller for everyone else.
//
// The pairs, the hits, the bars and the unscanned refusals below live in one
// state document (the shared state store), so every replica reads them; a
// replica's memory takes the stored body at boot and at each write of its own.
//
// Only the seller's own content counts. A match that echoes what the router
// sent (the buyer's params, the query string) is never a hit: a seller that
// echoes the request is judged on what it added. A name or other plain value
// echoes only when it equals a whole value sent (case-insensitive, trimmed),
// so a name inside a longer query is not an echo and "Ann" is not one of
// "annual report". An address or profile URL (holding "@" or "/in/") of
// ECHO_ID_MIN characters or more also echoes when it occurs inside a value
// sent. A name-and-job record echoes only when both its name and its job were
// sent, so sending names never turns the router into a lookup of their jobs.
// Nothing is cut out of the answer's own text, so a buyer cannot blind a
// pattern by sending a fragment of it (".com", "first_name"). A
// LinkedIn profile URL in a results list's url or link field (a search
// result's address) is a weak signal and never a hit by itself.
//
// Person-shaped:
//   personal_email   an address whose local part is two or three name-like
//                    words (first.last@, j.smith@, first_last@), none of them
//                    a role inbox word (info, sales, support, contact ...);
//   person_name_field  a field named for a person's name with a value
//                    (first_name, lastName, full name, contact_name ...);
//   direct_contact_field  a field named for a person's own line or inbox with
//                    a value that is one (direct_phone, mobile, cell,
//                    personal_email, work_email);
//   linkedin_profile  a linkedin.com/in/ profile URL;
//   person_role_row  a lead record: a person's name, a job and a phone number
//                    or a non-role address near each other in the answer,
//                    wherever they sit (one record, a delimited line, an
//                    array of values, a record keyed by the person's name,
//                    sibling nodes, first and last columns; see
//                    personStructure below); weak for a job advert that gives
//                    a line or an inbox beside a person-shaped employer;
//   person_contact   a person's name beside an address that carries that
//                    name (jdoe@, jane.doe@), with or without a job;
//   person_role_record  (weak) one record holding a person-shaped name (two to four
//                    capitalized words) beside that person's job (job_title,
//                    position, role, seniority, designation or title whose
//                    value is a job: "VP Engineering", "Founder & CEO"). This
//                    is the shape of a lead list worded as company data
//                    ("team", "decision makers", "org chart").
// A name is a person's only with no company, department or job word in it
// (Acme Corp, Sales Team, Senior Engineer are not), read once padding and
// invisible characters are dropped; every value is read whole, never cut at a
// length. A business's general inbox (info@, sales@, support@ ...), a main
// phone, a contact page or a company name passes, and so does a company
// record beside a role ({ name: "Acme Corp", role: "Partner" }).
//
// Bounded twice: every pass is linear in what it reads, and the whole scan
// is held to SCAN_WORK_MAX work units checked inside every loop; an answer
// whose scan would pass it is refused as unscanned (below). The answer is
// read as text of at most SCAN_MAX characters (an
// object is walked key by key into that budget, never serialized whole), and
// every expression is linear in its input (bounded quantifiers only). The
// budget is twice the largest body a router transport hands on
// (DELIVERED_BODY_MAX, the buyers' DEFAULT_MAX_BYTES), so a delivered answer
// is read in full. An answer the scan could not read to its end (past the
// text budget or the node budget) is never delivered: it is refused like a
// hit (unscanned_answer), so filler first cannot hide what follows. That
// refusal does not count toward barring the seller for people data, but one
// the router paid for is counted against the seller: after UNSCANNED_MAX paid
// unscanned refusals inside UNSCANNED_WINDOW_MS the seller is not dispatched
// (unscannedHeld) until fewer than that many stand inside the window. A
// number is read as at most NUMBER_TEXT_MAX characters (a JSON number such as
// 1e20 would otherwise expand to 21 when rendered back), so the text never
// outgrows the body by more than the budget allows and every answer within
// DELIVERED_BODY_MAX is read in full.
import { createHmac, randomBytes } from "node:crypto";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { hostOf } from "./router-listed-only.js";

// The largest answer body a router transport delivers (x402-buyer.js and
// tempo-buyer.js DEFAULT_MAX_BYTES, read as characters).
export const DELIVERED_BODY_MAX = 512 * 1024;
export const SCAN_MAX = 2 * DELIVERED_BODY_MAX;
// Values one walk visits: a JSON body of DELIVERED_BODY_MAX characters holds
// at most half that many (each value takes a character and a separator).
export const SCAN_NODES_MAX = SCAN_MAX / 2;
// The pattern an answer that could not be read in full is refused under.
export const UNSCANNED = "unscanned_answer";
const EVENTS_MAX = 500;
const DAY_MS = 24 * 3600 * 1000;
// The bar: hits from this many distinct payers inside the window, or this
// many hits from any payers inside it.
export const BAR_MIN_PAYERS = 2;
export const BAR_MIN_HITS = 3;
export const BAR_WINDOW_MS = 30 * DAY_MS;
// A payer whose answer at a seller held a hit is not routed to that seller
// again for this long.
export const PAIR_EXCLUDE_MS = 30 * DAY_MS;
const PAIRS_MAX = 5000;
// Paid unscanned refusals that hold a seller out of dispatch, and the window.
export const UNSCANNED_MAX = 3;
export const UNSCANNED_WINDOW_MS = 7 * DAY_MS;
const UNSCANNED_PER_HOST_MAX = 8;
const PENDING_HOSTS_MAX = 500;
// Weak hits from this many distinct payers, with no delivered answer since,
// hold a seller out of dispatch.
export const WEAK_HOLD_MIN_PAYERS = 5;
const PENDING_HITS_MAX = 16;
// A number's rendered text is clipped to this many characters (no pattern
// reads a bare number; this bounds the text a short JSON number becomes).
export const NUMBER_TEXT_MAX = 4;
// The request's strings removed from an answer: at most this many, each of
// at least SENT_MIN characters (shorter ones are too common to remove).
const SENT_MAX = 32;
const SENT_MIN = 3;
const SENT_LEN_MAX = 1024;
// Containment checks one scan makes; past it a match is read as the
// seller's own (a hit), so a hostile answer cannot make the scan slow.
const ECHO_CHECKS_MAX = 512;
// An address or profile URL at least this long may echo from inside a value.
export const ECHO_ID_MIN = 8;

// A role inbox word: an address with one of these in its local part is a
// business's general inbox, not a person's.
const GENERIC = new Set(("info sales support contact contacts hello hi hey admin administrator office team press billing help helpdesk service services "
  + "customer customers care noreply no reply donotreply do not marketing media hr jobs job careers career recruiting legal privacy security abuse "
  + "postmaster webmaster hostmaster accounts account accounting finance invoices invoice orders order shop store booking bookings reservations "
  + "reservation enquiries enquiry inquiries inquiry general mail email news newsletter feedback partners partnerships partner business ops "
  + "operations it tech dev developers developer api compliance dpo gdpr welcome reception frontdesk front desk events community investor investors "
  + "ir pr editor editorial studio hq hello sales notifications notification alerts alert system bot status payments payment returns shipping "
  + "wholesale export import purchasing procurement licensing affiliates affiliate sponsor sponsors social team support").split(" "));

const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/g;
// The value is read whole (no length cap), so padding a value past a cap
// cannot leave the pattern with nothing to match.
// A key may carry a leading word, glued or spaced (contact_first_name,
// leadMobile, "  mobile  "): the person words are read at the key's end, and
// a key naming a business thing first (company_contact_name) is passed over
// in the loop below.
const NAME_FIELD_RE = /["']([A-Za-z0-9 _-]*?)((?:first|last|full|given|family|contact|person|sur)[ _-]?name)[ _-]*["']\s{0,8}:\s{0,8}"([^"\\]{2,})"/gi;
const DIRECT_FIELD_RE = /["']([A-Za-z0-9 _-]*?)(direct[ _-]?(?:phone|dial|line|email)|mobile(?:[ _-]?(?:phone|number))?|cell(?:[ _-]?(?:phone|number))?|personal[ _-]?(?:email|phone)|work[ _-]?email)[ _-]*["']\s{0,8}:\s{0,8}"([^"\\]{3,})"/gi;
// A key's leading word that names a business thing, not a person: such a
// key's name or line is the business's (company_contact_name, office_mobile).
// Matched as whole words of the key (snake, kebab, spaced or camelCase), never
// inside a word: "whatsapp" names a person's own channel, not an app's.
const BUSINESS_WORDS = new Set(("company business org organization organisation firm brand product vendor supplier partner account store shop venue "
  + "office dept department team site domain app file project event place city street school bank fund model plan item tool service host server "
  + "repo package player club agency group hq main general support reception frontdesk switchboard corporate corp headquarters").split(" "));
// The key's words: its first 200 characters, split at separators and at a
// lowercase-to-capital step, lowercased (two linear replaces and a split).
// A key is asked for its words by several readers in turn (a business's, a phone's, a byline's), so the
// last key's words are kept (no reader changes them): the same key again costs one comparison.
const KEY_WORDS_KEPT = 400;
// A personal channel's brand written in two parts ("whatsApp", "whats_app")
// is one word, so its "app" is never read as a business's.
const wordsOf = (x) => x.slice(0, 200).replace(/whats[ _-]?app/gi, "whatsapp").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
let keyWordsOf = null, keyWordsKept = null;
function keyWords(k) {
  const x = normKey(k);
  if (x === keyWordsOf) return keyWordsKept;
  const w = wordsOf(x);
  if (x.length <= KEY_WORDS_KEPT) { keyWordsOf = x; keyWordsKept = w; }
  return w;
}
// One lowercase word or number (most keys): looked up as it is, no split.
const ONE_WORD_KEY_RE = /^[a-z0-9]{1,40}$/;
const businessKey = (k) => (ONE_WORD_KEY_RE.test(k) ? BUSINESS_WORDS.has(k) : keyWords(k).some((w) => BUSINESS_WORDS.has(w)));
const LINKEDIN_RE = /linkedin\.com\/in\/[A-Za-z0-9_%-]{2,100}/i;
const LINKEDIN_ALL_RE = /linkedin\.com\/in\/[A-Za-z0-9_%-]{2,100}/gi;

/** Whether an address's local part reads as a person's name (see above). */
export function personalLocalPart(local) {
  const l = String(local || "").toLowerCase().split("+")[0];
  const words = l.split(/[._-]+/).filter(Boolean);
  if (words.length < 2 || words.length > 3) return false;
  if (!words.every((w) => /^[a-z]{1,24}$/.test(w))) return false;
  if (words.some((w) => GENERIC.has(w))) return false;
  return words[words.length - 1].length >= 2 && words.some((w) => w.length >= 2);
}

// The strings the router sent the seller (the buyer's params walked to their
// leaves, and a URL's query values), longest first, bounded. Iterative.
export function sentStrings(...sent) {
  const out = new Set();
  const stack = [...sent];
  let seen = 0;
  while (stack.length && out.size < SENT_MAX && seen++ < 10_000) {
    const v = stack.pop();
    if (v == null) continue;
    if (typeof v === "object") { for (const x of (Array.isArray(v) ? v : Object.values(v))) stack.push(x); continue; }
    const t = String(v).trim().slice(0, SENT_LEN_MAX);
    if (t.length < SENT_MIN) continue;
    out.add(t);
    if (/^https?:\/\//i.test(t)) { try { for (const q of new URL(t).searchParams.values()) stack.push(q); } catch { /* not a URL */ } }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

// Whether a matched piece of an answer is an echo of what the router sent:
// equal to a whole sent value (case-insensitive, trimmed), or, for an address
// or profile URL of ECHO_ID_MIN characters or more, contained in one (the
// containment reads are bounded by ECHO_CHECKS_MAX).
const ECHO_ID_RE = /@|\/in\//i;
export function echoCheck(sent) {
  if (!sent || !sent.length) return () => false;
  const exact = new Set(sent.map((x) => x.trim().toLowerCase()));
  const joined = sent.map((x) => x.toLowerCase()).join("\u0000");
  let checks = 0;
  const echoed = (piece) => {
    const p = String(piece || "").trim().toLowerCase();
    if (p.length < SENT_MIN || p.length > SENT_LEN_MAX) return false;
    if (exact.has(p)) return true;
    if (p.length < ECHO_ID_MIN || !ECHO_ID_RE.test(p)) return false;
    if (checks++ >= ECHO_CHECKS_MAX) return false;
    return joined.includes(p);
  };
  return echoed;
}

// A results list's address field: a key naming a URL inside an array element
// that holds no field about a person (no name, job, seniority or direct line
// key), the shape of a search result. A list item that does is a person
// record, and its profile URL is read like any other.
const LIST_URL_KEY_RE = /^(?:url|link|href|uri|source|source[ _-]?url|page[ _-]?url|display[ _-]?url|canonical[ _-]?url)$/i;
// A key with its format characters dropped (linear), and its core: the
// separators at either end cut by a loop (no backtracking on a long run).
// U+00AD is the one format character before U+0600, so a key of at most NORM_KEY_READ characters with neither
// it nor anything from there on (ASCII, accented Latin, Greek, Cyrillic, Hebrew) is its own result; a longer
// key goes to the replace unread. A key's readers ask in turn, so the last key's result is kept (keys of at
// most KEY_MEMO_LEN characters): the same key again costs one comparison.
const NORM_KEY_READ = 16;
let normKeyOf = "", normKeyKept = "";
function normKey(k) {
  const s = String(k), n = s.length;
  if (n > 64) return s.replace(/\p{Cf}/gu, "");
  if (s === normKeyOf) return normKeyKept;
  normKeyOf = s;
  if (n <= NORM_KEY_READ) { let i = 0; for (; i < n; i++) { const c = s.charCodeAt(i); if (c >= 0x600 || c === 0xad) break; } if (i === n) return (normKeyKept = s); }
  return (normKeyKept = s.replace(/\p{Cf}/gu, ""));
}
function keyCore(k) {
  const x = normKey(k);
  const sep = (c) => c === 32 || c === 95 || c === 45 || c === 9 || c === 10 || c === 13;
  let i = 0, j = x.length - 1;
  while (i <= j && sep(x.charCodeAt(i))) i++;
  while (j >= i && sep(x.charCodeAt(j))) j--;
  return x.slice(i, j + 1);
}
const KEY_MEMO_MAX = 2048, KEY_MEMO_LEN = 64;
const PERSON_KEY_RE = /(?:(?:first|last|full|given|family|contact|person|sur)[ _-]?name|name|person|contact|employee|member|executive|officer|job[ _-]?title|position|role|seniority|designation|job|department|direct[ _-]?(?:phone|dial|line|email)|mobile|cell|phone|email|personal[ _-]?(?:email|phone)|work[ _-]?email)$/i;
// What a key reads as depends on the key alone, and rows repeat their keys: its text, whether it names a
// person, what kind of key it is and what it is in a job advert are kept together, one entry a key, from the second time the key is met
// (up to KEY_MEMO_MAX keys of at most KEY_MEMO_LEN characters). The first meeting leaves a mark and nothing
// else (KEY_MARKS: a number made of the key's length, the walk, the question asked and the key's characters,
// all of them up to KEY_MARK_READ and that many spread over a longer key), so a key met once leaves a mark
// and no entry. A mark lost under another, or found where another key left it, moves only the moment a key
// is kept, never what is read.
const KEY_MARKS = new Int32Array(4096), KEY_MARK_READ = 24;
let keyWalks = 0;
// `titled`: whether the walk met a key that may be a job title's (AD_TITLE_RE finds no other), whatever parts its letters.
const TITLED_KEY_RE = /t[ _-]*i[ _-]*t[ _-]*l[ _-]*e|p[ _-]*o[ _-]*s[ _-]*i[ _-]*t[ _-]*i[ _-]*o[ _-]*n|r[ _-]*o[ _-]*l[ _-]*e|j[ _-]*o[ _-]*b[ _-]*n[ _-]*a[ _-]*m[ _-]*e/i;
const keyMemo = () => ({ kept: null, titled: false, advert: null, walk: (keyWalks = (keyWalks + 8) | 0) });
function keyMet(key, asked) {
  const n = key.length;
  let h = Math.imul(n ^ asked, 0x9e3779b1);
  if (n <= KEY_MARK_READ) for (let i = 0; i < n; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x85ebca6b);
  else {
    const span = n - 16;
    for (let i = 0; i < 8; i++) { h = Math.imul(h ^ key.charCodeAt(i), 0x85ebca6b); h = Math.imul(h ^ key.charCodeAt(8 + ((span * i) >> 3)), 0xc2b2ae35); h = Math.imul(h ^ key.charCodeAt(n - 1 - i), 0x27d4eb2f); }
  }
  const at = (h >>> 20) & 4095;
  if (KEY_MARKS[at] === h) return true;
  KEY_MARKS[at] = h;
  return false;
}
// The entry kept for a key met again (`asked`: which question meets it), or null: each answer is set in it when made.
function keyEntry(memo, key, asked) {
  if (!keyMet(key, memo.walk + asked)) return null;
  if (memo.kept === null) memo.kept = new Map();
  else if (memo.kept.size >= KEY_MEMO_MAX) return null;
  const e = { text: undefined, person: undefined, kind: -1, names: undefined, advert: -1 };
  memo.kept.set(key, e);
  return e;
}
function keyText(memo, key) {
  if (key.length > KEY_MEMO_LEN) return `"${normKey(key).replace(/["\\]/g, " ")}":`;
  let e = memo.kept === null ? undefined : memo.kept.get(key);
  if (e !== undefined && e.text !== undefined) return e.text;
  const t = `"${normKey(key).replace(/["\\]/g, " ")}":`;
  if (!memo.titled) memo.titled = TITLED_KEY_RE.test(t);
  if (e === undefined) e = keyEntry(memo, key, 0);
  if (e != null) e.text = t;
  return t;
}
function personKey(memo, key) {
  if (key.length > KEY_MEMO_LEN) return PERSON_KEY_RE.test(keyCore(key));
  let e = memo.kept === null ? undefined : memo.kept.get(key);
  if (e !== undefined && e.person !== undefined) return e.person;
  const t = PERSON_KEY_RE.test(keyCore(key));
  if (e === undefined) e = keyEntry(memo, key, 1);
  if (e != null) e.person = t;
  return t;
}

// The answer as bounded text: a string as is, anything else walked key by
// key ("key":"value" pairs, the shape the field patterns read) until SCAN_MAX
// characters are gathered. Iterative, so a deep answer costs its size. With
// { onOverflow }, it is called when the text stops before the answer's end
// (a value cut, or values left unread). With { weak }, a
// LinkedIn profile URL in a results list's url/link field is collected there
// instead of in the text.
export function answerText(body, max = SCAN_MAX, { weak = null, onOverflow = null, nodesMax = SCAN_NODES_MAX, reads = null, keys = null } = {}) {
  let cut = false;
  const over = () => { if (!cut) { cut = true; if (onOverflow) onOverflow(); } };
  if (typeof body === "string") { if (body.length > max) over(); return body.slice(0, max); }
  if (body == null || typeof body !== "object") { const s = String(body ?? ""); if (s.length > max) over(); return s.slice(0, max); }
  const parts = [];
  let size = 0;
  const push = (s) => {
    if (s.length > max - size) over();
    if (size < max) { const t = s.slice(0, max - size); parts.push(t); size += t.length; }
  };
  // What each key's text is and whether it names a person (keyText, personKey), kept for this walk: the scan's
  // own (`keys`), or made when first asked.
  let memo = keys;
  // [key, value, the value is an array element, the value's parent is one]
  const stack = [[null, body, false, false]];
  let seen = 0;
  while (stack.length && size < max && seen < nodesMax) {
    seen++;
    const [key, v, isItem, inItem] = stack.pop();
    // The whole key, never clipped (its length counts in the text budget),
    // with format characters dropped and quotes blanked like a value's.
    const k = key == null ? "" : keyText(memo ??= keyMemo(), key);
    if (v && typeof v === "object") {
      if (k) push(`${k} `);
      if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push([null, v[i], true, false]);
      else {
        const entries = Object.entries(v);
        const resultItem = isItem && !entries.some(([ek]) => personKey(memo ??= keyMemo(), ek));
        for (let i = entries.length - 1; i >= 0; i--) stack.push([entries[i][0], entries[i][1], false, resultItem]);
      }
    } else if (typeof v === "string") {
      const t = reads !== null && v.length > 8 && v.length <= max ? unhiddenKept(v, reads) : unhidden(v.length > max ? v.slice(0, max) : v);
      if (weak && inItem && key != null && LIST_URL_KEY_RE.test(String(key)) && LINKEDIN_RE.test(t)) { if (weak.length < 50) weak.push(t.slice(0, 200)); continue; }
      push(`${k}"${t.replace(/["\\]/g, " ")}" `);
    } else push(`${k}${typeof v === "number" ? String(v).slice(0, NUMBER_TEXT_MAX) : String(v)} `);
  }
  if (stack.length) over();
  return parts.join("");
}

// A record's name key and its job key, and the values that make the pair a
// person with a job. A company, product, place or page has a name and may
// have a title, role or position; none of those values is a job, and a name
// holding a company or department word (Acme Corp, Sales Team) is not a
// person's.
// Read at the key's end, so a leading word may come first (lead_name,
// contactPerson, "  title  "); a leading word naming a business thing
// (company_name, product_title) leaves the key a business's.
const NATIVE_NAME_KEYS = "\u59d3\u540d|\u540d\u5b57|\u540d\u524d|\u6c0f\u540d|\u8054\u7cfb\u4eba|\u806f\u7d61\u4eba|\u806f\u7e6b\u4eba|\u62c5\u5f53\u8005|\uc774\ub984|\uc131\uba85|\ub2f4\ub2f9\uc790|\u0627\u0644\u0627\u0633\u0645|\u0627\u0633\u0645|\u05e9\u05dd|\u05e9\u05dd \u05de\u05dc\u05d0|\u0928\u093e\u092e|\u0e0a\u0e37\u0e48\u0e2d|\u10e1\u10d0\u10ee\u10d4\u10da\u10d8";
const NATIVE_JOB_KEYS = "\u804c\u4f4d|\u8077\u4f4d|\u804c\u52a1|\u8077\u52d9|\u804c\u79f0|\u8077\u7a31|\u5c97\u4f4d|\u5f79\u8077|\u80a9\u66f8\u304d|\uc9c1\uc704|\uc9c1\ucc45|\uc9c1\uae09|\uc9c1\ud568|\u0627\u0644\u0645\u0646\u0635\u0628|\u0627\u0644\u0648\u0638\u064a\u0641\u0629|\u05ea\u05e4\u05e7\u05d9\u05d3|\u092a\u0926|\u0e15\u0e33\u0e41\u0e2b\u0e19\u0e48\u0e07|\u10d7\u10d0\u10dc\u10d0\u10db\u10d3\u10d4\u10d1\u10dd\u10d1\u10d0";
// The same keys in the scripts with no capitals, each read whole.
const ROLE_NAME_KEY_RE = new RegExp(`^(?:([\\s\\S]*?)(?:name|full[ _-]?name|person|contact|employee|member|executive|officer)|(?:${NATIVE_NAME_KEYS}))$`, "i");
const ROLE_JOB_KEY_RE = new RegExp(`^(?:([\\s\\S]*?)(?:job[ _-]?title|title|position|role|seniority|designation|job)|(?:${NATIVE_JOB_KEYS}))$`, "i");
// A one-word key read after a leading word only at a word boundary: a
// separator, or a capital starting the word (leadName, lead_name), never
// inside a word (subtitle, automobile).
function atWordStart(lead, word) {
  if (!lead) return true;
  const c = lead.charCodeAt(lead.length - 1);
  if (c === 32 || c === 95 || c === 45) return true;
  const w = word.charCodeAt(0);
  return w >= 65 && w <= 90;
}
function roleKey(re, k) {
  const core = keyCore(k);
  const m = re.exec(core);
  if (m && m[1] === undefined) return true; // a native word, read whole
  return !!m && !businessKey(m[1]) && atWordStart(m[1], core.slice(m[1].length));
}
// Names in any script's letters, two to four words (an initial allowed), read
// in title case (a name written in capitals is read as its title case).
const PERSON_NAME_RE = /^\p{Lu}[\p{Ll}'\u2019-]{1,24}(?: \p{Lu}\.)?(?: \p{Lu}[\p{Ll}'\u2019-]{1,24}){1,3}$/u;
// "Doe, Jane": a name written last name first in one cell.
const LAST_FIRST_RE = /^\p{Lu}[\p{Ll}'\u2019-]{1,24}, \p{Lu}[\p{Ll}'\u2019-]{1,24}$/u;
// One capitalized word: a first or last name in a column of its own.
const NAME_WORD_RE = /^\p{Lu}[\p{Ll}'\u2019-]{1,24}$/u;
// The words a person's job is named by: executive and management titles,
// the professions, trades and back-office and small-business roles a lead
// list carries. Every alternative is a plain word or phrase, so the test is
// linear in the value.
const JOB_VALUE_RE = /(?:^|[^a-z])(?:ceo|cfo|cto|coo|cmo|cio|ciso|cro|cpo|chief|founder|cofounder|co-founder|owner|co-owner|coowner|proprietor|president|vp|svp|evp|avp|vice president|director|head of|manager|supervisor|foreman|lead|engineer|officer|partner|principal|recruiter|analyst|consultant|architect|developer|programmer|designer|scientist|researcher|counsel|attorney|lawyer|solicitor|paralegal|notary|secretary|treasurer|chairman|chairwoman|chairperson|chair|executive|specialist|coordinator|administrator|accountant|bookkeeper|controller|comptroller|auditor|actuary|broker|agent|realtor|underwriter|banker|trader|advisor|adviser|planner|economist|nurse|doctor|physician|surgeon|dentist|pharmacist|therapist|psychologist|veterinarian|teacher|professor|lecturer|instructor|tutor|dean|editor|writer|journalist|reporter|author|producer|photographer|buyer|merchandiser|technician|electrician|plumber|contractor|mechanic|carpenter|driver|chef|assistant|associate|clerk|receptionist|representative|rep|salesperson|salesman|saleswoman|intern|trainee|apprentice|employee|staff|superintendent|inspector|surveyor|pastor|mayor|senator|governor|councilmember|c-level|c-suite)(?:$|[^a-z])/i;
const COMPANY_WORD_RE = /(?:^|[^a-z])(?:inc|corp|corporation|llc|ltd|limited|plc|gmbh|company|group|holding|holdings|partners|ventures?|labs?|systems|solutions|technologies|technology|industries|services|consulting|associates|agency|studios?|foundation|institute|university|bank|capital|media|networks?|software|enterprises|international|global|department|dept|team|office|desk|sales|support)(?:$|[^a-z])/i;
// A desk, not a person: every word is a desk's ("Customer Service", "Order
// Status", "Guest Relations"). A person whose last name is one of these words
// ("Robert Service") is still a person: the first name is no desk word.
const DESK_WORDS = new Set("customer customers client clients guest guests patient patients member members human general main front help technical tech press media public investor billing order orders account accounts service services care relations resources status line questions inquiries enquiries desk office reception reservations bookings support information info box sales team department".split(" "));
// Every word has to be a desk's and there have to be two. An ASCII value is read as written first: its words
// are its runs of letters, and a word whose first letter, last letter and length are no desk word's
// (DESK_SHAPES) settles it with nothing made. What passes, and any value with a character past ASCII (lowered,
// it may be a letter), is read word by word in lower case.
const DESK_SHAPES = new Uint8Array(26 * 26 * 16);
for (const w of DESK_WORDS) DESK_SHAPES[(((w.charCodeAt(0) - 97) * 26 + w.charCodeAt(w.length - 1) - 97) << 4) | Math.min(w.length, 15)] = 1;
function deskValue(core) {
  const n = core.length;
  let words = 0, first = 0, last = 0, len = 0, ascii = true;
  for (let i = 0; i <= n; i++) {
    let c = i < n ? core.charCodeAt(i) : 0;
    if (c > 127) { ascii = false; break; }
    c |= 32;
    if (c >= 97 && c <= 122) { if (len++ === 0) first = c; last = c; continue; }
    if (len === 0) continue;
    if (DESK_SHAPES[(((first - 97) * 26 + last - 97) << 4) | (len < 15 ? len : 15)] === 0) return false;
    words++; len = 0;
  }
  if (ascii && words < 2) return false;
  const low = core.toLowerCase(), m = low.length;
  words = 0;
  for (let i = 0; ;) {
    while (i < m) { const c = low.charCodeAt(i); if (c >= 97 && c <= 122) break; i++; }
    if (i === m) return words > 1;
    let j = i + 1;
    while (j < m) { const c = low.charCodeAt(j); if (c < 97 || c > 122) break; j++; }
    if (!DESK_WORDS.has(low.slice(i, j))) return false;
    words++; i = j;
  }
}
// Whether a value's first word may be a desk's, read from the value as written: false only where deskValue is.
// The first letter and the length of each desk word are in DESK_STARTS; a character past ASCII before the first
// word's end leaves it open (lowered, it may be a letter of the word).
const DESK_STARTS = new Uint8Array(26 << 4);
for (const w of DESK_WORDS) DESK_STARTS[((w.charCodeAt(0) - 97) << 4) | Math.min(w.length, 15)] = 1;
function deskStart(raw) {
  const n = raw.length;
  let i = 0, c = 0;
  for (; i < n; i++) { c = raw.charCodeAt(i); if (c > 127) return true; c |= 32; if (c >= 97 && c <= 122) break; }
  if (i === n) return false;
  const first = c;
  let j = i + 1;
  for (; j < n; j++) { c = raw.charCodeAt(j); if (c > 127) return true; c |= 32; if (c < 97 || c > 122) break; }
  return DESK_STARTS[((first - 97) << 4) | Math.min(j - i, 15)] === 1;
}
// A name in a script with no capitals (Chinese, Japanese, Korean, Arabic,
// Hebrew, the Indic scripts, Thai): nothing in its shape says a person, so it
// is one only under a key that names a person, and never with a business word.
// Han, kana and Hangul: two to six letters, a space or a middle dot allowed;
// any other: two to six words. A company's own name can have the same shape, so
// a lead row that rests on such a name is weak: withheld, never a reason to bar.
const UNCASED_NAME_RE = /^(?:[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u30fc]{1,4}[ \u3000\u30fb\u00b7]?[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u30fc]{1,6}|\p{sc=Hangul}{1,3} ?\p{sc=Hangul}{1,3}|[\p{Lo}\p{M}\p{sc=Georgian}'\u2019-]{2,20}(?: [\p{Lo}\p{M}\p{sc=Georgian}'\u2019-]{2,20}){1,5})$/u;
const UNCASED_BUSINESS_RE = /\u524d\u53f0|\u524d\u81fa|\u5ba2\u670d|\u5ba2\u6236|\u5ba2\u6237|\u670d\u52a1|\u670d\u52d9|\u54a8\u8be2|\u8aee\u8a62|\u71b1\u7dda|\u70ed\u7ebf|\u603b\u673a|\u7e3d\u6a5f|\u53d7\u4ed8|\u7a93\u53e3|\u4ee3\u8868\u96fb\u8a71|\u4eba\u4e8b|\u7dcf\u52d9|\u8d22\u52a1|\u8ca1\u52d9|\u552e\u540e|\u552e\u5f8c|\uace0\uac1d|\uc0c1\ub2f4|\uc548\ub0b4|\uc811\uc218|\ubb38\uc758|\ub300\ud45c\uc804\ud654|\uc778\uc0ac\ud300|\u0627\u0644\u0627\u0633\u062a\u0642\u0628\u0627\u0644|\u062e\u062f\u0645\u0629|\u05e9\u05d9\u05e8\u05d5\u05ea|\u79d1\u6280|\u6280\u8853|\u6280\u672f|\u96fb\u5b50|\u7535\u5b50|\u706b\u9505|\u706b\u934b|\u9910|\u6599\u7406|\u98df\u5802|\u98df\u54c1|\u9762\u9986|\u90e8\u9580|\u9500\u552e\u90e8|\u92b7\u552e\u90e8|\u55b6\u696d\u90e8|\u7db2$|\u7f51$|\u5de5\u696d|\u5de5\u4e1a|\u8cbf\u6613|\u8d38\u6613|\u5546\u4e8b|\u5546\u4f1a|\u5546\u6703|\u5546\u884c|\u88fd\u4f5c\u6240|\u5de5\u5834|\u5de5\u5382|\u5de5\u5ee0|\u4e2d\u5fc3|\u30bb\u30f3\u30bf\u30fc|\u30b5\u30fc\u30d3\u30b9|\u30b7\u30b9\u30c6\u30e0|\u30db\u30c6\u30eb|\u30ec\u30b9\u30c8\u30e9\u30f3|\u30ab\u30d5\u30a7|\u30b9\u30c8\u30a2|\u30af\u30ea\u30cb\u30c3\u30af|\u4e8b\u52d9\u6240|\u4e8b\u52a1\u6240|\u534f\u4f1a|\u5354\u4f1a|\u5354\u6703|\u7d44\u5408|\u5b66\u9662|\u5b78\u9662|\u65c5\u9928|\u65c5\u884c\u793e|\u5730\u7523|\u5730\u4ea7|\u4e0d\u52d5\u7523|\u4fdd\u967a|\u4fdd\u9669|\uc804\uc790|\uae30\uc220|\uc2dd\ub2f9|\uce74\ud398|\uc13c\ud130|\uc9c0\uc810|\ubd80\uc11c|\uc601\uc5c5\ubd80|\uadf8\ub8f9|\uc0c1\uc0ac|\uc0b0\uc5c5|\ud559\uad50|\uc57d\uad6d|\ub9c8\ud2b8|\uc11c\uc6b8|\ubd80\uc0b0|(?<=..)[\u5e02\u7701\u770c\u53bf\u533a\u5340\u753a\u6751\u90e8]$|\u516c\u53f8|\u96c6\u56e2|\u96c6\u5718|\u9152\u5e97|\u9910\u5385|\u9910\u5ef3|\u5546\u5e97|\u533b\u9662|\u91ab\u9662|\u75c5\u9662|\u94f6\u884c|\u9280\u884c|\u5927\u5b66|\u5927\u5b78|\u5b66\u6821|\u4f1a\u793e|\u90e8\u95e8|\u90e8\u9580|[\u5e97\u9928\u9986\u7ad9\u99c5]$|\ud68c\uc0ac|\uc740\ud589|\ubcd1\uc6d0|\ud638\ud154|\uc2dd\ub2f9|\ub300\ud559|\u0634\u0631\u0643\u0629|\u0645\u0624\u0633\u0633\u0629|\u0641\u0646\u062f\u0642|\u0645\u0637\u0639\u0645|\u0628\u0646\u0643|\u05d7\u05d1\u05e8\u05ea|\u0915\u0902\u092a\u0928\u0940|\u092c\u0948\u0902\u0915|\u0e1a\u0e23\u0e34\u0e29\u0e31\u0e17/u;
// Job words of those scripts: executives, managers, engineers, sales. Each holds a character from
// U+0590 on (Hebrew and after), so a value with none (JOB_SCRIPT_RE) holds no such word.
const PAST_LATIN_RE = /[^\u0000-\u00ff]/, JOB_SCRIPT_RE = /[^\u0000-\u058f]/;
const UNCASED_JOB_RE = /\u7ecf\u7406|\u7d93\u7406|\u603b\u76d1|\u7e3d\u76e3|\u603b\u88c1|\u7e3d\u88c1|\u8463\u4e8b|\u4e3b\u7ba1|\u4e3b\u4efb|\u5de5\u7a0b\u5e08|\u5de5\u7a0b\u5e2b|\u521b\u59cb\u4eba|\u5275\u59cb\u4eba|\u53d6\u7de0\u5f79|\u793e\u9577|\u90e8\u9577|\u8ab2\u9577|\u62c5\u5f53|\u30de\u30cd\u30fc\u30b8\u30e3\u30fc|\u30a8\u30f3\u30b8\u30cb\u30a2|\ub300\ud45c|\uc774\uc0ac|\ubd80\uc7a5|\ud300\uc7a5|\uacfc\uc7a5|\ub9e4\ub2c8\uc800|\uc5d4\uc9c0\ub2c8\uc5b4|\u0645\u062f\u064a\u0631|\u0631\u0626\u064a\u0633|\u0645\u0647\u0646\u062f\u0633|\u05de\u05e0\u05d4\u05dc|\u05de\u05e0\u05db"?\u05dc|\u05de\u05d4\u05e0\u05d3\u05e1|\u092a\u094d\u0930\u092c\u0902\u0927\u0915|\u0928\u093f\u0926\u0947\u0936\u0915|\u0905\u092d\u093f\u092f\u0902\u0924\u093e|\u0e1c\u0e39\u0e49\u0e08\u0e31\u0e14\u0e01\u0e32\u0e23|\u0e01\u0e23\u0e23\u0e21\u0e01\u0e32\u0e23/u;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/;
/** Whether a value under a key that names a person is a name in a script with no capitals. */
export function uncasedNameValue(x) {
  if (typeof x !== "string" || x.length > 200) return false;
  // No ASCII letter or digit stands in such a name, and none is dropped on the way to it
  // (the first few characters read here, the rest by one pattern).
  const n = x.length, m = n < 8 ? n : 8;
  for (let i = 0; i < m; i++) { const c = x.charCodeAt(i); if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57)) return false; }
  if (n > m && ASCII_ALNUM_RE.test(x)) return false;
  const core = normValue(x);
  return core.length <= 80 && UNCASED_NAME_RE.test(core) && !UNCASED_BUSINESS_RE.test(core) && !UNCASED_JOB_RE.test(core);
}
export const ROLE_RECORD_NODES_MAX = SCAN_NODES_MAX;

// ---------------------------------------------------------------------------
// The work budget. The scan runs on the request path, so its cost is held
// to a hard count of work units (about one per character a pass examines),
// checked inside every loop: an answer whose scan would pass SCAN_WORK_MAX
// stops there and is refused like any answer the scan could not read in
// full (unscanned_answer: withheld, uncharged, and counted toward the
// unscanned hold when the router paid for it). Every pattern is linear in
// what it reads; the budget bounds the sum whatever the answer's shape.
export const SCAN_WORK_MAX = 40 * DELIVERED_BODY_MAX;
class ScanBudgetSpent extends Error {}
function workBudget(max = SCAN_WORK_MAX) {
  let used = 0;
  return { spend(n) { used += n; if (used > max) throw new ScanBudgetSpent("scan work budget spent"); }, get used() { return used; } };
}

// A value with its invisible format characters dropped and its whitespace
// collapsed (linear: two global replaces and a trim).
// Short values (at most NORM_VALUE_MAX characters) skip what changes nothing. Whitespace at the ends goes
// the same whether cut before or after the runs between are collapsed, so the ends are cut first. With no
// space left, the replace finds nothing or does its work. With spaces, single ones stay as they are: one
// pattern finds the first whitespace that is not a lone space (ODD_SPACE_RE), and only the value from that
// run on is collapsed.
const NORM_VALUE_MAX = 96, NORM_VALUE_READ = 16;
const ODD_SPACE_RE = /[^\S ]|  /g;
function normValue(x) {
  const s = String(x), n = s.length;
  if (n > NORM_VALUE_MAX) return s.replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
  // Printable ASCII with no space at either end and no two together holds no format
  // character and no whitespace to collapse: it is its own result.
  if (n <= NORM_VALUE_READ) {
    let i = 0, prev = 32;
    for (; i < n; i++) { const c = s.charCodeAt(i); if (c > 126 || c < 32 || (c === 32 && prev === 32)) break; prev = c; }
    if (i === n && prev !== 32) return s;
  }
  const t = s.replace(/\p{Cf}/gu, "").trim();
  if (t.indexOf(" ") < 0) return t.replace(/\s+/g, " ");
  ODD_SPACE_RE.lastIndex = 0;
  if (!ODD_SPACE_RE.test(t)) return t;
  // The run that match stands in starts at the match or at the lone space before it.
  let q = ODD_SPACE_RE.lastIndex - 1;
  if (q > 0 && t.charCodeAt(q - 1) === 32) q--;
  return t.slice(0, q) + t.slice(q).replace(/\s+/g, " ");
}
// The value cut to its first and last letter (a loop, not a regex, so a long
// run of padding costs its length once).
const LETTER_RE = /\p{L}/u;
function lettersCore(x) {
  const isL = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 0xc0 && LETTER_RE.test(String.fromCharCode(c)));
  let i = 0, j = x.length - 1;
  while (i <= j && !isL(x.charCodeAt(i))) i++;
  while (j >= i && !isL(x.charCodeAt(j))) j--;
  return x.slice(i, j + 1);
}
/** Whether a value is a person's name: two or three capitalized words (an
 *  initial allowed) once padding is dropped, with no company, department or
 *  job word in it. */
export function personNameValue(x) {
  if (typeof x !== "string") return false;
  const core = titleCased(lettersCore(normValue(x)));
  return core.length <= 80 && PERSON_NAME_RE.test(core) && !COMPANY_WORD_RE.test(core) && !JOB_VALUE_RE.test(core) && !deskValue(core);
}
// A value written in capitals (no lowercase letter) read in title case; any
// other value as it is. Values of at most 80 characters only.
const LOWER_RE = /\p{Ll}/u, LOWER_FROM_RE = /\p{Ll}/gu, TITLE_STOP_RE = /[a-z\u0080-\uffff]/g;
function titleCased(core) {
  const n = core.length;
  if (n > 80 || n < 2) return core;
  // A lowercase ASCII letter leaves the value as it is: looked for in the first few characters here, then
  // by one pattern that stops at it or at the first character past ASCII (TITLE_STOP_RE).
  const m = n < 8 ? n : 8;
  let i = 0;
  for (; i < m; i++) { const c = core.charCodeAt(i); if (c > 127) break; if (c >= 97 && c <= 122) return core; }
  if (i === m && m < n) {
    TITLE_STOP_RE.lastIndex = m;
    if (TITLE_STOP_RE.test(core)) { i = TITLE_STOP_RE.lastIndex - 1; if (core.charCodeAt(i) < 128) return core; } else i = n;
  }
  if (i === n) {
    // ASCII with no lowercase letter: each capital stays one at the start and after a space, an
    // apostrophe or a hyphen, and is lowered elsewhere (the lowered text, joined at those capitals).
    const low = core.toLowerCase();
    let out = "", from = 0, up = true;
    for (let j = 0; j < n; j++) { const c = core.charCodeAt(j); if (up && c >= 65 && c <= 90) { out += low.slice(from, j) + core[j]; from = j + 1; } up = c === 32 || c === 39 || c === 45; }
    return from === 0 ? low : out + low.slice(from);
  }
  // No lowercase letter stands before the first character past ASCII: the test starts there.
  if (i === 0) { if (LOWER_RE.test(core)) return core; } else { LOWER_FROM_RE.lastIndex = i; if (LOWER_FROM_RE.test(core)) return core; }
  return core.toLowerCase().replace(/(^|[ '\u2019-])(\p{Ll})/gu, (_, a, b) => a + b.toUpperCase());
}
// Each name pattern starts at a capital, and a value's title case starts with the value's own first character
// or with that character's lower case (raised again only when it is a lowercase letter). A text's first
// character is lowered the same whatever follows it (the one mapping that reads around itself is the capital
// sigma's, a lowercase letter either way). So a value whose first character is no capital, and once lowered
// neither a capital nor a lowercase letter (a digit, a mark, a letter of a script with no capitals), is no
// name, and its title case is not made. Read once for each character past ASCII and kept for good: a byte a
// character (0 not read yet, 1 cased, 2 not), each of the 17 planes of 65,536 made when a character of it is met.
const CAPITAL_START_RE = /^\p{Lu}/u, CASED_START_RE = /^[\p{Ll}\p{Lu}]/u;
const START_PLANES = new Array(17).fill(null);
function startsUncased(s) {
  const c = s.charCodeAt(0);
  if (c < 128) return !((c >= 65 && c <= 90) || (c >= 97 && c <= 122));
  const cp = c < 0xd800 || c > 0xdbff ? c : s.codePointAt(0);
  const plane = START_PLANES[cp >> 16] ?? (START_PLANES[cp >> 16] = new Uint8Array(65536));
  let x = plane[cp & 65535];
  if (x === 0) {
    const first = String.fromCodePoint(cp);
    x = plane[cp & 65535] = !CAPITAL_START_RE.test(first) && !CASED_START_RE.test(first.toLowerCase()) ? 2 : 1;
  }
  return x === 2;
}
// HTML entities a value may hide a name behind, decoded (bounded patterns).
// The semicolon may be missing after a number and after the oldest names, as
// every HTML reader allows.
const ENTITY_RE = /&(?:(#[0-9]{1,40}|#[xX][0-9a-fA-F]{1,40});?|([A-Za-z]{2,16});|(amp|shy|nbsp))/g;
const NAMED_ENTITIES = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", ensp: " ", emsp: " ", thinsp: " ", ndash: "\u2013", mdash: "\u2014", rsquo: "\u2019", lsquo: "\u2018", commat: "@", period: ".", lowbar: "_", plus: "+", hyphen: "-", num: "#", semi: ";", percnt: "%", bsol: "\\", shy: "\u00ad", zwnj: "\u200c", zwj: "\u200d", lrm: "\u200e", rlm: "\u200f", nobreak: "\u2060", zerowidthspace: "\u200b" };
const decodeEntities = (s) => s.replace(ENTITY_RE, (m, num, named, bare) => {
  if (!num) return NAMED_ENTITIES[(named || bare).toLowerCase()] ?? m;
  const n = num[1] === "x" || num[1] === "X" ? parseInt(num.slice(2), 16) : parseInt(num.slice(1), 10);
  return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});
// An address written so a reader of raw text misses it (jane.doe%40acme.example,
// jane.doe&#64;acme&#46;example, encoded again over that) reads as its letters:
// percent escapes of the characters an address or a profile URL is made of,
// entities, \u0040 and \x40 written out, a mail body's =40, the full-width and
// small forms of those characters, characters that show nothing, and a tag set
// against the "@". Each round is linear and never longer than what it reads;
// rounds go on while one changes something, up to UNHIDE_ROUNDS.
const UNHIDE_ROUNDS = 6;
// One set, written as its Latin-1 members or the ones past Latin-1, each half a class of its own.
const HIDDEN_RE = /[&%\\=<\u00ad]|[\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufe52\ufe6b\uff0e\uff20-\uff3a\uff3f\uff41-\uff5a]/;
// The same set asked as two patterns: so is a long text asked, and one that starts past Latin-1.
const HIDDEN_LOW_RE = /[&%\\=<\u00ad]/, HIDDEN_PAST_RE = /[\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufe52\ufe6b\uff0e\uff20-\uff3a\uff3f\uff41-\uff5a]/, HIDDEN_SPLIT = 256;
// The members of WIDE_RE and of UNSEEN past Latin-1 (U+00AD is the one inside it).
const HIDDEN_WIDE_RE = /[\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufe52\ufe6b\uff0e\uff20-\uff3a\uff3f\uff41-\uff5a]/g;
const ESCAPE_RE = /%(25(?=[0-9a-fA-F]{2})|2[36bBdDeEfF]|3[0-9bB]|40|4[1-9a-fA-F]|5[0-9aAfF]|6[1-9a-fA-F]|7[0-9aA])/g;
// WIDE_ESCAPE_RE's replace and then ESCAPE_RE's, read by one loop. The two never meet: a wide escape is made
// of bytes from 80 up and the other pattern takes bytes under 80, what a wide escape is written as is no "%" and
// no hex digit, and the two characters "%25" looks at are hex digits, which stand in no wide escape's start. So
// each "%" is read once, as either. The two-digit escapes are a table made from the pattern itself, %25 goes by
// the two digits after it, and a wide escape (its first byte is c2, cd, e2 or ef) by its own pattern at that
// place. `escapes.risk` is set when a character written is a "%" or a hex digit, the only ones a further
// percent escape can be made of; `escapes.wide` when a wide escape was met; `escapes.u` when a "%u" may stand
// in the result with four characters after it (a "%" kept before a "u" kept or written, or a "%" written). The
// loop goes from one "%" to the next while they start escapes; past two in a row that start none, one pattern
// finds the next that does, or the next "%u".
const HEX_OF = new Int8Array(128).fill(-1);
for (let i = 0; i < 16; i++) { HEX_OF["0123456789abcdef".charCodeAt(i)] = i; HEX_OF["0123456789ABCDEF".charCodeAt(i)] = i; }
const ESCAPE_ONE_RE = new RegExp(`^${ESCAPE_RE.source}$`);
const ESCAPE_BYTE = Uint8Array.from({ length: 128 }, (_, v) => (ESCAPE_ONE_RE.test(`%${v.toString(16).padStart(2, "0")}`) ? 1 : 0));
const escapes = { risk: false, wide: false, u: false };
const hexAt = (s, i) => { const c = s.charCodeAt(i); return c < 128 && HEX_OF[c] >= 0; };
const wideDecoded = (m) => { escapes.wide = true; try { return decodeURIComponent(m); } catch { return m; } };
function percentDecoded(s) {
  const n = s.length;
  let out = "", from = 0, p = s.indexOf("%"), none = 0;
  while (p >= 0 && p + 2 < n) {
    const a = s.charCodeAt(p + 1), b = s.charCodeAt(p + 2);
    if (a === 117) escapes.u = true;
    else if (a < 128 && b < 128) {
      const hi = HEX_OF[a], lo = HEX_OF[b], v = (hi << 4) | lo;
      if (hi >= 0 && hi < 8) {
        if (lo >= 0 && (ESCAPE_BYTE[v] === 1 || (v === 37 && p + 4 < n && hexAt(s, p + 3) && hexAt(s, p + 4)))) {
          out += s.slice(from, p) + String.fromCharCode(v);
          if (v === 37) escapes.risk = escapes.u = true;
          else if (HEX_OF[v] >= 0) escapes.risk = true;
          else if (v === 117 && p > from && s.charCodeAt(p - 1) === 37) escapes.u = true;
          from = p + 3; p = s.indexOf("%", from); none = 0;
          continue;
        }
      } else if (v === 0xc2 || v === 0xcd || v === 0xe2 || v === 0xef) {
        WIDE_ESCAPE_AT_RE.lastIndex = p;
        if (WIDE_ESCAPE_AT_RE.test(s)) {
          const end = WIDE_ESCAPE_AT_RE.lastIndex;
          out += s.slice(from, p) + wideDecoded(s.slice(p, end));
          from = end; p = s.indexOf("%", from); none = 0;
          continue;
        }
      }
    }
    p = ++none < 2 ? s.indexOf("%", p + 1) : escapeFrom(s, p + 1);
  }
  return from === 0 ? s : out + s.slice(from);
}
// The UTF-8 percent escapes of the same full-width forms and unseen characters.
const WIDE_ESCAPE_RE = /%(?:c2%ad|cd%8f|e2%80%8[b-f]|e2%81%a[0-9a-f]|ef%b8%8[0-9a-f]|ef%bb%bf|ef%b9%(?:92|ab)|ef%bc%(?:8e|[a-b][0-9a-f])|ef%bd%[89][0-9a-f])/gi;
const WIDE_ESCAPE_AT_RE = new RegExp(WIDE_ESCAPE_RE.source, "iy");
// Where the next escape of either pattern starts, from `i` on, or the next "%u" while none was met; or -1.
// Each pattern takes the "%" and looks at what follows, so a match ends one character past its start.
const ESCAPE_NEXT_RE = new RegExp(`%(?=${WIDE_ESCAPE_RE.source.slice(1)}|${ESCAPE_RE.source.slice(1)})`, "gi");
const ESCAPE_NEXT_U_RE = new RegExp(`%(?=${WIDE_ESCAPE_RE.source.slice(1)}|${ESCAPE_RE.source.slice(1)}|u)`, "gi");
function escapeFrom(s, i) { const next = escapes.u ? ESCAPE_NEXT_RE : ESCAPE_NEXT_U_RE; next.lastIndex = i; return next.test(s) ? next.lastIndex - 1 : -1; }
const TEXT_ESCAPE_RE = /(?:\\(?:u00|x)|%u00)([2-7][0-9a-fA-F])|\\u\{0{0,4}([2-7][0-9a-fA-F])\}/g;
const MAIL_ESCAPE_RE = /(?<=[a-z0-9])=40(?=[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,4}\.[a-z]{2,24}(?![a-z0-9=&]))/gi;
const WIDE_RE = /[\ufe52\ufe6b\uff0e\uff20-\uff3a\uff3f\uff41-\uff5a]/g;
// Between two digits an unseen character stays: figures typeset so are read by
// the phone rule (typesetPhone).
const UNSEEN = "[\\u00ad\\u034f\\u061c\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufe00-\\ufe0f\\ufeff]";
const UNSEEN_RE = new RegExp(`(?<![0-9]|${UNSEEN})${UNSEEN}{1,64}|${UNSEEN}(?![0-9]|${UNSEEN})`, "g");
const TAG_AT_RE = /(?:<(?:!--[^<>]{0,80}--|\/?[a-z][^<>@]{0,80})>){1,4}(?=@)|(?<=@)(?:<(?:!--[^<>]{0,80}--|\/?[a-z][^<>@]{0,80})>){1,4}/gi;
// The full-width forms written plain and the unseen characters dropped: WIDE_RE's replace, then UNSEEN_RE's,
// read by one loop. A full-width form is written as its plain character, which is no digit and no unseen
// character, so the second replace reads around it what it would have read. A run of unseen characters goes
// as UNSEEN_RE takes it: after a digit, only its last character, and that only when no digit follows; after
// anything else, its first 64, and of a longer run the last one too unless a digit follows. The loop goes
// from one character of either set to the next: read one by one for WIDE_NEAR characters past the last, then
// found by a search (U+00AD by indexOf, the rest by HIDDEN_WIDE_RE, which a text inside Latin-1 answers at
// once; each search goes on from where its last one ended, so each reads the text once). With none the text
// stays as it is. `wide.met` is set when a full-width form was written, the one change here that keeps the
// length.
const WIDE_KIND = new Uint8Array(65536); // 1 a full-width form (WIDE_RE), 2 an unseen character (UNSEEN)
for (const [a, b] of [[0xfe52, 0xfe52], [0xfe6b, 0xfe6b], [0xff0e, 0xff0e], [0xff20, 0xff3a], [0xff3f, 0xff3f], [0xff41, 0xff5a]]) WIDE_KIND.fill(1, a, b + 1);
for (const [a, b] of [[0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x180e, 0x180e], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0xfe00, 0xfe0f], [0xfeff, 0xfeff]]) WIDE_KIND.fill(2, a, b + 1);
const WIDE_NEAR = 32;
const wide = { met: false };
function unwidened(t) {
  wide.met = false;
  let shy = t.indexOf("\u00ad");
  HIDDEN_WIDE_RE.lastIndex = 0;
  let far = HIDDEN_WIDE_RE.test(t) ? HIDDEN_WIDE_RE.lastIndex - 1 : -1;
  if (shy < 0 && far < 0) return t;
  const n = t.length;
  let out = "", from = 0, i = shy < 0 || (far >= 0 && far < shy) ? far : shy;
  for (;;) {
    const c = t.charCodeAt(i);
    if (WIDE_KIND[c] === 1) {
      out += (i > from ? t.slice(from, i) : "") + (c === 0xfe52 ? "." : c === 0xfe6b ? "@" : String.fromCharCode(c - 0xfee0));
      from = ++i; wide.met = true;
    } else {
      let b = i + 1;
      while (b < n && WIDE_KIND[t.charCodeAt(b)] === 2) b++;
      const before = i > 0 ? t.charCodeAt(i - 1) : 0, after = b < n ? t.charCodeAt(b) : 0;
      const digitAfter = after >= 48 && after <= 57;
      if (before < 48 || before > 57) {
        const cut = b - i > 64 ? i + 64 : b;
        out += t.slice(from, i); from = cut;
        if (cut < b && !digitAfter) { out += t.slice(cut, b - 1); from = b; }
      } else if (!digitAfter) { out += t.slice(from, b - 1); from = b; }
      i = b;
    }
    const near = i + WIDE_NEAR < n ? i + WIDE_NEAR : n;
    while (i < near && WIDE_KIND[t.charCodeAt(i)] === 0) i++;
    if (i < near) continue;
    if (i === n) break;
    if (shy >= 0 && shy < i) shy = t.indexOf("\u00ad", i);
    if (far >= 0 && far < i) { HIDDEN_WIDE_RE.lastIndex = i; far = HIDDEN_WIDE_RE.test(t) ? HIDDEN_WIDE_RE.lastIndex - 1 : -1; }
    if (shy < 0 && far < 0) break;
    i = shy < 0 || (far >= 0 && far < shy) ? far : shy;
  }
  return from === 0 ? t : out + t.slice(from);
}
// TAG_AT_RE's replace, read by a loop over the text's "@"s. A tag of the pattern holds no "<" or ">" inside, so
// the tag that ends at a ">" starts at the "<" nearest before it and the tag that starts at a "<" ends at the
// ">" nearest after it, 86 characters away at most (TAG_AT_FAR); tagAt reads whether what stands between is
// the pattern's comment or its tag. The pattern, read from the left, takes the tags that end at an "@" (the
// last four of a longer chain) and the first four that start after one, and never the same tag twice: so for
// each "@" in turn, up to four tags back from it (none before the end of what the "@" before it took) and up
// to four on from it. An "@" with no ">" before it and no "<" after it costs two characters read, and the next
// "@" is looked for by hand over TAG_AT_NEAR characters before a search is made for it.
const TAG_AT_FAR = 86, TAG_AT_NEAR = 4;
function tagAt(t, i, e, at) {
  const n = e - i - 1;
  let c = t.charCodeAt(i + 1);
  if (c === 33) return n >= 5 && n <= 85 && t.charCodeAt(i + 2) === 45 && t.charCodeAt(i + 3) === 45 && t.charCodeAt(e - 2) === 45 && t.charCodeAt(e - 1) === 45;
  if (at) return false;
  let m = n;
  if (c === 47) { c = t.charCodeAt(i + 2); m--; }
  c |= 32;
  return m >= 1 && m <= 81 && c >= 97 && c <= 122;
}
// The start of the pattern's tag that ends at the ">" at `e`, no earlier than `low`; or -1.
function tagStart(t, e, low) {
  const stop = e - TAG_AT_FAR > low ? e - TAG_AT_FAR : low;
  let i = e - 1, at = false, c = 0;
  for (; i >= stop; i--) { c = t.charCodeAt(i); if (c === 60 || c === 62) break; if (c === 64) at = true; }
  return i >= stop && c === 60 && tagAt(t, i, e, at) ? i : -1;
}
// The end (its ">") of the pattern's tag that starts at the "<" at `i`; or -1.
function tagEnd(t, i) {
  const last = t.length - 1, stop = i + TAG_AT_FAR < last ? i + TAG_AT_FAR : last;
  let e = i + 1, at = false, c = 0;
  for (; e <= stop; e++) { c = t.charCodeAt(e); if (c === 60 || c === 62) break; if (c === 64) at = true; }
  return e <= stop && c === 62 && tagAt(t, i, e, at) ? e : -1;
}
function untagged(t) {
  const n = t.length;
  let out = "", from = 0;
  for (let at = t.indexOf("@"); at >= 0;) {
    if (at >= from) { // else inside a comment that went
      if (at > from && t.charCodeAt(at - 1) === 62) {
        let a = at;
        for (let k = 0; k < 4 && a > from && t.charCodeAt(a - 1) === 62; k++) { const start = tagStart(t, a - 1, from); if (start < 0) break; a = start; }
        if (a < at) { out += t.slice(from, a); from = at; }
      }
      if (t.charCodeAt(at + 1) === 60) {
        let b = at + 1;
        for (let k = 0; k < 4 && t.charCodeAt(b) === 60; k++) { const end = tagEnd(t, b); if (end < 0) break; b = end + 1; }
        if (b > at + 1) { out += t.slice(from, at + 1); from = b; }
      }
    }
    let q = at + 1;
    const near = q + TAG_AT_NEAR < n ? q + TAG_AT_NEAR : n;
    while (q < near && t.charCodeAt(q) !== 64) q++;
    at = q < near ? q : t.indexOf("@", q);
  }
  return from === 0 ? t : out + t.slice(from);
}
// Around an "@" every character that shows nothing and every inline tag goes,
// digits or not. Each stretch of the text is read once, whatever its "@"s.
const NOTHING_RE = /[\p{Default_Ignorable_Code_Point}\u2800]+/gu;
const INLINE_TAG_RE = /<(?:!--(?:[^-]|-(?!->)){0,200}--|\/?(?:wbr|b|i|u|em|strong|span|font|small|mark|code)(?:\s[^<>@]{0,300})?\/?)>/gi;
// A dot as East Asian text writes it, which a browser reads as the dot of a host name.
const WIDE_DOT_RE = /[\u3002\uff61\u2024]/g;
const AT_BEFORE = 1200, AT_AFTER = 800, AT_NEAR = 8, AT_DENSE = 256;
// NOTHING_RE and WIDE_DOT_RE match nothing inside Latin-1 but U+00AD, and INLINE_TAG_RE nothing without a "<":
// a text with none of these is its own result, and a stretch that no pattern changed is not written again.
function bareAddresses(s, tags = true) {
  const lt = tags && s.indexOf("<") >= 0, past = s.indexOf("\u00ad") >= 0 || PAST_LATIN_RE.test(s);
  if (!lt && !past) return s;
  let out = "", from = 0, kept = 0;
  for (let at = s.indexOf("@"); at >= 0;) {
    const a = Math.max(from, at - AT_BEFORE);
    let b = Math.min(s.length, at + AT_AFTER), next = s.indexOf("@", at + 1), near = 0, base = at;
    // Each "@" within reach moves the stretch's end past itself. After AT_NEAR of them inside AT_DENSE
    // characters the last one within reach is found by one search from the far side, which takes all between
    // as they would have been taken.
    while (next >= 0 && next - AT_BEFORE <= b) {
      if (++near > AT_NEAR) { if (next - base < AT_DENSE) next = s.lastIndexOf("@", b + AT_BEFORE); near = 0; base = next; }
      b = Math.min(s.length, next + AT_AFTER); next = s.indexOf("@", next + 1);
    }
    const part = s.slice(a, b);
    let read = lt ? part.replace(INLINE_TAG_RE, "") : part;
    if (past) read = read.replace(NOTHING_RE, "").replace(WIDE_DOT_RE, ".");
    if (read !== part) { out += s.slice(kept, a) + read; kept = b; }
    from = b; at = next;
  }
  return kept === 0 ? s : out + s.slice(kept);
}
// Whether an "@" may stand beside what hides it: a "<", a character that shows nothing, a dot of East Asian
// text. The two inside Latin-1 are "<" and U+00AD, so a text with neither and nothing past Latin-1 is settled
// by one call (HIDES_ANY_RE). From the first such character on, a "<" settles it by a search, and the ones past
// Latin-1 are read once, as the set's two halves.
const HIDES_ANY_RE = /[<\u00ad]|[^\u0000-\u00ff]/g;
const HIDES_PAST_RE = /[\u2800\u3002\uff61\u2024]|\p{Default_Ignorable_Code_Point}/gu;
function hides(t) {
  HIDES_ANY_RE.lastIndex = 0;
  if (!HIDES_ANY_RE.test(t)) return false;
  const first = HIDES_ANY_RE.lastIndex - 1;
  if (t.charCodeAt(first) <= 0xff || t.indexOf("<", first) >= 0) return true;
  HIDES_PAST_RE.lastIndex = first;
  return HIDES_PAST_RE.test(t);
}
// What is no string (no caller passes one) is read by the statements this reading had before its shortcuts,
// as they stood: they return or throw for it as they did.
const HIDES_RE = /[\p{Default_Ignorable_Code_Point}\u2800\u3002\uff61\u2024<]/u;
function bareOther(s, tags) {
  let out = "", from = 0;
  for (let at = s.indexOf("@"); at >= 0;) {
    const a = Math.max(from, at - AT_BEFORE);
    let b = Math.min(s.length, at + AT_AFTER), next = s.indexOf("@", at + 1);
    while (next >= 0 && next - AT_BEFORE <= b) { b = Math.min(s.length, next + AT_AFTER); next = s.indexOf("@", next + 1); }
    out += s.slice(from, a) + (tags ? s.slice(a, b).replace(INLINE_TAG_RE, "") : s.slice(a, b)).replace(NOTHING_RE, "").replace(WIDE_DOT_RE, ".");
    from = b; at = next;
  }
  return out + s.slice(from);
}
function unhiddenOther(s, tags) {
  let t = s;
  if (HIDDEN_RE.test(s)) {
    for (let i = 0; i < UNHIDE_ROUNDS; i++) {
      t = s;
      if (t.indexOf("%") >= 0) t = t.replace(WIDE_ESCAPE_RE, (m) => { try { return decodeURIComponent(m); } catch { return m; } }).replace(ESCAPE_RE, (_, h) => String.fromCharCode(parseInt(h, 16)));
      if (t.indexOf("&") >= 0) t = decodeEntities(t);
      if (/\\|%u/.test(t)) t = t.replace(TEXT_ESCAPE_RE, (_, h, g) => String.fromCharCode(parseInt(h || g, 16)));
      if (t.indexOf("=40") >= 0) t = t.replace(MAIL_ESCAPE_RE, "@");
      t = t.replace(WIDE_RE, (c) => { const n = c.charCodeAt(0); return n === 0xfe52 ? "." : n === 0xfe6b ? "@" : String.fromCharCode(n - 0xfee0); }).replace(UNSEEN_RE, "");
      if (tags && t.indexOf("<") >= 0 && t.indexOf("@") >= 0) t = t.replace(TAG_AT_RE, "");
      if (t === s) break;
      s = t;
    }
    t = s;
  }
  return t.indexOf("@") >= 0 && HIDES_RE.test(t) ? bareOther(t, tags) : t;
}
export function unhidden(s, { tags = true } = {}) {
  if (typeof s !== "string") return unhiddenOther(s, tags);
  // A short value of letters, digits and plain marks (no & % \ = < @, nothing past ASCII) is read as it is.
  if (s.length <= 8) {
    let i = 0;
    for (; i < s.length; i++) { const c = s.charCodeAt(i); if (c > 126 || c === 38 || c === 37 || c === 92 || c === 61 || c === 60 || c === 64) break; }
    if (i === s.length) return s;
  }
  const t = decoded(s, tags);
  return t.indexOf("@") >= 0 && hides(t) ? bareAddresses(t, tags) : t;
}
const unhiddenFrom = (t, tags) => (t.indexOf("@") >= 0 && hides(t) ? bareAddresses(t, tags) : t);
// The values of an answer are read twice, for its text (tags by an "@" dropped) and for its lead rows (kept).
// The rounds of one reading are those of the other until one of them drops a tag beside an "@", so the first
// reading keeps, in the order met, each value its rounds changed (up to READS_MAX), and the second takes it
// from there when it comes to the same value next: the text the rounds ended at, or, where a tag went, the
// text as it stood before the first one did and the round to go on from with the tags kept (plainRead).
const READS_MAX = 16384;
const readsKept = () => ({ raw: null, out: null, from: null, at: 0, tagAt: false, changed: false, plain: null, plainFrom: 0, missed: 0 });
const plainRead = (text, from) => (from < UNHIDE_ROUNDS ? rounds(text, false, null, from) : text);
// Whether `v` is the value kept next. Two long values of one length that differ are compared only where their
// first, middle and last characters agree, and READS_MISSES such comparisons end the keeping for the scan.
const READS_PROBE = 256, READS_MISSES = 8;
function keptNext(v, reads) {
  const r = reads.raw[reads.at], n = v.length;
  if (n !== r.length) return false;
  if (n <= READS_PROBE) return v === r;
  if (v.charCodeAt(0) !== r.charCodeAt(0) || v.charCodeAt(n >> 1) !== r.charCodeAt(n >> 1) || v.charCodeAt(n - 1) !== r.charCodeAt(n - 1)) return false;
  if (v === r) return true;
  if (++reads.missed >= READS_MISSES) reads.raw = null;
  return false;
}
function unhiddenKept(s, reads) {
  reads.tagAt = reads.changed = false;
  const d = decoded(s, true, reads);
  if (reads.changed) {
    if (reads.raw === null) { reads.raw = []; reads.out = []; reads.from = []; }
    if (reads.raw.length < READS_MAX) { reads.raw.push(s); reads.out.push(reads.tagAt ? reads.plain : d); reads.from.push(reads.tagAt ? reads.plainFrom : UNHIDE_ROUNDS); }
    reads.plain = null;
  }
  return unhiddenFrom(d, true);
}
// An answer that is one string, read for both passes (the patterns with tags by an "@" dropped, the lead rows
// with them kept). The first reading serves the second: as it is where no tag went (and what was read around
// its "@"s too, where it holds no "<" for the two to differ by), and from the round the first tag went in
// where one did (plainRead).
const bodyMet = { tagAt: false, changed: false, plain: null, plainFrom: 0 };
function bodyRead(s) {
  bodyMet.tagAt = false;
  const read = decoded(s, true, bodyMet), bare = read.indexOf("@") >= 0 && hides(read);
  const r = { raw: s, read, bare, text: bare ? bareAddresses(read, true) : read, tagAt: bodyMet.tagAt, plain: bodyMet.plain, from: bodyMet.plainFrom };
  bodyMet.plain = null;
  return r;
}
const bodyText = (r) => r.text;
function bodyPlain(r) {
  if (r.tagAt) return unhiddenFrom(plainRead(r.plain, r.from), false);
  if (!r.bare) return r.read;
  return r.read.indexOf("<") < 0 ? r.text : bareAddresses(r.read, false);
}
function decoded(s, tags = true, met = null) {
  if (!(s.length > HIDDEN_SPLIT || s.charCodeAt(0) > 255 ? HIDDEN_LOW_RE.test(s) || HIDDEN_PAST_RE.test(s) : HIDDEN_RE.test(s))) return s;
  return rounds(s, tags, met, 0);
}
function rounds(s, tags, met, from) {
  for (let i = from; i < UNHIDE_ROUNDS; i++) {
    let t = s, settled = false;
    const percent = t.indexOf("%") >= 0;
    if (percent) {
      escapes.risk = escapes.wide = escapes.u = false;
      t = percentDecoded(t);
      settled = !escapes.risk && !escapes.wide;
    }
    const escaped = t, entity = t.indexOf("&") >= 0;
    if (entity) t = decodeEntities(t);
    // A "%u" needs a "%": an entity may have written one (asked only when one was written), or the text had
    // one, and then the escapes step has said whether a "%u" may stand in what it left (`escapes.u`).
    if (t.indexOf("\\") >= 0 || ((entity && t !== escaped) || (percent && escapes.u)) && t.indexOf("%u") >= 0) t = t.replace(TEXT_ESCAPE_RE, (_, h, g) => String.fromCharCode(parseInt(h || g, 16)));
    if (t.indexOf("=40") >= 0) t = t.replace(MAIL_ESCAPE_RE, "@");
    t = unwidened(t);
    const tagged = t;
    if (tags && t.indexOf("<") >= 0 && t.indexOf("@") >= 0) {
      t = untagged(t);
      // The first tag to go: up to here the reading that keeps such tags is this one. It ends in this round
      // where this one would have with the tags in place, and goes on from the round after where not.
      if (met !== null && !met.tagAt && t !== tagged) {
        met.tagAt = true; met.plain = tagged;
        met.plainFrom = tagged === s || (settled && !wide.met && tagged === escaped) ? UNHIDE_ROUNDS : i + 1;
      }
    }
    if (t === s) break;
    if (met !== null) met.changed = true;
    // Tags alone went. The steps before the tags read no "<", ">" or "@" and take each the same for what stands
    // beside their match, and every tag that went left an "@" where a "<" or a ">" stood: they find in the
    // text without those tags what they found with them, nothing to change, in this round and each one after.
    // So the rounds left are the tags' step alone, as many as there would have been.
    if (i + 1 < UNHIDE_ROUNDS && t !== tagged && !wide.met && tagged === s) {
      for (s = t; ++i < UNHIDE_ROUNDS && s.indexOf("<") >= 0; s = t) { t = untagged(s); if (t === s) break; }
      break;
    }
    s = t;
    // The next round would change nothing, so it is not run. With no wide escape in the text and no "%" or hex
    // digit written, no percent escape stands in what the escapes step left (each would lie whole in a stretch
    // it kept, where it was read already); and the steps after it left that as it was, as they would again.
    if (settled && !wide.met && t === escaped) break;
  }
  return s;
}
// A product or order code holding a job's initials (VP-2231, ABC-VP-22, CPO-118) names no job. In any field it is
// one word of capitals and figures, two to six of them figures, whose only job words are initials. Under a code's
// own key (sku, item_code) it may also be spaced or in small letters, and needs one figure, or a part that is no
// job's word (VP-BLU-XL), or be the initials alone (VP). "VP Sales" and "VP-Sales" stay jobs wherever they stand.
const INITIALS_RE = /^(?:ceo|cfo|cto|coo|cmo|cio|ciso|cro|cpo|vp|svp|evp|avp|rep)$/i;
const CODE_RE = /^[A-Z0-9]+(?:[-_/.#][A-Z0-9]+)*$/, KEYED_CODE_RE = /^[A-Za-z0-9]+(?:[-_/.# ][A-Za-z0-9]+){0,5}$/;
const CODE_KEY_RE = /^(?:(?:product|item|order|line|lineitem|variant|parent|merchant|seller|vendor|master)?skus?(?:code|id|no|number)?|(?:product|item|part|model|stock|style|variant|catalog|article)(?:code|number|no|ref)|mpn|asin|partno)$/;
const joinedKey = (k) => keyCore(k).toLowerCase().replace(/[ _-]/g, "");
const BARE_INITIALS_RE = /^[A-Za-z]{2,4}$/;
function codeValue(x, keyed = false) {
  if (x.length > 40 || !(keyed ? KEYED_CODE_RE : CODE_RE).test(x)) return false;
  let figures = 0, other = false, all = true;
  for (const part of x.match(/[A-Za-z]+|[0-9]+/g)) {
    if (part.charCodeAt(0) < 58) { figures += part.length; continue; }
    if (INITIALS_RE.test(part)) continue;
    if (JOB_VALUE_RE.test(part)) return false;
    other = true;
    if (!TITLE_WORD_RE.test(part)) all = false;
  }
  if (figures > 6 || (other && all)) return false;
  // Under a code's own key a job's initials standing alone ("VP", "CPO") are a code as well: an order's SKU.
  return keyed ? figures > 0 || (other ? x.indexOf(" ") < 0 && x === x.toUpperCase() : BARE_INITIALS_RE.test(x)) : figures > 1;
}
// Whether a value holds a job word of its own, its codes set aside. `core`: its letters core; `value`: the
// whole of it, the figures at its ends too; `key`: the key or heading it stands under, or `holder`, the key of the
// list or the record it is an item or the name of. Under a job's own key
// (role, job_title; a bare "title" may be a product's) a value holding a job word is a job, figures or not.
function jobWord(core, value, key = null, holder = null) {
  if (!JOB_VALUE_RE.test(core)) return false;
  const v = normValue(value).trim();
  if (key != null && key.length <= KEY_MEMO_LEN && CODE_KEY_RE.test(joinedKey(key)) && codeValue(v, true)) return false;
  if (!/[0-9]/.test(v) || (key != null && key.length <= KEY_MEMO_LEN && !/^title$/i.test(keyCore(key)) && roleKey(ROLE_JOB_KEY_RE, key) && !thingTitle(key))) return true;
  return (holder !== null && postKey(holder)) || JOB_VALUE_RE.test(v.split(" ").filter((w) => !codeValue(w)).join(" "));
}
// A code with no run of three figures ("VP-22", "CEO-01", "VP-BLU") may be a job's level as well as a product's code:
// beside a name and a contact it is a weak match, unless the name stands under a product's or a place's key.
const codedJob = (value) => !/[0-9]{3}/.test(value);
// A longer code ("CEO-001", "VP-2231") is the same weak match unless its key says it numbers a thing (sku, ref,
// order_no, product_title): a seller does not turn a title into a code by adding figures to it. `key`: the key or
// heading the code stands under, else the key of the list that holds it; with none, the code is read as a job's.
const CODE_WORDS = new Set("id ids uid ref refs reference no nr num number code codes key sku skus order invoice po serial batch lot part model item product variant mpn asin".split(" "));
const thingCodeKey = (k) => k != null && k.length <= KEY_MEMO_LEN && (CODE_KEY_RE.test(joinedKey(k)) || thingTitle(k) || itemKey(k) || keyWords(k).some((w) => CODE_WORDS.has(w)));
const ITEM_KEY_RE = /(?:product|item|goods|part|model|article|material|variant|brand|category|description)s?(?:[ _-]?(?:name|title))?$/i;
const itemKey = (k) => k.length <= KEY_MEMO_LEN && (ITEM_KEY_RE.test(k) || AD_PLACE_RE.test(joinedKey(k)));
// A key or heading that holds people's jobs and no product's code: role, roles, job_title. (An order has positions too.)
const POST_KEY_RE = /(?:job[ _-]?title|role|designation)s?$/i;
const postKey = (k) => k.length <= KEY_MEMO_LEN && POST_KEY_RE.test(keyCore(k)) && roleKey(ROLE_JOB_KEY_RE, keyCore(k).replace(/s$/i, ""));
// A profession that advertises to the public under its holder's own name (an attorney, a realtor, a dentist, a
// plumber) is no lead's job: a directory of such professionals with their office phones is delivered in every
// layout (owner decision, 2026-12-19). A rank beside the profession places its holder inside a company, and so does
// an officer's word; a job held mostly as an employee (a nurse, an accountant, a bookkeeper) stays a lead's. A
// person's own address, a direct line or a lead among them still withholds the answer.
const PUBLIC_PRACTICE_RE = /(?:^|[^a-z])(?:attorney|lawyer|solicitor|notary|realtor|(?:real estate|insurance|travel|letting|estate) (?:agent|broker)|mortgage broker|dentist|doctor|physician|surgeon|pharmacist|therapist|psychologist|veterinarian|nurse|accountant|bookkeeper|electrician|plumber|contractor|mechanic|carpenter|photographer|tutor)(?:$|[^a-z])/i;
const COMPANY_RANK_RE = /(?:^|[^a-z])(?:senior|junior|sr|jr|staff|lead|head|chief|manager|director|supervisor|coordinator|corporate)(?:$|[^a-z])/i;
const OFFICER_WORD_RE = /(?:^|[^a-z])(?:ceo|cfo|cto|coo|cmo|cio|founder|co-?founder|owner|president|vp|svp|evp|partner|executive|officer|sales|recruiter)(?:$|[^a-z])/i;
const EMPLOYED_RE = /(?:^|[^a-z])(?:nurse|accountant|bookkeeper)(?:$|[^a-z])/i;
const listedPractice = (job) => PUBLIC_PRACTICE_RE.test(job) && !COMPANY_RANK_RE.test(job) && !OFFICER_WORD_RE.test(job) && !EMPLOYED_RE.test(job);
// A record's job value: a job word in a value of at most 80 characters once
// padding is dropped (a page or product title longer than that is not a job).
// Under a job's own key (job_title, role, designation) a longer value is a
// job with words added after it: its first 80 characters are read, cut back
// to a whole word, and a lead row that rests on one is weak. Under any other
// key (a bare "title", a description) a long value stays unread.
const jobHead = (core, key) => {
  if (key == null || !postKey(key)) return null;
  const head = core.slice(0, 80), end = head.lastIndexOf(" ");
  return end < 0 ? null : head.slice(0, end);
};
const jobValue = (x, key = null) => {
  let core = lettersCore(normValue(x));
  if (core.length > 80 && (core = jobHead(core, key)) === null) return false;
  return jobWord(core, x, key) || (JOB_VALUE_RE.test(core) && codedJob(normValue(x))) || (JOB_SCRIPT_RE.test(core) && UNCASED_JOB_RE.test(core));
};

// A person's contact channel in a piece of text, found by one forward pass
// with no regular expression: a phone number (a run of digits and phone
// punctuation holding 7 to 15 digits) or an address that is not a role
// inbox. Each character is read at most twice (an address's local part is
// read back from its "@" at most 64 characters, and never past the previous
// "@"), so the cost is the text's length.
const isLocalC = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 95 || c === 37 || c === 43 || c === 45;
const isDomainC = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46;
const isPhoneC = (c) => (c >= 48 && c <= 57) || c === 32 || c === 40 || c === 41 || c === 46 || c === 45 || c === 47 || c === 43;
// EMAIL_RE finds nothing unless some "@" has a local part's character before it and, after it, one label
// (1 to 63 letters, digits or hyphens: the whole run, since a dot has to follow) and a dot with a label's
// character behind it; and a match holds one "@", at most 64 characters past its start. So the pattern has no
// match that starts more than 64 characters before the first such "@": where it can be read from, or -1 when
// the text has none. ADDRESS_AT_RE finds that "@" (with the character before it): it goes on only at an "@"
// and reads a label once. A text under ADDRESS_MIN characters is read from its first "@".
const ADDRESS_AT_RE = /[A-Za-z0-9._%+-]@[A-Za-z0-9-]{1,63}?\.[A-Za-z0-9-]/g;
const ADDRESS_MIN = 512, ADDRESS_AT_MAX = 66; // an "@", a label of 63 at most, a dot, one character
function addressFrom(s) {
  const at = s.indexOf("@");
  if (at < 0) return -1;
  if (s.length < ADDRESS_MIN) return at > 64 ? at - 64 : 0;
  ADDRESS_AT_RE.lastIndex = at > 0 ? at - 1 : 0;
  if (!ADDRESS_AT_RE.test(s)) return -1;
  const from = ADDRESS_AT_RE.lastIndex - ADDRESS_AT_MAX - 64;
  return from > 0 ? from : 0;
}
function contactIn(s) {
  let digits = 0, runLen = 0;
  let found = null;
  for (let i = 0; i <= s.length; i++) {
    const c = i < s.length ? s.charCodeAt(i) : -1;
    if (c >= 0 && isPhoneC(c)) { if (c !== 32) runLen++; if (c >= 48 && c <= 57) digits++; }
    else {
      if (digits >= 7 && digits <= 15 && runLen <= 40) return { kind: "phone" };
      digits = 0; runLen = 0;
    }
    if (c === 64 && !found) {
      let a = i - 1;
      while (a >= 0 && i - a <= 65 && isLocalC(s.charCodeAt(a))) a--;
      const localStart = a + 1;
      if (localStart < i && i - localStart <= 64 && !(a >= 0 && isLocalC(s.charCodeAt(a)))) {
        let b = i + 1, dot = false;
        while (b < s.length && b - i <= 253 && isDomainC(s.charCodeAt(b))) { if (s.charCodeAt(b) === 46 && b > i + 1 && b + 1 < s.length && isDomainC(s.charCodeAt(b + 1))) dot = true; b++; }
        const local = s.slice(localStart, i).toLowerCase();
        if (dot && /^[a-z0-9]/.test(local) && !GENERIC.has(local.split("+")[0].split(/[._-]/)[0])) found = { kind: "email", local: local.split("+")[0], address: s.slice(localStart, b) };
      }
    }
  }
  return found;
}
// A phone typeset with other marks than the pass above reads: a Unicode dash,
// space, bullet or middle dot between its groups, or other digits than ASCII's.
// Salaries, years, sizes and thousands are typeset so too ("120000\u2013150000",
// "501\u20131000", "383\u00a0285\u00a0000"), so figures are a phone only by a shape that
// no amount has (a country code, a trunk zero, a bracketed area code, 3-3-4 or
// a mobile's own groups), or where the field's key says phone. A label's word
// does not decide: "Phone: 383" also counts orders taken by phone.
const TYPESET_RE = /[\u00a0\u00ad\u00b7]|[\u0660-\u0669\u06f0-\u06f9\u2000-\u200d\u2010-\u2015\u2022\u202f\u205f\u2043\u2060\u2212\u223c\u3000\u30fb\ufe58\ufe63\uff08-\uff19]/;
const TYPESET_DROP_RE = /[\u00ad\u200b-\u200d\u2060]/g;
const TYPESET_DIGIT_RE = /[\u0660-\u0669\u06f0-\u06f9]/g;
const TYPESET_WIDE_RE = /[\uff08-\uff19]/g;
const TYPESET_SPACE_RE = /[\u00a0\u2000-\u200a\u202f\u205f\u3000\u2010\u2011\ufe63]/g;
const TYPESET_DASH_RE = /[\u00b7\u2012-\u2015\u2022\u2043\u2212\u223c\u30fb\ufe58]/g;
// A space or hyphen form reads as a space, any other mark as "-".
const plainMarks = (s) => s.replace(TYPESET_DROP_RE, "").replace(TYPESET_DIGIT_RE, (c) => String(c.charCodeAt(0) & 15))
  .replace(TYPESET_WIDE_RE, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(TYPESET_SPACE_RE, " ").replace(TYPESET_DASH_RE, "-").trim();
// A label is all the text before the figures ("Tel 612", "Cell: 612"), so a
// phrase that starts with one ("Mobile revenue: 383") is none.
const PHONE_WORD = "(?:tel|telephone|telefon[oe]?|(?:cell)?phone|mobile|mobil|movil|mob|cell|ph|fax|contact|whatsapp)";
const PHONE_SORT = "(?:work|home|office|direct|personal|main|business|private)";
const PHONE_LABEL = `(?:${PHONE_SORT}[ -])?${PHONE_WORD}(?: ?[ /&-] ?${PHONE_WORD}){0,2}(?:[. ]{1,2}(?:no|nr|number))?|direct (?:line|dial)`;
const LABEL_START_RE = new RegExp(`^(?:${PHONE_LABEL})[.:#]{0,2} ?(?=[+(\\d])`, "i");
// A key names a phone when every word of it does or qualifies one ("workPhone",
// "phone1", "contact_number"; not "mobile_users").
const PHONE_KEY_WORDS = new Set(["phone", "phones", "tel", "telephone", "telephones", "telefon", "telefono", "telefone", "mobile", "mobiles", "cellphone", "whatsapp"]);
const PHONE_KEY_OTHERS = new Set(["work", "home", "direct", "personal", "contact", "primary", "secondary", "private", "international", "intl", "national", "formatted", "e", "line", "cell", "number", "numbers", "no", "nr", "num", ""]);
const noAccents = (x) => (/[^\x00-\x7f]/.test(x) ? x.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : x);
function phoneKey(k) {
  if (k.length > 40) return false;
  // The words of the key with its format characters and accents dropped: the key's own where it has
  // neither (kept by keyWords), and read apart where it has, so the words kept for the key's next reader stay.
  const y = noAccents(normKey(k));
  const words = (y === k ? keyWords(k) : wordsOf(y.replace(/\p{Cf}/gu, ""))).map((w) => w.toLowerCase().replace(/\d{1,3}$/, ""));
  if (!words.every((w) => PHONE_KEY_WORDS.has(w) || PHONE_KEY_OTHERS.has(w))) return false;
  return words.some((w) => PHONE_KEY_WORDS.has(w)) || ((words.includes("contact") || words.includes("cell")) && words.some((w) => /^num/.test(w)));
}
// A cell ending in an open bracket's area code ("(415", "+44 (0"): the
// bracket's close parts cells. A year or a footnote's mark is not one.
const AREA_RE = /\((?:0\d{0,4}|\d{2,3})$/;
// Groups that are all round tens ("650 420 1150") are a size as often as a phone.
const tens = (gs) => (gs.every((x) => x % 10 === 0) ? "weak" : "strong");
// Groups that are all years ("2024 2023").
const YEARS_RE = /^(?:\d{1,3} )?(?:(?:19|20)\d{2}[ .-]?)+$/;
const NATIONAL_PHONE_RE = /(?:^|[^\d.-])(?:\+?1[-. ]{1,2})?([2-9]\d{2})([-. ]{1,2})([2-9]\d{2})([-. ])(\d{4})(?![\d-])/;
const COUNTRY_PHONE_RE = /(?:\+|^00)(7|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58]|(?:2[1-69]|3[578]|42|5[09]|6[789]|8[0578]|9[679])\d)((?:[-. ]{1,2}\d{1,6}){1,7})(?![\d-])/;
// The country codes whose numbers are written in groups of three, with the
// digits those numbers start with; after any other code such groups are a
// signed amount ("+383 285 123").
const BY_THREES = /^(?:34 [6-9]|351 [29]|48 [4-8]|420 [2-7]|421 9|61 4|27 [1-8]|64 2)/;
const LOCAL_PHONE_RE = /^(?:0\d(?:[-. ]\d{2}){4}|0\d{1,4}[-. ]\d{3,4}[-. ]\d{4,5}|0\d{2,4} \d{5,6}|1[3-9]\d \d{4} \d{4})(?: ?(?:ext|x)\.? ?\d{1,5}| ?\((?:mobile|cell|work|home|office|direct))?$/i;
const digitCount = (x) => x.replace(/\D/g, "").length;
// Figures grouped in threes to their end: an amount's own shape.
const THREES_RE = /^\D*\d{1,3}(?:[ .]\d{3})+\D*$/;
// What typeset figures are: "strong" (a phone), "weak" (a phone or an amount:
// the answer is withheld and the seller never barred for it) or null.
function typesetPhone(s, { keyed = false, area = null } = {}) {
  const t = plainMarks(s);
  if (keyed) return contactIn(t)?.kind === "phone" ? "strong" : null;
  return phoneShape(t.replace(LABEL_START_RE, ""), area);
}
const typeset = (w) => (w ? { kind: "phone", typeset: true, soft: w === "weak" } : null);
function phoneShape(t, area) {
  if (area) {
    const whole = `${plainMarks(area).replace("(", "")} ${t}`, n = digitCount(whole);
    return n >= 9 && n <= 15 && /^[\d\s.-]+$/.test(t) && !THREES_RE.test(t) && !YEARS_RE.test(t) ? tens(t.trim().split(/[-. ]+/)) : null;
  }
  const n = NATIONAL_PHONE_RE.exec(t);
  // Three rising round figures parted by dashes ("350\u2013475\u20131200") are a scale.
  if (n && !(n[2] === "-" && n[4] === "-" && [n[1], n[3], n[5]].every((x) => x % 5 === 0) && +n[1] < +n[3] && +n[3] < +n[5])) {
    return tens([n[1], n[3], n[5]]);
  }
  const m = COUNTRY_PHONE_RE.exec(t);
  if (m) {
    const rest = m[2].trim(), d = digitCount(m[1] + rest);
    const threes = /^\d{3}(?:[-. ]+\d{3})*$/.test(rest);
    // A point after spaces is a decimal's ("+45 230 500.25").
    if (d >= 9 && d <= 15 && !(rest.includes(".") && rest.includes(" ")) && (!threes || (BY_THREES.test(`${m[1]} ${rest}`) && !/000 000$/.test(rest)))) return "strong";
  }
  if (t.length > 40 || !LOCAL_PHONE_RE.test(t) || YEARS_RE.test(t)) return null;
  return t[0] === "0" ? "strong" : tens(t.split(/[-. ]+/).slice(0, 3));
}
// Whether an address's local part is the named person's own: it holds the
// person's last name (jane.doe@, jdoe@, doe.j@). A first name alone is not
// enough (a business is often named for a word: sunny@ for Sunny Side).
function localNamesPerson(local, words) {
  if (!local || words.length < 2) return false;
  const last = words[words.length - 1].toLowerCase();
  return last.length >= 3 && local.includes(last);
}
// ---------------------------------------------------------------------------
// A lead record, wherever it sits. A person's data is a person identifier
// beside a channel to reach that person: a name and a phone or address, with
// a job, or with an address that is the person's own. Lead lists carry it in
// many shapes (one record, a CSV line, an array of values, a record keyed by
// the person's name, a record split over sibling nodes, a name split over
// first and last columns), and every shape puts the pieces near each other
// in the answer's own order. So the answer is read as one stream of atoms in
// document order: every key, every scalar value, and every cell of a value
// that holds delimited text (lines, tabs, commas, semicolons, pipes, a
// spaced dash). An atom is classified once as a name (two or three
// capitalized words with no company, department or job word, or "Last,
// First", or two single capitalized words at most two atoms apart, a first
// and a last column), a job (a job word), or a contact (a phone, or an
// address that is not a role inbox). A key is read only as a name (a list
// keyed by the person). A value under a business key (office_phone,
// main_line, company_email) is never a person's contact. When a name, a job
// and a contact all stand within LEAD_WINDOW atoms of each other, or a name
// and an address whose local part carries that name do, the answer holds a
// lead record. An echo: the router sent both the name and the job (or the
// address). Separately, a record naming a person under a name key beside a
// job under a job key, with no contact, is the weak person_role_record.
export const LEAD_WINDOW = 8;
// Distinct mailboxes, each in its owner's name ("Jane Doe <jdoe@acme.example>"), that make an answer a list of them.
export const MAILBOX_LIST_MIN = 3;
// The work units one name kept past the window costs each time an address that holds its last name is read against it.
const OLDER_NAME_UNITS = 2;
// Whether the value of a bare "title" key is a job and nothing else: every
// word of it is a job word, a rank, a field or a joining word ("Senior Director
// of Product Marketing"). Any other value may be a headline or a product
// ("CEO Resigns", "Video Editor").
const TITLE_WORD_RE = /^(?:senior|sr|junior|jr|deputy|acting|interim|vice|managing|general|regional|global|national|group|staff|principal|head|founding|sales|marketing|engineering|product|operations|finance|financial|people|growth|legal|technology|technical|strategy|hr|it|information|executive|operating|revenue|security|data|software|business|development|project|program|account|customer|success|human|resources|of|and|&|[iv]{1,3})$/i;
// A title key whose other words name a thing: the title is the thing's.
const THING_WORDS = new Set(("post issue article page video book blog news story event ticket task pr pull request paper talk song track album movie film episode podcast "
  + "product item document doc thread topic question course lesson project report chapter commit patch bug listing site website meta seo og section slide session release feature card note message entry").split(" "));
const thingTitle = (k) => {
  if (k.length < 6 || k.length > 80) return false;
  const w = keyWords(k).filter(Boolean);
  return w.length > 1 && w[w.length - 1] === "title" && w.slice(0, -1).every((x) => THING_WORDS.has(x));
};
const plainJob = (x) => x.split(" ").every((y) => TITLE_WORD_RE.test(y.replace(/[.,]$/, "")) || JOB_VALUE_RE.test(y));
const PLAIN_NAME_KEY_RE = /^(?:(?:full|display|contact|person|employee|lead)?[_ -]?name|person|contact|lead|employee|member|staff)$/i;
// A key naming who wrote or holds a thing: a "title" beside it is the thing's.
const BYLINE_WORDS = new Set("author from by byline committer contributor creator maintainer editor writer user assignee reporter poster speaker presenter submitter reviewer interviewee guest".split(" ").flatMap((w) => [w, `${w}s`]));
const bylineKey = (k) => (ONE_WORD_KEY_RE.test(k) ? BYLINE_WORDS.has(k) : keyWords(k).some((w) => BYLINE_WORDS.has(w)));
// The fixed work units one atom costs beside its length.
const ATOM_UNITS = 48;
// The fixed work units one node of the walk costs.
const NODE_UNITS = 24;
const CELL_SPLIT = new Set([9, 44, 59, 124]);
// A line break in a value's cells: the cells after it are a group of their
// own. A sentence's end: the line holding it reads as prose.
const LINE = Symbol("line");
const SENTENCE = Symbol("sentence");
const TAG_OPEN = /^<\/?[a-z][a-z0-9:-]{0,40}(?:[\s/>]|$)/i;
// An address written inside a tag (a mailto link, an attribute): after a quote,
// a colon, an equals sign or a space, with a lettered top level. A file name at
// a pixel density ("logo@2x.png") is not one.
const TAG_ADDRESS = /["'=:\s]([a-z0-9][a-z0-9._+-]{0,63})(?:@|%40)(?![0-9]x\.)((?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24})(?![a-z0-9.@-])/gi;
const isAsciiL = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
// A letter of a word, in any script.
const isWordC = (c) => isAsciiL(c) || c > 191;
// A tag that sets no break in the text a reader sees: emphasis, a span, a
// link, a word-break hint, a comment.
const INLINE_TAG_MAX = 200;
const INLINE_TAG = /^<(?:\/?(?:i|b|em|strong|span|u|s|wbr|font|a|small|mark|sub|sup|abbr|code)(?:[\s/>])|!--)/i;
// The cells of a value, by one pass: split on line breaks, tabs, commas,
// semicolons, pipes, a spaced dash or slash, a bracket after a word ("Jane
// Doe (Owner)"), a closing bracket, an HTML tag (skipped, an address it holds
// kept as a cell of its own), a sentence's
// end and a colon. Every character is read once.
function cellsOf(s, budget) {
  budget.spend(s.length + 1);
  const out = [];
  let start = 0;
  // The part of the open cell read before an inline tag written inside a word,
  // and where that cell began.
  let held = "", heldFrom = 0;
  // A closing tag then an opening one between two letters ("Doe</b><b>CEO",
  // "Ja</i><i>ne") parts two elements a browser shows with nothing between:
  // the cells are read apart and, once, joined (`alt` before the cell at `altAt`).
  let alt = null, altAt = -1;
  const end = (i) => {
    const from = held ? heldFrom : start;
    const cell = held ? held + s.slice(start, i) : i > start ? s.slice(start, i) : "";
    held = "";
    if (cell) out.push(cell);
    if (alt !== null && from >= altAt) {
      if (cell && from === altAt && !cell.includes("@")) { budget.spend(alt.length + cell.length); out.push(alt + cell); }
      alt = null;
    }
  };
  let noClose = false, nextClose = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10 || c === 13) { end(i); out.push(LINE); start = i + 1; continue; }
    // Inline tags inside a word ("Ja<i></i>ne", "J<span>ane</span>"): a
    // browser shows the word whole, so the tags are dropped and the cell
    // stays open. A run that does not end at a letter is read below, tag by
    // tag (so each character is read at most twice).
    if (c === 60 && !noClose && (i > start || held) && i > 0 && isWordC(s.charCodeAt(i - 1))) {
      let j = i, closed = false, parts = false;
      while (j < s.length && s.charCodeAt(j) === 60) {
        if (!INLINE_TAG.test(s.slice(j, j + 12))) { j = -1; break; }
        // The next ">" is found once and kept until the reading passes it.
        if (nextClose <= j) { nextClose = s.indexOf(">", j + 1); if (nextClose < 0) { noClose = true; j = -1; break; } }
        if (nextClose - j > INLINE_TAG_MAX) { j = -1; break; }
        budget.spend(nextClose - j);
        if (/@|%40/.test(s.slice(j, nextClose))) { j = -1; break; }
        if (s.charCodeAt(j + 1) === 47) closed = true; else if (closed && s.charCodeAt(j + 1) !== 33) parts = true;
        j = nextClose + 1;
      }
      if (j > i && j < s.length && isWordC(s.charCodeAt(j))) {
        if (!parts) { if (!held) heldFrom = start; held += s.slice(start, i); start = j; i = j - 1; continue; }
        // A cell that itself follows such a run carries the joined text on.
        const before = (alt !== null && (held ? heldFrom : start) === altAt ? alt : "") + held + s.slice(start, i);
        if (before.length <= INLINE_TAG_MAX && !before.includes("@")) { alt = before; altAt = j; }
      }
    }
    // A markdown link: its text is a cell, its target the next one.
    if (c === 93 && i + 1 < s.length && s.charCodeAt(i + 1) === 40) {
      const open = s.lastIndexOf("[", i - 1);
      if (open >= start && !held) { end(open); start = open + 1; }
      end(i); start = i + 2; i += 1; continue;
    }
    // An HTML tag: a "<" before a tag name, "/" or "!" up to its ">". Any
    // other "<" before a letter ("Jane Doe <jdoe@acme.example>") parts cells.
    // Once no ">" follows, none is looked for again (each search reads the
    // rest of the text at most once).
    if (c === 60 && !noClose && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d === 33 || ((isAsciiL(d) || d === 47) && TAG_OPEN.test(s.slice(i, i + 44)))) {
        const close = s.indexOf(">", i + 2);
        if (close > 0) {
          end(i);
          const tag = s.slice(i, close);
          if (tag.charCodeAt(1) === 47 && (tag.charCodeAt(2) | 32) === 116 && (tag.charCodeAt(3) | 32) === 114 && /^<\/tr\b/i.test(tag)) out.push(LINE);
          if (/@|%40/.test(tag)) { budget.spend(tag.length * 2); for (const m of tag.matchAll(TAG_ADDRESS)) out.push(`${m[1]}@${m[2]}`); }
          start = close + 1; i = close; continue;
        }
        noClose = true;
      }
    }
    let cut = CELL_SPLIT.has(c) || c === 41 || (c === 60 && i + 1 < s.length && isAsciiL(s.charCodeAt(i + 1))) ? 1 : 0;
    if (!cut && c === 40 && i >= 2 && s.charCodeAt(i - 1) === 32 && isAsciiL(s.charCodeAt(i - 2))) cut = 1;
    if (!cut && c === 32 && i + 2 < s.length && s.charCodeAt(i + 2) === 32) { const d = s.charCodeAt(i + 1); if (d === 45 || d === 8211 || d === 8212 || d === 47) cut = 3; }
    // A sentence's end (". " after a lowercase letter, so an initial such as
    // "Q. Doe" stays whole) and a colon before a space part cells too.
    if (!cut && c === 46 && i + 1 < s.length && s.charCodeAt(i + 1) === 32 && i > 0 && s.charCodeAt(i - 1) >= 97 && s.charCodeAt(i - 1) <= 122 && !(i - start === 2 && /^[sj]r$/i.test(s.slice(start, i)))) { end(i); out.push(SENTENCE); start = i + 2; i += 1; continue; }
    if (!cut && c === 58 && i + 1 < s.length && s.charCodeAt(i + 1) === 32) cut = 2;
    if (cut) { end(i); start = i + cut; i += cut - 1; }
  }
  end(s.length);
  return out;
}

// Whether a value's text is a table: tab-separated, or at least two lines
// that each split into the same number (three or more) of cells.
function tabular(v, cells) {
  if (v.indexOf("\t") >= 0) return true;
  let lineCells = 0, first = -1, rows = 0;
  for (const c of cells) {
    if (c === SENTENCE) continue;
    if (c === LINE) {
      if (lineCells >= 3) { if (first < 0) first = lineCells; if (lineCells === first) rows++; }
      lineCells = 0; continue;
    }
    lineCells++;
  }
  if (lineCells >= 3) { if (first < 0) first = lineCells; if (lineCells === first) rows++; }
  return rows >= 2;
}
// Whether one line's cells are a row by their own shape: three or more
// cells, no sentence's end, and every cell short (at most 60 characters and
// five words), as a lead line is; a sentence with commas has a long clause.
function rowShaped(cells, from, to) {
  return to - from >= 3 && shortCells(cells, from, to);
}
function shortCells(cells, from, to) {
  for (let i = from; i < to; i++) {
    const c = cells[i];
    if (c === SENTENCE) return false;
    if (c.length > 60) return false;
    let words = 1;
    for (let j = 0; j < c.length; j++) if (c.charCodeAt(j) === 32 && j > 0 && c.charCodeAt(j - 1) !== 32) words++;
    if (words > 6) return false;
  }
  return true;
}

// Lead rows parted by nothing but spaces ("Jane Doe CEO jdoe@acme.example"):
// each is a person's name, at most SPACED_WORDS other words with a company
// job among them, then a contact: a phone in a phone's own shape, or an address
// with the person's own name in it. Public directories and a sentence's press
// contact are left to the other rules.
// Words are read left to right once each.
const SPACED_WORDS = 8;
const COMPANY_JOB_RE = /\b(?:recruiter|CEO|CTO|CFO|COO|CMO|CIO|CISO|CRO|CPO|S?VP|EVP|AVP|vice president|president$|(?:co-?)?founder|chief [a-z]+(?: [a-z]+)? officer)\b|\b(?:head|director|vp) of\b|\b(?:sales|marketing|engineering|product|operations|finance|regional|hr|it|account|managing|creative|technical) (?:director|manager)\b/i;
// "Director" straight after a first and a last name ("Blue Ridge Funeral
// Director" is a business).
const BARE_JOB_RE = /^(?:director|manager)\b/i;
const JOB_FIRST_RE = new RegExp(`^(?:${COMPANY_JOB_RE.source})`, "i");
const ONE_PHONE_RE = /^(?:\+\d{10,15}|[2-9]\d{2}[2-9]\d{6})$/;
function spacedRows(s, budget, echoed, onRow, onBreak) {
  if (s.length < 16) return false;
  const words = s.split(/\s+/).filter(Boolean);
  budget.spend(s.length + words.length * 8);
  // The contacts, each with the words before it: [words, contact, its text].
  const parts = [];
  let from = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const c0 = w.charCodeAt(0), digit = (c0 >= 48 && c0 <= 57) || ((c0 === 43 || c0 === 40) && w.length > 1);
    if (!digit && w.indexOf("@") < 0) continue;
    // A phone is the run of figures it starts, up to six groups.
    let to = i + 1;
    if (digit) while (to < words.length && to - i < 6 && /^[\d(][\d().-]{0,14}$/.test(words[to])) to++;
    const text = words.slice(i, to).join(" ");
    const c = text.length <= 120 ? contactIn(text) : null;
    if (!c) continue;
    parts.push([words.slice(from, i), c, text]);
    from = to; i = to - 1;
  }
  if (!parts.length) return false;
  const tail = words.slice(from);
  // The contact may come first in every row (a heading may stand before them
  // all), or between the name and the job.
  if (scanParts(!parts[0][0].length)) return true;
  if (!parts[0][0].length || parts.length < 2) return false;
  onBreak(); onBreak();
  return scanParts(true);
  function scanParts(first) {
  const after = (k) => (k + 1 < parts.length ? parts[k + 1][0] : tail);
  let rows = false;
  for (let k = 0; k < parts.length; k++) {
    const [before, c, text] = parts[k];
    if (!first && !before.length) continue; // a second contact of the same row
    let found = rowOf(first ? after(k) : before, c, text, budget, echoed);
    if (!found && !first && before.length <= (k ? 5 : 2) && JOB_FIRST_RE.test(after(k).slice(0, 3).join(" "))) found = rowOf([...before.slice(-2), ...after(k).slice(0, 3)], c, text, budget, echoed);
    if (!found) onBreak(); else if (onRow(found)) rows = true;
  }
  return rows;
  }
}
function rowOf(lead, c, text, budget, echoed) {
  const at = lead.length && /^\d{1,4}[.)]?$/.test(lead[0]) ? 1 : 0;
  if (lead.length - at < 3 || lead.length - at > SPACED_WORDS + 3) return null;
  budget.spend(ATOM_UNITS * 2);
  const phone = c.kind === "phone" && (ONE_PHONE_RE.test(text) || phoneShape(text.replace(/[()]/g, "").trim(), null) === "strong");
  for (const n of [2, 3, -2, -3]) { // the name first, or a job of two words or more
    const name = n > 0 ? lead.slice(at, at + n) : lead.slice(n), words = n > 0 ? lead.slice(at + n) : lead.slice(at, n), rest = words.filter((w) => !codeValue(w) || codedJob(w)).join(" ");
    if (n < 0 && !(rest.includes(" ") && JOB_FIRST_RE.test(rest))) continue;
    if (rest.length > 80 || !(COMPANY_JOB_RE.test(rest) || (n === 2 && BARE_JOB_RE.test(rest))) || !personNameValue(name.join(" "))) continue;
    const own = c.kind === "email" && localNamesPerson(c.local, name.filter((x) => !x.endsWith(".")));
    if ((own || phone) && !(echoed(name.join(" ")) && echoed(c.address || text))) {
      const plain = words.filter((w) => !codeValue(w)).join(" ");
      return { pattern: own ? "person_contact" : "person_role_row", weak: plain !== rest && !COMPANY_JOB_RE.test(plain) && !(n === 2 && BARE_JOB_RE.test(plain)) };
    }
  }
  return null;
}

// A cell without the quotes around it.
const unquoted = (x) => { const t = x.trim(); return t.length > 1 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0] ? t.slice(1, -1) : t; };
// A table's headings, when one of them names a person; read only to tell which
// column a name in a script with no capitals stands in.
const HEADINGS_MAX = 256, HEADING_ROWS = 6;
const headText = (x) => (typeof x === "string" ? x : x && typeof x === "object" && !Array.isArray(x) ? [x.field, x.name, x.key, x.header, x.label, x.title].find((y) => typeof y === "string") ?? "" : "");
function headings(row, budget) {
  if (!Array.isArray(row) || row.length < 2 || row.length > HEADINGS_MAX) return null;
  budget.spend(row.length * ATOM_UNITS);
  const heads = row.map((x) => { const t = headText(x); return t.length <= 60 ? unquoted(t) : ""; });
  return heads.some((h) => roleKey(ROLE_NAME_KEY_RE, h)) ? heads : null;
}
/** The first row of a table read with no headings of its own: the ones that name a thing or its code (null for any other), or null. */
function thingHeadings(row, budget) {
  if (row.length < 2 || row.length > HEADINGS_MAX) return null;
  budget.spend(row.length * NODE_UNITS);
  let found = null;
  for (let i = 0; i < row.length; i++) {
    if (typeof row[i] !== "string" || row[i].length > KEY_MEMO_LEN) continue;
    const h = unquoted(row[i]);
    if (thingCodeKey(h)) (found ??= row.map(() => null))[i] = h;
  }
  return found;
}
/** The first row of a table none of whose headings names a person: its job headings alone (null for any other), or null. */
function jobHeadings(row, budget) {
  if (row.length < 2 || row.length > HEADINGS_MAX) return null;
  budget.spend(row.length * NODE_UNITS);
  let found = null;
  for (let i = 0; i < row.length; i++) {
    if (typeof row[i] !== "string" || row[i].length > KEY_MEMO_LEN || !POST_KEY_RE.test(keyCore(unquoted(row[i])))) continue;
    if (postKey(unquoted(row[i]))) (found ??= row.map(() => null))[i] = unquoted(row[i]);
  }
  return found;
}

// A job advert names a job and an employer, and no person: "Bright Harbor" under its company key is no more a
// person than "Salt Lake City" under its location. A record or a table's row is an advert on its own evidence only
// (advertOf), and then only the names under its employer, place and posting keys are set apart. Every other name in
// it is read as in any record, and so is an address that carries the employer's name.
const AD_ORG_RE = /^(?:hiring)?(?:company|employer|organi[sz]ation|org|firm)(?:name)?$/;
const AD_PLACE_RE = /^(?:job|work)?(?:locations?|city|town|state|region|country|address|addresslocality|addressregion|addresscountry|streetaddress|locationname)$/;
const AD_FIELD_RE = /^(?:(?:job|position)?title|position|role|department|category|industry|(?:employment|job|contract)type|schedule|seniority|senioritylevel|experience|experiencelevel)$/;
const AD_TITLE_RE = /^(?:(?:job|position|role)?title|position|role|jobname)$/;
const AD_ORG_NAME_RE = /^(?:legal|display|trading)?name$/;
const AD_KEYS = [
  /^(?:job)?appl(?:y|ication)(?:url|link|email|phone|to|by|online|instructions)$|^howtoapply$|^directapply$/,
  /^(?:date|job)?posted(?:at|on|date)?$|^postingdate$/,
  /^(?:validthrough|closingdate|applicationdeadline|applyby)$/,
  /^(?:job|vacancy|requisition|req|posting)(?:id|number|no|ref|reference|url|link)$/,
  /^(?:base)?salary(?:range|min|max|from|to|text|currency)?$|^(?:min|max)salary$|^payrange$|^(?:employment|job|contract)type$/,
  /^(?:job(?:description|requirements|summary)|responsibilities|qualifications)$/,
];
const AD_LIST_RE = /^(?:vacanc(?:y|ies)|job(?:postings?|listings?|ads?|adverts?|openings?|vacancies))$/, AD_JOBS_RE = /^jobs$/, AD_POSTING_RE = /^hiring(?:organi[sz]ation|company)(?:name)?$/;
const AD_KEYS_READ = 64;
const typeOf = (v) => (Array.isArray(v) ? v[0] : v);
// What a key is in an advert, as one number. AD_KIND: 1 an employer's key, 2 a place's, 3 a posting's own field, 4 a
// bare name's, 0 any other. Then a job title's key, a posting's own key, a list of vacancies, a list of jobs,
// one bit for each of AD_KEYS from AD_MARKS on, and an employer's key again, for the keys of a record together.
const AD_KIND = 7, AD_TITLE = 8, AD_POSTING = 16, AD_LIST = 32, AD_JOBS = 64, AD_MARKS = 128, AD_ORG = AD_MARKS << AD_KEYS.length;
const AD_ALL = AD_ORG - AD_MARKS, AD_DATED = AD_MARKS * 7; // every one of AD_KEYS; the first three: a way to apply, the day posted, the day it closes
function advertBits(k) {
  if (k.length > KEY_MEMO_LEN) return 0;
  const x = joinedKey(k);
  let bits = AD_ORG_RE.test(x) ? 1 : AD_PLACE_RE.test(x) ? 2 : AD_FIELD_RE.test(x) ? 3 : AD_ORG_NAME_RE.test(x) ? 4 : 0;
  if (bits === 1) bits |= AD_ORG;
  if (AD_TITLE_RE.test(x)) bits |= AD_TITLE;
  if (AD_POSTING_RE.test(x)) bits |= AD_POSTING;
  if (AD_LIST_RE.test(x)) bits |= AD_LIST; else if (AD_JOBS_RE.test(x)) bits |= AD_JOBS;
  for (let i = 0; i < AD_KEYS.length; i++) if (AD_KEYS[i].test(x)) bits |= AD_MARKS << i;
  return bits;
}
// The same, read once in a scan for each key met again.
function advertKey(memo, k) {
  if (k.length > KEY_MEMO_LEN) return 0;
  let e = memo.kept === null ? undefined : memo.kept.get(k);
  if (e !== undefined && e.advert >= 0) return e.advert;
  const x = advertBits(k);
  if (e === undefined) e = keyEntry(memo, k, 4);
  if (e != null) e.advert = x;
  return x;
}
/** Whether a record's or a table's keys (`bits`, together) under the key `list` are a job advert's. */
function advertOf(bits, list = 0) {
  if ((bits & AD_TITLE) === 0) return false;
  if ((bits & AD_POSTING) !== 0 || (list & AD_LIST) !== 0) return true;
  if ((bits & AD_DATED) === 0) return false;
  let marks = (list & AD_JOBS) !== 0 ? 1 : 0;
  for (let m = bits & AD_ALL; m !== 0; m &= m - 1) marks++;
  return marks > 1;
}
/** Whether an advert's `bits` name its employer: a name under its title, role or category is then a post's. */
const advertOrg = (bits) => (bits & (AD_ORG | AD_POSTING)) !== 0;
// An advert is delivered with its employer's name, and one that also gives a line or an inbox to reach is withheld when
// that name could be a person's: a weak match, since "Bright Harbor" and "Jane Doe" have one shape. So is one with such
// a name under a place's key when it names no employer, or under a title's key when another title's key holds the job.
// A line is a phone under a phone's or an office's key, or written as one (a date, a number or a pay range is none),
// never the company's own; an inbox is an address that is no role's.
// Beside a named employer, a name under a place's or a department's key is weak too when it opens with a common given
// name and ends in no place's word ("Jane Doe" under city; never "Santa Rosa", "Salt Lake City" or "Carol Stream").
// Common given names, none of them also a common place or business word.
const GIVEN = new Set(("aaron abdul abigail adam adrian ahmed aisha alan albert alejandro alex alexander alexandra ali alice alicia alison allison amanda amir amit amy ana andrea andreas andrew andy angela anita anjali ann anna anne anthony antonio arjun arthur ashley barbara ben benjamin beth betty bill bob brandon brenda brian bruce carl carla carlos carol caroline catherine charles chen chloe chris christina christine christopher claire cynthia dan daniel daniela danielle dave david deborah debra deepak dennis diana diane diego dmitri donald donna doug douglas ed edward elena elizabeth emily emma eric erik erin ethan eva evan fatima felix fernando francisco frank gabriel gary george gerald giovanni giulia greg gregory hannah hans harry heather helen henry hiroshi howard ian ibrahim igor isabel isabella ivan jack jacob jaime jake james jamie jan jane janet jason javier jean jeff jeffrey jennifer jenny jeremy jerry jessica jim joan joe joel johan johannes john jonathan jorge jose joseph joshua juan judith judy julia julian julie justin karen karl katherine kathleen katie kavita keith kelly ken kenneth kevin kim klaus kumar kyle lars laura lauren leah lee leila leo leonardo liam linda lisa liz lucas lucia luis luke marco margaret maria marie mark markus martin mary mateo matt matthew megan mehmet mei melissa michael michelle miguel mike mohamed mohammed monica muhammad nancy natalie natasha nathan neha nicholas nick nicole nikhil noah olga oliver olivia omar oscar pablo pamela patricia patrick paul pedro peter philip pierre priya rachel rahul raj rajesh ralph ramesh raymond rebecca ricardo richard rick rob robert roberto roger ronald rosa ruth ryan sam samantha samuel sandra sanjay sara sarah sergei sergio sharon sofia sophia sophie stefan stephanie stephen steve steven sunil susan suresh sven svetlana tanya teresa theresa thomas tim timothy tina todd tom tony tyler vanessa vikram vincent vladimir walter wei wendy will william yuki yusuf zoe").split(" "));
const PLACE_END_RE = /^(?:city|town|village|county|beach|springs|park|heights|hills|falls|valley|island|lake|creek|river|harbor|harbour|bay|stream|grove|ridge|point|junction|station|forest|hall|court|square|bridge|mills|woods|gardens|crossing|landing|plains|shores|estates|center|centre|district|province|region|area)$/i;
const givenLed = (words) => words.length >= 2 && words.length <= 3 && GIVEN.has(words[0].toLowerCase()) && !PLACE_END_RE.test(words[words.length - 1]);
const AD_INBOX = new Set("apply application applications applicants hire hiring talent recruit recruitment recruiter recruiters resume resumes cv employment staffing vacancy vacancies people work join joinus".split(" "));
const AD_LINE_KEY_RE = /phone|telefon|mobile|whatsapp|(?:^|[ _-])(?:tel|cell|ph|contact(?:[ _-]?(?:no|info|details))?)$/i;
const AD_LINE_RE = /(?<![\d+(.-])(?:\+\d(?:[ ().-]{0,2}\d){8,14}|\(\d{3}\)[ .-]?\d{3}[ .-]?\d{4}|\d{3}([ .-])\d{3}\1\d{4})(?![\d-])/;
// The same led by a trunk 1 ("1-602-555-5780"), which a number under a figure's key can look like: read under any other.
const AD_TRUNK_RE = /(?<![\d+(.-])1[.-][2-9]\d{2}([ .-])[2-9]\d{2}\1\d{4}(?![\d-])/;
// A line whose area code stands in brackets, which part a value ("(602" and " 555-5780"), put together again.
const lineOf = (s, area) => (area ? `${/\(\d{3}$/.test(area) ? area.slice(-4) : area})${s}` : s);
// A whole value that is a phone's digits, under any key but one that counts, dates, prices or numbers something.
const AD_DIGITS_RE = /^\s*(?:\+\d{10,15}|1?[2-9]\d{2}[2-9]\d{6}|0\d{2,4}[ .-]\d{3,4}[ .-]\d{3,4})\s*$/, AD_FIGURES = AD_MARKS * (2 | 4 | 8 | 16);
const AD_FIGURE_WORDS = new Set("id ids uid uuid guid jid ref refs reference no nr num number code key hash slug url link count counts total views clicks applicants index version posting listing vacancy opening requisition req job salary pay wage min max amount price budget revenue population lat lng lon latitude longitude zip postal postcode created updated modified expires expiry date time timestamp ts at on".split(" "));
const digitsLine = (s, key) => (AD_DIGITS_RE.test(s) || AD_TRUNK_RE.test(s)) && key.length <= KEY_MEMO_LEN && (advertBits(key) & AD_FIGURES) === 0 && !keyWords(key).some((w) => AD_FIGURE_WORDS.has(w));
const AD_OFFICE_KEY_RE = /^office(?:phone|telephone|tel|line|number|no)?$/;
const officeKey = (k) => k.length <= KEY_MEMO_LEN && AD_OFFICE_KEY_RE.test(joinedKey(k));
const officeLine = (s, key) => AD_LINE_KEY_RE.test(key) || AD_LINE_RE.test(s) || AD_DIGITS_RE.test(s) || AD_TRUNK_RE.test(s);
const advertInbox = (local) => !AD_INBOX.has(local.split(/[._-]/)[0]);
const advertLine = (s, key, keyed) => keyed || (key == null ? AD_LINE_RE.test(s) || AD_TRUNK_RE.test(s) : businessKey(key) ? officeKey(key) && officeLine(s, key) : phoneKey(key) || AD_LINE_KEY_RE.test(key) || AD_LINE_RE.test(s) || digitsLine(s, key));
// A day under a key that says when a job was posted or closes, as a date or in seconds: no phone, whatever its digits.
const DAY_RE = /^\s*(?:(?:19|20)\d\d([-/.])\d\d?\1\d\d?(?:[T ][\d:.]+ ?(?:Z|[+-]\d\d:?\d\d)?)?|\d\d?([-/.])\d\d?\2(?:19|20)\d\d|1\d{9}(?:\d{3})?)\s*$/, AD_DAYS = AD_MARKS * 6;
const AD_DAY_KEY_RE = /post|clos|dead|valid|apply/i;
// Whether a place's own field holds a job and a line or an inbox beside its names ("Jane Doe, CEO, +1 ..."), as 1 or 0: a person's.
function leadField(cells, budget) {
  let held = 0;
  for (const c of cells) {
    if (typeof c !== "string") continue;
    budget.spend(c.length * 2 + 1);
    const core = lettersCore(normValue(c));
    if (core.length <= 80 && jobWord(core, c)) held |= 1; else if (AD_LINE_RE.test(c) || contactIn(c)?.kind === "email") held |= 2;
  }
  return held === 3 ? 1 : 0;
}
// Whether an advert gives a name that could be a person's (one of `names`: see above), its job and a line or an inbox,
// all its own. `post`: the newest job under a title's key, the one a name under another such key is read beside.
const advertReached = (direct, job, post, names) => job !== null && names.some((n) => {
  const j = n.post ? post : job;
  return (n.employer || n.post) && j !== null && !(n.sent && j.sent)
    && (n.advert === null ? n.group === direct.group && n.group === j.group : inAdvert(direct.within, n.advert) && inAdvert(j.within, n.advert));
});
// Whether a container stands in the advert `ad`, or is it.
const inAdvert = (c, ad) => { for (let i = 0; i < 5 && c !== null; i++, c = c.up) if (c === ad) return true; return false; };
// Whether a field says anything: not empty, false, zero, or a word for nothing.
const BLANK_RE = /^(?:n\/?a|none|null|nil|unknown|undefined|not (?:available|specified|provided)|tb[acd]|false|0+(?:\.0+)?|[-\u2013\u2014_.?\s]*)$/i;
function filled(x, deep = 2) {
  if (x == null) return false;
  if (typeof x === "string") return x.length > 40 || !BLANK_RE.test(x.trim());
  if (typeof x !== "object") return Boolean(x);
  let n = 0;
  if (deep > 0) for (const k in x) { if (filled(x[k], deep - 1)) return true; if (++n >= 8) break; }
  return false;
}
// `c`: a container of the walk, { key, v, up, ad, job, org, employed }: the key it stands under, the record itself (null for an
// array), the container around it, and whether it is an advert, holds a job title's key and names an employer (`employed`: under a key, not by its type alone), read once.
function advert(c, budget, memo) { return advertRead(c, budget, memo) && c.ad; }
function advertRead(c, budget, memo) {
  if (c.v === null) return false;
  if (c.ad === null) {
    const keys = Object.keys(c.v), n = Math.min(keys.length, AD_KEYS_READ);
    budget.spend(n * NODE_UNITS + keys.length);
    let bits = 0;
    for (let i = 0; i < n; i++) { if (filled(c.v[keys[i]])) bits |= advertKey(memo, keys[i]); }
    c.employed = advertOrg(bits);
    if ((bits & AD_TITLE) !== 0 && typeOf(c.v["@type"]) === "JobPosting") bits |= AD_POSTING;
    c.ad = advertOf(bits, c.key == null ? 0 : advertKey(memo, c.key));
    c.job = (bits & AD_TITLE) !== 0;
    c.org = advertOrg(bits);
  }
  return true;
}
/** The kind (advertKey) of the advert field a value stands in, or 0: under `key` in the container `c`. */
function advertField(key, c, budget, memo) {
  if (key == null && c !== null) { key = c.key; c = c.up; }
  for (let i = 0; i < 4 && c !== null && key != null; i++) {
    budget.spend(NODE_UNITS);
    const kind = advertKey(memo, key) & AD_KIND;
    if (kind === 3) { if (i > 0 || !advert(c, budget, memo) || !c.org) return 0; memo.advert = c; return 3; }
    // A bare name is the employer's only inside the employer's own record, one that gives it no job.
    if (kind === 0 || (kind === 4 && (i > 0 || c.key == null || (advertKey(memo, c.key) & AD_KIND) !== 1 || !advertRead(c, budget, memo) || c.job))) return 0;
    if (kind !== 4 && advert(c, budget, memo)) { memo.advert = c; return kind; }
    key = c.key; c = c.up;
  }
  return 0;
}
/** The first line of a table as its columns, when they are an advert's or one holds a job's days or product codes; else null. */
function tableColumns(row, budget) {
  if (row.length < 2 || row.length > HEADINGS_MAX || row.includes(SENTENCE)) return null;
  budget.spend(row.length * ATOM_UNITS);
  const names = row.map((x) => (x.length <= KEY_MEMO_LEN ? unquoted(x) : "")), bits = names.map(advertBits);
  const adverts = advertOf(bits.reduce((a, b) => a | b, 0));
  return adverts || bits.some((b) => (b & AD_DAYS) !== 0) || names.some((k) => CODE_KEY_RE.test(joinedKey(k))) ? { names, bits, adverts, ad: false, org: false } : null;
}
/** Whether a row (`cells` from `from` to `to`) of a table with an advert's columns is one, on what it fills in. */
function advertRow(columns, cells, from, to, budget) {
  columns.ad = columns.org = false;
  if (!columns.adverts || to - from !== columns.names.length) return;
  budget.spend((to - from) * NODE_UNITS);
  let bits = 0;
  for (let i = from; i < to; i++) if (columns.bits[i - from] !== 0 && typeof cells[i] === "string" && filled(unquoted(cells[i]))) bits |= columns.bits[i - from];
  columns.ad = advertOf(bits);
  columns.org = advertOrg(bits);
}

/** The headings among the first rows of a table given as arrays, or null. */
function headingRowOf(v, budget) {
  if (v.length < 2) return null;
  for (let i = 0; i < Math.min(v.length - 1, HEADING_ROWS); i++) { const h = Array.isArray(v[i]) ? headings(v[i], budget) : null; if (h) return h; }
  return null;
}
/** A table given by columns ({ name: [...], title: [...], phone: [...] }) as its rows, or null. */
function columnsAsRows(v, keys, budget) {
  // The same reads of each key as a filter over them, with no list made for a record that holds no such column.
  let cols = null;
  for (let i = 0; i < keys.length; i++) { const k = keys[i]; if (Array.isArray(v[k]) && v[k].length > 0 && v[k].length <= ROLE_RECORD_NODES_MAX && typeof v[k][0] !== "object") (cols ??= []).push(k); }
  if (cols === null) return null;
  // A table by columns names a person in one column and a job or a phone in another; arrays under
  // person keys alone (one array a person) are records, read as before.
  if (cols.length < 2 || cols.length > HEADINGS_MAX || !cols.some((k) => roleKey(ROLE_NAME_KEY_RE, k)) || !cols.some((k) => roleKey(ROLE_JOB_KEY_RE, k) || phoneKey(k))) return null;
  const n = v[cols[0]].length;
  if (!cols.every((k) => v[k].length === n)) return null;
  budget.spend(n * cols.length);
  return { cols, rows: Array.from({ length: n }, (_, i) => cols.map((k) => v[k][i])) };
}

/** What an answer holds of a person read through its structure: `row` when
 *  a lead record stands anywhere in it (see above), `record` when a record
 *  names a person beside that person's job (the weak person_role_record).
 *  Reading goes on past a weak match, so a weak one first never hides a
 *  strong one. Iterative; bounded by nodes visited (`onOverflow` when the
 *  bound leaves any unread) and by the work budget (throws ScanBudgetSpent,
 *  or ends at the weak match already found). */
export function personStructure(body, echoed = () => false, { onOverflow = null, budget = workBudget(), readBody = null, reads = null, keys = null } = {}) {
  const out = { row: false, record: false, advert: false, pattern: null };
  try { return readStructure(body, echoed, out, onOverflow, budget, readBody, reads, keys); }
  catch (e) { if ((out.row || out.advert) && e instanceof ScanBudgetSpent) return out; throw e; }
}
// What a key is, read once in a scan for each key met again: 1 a business's, 2 a phone's, 4 a byline's.
function keyKind(memo, k) {
  if (k.length > KEY_MEMO_LEN) return (businessKey(k) ? 1 : 0) | (phoneKey(k) ? 2 : 0) | (bylineKey(k) ? 4 : 0);
  let e = memo.kept === null ? undefined : memo.kept.get(k);
  if (e !== undefined && e.kind >= 0) return e.kind;
  const x = (businessKey(k) ? 1 : 0) | (phoneKey(k) ? 2 : 0) | (bylineKey(k) ? 4 : 0);
  if (e === undefined) e = keyEntry(memo, k, 2);
  if (e != null) e.kind = x;
  return x;
}
// Whether a key names a person, read once in a scan for each key met again (a table's cells go through its headings in turn).
function namesPerson(memo, k) {
  if (typeof k !== "string" || k.length > KEY_MEMO_LEN) return roleKey(ROLE_NAME_KEY_RE, k);
  let e = memo.kept === null ? undefined : memo.kept.get(k);
  if (e !== undefined && e.names !== undefined) return e.names;
  const x = roleKey(ROLE_NAME_KEY_RE, k);
  if (e === undefined) e = keyEntry(memo, k, 3);
  if (e != null) e.names = x;
  return x;
}
function readStructure(body, echoed, out, onOverflow, budget, readBody = null, reads = null, keys = null) {
  // The newest atom index of each piece, with what the hit needs of it.
  // Atoms of one container (a record's keys and values, an array's values,
  // one line of delimited text) are one group: pieces in the same group are
  // near however far apart, so padding a row does not part them.
  let at = -1, group = 0, groups = 0, src = 0, srcs = 0;
  let name = null, job = null, contact = null, word = null;
  // The newest names: a record may name more than one person, and an address
  // carries the name of the one it belongs to.
  const names = [];
  // A name that leaves the newest LEAD_WINDOW stays findable while its own
  // container is read: one container's pieces are near however far apart, so
  // later names in it never push the one an address belongs to out of reach.
  // A weak match drops them all at once (`epoch`).
  // They are kept by last name (group -> last name -> names, oldest first):
  // an address is its owner's only when its local part holds that last name
  // (localNamesPerson), so an address is read against the names whose last
  // name it holds and no others, and a long list of names beside a long list
  // of addresses costs work in proportion to its length.
  const boxes = new Set();
  const older = new Map();
  let epoch = 0, olderSeq = 0;
  const keepName = (n) => {
    names.push(n);
    if (names.length <= LEAD_WINDOW) return;
    const old = names.shift();
    const last = old.words.length >= 2 ? old.words[old.words.length - 1].toLowerCase() : "";
    if (last.length < 3) return; // no address is this name's own (localNamesPerson)
    old.epoch = epoch;
    old.seq = ++olderSeq;
    let byLast = older.get(old.group);
    if (!byLast) older.set(old.group, byLast = new Map());
    const list = byLast.get(last);
    if (list) list.push(old); else byLast.set(last, [old]);
  };
  /** The newest name `is` holds for, among the newest names, then among the
   *  older ones of this container whose last name `local` holds. */
  const findName = (local, is) => {
    const n = names.findLast(is);
    if (n) return n;
    const byLast = older.get(group);
    if (!byLast || !local) return undefined;
    let best;
    const read = (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const x = list[i];
        if (best && x.seq < best.seq) return;
        budget.spend(OLDER_NAME_UNITS);
        if (x.epoch === epoch && is(x)) { best = x; return; }
      }
    };
    // Whichever is fewer: the last names kept, or the local part's own runs of three letters or more.
    const runs = local.length >= 3 ? ((local.length - 2) * (local.length - 1)) / 2 : 0;
    if (byLast.size <= runs) {
      budget.spend(byLast.size);
      for (const [last, list] of byLast) if (local.includes(last)) read(list);
    } else {
      budget.spend(runs);
      for (let i = 0; i + 3 <= local.length; i++) for (let j = i + 3; j <= local.length; j++) { const list = byLast.get(local.slice(i, j)); if (list) read(list); }
    }
    return best;
  };
  const setName = (n) => { name = n; n.by = byline; n.key = column ?? colKey ?? thingCol ?? keyOf; n.plain = keyOf != null && PLAIN_NAME_KEY_RE.test(keyOf); keepName(n); };
  const near = (x) => x && (at - x.at <= LEAD_WINDOW || x.group === group);
  // A match is weak (withheld, never a reason to bar) when its pieces all came
  // from one piece of running text, or from several with the name in a sentence
  // (an article's press contact and the phone three lines down are not a lead
  // record), or when a mailbox's own name and address meet a job from another
  // field that is no job field (a commit's message beside its author). A short pair ("Jane Doe,
  // CEO"; a source id below zero) is a field, so a name in one beside a contact
  // elsewhere is strong.
  // A title is not its author's: the name sits under a byline's key and the
  // title outside it.
  const holds = (n, j) => !n.by || n.by === j.by;
  // A title key that names no job ("title", "post_title"; not "job_title").
  // Read once per key, as `titled` is.
  let thingKey = null, thingIs = false;
  const ofThing = (k) => {
    if (k !== thingKey) { budget.spend(k.length); thingKey = k; thingIs = thingTitle(k); }
    return thingIs;
  };
  const bare = (j) => j.bare ??= /^title$/i.test(j.key) || ofThing(j.key);
  const wholeJob = (j) => !bare(j) || (j.plain ??= plainJob(j.text));
  const prose = (n, ...xs) => {
    const [j, c] = xs.length > 1 ? xs : [null, xs[0]];
    if (j && c.mailbox && c.kind === "email" && n.src && n.src === c.src && (!titled(j) || (bare(j) && !holds(n, j)) || (weakText && !wholeJob(j)))) return true;
    return !!n.src && xs.every((x) => x.src) && (n.src > 0 || xs.every((x) => x.src === n.src));
  };
  // A strong match ends the read. A weak one is kept and the read goes on
  // with the pieces of its running text dropped (the ones read before that
  // text are put back at its end), so a later match stands on its own evidence.
  let dropped = false, weakText = false;
  const strong = () => out.row && !out.prose;
  // A match weak only for its figures drops them alone: the name and job stay
  // for the record's real phone or address.
  const hit = (pattern, weak, figures = false) => {
    if (!(out.row && weak)) { out.row = true; out.pattern = pattern; out.prose = weak; }
    if (weak && figures) contact = null;
    else if (weak) { weakText = true; name = job = contact = word = null; names.length = 0; epoch++; dropped = true; }
  };
  // The group of a record whose address field was a mailbox in its own name
  // (`box` until that name is read),
  // and the key of the value being read.
  // `colKey`: the heading of the column a table's cell stands in, or null.
  // `thingCol`: the heading of a cell's column when it names a thing or its code, in a table read with no other headings.
  let boxed = -1, boxer = null, box = null, keyOf = null, colKey = null, thingCol = null, byline = 0, marks = 0;
  // The container being read (see advert), the columns of the table being read and the cell's own, and whether
  // the value being read is the whole of its field.
  let within = null, columns = null, column = null, wholeField = true, fieldKind = -1, fieldCells = null, fieldLead = -1;
  // The newest line or inbox an advert gives (advertLine).
  let direct = null;
  // The newest job under a title's key of an advert, and the newest code that may be a job (codedJob).
  let post = null, code = null;
  // Whether the value being read is an advert's employer, place or posting field (read once a value).
  // An answer whose keys the text walk has met, none of them like a job title's, holds no advert's record.
  const titles = keys === null || keys.titled;
  const ofAdvert = () => {
    if (columns !== null) { const kind = columns.ad && column !== null ? advertKey(memo ??= keyMemo(), column) & AD_KIND : 0; return kind === 3 ? columns.org : kind === 1 || kind === 2; }
    if (!titles) return false;
    if (fieldKind < 0) fieldKind = advertField(keyOf, within, budget, memo ??= keyMemo());
    return (fieldKind === 2 && (wholeField || !(fieldLead < 0 ? (fieldLead = leadField(fieldCells, budget)) : fieldLead))) || (fieldKind > 0 && wholeField);
  };
  // Read once per key (one value may hold a job in every cell).
  let titledKey = null, titledIs = false;
  const titled = (j) => {
    if (j.src > 0 || j.key == null) return false;
    if (j.key !== titledKey) { budget.spend(j.key.length * 3); titledKey = j.key; titledIs = roleKey(ROLE_JOB_KEY_RE, j.key); }
    return titledIs;
  };
  // A bare "title" beside a name of its own may be a headline's, so it has to
  // be a job and nothing else, and the name under no byline.
  const jobOf = (n, j) => n.plain && !n.by && n.group === j.group && titled(j) && !ofThing(j.key) && wholeJob(j) && !j.long;
  const check = () => {
    if (direct !== null && !out.advert) out.advert = advertReached(direct, job, post, names);
    if (!near(name)) {
      // An advert's employer is no person beside a job, but an address that carries its name is still a contact.
      const org = near(contact) && contact.kind === "email" ? findName(contact.local, (n) => n.org && near(n) && !(n.sent && contact.sent) && localNamesPerson(contact.local, n.words)) : null;
      if (org) hit("person_contact", prose(org, contact));
      return;
    }
    if (box && !name.src && name.group === box.group && localNamesPerson(box.local, name.words)) {
      boxed = box.group; boxer = name; box = null;
      if (near(job) && jobOf(name, job)) return hit("person_role_row", false);
    }
    const mine = (n) => near(n) && !(n.sent && contact.sent) && localNamesPerson(contact.local, n.words);
    const of = near(contact) && contact.kind === "email" ? findName(contact.local, mine) : null;
    // A record's name and job title beside an address field that is a mailbox
    // ("Jane Doe <jdoe@acme.example>") is a lead record whichever key comes
    // first. Only a job under a job key counts (a commit's message does not).
    if (of?.src && contact.mailbox) {
      const field = findName(contact.local, (n) => !n.src && mine(n));
      if (field && near(job) && jobOf(field, job)) return hit("person_role_row", false);
      if (field) { boxed = field.group; boxer = field; }
      else box = { group, local: contact.local };
    }
    if (of) {
      const text = prose(of, contact);
      // One mailbox in its owner's name may be a byline; MAILBOX_LIST_MIN
      // distinct ones in an answer are a list of people's addresses.
      if (text && (contact.mailbox || contact.src < 0) && of.src === contact.src && contact.id && boxes.size < MAILBOX_LIST_MIN) boxes.add(contact.id);
      return hit("person_contact", text && boxes.size < MAILBOX_LIST_MIN);
    }
    if (near(job) && near(contact) && !(name.sent && job.sent)) { const text = prose(name, job, contact); hit("person_role_row", contact.soft || text || !!name.uncased || !!job.long, !text); }
    else checkCode();
  };
  // A code that may be a job, beside a name and a contact: weak, and the contact stays for a job that is one.
  const checkCode = () => {
    if (!near(code) || !near(name) || !near(contact) || near(job) || (name.sent && code.sent) || (name.key != null && itemKey(name.key))) return;
    const held = contact;
    code = null;
    hit("person_role_row", true, true);
    contact = held;
  };
  // A cell's letters core (padding and format characters dropped) read as
  // a name; `sent` reads whether the router sent it.
  const nameAtom = (raw, sent, { words: singleWords = true } = {}) => {
    if (raw.length > 80 || raw.length < 2 || startsUncased(raw)) return false;
    if (deskStart(raw) && deskValue(raw)) return false;
    const core = titleCased(raw);
    const full = PERSON_NAME_RE.test(core), flipped = !full && LAST_FIRST_RE.test(core);
    if (!full && !flipped && !(singleWords && NAME_WORD_RE.test(core))) return false;
    if (COMPANY_WORD_RE.test(core) || JOB_VALUE_RE.test(core)) return false;
    if (singleWords && ofAdvert()) {
      const words = core.split(/,? /).filter((w) => !w.endsWith("."));
      if (words.length < 2) return false;
      const bits = advertKey(memo, columns !== null ? column : keyOf ?? within.key ?? ""), kind = columns !== null ? bits & AD_KIND : fieldKind;
      keepName({ at, group, src, words, sent: sent(), org: true, employer: kind === 1 || (kind === 2 && !(columns !== null ? columns.org : memo.advert.employed)) || ((kind === 2 || (kind === 3 && (bits & AD_TITLE) === 0)) && givenLed(words)), post: kind === 3 && (bits & AD_TITLE) !== 0, advert: columns !== null ? null : memo.advert }); if (names.length > LEAD_WINDOW) names.shift();
      return true;
    }
    if (full) { setName({ at, group, src, words: core.split(" ").filter((w) => !w.endsWith(".")), sent: sent() }); return true; }
    if (flipped) { const [l, f] = core.split(", "); setName({ at, group, src, words: [f, l], sent: sent() }); return true; }
    // A first and a last name in columns of their own: joined when they are
    // at most two atoms apart or in one container (a middle-name column or
    // blank cells between them), the first of the container's words kept.
    const w = { at, group, w: core, src, sent: sent() };
    const joined = word && (at - word.at <= 2 || word.group === group);
    if (joined) setName({ at, group, src: word.src === src ? src : 0, words: [word.w, core], sent: word.sent && w.sent });
    if (!word || word.group !== group || !joined) word = w;
    return joined;
  };
  // What each key is and whether it names a person (keyKind, namesPerson), kept for this scan: the scan's own
  // (`keys`), or made when first asked.
  let memo = keys;
  // One value atom (a cell): name, job or contact. Charged a fixed cost per
  // atom (its allocations and pattern calls) and its length per pass.
  const valueAtom = (s, businessKey, hint) => {
    at++;
    budget.spend(ATOM_UNITS + s.length * 4);
    const core = lettersCore(normValue(s));
    const sentOf = () => echoed(core) || echoed(s);
    if (nameAtom(core, sentOf)) { check(); return strong(); }
    const nameKey = colKey ?? keyOf;
    if (nameKey != null && core.length <= 80) {
      const bareName = colKey == null ? s : unquoted(s);
      if (uncasedNameValue(bareName) && namesPerson(memo ??= keyMemo(), nameKey)) { setName({ at, group, src, words: normValue(bareName).split(/[ \u3000\u30fb\u00b7]/), sent: sentOf(), uncased: true }); check(); return strong(); }
    }
    // A long value under a job's own key is read by its head (jobHead).
    const head = core.length > 80 ? jobHead(core, column ?? colKey ?? keyOf) : null;
    const jobCore = head ?? core;
    const jobLike = jobCore.length <= 80 && JOB_VALUE_RE.test(jobCore);
    // A listed profession is no lead's job (listedPractice): the cell holds nothing.
    if (jobLike && head === null && listedPractice(core)) return strong();
    if ((jobLike && jobWord(jobCore, column === null ? s : unquoted(s), column ?? colKey ?? thingCol ?? keyOf, within !== null && colKey === null && (keyOf === null || keyOf === "name") ? within.key : null)) || (core.length <= 80 && JOB_SCRIPT_RE.test(core) && UNCASED_JOB_RE.test(core))) {
      job = { at, group, src, within, key: keyOf, by: byline, text: jobCore, long: head !== null, bare: null, plain: null, sent: sentOf() };
      const jobKey = column ?? colKey ?? keyOf ?? within?.key;
      if (jobKey != null && (columns !== null ? columns.ad : titles && within !== null) && (advertKey(memo ??= keyMemo(), jobKey) & AD_TITLE) !== 0) post = job;
      if (boxed === group && jobOf(boxer, job)) hit("person_role_row", false); else check();
      return strong();
    }
    if (jobLike && head === null && (codedJob(s) || !thingCodeKey(column ?? colKey ?? thingCol ?? keyOf ?? within?.key))) { code = { at, group, sent: sentOf() }; checkCode(); }
    if (!businessKey || colKey != null) {
      let c = contactIn(s) || (TYPESET_RE.test(s) ? (budget.spend(s.length * 4), typeset(typesetPhone(s, hint))) : null);
      if (c !== null && c.kind === "phone" && s.length <= 40 && AD_DAY_KEY_RE.test(column ?? colKey ?? keyOf ?? "") && DAY_RE.test(s) && (advertKey(memo ??= keyMemo(), column ?? colKey ?? keyOf) & AD_DAYS) !== 0) c = null;
      const held = contact;
      if (c) {
        contact = { at, group, src, kind: c.kind, local: c.local || null, id: c.address ? String(c.address).toLowerCase() : null, mailbox, soft: !!c.soft, sent: c.address ? echoed(c.address) : sentOf() };
        if (columns !== null ? columns.ad : titles && within !== null) {
          budget.spend(s.length);
          if (c.kind === "email" ? advertInbox(c.local) : advertLine(lineOf(s, hint?.area), column ?? colKey ?? keyOf, !!hint?.keyed)) direct = { group, within: columns !== null ? null : within };
        }
        check();
      }
      // A typeset phone that matches nothing yet never hides an address before it.
      if (c?.typeset && contact && held && near(held)) contact = held;
    } else if (titles && within !== null && officeKey(keyOf ?? within.key ?? "") && contactIn(s)?.kind === "phone" && officeLine(lineOf(s, hint?.area), keyOf ?? within.key)) {
      // The office's line of an advert counts as its phone does, though no lead row is read from it.
      budget.spend(s.length);
      direct = { group, within };
      check();
    }
    return strong();
  };
  const keyAtom = (k) => {
    at++;
    budget.spend(ATOM_UNITS + String(k).length * 2);
    if (String(k).length > 400) return strong();
    const core = lettersCore(normValue(normKey(k)));
    // A key is read only as a whole name (a list keyed by the person), never
    // as one name word (a record's "Name" and "Phone" keys are not a name).
    if (nameAtom(core, () => echoed(core), { words: false })) check();
    return strong();
  };
  let mailbox = false, spaced = 0, coded = 0, gap = 0; // `coded`: the rows of `spaced` whose job is a code (codedJob)
  const scalar = (v, businessKey, underPhone = false) => {
    if (typeof v === "string") {
      budget.spend(v.length * 2 + 1);
      // The cells are split with the tags in place (a card of spans is one cell a span); the text pass reads the addresses with them gone.
      // An answer that is one string was read so by the scan already (`readBody`: the string and that reading of it).
      // A value of a walked answer whose escapes the text pass read comes with them read (`reads`).
      if (readBody !== null && v === readBody.raw) v = bodyPlain(readBody);
      else if (reads !== null && reads.raw !== null && reads.at < reads.raw.length && keptNext(v, reads)) { const k = reads.at++; v = unhiddenFrom(plainRead(reads.out[k], reads.from[k]), false); }
      else v = unhidden(v, { tags: false });
      if (!businessKey && spacedRows(v, budget, echoed, ({ pattern, weak }) => { gap = 0; if (weak) coded++; if (++spaced < 2) return false; const soft = spaced - coded < 2; hit(pattern, soft); return !soft; }, () => { if (++gap > 1) spaced = coded = 0; })) return strong();
      const cells = cellsOf(v, budget);
      const outer = group;
      mailbox = cells.length === 2;
      const before = cells.length > 1 ? { name, job, contact, word, names: names.slice() } : null;
      dropped = false;
      // Each line is a row (a table, or a line shaped as one) or running
      // text; the pieces of running text share one source id, so a match
      // inside it is weak.
      const table = tabular(v, cells);
      let from = 0, heads = null;
      const lineSrc = (to) => (table || to - from < 2 || rowShaped(cells, from, to) ? 0 : to - from === 2 && shortCells(cells, from, to) ? -(++srcs) : ++srcs);
      let to = cells.indexOf(LINE); if (to < 0) to = cells.length;
      src = lineSrc(to);
      const first = table ? cells.slice(0, to) : null;
      if (table) heads = headings(first, budget);
      const jobHeads = table && !heads ? jobHeadings(first, budget) : null;
      let line = 0, headLine = heads ? 0 : -1;
      const outerCol = colKey, outerThing = thingCol;
      columns = table ? tableColumns(first, budget) : null;
      const thingHeads = table && !heads && columns === null ? thingHeadings(first, budget) : null;
      wholeField = cells.length === 1 || (cells.length === 2 && typeof cells[1] === "string" && COMPANY_WORD_RE.test(cells[1]));
      fieldCells = cells;
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (c === SENTENCE) continue;
        if (c === LINE) {
          group = ++groups;
          from = i + 1; to = cells.indexOf(LINE, from); if (to < 0) to = cells.length;
          src = lineSrc(to);
          line++;
          if (columns !== null) advertRow(columns, cells, from, to, budget);
          if (table && !heads && line < HEADING_ROWS && (heads = headings(cells.slice(from, to), budget))) headLine = line;
          continue;
        }
        colKey = heads && line > headLine && to - from === heads.length ? heads[i - from] : jobHeads !== null && line > 0 && to - from === jobHeads.length ? jobHeads[i - from] ?? outerCol : outerCol;
        column = columns !== null && line > 0 && to - from === columns.names.length ? columns.names[i - from] : null;
        thingCol = thingHeads !== null && !heads && line > 0 && to - from === thingHeads.length ? thingHeads[i - from] : outerThing;
        const prev = i > from && typeof cells[i - 1] === "string" ? cells[i - 1] : "";
        const hint = { keyed: underPhone, area: prev.length <= 12 && AREA_RE.test(prev) ? prev : null };
        if (valueAtom(c, businessKey, hint)) return true;
      }
      colKey = outerCol;
      columns = column = null;
      thingCol = outerThing;
      group = outer;
      src = 0;
      if (dropped && before) { ({ name, job, contact, word } = before); names.splice(0, names.length, ...before.names); }
      if (!cells.length) at++;
      return false;
    }
    // A number is a phone only as a whole number of 7 to 15 digits; any
    // other scalar is an atom that holds nothing.
    if (typeof v === "number" && Number.isSafeInteger(v) && Math.abs(v) >= 1e6 && Math.abs(v) < 1e15) return valueAtom(String(Math.abs(v)), businessKey);
    at++;
    return false;
  };
  if (body == null || typeof body !== "object") { if (typeof body === "string") scalar(body, false); return out; }
  // [key, value, the key is a business's, the group of the container, the key
  // is a phone's, the mark of the byline's key it sits under, or 0, the
  // headings of the table it is a row or the rows of, or its own column's, the container it stands in]
  const stack = [[null, body, false, 0, false, 0, null, null]];
  let seen = 0;
  while (stack.length && seen < ROLE_RECORD_NODES_MAX) {
    seen++;
    // A node's fixed cost here and in the text walk before it.
    budget.spend(NODE_UNITS);
    const [key, v, biz, g, tel, by, cols, inside] = stack.pop();
    within = inside; fieldKind = fieldLead = -1;
    colKey = typeof cols === "string" ? cols : null;
    thingCol = cols !== null && typeof cols === "object" && !Array.isArray(cols) ? cols.thing : null;
    group = g;
    keyOf = key;
    byline = by;
    if (key != null && keyAtom(key)) return out;
    if (!v || typeof v !== "object") { if (scalar(v, biz, tel)) return out; continue; }
    // A record in a list stands under the list's own key.
    const here = key === null && inside !== null && inside.v === null ? { key: inside.key, v: Array.isArray(v) ? null : v, up: inside.up, ad: null, job: false, org: false, employed: false } : { key, v: Array.isArray(v) ? null : v, up: inside, ad: null, job: false, org: false, employed: false };
    if (Array.isArray(v)) {
      if (v.length > ROLE_RECORD_NODES_MAX && onOverflow) onOverflow();
      const own = ++groups;
      // Rows given as arrays: the first row's headings, or the ones beside them.
      const isRow = Array.isArray(cols) && !Array.isArray(v[0]);
      let heads = isRow ? null : headingRowOf(v, budget) || (Array.isArray(cols) ? cols : v.length > 1 && Array.isArray(v[0]) ? jobHeadings(v[0], budget) : null);
      // With none of those, the headings that name a thing or its code: kept apart (thingCol), so no other reading changes.
      if (heads === null && !isRow && v.length > 1 && Array.isArray(v[0]) && (heads = thingHeadings(v[0], budget)) !== null) heads.thing = true;
      const thing = isRow && cols.thing === true;
      for (let i = Math.min(v.length, ROLE_RECORD_NODES_MAX) - 1; i >= 0; i--) stack.push([null, v[i], biz, own, tel, by, isRow ? (v.length !== cols.length || cols[i] === null ? null : thing ? { thing: cols[i] } : cols[i]) : Array.isArray(v[i]) ? heads : null, here]);
      continue;
    }
    const keys = Object.keys(v);
    budget.spend(keys.length + 1);
    // The record's person names and jobs under role keys: it is an echo
    // only when the router sent one of its names AND one of its jobs.
    if (!out.record) {
      let named = false, hasJob = false, nameSent = false, jobSent = false;
      for (const k of keys) {
        const x = v[k];
        if (typeof x !== "string") continue;
        budget.spend(k.length * 3 + x.length * 3 + 8);
        if (roleKey(ROLE_NAME_KEY_RE, k) && (personNameValue(x) || uncasedNameValue(x))) { named = true; if (!nameSent && echoed(normValue(x))) nameSent = true; }
        else if (roleKey(ROLE_JOB_KEY_RE, k) && jobValue(x, k) && !listedPractice(lettersCore(normValue(x)))) { hasJob = true; if (!jobSent && echoed(normValue(x))) jobSent = true; }
      }
      if (named && hasJob && !(nameSent && jobSent)) out.record = true;
    }
    const own = ++groups;
    const byColumn = columnsAsRows(v, keys, budget);
    if (byColumn) for (let i = byColumn.rows.length - 1; i >= 0; i--) stack.push([null, byColumn.rows[i], biz, own, tel, by, byColumn.cols, here]);
    // A table's headings in a list of their own beside its rows.
    let beside = null;
    for (let i = 0; i < keys.length && i < 32 && !beside; i++) if (Array.isArray(v[keys[i]]) && !Array.isArray(v[keys[i]][0])) beside = headings(v[keys[i]], budget);
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i];
      budget.spend(k.length + 1);
      if (byColumn && byColumn.cols.includes(k)) continue; // read as rows above
      const kind = keyKind(memo ??= keyMemo(), k);
      stack.push([k, v[k], (kind & 1) !== 0, own, (kind & 2) !== 0, kind & 4 ? ++marks : by, beside && Array.isArray(v[k]) && Array.isArray(v[k][0]) ? beside : null, here]);
    }
  }
  if (stack.length && onOverflow) onOverflow();
  return out;
}
/** Whether an answer holds a record naming a person beside that person's job. */
export function holdsPersonRoleRecord(body, echoed = () => false, opts = {}) {
  return personStructure(body, echoed, opts).record;
}

// The answer for a scan that did not read to the end, made when it is given: `e` is what stopped it, if thrown.
const unscannedBy = (e) => (e instanceof ScanBudgetSpent ? { pattern: UNSCANNED, unscanned: true, budget: true } : { pattern: UNSCANNED, unscanned: true });
/** The first person-shaped pattern an answer holds, or null. Never throws.
 *  `sent` is what the router sent the seller (params, the URL): a match
 *  that echoes it is never a hit (see above). An answer the scan could not
 *  read to its end is { pattern: UNSCANNED, unscanned: true }: not
 *  delivered, and never a reason to bar the seller. */
export function scanPersonData(body, opts = undefined) {
  // The last key read is kept while a scan runs (normKey, keyWords) and let go when it ends, however it ends.
  try { return scanned(body, opts); } finally { normKeyOf = normKeyKept = ""; keyWordsOf = keyWordsKept = null; }
}
function scanned(body, { sent = null, workMax = SCAN_WORK_MAX, onWork = null } = {}) {
  let text, echoed, complete = true, readBody = null;
  const walked = body !== null && typeof body === "object";
  const reads = walked ? readsKept() : null, keys = walked ? keyMemo() : null;
  const weak = [];
  const onOverflow = () => { complete = false; };
  const budget = workBudget(workMax);
  const done = (r) => { if (onWork) onWork(budget.used); return r; };
  try {
    // What the router sent is read both as sent and as the scan reads it.
    const sentAs = sent == null ? null : sentStrings(sent);
    echoed = echoCheck(sentAs && [...new Set([...sentAs, ...sentAs.map(unhidden)])]);
    text = answerText(body, SCAN_MAX, { weak, onOverflow, reads, keys });
    // Each value's escapes were read as its text was gathered (a quote one hid
    // closes no field: answerText blanks it); an answer that is one string is
    // read here.
    budget.spend(text.length * 3);
    if (typeof body === "string" && text !== "") {
      const r = bodyRead(text);
      if (text.length === body.length) readBody = r;
      text = bodyText(r);
    }
  } catch (e) { return done(unscannedBy(e)); }
  if (!complete) return done(unscannedBy(null));
  if (!text) return done(null);
  let structure;
  try { structure = personStructure(body, echoed, { onOverflow, budget, readBody, reads, keys }); } catch (e) { return done(unscannedBy(e)); }
  if (!complete) return done(unscannedBy(null));
  // A lead record found inside running text (an article's sentence) is
  // withheld but weak: it excludes the payer and never bars the seller. The
  // field patterns are still read after it: a strong one beside it wins.
  const weakRow = structure.row && structure.prose ? { pattern: structure.pattern, weak: true, prose: true } : null;
  const advertRow = structure.advert ? { pattern: "person_role_row", weak: true } : null;
  if (structure.row && !weakRow) return done({ pattern: structure.pattern || "person_role_row" });
  // Beside a weak row, an address or a profile URL is a match of its own only
  // as a whole value (a record's field), not as a part of that running text.
  const wholeValue = (m) => !weakRow || (text[m.index + m[0].length] === '"' && /"(?:mailto:|https?:\/\/(?:[a-z]{2,3}\.)?)?$/i.test(text.slice(Math.max(0, m.index - 16), m.index)));
  try {
    // Four linear passes over the text, each charged its length up front
    // and its matches as they come.
    budget.spend(text.length * 4);
    LINKEDIN_ALL_RE.lastIndex = 0;
    for (let m = LINKEDIN_ALL_RE.exec(text); m; m = LINKEDIN_ALL_RE.exec(text)) { budget.spend(m[0].length * 2 + 8); if (wholeValue(m) && !echoed(m[0])) return done({ pattern: "linkedin_profile" }); }
    NAME_FIELD_RE.lastIndex = 0;
    for (let m = NAME_FIELD_RE.exec(text); m; m = NAME_FIELD_RE.exec(text)) {
      budget.spend(m[0].length * 6 + 8);
      // A contact, person or full name field holding a company or department
      // ("Sales Team", "Acme Corp") is not a person's name. Under a business
      // word first (company_contact_name), only a person's name counts.
      const [, lead, key, v] = m;
      if (/^(?:full|contact|person)/i.test(key) && COMPANY_WORD_RE.test(v)) continue;
      if (businessKey(lead) && !personNameValue(v)) continue;
      if (!echoed(normValue(v)) && !echoed(v)) return done({ pattern: "person_name_field" });
    }
    DIRECT_FIELD_RE.lastIndex = 0;
    for (let m = DIRECT_FIELD_RE.exec(text); m; m = DIRECT_FIELD_RE.exec(text)) {
      budget.spend(m[0].length * 4 + 8);
      // A business's line (office_mobile, company_direct_phone) is not a
      // person's.
      if (businessKey(m[1])) continue;
      if (/^(?:mobile|cell)/i.test(m[2]) && !atWordStart(m[1], m[2])) continue;
      const key = m[2].toLowerCase();
      const v = m[3];
      if (echoed(v)) continue;
      if (/email/.test(key) ? /@/.test(v) && !GENERIC.has(v.split("@")[0].toLowerCase().split(/[._+-]/)[0]) : (v.match(/[0-9]/g) || []).length >= 7) return done({ pattern: "direct_contact_field" });
    }
    const from = addressFrom(text);
    EMAIL_RE.lastIndex = from < 0 ? 0 : from;
    for (let m = from < 0 ? null : EMAIL_RE.exec(text); m; m = EMAIL_RE.exec(text)) {
      budget.spend(m[0].length * 2 + 8);
      if (/@v?[0-9]+(?:\.[0-9]+){1,2}$/.test(m[0])) continue; // a package and its version (lodash.merge@4.6.2), not a domain
      if (personalLocalPart(m[0].split("@")[0]) && wholeValue(m) && !echoed(m[0])) return done({ pattern: "personal_email" });
    }
  } catch (e) { return done(weakRow || advertRow || unscannedBy(e)); }
  if (weakRow || advertRow) return done(weakRow || advertRow);
  // A name beside a job and nothing else a company record cannot carry: the
  // answer is withheld, and the hit is weak (it never bars a seller).
  if (structure.record) return done({ pattern: "person_role_record", weak: true });
  return done(null);
}

// ---------------------------------------------------------------------------
// The sellers never bought from again, and the events, in one state document.
const doc = createJsonDocument({ name: "router-people-delivery", log: () => {}, importFromFile: false, writeThroughFiles: false });
const barred = new Map(); // host -> { at, pattern }
// host -> [{ p, at }]: one entry per hit (p the payer's hash), inside the
// window; the host is barred at BAR_MIN_PAYERS distinct payers or
// BAR_MIN_HITS entries.
const pending = new Map();
// `${payer hash}|${host}` -> ISO time of the payer's latest hit there.
const pairs = new Map();
// host -> [ISO time]: the paid unscanned refusals inside the window.
const unscanned = new Map();
// host -> ISO time of the latest answer the router delivered from the host
// while it had weak hits standing: weak hits up to then no longer count.
const delivered = new Map();
let events = [];
let loaded = false;

let lifts = [];

// A payer key as stored: a short keyed hash, never the wallet or address
// itself, so an address cannot be found by trying each one. No payer key is
// one anonymous key, so it counts once. Every replica reads the same secret.
let processSecret = null;
function secret(env = process.env) {
  const s = String(env.HANGUP_FORGIVE_SALT || env.POW_SECRET || env.MPP_SECRET_KEY || "").trim();
  if (s) return s;
  if (!processSecret) processSecret = randomBytes(32).toString("hex");
  return processSecret;
}
// Marks a keyed hash: a stored key without it (an earlier, unkeyed hash) is dropped.
const KEYED = "k1.";
export function payerHash(payer) {
  return KEYED + createHmac("sha256", secret()).update(`people-bar|${String(payer || "anonymous")}`).digest("hex").slice(0, 16);
}
const pairKey = (payer, host) => `${payerHash(payer)}|${host}`;
// The time of the latest lift of a host's bar, or 0.
function liftedAt(host) {
  let t = 0;
  for (const l of lifts) if (l && l.seller === host) { const x = Date.parse(l.at); if (Number.isFinite(x) && x > t) t = x; }
  return t;
}
// Two hit lists merged: one entry per hit (a payer and a time), inside the
// window, the newest PENDING_HITS_MAX kept.
function mergeHits(a, b, now) {
  const by = new Map();
  for (const h of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!h || typeof h.p !== "string" || !h.p.startsWith(KEYED)) continue;
    const t = Date.parse(h.at);
    if (!Number.isFinite(t) || now - t > BAR_WINDOW_MS) continue;
    const e = { p: h.p.slice(0, 32), at: String(h.at), ...(h.w ? { w: 1 } : {}) };
    by.set(`${e.p}|${e.at}`, e);
  }
  return [...by.values()].sort((x, y) => String(x.at).localeCompare(String(y.at))).slice(-PENDING_HITS_MAX);
}
function barReached(hits) {
  const strong = hits.filter((h) => !h.w);
  return new Set(strong.map((h) => h.p)).size >= BAR_MIN_PAYERS || strong.length >= BAR_MIN_HITS;
}
// The time weak hits at a host count from: the later of its latest delivered
// answer and the latest lift.
function weakFloor(host) {
  const d = Date.parse(delivered.get(host) || "");
  return Math.max(Number.isFinite(d) ? d : 0, liftedAt(host));
}
// The distinct payers whose weak hits at the host stand: inside the window
// and after the floor.
function weakPayers(host, now) {
  const list = pending.get(host);
  if (!list) return 0;
  const floor = weakFloor(host);
  const who = new Set();
  for (const h of list) {
    if (!h.w) continue;
    const t = Date.parse(h.at);
    if (t > floor && now - t <= BAR_WINDOW_MS) who.add(h.p);
  }
  return who.size;
}
// Delivered times merged (the later per host), inside the window, bounded.
function mergeDelivered(a, b, now) {
  const by = new Map();
  for (const src of [a, b]) {
    if (!src || typeof src !== "object") continue;
    for (const [host, at] of (src instanceof Map ? src.entries() : Object.entries(src))) {
      const t = Date.parse(at);
      if (typeof host !== "string" || !host || host.length > 260 || !Number.isFinite(t) || now - t > BAR_WINDOW_MS) continue;
      const prev = by.get(host);
      if (!prev || Date.parse(prev) < t) by.set(host, String(at));
    }
  }
  return Object.fromEntries([...by.entries()].sort((x, y) => x[1].localeCompare(y[1])).slice(-PENDING_HOSTS_MAX));
}
// The newest PENDING_HOSTS_MAX hosts kept (Map or plain object).
function trimPending(m) {
  if (m instanceof Map) { while (m.size > PENDING_HOSTS_MAX) m.delete(m.keys().next().value); return m; }
  const keys = Object.keys(m);
  if (keys.length <= PENDING_HOSTS_MAX) return m;
  const newest = (k) => String((m[k] || []).at(-1)?.at || "");
  const keep = keys.sort((x, y) => newest(x).localeCompare(newest(y))).slice(-PENDING_HOSTS_MAX);
  return Object.fromEntries(keep.map((k) => [k, m[k]]));
}
// Pairs merged (latest time per pair), inside PAIR_EXCLUDE_MS, the newest
// PAIRS_MAX kept, as a plain object.
function mergePairs(a, b, now) {
  const by = new Map();
  for (const src of [a, b]) {
    if (!src || typeof src !== "object") continue;
    for (const [k, at] of (src instanceof Map ? src.entries() : Object.entries(src))) {
      const t = Date.parse(at);
      if (typeof k !== "string" || !k.startsWith(KEYED) || k.length > 300 || !Number.isFinite(t) || now - t > PAIR_EXCLUDE_MS) continue;
      const prev = by.get(k);
      if (!prev || Date.parse(prev) < t) by.set(k, String(at));
    }
  }
  return Object.fromEntries([...by.entries()].sort((x, y) => x[1].localeCompare(y[1])).slice(-PAIRS_MAX));
}
// Unscanned refusal times merged per host, inside the window, bounded.
function mergeTimes(a, b, now) {
  const set = new Set();
  for (const at of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    const t = Date.parse(at);
    if (Number.isFinite(t) && now - t <= UNSCANNED_WINDOW_MS) set.add(String(at));
  }
  return [...set].sort().slice(-UNSCANNED_PER_HOST_MAX);
}
function trimHosts(obj) {
  const keys = Object.keys(obj);
  if (keys.length <= PENDING_HOSTS_MAX) return obj;
  const keep = keys.sort((x, y) => String(obj[x].at(-1) || "").localeCompare(String(obj[y].at(-1) || ""))).slice(-PENDING_HOSTS_MAX);
  return Object.fromEntries(keep.map((k) => [k, obj[k]]));
}
function setPairs(obj) { pairs.clear(); for (const [k, v] of Object.entries(obj)) pairs.set(k, v); }

// The stored bars with any this replica holds only in memory (its write
// failed) added back, unless the host was lifted since.
function withOwnBars(b) {
  const sellers = { ...(b.sellers || {}) };
  const lifted = (host, at) => [...(Array.isArray(b.lifts) ? b.lifts : []), ...lifts].some((l) => l?.seller === host && Date.parse(l.at) >= Date.parse(at));
  for (const [host, v] of barred) if (!sellers[host] && !lifted(host, v.at)) sellers[host] = { at: v.at, pattern: v.pattern };
  return sellers;
}

function absorb(body) {
  if (!body || typeof body !== "object") return;
  const now = Date.now();
  if (Array.isArray(body.lifts)) lifts = body.lifts.slice(-EVENTS_MAX);
  for (const [host, v] of Object.entries(body.sellers || {})) if (!barred.has(host) && v && typeof v === "object") barred.set(host, { at: String(v.at || ""), pattern: String(v.pattern || "") });
  // A bar the stored document no longer holds was lifted by the operator.
  if (body.sellers && typeof body.sellers === "object") for (const host of [...barred.keys()]) if (!Object.prototype.hasOwnProperty.call(body.sellers, host)) barred.delete(host);
  if (body.pending && typeof body.pending === "object") {
    for (const [host, list] of Object.entries(body.pending)) if (Array.isArray(list)) pending.set(host, mergeHits(pending.get(host), list, now));
    trimPending(pending);
  }
  // Pairs and unscanned refusals: merged, and any older than a lift of their
  // host's bar dropped (a lift clears them on every replica).
  const merged = mergePairs(pairs, body.pairs, now);
  for (const k of Object.keys(merged)) { const host = k.slice(k.indexOf("|") + 1); if (Date.parse(merged[k]) <= liftedAt(host)) delete merged[k]; }
  setPairs(merged);
  if (body.unscanned && typeof body.unscanned === "object") for (const [host, list] of Object.entries(body.unscanned)) unscanned.set(host, mergeTimes(unscanned.get(host), list, now));
  for (const [host, list] of [...unscanned.entries()]) {
    const lift = liftedAt(host);
    const kept = list.filter((at) => Date.parse(at) > lift);
    if (kept.length) unscanned.set(host, kept); else unscanned.delete(host);
  }
  while (unscanned.size > PENDING_HOSTS_MAX) unscanned.delete(unscanned.keys().next().value);
  if (body.delivered && typeof body.delivered === "object") {
    const d = mergeDelivered(delivered, body.delivered, now);
    delivered.clear();
    for (const [host, at] of Object.entries(d)) delivered.set(host, at);
  }
  if (Array.isArray(body.events)) {
    const have = new Set(events.map((e) => `${e.at}|${e.seller}|${e.route}`));
    for (const e of body.events) if (e && !have.has(`${e.at}|${e.seller}|${e.route}`)) events.push(e);
    events = events.sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(-EVENTS_MAX);
  }
}

/** Read the stored bars and events (boot; not awaited on any request path). */
export async function loadPeopleDelivery() {
  try { absorb(await doc.load(null, { onLoad: absorb })); loaded = true; } catch { /* the document retries in the background */ }
}

/** True when an answer this router bought from the seller held a person's data. */
export function peopleDataBarred(ref) {
  const host = hostOf(ref);
  return !!host && barred.has(host);
}

/** True when this payer's answer at this seller held a hit inside
 *  PAIR_EXCLUDE_MS: the router does not route that payer there again. */
export function peopleDataExcluded(ref, payer, now = Date.now()) {
  const host = hostOf(ref);
  if (!host) return false;
  const at = pairs.get(pairKey(payer, host));
  if (!at) return false;
  const t = Date.parse(at);
  return Number.isFinite(t) && now - t <= PAIR_EXCLUDE_MS;
}

/** How many sellers this payer is excluded from right now (a count, so the
 *  router can resolve that many more candidates and still offer as many). */
export function excludedSellerCount(payer, now = Date.now()) {
  if (!pairs.size) return 0;
  const prefix = `${payerHash(payer)}|`;
  let n = 0;
  for (const [k, at] of pairs) if (k.startsWith(prefix) && now - Date.parse(at) <= PAIR_EXCLUDE_MS) n++;
  return n;
}
/** How many sellers are held out of dispatch for unscanned answers now. */
export function unscannedHeldCount(now = Date.now()) {
  let n = 0;
  for (const host of unscanned.keys()) if (unscannedHeld(host, now)) n++;
  return n;
}

/** True while UNSCANNED_MAX or more paid unscanned refusals at the seller
 *  stand inside UNSCANNED_WINDOW_MS: the router does not dispatch to it. */
export function unscannedHeld(ref, now = Date.now()) {
  const host = hostOf(ref);
  if (!host) return false;
  const list = unscanned.get(host);
  if (!list) return false;
  return list.filter((at) => now - Date.parse(at) <= UNSCANNED_WINDOW_MS).length >= UNSCANNED_MAX;
}

/** True while weak hits from WEAK_HOLD_MIN_PAYERS or more distinct payers
 *  stand at the seller inside BAR_WINDOW_MS with no delivered answer and no
 *  lift since: the router does not dispatch to it. */
export function weakHeld(ref, now = Date.now()) {
  const host = hostOf(ref);
  return !!host && weakPayers(host, now) >= WEAK_HOLD_MIN_PAYERS;
}
/** How many sellers are held out of dispatch for weak hits now. */
export function weakHeldCount(now = Date.now()) {
  let n = 0;
  for (const host of pending.keys()) if (weakPayers(host, now) >= WEAK_HOLD_MIN_PAYERS) n++;
  return n;
}

/** An answer the router bought from the seller was handed on: the seller's
 *  standing weak hits no longer count toward the hold. Nothing is written
 *  unless the seller has a weak hit standing, so an ordinary delivery costs
 *  one map read. Memory changes before the first await. Resolves
 *  { ok, cleared }, or false with no seller host. */
export async function noteDeliveredAnswer({ seller, now = Date.now() } = {}) {
  const host = hostOf(seller);
  if (!host) return false;
  if (weakPayers(host, now) === 0) return { ok: true, cleared: false };
  const at = new Date(now).toISOString();
  delivered.delete(host);
  delivered.set(host, at);
  while (delivered.size > PENDING_HOSTS_MAX) delivered.delete(delivered.keys().next().value);
  try {
    const r = await doc.update((body) => {
      const b = body && typeof body === "object" ? body : {};
      return { ...b, v: 1, sellers: withOwnBars(b), delivered: mergeDelivered(b.delivered, { [host]: at }, now) };
    });
    if (r?.ok !== false && r?.body) absorb(r.body);
    return { ok: r?.ok !== false, cleared: true };
  } catch (e) {
    console.warn(`[sor] people-delivery store write failed: ${String(e?.message || e).slice(0, 160)}`);
    return { ok: false, cleared: true };
  }
}

/** Record a hit: the event (host, route path, chain, pattern; never the
 *  answer), the payer-seller pair (that payer is not routed there again) and
 *  the hit toward the bar. The seller is barred once BAR_MIN_PAYERS distinct
 *  payers' answers, or BAR_MIN_HITS answers from any payers, held a hit
 *  inside BAR_WINDOW_MS. Memory changes before the first await, so the next
 *  request on this replica reads it. Resolves { ok, barred }, or false with
 *  no seller host. */
export async function barSellerForPeopleData({ seller, route, pattern, chain = null, payer = null, weak = false, now = Date.now() } = {}) {
  const host = hostOf(seller);
  if (!host) return false;
  const at = new Date(now).toISOString();
  let path = String(route || "");
  try { path = new URL(path).pathname; } catch { /* a route path already */ }
  const hit = { p: payerHash(payer), at, ...(weak ? { w: 1 } : {}) };
  const pk = pairKey(payer, host);
  const event = { at, seller: host, route: path.replace(/^(?:GET|POST|PUT|PATCH|DELETE)\s+/i, "").slice(0, 200), pattern: String(pattern || "").slice(0, 40), ...(chain ? { chain: String(chain).slice(0, 40) } : {}) };
  const hits = mergeHits(pending.get(host), [hit], now);
  pending.delete(host);
  pending.set(host, hits);
  trimPending(pending);
  pairs.delete(pk);
  pairs.set(pk, at);
  while (pairs.size > PAIRS_MAX) pairs.delete(pairs.keys().next().value);
  if (!barred.has(host) && barReached(hits)) barred.set(host, { at, pattern: event.pattern });
  events = [...events, event].slice(-EVENTS_MAX);
  try {
    const r = await doc.update((body) => {
      const b = body && typeof body === "object" ? body : {};
      const sellers = withOwnBars(b);
      const stored = { ...(b.pending && typeof b.pending === "object" ? b.pending : {}) };
      const merged = mergeHits(stored[host], [hit], now);
      delete stored[host];
      if (!sellers[host] && barReached(merged)) sellers[host] = { at, pattern: event.pattern };
      if (!sellers[host]) stored[host] = merged;
      return { ...b, v: 1, sellers, pending: trimPending(stored), pairs: mergePairs(b.pairs, { [pk]: at }, now), events: [...(Array.isArray(b.events) ? b.events : []), event].slice(-EVENTS_MAX) };
    });
    if (r?.ok !== false && r?.body) absorb(r.body);
    return { ok: r?.ok !== false, barred: barred.has(host), held: weakHeld(host, now) };
  } catch (e) {
    console.warn(`[sor] people-delivery store write failed: ${String(e?.message || e).slice(0, 160)}`);
    return { ok: false, barred: barred.has(host), held: weakHeld(host, now) };
  }
}

/** Count a paid unscanned refusal at a seller (an answer the router paid
 *  for and could not read in full). Memory changes before the first await.
 *  Resolves { ok, held }, or false with no seller host. */
export async function noteUnscannedAnswer({ seller, now = Date.now() } = {}) {
  const host = hostOf(seller);
  if (!host) return false;
  const at = new Date(now).toISOString();
  const list = mergeTimes(unscanned.get(host), [at], now);
  unscanned.delete(host);
  unscanned.set(host, list);
  while (unscanned.size > PENDING_HOSTS_MAX) unscanned.delete(unscanned.keys().next().value);
  try {
    const r = await doc.update((body) => {
      const b = body && typeof body === "object" ? body : {};
      const stored = { ...(b.unscanned && typeof b.unscanned === "object" ? b.unscanned : {}) };
      const merged = mergeTimes(stored[host], [at], now);
      delete stored[host];
      stored[host] = merged;
      return { ...b, v: 1, sellers: withOwnBars(b), unscanned: trimHosts(stored) };
    });
    if (r?.ok !== false && r?.body) absorb(r.body);
    return { ok: r?.ok !== false, held: unscannedHeld(host, now) };
  } catch (e) {
    console.warn(`[sor] people-delivery store write failed: ${String(e?.message || e).slice(0, 160)}`);
    return { ok: false, held: unscannedHeld(host, now) };
  }
}

/** The hourly prune: payer records (pairs, and hits toward a bar) past their
 *  window are deleted, here and in the stored document, even when no new hit
 *  is written. Never throws. Resolves { ok, removed } (removed: stored ones). */
export async function prunePeopleDelivery({ now = Date.now() } = {}) {
  const live = (o) => Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).map(([h, l]) => [h, mergeHits(l, null, now)]).filter(([, l]) => l.length));
  const size = (pr, pe) => Object.keys(pr || {}).length + Object.values(pe || {}).reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0);
  setPairs(mergePairs(pairs, null, now));
  for (const [h, l] of [...pending.entries()]) { const kept = mergeHits(l, null, now); if (kept.length) pending.set(h, kept); else pending.delete(h); }
  let removed = 0;
  try {
    const r = await doc.update((body) => {
      const b = body && typeof body === "object" ? body : {};
      const kept = { pairs: mergePairs(b.pairs, null, now), pending: live(b.pending) };
      removed = size(b.pairs, b.pending) - size(kept.pairs, kept.pending);
      const sellers = withOwnBars(b);
      const added = Object.keys(sellers).length > Object.keys(b.sellers || {}).length;
      return removed > 0 || added ? { ...b, v: 1, ...kept, sellers } : SKIP_UPDATE;
    });
    // Another replica's records are read here too, at most an hour late.
    if (r?.ok !== false && r?.body) absorb(r.body);
    return { ok: r?.ok !== false, removed };
  } catch { return { ok: false, removed: 0 }; }
}

/** The operator lifts a bar or a weak-hit hold: the seller is bought from
 *  again (its pairs, hits and unscanned refusals are cleared with it), and
 *  the lift is recorded with who lifted it, when and the operator's note.
 *  Returns { ok, lifted } (lifted false when the seller was neither barred
 *  nor held). */
export async function unbarSellerForPeopleData({ seller, note = "", by = "operator", now = Date.now() } = {}) {
  const host = hostOf(seller);
  if (!host) return { ok: false, lifted: false, error: "seller must be an origin, URL or host" };
  const wasHeld = weakHeld(host, now);
  const was = barred.has(host) || wasHeld;
  pending.delete(host);
  delivered.delete(host);
  unscanned.delete(host);
  const suffix = `|${host}`;
  for (const k of [...pairs.keys()]) if (k.endsWith(suffix)) pairs.delete(k);
  const lift = { at: new Date(now).toISOString(), seller: host, by: String(by).slice(0, 40), note: String(note ?? "").slice(0, 300), wasBarred: was, ...(wasHeld ? { wasHeld: true } : {}) };
  barred.delete(host);
  lifts = [...lifts, lift].slice(-EVENTS_MAX);
  try {
    const r = await doc.update((body) => {
      const b = body && typeof body === "object" ? body : {};
      const sellers = { ...(b.sellers || {}) };
      delete sellers[host];
      const stored = { ...(b.pending && typeof b.pending === "object" ? b.pending : {}) };
      delete stored[host];
      const un = { ...(b.unscanned && typeof b.unscanned === "object" ? b.unscanned : {}) };
      delete un[host];
      const pr = { ...(b.pairs && typeof b.pairs === "object" ? b.pairs : {}) };
      for (const k of Object.keys(pr)) if (k.endsWith(suffix)) delete pr[k];
      const dl = { ...(b.delivered && typeof b.delivered === "object" ? b.delivered : {}) };
      delete dl[host];
      return { ...b, v: 1, sellers, pending: stored, unscanned: un, pairs: pr, delivered: dl, lifts: [...(Array.isArray(b.lifts) ? b.lifts : []), lift].slice(-EVENTS_MAX) };
    });
    return { ok: r?.ok !== false, lifted: was, lift };
  } catch (e) {
    return { ok: false, lifted: was, lift, error: String(e?.message || e).slice(0, 160) };
  }
}

/** The operator view: every barred seller, the recent events and the lifts. */
export function peopleDeliveryReport() {
  const now = Date.now();
  return {
    loaded,
    lifts: [...lifts].reverse(),
    sellers: [...barred.entries()].map(([host, v]) => ({ seller: host, at: v.at, pattern: v.pattern })).sort((a, b) => a.at.localeCompare(b.at)),
    // Hosts with a hit not yet barred: the distinct payers and hits so far, never who.
    pending: [...pending.entries()].filter(([host, h]) => !barred.has(host) && h.length).map(([host, h]) => ({ seller: host, payers: new Set(h.map((x) => x.p)).size, hits: h.length, last: h.at(-1).at, ...(weakPayers(host, now) ? { weakPayers: weakPayers(host, now), held: weakHeld(host, now) } : {}) })),
    // Hosts with paid unscanned refusals inside the window, and whether they
    // are held out of dispatch.
    unscanned: [...unscanned.entries()].map(([host, list]) => ({ seller: host, refusals: list.filter((at) => now - Date.parse(at) <= UNSCANNED_WINDOW_MS).length, held: unscannedHeld(host, now), last: list.at(-1) })).filter((u) => u.refusals),
    // Payer-seller pairs not routed again: a count, never who.
    excludedPairs: pairs.size,
    events: [...events].reverse(),
  };
}

/** Tests only: a payer's key as stored. */
export const __payerHashForTests = payerHash;
/** Tests only: forget the in-memory state. */
export function __resetPeopleDeliveryForTests() { barred.clear(); pending.clear(); pairs.clear(); unscanned.clear(); delivered.clear(); events = []; lifts = []; }
