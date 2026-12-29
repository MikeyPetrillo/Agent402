// Agent wish loop: capture demand for tools we don't have yet, instead of
// losing it silently when a caller finds nothing useful and leaves. This
// module is the write path + aggregate view for that signal: free text ->
// normalized cluster -> (eventually) a real tool.
//
// Storage: JSONL, one record per line, appended; lines older than
// WISH_RETENTION_DAYS are rotated out into one rollup record (see
// rotateWishes). Same volume contract as
// stats.js/pow.js (persist to /data when mounted) but the fallback is
// SILENT — losing wish history on a restart is an acceptable tradeoff for a
// demand-signal feature, unlike payment counters or PoW replay state, so
// there's no production hard-stop here.
import { WISH_RETENTION_DEFAULT_DAYS, wishRetentionDays } from "./demand-notices.js";
import { minOf } from "./spread-safe.js";
import { dataRoot } from "./data-root.js";
import {
  existsSync, readFileSync, fstatSync, readSync, closeSync,
} from "node:fs";
import { privateAppend, privateOpen, privateReadFile, privateWriteAtomic } from "./private-file.js";
import { join } from "node:path";
import { createHash, createHmac } from "node:crypto";
import { logSafe } from "./log-safe.js";
import { logLines, imports, stateDbEnabled, stateDbSchema, trackStoreReady, reconcileLogFile, withSchemaLock, withImportSlot, withStateTx, stateQuery, leased } from "./state-db.js";
import { retryingLoad } from "./store-retry.js";
import { limiterKey } from "./rate-limit.js";
import { callerCode, isOldCode, randomCode, startDayKeys, tickDayKeys, useDayKeyFile } from "./wish-day-key.js";

const HAS_DATA_DIR = existsSync("/data");
const DATA_DIR = dataRoot();
let WISH_FILE = process.env.WISH_FILE || join(DATA_DIR, "wishes.jsonl");
// In the state database the log is the "wishes" stream of log_lines (one row
// per line, imported from the file once); the file stays the record without one.
export const WISH_STREAM = "wishes";
let importedFromFile = false;

const NEED_MAX = 500;
const CONTEXT_MAX = 300;
const MAX_READ_BYTES = 5 * 1024 * 1024; // 5MB boot-read cap; beyond that, tail only.
const CLUSTER_CAP = 20_000; // bound in-memory distinct-cluster growth

// Rate limits: mirrors the /api/index/register pattern in server.js — a
// per-IP sliding window plus a global sliding window, checked in that order.
// Find-miss records (implicit, server-generated) are exempt: they're capped
// naturally by /api/find's own traffic and the file-line cap below, and
// penalizing a caller for a search that happened to miss would be wrong.
const IP_WINDOW_MS = 3_600_000; // 1 hour
const IP_MAX = 10;
// find-miss is exempt from the EXPLICIT-wish limit above for a good reason: a
// caller whose /api/find query legitimately missed must never be punished with
// a 429 on a search. But exemption from penalty is not a reason for exemption
// from VOLUME, and it was both: a novel unmatched query wrote a cluster with no
// per-IP bound at all, so one rotating client could fill CLUSTER_CAP (20k) in
// about 34 hours, after which every genuinely new demand signal is discarded.
// This bound is deliberately generous - a real agent exploring the catalog will
// not approach it - and exceeding it DROPS THE RECORDING rather than failing the
// caller's request.
const FIND_MISS_MAX_PER_HOUR = Number(process.env.WISH_FIND_MISS_MAX_PER_HOUR) || 60;
let findMissHits = new Map(); // ip -> timestamp[]
const GLOBAL_WINDOW_MS = 24 * 3_600_000; // 1 day
const GLOBAL_MAX = 100;

let MAX_LINES = 50_000;

let ipHits = new Map(); // ip -> timestamp[]
let globalHits = [];
let clusters = new Map(); // normalizedKey -> { count, firstSeen, lastSeen, sources, issueOpened }
let rolled = new Map(); // clusterHash(normalizedKey) -> { count, firstSeen, lastSeen, sources, callerCount, issueOpened } (rotated lines, no text)
let lineCount = 0;
let capReached = false;

// Threshold at which a repeated cluster is loud-logged as worth building. No
// GitHub API call from the server (no token in prod) — /api/wishes exposes
// the aggregate so a scheduled workflow can poll it and open the issue.
export const WISH_THRESHOLD = 5;

// A raw count is not enough to auto-open a public GitHub issue: one script can
// POST the same string 5 times in a minute (observed 2026-07-17: a single
// source drove a cluster to 100+ identical hits in a few hours, minting three
// junk issues). A cluster QUALIFIES only when it also shows independence —
// either corroboration across ≥2 distinct sources (api / mcp / find-miss), or
// demand sustained past QUALIFY_MIN_SPAN_MS. A genuine gap is hit by different
// agents across different surfaces, or recurs over days; a scripted burst is
// one source in one sitting and clears neither bar. Honest limit (same framing
// as the router's per-seller Sybil cap): a patient spammer can still drip over
// 24h or add a decoy hit on a second surface — this raises the cost from "5
// curls" to "sustained or multi-surface", it doesn't make gaming impossible.
// The wish is always recorded and visible on /api/wishes regardless; this gate
// only governs which clusters auto-open an issue.
export const QUALIFY_MIN_SPAN_MS = 24 * 3_600_000; // 24h

// Distinct CALLERS a cluster needs before it qualifies. Measured 2026-08-27:
// one scripted sweep re-ran ~30 queries against /api/find for two days and,
// because find-miss recording is rate-limit exempt and had no per-caller
// dedupe, every one of them "qualified" (5+ hits over 24h from ONE source
// that was really one machine). A caller is a day-scoped code made from the IP
// (never the IP itself, src/wish-day-key.js): the same machine on the same day
// is one caller however many times it asks. Three distinct callers is the
// bar; a single bot can no longer manufacture a qualified cluster, and a
// patient bot now needs three machines or three days.
export const QUALIFY_MIN_CALLERS = 3;

// A board is an instrument, not an archive. A cluster nobody has asked for in
// this long is history: it cannot qualify (qualification needs 3 distinct
// day-scoped callers and legacy lines carry none), and it sits at the top of
// the board on accumulated hits, which is where the eye goes. Measured
// 2026-09-11: 199 of 200 rows were pre-fingerprint, 98 of them one scripted
// sweep seventeen days earlier with hit counts clustered at 57-61 - the board
// looked busy and carried no signal.
//
// This HIDES, it does not delete (deletion is the retention window below,
// which keeps the counts); the aggregate is the view, and `staleHidden` says
// how many rows the view is holding back so the omission is visible rather
// than a silent trim.
export const WISH_STALE_DAYS = Number(process.env.WISH_STALE_DAYS) > 0 ? Number(process.env.WISH_STALE_DAYS) : 30;

// RETENTION. The record is no longer kept forever: a line (request text, its
// optional context, the caller fingerprint) older than wishRetentionDays()
// (WISH_RETENTION_DAYS, default 180) is deleted by rotateWishes, from the
// file and from the database stream alike. What it contributed to the
// counts the board publishes (totalWishes, distinctClusters,
// qualifiedClusters, and each live row's count, sources, callers and
// first-seen) is folded into ONE rollup record keyed by a keyed hash of the
// normalized text, never the text: a later wish with the same text merges
// with its rolled-up history, so rotation changes no published number and
// exposes nothing the board did not already show. Caller fingerprints are
// day-scoped, so a rolled-up caller count and a live caller set never
// overlap and their sum is exact. One exception: a cluster that is not demand
// (notDemandReason) is rolled up without its callers.
export { WISH_RETENTION_DEFAULT_DAYS, wishRetentionDays };
export const WISH_ROTATE_EVERY_MS = 6 * 3_600_000;
const CALLERS_PER_CLUSTER_CAP = 1000;
const ASKS_PER_CLUSTER_CAP = 2000;

// The served-overlay floor. FIND_WEAK_SCORE (3) is the threshold below which
// /api/find records a miss; reusing it as the "served" bar marked 17 of 48
// qualified clusters as served by matches scoring 5 to 24 ("todo task
// manager" -> fund-report at 5). A cluster is served only when the catalog
// answers it with a real match.
//
// It is a floor for a score alone. A score grows with the rare words a request
// holds, so a short everyday one ("live bitcoin price in usd", 42) can sit
// under it with the right tool first: a match named by every word the request
// turns on is reported whatever it scored (namedFor, src/demand-radar.js).
export const WISH_SERVED_MIN_SCORE = 45;

/** The key a rotated cluster is kept under: a keyed hash of its normalized
 *  text (WISH_CALLER_SALT, else POW_SECRET; unkeyed sha256 without either).
 *  Nothing about a caller is made with that key (src/wish-day-key.js).
 *  Never the text. */
export function clusterHash(key) {
  const secret = (process.env.WISH_CALLER_SALT || process.env.POW_SECRET || "").trim();
  const h = secret ? createHmac("sha256", secret).update(`cluster|${key}`) : createHash("sha256").update(`cluster|${key}`);
  return h.digest("hex").slice(0, 24);
}
const hashOf = (key, c) => {
  if (c && c.__h && c.__hk === key) return c.__h;
  const h = clusterHash(key);
  if (c) { Object.defineProperty(c, "__h", { value: h, writable: true, configurable: true }); Object.defineProperty(c, "__hk", { value: key, writable: true, configurable: true }); }
  return h;
};
const callerCountOf = (c) => (c?.callers instanceof Set ? c.callers.size : Number(c?.callerCount) || 0);
/** A live cluster with its rolled-up history added (or the live cluster unchanged). */
function withRolled(key, c) {
  const r = rolled.size ? rolled.get(hashOf(key, c)) : null;
  if (!r) return c;
  return {
    count: c.count + r.count,
    firstSeen: Math.min(c.firstSeen || Infinity, r.firstSeen || Infinity),
    lastSeen: Math.max(c.lastSeen || 0, r.lastSeen || 0),
    sources: Object.fromEntries(["api", "mcp", "find-miss"].map((s) => [s, (c.sources?.[s] || 0) + (r.sources?.[s] || 0)])),
    callerCount: callerCountOf(c) + (Number(r.callerCount) || 0),
    issueOpened: !!(c.issueOpened || r.issueOpened),
  };
}
/** Every cluster the board counts: live ones (merged with their history) and rolled-up ones with no live line, as [textKey|null, cluster]. */
function mergedClusters() {
  const out = [];
  const used = new Set();
  for (const [key, c] of clusters) {
    if (rolled.size) { const h = hashOf(key, c); if (rolled.has(h)) used.add(h); }
    out.push([key, withRolled(key, c)]);
  }
  for (const [h, r] of rolled) if (!used.has(h)) out.push([null, r]);
  return out;
}

// Text typed to try the form, word for word (spaces, underscores and hyphens
// read alike). Whole text only: "sms test numbers" is a request.
const PLACEHOLDER_TEXT = new Set([
  "test", "tests", "testing", "test test", "test need", "test wish", "test request", "a benign test request",
  "sample", "sample need", "sample text", "example", "example need", "placeholder", "your need here",
  "foo", "foo bar", "foobar", "lorem ipsum", "asdf",
]);
/** What a cluster's text alone says: "placeholder" (filler typed to try the
 *  form), "one_word" (no space in it: a product or seller name, an address, a
 *  code fragment, or a topic), or null. A script written without spaces
 *  between words is never read as one word. */
export function needShape(key) {
  const k = String(key || "");
  if (PLACEHOLDER_TEXT.has(k.replace(/[\s_-]+/g, " ").trim())) return "placeholder";
  return k && !/\s/.test(k) && !/(?!\p{Script=Latin})\p{L}/u.test(k) ? "one_word" : null;
}
/**
 * Why a cluster is not read as a request for a tool, or null when it may be:
 *   placeholder       filler text
 *   one_word_search   one word that callers only ever searched for. Most are
 *                     names somebody looked up, and nothing in the word says
 *                     which are not, so it waits for one explicit request
 *                     (POST /api/wish or the connector's demand.request).
 * The cluster is recorded, counted and listed with this reason; it only never
 * qualifies. The text decides, never a catalog match or its score.
 */
export function notDemandReason(key, c) {
  const shape = needShape(key);
  if (shape === "placeholder") return "placeholder";
  return shape === "one_word" && !((c?.sources?.api || 0) + (c?.sources?.mcp || 0)) ? "one_word_search" : null;
}
const qualifies = (key, c) => clusterQualifies(c) && !notDemandReason(key, c);

// Does a cluster's shape clear the anti-spam bar described above? Exported so
// the unit tests read the same definition; the board and the wish-issues
// workflow's gate also leave out what notDemandReason names.
export function clusterQualifies(c) {
  if (!c || c.count < WISH_THRESHOLD) return false;
  const distinctSources = ["api", "mcp", "find-miss"].filter((s) => (c.sources?.[s] || 0) > 0).length;
  const spanMs = (c.lastSeen || 0) - (c.firstSeen || 0);
  const callers = c.callers instanceof Set ? c.callers.size : (c.callerCount || 0);
  return callers >= QUALIFY_MIN_CALLERS && (distinctSources >= 2 || spanMs >= QUALIFY_MIN_SPAN_MS);
}

/**
 * Served-overlay for the operator board: mark every cluster whose text NOW
 * finds a real catalog tool. A qualified cluster is a demand signal only
 * while the catalog can't answer it - one cluster (2026-07-28)
 * stayed qualified for 8 days AFTER the tools it asked for shipped, because
 * qualification looks at count/span/sources, never at the catalog. scoreFn
 * is injected (server wires findTools + CATALOG) so this stays pure and the
 * threshold lives with the caller. Mutates and returns the same array.
 */
/** Attach the resolver's closest catalog match to each cluster, as EVIDENCE
 *  rather than as a verdict.
 *
 *  This used to set `served: {slug, score}` whenever the score cleared a
 *  threshold, and the operator board rendered that as "served - not
 *  outstanding demand". It was wrong often enough to hide real demand:
 *  measured across 138 marked clusters on the live board, fx-historical
 *  (foreign exchange) was marked as serving "historical technical evidence
 *  website", and image-dominant-color was marked as serving "index url
 *  metadata api at ..." at a score of 98.3.
 *
 *  Four candidate rules were measured against that board and every one traded
 *  a false positive for a worse false negative. Requiring the wish to cover
 *  the slug's tokens downgraded unit-convert on "convert us gallons to
 *  liters", crypto-indicators on "price and rsi ema", and unemployment-rate
 *  on "bls cpi unemployment". Term coverage ranked the known-bad match ABOVE
 *  two known-good ones. Score does not separate them either, and neither does
 *  the margin over the runner-up (the worst match had the widest margin).
 *
 *  The reason none of them work is that the resolver scores NAME SIMILARITY,
 *  not whether a tool answers a need. It cannot support a binary verdict, so
 *  this no longer states one. The slug and the score are reported and the
 *  reader judges: at 109 the match is obvious, at 47 it deserves suspicion.
 *  That is strictly more information than the old boolean carried, and none
 *  of it is a claim we cannot evidence.
 *
 *  Nothing is suppressed by this annotation and nothing ever was: it is a
 *  label on an operator board, and qualification never consulted it. */
export function annotateServed(clusters, scoreFn, minScore) {
  for (const c of clusters || []) {
    try {
      const top = scoreFn(c.text);
      if (top && (top.score >= minScore || top.named === true)) c.closestMatch = { slug: top.slug, score: Math.round(top.score) };
    } catch { /* annotation is best-effort - the board must render regardless */ }
  }
  return clusters;
}

/**
 * annotateServed, handing the event loop back between clusters. Each cluster
 * is one catalog search, and the operator board annotates up to 500 of them:
 * run in one turn that held the thread 2-3 s on prod (2026-09-26). Same
 * annotation, same order.
 */
export async function annotateServedAsync(clusters, scoreFn, minScore, { sliceMs = 8 } = {}) {
  let sliceStart = performance.now();
  for (const c of clusters || []) {
    annotateServed([c], scoreFn, minScore);
    if (performance.now() - sliceStart >= sliceMs) {
      await new Promise((r) => setImmediate(r));
      sliceStart = performance.now();
    }
  }
  return clusters;
}

function normalize(s) {
  return String(s || "").toLowerCase().trim().replace(/\s+/g, " ");
}

// Exact JS stringification artifacts. These are what a broken caller sends,
// never what a person types when they want something built.
const NON_QUERY = new Set([
  "undefined", "null", "nan", "[object object]", "true", "false",
  "none", "n/a", "na", "-", "--", "...", "?",
]);

/** Is this normalized string a client bug rather than a capability request? */
export function isNonQuery(key) {
  const k = String(key || "").trim();
  if (!k) return true;
  if (NON_QUERY.has(k)) return true;
  if (k.length < 2) return true;          // "a", "0", "-"
  if (!/[a-z]/i.test(k)) return true;     // "18", "0", "30", "1.5", "!!!"
  return false;
}

let overflowWarned = false;

function upsertCluster(key, source, ts, caller) {
  let c = clusters.get(key);
  if (!c) {
    if (clusters.size >= CLUSTER_CAP) {
      // Overflow guard: never grow the in-memory map without bound. The caller
      // still gets a normal { recorded: true } response, because failing a
      // search or a wish submission over OUR capacity limit would be worse.
      //
      // But it is logged LOUDLY and once, because a silent drop makes "no new
      // demand arrived" and "we stopped listening an hour ago" look identical
      // on the board, and the board is what decides what gets built.
      if (!overflowWarned) {
        overflowWarned = true;
        console.warn(`[wish] cluster cap reached (${CLUSTER_CAP}) - NEW distinct wishes are being DROPPED and the demand board is no longer complete. Investigate before trusting it.`);
      }
      return { count: 1, firstSeen: ts, lastSeen: ts, sources: { [source]: 1 }, issueOpened: false, callers: new Set(caller ? [caller] : []), __overflow: true };
    }
    c = { count: 0, firstSeen: ts, lastSeen: ts, sources: { api: 0, mcp: 0, "find-miss": 0 }, issueOpened: false, callers: new Set(), asks: [] };
    clusters.set(key, c);
  }
  c.count++;
  c.lastSeen = ts;
  c.sources[source] = (c.sources[source] || 0) + 1;
  if (caller && c.callers.size < CALLERS_PER_CLUSTER_CAP) c.callers.add(caller);
  // When each request was sent, so a read can count only some of them (asksOf).
  c.asks.push([ts, source, caller || null]);
  if (c.asks.length > ASKS_PER_CLUSTER_CAP) c.asks.shift();
  return c;
}

/** One wording asked five times or more with every gap within 1% of the same
 *  length, ten minutes or longer: one program on a timer, whatever caller codes
 *  it came under. A timer that skipped a run is not noticed. */
export function onTimer(asks) {
  if (!Array.isArray(asks) || asks.length < 5) return false;
  const at = asks.map((a) => a[0]).sort((a, b) => a - b);
  const every = (at[at.length - 1] - at[0]) / (at.length - 1);
  return every >= 600_000 && at.every((t, i) => i === 0 || Math.abs(t - at[i - 1] - every) <= every * 0.01);
}
/**
 * The requests behind several clusters, counted together: signals, sources,
 * first and last date, and distinct (day-scoped) callers, each once whatever
 * wording they used, with how many first asked in the last 30 days and in the
 * 30 before. `since` counts only requests sent at or after that time. Counts
 * only: the fingerprints stay here. Rolled-up history has neither text nor
 * fingerprints left, so its caller count is added when `since` is not given.
 */
export function asksOf(keys, { now = Date.now(), since = null } = {}) {
  const month = 30 * 86_400_000;
  const seen = new Map();
  const sources = { api: 0, mcp: 0, "find-miss": 0 };
  let count = 0, first = null, last = null, rolledCallers = 0;
  for (const key of keys || []) {
    const c = clusters.get(key);
    if (!c) continue;
    const timer = onTimer(c.asks);
    for (const [ts, source, code] of c.asks || []) {
      if (since !== null && !(ts >= since)) continue;
      const id = timer && code ? `timer:${key}` : code;
      count++; sources[source] = (sources[source] || 0) + 1;
      if (first === null || ts < first) first = ts;
      if (last === null || ts > last) last = ts;
      if (id && !(seen.get(id) <= ts)) seen.set(id, ts);
    }
    const r = since === null && rolled.size ? rolled.get(hashOf(key, c)) : null;
    if (r) rolledCallers += Number(r.callerCount) || 0;
  }
  let last30 = 0, prev30 = 0;
  for (const ts of seen.values()) { const age = now - ts; if (age < month) last30++; else if (age < 2 * month) prev30++; }
  return { count, sources, first, last, callers: seen.size + rolledCallers, last30, prev30 };
}

/** Requests closer together than this, for one same need, count as one caller. */
export const SAME_CALLER_GAP_MS = 60 * 60_000;
/**
 * How many callers had one need, read strictly: the wordings all ask for the
 * same thing, so requests within an hour of each other count as one caller
 * whatever code they came under, a wording on a timer (onTimer) counts as one,
 * and a code seen before is not new. For a sentence that says "separate
 * callers"; everything else reads asksOf.
 */
export function separateCallers(keys, { now = Date.now() } = {}) {
  const asks = [];
  for (const key of keys || []) {
    const c = clusters.get(key);
    if (!c) continue;
    const timer = onTimer(c.asks);
    for (const [ts, , code] of c.asks || []) if (code) asks.push([ts, timer ? `timer:${key}` : code]);
  }
  asks.sort((a, b) => a[0] - b[0]);
  const seen = new Set();
  let callers = 0, last30 = 0, last = null;
  for (const [ts, id] of asks) {
    const near = last !== null && ts - last < SAME_CALLER_GAP_MS;
    if (!near && !seen.has(id)) { callers++; if (now - ts < 30 * 86_400_000) last30++; }
    seen.add(id); last = ts;
  }
  return { callers, last30, last };
}

// ---- what an operator decided about a wording ---------------------------------
// One line per decision, { type: "mark", h, state, ts }, under the wording's
// keyed hash: ok (read, may be shown), hold (never shown), none (undecided
// again), gone (removed: its lines are deleted and it is not kept again). The
// last one counts and "gone" is final. Never rotated, and never the text.
let marks = new Map();
let markEpoch = 0;
const loadMark = (rec) => {
  if (!/^[0-9a-f]{24}$/.test(String(rec?.h)) || marks.get(rec.h) === "gone") return;
  if (rec.state === "none") marks.delete(rec.h); else if (["ok", "hold", "gone"].includes(rec.state)) marks.set(rec.h, rec.state);
};
/** Changes whenever a decision does, so a reader knows what it kept is out of date. */
export const wordingEpoch = () => markEpoch;
/** "ok", "hold", "gone" or null for a wording. */
export const wordingMark = (text) => (marks.size ? marks.get(clusterHash(normalize(text))) || null : null);
export const wordingOnBoard = (text) => clusters.has(normalize(text));
const forgetters = new Set();
/** `fn(key)` runs when a wording is removed: drop what is kept under it or holds it. */
export function onWordingRemoved(fn) { forgetters.add(fn); }
/** Is `kept` (a memo's key, maybe cut short) this removed wording? */
export const isWording = (kept, key) => { const k = normalize(kept); return k === key || (k.length >= 200 && key.startsWith(k)); };
// Requests for a removed wording since: hash -> { callers, sources }, counted
// into the wording's rolled-up entry and stored as { type: "again", h, source,
// ts, caller }, never the text.
let again = new Map();
const noCounts = () => ({ count: 0, firstSeen: 0, lastSeen: 0, sources: { api: 0, mcp: 0, "find-miss": 0 }, callerCount: 0, issueOpened: false });
function countAgain(rec) {
  if (!/^[0-9a-f]{24}$/.test(String(rec?.h))) return;
  const src = ["api", "mcp", "find-miss"].includes(rec.source) ? rec.source : "api", ts = Number(rec.ts) || 0;
  let seen = again.get(rec.h);
  if (!seen) again.set(rec.h, (seen = { callers: new Set(), sources: { api: 0, mcp: 0, "find-miss": 0 } }));
  const r = rolled.get(rec.h) || noCounts();
  const fresh = typeof rec.caller === "string" && rec.caller && !seen.callers.has(rec.caller) && seen.callers.size < CALLERS_PER_CLUSTER_CAP;
  if (fresh) seen.callers.add(rec.caller);
  seen.sources[src]++;
  rolled.set(rec.h, { ...r, count: r.count + 1, firstSeen: r.firstSeen || ts, lastSeen: Math.max(r.lastSeen || 0, ts), sources: { ...r.sources, [src]: (r.sources?.[src] || 0) + 1 }, callerCount: (Number(r.callerCount) || 0) + (fresh ? 1 : 0) });
}
const markLine = (key, state) => ({ type: "mark", h: clusterHash(key), state, ts: Date.now() });
/** Record a decision (ok, hold or none). Throws when it cannot be stored: a
 *  decision that a restart forgets is not one. */
export async function markWording(text, state) {
  const key = normalize(text);
  if (!key || !["ok", "hold", "none"].includes(state)) throw Object.assign(new Error("a wording and one of ok, hold or none are required"), { statusCode: 400 });
  if (wordingMark(key) === "gone") throw Object.assign(new Error("that wording was removed, which is final"), { statusCode: 409 });
  const rec = markLine(key, state);
  if (stateDbEnabled()) { await wishLoader.ready(); await logLines.append(WISH_STREAM, rec); try { privateAppend(WISH_FILE, JSON.stringify(rec) + "\n"); } catch { /* the row is the record */ } }
  else privateAppend(WISH_FILE, JSON.stringify(rec) + "\n");
  loadMark(rec); markEpoch++; lineCount++;
  return { state };
}
/**
 * Remove a wording by its text alone: delete every stored line that holds it
 * (its counts stay, under the keyed hash), forget it in memory, and keep it from
 * being stored again. Returns { removed } (lines deleted). Throws, with nothing
 * reported as done, when the record cannot be rewritten; it can be run again.
 */
export async function removeWording(text) {
  const key = normalize(text);
  if (!key) throw Object.assign(new Error("a wording is required"), { statusCode: 400 });
  const holds = (r) => r === null || (typeof r?.need === "string" && normalize(r.need) === key) || (r?.type === "threshold" && normalize(r.key) === key);
  const drop = (r) => holds(r) || r?.type === "rollup";
  if (stateDbEnabled()) await wishLoader.ready();
  const rec = markLine(key, "gone");
  // First, so nothing sent while this runs is kept.
  loadMark(rec); markEpoch++;
  let removed = 0;
  if (!stateDbEnabled()) {
    removed = rotateFile(drop, rec.ts, 0, null).removed;
    privateAppend(WISH_FILE, JSON.stringify(rec) + "\n");
    rebuildFromFile();
  } else {
    // A line on its way to the database lands first; the rest that hold it are dropped here.
    while (appendDraining) await appendDraining;
    for (let i = pendingAppends.length - 1; i >= 0; i--) if (holds(pendingAppends[i])) { pendingAppends.splice(i, 1); removed++; }
    const s = stateDbSchema();
    removed += await withStateTx(async (c) => {
      const q = await c.query(`SELECT id, body FROM ${s}.log_lines WHERE stream = $1 AND (body ? 'need' OR body->>'type' IN ('threshold', 'rollup')) ORDER BY id FOR UPDATE`, [WISH_STREAM]);
      const old = q.rows.filter((r) => drop(r.body));
      const n = old.filter((r) => r.body?.type !== "rollup").length;
      if (n) {
        const folded = foldIntoRollup({}, old.map((r) => r.body));
        rotateFile(drop, rec.ts, 0, folded);
        await c.query(`DELETE FROM ${s}.log_lines WHERE id = ANY($1::bigint[])`, [old.map((r) => r.id)]);
        if (Object.keys(folded).length) await c.query(`INSERT INTO ${s}.log_lines (stream, body) VALUES ($1, $2::jsonb)`, [WISH_STREAM, JSON.stringify(rollupRec(folded, rec.ts, 0))]);
      } else rotateFile(drop, rec.ts, 0, null);
      await c.query(`INSERT INTO ${s}.log_lines (stream, body) VALUES ($1, $2::jsonb)`, [WISH_STREAM, JSON.stringify(rec)]);
      return n;
    });
    try { privateAppend(WISH_FILE, JSON.stringify(rec) + "\n"); } catch { /* the row is the record */ }
    await rebuildFromStateDb();
  }
  for (const fn of forgetters) try { fn(key); } catch { /* one memo never keeps the rest */ }
  markEpoch++;
  return { removed };
}
/** Decisions another server made on the same database (two run side by side during a deploy). */
export async function refreshMarks() {
  if (!stateDbEnabled()) return;
  await wishLoader.ready();
  const q = await stateQuery(`SELECT body FROM ${stateDbSchema()}.log_lines WHERE stream = $1 AND body->>'type' = 'mark' ORDER BY id`, [WISH_STREAM]);
  const before = JSON.stringify([...marks]);
  const mine = marks;
  marks = new Map();
  for (const r of q.rows) loadMark(r.body);
  for (const [h, m] of mine) if (m === "gone") marks.set(h, m);
  if (JSON.stringify([...marks]) === before) return;
  markEpoch++;
  for (const [key, c] of clusters) if (marks.get(hashOf(key, c)) === "gone") clusters.delete(key);
}

// ---- the state database path ------------------------------------------------
// A line is cleaned of what a JSONB column cannot hold (NUL, lone surrogates),
// queued, and appended in order; the file write-through follows the row, so
// the file never holds a line the stream lacks. A failed append keeps its line
// (and every later one) and is retried by the next wish, flush or retry
// timer; past PENDING_APPENDS_MAX the oldest waiting line is dropped, logged.
const PENDING_APPENDS_MAX = 10_000;
const APPEND_RETRY_MS = 5_000;
const pendingAppends = [];
let appendDraining = null;
let appendRetry = null;
let lastAppendError = "";
let wishLoader = null;
let loaderGen = 0;
const wellFormed = (s) => {
  const t = s.replace(/\u0000/g, "");
  return typeof t.toWellFormed === "function" ? t.toWellFormed() : t;
};
/** A copy any JSONB column accepts: strings without NUL and with no lone surrogate. */
export function cleanForJsonb(v) {
  if (typeof v === "string") return wellFormed(v);
  if (Array.isArray(v)) return v.map(cleanForJsonb);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [wellFormed(k), cleanForJsonb(x)]));
  return v;
}
function drainAppends() {
  if (appendDraining) return appendDraining;
  appendDraining = (async () => {
    try {
      try { await wishLoader.ready(); } catch { scheduleAppendRetry(); return false; }
      while (pendingAppends.length) {
        const obj = pendingAppends[0];
        try { await logLines.append(WISH_STREAM, obj); }
        catch (e) {
          const why = String(e?.message || e).slice(0, 120);
          // A data error answers the same every time: that line is dropped, loudly.
          if (/^22/.test(String(e?.code || ""))) { console.warn(`[wish] a line the database refuses (${e.code}) was dropped: ${why}`); pendingAppends.shift(); continue; }
          if (why !== lastAppendError) console.warn(`[wish] append failed, kept for retry: ${why}`);
          lastAppendError = why;
          scheduleAppendRetry();
          return false;
        }
        pendingAppends.shift(); lastAppendError = "";
        try { privateAppend(WISH_FILE, JSON.stringify(obj) + "\n"); } catch { /* no volume, or a refused path (logged): the row is the record */ }
      }
      return true;
    } finally { appendDraining = null; }
  })();
  return appendDraining;
}
function scheduleAppendRetry() {
  if (appendRetry) return;
  appendRetry = setTimeout(() => { appendRetry = null; void drainAppends(); }, APPEND_RETRY_MS);
  appendRetry.unref?.();
}

function appendLine(obj) {
  if (capReached) return;
  if (stateDbEnabled()) {
    lineCount++;
    pendingAppends.push(cleanForJsonb(obj));
    if (pendingAppends.length > PENDING_APPENDS_MAX) { pendingAppends.shift(); console.warn(`[wish] more than ${PENDING_APPENDS_MAX} lines waiting for the database; the oldest was dropped`); }
    void drainAppends();
    if (lineCount >= MAX_LINES) { capReached = true; console.warn(`[wish] line cap (${MAX_LINES}) reached - further wishes are still counted/clustered but no longer stored.`); }
    return;
  }
  try {
    privateAppend(WISH_FILE, JSON.stringify(obj) + "\n"); // private to this user, never through a link (src/private-file.js)
    lineCount++;
    if (lineCount >= MAX_LINES) {
      capReached = true;
      console.warn(`[wish] file line cap (${MAX_LINES}) reached at ${WISH_FILE} - further wishes are still counted/clustered but no longer written to disk.`);
    }
  } catch {
    /* best-effort write-through; never throw from the write path */
  }
}

function readTail(path, maxBytes) {
  const fd = privateOpen(path); // a link, or a file another user owns, is never read as ours
  try {
    const st = fstatSync(fd);
    if (st.size <= maxBytes) return { text: readFileSync(fd, "utf8"), truncated: false, size: st.size };
    const buf = Buffer.alloc(maxBytes);
    readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
    return { text: buf.toString("utf8"), truncated: true, size: st.size };
  } finally {
    closeSync(fd);
  }
}

/**
 * Rebuild the in-memory cluster map (and approximate lineCount) from the
 * JSONL file at boot. Reads at most MAX_READ_BYTES - beyond that only the
 * tail is read, and lineCount is estimated from the sample's average line
 * length so the 50k-line cap still engages near the real boundary. Never
 * throws: a missing or corrupt file just means starting from empty state.
 */
function rebuildFromFile() {
  clusters = new Map();
  marks = new Map();
  markEpoch++;
  rolled = new Map(); again = new Map();
  lineCount = 0;
  capReached = false;
  if (stateDbEnabled()) {
    // Retried until it lands (a failed attempt is forgotten and tried again
    // by a background timer), so a blip at boot never leaves the board empty.
    const gen = ++loaderGen;
    wishLoader = retryingLoad("[wish] board", () => (gen === loaderGen ? rebuildFromStateDb() : undefined), {
      onLoaded: () => { if (pendingAppends.length) void drainAppends(); },
    });
    trackStoreReady(wishLoader.eventually);
    wishLoader.ready().catch(() => {});
    return;
  }
  useDayKeyFile(WISH_FILE);
  if (!existsSync(WISH_FILE)) return;
  try { renewOldCodesInFile(); } catch { console.warn("[wish] the caller codes made with the earlier key could not be replaced; tried again at the next rotation"); }
  try {
    const { text, truncated, size } = readTail(WISH_FILE, MAX_READ_BYTES);
    let lines = text.split("\n").filter(Boolean);
    // A truncated read may start mid-line; drop the (possibly partial) first line.
    if (truncated && lines.length) lines.shift();
    // Decisions count from anywhere in the file, not only the tail that was read.
    if (truncated) for (const line of privateReadFile(WISH_FILE).split("\n")) if (line.startsWith('{"type":"mark"')) { try { loadMark(JSON.parse(line)); } catch { /* unreadable */ } }
    applyLines(lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }));
    lineCount = truncated && lines.length ? Math.round(size / (text.length / lines.length)) : lines.length;
  } catch {
    clusters = new Map();
    lineCount = 0;
  }
  if (lineCount >= MAX_LINES) capReached = true;
}
/**
 * The file into the stream, once: every line (up to the cap) and the import
 * mark in ONE transaction under the schema lock, the mark re-checked inside
 * it. A crash mid-import rolls the whole import back (the next boot runs it
 * again from the start); a second container waits for the lock and finds the
 * mark. Each line is cleaned for JSONB first.
 */
async function importFileOnce() {
  if (importedFromFile) return;
  if (await imports.done(WISH_STREAM)) { importedFromFile = true; return; }
  // No file at the first boot: nothing to import, and the mark says so, so
  // the write-through file this process creates is never imported later.
  if (!existsSync(WISH_FILE)) { await imports.mark(WISH_STREAM, { source: WISH_FILE, bytes: 0 }); importedFromFile = true; return; }
  const { text } = readTail(WISH_FILE, 64 * 1024 * 1024);
  const recs = [];
  for (const line of text.split("\n").filter(Boolean)) {
    let rec; try { rec = JSON.parse(line); } catch { continue; }
    if (rec && typeof rec === "object") { recs.push(JSON.stringify(cleanForJsonb(rec))); if (recs.length >= MAX_LINES) break; }
  }
  const s = stateDbSchema();
  const n = await withImportSlot(() => withSchemaLock(async (c) => {
    if ((await c.query(`SELECT 1 FROM ${s}.imports WHERE name = $1`, [WISH_STREAM])).rowCount) return null;
    for (let i = 0; i < recs.length; i += 1000) {
      await c.query(`INSERT INTO ${s}.log_lines (stream, body) SELECT $1, b FROM unnest($2::jsonb[]) WITH ORDINALITY AS t(b, o) ORDER BY o`, [WISH_STREAM, recs.slice(i, i + 1000)]);
    }
    await c.query(`INSERT INTO ${s}.imports (name, source, bytes) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING`, [WISH_STREAM, WISH_FILE, Buffer.byteLength(text)]);
    return recs.length;
  }));
  importedFromFile = true;
  if (n !== null) console.log(`[wish] imported ${n} line(s) from ${WISH_FILE} into the state database`);
}
// ---- the caller codes made with a permanent key --------------------------------
// Until 2026-12-28 a caller code was made with a key that never changed, so it
// could be made again from an address. Each such code (isOldCode) is replaced by
// a random one, the same one wherever it stood, so every caller count and every
// "same caller" stays what it was. Rolled-up records hold counts and no codes.
// Run at each start and each rotation: a line an earlier build still writes
// during a deploy, or one a restore brings back, is replaced as well.
function renewOldCodesInFile(fresh = new Map()) {
  if (!existsSync(WISH_FILE)) return 0;
  let n = 0;
  const lines = privateReadFile(WISH_FILE).split("\n").map((line) => {
    if (!line.includes('"caller"')) return line;
    let rec; try { rec = JSON.parse(line); } catch { return line; }
    if (!isOldCode(rec?.caller)) return line;
    if (!fresh.has(rec.caller)) fresh.set(rec.caller, randomCode());
    n++;
    return JSON.stringify({ ...rec, caller: fresh.get(rec.caller) });
  });
  if (n) privateWriteAtomic(WISH_FILE, lines.join("\n"), { tmp: `${WISH_FILE}.codes-${process.pid}` });
  return n;
}
async function renewOldCodes() {
  const s = stateDbSchema();
  const old = `stream = $1 AND body->>'caller' ~ '^[0-9a-f]{12}$'`;
  const fresh = new Map();
  let n = 0;
  if ((await stateQuery(`SELECT 1 FROM ${s}.log_lines WHERE ${old} LIMIT 1`, [WISH_STREAM])).rowCount) {
    n = await withStateTx(async (c) => {
      const rows = (await c.query(`SELECT id, body->>'caller' AS code FROM ${s}.log_lines WHERE ${old} ORDER BY id FOR UPDATE`, [WISH_STREAM])).rows;
      for (const r of rows) if (!fresh.has(r.code)) fresh.set(r.code, randomCode());
      // The file first, with the same new codes (it never holds what the stream lacks).
      renewOldCodesInFile(fresh);
      // line_key is a hash of the line as it was, the earlier code included.
      await c.query(`UPDATE ${s}.log_lines l SET body = jsonb_set(l.body, '{caller}', to_jsonb(v.code)), line_key = NULL FROM unnest($1::bigint[], $2::text[]) AS v(id, code) WHERE l.id = v.id`, [rows.map((r) => r.id), rows.map((r) => fresh.get(r.code))]);
      return rows.length;
    });
  } else renewOldCodesInFile(fresh);
  if (n) console.log(`[wish] replaced the caller codes of ${n} line(s) made with the earlier key`);
  return n;
}

/** The database copy: import the file once, then rebuild from the newest rows. Throws when the database cannot answer (the loader retries). */
async function rebuildFromStateDb() {
  await importFileOnce();
  // Lines the file holds past the stream (written while rolled back). A line
  // that cannot be appended must not cost the board: the rebuild goes on.
  try { await reconcileLogFile(WISH_STREAM, WISH_FILE); }
  catch (e) { console.warn(`[wish] could not roll the file's newer lines forward (the board is rebuilt from the stream): ${String(e?.message || e).slice(0, 120)}`); }
  // The board loads either way; what could not be replaced is tried again at the next rotation.
  try { await renewOldCodes(); } catch (e) { console.warn(`[wish] the caller codes made with the earlier key could not be replaced (${String(e?.code || e?.name || "error").slice(0, 40)}); tried again at the next rotation`); }
  await tickDayKeys();
  const rows = await logLines.tail(WISH_STREAM, 50_000);
  const total = await logLines.count(WISH_STREAM);
  rows.reverse();
  clusters = new Map();
  rolled = new Map(); again = new Map();
  // The rollup row is read on its own, so it counts even past the tail window.
  const ru = await stateQuery(`SELECT body FROM ${stateDbSchema()}.log_lines WHERE stream = $1 AND body->>'type' = 'rollup' ORDER BY id DESC LIMIT 1`, [WISH_STREAM]);
  if (ru.rows[0]) loadRollup(ru.rows[0].body);
  const mk = await stateQuery(`SELECT body FROM ${stateDbSchema()}.log_lines WHERE stream = $1 AND body->>'type' = 'mark' ORDER BY id`, [WISH_STREAM]);
  marks = new Map();
  for (const r of mk.rows) loadMark(r.body);
  markEpoch++;
  applyLines(rows.map((r) => r.body).filter((b) => b?.type !== "rollup"));
  applyLines(pendingAppends); // recorded here, not written yet
  lineCount = total + pendingAppends.length;
  capReached = lineCount >= MAX_LINES;
}
function loadRollup(rec) {
  rolled = new Map();
  again = new Map();
  for (const [h, r] of Object.entries(rec?.clusters || {})) {
    if (!/^[0-9a-f]{24}$/.test(h) || !r || typeof r !== "object") continue;
    rolled.set(h, {
      count: Number(r.count) || 0, firstSeen: Number(r.firstSeen) || 0, lastSeen: Number(r.lastSeen) || 0,
      sources: { api: Number(r.sources?.api) || 0, mcp: Number(r.sources?.mcp) || 0, "find-miss": Number(r.sources?.["find-miss"]) || 0 },
      callerCount: Number(r.callerCount) || 0, issueOpened: !!r.issueOpened,
    });
  }
}
function applyLines(recs) {
  let skipped = 0;
  for (const rec of recs) if (rec?.type === "mark") loadMark(rec);
  for (const rec of recs) {
    // One unreadable line is skipped, never the board.
    try {
      if (!rec || typeof rec !== "object") { if (rec) skipped++; continue; }
      if (rec.type === "rollup") { loadRollup(rec); continue; }
      if (rec.type === "mark") continue;
      if (rec.type === "again") { countAgain(rec); continue; }
      if (rec.type === "threshold" && typeof rec.key === "string") {
        const c = clusters.get(rec.key);
        if (c) c.issueOpened = true;
        continue;
      }
      if (typeof rec.need === "string") {
        const key = normalize(rec.need);
        if (key && wordingMark(key) !== "gone") upsertCluster(key, ["api", "mcp", "find-miss"].includes(rec.source) ? rec.source : "api", rec.ts || Date.now(), typeof rec.caller === "string" ? rec.caller : null);
      }
    } catch { skipped++; }
  }
  if (skipped) console.warn(`[wish] ${skipped} unreadable line(s) skipped while rebuilding the board`);
}
rebuildFromFile();

/** Per-IP hourly bound on IMPLICIT (find-miss) wish recording. Same shape as
 *  checkRateLimit but a separate bucket, so a flood of misses can never consume
 *  a legitimate explicit-wish allowance or vice versa. */
function findMissLimited(ip) {
  const now = Date.now();
  const key = ip || "?";
  const mine = (findMissHits.get(key) || []).filter((t) => now - t < IP_WINDOW_MS);
  if (mine.length >= FIND_MISS_MAX_PER_HOUR) { findMissHits.set(key, mine); return true; }
  mine.push(now);
  findMissHits.set(key, mine);
  if (findMissHits.size > 5_000) {
    // Bound the bucket map itself; an IP with no recent hits needs no entry.
    for (const [k, v] of findMissHits) if (!v.some((t) => now - t < IP_WINDOW_MS)) findMissHits.delete(k);
  }
  return false;
}

function checkRateLimit(ip) {
  const now = Date.now();
  const key = ip || "?";
  const mine = (ipHits.get(key) || []).filter((t) => now - t < IP_WINDOW_MS);
  // The wait is until the oldest counted wish leaves its window.
  const waitFor = (oldest, windowMs) => Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
  if (mine.length >= IP_MAX) return { limited: true, reason: `rate limit: ${IP_MAX} wishes per hour per IP`, retryAfterSeconds: waitFor(mine[mine.length - IP_MAX], IP_WINDOW_MS) };
  const globalMine = globalHits.filter((t) => now - t < GLOBAL_WINDOW_MS);
  if (globalMine.length >= GLOBAL_MAX) {
    globalHits = globalMine;
    return { limited: true, reason: `rate limit: wish intake is busy, try again later`, retryAfterSeconds: waitFor(globalMine[globalMine.length - GLOBAL_MAX], GLOBAL_WINDOW_MS) };
  }
  mine.push(now); ipHits.set(key, mine);
  globalMine.push(now); globalHits = globalMine;
  return { limited: false };
}

/**
 * Record a "we don't have this tool" signal. `need` is required free text
 * (max 500 chars); `context` is optional free text (max 300).
 * `source` is "api" | "mcp" | "find-miss" - find-miss records are implicit
 * (a /api/find or find_tool query that matched nothing useful) and are
 * exempt from the rate limit, since they're not a user directly hitting an
 * endpoint. Throws Error with .statusCode on bad input (400) or over the
 * rate limit (429); otherwise best-effort (a disk write failure never
 * throws — it just silently doesn't persist that line).
 */
export function recordWish({ need, context, source, ip: rawIp } = {}) {
  // The caller's address as limiterKey reads it (an IPv6 /64 is one caller),
  // for the per-address bounds and the caller credit alike.
  const ip = typeof rawIp === "string" ? limiterKey(rawIp) : rawIp;
  const src = source === "mcp" || source === "find-miss" ? source : "api";
  if (typeof need !== "string" || !need.trim()) {
    const e = new Error("`need` is required and must be non-empty text");
    e.statusCode = 400;
    throw e;
  }
  if (context != null && typeof context !== "string") {
    const e = new Error("`context` must be a string when provided");
    e.statusCode = 400;
    throw e;
  }
  const needTrimmed = need.trim().slice(0, NEED_MAX);
  const contextTrimmed = typeof context === "string" && context.trim() ? context.trim().slice(0, CONTEXT_MAX) : undefined;

  const key = normalize(needTrimmed);
  if (!key) {
    const e = new Error("`need` has no usable content after normalization");
    e.statusCode = 400;
    throw e;
  }
  if (isNonQuery(key)) {
    // A caller's BUG is not a market signal. The board was recording
    // "[object object]", "undefined", "null" and bare integers as demand -
    // a client that stringified a JS value into the query, arriving as
    // evidence that somebody wants a tool. This board decides what gets
    // built, so junk in it is not cosmetic.
    //
    // Deliberately NARROW. Only two things are rejected: strings with no
    // letter at all, and the exact set of JS stringification artifacts.
    // Real words are never filtered even when they look like a bug in
    // context ("object", "function", "request"), because "object" from a
    // broken client and "object" from someone wanting object detection are
    // indistinguishable here, and dropping a real need is the worse error.
    const e = new Error("`need` must describe a capability, not a placeholder value");
    e.statusCode = 400;
    throw e;
  }

  const gone = wordingMark(key) === "gone", goneHash = gone ? clusterHash(key) : null;
  const exempt = src === "find-miss";
  if (!exempt) {
    const rl = checkRateLimit(ip);
    if (rl.limited) {
      const e = new Error(rl.reason);
      e.statusCode = 429;
      e.retryAfter = rl.retryAfterSeconds;
      throw e;
    }
  } else if (findMissLimited(ip)) {
    // Never throw here: this path runs inside /api/find and the MCP find_tool,
    // and a search must not fail because the demand board is busy. Stop
    // RECORDING instead, and say so in the return value.
    return { recorded: false, reason: "find-miss volume limit for this source" };
  }

  const now = Date.now();
  // No caller identity (no ip reached us) -> no caller is credited and no
  // dedupe applies: an anonymous signal still counts once, it just cannot
  // help a cluster qualify, and it must never collapse everyone into "?".
  const caller = typeof ip === "string" && ip && ip !== "?" ? callerCode(ip, now) : null;
  if (exempt && caller) {
    // One find-miss per caller per need per day. The same machine re-running
    // the same query is one signal, not sixty; it is still recorded once.
    const existing = gone ? again.get(goneHash) : clusters.get(key);
    if (existing && existing.callers instanceof Set && existing.callers.has(caller) && (existing.sources["find-miss"] || 0) > 0) {
      return { recorded: false, reason: "duplicate find-miss from this caller today" };
    }
  }
  // Removed on request (removeWording): its words are not kept again, whoever
  // sends them. The request is counted under the keyed hash alone and answered
  // as any other, so the answer does not say which words were removed.
  if (gone) {
    const rec = { type: "again", h: goneHash, source: src, ts: now, caller };
    countAgain(rec);
    appendLine(rec);
    return { recorded: true };
  }
  const cluster = upsertCluster(key, src, now, caller);
  appendLine({ need: needTrimmed, context: contextTrimmed, source: src, ts: now, caller });

  const history = !cluster.__overflow && rolled.size ? rolled.get(hashOf(key, cluster)) : null;
  if (history?.issueOpened) cluster.issueOpened = true;
  if (!exempt && !cluster.__overflow && cluster.count + (history?.count || 0) === WISH_THRESHOLD && !cluster.issueOpened) {
    cluster.issueOpened = true;
    console.warn(`[wish-threshold] cluster "${logSafe(key)}" hit ${WISH_THRESHOLD} signals`);
    appendLine({ type: "threshold", key, ts: now });
  }

  // ACKNOWLEDGEMENT ONLY - never the cluster's count.
  //
  // This used to return { cluster: { count } }, the number of signals the
  // cluster now holds. That is exactly the field the PUBLIC read deliberately
  // withholds: getWishesAggregate({detailed:false}) is a beacon (totals and how
  // many clusters qualify, never which or how hot), and the itemized board sits
  // behind the operator token. The write path was answering the question the
  // read path refuses to answer, about the same data.
  //
  // Concretely: submit a phrase, learn how many others asked for that exact
  // phrase, and since WISH_THRESHOLD is public, learn how close it is to being
  // built. The clustering key is only lowercase + collapsed whitespace, so this
  // confirms a phrase you already guessed rather than enumerating the board -
  // narrow, but free to close and inconsistent to keep. The submitter loses
  // nothing they need: the caller asked us to record a gap, and we did.
  return { recorded: true };
}

/**
 * Aggregate view for /api/wishes: normalized text, count, per-source
 * breakdown, first/last seen, and whether the threshold-crossing log already
 * fired. Deliberately excludes raw `context` - that field is free text
 * supplied by callers and never belongs on a public surface. `text` is the
 * raw normalized text; an HTML surface escapes it where it renders it.
 */
/**
 * Wish aggregate. Two modes:
 *  - detailed:true (operator dashboard + the wish-issues bridge, both
 *    token-gated) — every cluster's normalized text, per-source counts,
 *    timestamps, and qualification verdict.
 *  - detailed:false (DEFAULT, the public /api/wishes) — a BEACON only:
 *    headline totals plus qualified-cluster COUNT, no per-cluster text or
 *    counts. The itemized demand board is strategic intel (which unmet
 *    agent needs to build against, and how hot each is) that an outsider
 *    should not be able to poll for free — while "there is real demand
 *    here, come sell" stays public to pull sellers in. The paid demand-radar
 *    tool sells the analysis layer; this keeps the raw list off the free path.
 */
export function getWishesAggregate({ limit = 200, detailed = false, staleDays, offset, all = false } = {}) {
  // `all` is the paid radar's own read (src/demand-radar.js): every cluster in
  // the window, not a page. No route passes it from a request.
  const cap = all ? Infinity : Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500);
  // The operator may widen the stale window to review older clusters (the
  // default hides everything not asked for in WISH_STALE_DAYS). Bounded to the
  // retention window, past which a cluster keeps no text; a value that is not
  // a whole number in range reads as the default.
  const askedDays = Number(String(staleDays ?? "").trim());
  const windowDays = Number.isInteger(askedDays) && askedDays >= 1 && askedDays <= wishRetentionDays() ? askedDays : WISH_STALE_DAYS;
  const askedOffset = Number(String(offset ?? "").trim());
  const skip = Number.isInteger(askedOffset) && askedOffset >= 0 && askedOffset <= 100_000 ? askedOffset : 0;
  // The qualification constants ARE published, deliberately, and an attempt to
  // hide them on 2026-09-14 was reverted the same hour: the PAID demand-radar
  // ($0.005) states the same three figures, so hiding them here protected
  // nothing an attacker would not buy for half a cent - while breaking the
  // cross-surface check that the beacon and the radar state one bar, which is
  // a real guarantee worth more than the obscurity was.
  //
  // The defences that actually hold are structural, not secret: the per-caller
  // per-day dedupe on find-misses, and QUALIFY_MIN_CALLERS requiring distinct
  // callers. Those are what stopped the August farming, and they work with the
  // numbers in plain sight.
  const merged = mergedClusters();
  const base = {
    distinctClusters: merged.length,
    totalWishes: merged.reduce((s, [, c]) => s + c.count, 0),
    threshold: WISH_THRESHOLD,
    qualifyMinSpanHours: QUALIFY_MIN_SPAN_MS / 3_600_000,
    qualifyMinCallers: QUALIFY_MIN_CALLERS,
  };
  if (!detailed) {
    // Public beacon: aggregates only. Expose how many clusters are hot enough
    // to matter, never WHICH — no text, no per-cluster counts, no timestamps.
    return { ...base, qualifiedClusters: merged.filter(([key, c]) => qualifies(key, c)).length };
  }
  const staleBefore = Date.now() - windowDays * 86_400_000;
  // Rolled-up clusters carry no text and are always older than the stale
  // window, so they are counted (staleHidden) and never listed.
  const live = merged.filter(([key, c]) => key !== null && (c.lastSeen || 0) >= staleBefore);
  const rows = live
    // Recency first, then weight. A cluster asked for today outranks one that
    // accumulated more hits a month ago: the board answers "what is being
    // asked for now", and sorting by count alone is what let a stale sweep
    // own the top of it.
    .sort((a, b) => b[1].lastSeen - a[1].lastSeen || b[1].count - a[1].count)
    .slice(skip, skip + cap)
    .map(([key, c]) => ({
      // Raw text: every reader escapes for its own medium (the operator
      // board at render, the issue bridge in a code fence, JSON as JSON).
      text: key,
      count: c.count,
      sources: { api: c.sources.api || 0, mcp: c.sources.mcp || 0, "find-miss": c.sources["find-miss"] || 0 },
      // Distinct day-scoped caller codes seen (never addresses). Legacy
      // lines carry no caller, so old clusters read 0 until fresh signals.
      callers: callerCountOf(c),
      firstSeen: new Date(c.firstSeen).toISOString(),
      lastSeen: new Date(c.lastSeen).toISOString(),
      issueOpened: !!c.issueOpened,
      // The gate the wish-issues workflow selects on. count >= threshold is
      // necessary but not sufficient — see clusterQualifies / QUALIFY_MIN_SPAN_MS.
      qualified: qualifies(key, c),
      // Why the text is not read as a request for a tool (null when it may be).
      notDemand: notDemandReason(key, c),
    }));
  // ATTRIBUTABLE VS NOT, because reading this board by count is misleading and
  // nothing said so. Measured on the live board 2026-09-21: 227 of 400 rows
  // carried ZERO distinct callers and held 2,636 of the 2,962 hits - 89% of the
  // volume - and all but 18 of those rows were first seen before 2026-08-27,
  // the day per-caller fingerprinting shipped. That mass is machines looping in
  // August, and sorting by count puts it on top.
  //
  // The rows are NOT removed and the counts are NOT changed. A cluster with no
  // caller credit is still a real observation; it is just not evidence of
  // distinct demand, which is the thing the board exists to measure. Saying so
  // in one derived line is cheaper than a filter the next reader has to find.
  const attributableOf = (rows2) => {
    const withCallers = rows2.filter((r) => (r.callers || 0) > 0);
    const hits = (rs) => rs.reduce((n, r) => n + (r.count || 0), 0);
    return {
      clusters: withCallers.length,
      hits: hits(withCallers),
      unattributedClusters: rows2.length - withCallers.length,
      unattributedHits: hits(rows2) - hits(withCallers),
      note: "A cluster with no distinct caller cannot qualify however many hits it holds, so counts alone do not rank demand. Most un-attributed volume predates per-caller fingerprinting.",
    };
  };
  return {
    ...base,
    attributable: attributableOf(rows),
    // Stated, so a quiet board reads as quiet rather than as a rendering bug.
    staleDays: windowDays,
    staleHidden: merged.length - live.length,
    liveClusters: live.length,
    // A page of the clusters in the window: where it starts, and where the
    // next one does (null on the last page).
    offset: skip,
    nextOffset: skip + rows.length < live.length ? skip + rows.length : null,
    clusters: rows,
  };
}

// --- rotation -----------------------------------------------------------------
const minPositive = (...xs) => { const v = xs.map(Number).filter((x) => x > 0); return v.length ? minOf(v) : 0; };
/** Fold `recs` (the lines to delete) into the rollup `base` (a plain object of hash -> entry). */
function foldIntoRollup(base, recs) {
  const out = { ...base };
  const callersBy = new Map(); // hash -> Set of day-scoped callers among the folded lines
  const keys = new Map(); // hash -> the folded lines' text, for this pass only
  // Earlier rollups first (summed), so a line folded below adds to them.
  for (const rec of recs) {
    if (rec?.type !== "rollup") continue;
    for (const [h, r] of Object.entries(rec.clusters || {})) {
      if (!r || typeof r !== "object") continue;
      const e = out[h];
      out[h] = !e ? { ...r } : {
        count: (e.count || 0) + (r.count || 0),
        firstSeen: minPositive(e.firstSeen, r.firstSeen),
        lastSeen: Math.max(e.lastSeen || 0, r.lastSeen || 0),
        sources: Object.fromEntries(["api", "mcp", "find-miss"].map((k) => [k, (e.sources?.[k] || 0) + (r.sources?.[k] || 0)])),
        callerCount: (e.callerCount || 0) + (r.callerCount || 0),
        issueOpened: !!(e.issueOpened || r.issueOpened),
      };
    }
  }
  for (const rec of recs) {
    if (!rec || typeof rec !== "object" || rec.type === "rollup") continue;
    if (rec.type === "threshold" && typeof rec.key === "string") {
      const h = clusterHash(normalize(rec.key));
      out[h] = { ...(out[h] || { count: 0, firstSeen: 0, lastSeen: 0, sources: { api: 0, mcp: 0, "find-miss": 0 }, callerCount: 0 }), issueOpened: true };
      continue;
    }
    const counted = rec.type === "again" && /^[0-9a-f]{24}$/.test(String(rec.h));
    if (!counted && typeof rec.need !== "string") continue;
    const key = counted ? null : normalize(rec.need);
    if (!counted && !key) continue;
    const h = counted ? rec.h : clusterHash(key);
    const src = ["api", "mcp", "find-miss"].includes(rec.source) ? rec.source : "api";
    const ts = Number(rec.ts) || 0;
    const e = out[h] = { ...(out[h] || { count: 0, firstSeen: 0, lastSeen: 0, sources: { api: 0, mcp: 0, "find-miss": 0 }, callerCount: 0, issueOpened: false }) };
    e.sources = { ...e.sources, [src]: (e.sources?.[src] || 0) + 1 };
    e.count = (e.count || 0) + 1;
    if (!counted) keys.set(h, key);
    if (ts && (!e.firstSeen || ts < e.firstSeen)) e.firstSeen = ts;
    if (ts > (e.lastSeen || 0)) e.lastSeen = ts;
    if (typeof rec.caller === "string" && rec.caller) {
      let set = callersBy.get(h); if (!set) callersBy.set(h, (set = new Set()));
      set.add(rec.caller);
    }
  }
  // Without its text a rolled-up cluster cannot be told from a request, so one
  // that is not demand keeps no caller count: it stays unqualified, and nothing
  // about the text is stored.
  for (const [h, set] of callersBy) if (!notDemandReason(keys.get(h), out[h])) out[h].callerCount = (Number(out[h].callerCount) || 0) + set.size;
  return out;
}
/** A line to delete: a request older than the cutoff (or with no readable time), or an earlier rollup. */
const isOld = (rec, cutoff) => rec && typeof rec === "object" && rec.type !== "mark" && (rec.type === "rollup" || !(Number(rec.ts) >= cutoff));
const rollupRec = (clustersObj, at, cutoff) => ({ type: "rollup", ts: at, before: cutoff, clusters: clustersObj });
/** Rewrite the file without the lines `drop` names (earlier rollups among them), the rollup first. Synchronous: no append can interleave in this process. */
function rotateFile(drop, at, cutoff, rollupFrom) {
  if (!existsSync(WISH_FILE)) return { removed: 0 };
  const recs = [];
  for (const line of privateReadFile(WISH_FILE).split("\n").filter(Boolean)) { try { recs.push(JSON.parse(line)); } catch { /* an unreadable line is dropped with the old ones */ recs.push(null); } }
  const old = recs.filter((r) => r === null || drop(r));
  if (!rollupFrom && !old.some((r) => r?.type !== "rollup")) return { removed: 0 };
  const keep = recs.filter((r) => r !== null && !drop(r));
  const folded = rollupFrom || foldIntoRollup({}, old);
  const lines = [...(Object.keys(folded).length ? [rollupRec(folded, at, cutoff)] : []), ...keep].map((r) => JSON.stringify(r));
  privateWriteAtomic(WISH_FILE, lines.length ? lines.join("\n") + "\n" : "", { tmp: `${WISH_FILE}.rotate-${process.pid}` });
  return { removed: old.filter((r) => r?.type !== "rollup").length, kept: keep.length, folded };
}
/**
 * Delete every board line older than wishRetentionDays(), folding its counts
 * into the rollup record (see RETENTION above). File mode rewrites the file;
 * with the state database the stream's old rows and previous rollup are
 * replaced in one transaction, and the write-through file is rewritten first
 * (a file with fewer lines than the stream is never rolled forward, so a
 * failed commit cannot bring a deleted line back). Rebuilds the board after.
 * Returns { removed, kept }.
 */
export async function rotateWishes({ now = Date.now() } = {}) {
  const cutoff = now - wishRetentionDays() * 86_400_000;
  if (!stateDbEnabled()) {
    if (renewOldCodesInFile()) rebuildFromFile();
    const r = rotateFile((x) => isOld(x, cutoff), now, cutoff, null);
    if (r.folded) rebuildFromFile();
    return { removed: r.removed, kept: r.kept ?? lineCount };
  }
  await wishLoader?.ready();
  const renewed = await renewOldCodes();
  const s = stateDbSchema();
  const out = await withStateTx(async (c) => {
    const q = await c.query(
      `SELECT id, body FROM ${s}.log_lines WHERE stream = $1 AND body->>'type' IS DISTINCT FROM 'mark' AND (body->>'type' = 'rollup' OR jsonb_typeof(body->'ts') IS DISTINCT FROM 'number' OR (body->>'ts')::numeric < $2) ORDER BY id FOR UPDATE`,
      [WISH_STREAM, cutoff],
    );
    const old = q.rows.map((r) => r.body);
    const removed = old.filter((b) => b?.type !== "rollup").length;
    if (!removed) return { removed: 0 };
    const folded = foldIntoRollup({}, old);
    try { rotateFile((x) => isOld(x, cutoff), now, cutoff, folded); } catch (e) { console.warn(`[wish] could not rewrite ${WISH_FILE} (the stream is rotated): ${String(e?.message || e).slice(0, 120)}`); }
    await c.query(`DELETE FROM ${s}.log_lines WHERE id = ANY($1::bigint[])`, [q.rows.map((r) => r.id)]);
    if (Object.keys(folded).length) await c.query(`INSERT INTO ${s}.log_lines (stream, body) VALUES ($1, $2::jsonb)`, [WISH_STREAM, JSON.stringify(rollupRec(folded, now, cutoff))]);
    return { removed };
  });
  if (out.removed || renewed) await rebuildFromStateDb();
  return { removed: out.removed, kept: lineCount };
}
let rotateTimer = null;
/** Rotate on a timer (WISH_ROTATE_EVERY_MS, first run a few minutes after boot); under a lease with the database. */
export function startWishRotation({ firstMs = 5 * 60_000, everyMs = WISH_ROTATE_EVERY_MS } = {}) {
  if (rotateTimer) return false;
  startDayKeys();
  const tick = leased("wish-rotate", { ttlMs: 10 * 60_000, log: (m) => console.warn(`[wish] ${m}`) }, () => rotateWishes());
  const run = () => tick().then((r) => { if (r?.removed) console.log(`[wish] rotated ${r.removed} line(s) older than ${wishRetentionDays()} days into the rollup`); }).catch((e) => console.warn(`[wish] rotation failed: ${String(e?.message || e).slice(0, 120)}`));
  rotateTimer = setInterval(run, everyMs); rotateTimer.unref?.();
  const f = setTimeout(run, firstMs); f.unref?.();
  return true;
}

// --- test-only hooks (mirror the __testResetSubmitted style in x402-index.js) ---
// Both reset the rate-limit buckets too — a test switching storage wants a
// fully isolated instance, not just a fresh file.
export function __testSetFilePath(path) {
  WISH_FILE = path;
  ipHits = new Map();
  findMissHits = new Map();
  overflowWarned = false;
  globalHits = [];
  rebuildFromFile();
}
export function __testReset() {
  ipHits = new Map();
  findMissHits = new Map();
  overflowWarned = false;
  globalHits = [];
  rebuildFromFile();
}
/** Resolves true once the board has been rebuilt from the state database (at once without one). */
export function wishStoreReady() { return wishLoader && stateDbEnabled() ? wishLoader.ready().then(() => true, () => false) : Promise.resolve(true); }
/** Resolves once every waiting line has been tried (at once without the database). */
export async function wishFlush() { return stateDbEnabled() && wishLoader ? drainAppends() : true; }
export function __testSetLineCap(n) {
  MAX_LINES = n == null ? 50_000 : n;
}
export function __testState() {
  return { lineCount, capReached, clusterCount: clusters.size, file: WISH_FILE };
}
