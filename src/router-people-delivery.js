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
// only, so the bar rests on unambiguous person evidence alone.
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
//                    personStructure below);
//                    A list whose lines only spaces divide ("Jane Doe CEO
//                    415-555-0130") is one too, weak (see spacedRows);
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
import { createHash } from "node:crypto";
import { createJsonDocument } from "./json-document.js";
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
function keyWords(k) {
  return normKey(k).slice(0, 200).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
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
const normKey = (k) => String(k).replace(/\p{Cf}/gu, "");
function keyCore(k) {
  const x = normKey(k);
  const sep = (c) => c === 32 || c === 95 || c === 45 || c === 9 || c === 10 || c === 13;
  let i = 0, j = x.length - 1;
  while (i <= j && sep(x.charCodeAt(i))) i++;
  while (j >= i && sep(x.charCodeAt(j))) j--;
  return x.slice(i, j + 1);
}
const PERSON_KEY_RE = /(?:(?:first|last|full|given|family|contact|person|sur)[ _-]?name|name|person|contact|employee|member|executive|officer|job[ _-]?title|position|role|seniority|designation|job|department|direct[ _-]?(?:phone|dial|line|email)|mobile|cell|phone|email|personal[ _-]?(?:email|phone)|work[ _-]?email)$/i;

// The answer as bounded text: a string as is, anything else walked key by
// key ("key":"value" pairs, the shape the field patterns read) until SCAN_MAX
// characters are gathered. Iterative, so a deep answer costs its size. With
// { onOverflow }, it is called when the text stops before the answer's end
// (a value cut, or values left unread). With { weak }, a
// LinkedIn profile URL in a results list's url/link field is collected there
// instead of in the text.
export function answerText(body, max = SCAN_MAX, { weak = null, onOverflow = null, nodesMax = SCAN_NODES_MAX } = {}) {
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
  // [key, value, the value is an array element, the value's parent is one]
  const stack = [[null, body, false, false]];
  let seen = 0;
  while (stack.length && size < max && seen < nodesMax) {
    seen++;
    const [key, v, isItem, inItem] = stack.pop();
    // The whole key, never clipped (its length counts in the text budget),
    // with format characters dropped and quotes blanked like a value's.
    const k = key == null ? "" : `"${normKey(key).replace(/["\\]/g, " ")}":`;
    if (v && typeof v === "object") {
      if (k) push(`${k} `);
      if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push([null, v[i], true, false]);
      else {
        const entries = Object.entries(v);
        const resultItem = isItem && !entries.some(([ek]) => PERSON_KEY_RE.test(keyCore(ek)));
        for (let i = entries.length - 1; i >= 0; i--) stack.push([entries[i][0], entries[i][1], false, resultItem]);
      }
    } else if (typeof v === "string") {
      const t = v.length > max ? v.slice(0, max) : v;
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
const ROLE_NAME_KEY_RE = /^([\s\S]*?)(?:name|full[ _-]?name|person|contact|employee|member|executive|officer)$/i;
const ROLE_JOB_KEY_RE = /^([\s\S]*?)(?:job[ _-]?title|title|position|role|seniority|designation|job)$/i;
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
const normValue = (x) => String(x).replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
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
  return core.length <= 80 && PERSON_NAME_RE.test(core) && !COMPANY_WORD_RE.test(core) && !JOB_VALUE_RE.test(core);
}
// A value written in capitals (no lowercase letter) read in title case; any
// other value as it is. Values of at most 80 characters only.
const LOWER_RE = /\p{Ll}/u;
function titleCased(core) {
  if (core.length > 80 || core.length < 2 || LOWER_RE.test(core)) return core;
  return core.toLowerCase().replace(/(^|[ '\u2019-])(\p{Ll})/gu, (_, a, b) => a + b.toUpperCase());
}
// HTML entities a value may hide a name behind, decoded (bounded patterns).
const ENTITY_RE = /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z]{2,8});/g;
const NAMED_ENTITIES = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", ensp: " ", emsp: " ", thinsp: " ", ndash: "\u2013", mdash: "\u2014", rsquo: "\u2019", lsquo: "\u2018" };
function decodeEntities(s) {
  if (s.indexOf("&") < 0) return s;
  return s.replace(ENTITY_RE, (m, e) => {
    if (e[0] !== "#") return NAMED_ENTITIES[e.toLowerCase()] ?? m;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });
}
// A record's job value: a job word in a value of at most 80 characters once
// padding is dropped (a page or product title longer than that is not a job).
const jobValue = (x) => { const core = lettersCore(normValue(x)); return core.length <= 80 && JOB_VALUE_RE.test(core); };

// A person's contact channel in a piece of text, found by one forward pass
// with no regular expression: a phone number (a run of digits and phone
// punctuation holding 7 to 15 digits) or an address that is not a role
// inbox. Each character is read at most twice (an address's local part is
// read back from its "@" at most 64 characters, and never past the previous
// "@"), so the cost is the text's length.
const isLocalC = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 95 || c === 37 || c === 43 || c === 45;
const isDomainC = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46;
const isPhoneC = (c) => (c >= 48 && c <= 57) || c === 32 || c === 40 || c === 41 || c === 46 || c === 45 || c === 47 || c === 43;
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
// The cells of a value, by one pass: split on line breaks, tabs, commas,
// semicolons, pipes, a spaced dash or slash, a bracket after a word ("Jane
// Doe (Owner)"), a closing bracket, an HTML tag (skipped, an address it holds
// kept as a cell of its own), a sentence's
// end and a colon. Every character is read once.
function cellsOf(s, budget) {
  budget.spend(s.length + 1);
  const out = [];
  let start = 0;
  const end = (i) => { if (i > start) out.push(s.slice(start, i)); };
  let noClose = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10 || c === 13) { end(i); out.push(LINE); start = i + 1; continue; }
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
    if (!cut && c === 46 && i + 1 < s.length && s.charCodeAt(i + 1) === 32 && i > 0 && s.charCodeAt(i - 1) >= 97 && s.charCodeAt(i - 1) <= 122) { end(i); out.push(SENTENCE); start = i + 2; i += 1; continue; }
    if (!cut && c === 58 && i + 1 < s.length && s.charCodeAt(i + 1) === 32) cut = 2;
    if (cut) { end(i); start = i + cut; i += cut - 1; }
  }
  end(s.length);
  return out;
}

// ---------------------------------------------------------------------------
// A lead list whose lines divide their parts by spaces alone ("Jane Doe CEO
// 415-555-0130", "CEO Jane Doe <jdoe@acme.example>") reads as one cell, so
// the atoms below never see its name. Each line is read here as the text
// between its contacts: a row is a piece that is nothing but a name with a
// job before or after it (or a name, with the job past the contact), beside a
// contact. A business is listed in the same shape ("Blue Ridge Realtor
// 828-555-0100"), so a row counts only with evidence that the name is a
// person's: an officer's title next to it, a common given name first, or an
// address that is the person's own. One row with an officer's title is a lead
// record; of any other, two rows naming different people. Both are weak.
// A profession that advertises to the public under its holder's own name
// (PUBLIC_PRACTICE: "Jane Doe Attorney 415-555-0130") is a directory listing,
// what a buyer asking for a local attorney paid for, and is not counted here.
const ROW_PIECE_MAX = 100;
const ROW_LINE_MAX = 64 * 1024;
const OFFICER = /^(?:(?:co-?)?founder|ceo|cfo|cto|coo|cmo|cio|ciso|cro|cpo|[es]?vp|avp|(?:(?:senior|executive) )?vice president|president|managing (?:director|partner)|head of|chief [a-z]+(?: [a-z]+)? officer|chair(?:man|woman|person))(?:$|[^a-z])/i;
const PUBLIC_PRACTICE = /(?:^|[^a-z])(?:attorney|lawyer|solicitor|notary|realtor|(?:real estate|insurance|travel|letting|estate) (?:agent|broker)|mortgage broker|dentist|doctor|physician|surgeon|pharmacist|therapist|psychologist|veterinarian|nurse|accountant|bookkeeper|electrician|plumber|contractor|mechanic|carpenter|photographer|tutor)(?:$|[^a-z])/i;
// A rank beside the profession places its holder inside a company.
const COMPANY_RANK = /(?:^|[^a-z])(?:senior|junior|sr|jr|staff|lead|head|chief|manager|director|supervisor|coordinator|corporate)(?:$|[^a-z])/i;
// A first word that opens an instruction, a desk or a place, never a person.
const NOT_A_GIVEN_NAME = /^(?:call|contact|email|mail|phone|text|ask|reach|visit|customer|client|member|service|press|public|media|general|main|toll|free|your|our|the|an|for|to|or|and|please|new|north|south|east|west|san|santa|los|las|el|la|fort|port|mount|lake|saint|st|our|small|business|former|deputy|assistant|acting|interim)$/i;
// Common given names, none of them also a common place or business word.
const GIVEN = new Set(("aaron abdul abigail adam adrian ahmed aisha alan albert alejandro alex alexander alexandra ali alice alicia alison allison amanda amir amit amy ana andrea andreas andrew andy angela anita anjali ann anna anne anthony antonio arjun arthur ashley barbara ben benjamin beth betty bill bob brandon brenda brian bruce carl carla carlos carol caroline catherine charles chen chloe chris christina christine christopher claire cynthia dan daniel daniela danielle dave david deborah debra deepak dennis diana diane diego dmitri donald donna doug douglas ed edward elena elizabeth emily emma eric erik erin ethan eva evan fatima felix fernando francisco frank gabriel gary george gerald giovanni giulia greg gregory hannah hans harry heather helen henry hiroshi howard ian ibrahim igor isabel isabella ivan jack jacob jaime jake james jamie jan jane janet jason javier jean jeff jeffrey jennifer jenny jeremy jerry jessica jim joan joe joel johan johannes john jonathan jorge jose joseph joshua juan judith judy julia julian julie justin karen karl katherine kathleen katie kavita keith kelly ken kenneth kevin kim klaus kumar kyle lars laura lauren leah lee leila leo leonardo liam linda lisa liz lucas lucia luis luke marco margaret maria marie mark markus martin mary mateo matt matthew megan mehmet mei melissa michael michelle miguel mike mohamed mohammed monica muhammad nancy natalie natasha nathan neha nicholas nick nicole nikhil noah olga oliver olivia omar oscar pablo pamela patricia patrick paul pedro peter philip pierre priya rachel rahul raj rajesh ralph ramesh raymond rebecca ricardo richard rick rob robert roberto roger ronald rosa ruth ryan sam samantha samuel sandra sanjay sara sarah sergei sergio sharon sofia sophia sophie stefan stephanie stephen steve steven sunil susan suresh sven svetlana tanya teresa theresa thomas tim timothy tina todd tom tony tyler vanessa vikram vincent vladimir walter wei wendy will william yuki yusuf zoe").split(" "));
const ROW_LABEL = /(^|[^a-z])(?:name|title|role|position|job|phone|tel|telephone|mobile|cell|e-?mail) ?[:=]/gi;
const ROW_TAG = /<\/?[a-z][a-z0-9]{0,15}(?:\s[^<>@]{0,400})?>/gi;
const ROW_MARKS = /[\t;|~"\u2022\u00b7\u2192*_]|,(?!\d)/g;
const ROW_EDGE_WORD = /(?:^| )(?:tel|telephone|phone|ph|mobile|cell|email|e-mail|call|at)\.?$/i;
const HONORIFIC = /^(?:mr|mrs|ms|mx|dr|prof)\.? /i;
// Whether a run of digits and phone punctuation is a phone number and not a
// date, a span of years, an IP address or a plain count.
function phoneRun(run) {
  const x = run.replace(/^[ ()./-]+|[ (./-]+$/g, "");
  const d = x.replace(/\D/g, "");
  if (/^(?:19|20)\d{2}([-./ ])\d{1,2}\1\d{1,2}/.test(x) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(x)) return false;
  if (/^\d+$/.test(x)) return /^1?[2-9]\d{2}[2-9]\d{6}$/.test(x);
  if (d.length === 7) return /^\d{3}[-. ]\d{4}$/.test(x);
  // Two numbers side by side (an office line and a mobile) read as one run.
  return d.length >= 9 && (d.length <= 15 || (d.length >= 20 && d.length <= 22));
}
// The contacts of a line, in order: [start, end, local part or null].
function rowContacts(s) {
  const out = [];
  let from = -1, digits = 0, past = 0;
  for (let i = 0; i <= s.length; i++) {
    const c = i < s.length ? s.charCodeAt(i) : -1;
    if (c >= 0 && isPhoneC(c)) { if (from < 0) from = i; if (c >= 48 && c <= 57) digits++; continue; }
    if (from >= 0) {
      if (digits >= 7 && digits <= 22 && i - from <= 60 && phoneRun(s.slice(from, i))) { out.push([from, i, null]); past = i; }
      from = -1; digits = 0;
    }
    if (c !== 64) continue;
    let a = i, b = i + 1, dot = false;
    while (a > past && i - a < 64 && isLocalC(s.charCodeAt(a - 1))) a--;
    while (b < s.length && b - i <= 253 && isDomainC(s.charCodeAt(b))) { if (s.charCodeAt(b) === 46 && b > i + 1) dot = true; b++; }
    const local = s.slice(a, i).toLowerCase().split("+")[0];
    if (dot && local && !GENERIC.has(local.split(/[._-]/)[0])) { out.push([a, b, local]); past = b; i = b - 1; }
  }
  return out;
}
// A piece that is a name alone, or a name and a job: { name, job }, or null.
function nameAndJob(piece) {
  let x = piece.trim();
  if (!x || x.length > ROW_PIECE_MAX) return null;
  x = lettersCore(x).replace(ROW_EDGE_WORD, "").replace(HONORIFIC, "");
  const t = x.split(" ").filter(Boolean);
  if (t.length < 2 || t.length > 12) return null;
  const person = (w) => !NOT_A_GIVEN_NAME.test(w[0]) && personNameValue(w.join(" "));
  // The shortest name first: "Jane Doe Acme Corp CEO" names Jane Doe.
  for (let n = 2; n <= 4 && n < t.length; n++) {
    const rest = t.slice(n).join(" "), lead = t.slice(0, -n).join(" ");
    if (person(t.slice(0, n)) && jobValue(rest)) return { name: t.slice(0, n), job: rest };
    if (person(t.slice(-n)) && jobValue(lead)) return { name: t.slice(-n), job: lead };
  }
  return t.length <= 4 && person(t) ? { name: t, job: null } : null;
}
// Whether an address's local part is the person's own by its shape: the last
// name after an initial or beside a separator (jdoe@, doe.j@). The name's
// words run together (blueridge@) is how a business writes its own.
function ownAddress(local, name) {
  const w = name.filter((x) => !x.endsWith(".")).map((x) => x.toLowerCase());
  return localNamesPerson(local, w) && (local === w[0][0] + w[w.length - 1] || /[._-]/.test(local));
}
/** The people a value's spaced lines list: { officer } when one row names an
 *  officer, and into `people` each other row's name. Linear in the value. */
function spacedRows(v, people, echoed, budget) {
  for (const raw of v.split(/[\r\n]+/)) {
    if (raw.length < 12 || raw.length > ROW_LINE_MAX || raw.indexOf(" ") < 0 || !/\d{4}|@/.test(raw)) continue;
    budget.spend(raw.length * 10);
    const line = normValue(raw.replace(ROW_TAG, " ").replace(ROW_LABEL, "$1 ").replace(ROW_MARKS, " "));
    const found = rowContacts(line);
    for (let i = 0; i <= found.length && found.length; i++) {
      const piece = line.slice(i ? found[i - 1][1] : 0, i < found.length ? found[i][0] : line.length);
      if (piece.length < 5 || piece.length > ROW_PIECE_MAX) continue;
      budget.spend(ATOM_UNITS + piece.length * 12);
      const row = nameAndJob(piece);
      if (!row) continue;
      // The name alone, its job past the contact ("Jane Doe 415-555-0130 CEO").
      if (!row.job && i < found.length) {
        const next = lettersCore(line.slice(found[i][1], Math.min(found[i + 1]?.[0] ?? line.length, found[i][1] + ROW_PIECE_MAX)));
        if (next && next.split(" ").length <= 6 && jobValue(next)) row.job = next;
      }
      const name = row.name.join(" ");
      if (echoed(line) || (echoed(name) && (!row.job || echoed(row.job)))) continue;
      const own = [found[i - 1], found[i]].some((c) => c?.[2] && ownAddress(c[2], row.name));
      if (row.job && OFFICER.test(row.job)) return true;
      if (row.job && PUBLIC_PRACTICE.test(row.job) && !COMPANY_RANK.test(row.job)) continue;
      if ((row.job || own) && (own && row.job || GIVEN.has(row.name[0].toLowerCase()))) people.add(name.toLowerCase());
      if (people.size >= 2) return true;
    }
  }
  return false;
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
  if (to - from < 3) return false;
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

/** What an answer holds of a person read through its structure: `row` when
 *  a lead record stands anywhere in it (see above), `record` when a record
 *  names a person beside that person's job (the weak person_role_record).
 *  Reading goes on past a weak match, so a weak one first never hides a
 *  strong one. Iterative; bounded by nodes visited (`onOverflow` when the
 *  bound leaves any unread) and by the work budget (throws ScanBudgetSpent,
 *  or ends at the weak match already found). */
export function personStructure(body, echoed = () => false, { onOverflow = null, budget = workBudget() } = {}) {
  const out = { row: false, record: false, pattern: null };
  try { return readStructure(body, echoed, out, onOverflow, budget); }
  catch (e) { if (out.row && e instanceof ScanBudgetSpent) return out; throw e; }
}
function readStructure(body, echoed, out, onOverflow, budget) {
  const people = new Set();
  // The newest atom index of each piece, with what the hit needs of it.
  // Atoms of one container (a record's keys and values, an array's values,
  // one line of delimited text) are one group: pieces in the same group are
  // near however far apart, so padding a row does not part them.
  let at = -1, group = 0, groups = 0, src = 0, srcs = 0;
  let name = null, job = null, contact = null, word = null;
  // The newest names: a record may name more than one person, and an address
  // carries the name of the one it belongs to.
  const names = [];
  const setName = (n) => { name = n; names.push(n); if (names.length > LEAD_WINDOW) names.shift(); };
  const near = (x) => x && (at - x.at <= LEAD_WINDOW || x.group === group);
  // A match whose pieces all came from one piece of running text (a value
  // that is prose, not a table) is weak: withheld, never a reason to bar.
  const prose = (...xs) => xs.every((x) => x.src && x.src === xs[0].src);
  // A strong match ends the read. A weak one is kept and the read goes on
  // with its pieces dropped, so a later match stands on its own evidence.
  const strong = () => out.row && !out.prose;
  const hit = (pattern, weak) => {
    if (out.row && weak) return;
    out.row = true; out.pattern = pattern; out.prose = weak;
    if (weak) { name = job = contact = word = null; names.length = 0; }
  };
  const check = () => {
    if (!near(name)) return;
    const of = near(contact) && contact.kind === "email" ? names.findLast((n) => near(n) && !(n.sent && contact.sent) && localNamesPerson(contact.local, n.words)) : null;
    if (of) return hit("person_contact", prose(of, contact));
    if (near(job) && near(contact) && !(name.sent && job.sent)) hit("person_role_row", prose(name, job, contact));
  };
  // A cell's letters core (padding and format characters dropped) read as
  // a name; `sent` reads whether the router sent it.
  const nameAtom = (raw, sent, { words: singleWords = true } = {}) => {
    if (raw.length > 80 || raw.length < 2) return false;
    const core = titleCased(raw);
    if (PERSON_NAME_RE.test(core) && !COMPANY_WORD_RE.test(core) && !JOB_VALUE_RE.test(core)) { setName({ at, group, src, words: core.split(" ").filter((w) => !w.endsWith(".")), sent: sent() }); return true; }
    if (LAST_FIRST_RE.test(core)) { const [l, f] = core.split(", "); if (!COMPANY_WORD_RE.test(core) && !JOB_VALUE_RE.test(core)) { setName({ at, group, src, words: [f, l], sent: sent() }); return true; } }
    // A first and a last name in columns of their own: joined when they are
    // at most two atoms apart or in one container (a middle-name column or
    // blank cells between them), the first of the container's words kept.
    if (singleWords && NAME_WORD_RE.test(core) && !COMPANY_WORD_RE.test(core) && !JOB_VALUE_RE.test(core)) {
      const w = { at, group, w: core, src, sent: sent() };
      const joined = word && (at - word.at <= 2 || word.group === group);
      if (joined) setName({ at, group, src: word.src === src ? src : 0, words: [word.w, core], sent: word.sent && w.sent });
      if (!word || word.group !== group || !joined) word = w;
      return joined;
    }
    return false;
  };
  // One value atom (a cell): name, job or contact. Charged a fixed cost per
  // atom (its allocations and pattern calls) and its length per pass.
  const valueAtom = (s, businessKey) => {
    at++;
    budget.spend(ATOM_UNITS + s.length * 4);
    const core = lettersCore(normValue(s));
    const sentOf = () => echoed(core) || echoed(s);
    if (nameAtom(core, sentOf)) { check(); return strong(); }
    if (core.length <= 80 && JOB_VALUE_RE.test(core)) { job = { at, group, src, sent: sentOf() }; check(); return strong(); }
    if (!businessKey) {
      const c = contactIn(s);
      if (c) { contact = { at, group, src, kind: c.kind, local: c.local || null, sent: c.address ? echoed(c.address) : sentOf() }; check(); }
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
  const scalar = (v, businessKey) => {
    if (typeof v === "string") {
      budget.spend(v.length * 2 + 1);
      v = decodeEntities(v);
      if (!out.row && !businessKey && spacedRows(v, people, echoed, budget)) hit("person_role_row", true);
      const cells = cellsOf(v, budget);
      const outer = group;
      // Each line is a row (a table, or a line shaped as one) or running
      // text; the pieces of running text share one source id, so a match
      // inside it is weak.
      const table = tabular(v, cells);
      let from = 0;
      const lineSrc = (to) => (!table && to - from > 1 && !rowShaped(cells, from, to) ? ++srcs : 0);
      let to = cells.indexOf(LINE); if (to < 0) to = cells.length;
      src = lineSrc(to);
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (c === SENTENCE) continue;
        if (c === LINE) {
          group = ++groups;
          from = i + 1; to = cells.indexOf(LINE, from); if (to < 0) to = cells.length;
          src = lineSrc(to);
          continue;
        }
        if (valueAtom(c, businessKey)) return true;
      }
      group = outer;
      src = 0;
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
  // [key, value, the key is a business's, the group of the container]
  const stack = [[null, body, false, 0]];
  let seen = 0;
  while (stack.length && seen < ROLE_RECORD_NODES_MAX) {
    seen++;
    // A node's fixed cost here and in the text walk before it.
    budget.spend(NODE_UNITS);
    const [key, v, biz, g] = stack.pop();
    group = g;
    if (key != null && keyAtom(key)) return out;
    if (!v || typeof v !== "object") { if (scalar(v, biz)) return out; continue; }
    if (Array.isArray(v)) {
      if (v.length > ROLE_RECORD_NODES_MAX && onOverflow) onOverflow();
      const own = ++groups;
      for (let i = Math.min(v.length, ROLE_RECORD_NODES_MAX) - 1; i >= 0; i--) stack.push([null, v[i], biz, own]);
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
        if (roleKey(ROLE_NAME_KEY_RE, k) && personNameValue(x)) { named = true; if (!nameSent && echoed(normValue(x))) nameSent = true; }
        else if (roleKey(ROLE_JOB_KEY_RE, k) && jobValue(x)) { hasJob = true; if (!jobSent && echoed(normValue(x))) jobSent = true; }
      }
      if (named && hasJob && !(nameSent && jobSent)) out.record = true;
    }
    const own = ++groups;
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i];
      budget.spend(k.length + 1);
      stack.push([k, v[k], businessKey(k), own]);
    }
  }
  if (stack.length && onOverflow) onOverflow();
  return out;
}
/** Whether an answer holds a record naming a person beside that person's job. */
export function holdsPersonRoleRecord(body, echoed = () => false, opts = {}) {
  return personStructure(body, echoed, opts).record;
}

/** The first person-shaped pattern an answer holds, or null. Never throws.
 *  `sent` is what the router sent the seller (params, the URL): a match
 *  that echoes it is never a hit (see above). An answer the scan could not
 *  read to its end is { pattern: UNSCANNED, unscanned: true }: not
 *  delivered, and never a reason to bar the seller. */
export function scanPersonData(body, { sent = null, workMax = SCAN_WORK_MAX, onWork = null } = {}) {
  let text, echoed, complete = true;
  const weak = [];
  const onOverflow = () => { complete = false; };
  const unscanned = { pattern: UNSCANNED, unscanned: true };
  const budget = workBudget(workMax);
  const done = (r) => { if (onWork) onWork(budget.used); return r; };
  try {
    echoed = echoCheck(sent == null ? null : sentStrings(sent));
    text = answerText(body, SCAN_MAX, { weak, onOverflow });
    budget.spend(text.length);
  } catch (e) { return done(e instanceof ScanBudgetSpent ? { ...unscanned, budget: true } : unscanned); }
  if (!complete) return done(unscanned);
  if (!text) return done(null);
  let structure;
  try { structure = personStructure(body, echoed, { onOverflow, budget }); } catch (e) { return done(e instanceof ScanBudgetSpent ? { ...unscanned, budget: true } : unscanned); }
  // A lead record found inside running text (an article's sentence) is
  // withheld but weak: it excludes the payer and never bars the seller. The
  // field patterns are still read after it: a strong one beside it wins.
  const weakRow = structure.row && structure.prose ? { pattern: structure.pattern, weak: true, prose: true } : null;
  if (structure.row && !weakRow) return done({ pattern: structure.pattern || "person_role_row" });
  if (!complete) return done(weakRow || unscanned);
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
    EMAIL_RE.lastIndex = 0;
    for (let m = EMAIL_RE.exec(text); m; m = EMAIL_RE.exec(text)) {
      budget.spend(m[0].length * 2 + 8);
      if (personalLocalPart(m[0].split("@")[0]) && wholeValue(m) && !echoed(m[0])) return done({ pattern: "personal_email" });
    }
  } catch (e) { return done(weakRow || (e instanceof ScanBudgetSpent ? { ...unscanned, budget: true } : unscanned)); }
  if (weakRow) return done(weakRow);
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
let events = [];
let loaded = false;

let lifts = [];

// A payer key as stored: a short hash, never the wallet or address itself.
// No payer key is one anonymous key, so it counts once.
function payerHash(payer) {
  return createHash("sha256").update(`people-bar\n${String(payer || "anonymous")}`).digest("hex").slice(0, 16);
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
    if (!h || typeof h.p !== "string") continue;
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
      if (typeof k !== "string" || k.length > 300 || !Number.isFinite(t) || now - t > PAIR_EXCLUDE_MS) continue;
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
      const sellers = { ...(b.sellers || {}) };
      const stored = { ...(b.pending && typeof b.pending === "object" ? b.pending : {}) };
      const merged = mergeHits(stored[host], [hit], now);
      delete stored[host];
      if (!sellers[host] && barReached(merged)) sellers[host] = { at, pattern: event.pattern };
      if (!sellers[host]) stored[host] = merged;
      return { ...b, v: 1, sellers, pending: trimPending(stored), pairs: mergePairs(b.pairs, { [pk]: at }, now), events: [...(Array.isArray(b.events) ? b.events : []), event].slice(-EVENTS_MAX) };
    });
    if (r?.ok !== false && r?.body) absorb(r.body);
    return { ok: r?.ok !== false, barred: barred.has(host) };
  } catch (e) {
    console.warn(`[sor] people-delivery store write failed: ${String(e?.message || e).slice(0, 160)}`);
    return { ok: false, barred: barred.has(host) };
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
      return { ...b, v: 1, unscanned: trimHosts(stored) };
    });
    if (r?.ok !== false && r?.body) absorb(r.body);
    return { ok: r?.ok !== false, held: unscannedHeld(host, now) };
  } catch (e) {
    console.warn(`[sor] people-delivery store write failed: ${String(e?.message || e).slice(0, 160)}`);
    return { ok: false, held: unscannedHeld(host, now) };
  }
}

/** The operator lifts a bar: the seller is bought from again (its pairs and
 *  unscanned refusals are cleared with it), and the lift is recorded with
 *  who lifted it, when and the operator's note. Returns { ok, lifted }
 *  (lifted false when the seller was not barred). */
export async function unbarSellerForPeopleData({ seller, note = "", by = "operator", now = Date.now() } = {}) {
  const host = hostOf(seller);
  if (!host) return { ok: false, lifted: false, error: "seller must be an origin, URL or host" };
  const was = barred.has(host);
  pending.delete(host);
  unscanned.delete(host);
  const suffix = `|${host}`;
  for (const k of [...pairs.keys()]) if (k.endsWith(suffix)) pairs.delete(k);
  const lift = { at: new Date(now).toISOString(), seller: host, by: String(by).slice(0, 40), note: String(note ?? "").slice(0, 300), wasBarred: was };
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
      return { ...b, v: 1, sellers, pending: stored, unscanned: un, pairs: pr, lifts: [...(Array.isArray(b.lifts) ? b.lifts : []), lift].slice(-EVENTS_MAX) };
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
    pending: [...pending.entries()].filter(([host, h]) => !barred.has(host) && h.length).map(([host, h]) => ({ seller: host, payers: new Set(h.map((x) => x.p)).size, hits: h.length, last: h.at(-1).at })),
    // Hosts with paid unscanned refusals inside the window, and whether they
    // are held out of dispatch.
    unscanned: [...unscanned.entries()].map(([host, list]) => ({ seller: host, refusals: list.filter((at) => now - Date.parse(at) <= UNSCANNED_WINDOW_MS).length, held: unscannedHeld(host, now), last: list.at(-1) })).filter((u) => u.refusals),
    // Payer-seller pairs not routed again: a count, never who.
    excludedPairs: pairs.size,
    events: [...events].reverse(),
  };
}

/** Tests only: forget the in-memory state. */
export function __resetPeopleDeliveryForTests() { barred.clear(); pending.clear(); pairs.clear(); unscanned.clear(); events = []; lifts = []; }
