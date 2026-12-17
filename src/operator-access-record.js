// The operator access record: who signed in to the operator surfaces, who
// failed to, who signed out, every operator write and every operator read, by
// actor, kept 90 days.
//
// A process log is not a record: it rolls over with the host and holds no
// period anyone can state. This one is a state document (src/json-document.js:
// the state database when one is configured, shared across replicas and kept
// across deploys; a file otherwise, OPERATOR_ACCESS_FILE), read on
// /__operator/access-record.json.
//
// WHAT A ROW HOLDS. One row per UTC day, event kind, client and (for a write)
// route, with its count and the first and last time it happened:
//   - kind: one of KINDS (a wrong header token, a wrong session cookie, a
//     wrong token at the sign-in form, a wrong token on a write; a sign-in, a
//     sign-out, an operator write);
//   - client: a keyed digest of the address (an IPv6 /64 is one client),
//     never the address;
//   - route: for a write only, the method and the path below /__operator,
//     never the query or the body;
//   - actor: which credential it was (src/operator-actors.js): an actor's
//     name, "legacy" for the shared token or a session it opened, "passkey"
//     for a passkey session. Absent where none was presented.
// Passkey enrollments, removals, sign-ins and refusals (a counter that did
// not move forward is kept as passkey-clone), and an actor token used outside
// its rules (fail-scope) are rows too.
// Never a token, a session id, a cookie, a credential id or any part of one.
//
// BOUNDED. Rows are counted in memory and folded into the document on a timer
// (FLUSH_MS) and at the drain; at most PENDING_MAX distinct rows of those shed
// first, and as many of the rest, wait at once (any more fold into the day's overflow row for that kind), and the document
// keeps at most MAX_ROWS rows: past it, the oldest failure and sign-out rows
// go first, so a guessing or sign-out flood cannot push a sign-in or a write
// out of the record. A sign-out is noted only for a live session. Every
// fold deletes rows older than KEEP_DAYS days, and so does the daily prune
// (pruneOperatorAccess).
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument } from "./json-document.js";
import { limiterKey, providerBlockKey } from "./rate-limit.js";

export const OPERATOR_ACCESS_DOC = "operator-access";
/** Days a row is kept, today included. */
export const OPERATOR_ACCESS_KEEP_DAYS = 90;
export const OPERATOR_ACCESS_MAX_ROWS = 5_000;
export const OPERATOR_ACCESS_PENDING_MAX = 500;
const FLUSH_MS = () => Math.max(1_000, Number(process.env.OPERATOR_ACCESS_FLUSH_MS) || 15_000);
export const KINDS = Object.freeze(["fail-token", "fail-session", "fail-login", "fail-write", "fail-scope", "fail-passkey", "passkey-clone", "sign-in", "sign-out", "write", "read", "passkey-sign-in", "passkey-enroll", "passkey-remove"]);
// Shed first past MAX_ROWS: the failure kinds, sign-outs and reads (a
// sign-out row is kept only for a live session, but costs nothing to send),
// never a sign-in, a passkey change or a write before them.
const SHED_FIRST = new Set([...KINDS.filter((k) => k.startsWith("fail-")), "sign-out", "read"]);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLIENT_RE = /^[0-9a-f]{16}$|^overflow$/;
const ROUTE_RE = /^(POST|PUT|PATCH|DELETE) \/[A-Za-z0-9._~\-/]{0,120}$/;
const ACTOR_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

let processSecret = null;
function secret(env = process.env) {
  const s = String(env.HANGUP_FORGIVE_SALT || env.POW_SECRET || env.MPP_SECRET_KEY || "").trim();
  if (s) return s;
  if (!processSecret) processSecret = randomBytes(32).toString("hex");
  return processSecret;
}
/** The keyed digest of a client address (an IPv6 /64 is one client). Never the address. */
export function operatorClientDigest(address) {
  return createHmac("sha256", secret()).update(`operator-access|${limiterKey(String(address ?? "?").trim())}`).digest("hex").slice(0, 16);
}
/** The keyed digest of the wider network an address is in (IPv4 /16, IPv6 /32),
 *  read by the sign-in watch (src/operator-sign-in-watch.js). Never the network. */
export function operatorNetworkDigest(address) {
  return createHmac("sha256", secret()).update(`operator-network|${providerBlockKey(String(address ?? "?").trim())}`).digest("hex").slice(0, 16);
}
/** A write's route as kept: the method and the path below /__operator, no query. */
export function operatorRouteOf(method, path) {
  const m = String(method || "").toUpperCase();
  const p = `/${String(path || "").split("?")[0].replace(/^\/+/, "")}`.slice(0, 121).replace(/[^A-Za-z0-9._~\-/]/g, "_");
  const r = `${m} ${p}`;
  return ROUTE_RE.test(r) ? r : null;
}

let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: OPERATOR_ACCESS_DOC, file: process.env.OPERATOR_ACCESS_FILE || join(dataRoot(), "operator-access.json"), log: () => {} }));
const bodyOf = (b) => (b && typeof b === "object" && b.rows && typeof b.rows === "object" && !Array.isArray(b.rows) ? b : { v: 1, rows: {} });
// A row with no actor keeps the key it had before actors were recorded.
const keyOf = (r) => `${r.day}|${r.kind}|${r.client}|${r.route || ""}${r.actor ? `|${r.actor}` : ""}`;
const int = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
function validRow(r) {
  return Boolean(r) && typeof r === "object" && DAY_RE.test(r.day) && KINDS.includes(r.kind) && CLIENT_RE.test(String(r.client))
    && (r.route == null || ROUTE_RE.test(r.route)) && (r.actor == null || ACTOR_RE.test(r.actor)) && int(r.n) > 0 && int(r.first) > 0 && int(r.last) >= int(r.first);
}

let pending = new Map(); // key -> row
let timer = null;
let flushing = null;
let failures = 0;
// Whether the unwritten rows shed first (or the rest) are at their bound: a
// guessing flood never folds a sign-in or a write into an overflow row.
function classFull(kind) {
  let n = 0;
  for (const r of pending.values()) if (SHED_FIRST.has(r.kind) === SHED_FIRST.has(kind) && ++n >= OPERATOR_ACCESS_PENDING_MAX) return true;
  return false;
}

/**
 * Note one event. `kind` from KINDS, `ip` the client address, `route` (a
 * write) from operatorRouteOf, `actor` the credential's name (never a token).
 * Synchronous; never throws, never waits.
 */
export function noteOperatorAccess(kind, { ip = null, method = null, path = null, actor = null, now = Date.now() } = {}) {
  try {
    if (!KINDS.includes(kind)) return false;
    const route = kind === "write" ? operatorRouteOf(method, path) : null;
    const who = typeof actor === "string" && ACTOR_RE.test(actor) ? actor : null;
    let row = { day: utcDay(now), kind, client: operatorClientDigest(ip), ...(route ? { route } : {}), ...(who ? { actor: who } : {}) };
    let k = keyOf(row);
    if (!pending.has(k) && pending.size >= OPERATOR_ACCESS_PENDING_MAX && classFull(kind)) {
      row = { day: row.day, kind, client: "overflow" };
      k = keyOf(row);
    }
    const cur = pending.get(k);
    if (cur) { cur.n++; cur.last = now; } else pending.set(k, { ...row, n: 1, first: now, last: now });
    if (!timer) { timer = setInterval(() => { flushOperatorAccess().catch(() => {}); }, FLUSH_MS()); timer.unref?.(); }
    return true;
  } catch { failures++; return false; }
}

/** The rows kept: those KEEP_DAYS days old or newer, at most MAX_ROWS, failures and sign-outs shed first. */
export function pruneRows(rows, now = Date.now()) {
  const cutoff = utcDay(now - (OPERATOR_ACCESS_KEEP_DAYS - 1) * 86_400_000);
  const out = {};
  for (const [k, r] of Object.entries(rows || {})) if (validRow(r) && r.day >= cutoff && keyOf(r) === k) out[k] = r;
  const keys = Object.keys(out);
  if (keys.length > OPERATOR_ACCESS_MAX_ROWS) {
    // Oldest failure and sign-out rows first, then the oldest of the rest.
    keys.sort((a, b) => (SHED_FIRST.has(out[b].kind) - SHED_FIRST.has(out[a].kind)) || (out[a].last - out[b].last));
    for (const k of keys.slice(0, keys.length - OPERATOR_ACCESS_MAX_ROWS)) delete out[k];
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
export async function flushOperatorAccess({ now = Date.now() } = {}) {
  if (flushing) await flushing;
  if (!pending.size) return { ok: true, flushed: false };
  const batch = pending;
  pending = new Map();
  const keep = () => { pending = new Map(Object.entries(mergeRows(Object.fromEntries(pending), batch))); failures++; return { ok: false }; };
  flushing = (async () => {
    try {
      const r = await docOf().update((b) => ({ v: 1, rows: pruneRows(mergeRows({ ...bodyOf(b).rows }, batch), now) }), { fallback: null });
      return r?.ok ? { ok: true, flushed: true } : keep();
    } catch { return keep(); } finally { flushing = null; }
  })();
  return flushing;
}

/** The daily prune: rows past KEEP_DAYS are deleted even on a day with no new event. Never throws. */
export async function pruneOperatorAccess({ now = Date.now() } = {}) {
  try {
    let removed = 0;
    const r = await docOf().update((b) => {
      const rows = bodyOf(b).rows;
      const kept = pruneRows(rows, now);
      removed = Object.keys(rows).length - Object.keys(kept).length;
      return { v: 1, rows: kept };
    }, { fallback: null });
    return { ok: Boolean(r?.ok), removed };
  } catch { return { ok: false, removed: 0 }; }
}

/** The operator view: rows newest first (stored and not yet written), with the bounds. */
export async function operatorAccessView({ kind = null, since = null, actor = null, limit = 500, now = Date.now() } = {}) {
  let stored = {};
  let readOk = true;
  try {
    const r = await docOf().read({ quiet: true });
    if (r?.ok) stored = bodyOf(r.exists ? r.body : null).rows; else readOk = false;
  } catch { readOk = false; }
  const all = Object.values(pruneRows(mergeRows(mergeRows({}, stored), pending), now));
  const lim = Math.max(1, Math.min(OPERATOR_ACCESS_MAX_ROWS, Math.floor(Number(limit) || 500)));
  const rows = all
    .filter((r) => (!kind || r.kind === kind) && (!since || r.day >= String(since)) && (!actor || r.actor === actor))
    .sort((a, b) => b.last - a.last);
  return {
    stored: readOk, keepDays: OPERATOR_ACCESS_KEEP_DAYS, maxRows: OPERATOR_ACCESS_MAX_ROWS, kinds: KINDS,
    total: rows.length, rows: rows.slice(0, lim).map((r) => ({ ...r, first: new Date(r.first).toISOString(), last: new Date(r.last).toISOString() })),
    partial: rows.length > lim, unwritten: pending.size, writeFailures: failures,
  };
}

/** Tests: forget this process's pending rows and document handle. */
export function _resetOperatorAccessForTests() { pending = new Map(); doc = null; failures = 0; if (timer) { clearInterval(timer); timer = null; } }
