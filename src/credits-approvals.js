// "Ask me above": a holder of prepaid credits sets an amount on a balance, and
// a credits call priced above it is not run until the holder says yes on the
// balance page. The call is refused (402 `approval_required`, no hold, nothing
// charged), the holder is emailed once and sees it under "Waiting for you",
// and the same call sent again after a yes is the one that runs.
//
// WHAT IS KEPT, and where: on the key's own record (src/credits.js,
// `rec.approvals`), per request: a SHA-256 digest of the call (its catalog
// route, its query and its body in canonical form: never the input itself),
// the tool's slug, the price asked for (the most the call can take: what the
// gate would hold; a metered tool or one quoted per request is charged what
// it used, never more), the times, its state, and a short
// summary of the input for the holder to read (at most APPROVAL_SUMMARY_MAX
// characters, secrets masked). Nothing else of the request is kept. A request
// ends APPROVAL_PENDING_MS after it was made unless it is approved, and an
// approval ends APPROVAL_USE_MS after the yes; an ended entry is dropped at
// the next write to that balance's approvals and by the daily retention pass.
// At most APPROVALS_PENDING_MAX wait on one balance at a time, at most
// APPROVALS_KEPT_MAX entries are held on it, and at most APPROVAL_ASKS_PER_DAY
// are made for it in a UTC day (one email each): past any of them the call is
// refused plainly (`approval_unavailable`) and nobody is asked.
//
// WHY IT CANNOT RUN WHAT WAS NOT APPROVED: the yes is bound to the digest and
// to a price; the gate takes it only for a call with that digest priced at or
// under it, in the same locked step that places the hold, so it is used once.
// It also names the "Ask me above" amount and the key it was asked under: a
// changed amount or a new key leaves it unusable, and those changes, a revoke
// and a combine drop every entry.
import { createHash, randomBytes } from "node:crypto";
import { bodyDigestOf, bodyHasInput, canonicalJson } from "./body-digest.js";
import { redactSecrets } from "./tools/redact.js";

/** How long the holder has to answer. */
export const APPROVAL_PENDING_MS = 15 * 60_000;
/** How long an approved call may be sent again. */
export const APPROVAL_USE_MS = 10 * 60_000;
/** Requests waiting on one balance at a time. */
export const APPROVALS_PENDING_MAX = 5;
/** Entries held on one balance (waiting, approved, declined). */
export const APPROVALS_KEPT_MAX = 12;
/** Requests made for one balance in a UTC day (one email each). */
export const APPROVAL_ASKS_PER_DAY = 20;
/** The longest input summary kept. */
export const APPROVAL_SUMMARY_MAX = 240;
/** What a waiting caller is told to wait before sending the call again. */
export const APPROVAL_RETRY_SECONDS = 30;
/** Said on the failed answer of a run that used up the holder's yes (server.js
 *  unpaidRefusalField): the yes is spent in the write that places the hold,
 *  a failed run is never debited, and the same call sent again is asked about anew. */
export const APPROVAL_USED_SENTENCE = "This call was approved once and that approval is now used; it was not charged. To run it, send it again and it will wait for approval again.";
/** The fields a failed answer gains when its run used up the holder's yes:
 *  whenever the answer does not say it was charged (a tool's own body that
 *  already says `charged: false`, an upstream failure, included). */
export function approvalUsedFields(req, status, body) {
  const s = Number(status);
  if (req?.creditsApprovalUsed !== true || !(s >= 400) || s === 402) return {};
  if (!body || typeof body !== "object" || Array.isArray(body) || ArrayBuffer.isView(body) || body.charged === true || "approvalNote" in body) return {};
  return { approvalUsed: true, approvalNote: APPROVAL_USED_SENTENCE };
}
export const APPROVAL_ID_RE = /^ap_[A-Za-z0-9_-]{16}$/;

export const newApprovalId = () => `ap_${randomBytes(12).toString("base64url")}`;

const SECRET_NAME = /pass(word|phrase)?|secret|token|api[-_]?key|authorization|credential|private|seed|mnemonic|cookie|session/i;
// Characters that show nothing or change the order text is read in: control
// and format characters (the bidirectional marks and overrides, zero-width
// marks, the soft hyphen, tag characters), private-use and unpaired
// surrogate code points, the blank fillers and the variation selectors. A
// control character becomes a space; the rest are dropped.
const CONTROL_RE = /[\p{Cc}\u2028\u2029]+/gu;
const UNSEEN_RE = /[\p{Cf}\p{Co}\p{Cs}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]+/gu;
const oneLine = (s) => String(s).replace(CONTROL_RE, " ").replace(UNSEEN_RE, "").replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, Math.max(0, n - 3))}...` : s);
// A value that reads as a secret whatever its field is called: a signed
// token in three dotted parts, a credential after its scheme word, a key
// behind a short prefix, a PEM block, a secret in a URL's query or before
// its host. Masked on the whole value, before anything is cut.
const HIDDEN = "(hidden)";
const SECRET_SHAPES = [
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, HIDDEN],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, HIDDEN],
  [/\b(Bearer|Basic|Token|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  [/([?&;](?:[\w.-]*[_.-])?(?:access[_-]?token|id[_-]?token|refresh[_-]?token|token|api[_-]?key|key|secret|sig|signature|password|passwd|pwd|auth|authorization|session|session[_-]?id|credential)s?=)[^&#\s"]+/gi, `$1${HIDDEN}`],
  [/(:\/\/)[^/\s:@"]+:[^/\s@"]+@/g, `$1${HIDDEN}@`],
  [/\b[A-Za-z]{2,10}(?:_[A-Za-z]{2,10}){0,2}_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{20,}\b/g, HIDDEN],
  [/\b(?:sk|pk|rk)-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}/g, HIDDEN],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, HIDDEN],
  [/\bAKIA[0-9A-Z]{16}\b/g, HIDDEN],
];
function maskSecrets(text) {
  let out = redactSecrets(text);
  for (const [re, to] of SECRET_SHAPES) out = out.replace(re, to);
  return out;
}
/** Per value shown. */
const VALUE_MAX = 80;
const isPlain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v) && !ArrayBuffer.isView(v);
/** A string as the holder reads it: invisible characters out, secrets masked
 *  on the whole of it, then cut, then quoted, so a value cannot pass for the
 *  name of another field. */
// Only the first READ_MAX characters of a value are ever read, so the work
// is the same for a short value and for one of many megabytes.
const READ_MAX = 400;
// A value is never shown shortened without saying so: one cut by either
// limit (the first READ_MAX characters read, the `n` shown) ends in "..."
// and is followed by its full length, and one that held characters that show
// nothing says they were removed. Runs of whitespace are closed up before
// the display cut, so padding cannot push the end of a value out of sight
// unmarked. The length is the value's own `.length`: nothing past READ_MAX is read.
function quoted(v, n) {
  const full = String(v);
  const spaced = full.slice(0, READ_MAX).replace(CONTROL_RE, " ");
  const seen = spaced.replace(UNSEEN_RE, "");
  const text = oneLine(maskSecrets(seen.replace(/\s+/g, " ").trim()));
  const cut = full.length > READ_MAX || text.length > n;
  return `${JSON.stringify(cut ? `${text.slice(0, n)}...` : text)}${cut ? ` (cut, ${full.length} characters)` : ""}${seen.length !== spaced.length ? " (invisible characters removed)" : ""}`;
}
const NAME_PLAIN = /^[A-Za-z0-9_.[\]-]{1,40}$/;
const nameWords = (name) => { const n = oneLine(String(name).slice(0, 2 * VALUE_MAX)); return NAME_PLAIN.test(n) && n.length === String(name).length ? n : quoted(name, 40); };
/** Fields walked at most, nested ones counted: the rest are counted as not shown, never read. */
const FIELDS_WALKED_MAX = 64;
/** Items of a list read at most. */
const LIST_READ_MAX = 3;
/** Shown of each item of a list. */
const LIST_ITEM_MAX = 40;
function valueWords(name, v) {
  if (SECRET_NAME.test(name)) return HIDDEN;
  if (v === null || v === undefined) return "none";
  if (typeof v === "string") return quoted(v, VALUE_MAX);
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  if (Array.isArray(v)) {
    const head = v.slice(0, LIST_READ_MAX);
    const plain = head.every((x) => x === null || ["string", "number", "boolean"].includes(typeof x));
    return plain && head.length ? `a list of ${v.length}${v.length > head.length ? `, the first ${head.length}` : ""}: ${head.map((x) => (typeof x === "string" ? quoted(x, LIST_ITEM_MAX) : String(x))).join(", ")}` : `a list of ${v.length}`;
  }
  if (ArrayBuffer.isView(v)) return `${v.byteLength} bytes`;
  return "{more fields inside}";
}
// The tool's own declared fields first, in the order its schema lists them, then the rest by name.
// Of more names than are walked, the declared ones and the first of the rest are; the others are only counted.
function ordered(obj, declared, most) {
  const first = [...new Set((declared || []).filter((n) => Object.hasOwn(obj, n)))].slice(0, most);
  const rest = [];
  let total = 0;
  for (const n in obj) {
    if (!Object.hasOwn(obj, n)) continue;
    total++;
    if (rest.length < most && !first.includes(n)) rest.push(n);
  }
  const names = [...first, ...rest.sort()].slice(0, most);
  return { names, unread: total - names.length };
}
const notShown = (n) => (n > 0 ? `and ${n} more field${n === 1 ? "" : "s"} not shown` : "");
/** The input as the holder reads it: each field by name with its value
 *  quoted, the tool's own declared fields (`fields`, in schema order) first
 *  and the rest by name, a nested object (params, input, args) opened one
 *  level, each value cut to 80 characters, anything that reads as a secret
 *  masked, characters that show nothing removed. Never cut without saying
 *  so: fields that do not fit end it as "and N more fields not shown".
 *  Text only, at most APPROVAL_SUMMARY_MAX characters. */
export function inputSummary(input, { fields = [] } = {}) {
  if (ArrayBuffer.isView(input)) return `A file of ${input.byteLength} bytes.`;
  if (!input || typeof input !== "object") return "No input.";
  const declared = Array.isArray(fields) ? fields.filter((f) => typeof f === "string") : [];
  const rows = [];
  const top = ordered(input, declared, FIELDS_WALKED_MAX);
  let unread = top.unread;
  for (const name of top.names) {
    const v = input[name];
    const room = FIELDS_WALKED_MAX - rows.length;
    if (room <= 0) { unread++; continue; }
    const inner = isPlain(v) && !SECRET_NAME.test(name) ? ordered(v, declared, room) : null;
    if (inner && inner.names.length) {
      for (const k of inner.names) rows.push(`${nameWords(`${String(name).slice(0, VALUE_MAX)}.${String(k).slice(0, VALUE_MAX)}`)}: ${valueWords(k, v[k])}`);
      unread += inner.unread;
    } else rows.push(`${nameWords(name)}: ${valueWords(name, v)}`);
  }
  if (!rows.length && !unread) return "No input.";
  const kept = [];
  let length = 0;
  for (let i = 0; i < rows.length; i++) {
    const tail = notShown(rows.length - i - 1 + unread);
    const next = length + (kept.length ? 2 : 0) + rows[i].length;
    if (next + (tail ? 2 + tail.length : 0) > APPROVAL_SUMMARY_MAX) break;
    kept.push(rows[i]);
    length = next;
  }
  const left = rows.length - kept.length + unread;
  if (!kept.length) return `${left} field${left === 1 ? "" : "s"} not shown`;
  return `${kept.join("; ")}${left ? `; ${notShown(left)}` : ""}`;
}

/**
 * What an approval binds of one request, or null when the request's input
 * cannot be read here (a body left unread): { digest, summary }.
 * `item.route` is the catalog route the gate priced ("POST /api/x"); without
 * one the request's own method and path are read.
 */
export function approvalRequestOf(req, item = {}) {
  try {
    if (!req || req.__bodyUnread) return null;
    const route = typeof item.route === "string" && item.route ? item.route : `${req.method} ${req.path}`;
    const query = req.query && typeof req.query === "object" ? req.query : {};
    const hasBody = bodyHasInput(req.body);
    // A body that was announced and is not here was not read by a parser: nothing to bind.
    if (!hasBody && req.body === undefined && Number(req.headers?.["content-length"]) > 0) return null;
    const upload = ArrayBuffer.isView(req.body);
    const digest = createHash("sha256").update(`${route}\n${canonicalJson(query)}\n${hasBody ? bodyDigestOf(req) : ""}`).digest("hex");
    // The summary is written only when the holder is asked (its first read).
    let summary;
    return { digest, get summary() { summary ??= upload ? inputSummary(req.body) : inputSummary({ ...query, ...(hasBody && typeof req.body === "object" ? req.body : {}) }, { fields: item.inputFields }); return summary; } };
  } catch { return null; }
}

const ended = (e, t) => !e || typeof e !== "object" || (e.st === "a" ? !(t <= Number(e.use)) : !(t <= Number(e.exp)));
/** A record's approvals without the ended ones: the same object when none ended. */
export function liveApprovals(map, t) {
  if (!map || typeof map !== "object") return {};
  const out = {};
  let same = true;
  for (const [id, e] of Object.entries(map)) { if (ended(e, t)) same = false; else out[id] = e; }
  return same ? map : out;
}
/** Whether a record holds an approval entry that has ended. */
export const hasEndedApprovals = (rec, t) => Boolean(rec?.approvals) && liveApprovals(rec.approvals, t) !== rec.approvals;

// What an entry was asked under: the "Ask me above" amount and the key. An
// entry asked under another amount or key is never read.
const askAboveOf = (rec) => { const n = Number(rec?.limits?.askAboveMicro); return Number.isFinite(n) && n > 0 ? n : 0; };
const keyMarkOf = (rec) => String(rec?.rotatedAt || "");
const sameTerms = (rec, e) => Number(e.t) === askAboveOf(rec) && String(e.k || "") === keyMarkOf(rec);

/** The id of an approval that lets this call run now, or null: approved, not
 *  ended, for this digest, at a price no lower than the call's, under the
 *  amount and key the record has now. */
export function approvedFor(rec, digest, needMicro, t) {
  if (!digest || !rec?.approvals) return null;
  for (const [id, e] of Object.entries(rec.approvals)) {
    if (e && e.st === "a" && e.d === digest && Number(e.m) >= needMicro && t <= Number(e.use) && sameTerms(rec, e)) return id;
  }
  return null;
}

/**
 * One call asks for the holder's yes. A pure step on the locked record:
 * { rec?, result, notify? }. `result.state`: "pending" (with `created` when
 * this call made the entry), "approved" (said yes since the hold was refused:
 * send it again), "denied", or "unavailable" (`why`: unbound, full, day, off).
 */
export function requestApprovalOn(rec, { digest, slug, needMicro, summary }, t, { newId = newApprovalId, dayOf = (x) => new Date(x).toISOString().slice(0, 10) } = {}) {
  const askAbove = askAboveOf(rec);
  if (!rec || rec.disabled || !(askAbove > 0) || !(needMicro > askAbove)) return { result: { state: "unavailable", why: "off" } };
  if (!digest) return { result: { state: "unavailable", why: "unbound" } };
  const live = { ...liveApprovals(rec.approvals, t) };
  for (const [id, e] of Object.entries(live)) {
    if (e.d !== digest || !sameTerms(rec, e)) continue;
    if (e.st === "x") return { result: { state: "denied", id } };
    if (Number(e.m) >= needMicro) return { result: { state: e.st === "a" ? "approved" : "pending", id, exp: e.st === "a" ? e.use : e.exp } };
    // The same call at a higher price than was shown: the earlier entry ends and the holder is asked again.
    delete live[id];
  }
  const day = dayOf(t);
  const asked = rec.approvalAsks && rec.approvalAsks.d === day ? Number(rec.approvalAsks.n) || 0 : 0;
  if (asked >= APPROVAL_ASKS_PER_DAY) return { result: { state: "unavailable", why: "day" } };
  const entries = Object.values(live);
  if (entries.filter((e) => e.st === "p").length >= APPROVALS_PENDING_MAX || entries.length >= APPROVALS_KEPT_MAX) return { result: { state: "unavailable", why: "full" } };
  const id = newId();
  const exp = t + APPROVAL_PENDING_MS;
  live[id] = { d: digest, s: String(slug || "").slice(0, 80), m: needMicro, at: t, exp, st: "p", sum: String(summary || "").slice(0, APPROVAL_SUMMARY_MAX), t: askAbove, k: keyMarkOf(rec) };
  rec.approvals = live;
  rec.approvalAsks = { d: day, n: asked + 1 };
  return { rec, result: { state: "pending", id, exp, created: true }, notify: { approvalId: id, slug: live[id].s, priceMicro: needMicro, askedAt: t, expiresAt: exp, askAboveMicro: askAbove } };
}

/** The holder's answer to one waiting request. A pure step: { rec?, result }.
 *  `result.status`: approved (with `useBy`), denied, or gone (ended, answered
 *  already, or asked under another amount or key). */
export function decideApprovalOn(rec, id, approve, t) {
  const e = rec?.approvals && Object.hasOwn(rec.approvals, id) ? rec.approvals[id] : null;
  if (!e || e.st !== "p" || ended(e, t) || !sameTerms(rec, e) || rec.disabled) return { result: { status: "gone" } };
  const live = { ...liveApprovals(rec.approvals, t) };
  live[id] = approve ? { ...e, st: "a", use: t + APPROVAL_USE_MS } : { ...e, st: "x" };
  rec.approvals = live;
  return { rec, result: approve ? { status: "approved", useBy: t + APPROVAL_USE_MS } : { status: "denied" } };
}

/** What the balance page lists under "Waiting for you": the requests that
 *  wait and the approved ones not yet used, oldest first. */
export function approvalsShown(rec, t, microToUsd) {
  return Object.entries(liveApprovals(rec?.approvals, t))
    .filter(([, e]) => (e.st === "p" || e.st === "a") && sameTerms(rec, e))
    .sort((a, b) => Number(a[1].at) - Number(b[1].at))
    .map(([id, e]) => ({ id, tool: e.s, priceUsd: microToUsd(e.m), input: e.sum, askedAt: new Date(Number(e.at)).toISOString(), state: e.st === "a" ? "approved" : "waiting", endsAt: new Date(Number(e.st === "a" ? e.use : e.exp)).toISOString() }));
}
