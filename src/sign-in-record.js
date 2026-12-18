// The sign-in record: buyer-side sign-ins and the grants and keys they end,
// kept 90 days. The operator surfaces have their own record
// (src/operator-access-record.js); this one is the same shape for the people
// and apps that sign in to buy:
//   - the balance page (src/credits-account.js): a code asked for, a code or
//     link sign-in, a sign-out;
//   - the connector sign-in (src/mcp-oauth.js): a code asked for, a code
//     sign-in, a grant issued, a grant revoked (and why);
//   - a credits key revoked (src/credits.js, through server.js);
//   - an account's access ended by the operator (its grants and sessions,
//     src/server/operator-credits.js), with the operator credential's name;
//   - wallet sign-in (src/wallet-sign-in.js): a sign-in, a sign-out.
//
// A process log is not a record: it rolls over with the host. This one is a
// state document (src/json-document.js: the state database when one is
// configured, shared across replicas and kept across deploys; a file
// otherwise, SIGN_IN_RECORD_FILE), read on /__operator/sign-in-record.json.
//
// WHAT A ROW HOLDS. One row per UTC day, kind, outcome, client, subject and
// reason, with its count and the first and last time it happened:
//   - kind: one of SIGN_IN_KINDS; outcome: ok, fail or limited;
//   - client: a keyed digest of the address (an IPv6 /64 is one client),
//     never the address, or "-" for an event no request raised;
//   - subject: a keyed digest of the account the event names (an email, a
//     credits key id, a wallet, a grant), never the account itself, or none;
//   - reason: a short word from the code that raised it (why a grant ended,
//     why a wallet sign-in was refused), never caller text.
// Never a token, a code, a session id, a cookie, an email or an address.
//
// BOUNDED. Rows are counted in memory and folded into the document on a timer
// (FLUSH_MS) and at the drain; at most PENDING_MAX distinct rows wait at once
// of one shedding class (any more fold into the day's overflow row for that
// kind and outcome), and the document keeps at most MAX_ROWS rows: past it,
// the oldest rows of the lowest class go first (shedClass): what anyone can
// raise with no account (a refusal, a code asked for, a sign-out), then
// wallet sign-ins (a new wallet costs nothing), then the rest, so a flood of
// either cannot push an email sign-in, a grant or a revocation out of the record. Every fold deletes rows older than KEEP_DAYS days, and so does
// the daily prune (pruneSignInRecord).
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument } from "./json-document.js";
import { limiterKey } from "./rate-limit.js";

export const SIGN_IN_RECORD_DOC = "sign-in-record";
/** Days a row is kept, today included. */
export const SIGN_IN_RECORD_KEEP_DAYS = 90;
export const SIGN_IN_RECORD_MAX_ROWS = 10_000;
export const SIGN_IN_RECORD_PENDING_MAX = 500;
const FLUSH_MS = () => Math.max(1_000, Number(process.env.SIGN_IN_RECORD_FLUSH_MS) || 15_000);
export const SIGN_IN_KINDS = Object.freeze([
  "balance-code", "balance-sign-in", "balance-sign-out",
  "connector-code", "connector-sign-in", "grant-issued", "grant-revoked",
  "credits-key-revoked", "account-access-ended",
  "wallet-sign-in", "wallet-sign-out",
]);
export const SIGN_IN_OUTCOMES = Object.freeze(["ok", "fail", "limited"]);
// The order rows go in past a bound: 0 first.
const OPEN_KINDS = new Set(["balance-code", "connector-code", "balance-sign-out", "wallet-sign-out"]);
const shedClass = (r) => (r.outcome !== "ok" || OPEN_KINDS.has(r.kind) ? 0 : r.kind === "wallet-sign-in" ? 1 : 2);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DIGEST_RE = /^[0-9a-f]{16}$|^overflow$|^-$/;
const SUBJECT_RE = /^[0-9a-f]{16}$|^-$/;
const REASON_RE = /^[a-z0-9_-]{1,32}$/;
const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

let processSecret = null;
function secret(env = process.env) {
  const s = String(env.HANGUP_FORGIVE_SALT || env.POW_SECRET || env.MPP_SECRET_KEY || "").trim();
  if (s) return s;
  if (!processSecret) processSecret = randomBytes(32).toString("hex");
  return processSecret;
}
const keyed = (purpose, value) => createHmac("sha256", secret()).update(`sign-in-record|${purpose}|${value}`).digest("hex").slice(0, 16);
/** The keyed digest of a client address (an IPv6 /64 is one client). Never the address. */
export function signInClientDigest(address) { return keyed("client", limiterKey(String(address ?? "?").trim())); }
/**
 * The keyed digest of an account: `email:<address>`, `key:<key id>`,
 * `wallet:<0x address>` or `grant:<grant id>` (an email and a wallet are
 * folded to lower case first). Never the account. "-" for none.
 */
export function signInSubjectDigest(subject) {
  if (typeof subject !== "string" || !subject) return "-";
  const i = subject.indexOf(":");
  const kind = i > 0 ? subject.slice(0, i) : "";
  const rest = i > 0 ? subject.slice(i + 1).trim() : "";
  if (!rest || !["email", "key", "wallet", "grant"].includes(kind)) return "-";
  return keyed("subject", `${kind}:${kind === "email" || kind === "wallet" ? rest.toLowerCase() : rest}`);
}

let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: SIGN_IN_RECORD_DOC, file: process.env.SIGN_IN_RECORD_FILE || join(dataRoot(), "sign-in-record.json"), log: () => {} }));
const bodyOf = (b) => (b && typeof b === "object" && b.rows && typeof b.rows === "object" && !Array.isArray(b.rows) ? b : { v: 1, rows: {} });
const keyOf = (r) => `${r.day}|${r.kind}|${r.outcome}|${r.client}|${r.subject}|${r.reason || ""}`;
const int = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
function validRow(r) {
  return Boolean(r) && typeof r === "object" && DAY_RE.test(r.day) && SIGN_IN_KINDS.includes(r.kind) && SIGN_IN_OUTCOMES.includes(r.outcome)
    && DIGEST_RE.test(String(r.client)) && SUBJECT_RE.test(String(r.subject)) && (r.reason == null || REASON_RE.test(r.reason))
    && int(r.n) > 0 && int(r.first) > 0 && int(r.last) >= int(r.first);
}

let pending = new Map(); // key -> row
let timer = null;
let flushing = null;
let failures = 0;
// Whether the unwritten rows of this row's class are at their bound, so a
// flood of one class never folds another's rows into an overflow row.
function classFull(row) {
  const c = shedClass(row);
  let n = 0;
  for (const r of pending.values()) if (shedClass(r) === c && ++n >= SIGN_IN_RECORD_PENDING_MAX) return true;
  return false;
}

/**
 * Note one event. `kind` from SIGN_IN_KINDS, `outcome` from SIGN_IN_OUTCOMES,
 * `ip` the client address (or none), `subject` an account as
 * signInSubjectDigest reads it, `reason` a short word of ours. Synchronous;
 * never throws, never waits.
 */
export function noteSignInEvent(kind, { outcome = "ok", ip = null, subject = null, reason = null, now = Date.now() } = {}) {
  try {
    if (!SIGN_IN_KINDS.includes(kind) || !SIGN_IN_OUTCOMES.includes(outcome)) return false;
    const why = typeof reason === "string" && REASON_RE.test(reason) ? reason : null;
    let row = { day: utcDay(now), kind, outcome, client: ip == null || ip === "" ? "-" : signInClientDigest(ip), subject: signInSubjectDigest(subject), ...(why ? { reason: why } : {}) };
    let k = keyOf(row);
    if (!pending.has(k) && pending.size >= SIGN_IN_RECORD_PENDING_MAX && classFull(row)) {
      row = { day: row.day, kind, outcome, client: "overflow", subject: "-" };
      k = keyOf(row);
    }
    const cur = pending.get(k);
    if (cur) { cur.n++; cur.last = now; } else pending.set(k, { ...row, n: 1, first: now, last: now });
    if (!timer) { timer = setInterval(() => { flushSignInRecord().catch(() => {}); }, FLUSH_MS()); timer.unref?.(); }
    return true;
  } catch { failures++; return false; }
}

/** The rows kept: those KEEP_DAYS days old or newer, at most MAX_ROWS, the lowest shedding class first. */
export function pruneSignInRows(rows, now = Date.now()) {
  const cutoff = utcDay(now - (SIGN_IN_RECORD_KEEP_DAYS - 1) * 86_400_000);
  const out = {};
  for (const [k, r] of Object.entries(rows || {})) if (validRow(r) && r.day >= cutoff && keyOf(r) === k) out[k] = r;
  const keys = Object.keys(out);
  if (keys.length > SIGN_IN_RECORD_MAX_ROWS) {
    keys.sort((a, b) => (shedClass(out[a]) - shedClass(out[b])) || (out[a].last - out[b].last));
    for (const k of keys.slice(0, keys.length - SIGN_IN_RECORD_MAX_ROWS)) delete out[k];
  }
  return out;
}
function mergeRows(into, add) {
  for (const [k, r] of add instanceof Map ? add : Object.entries(add || {})) {
    if (!validRow(r)) continue;
    const cur = into[k];
    into[k] = cur && validRow(cur)
      ? { ...cur, n: int(cur.n) + int(r.n), first: Math.min(int(cur.first), int(r.first)), last: Math.max(int(cur.last), int(r.last)) }
      : { ...r };
  }
  return into;
}

/** Fold the pending rows into the document. Never throws; a failed write keeps them for the next fold. */
export async function flushSignInRecord({ now = Date.now() } = {}) {
  if (flushing) await flushing;
  if (!pending.size) return { ok: true, flushed: false };
  const batch = pending;
  pending = new Map();
  const keep = () => { pending = new Map(Object.entries(mergeRows(Object.fromEntries(pending), batch))); failures++; return { ok: false }; };
  flushing = (async () => {
    try {
      const r = await docOf().update((b) => ({ v: 1, rows: pruneSignInRows(mergeRows({ ...bodyOf(b).rows }, batch), now) }), { fallback: null });
      return r?.ok ? { ok: true, flushed: true } : keep();
    } catch { return keep(); } finally { flushing = null; }
  })();
  return flushing;
}

/** The daily prune: rows past KEEP_DAYS are deleted even on a day with no new event. Never throws. */
export async function pruneSignInRecord({ now = Date.now() } = {}) {
  try {
    let removed = 0;
    const r = await docOf().update((b) => {
      const rows = bodyOf(b).rows;
      const kept = pruneSignInRows(rows, now);
      removed = Object.keys(rows).length - Object.keys(kept).length;
      return { v: 1, rows: kept };
    }, { fallback: null });
    return { ok: Boolean(r?.ok), removed };
  } catch { return { ok: false, removed: 0 }; }
}

/**
 * The operator view: rows newest first (stored and not yet written), with the
 * bounds. `subject` is an account as signInSubjectDigest reads it (digested
 * here, never kept).
 */
export async function signInRecordView({ kind = null, outcome = null, subject = null, since = null, limit = 500, now = Date.now() } = {}) {
  let stored = {};
  let readOk = true;
  try {
    const r = await docOf().read({ quiet: true });
    if (r?.ok) stored = bodyOf(r.exists ? r.body : null).rows; else readOk = false;
  } catch { readOk = false; }
  const want = subject ? signInSubjectDigest(subject) : null;
  const all = Object.values(pruneSignInRows(mergeRows(mergeRows({}, stored), pending), now));
  const lim = Math.max(1, Math.min(SIGN_IN_RECORD_MAX_ROWS, Math.floor(Number(limit) || 500)));
  const rows = all
    .filter((r) => (!kind || r.kind === kind) && (!outcome || r.outcome === outcome) && (!want || r.subject === want) && (!since || r.day >= String(since)))
    .sort((a, b) => b.last - a.last);
  return {
    stored: readOk, keepDays: SIGN_IN_RECORD_KEEP_DAYS, maxRows: SIGN_IN_RECORD_MAX_ROWS, kinds: SIGN_IN_KINDS, outcomes: SIGN_IN_OUTCOMES,
    total: rows.length, rows: rows.slice(0, lim).map((r) => ({ ...r, first: new Date(r.first).toISOString(), last: new Date(r.last).toISOString() })),
    partial: rows.length > lim, unwritten: pending.size, writeFailures: failures,
  };
}

/** Tests: forget this process's pending rows and document handle. */
export function _resetSignInRecordForTests() { pending = new Map(); doc = null; failures = 0; if (timer) { clearInterval(timer); timer = null; } }
