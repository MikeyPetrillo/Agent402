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
  + "repo package employer hiring player club agency group hq main general support reception frontdesk switchboard corporate corp headquarters").split(" "));
// The key's words: its first 200 characters, split at separators and at a
// lowercase-to-capital step, lowercased (two linear replaces and a split).
function keyWords(k) {
  return normKey(k).slice(0, 200).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
}
// One lowercase word or number (most keys): looked up as it is, no split.
const ONE_WORD_KEY_RE = /^[a-z0-9]{1,40}$/;
const businessKey = (k) => (ONE_WORD_KEY_RE.test(k) ? BUSINESS_WORDS.has(k) : keyWords(k).some((w) => BUSINESS_WORDS.has(w)));
// A key whose last word names a person (hiring_manager, company_contact,
// account_owner): its value may be a person's name whatever business word
// comes before. company, employer and company_name end in none.
const PERSON_END_WORDS = new Set("contact manager owner head lead director officer rep representative recruiter founder cofounder ceo cto cfo coo president chair chairman executive exec principal partner person people employee member staff admin administrator supervisor buyer agent author".split(" "));
const personEnd = (k) => { if (k == null) return false; const w = keyWords(String(k)).filter(Boolean); if (w[w.length - 1] === "name") w.pop(); return w.length > 1 && PERSON_END_WORDS.has(w[w.length - 1]); };
// A key that names an employer (company, employer, hiring_company): a value
// under it is a business's name, never a person's, unless the key ends in a
// word for a person (company_contact). Any other business key (partner, host,
// team, account) may still hold a person's name. Read once per key.
const EMPLOYER_WORDS = new Set("company companies employer employers organization organisation org firm business brand hiring store shop agency".split(" "));
let employerKeyOf = null, employerIs = false;
function employerKey(k) {
  if (k == null) return false;
  if (k !== employerKeyOf) { employerKeyOf = k; employerIs = String(k).length <= 80 && keyWords(String(k)).some((w) => EMPLOYER_WORDS.has(w)) && !personEnd(k); }
  return employerIs;
}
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
      const t = unhidden(v.length > max ? v.slice(0, max) : v);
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
const COMPANY_WORD_RE = /(?:^|[^a-z])(?:inc|corp|corporation|llc|ltd|limited|plc|gmbh|company|group|holding|holdings|partners|ventures?|labs?|systems|solutions|technologies|technology|industries|services|consulting|associates|agency|studios?|foundation|institute|university|bank|capital|media|networks?|software|enterprises|international|global|department|dept|team|office|desk|sales|support|service|care|relations|resources|inquiries|enquiries|reception|reservations|hotels?|restaurants?|cafe|clinic|hospital|school|store|shop|status|line|billing|questions|orders?|info|information|help|helpdesk)(?:$|[^a-z])/i;
// A name in a script with no capitals (Chinese, Japanese, Korean, Arabic,
// Hebrew, the Indic scripts, Thai): nothing in its shape says a person, so it
// is one only under a key that names a person, and never with a business word.
// Han, kana and Hangul: two to six letters, a space or a middle dot allowed;
// any other: two to six words. A company's own name can have the same shape, so
// a lead row that rests on such a name is weak: withheld, never a reason to bar.
const UNCASED_NAME_RE = /^(?:[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u30fc]{1,4}[ \u3000\u30fb\u00b7]?[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u30fc]{1,6}|\p{sc=Hangul}{1,3} ?\p{sc=Hangul}{1,3}|[\p{Lo}\p{M}\p{sc=Georgian}'\u2019-]{2,20}(?: [\p{Lo}\p{M}\p{sc=Georgian}'\u2019-]{2,20}){1,5})$/u;
const UNCASED_BUSINESS_RE = /\u524d\u53f0|\u524d\u81fa|\u5ba2\u670d|\u5ba2\u6236|\u5ba2\u6237|\u670d\u52a1|\u670d\u52d9|\u54a8\u8be2|\u8aee\u8a62|\u71b1\u7dda|\u70ed\u7ebf|\u603b\u673a|\u7e3d\u6a5f|\u53d7\u4ed8|\u7a93\u53e3|\u4ee3\u8868\u96fb\u8a71|\u4eba\u4e8b|\u7dcf\u52d9|\u8d22\u52a1|\u8ca1\u52d9|\u552e\u540e|\u552e\u5f8c|\uace0\uac1d|\uc0c1\ub2f4|\uc548\ub0b4|\uc811\uc218|\ubb38\uc758|\ub300\ud45c\uc804\ud654|\uc778\uc0ac\ud300|\u0627\u0644\u0627\u0633\u062a\u0642\u0628\u0627\u0644|\u062e\u062f\u0645\u0629|\u05e9\u05d9\u05e8\u05d5\u05ea|\u79d1\u6280|\u6280\u8853|\u6280\u672f|\u96fb\u5b50|\u7535\u5b50|\u706b\u9505|\u706b\u934b|\u9910|\u6599\u7406|\u98df\u5802|\u98df\u54c1|\u9762\u9986|\u90e8\u9580|\u9500\u552e\u90e8|\u92b7\u552e\u90e8|\u55b6\u696d\u90e8|\u7db2$|\u7f51$|\u5de5\u696d|\u5de5\u4e1a|\u8cbf\u6613|\u8d38\u6613|\u5546\u4e8b|\u5546\u4f1a|\u5546\u6703|\u5546\u884c|\u88fd\u4f5c\u6240|\u5de5\u5834|\u5de5\u5382|\u5de5\u5ee0|\u4e2d\u5fc3|\u30bb\u30f3\u30bf\u30fc|\u30b5\u30fc\u30d3\u30b9|\u30b7\u30b9\u30c6\u30e0|\u30db\u30c6\u30eb|\u30ec\u30b9\u30c8\u30e9\u30f3|\u30ab\u30d5\u30a7|\u30b9\u30c8\u30a2|\u30af\u30ea\u30cb\u30c3\u30af|\u4e8b\u52d9\u6240|\u4e8b\u52a1\u6240|\u534f\u4f1a|\u5354\u4f1a|\u5354\u6703|\u7d44\u5408|\u5b66\u9662|\u5b78\u9662|\u65c5\u9928|\u65c5\u884c\u793e|\u5730\u7523|\u5730\u4ea7|\u4e0d\u52d5\u7523|\u4fdd\u967a|\u4fdd\u9669|\uc804\uc790|\uae30\uc220|\uc2dd\ub2f9|\uce74\ud398|\uc13c\ud130|\uc9c0\uc810|\ubd80\uc11c|\uc601\uc5c5\ubd80|\uadf8\ub8f9|\uc0c1\uc0ac|\uc0b0\uc5c5|\ud559\uad50|\uc57d\uad6d|\ub9c8\ud2b8|\uc11c\uc6b8|\ubd80\uc0b0|(?<=..)[\u5e02\u7701\u770c\u53bf\u533a\u5340\u753a\u6751\u90e8]$|\u516c\u53f8|\u96c6\u56e2|\u96c6\u5718|\u9152\u5e97|\u9910\u5385|\u9910\u5ef3|\u5546\u5e97|\u533b\u9662|\u91ab\u9662|\u75c5\u9662|\u94f6\u884c|\u9280\u884c|\u5927\u5b66|\u5927\u5b78|\u5b66\u6821|\u4f1a\u793e|\u90e8\u95e8|\u90e8\u9580|[\u5e97\u9928\u9986\u7ad9\u99c5]$|\ud68c\uc0ac|\uc740\ud589|\ubcd1\uc6d0|\ud638\ud154|\uc2dd\ub2f9|\ub300\ud559|\u0634\u0631\u0643\u0629|\u0645\u0624\u0633\u0633\u0629|\u0641\u0646\u062f\u0642|\u0645\u0637\u0639\u0645|\u0628\u0646\u0643|\u05d7\u05d1\u05e8\u05ea|\u0915\u0902\u092a\u0928\u0940|\u092c\u0948\u0902\u0915|\u0e1a\u0e23\u0e34\u0e29\u0e31\u0e17/u;
// Job words of those scripts: executives, managers, engineers, sales.
const UNCASED_JOB_RE = /\u7ecf\u7406|\u7d93\u7406|\u603b\u76d1|\u7e3d\u76e3|\u603b\u88c1|\u7e3d\u88c1|\u8463\u4e8b|\u4e3b\u7ba1|\u4e3b\u4efb|\u5de5\u7a0b\u5e08|\u5de5\u7a0b\u5e2b|\u521b\u59cb\u4eba|\u5275\u59cb\u4eba|\u53d6\u7de0\u5f79|\u793e\u9577|\u90e8\u9577|\u8ab2\u9577|\u62c5\u5f53|\u30de\u30cd\u30fc\u30b8\u30e3\u30fc|\u30a8\u30f3\u30b8\u30cb\u30a2|\ub300\ud45c|\uc774\uc0ac|\ubd80\uc7a5|\ud300\uc7a5|\uacfc\uc7a5|\ub9e4\ub2c8\uc800|\uc5d4\uc9c0\ub2c8\uc5b4|\u0645\u062f\u064a\u0631|\u0631\u0626\u064a\u0633|\u0645\u0647\u0646\u062f\u0633|\u05de\u05e0\u05d4\u05dc|\u05de\u05e0\u05db"?\u05dc|\u05de\u05d4\u05e0\u05d3\u05e1|\u092a\u094d\u0930\u092c\u0902\u0927\u0915|\u0928\u093f\u0926\u0947\u0936\u0915|\u0905\u092d\u093f\u092f\u0902\u0924\u093e|\u0e1c\u0e39\u0e49\u0e08\u0e31\u0e14\u0e01\u0e32\u0e23|\u0e01\u0e23\u0e23\u0e21\u0e01\u0e32\u0e23/u;
/** Whether a value under a key that names a person is a name in a script with no capitals. */
export function uncasedNameValue(x) {
  if (typeof x !== "string" || x.length > 200) return false;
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
const HIDDEN_RE = /[&%\\=<\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufe52\ufe6b\uff0e\uff20-\uff3a\uff3f\uff41-\uff5a]/;
const ESCAPE_RE = /%(25(?=[0-9a-fA-F]{2})|2[36bBdDeEfF]|3[0-9bB]|40|4[1-9a-fA-F]|5[0-9aAfF]|6[1-9a-fA-F]|7[0-9aA])/g;
// The UTF-8 percent escapes of the same full-width forms and unseen characters.
const WIDE_ESCAPE_RE = /%(?:c2%ad|cd%8f|e2%80%8[b-f]|e2%81%a[0-9a-f]|ef%b8%8[0-9a-f]|ef%bb%bf|ef%b9%(?:92|ab)|ef%bc%(?:8e|[a-b][0-9a-f])|ef%bd%[89][0-9a-f])/gi;
const TEXT_ESCAPE_RE = /(?:\\(?:u00|x)|%u00)([2-7][0-9a-fA-F])|\\u\{0{0,4}([2-7][0-9a-fA-F])\}/g;
const MAIL_ESCAPE_RE = /(?<=[a-z0-9])=40(?=[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,4}\.[a-z]{2,24}(?![a-z0-9=&]))/gi;
const WIDE_RE = /[\ufe52\ufe6b\uff0e\uff20-\uff3a\uff3f\uff41-\uff5a]/g;
// Between two digits an unseen character stays: figures typeset so are read by
// the phone rule (typesetPhone).
const UNSEEN = "[\\u00ad\\u034f\\u061c\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufe00-\\ufe0f\\ufeff]";
const UNSEEN_RE = new RegExp(`(?<![0-9]|${UNSEEN})${UNSEEN}{1,64}|${UNSEEN}(?![0-9]|${UNSEEN})`, "g");
const TAG_AT_RE = /(?:<(?:!--[^<>]{0,80}--|\/?[a-z][^<>@]{0,80})>){1,4}(?=@)|(?<=@)(?:<(?:!--[^<>]{0,80}--|\/?[a-z][^<>@]{0,80})>){1,4}/gi;
// Around an "@" every character that shows nothing and every inline tag goes,
// digits or not. Each stretch of the text is read once, whatever its "@"s.
const NOTHING_RE = /[\p{Default_Ignorable_Code_Point}\u2800]+/gu;
const INLINE_TAG_RE = /<(?:!--(?:[^-]|-(?!->)){0,200}--|\/?(?:wbr|b|i|u|em|strong|span|font|small|mark|code)(?:\s[^<>@]{0,300})?\/?)>/gi;
// A dot as East Asian text writes it, which a browser reads as the dot of a host name.
const WIDE_DOT_RE = /[\u3002\uff61\u2024]/g;
const AT_BEFORE = 1200, AT_AFTER = 800;
function bareAddresses(s) {
  let out = "", from = 0;
  for (let at = s.indexOf("@"); at >= 0;) {
    const a = Math.max(from, at - AT_BEFORE);
    let b = Math.min(s.length, at + AT_AFTER), next = s.indexOf("@", at + 1);
    while (next >= 0 && next - AT_BEFORE <= b) { b = Math.min(s.length, next + AT_AFTER); next = s.indexOf("@", next + 1); }
    out += s.slice(from, a) + s.slice(a, b).replace(INLINE_TAG_RE, "").replace(NOTHING_RE, "").replace(WIDE_DOT_RE, ".");
    from = b; at = next;
  }
  return out + s.slice(from);
}
const HIDES_RE = /[\p{Default_Ignorable_Code_Point}\u2800\u3002\uff61\u2024<]/u;
export function unhidden(s) {
  const t = decoded(s);
  return t.indexOf("@") >= 0 && HIDES_RE.test(t) ? bareAddresses(t) : t;
}
function decoded(s) {
  if (!HIDDEN_RE.test(s)) return s;
  for (let i = 0; i < UNHIDE_ROUNDS; i++) {
    let t = s;
    if (t.indexOf("%") >= 0) t = t.replace(WIDE_ESCAPE_RE, (m) => { try { return decodeURIComponent(m); } catch { return m; } }).replace(ESCAPE_RE, (_, h) => String.fromCharCode(parseInt(h, 16)));
    if (t.indexOf("&") >= 0) t = decodeEntities(t);
    if (/\\|%u/.test(t)) t = t.replace(TEXT_ESCAPE_RE, (_, h, g) => String.fromCharCode(parseInt(h || g, 16)));
    if (t.indexOf("=40") >= 0) t = t.replace(MAIL_ESCAPE_RE, "@");
    t = t.replace(WIDE_RE, (c) => { const n = c.charCodeAt(0); return n === 0xfe52 ? "." : n === 0xfe6b ? "@" : String.fromCharCode(n - 0xfee0); }).replace(UNSEEN_RE, "");
    if (t.indexOf("<") >= 0 && t.indexOf("@") >= 0) t = t.replace(TAG_AT_RE, "");
    if (t === s) break;
    s = t;
  }
  return s;
}
// A record's job value: a job word in a value of at most 80 characters once
// padding is dropped (a page or product title longer than that is not a job).
const jobValue = (x) => { const core = lettersCore(normValue(x)); return core.length <= 80 && (JOB_VALUE_RE.test(core) || UNCASED_JOB_RE.test(core)); };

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
// A phone typeset with other marks than the pass above reads: a Unicode dash,
// space, bullet or middle dot between its groups, or other digits than ASCII's.
// Salaries, years, sizes and thousands are typeset so too ("120000\u2013150000",
// "501\u20131000", "383\u00a0285\u00a0000"), so figures are a phone only by a shape that
// no amount has (a country code, a trunk zero, a bracketed area code, 3-3-4 or
// a mobile's own groups), or where the field's key says phone. A label's word
// does not decide: "Phone: 383" also counts orders taken by phone.
const TYPESET_RE = /[\u00a0\u00ad\u00b7\u0660-\u0669\u06f0-\u06f9\u2000-\u200d\u2010-\u2015\u2022\u202f\u205f\u2043\u2060\u2212\u223c\u3000\u30fb\ufe58\ufe63\uff08-\uff19]/;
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
  const words = keyWords(noAccents(normKey(k))).map((w) => w.toLowerCase().replace(/\d{1,3}$/, ""));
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
          if (/^<\/tr\b/i.test(tag)) out.push(LINE);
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
    const name = n > 0 ? lead.slice(at, at + n) : lead.slice(n), rest = (n > 0 ? lead.slice(at + n) : lead.slice(at, n)).join(" ");
    if (n < 0 && !(rest.includes(" ") && JOB_FIRST_RE.test(rest))) continue;
    if (rest.length > 80 || !(COMPANY_JOB_RE.test(rest) || (n === 2 && BARE_JOB_RE.test(rest))) || !personNameValue(name.join(" "))) continue;
    const own = c.kind === "email" && localNamesPerson(c.local, name.filter((x) => !x.endsWith(".")));
    if ((own || phone) && !(echoed(name.join(" ")) && echoed(c.address || text))) return own ? "person_contact" : "person_role_row";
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
  return heads.some((h) => roleKey(ROLE_NAME_KEY_RE, h) || employerKey(h)) ? heads : null;
}

/** The headings among the first rows of a table given as arrays, or null. */
function headingRowOf(v, budget) {
  if (v.length < 2) return null;
  for (let i = 0; i < Math.min(v.length - 1, HEADING_ROWS); i++) { const h = Array.isArray(v[i]) ? headings(v[i], budget) : null; if (h) return h; }
  return null;
}
/** A table given by columns ({ name: [...], title: [...], phone: [...] }) as its rows, or null. */
function columnsAsRows(v, keys, budget) {
  const cols = keys.filter((k) => Array.isArray(v[k]) && v[k].length > 0 && v[k].length <= ROLE_RECORD_NODES_MAX && typeof v[k][0] !== "object");
  if (cols.length < 2 || cols.length > HEADINGS_MAX || !cols.some((k) => v[k].length === v[cols[0]].length && roleKey(ROLE_NAME_KEY_RE, k))) return null;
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
export function personStructure(body, echoed = () => false, { onOverflow = null, budget = workBudget() } = {}) {
  const out = { row: false, record: false, pattern: null };
  try { return readStructure(body, echoed, out, onOverflow, budget); }
  catch (e) { if (out.row && e instanceof ScanBudgetSpent) return out; throw e; }
}
function readStructure(body, echoed, out, onOverflow, budget) {
  // The newest atom index of each piece, with what the hit needs of it.
  // Atoms of one container (a record's keys and values, an array's values,
  // one line of delimited text) are one group: pieces in the same group are
  // near however far apart, so padding a row does not part them.
  let at = -1, group = 0, groups = 0, src = 0, srcs = 0;
  let name = null, job = null, contact = null, word = null;
  // The newest names: a record may name more than one person, and an address
  // carries the name of the one it belongs to.
  const names = [];
  const setName = (n) => { name = n; n.by = byline; n.plain = keyOf != null && PLAIN_NAME_KEY_RE.test(keyOf); names.push(n); if (names.length > LEAD_WINDOW) names.shift(); };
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
    else if (weak) { weakText = true; name = job = contact = word = null; names.length = 0; dropped = true; }
  };
  // The group of a record whose address field was a mailbox in its own name
  // (`box` until that name is read),
  // and the key of the value being read.
  // `colKey`: the heading of the column a table's cell stands in, or null.
  let boxed = -1, boxer = null, box = null, keyOf = null, colKey = null, byline = 0, marks = 0;
  // Read once per key (one value may hold a job in every cell).
  let titledKey = null, titledIs = false;
  const titled = (j) => {
    if (j.src > 0 || j.key == null) return false;
    if (j.key !== titledKey) { budget.spend(j.key.length * 3); titledKey = j.key; titledIs = roleKey(ROLE_JOB_KEY_RE, j.key); }
    return titledIs;
  };
  // A bare "title" beside a name of its own may be a headline's, so it has to
  // be a job and nothing else, and the name under no byline.
  const jobOf = (n, j) => n.plain && !n.by && n.group === j.group && titled(j) && !ofThing(j.key) && wholeJob(j);
  const check = () => {
    if (!near(name)) return;
    if (box && !name.src && name.group === box.group && localNamesPerson(box.local, name.words)) {
      boxed = box.group; boxer = name; box = null;
      if (near(job) && jobOf(name, job)) return hit("person_role_row", false);
    }
    const mine = (n) => near(n) && !(n.sent && contact.sent) && localNamesPerson(contact.local, n.words);
    const of = near(contact) && contact.kind === "email" ? names.findLast(mine) : null;
    // A record's name and job title beside an address field that is a mailbox
    // ("Jane Doe <jdoe@acme.example>") is a lead record whichever key comes
    // first. Only a job under a job key counts (a commit's message does not).
    if (of?.src && contact.mailbox) {
      const field = names.findLast((n) => !n.src && mine(n));
      if (field && near(job) && jobOf(field, job)) return hit("person_role_row", false);
      if (field) { boxed = field.group; boxer = field; }
      else box = { group, local: contact.local };
    }
    if (of) return hit("person_contact", prose(of, contact));
    if (near(job) && near(contact) && !(name.sent && job.sent)) { const text = prose(name, job, contact); hit("person_role_row", contact.soft || text || !!name.uncased, !text); }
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
  const valueAtom = (s, businessKey, hint) => {
    at++;
    budget.spend(ATOM_UNITS + s.length * 4);
    const core = lettersCore(normValue(s));
    const sentOf = () => echoed(core) || echoed(s);
    // A value under a key naming a business (company, employer) is never a person's name.
    if (!employerKey(colKey ?? keyOf) && nameAtom(core, sentOf)) { check(); return strong(); }
    const nameKey = colKey ?? keyOf;
    if (nameKey != null && core.length <= 80) {
      const bareName = colKey == null ? s : unquoted(s);
      if (uncasedNameValue(bareName) && roleKey(ROLE_NAME_KEY_RE, nameKey)) { setName({ at, group, src, words: normValue(bareName).split(/[ \u3000\u30fb\u00b7]/), sent: sentOf(), uncased: true }); check(); return strong(); }
    }
    if (core.length <= 80 && (JOB_VALUE_RE.test(core) || UNCASED_JOB_RE.test(core))) { job = { at, group, src, key: keyOf, by: byline, text: core, bare: null, plain: null, sent: sentOf() }; if (boxed === group && jobOf(boxer, job)) hit("person_role_row", false); else check(); return strong(); }
    if (!businessKey || colKey != null) {
      const c = contactIn(s) || (TYPESET_RE.test(s) ? (budget.spend(s.length * 4), typeset(typesetPhone(s, hint))) : null);
      const held = contact;
      if (c) { contact = { at, group, src, kind: c.kind, local: c.local || null, mailbox, soft: !!c.soft, sent: c.address ? echoed(c.address) : sentOf() }; check(); }
      // A typeset phone that matches nothing yet never hides an address before it.
      if (c?.typeset && contact && held && near(held)) contact = held;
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
  let mailbox = false, spaced = 0, gap = 0;
  const scalar = (v, businessKey, underPhone = false) => {
    if (typeof v === "string") {
      budget.spend(v.length * 2 + 1);
      v = unhidden(v);
      if (!businessKey && spacedRows(v, budget, echoed, (pattern) => { gap = 0; if (++spaced < 2) return false; hit(pattern, false); return true; }, () => { if (++gap > 1) spaced = 0; })) return strong();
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
      if (table) heads = headings(cells.slice(0, to), budget);
      let line = 0, headLine = heads ? 0 : -1;
      const outerCol = colKey;
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (c === SENTENCE) continue;
        if (c === LINE) {
          group = ++groups;
          from = i + 1; to = cells.indexOf(LINE, from); if (to < 0) to = cells.length;
          src = lineSrc(to);
          line++;
          if (table && !heads && line < HEADING_ROWS && (heads = headings(cells.slice(from, to), budget))) headLine = line;
          continue;
        }
        colKey = heads && line > headLine && to - from === heads.length ? heads[i - from] : outerCol;
        const prev = i > from && typeof cells[i - 1] === "string" ? cells[i - 1] : "";
        const hint = { keyed: underPhone, area: prev.length <= 12 && AREA_RE.test(prev) ? prev : null };
        if (valueAtom(c, businessKey, hint)) return true;
      }
      colKey = outerCol;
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
  // headings of the table it is a row or the rows of, or its own column's]
  const stack = [[null, body, false, 0, false, 0, null]];
  let seen = 0;
  while (stack.length && seen < ROLE_RECORD_NODES_MAX) {
    seen++;
    // A node's fixed cost here and in the text walk before it.
    budget.spend(NODE_UNITS);
    const [key, v, biz, g, tel, by, cols] = stack.pop();
    colKey = typeof cols === "string" ? cols : null;
    group = g;
    keyOf = key;
    byline = by;
    if (key != null && keyAtom(key)) return out;
    if (!v || typeof v !== "object") { if (scalar(v, biz, tel)) return out; continue; }
    if (Array.isArray(v)) {
      if (v.length > ROLE_RECORD_NODES_MAX && onOverflow) onOverflow();
      const own = ++groups;
      // Rows given as arrays: the first row's headings, or the ones beside them.
      const isRow = Array.isArray(cols) && !Array.isArray(v[0]);
      const heads = isRow ? null : headingRowOf(v, budget) || (Array.isArray(cols) ? cols : null);
      for (let i = Math.min(v.length, ROLE_RECORD_NODES_MAX) - 1; i >= 0; i--) stack.push([null, v[i], biz, own, tel, by, isRow ? (v.length === cols.length ? cols[i] : null) : Array.isArray(v[i]) ? heads : null]);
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
        else if (roleKey(ROLE_JOB_KEY_RE, k) && jobValue(x)) { hasJob = true; if (!jobSent && echoed(normValue(x))) jobSent = true; }
      }
      if (named && hasJob && !(nameSent && jobSent)) out.record = true;
    }
    const own = ++groups;
    const byColumn = columnsAsRows(v, keys, budget);
    if (byColumn) for (let i = byColumn.rows.length - 1; i >= 0; i--) stack.push([null, byColumn.rows[i], biz, own, tel, by, byColumn.cols]);
    // A table's headings in a list of their own beside its rows.
    let beside = null;
    for (let i = 0; i < keys.length && i < 32 && !beside; i++) if (Array.isArray(v[keys[i]]) && !Array.isArray(v[keys[i]][0])) beside = headings(v[keys[i]], budget);
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i];
      budget.spend(k.length + 1);
      stack.push([k, v[k], businessKey(k), own, phoneKey(k), bylineKey(k) ? ++marks : by, beside && Array.isArray(v[k]) && Array.isArray(v[k][0]) ? beside : null]);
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
    // What the router sent is read both as sent and as the scan reads it.
    const sentAs = sent == null ? null : sentStrings(sent);
    echoed = echoCheck(sentAs && [...new Set([...sentAs, ...sentAs.map(unhidden)])]);
    text = answerText(body, SCAN_MAX, { weak, onOverflow });
    // Each value's escapes were read as its text was gathered (a quote one hid
    // closes no field: answerText blanks it); an answer that is one string is
    // read here.
    budget.spend(text.length * 3);
    if (typeof body === "string") text = unhidden(text);
  } catch (e) { return done(e instanceof ScanBudgetSpent ? { ...unscanned, budget: true } : unscanned); }
  if (!complete) return done(unscanned);
  if (!text) return done(null);
  let structure;
  try { structure = personStructure(body, echoed, { onOverflow, budget }); } catch (e) { return done(e instanceof ScanBudgetSpent ? { ...unscanned, budget: true } : unscanned); }
  if (!complete) return done(unscanned);
  // A lead record found inside running text (an article's sentence) is
  // withheld but weak: it excludes the payer and never bars the seller. The
  // field patterns are still read after it: a strong one beside it wins.
  const weakRow = structure.row && structure.prose ? { pattern: structure.pattern, weak: true, prose: true } : null;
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
    EMAIL_RE.lastIndex = 0;
    for (let m = EMAIL_RE.exec(text); m; m = EMAIL_RE.exec(text)) {
      budget.spend(m[0].length * 2 + 8);
      if (/@v?[0-9]+(?:\.[0-9]+){1,2}$/.test(m[0])) continue; // a package and its version (lodash.merge@4.6.2), not a domain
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
      const sellers = withOwnBars(b);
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

/** Tests only: a payer's key as stored. */
export const __payerHashForTests = payerHash;
/** Tests only: forget the in-memory state. */
export function __resetPeopleDeliveryForTests() { barred.clear(); pending.clear(); pairs.clear(); unscanned.clear(); events = []; lifts = []; }
