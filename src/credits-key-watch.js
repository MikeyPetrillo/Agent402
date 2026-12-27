// A credits key used again after a long idle period: counted for the
// operator, and, with the network watch on, counted again when that use came
// from a network the key was not seen on before. A signal for a key that
// leaked while its holder was not looking. COUNTS ONLY: nothing here refuses
// a call, slows one, tells the caller anything or mails anyone.
//
//   idleKeyReturns     a key that works was used after CREDITS_KEY_IDLE_DAYS
//                      (default 30) or more without a use. Read from the
//                      key's own record (its last use, else its creation),
//                      which the record already keeps: no new data.
//   idleKeyNewNetwork  the part of those that came from a network not on
//                      file for the key. Counted only with the network watch
//                      on and a history to compare with.
// Both are events of src/credits-ops-counts.js, read on /__operator/credits.json
// (counts per UTC day; never a key, a key id or an address).
//
// THE NETWORK WATCH is off unless CREDITS_KEY_NETWORK_WATCH is exactly `on`.
// Off, this module keeps nothing. On, it keeps one state document
// (src/json-document.js: the state database when one is configured, else
// CREDITS_KEY_WATCH_FILE) holding, per key, at most MAX_NETS keyed digests of
// the networks it was used from and the UTC day of the last change:
//   - a network is an IPv4 /24 or an IPv6 /48 (wideNetworkKey), never an address;
//   - the row is named by a keyed digest of the key id, never the id or the key;
//   - both digests are HMACs under the server's own secret, cut to 16 hex
//     characters, as the sign-in record keeps its clients and accounts
//     (src/sign-in-record.js). With no secret configured the digests are
//     per process, and the watch has no history after a restart;
//   - a row is deleted KEEP_DAYS after its last change, and the document holds
//     at most MAX_KEYS rows (the oldest go first).
// The privacy page lists every place a keyed hash of an address is kept, so
// the watch is turned on together with that page's sentence for it, not
// before; the same change adds its rows to what a subject's erasure deletes
// (the rows are named by a digest of the key id, so a key's row can be found).
//
// A use is judged against what was on file before it. A key with no history
// (the watch was off, the document has not been read yet, or its row aged out)
// counts as an idle return only: nothing can be said about its network.
// A connector grant's calls and this server's own loopback calls are not the
// bearer key arriving from a network, and are not read.
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument } from "./json-document.js";
import { wideNetworkKey } from "./rate-limit.js";
import { noteCreditsOps } from "./credits-ops-counts.js";

export const CREDITS_KEY_WATCH_DOC = "credits-key-watch";
export const CREDITS_KEY_WATCH_KEEP_DAYS = 400;
export const CREDITS_KEY_WATCH_MAX_KEYS = 20_000;
export const CREDITS_KEY_WATCH_MAX_NETS = 4;
// The networks not yet written, one row a key. Full, a key with no row here
// is not remembered until the next fold: flushCreditsKeyWatch (every FLUSH_MS,
// and at drain) writes the rows to the document and starts an empty map, so a
// new key gets a row again within one flush period; a key already waiting
// keeps adding networks to its row (scripts/test-credits-key-watch.js).
const PENDING_MAX = 2_000;
export const CREDITS_KEY_WATCH_PENDING_MAX = PENDING_MAX;
const COUNTED_MAX = 5_000;
// One idle return per key per process inside this long: calls sent at once all
// read the same last use, and are one return.
const RECOUNT_MS = 24 * 3_600_000;
// A row in use is dated again this often, so it does not age out under its key.
const REDATE_DAYS = 30;
const FLUSH_MS = () => Math.max(1_000, Number(process.env.CREDITS_KEY_WATCH_FLUSH_MS) || 60_000);
const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DIGEST_RE = /^[0-9a-f]{16}$/;
const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/** Days without a use after which the next use is an idle return (1 to 3650, default 30). */
export function creditsKeyIdleDays(env = process.env) {
  const n = Math.floor(Number(env.CREDITS_KEY_IDLE_DAYS));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 3650) : 30;
}
/** Whether networks are kept at all. */
export const creditsKeyNetworkWatchOn = (env = process.env) => String(env.CREDITS_KEY_NETWORK_WATCH || "") === "on";

let processSecret = null;
function secret(env = process.env) {
  const s = String(env.HANGUP_FORGIVE_SALT || env.POW_SECRET || env.MPP_SECRET_KEY || "").trim();
  if (s) return s;
  if (!processSecret) processSecret = randomBytes(32).toString("hex");
  return processSecret;
}
const keyed = (purpose, value) => createHmac("sha256", secret()).update(`credits-key-watch|${purpose}|${value}`).digest("hex").slice(0, 16);
/** The keyed digest a key's row is named by. Never the key id. */
export const creditsKeyWatchKeyDigest = (keyId) => keyed("key", String(keyId));
/** The keyed digest of the network an address is in (IPv4 /24, IPv6 /48). Never the address. */
export const creditsKeyWatchNetworkDigest = (address) => keyed("net", wideNetworkKey(String(address ?? "").trim()));

const LOOPBACK_RE = /^(?:127\.|::1$|::ffff:127\.)/;

let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: CREDITS_KEY_WATCH_DOC, file: process.env.CREDITS_KEY_WATCH_FILE || join(dataRoot(), "credits-key-watch.json"), log: () => {} }));
const validRow = (r) => Boolean(r) && typeof r === "object" && DAY_RE.test(r.day) && Array.isArray(r.nets) && r.nets.length <= CREDITS_KEY_WATCH_MAX_NETS && r.nets.every((n) => DIGEST_RE.test(n));
const rowsOf = (b) => (b && typeof b === "object" && b.rows && typeof b.rows === "object" && !Array.isArray(b.rows) ? b.rows : {});

let known = null;         // key digest -> { nets, day }, as the document last read; null before the first read
let knownAt = 0;          // when `known` was last read or written (the caller's clock)
let writes = 0;           // folds made here: a read that began before one is not applied over it
let loading = null;
let pending = new Map();  // key digest -> { nets, day }: newest network first
let counted = new Map();  // key digest -> when its idle return was last counted
let timer = null;
let flushing = null;
let failures = 0;

// Read again every REFRESH_MS, so a network another container folded in is
// on file here too.
const REFRESH_MS = 10 * 60_000;
function load(now = Date.now()) {
  if (loading) return loading;
  const began = writes;
  loading = (async () => {
    try {
      const r = await docOf().read({ quiet: true });
      if (r?.ok && began === writes) { known = new Map(Object.entries(rowsOf(r.exists ? r.body : null)).filter(([k, v]) => DIGEST_RE.test(k) && validRow(v))); knownAt = now; }
    } catch { /* read again by the next use */ } finally { loading = null; }
  })();
  return loading;
}

/** The rows kept: valid, KEEP_DAYS old or newer, at most MAX_KEYS (the oldest day goes first). */
export function pruneCreditsKeyWatchRows(rows, now = Date.now()) {
  const cutoff = utcDay(now - (CREDITS_KEY_WATCH_KEEP_DAYS - 1) * DAY_MS);
  const out = {};
  for (const [k, r] of Object.entries(rows || {})) if (DIGEST_RE.test(k) && validRow(r) && r.day >= cutoff) out[k] = { nets: [...r.nets], day: r.day };
  const keys = Object.keys(out);
  if (keys.length > CREDITS_KEY_WATCH_MAX_KEYS) {
    keys.sort((a, b) => (out[a].day < out[b].day ? -1 : out[a].day > out[b].day ? 1 : 0));
    for (const k of keys.slice(0, keys.length - CREDITS_KEY_WATCH_MAX_KEYS)) delete out[k];
  }
  return out;
}
// The newer row's networks first, each once, at most MAX_NETS.
const mergeRow = (older, newer) => ({ nets: [...new Set([...(newer?.nets || []), ...(older?.nets || [])])].slice(0, CREDITS_KEY_WATCH_MAX_NETS), day: [older?.day, newer?.day].filter(Boolean).sort().pop() });
function mergeRows(into, add) {
  for (const [k, r] of add instanceof Map ? add : Object.entries(add || {})) if (DIGEST_RE.test(k) && validRow(r)) into[k] = into[k] && validRow(into[k]) ? mergeRow(into[k], r) : { nets: [...r.nets], day: r.day };
  return into;
}

function remember(kd, nd, now) {
  const day = utcDay(now);
  const on = known?.get(kd), wait = pending.get(kd);
  const seen = Boolean(on?.nets.includes(nd) || wait?.nets.includes(nd));
  const stale = !on || on.day < utcDay(now - REDATE_DAYS * DAY_MS);
  if (seen && !(stale && !wait)) return;
  if (!wait && pending.size >= PENDING_MAX) return; // bounded: a flood of new keys waits for the next fold
  pending.set(kd, mergeRow(wait, { nets: [nd], day }));
  if (!timer) { timer = setInterval(() => { flushCreditsKeyWatch().catch(() => {}); }, FLUSH_MS()); timer.unref?.(); }
}

/**
 * Note one accepted use of a credits key. `lastUsedAt` is the key's last use
 * before this one (else its creation), as its record holds it; `ip` the
 * client address. Synchronous; never throws; never waits. Returns what was
 * judged, `{ idle, newNetwork }` (newNetwork: true, false, or null when
 * nothing could be said), or null when the use was not read.
 */
export function noteCreditsKeyUse({ keyId, ip = null, lastUsedAt = null, now = Date.now(), env = process.env } = {}) {
  try {
    if (typeof keyId !== "string" || !keyId) return null;
    const address = String(ip ?? "").trim();
    if (address && LOOPBACK_RE.test(address)) return null;
    const last = lastUsedAt == null ? NaN : new Date(lastUsedAt).getTime();
    const idle = Number.isFinite(last) && now - last >= creditsKeyIdleDays(env) * DAY_MS;
    const kd = creditsKeyWatchKeyDigest(keyId);
    let newNetwork = null;
    if (creditsKeyNetworkWatchOn(env) && address) {
      if (!known || now - knownAt > REFRESH_MS) void load(now);
      const nd = creditsKeyWatchNetworkDigest(address);
      const on = known?.get(kd), wait = pending.get(kd);
      const have = [...(on?.nets || []), ...(wait?.nets || [])];
      if (idle && have.length) newNetwork = !have.includes(nd);
      remember(kd, nd, now);
    }
    if (idle && !(now - (counted.get(kd) || 0) < RECOUNT_MS)) {
      if (counted.size >= COUNTED_MAX) counted.delete(counted.keys().next().value);
      counted.set(kd, now);
      noteCreditsOps("idleKeyReturns", now);
      if (newNetwork === true) noteCreditsOps("idleKeyNewNetwork", now);
    }
    return { idle, newNetwork };
  } catch { failures++; return null; }
}

/** Fold the networks not yet written into the document. Never throws; a failed write keeps them. */
export async function flushCreditsKeyWatch({ now = Date.now() } = {}) {
  if (flushing) await flushing.catch(() => {});
  if (!pending.size) return { ok: true, flushed: false };
  const batch = pending;
  pending = new Map();
  const keep = () => { for (const [k, r] of batch) pending.set(k, mergeRow(r, pending.get(k))); failures++; return { ok: false }; };
  flushing = (async () => {
    try {
      let merged = null;
      const r = await docOf().update((b) => { merged = pruneCreditsKeyWatchRows(mergeRows({ ...rowsOf(b) }, batch), now); return { v: 1, rows: merged }; }, { fallback: null });
      if (!r?.ok) return keep();
      known = new Map(Object.entries(merged || {})); knownAt = now; writes++;
      return { ok: true, flushed: true };
    } catch { return keep(); } finally { flushing = null; }
  })();
  return flushing;
}

/** The operator's read of the watch itself: switches and sizes, never a digest. */
export function creditsKeyWatchStatus(env = process.env) {
  return { idleDays: creditsKeyIdleDays(env), networkWatch: creditsKeyNetworkWatchOn(env) ? "on" : "off", keysOnFile: known ? known.size : null, unwritten: pending.size, keepDays: CREDITS_KEY_WATCH_KEEP_DAYS, failures };
}

/** Test seams. */
export function __resetCreditsKeyWatchForTest() {
  doc = null; known = null; knownAt = 0; writes = 0; loading = null; pending = new Map(); counted = new Map(); failures = 0; flushing = null;
  if (timer) { clearInterval(timer); timer = null; }
}
export async function __loadCreditsKeyWatchForTest(now = Date.now()) { if (loading) await loading; known = null; await load(now); return known ? known.size : null; }
