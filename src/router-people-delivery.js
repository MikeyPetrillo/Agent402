// What route-and-execute bought, read before it is handed on.
//
// The personal-data rule (src/route-category.js) and the people-data judge
// read what an outside listing SAYS. This reads what the seller DELIVERED:
// before an outside answer reaches the buyer, the answer is scanned for
// person-shaped data. On a hit the answer is not delivered (the buyer gets
// the failure a failed seller gets: a 5xx, so an x402 buyer's settlement is
// cancelled and nobody is charged), the seller is never bought from again for
// people data (persisted, a verdict word on /api/index?seller= and the
// operator view), and the event is recorded for the operator: the seller's
// host, the route path, the chain and which pattern matched, never the
// answer.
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
//   person_role_record  one record holding a person-shaped name (two to four
//                    capitalized words) beside that person's job (job_title,
//                    position, role, seniority, designation or title whose
//                    value is a job: "VP Engineering", "Founder & CEO"). This
//                    is the shape of a lead list worded as company data
//                    ("team", "decision makers", "org chart").
// A business's general inbox (info@, sales@, support@ ...), a main phone, a
// contact page or a company name passes.
//
// Bounded: the answer is read as text of at most SCAN_MAX characters (an
// object is walked key by key into that budget, never serialized whole), and
// every expression is linear in its input (bounded quantifiers only).
import { createJsonDocument } from "./json-document.js";
import { hostOf } from "./router-listed-only.js";

export const SCAN_MAX = 262_144;
const EVENTS_MAX = 500;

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
const NAME_FIELD_RE = /["'](?:first|last|full|given|family|contact|person|sur)[ _-]?name["']\s{0,8}:\s{0,8}"[^"\\]{2,80}"/gi;
const DIRECT_FIELD_RE = /["'](direct[ _-]?(?:phone|dial|line|email)|mobile(?:[ _-]?(?:phone|number))?|cell(?:[ _-]?(?:phone|number))?|personal[ _-]?(?:email|phone)|work[ _-]?email)["']\s{0,8}:\s{0,8}"([^"\\]{3,80})"/gi;
const LINKEDIN_RE = /linkedin\.com\/in\/[A-Za-z0-9_%-]{2,100}/i;

/** Whether an address's local part reads as a person's name (see above). */
export function personalLocalPart(local) {
  const l = String(local || "").toLowerCase().split("+")[0];
  const words = l.split(/[._-]+/).filter(Boolean);
  if (words.length < 2 || words.length > 3) return false;
  if (!words.every((w) => /^[a-z]{1,24}$/.test(w))) return false;
  if (words.some((w) => GENERIC.has(w))) return false;
  return words[words.length - 1].length >= 2 && words.some((w) => w.length >= 2);
}

// The answer as bounded text: a string as is, anything else walked key by
// key ("key":"value" pairs, the shape the field patterns read) until SCAN_MAX
// characters are gathered. Iterative, so a deep answer costs its size.
export function answerText(body, max = SCAN_MAX) {
  if (typeof body === "string") return body.slice(0, max);
  if (body == null || typeof body !== "object") return String(body ?? "").slice(0, max);
  const parts = [];
  let size = 0;
  const push = (s) => { if (size < max) { const t = s.slice(0, max - size); parts.push(t); size += t.length; } };
  const stack = [[null, body]];
  let seen = 0;
  while (stack.length && size < max && seen++ < 200_000) {
    const [key, v] = stack.pop();
    const k = key == null ? "" : `"${String(key).slice(0, 80)}":`;
    if (v && typeof v === "object") {
      if (k) push(`${k} `);
      const entries = Array.isArray(v) ? v.map((x) => [null, x]) : Object.entries(v);
      for (let i = entries.length - 1; i >= 0; i--) stack.push(entries[i]);
    } else if (typeof v === "string") push(`${k}"${v.replace(/["\\]/g, " ")}" `);
    else push(`${k}${String(v)} `);
  }
  return parts.join("");
}

// A record's name key and its job key, and the values that make the pair a
// person with a job. A company, product, place or page has a name and may
// have a title, role or position; none of those values is a job.
const ROLE_NAME_KEY_RE = /^(?:name|full[ _-]?name|person|contact|employee|member|executive|officer)$/i;
const ROLE_JOB_KEY_RE = /^(?:job[ _-]?title|title|position|role|seniority|designation|job)$/i;
const PERSON_NAME_RE = /^[A-Z][a-z'-]{1,24}(?: [A-Z]\.)?(?: [A-Z][a-z'-]{1,24}){1,2}$/;
const JOB_VALUE_RE = /(?:^|[^a-z])(?:ceo|cfo|cto|coo|cmo|cio|ciso|cro|chief|founder|cofounder|co-founder|president|vp|svp|evp|vice president|director|head of|manager|engineer|officer|partner|principal|recruiter|analyst|consultant|architect|developer|designer|scientist|counsel|attorney|secretary|treasurer|chairman|chairwoman|chairperson|executive|specialist|coordinator|administrator|supervisor|c-level|c-suite)(?:$|[^a-z])/i;
export const ROLE_RECORD_NODES_MAX = 200_000;

/** Whether an answer holds a record naming a person beside that person's job
 *  (see person_role_record above). Iterative and bounded by nodes visited. */
export function holdsPersonRoleRecord(body) {
  if (!body || typeof body !== "object") return false;
  const stack = [body];
  let seen = 0;
  while (stack.length && seen++ < ROLE_RECORD_NODES_MAX) {
    const v = stack.pop();
    if (Array.isArray(v)) { for (let i = Math.min(v.length, ROLE_RECORD_NODES_MAX) - 1; i >= 0; i--) if (v[i] && typeof v[i] === "object") stack.push(v[i]); continue; }
    let named = false, job = false;
    for (const k of Object.keys(v)) {
      const x = v[k];
      if (x && typeof x === "object") { stack.push(x); continue; }
      if (typeof x !== "string" || x.length > 80) continue;
      if (!named && ROLE_NAME_KEY_RE.test(k) && PERSON_NAME_RE.test(x.trim())) named = true;
      else if (!job && ROLE_JOB_KEY_RE.test(k) && JOB_VALUE_RE.test(x)) job = true;
    }
    if (named && job) return true;
  }
  return false;
}

/** The first person-shaped pattern an answer holds, or null. Never throws. */
export function scanPersonData(body) {
  let text;
  try { text = answerText(body); } catch { return null; }
  if (!text) return null;
  try { if (holdsPersonRoleRecord(body)) return { pattern: "person_role_record" }; } catch { /* the text patterns below still read it */ }
  if (LINKEDIN_RE.test(text)) return { pattern: "linkedin_profile" };
  NAME_FIELD_RE.lastIndex = 0;
  if (NAME_FIELD_RE.test(text)) return { pattern: "person_name_field" };
  DIRECT_FIELD_RE.lastIndex = 0;
  for (let m = DIRECT_FIELD_RE.exec(text); m; m = DIRECT_FIELD_RE.exec(text)) {
    const key = m[1].toLowerCase();
    const v = m[2];
    if (/email/.test(key) ? /@/.test(v) && !GENERIC.has(v.split("@")[0].toLowerCase().split(/[._+-]/)[0]) : (v.match(/[0-9]/g) || []).length >= 7) return { pattern: "direct_contact_field" };
  }
  EMAIL_RE.lastIndex = 0;
  for (let m = EMAIL_RE.exec(text); m; m = EMAIL_RE.exec(text)) {
    if (personalLocalPart(m[0].split("@")[0])) return { pattern: "personal_email" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// The sellers never bought from again, and the events, in one state document.
const doc = createJsonDocument({ name: "router-people-delivery", log: () => {}, importFromFile: false, writeThroughFiles: false });
const barred = new Map(); // host -> { at, pattern }
let events = [];
let loaded = false;

let lifts = [];
function absorb(body) {
  if (!body || typeof body !== "object") return;
  for (const [host, v] of Object.entries(body.sellers || {})) if (!barred.has(host) && v && typeof v === "object") barred.set(host, { at: String(v.at || ""), pattern: String(v.pattern || "") });
  // A bar the stored document no longer holds was lifted by the operator.
  if (body.sellers && typeof body.sellers === "object") for (const host of [...barred.keys()]) if (!Object.prototype.hasOwnProperty.call(body.sellers, host)) barred.delete(host);
  if (Array.isArray(body.lifts)) lifts = body.lifts.slice(-EVENTS_MAX);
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

/** Bar the seller and record the event (host, route path, chain, pattern; never the answer). */
export async function barSellerForPeopleData({ seller, route, pattern, chain = null, now = Date.now() } = {}) {
  const host = hostOf(seller);
  if (!host) return false;
  const at = new Date(now).toISOString();
  let path = String(route || "");
  try { path = new URL(path).pathname; } catch { /* a route path already */ }
  const event = { at, seller: host, route: path.replace(/^(?:GET|POST|PUT|PATCH|DELETE)\s+/i, "").slice(0, 200), pattern: String(pattern || "").slice(0, 40), ...(chain ? { chain: String(chain).slice(0, 40) } : {}) };
  if (!barred.has(host)) barred.set(host, { at, pattern: event.pattern });
  events = [...events, event].slice(-EVENTS_MAX);
  try {
    const r = await doc.update((body) => {
      const b = body && typeof body === "object" ? body : {};
      const sellers = { ...(b.sellers || {}) };
      if (!sellers[host]) sellers[host] = { at, pattern: event.pattern };
      return { ...b, v: 1, sellers, events: [...(Array.isArray(b.events) ? b.events : []), event].slice(-EVENTS_MAX) };
    });
    return r?.ok !== false;
  } catch (e) {
    console.warn(`[sor] people-delivery store write failed: ${String(e?.message || e).slice(0, 160)}`);
    return false;
  }
}

/** The operator lifts a bar: the seller is bought from again, and the lift
 *  is recorded with who lifted it, when and the operator's note. Returns
 *  { ok, lifted } (lifted false when the seller was not barred). */
export async function unbarSellerForPeopleData({ seller, note = "", by = "operator", now = Date.now() } = {}) {
  const host = hostOf(seller);
  if (!host) return { ok: false, lifted: false, error: "seller must be an origin, URL or host" };
  const was = barred.has(host);
  const lift = { at: new Date(now).toISOString(), seller: host, by: String(by).slice(0, 40), note: String(note ?? "").slice(0, 300), wasBarred: was };
  barred.delete(host);
  lifts = [...lifts, lift].slice(-EVENTS_MAX);
  try {
    const r = await doc.update((body) => {
      const b = body && typeof body === "object" ? body : {};
      const sellers = { ...(b.sellers || {}) };
      delete sellers[host];
      return { ...b, v: 1, sellers, lifts: [...(Array.isArray(b.lifts) ? b.lifts : []), lift].slice(-EVENTS_MAX) };
    });
    return { ok: r?.ok !== false, lifted: was, lift };
  } catch (e) {
    return { ok: false, lifted: was, lift, error: String(e?.message || e).slice(0, 160) };
  }
}

/** The operator view: every barred seller, the recent events and the lifts. */
export function peopleDeliveryReport() {
  return {
    loaded,
    lifts: [...lifts].reverse(),
    sellers: [...barred.entries()].map(([host, v]) => ({ seller: host, at: v.at, pattern: v.pattern })).sort((a, b) => a.at.localeCompare(b.at)),
    events: [...events].reverse(),
  };
}

/** Tests only: forget the in-memory state. */
export function __resetPeopleDeliveryForTests() { barred.clear(); events = []; lifts = []; }
