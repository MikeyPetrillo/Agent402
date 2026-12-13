// How many distinct authors and posts x-search-recent calls return.
//
// The search sends `expansions=author_id`, so every distinct author of the
// page comes back once under `includes.users`, and each one is a user read on
// X's card. This keeps a per-UTC-day histogram of two counts per call: the
// distinct authors in `includes.users` and the posts in `data`, each in the
// buckets below. A call is counted in `calls` and the histograms only once its
// response has finished with a final 200 (the x402 middleware settles after
// the handler, and a settle that fails turns the answer into a 402, so the
// handler's own outcome is not the sale). Each count is split by lane:
// outside (a buyer) or synthetic (our own probes and wallets). Same shape and
// store as src/sql-query-stats.js.
// Each lane also keeps `authorReads`, the exact sum of distinct authors X
// returned, counted for every call X answered (noteXSearchAuthorReads), not
// only a final 200: X bills those reads, as the X spend meter books them,
// whether or not the sale then settles. Inside a request they count on the
// final response of any status (a failed settle, a hang-up), so the lane is
// the one the histograms use; outside a request, at once. A settle that fails
// adds its authors here and nothing to `calls` or the histograms. That is the day's expanded-user reads:
// xSearchAuthorsStatus() reads it into the xSearchAuthors word on
// /api/gateway-status (ok / alert past X_SEARCH_AUTHOR_DAILY_ALERT). The word
// is an alarm only: nothing is refused.
//
// Counts only: never a username, a user or post id, or the query text.
//
// Stored as one state document (src/json-document.js): the state database
// when one is configured (shared across replicas, kept across deploys), the
// file otherwise. Each process adds its increments to memory synchronously and
// folds them into the document with update() (a read-modify-write that never
// drops another replica's increments) on a timer and at shutdown, so the
// answer path never waits on the store.
import { createJsonDocument } from "./json-document.js";
import { withLoopDeadline } from "./loop-deadline.js";
import { measureStateDbRead, stateDbPoolFigures, stateDbErrorClass, stateDbEnabled } from "./state-db.js";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";

export const X_SEARCH_STATS_DOC = "x-search-author-stats";
export const X_SEARCH_STATS_KEEP_DAYS = 120;
export const X_SEARCH_STATS_FLUSH_MS = () => Math.max(1_000, Number(process.env.X_SEARCH_STATS_FLUSH_MS) || 60_000);
export const LANES = ["outside", "synthetic"];
// Both counts share one bucket scale.
export const BUCKETS = ["0", "1", "2-3", "4-6", "7-10", "11+"];
export const MEASURES = ["authors", "posts"];

const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const emptyHist = () => Object.fromEntries(BUCKETS.map((b) => [b, 0]));
const emptyLane = () => ({ calls: 0, authorReads: 0, authors: emptyHist(), posts: emptyHist() });
const emptyDay = () => Object.fromEntries(LANES.map((l) => [l, emptyLane()]));

let doc = null;
const docOf = () => {
  if (!doc) doc = createJsonDocument({ name: X_SEARCH_STATS_DOC, file: process.env.X_SEARCH_STATS_FILE || "/data/x-search-author-stats.json", log: () => {} });
  return doc;
};
const bodyOf = (b) => (b && typeof b === "object" && b.days && typeof b.days === "object" ? b : { days: {} });

// Increments not yet folded into the document: day -> lane -> counts.
let pending = {};
let timer = null;
let flushing = null;
// The batch a flush is writing: out of `pending`, maybe not yet in the row.
let inflightBatch = null;
let inflightId = null;
// Every flush tags the row with its batch id (the row keeps the last
// LANDED_KEEP ids), so a status read knows exactly which of this process's
// batches it already holds: none is counted twice, and none is dropped by a
// read that predates its write.
const LANDED_KEEP = 64;
const landedLocal = new Map(); // batch id -> the batch, for batches this process landed recently

/** The bucket a count falls in. */
export function bucketOf(n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  if (v <= 1) return String(v);
  if (v <= 3) return "2-3";
  if (v <= 6) return "4-6";
  if (v <= 10) return "7-10";
  return "11+";
}

/** Distinct authors and posts in one X search response. Counts only. */
export function countsOf(data) {
  const users = Array.isArray(data?.includes?.users) ? data.includes.users : [];
  const ids = new Set();
  for (const u of users) {
    const key = u?.id ?? u?.username;
    if (key !== undefined && key !== null && key !== "") ids.add(String(key));
  }
  const posts = Array.isArray(data?.data) ? data.data.length : 0;
  return { authors: ids.size, posts };
}

/**
 * Count the authors of one X search answer, whatever the call's final
 * response: X bills them either way. Synchronous; the store write
 * is deferred. Feeds `authorReads` only.
 */
export function noteXSearchAuthorReads({ authors = 0, synthetic = false, now = Date.now() } = {}) {
  const n = Math.max(0, Math.floor(Number(authors) || 0));
  if (!n) return false;
  const lane = synthetic ? "synthetic" : "outside";
  (pending[utcDay(now)] ||= emptyDay())[lane].authorReads += n;
  startTimer();
  return true;
}

/** Count one finished x-search-recent call (calls and the histograms; a final 200 only). Synchronous; the store write is deferred. */
export function noteXSearchCall({ status, authors = 0, posts = 0, synthetic = false, now = Date.now() } = {}) {
  if (status !== 200) return false;
  const d = utcDay(now);
  const lane = synthetic ? "synthetic" : "outside";
  const day = (pending[d] ||= emptyDay());
  day[lane].calls++;
  day[lane].authors[bucketOf(authors)]++;
  day[lane].posts[bucketOf(posts)]++;
  startTimer();
  return true;
}

function mergeInto(days, add) {
  for (const [d, lanes] of Object.entries(add)) {
    const day = (days[d] ||= emptyDay());
    for (const l of LANES) {
      const into = (day[l] ||= emptyLane());
      const from = lanes?.[l];
      into.calls = (Number(into.calls) || 0) + (Number(from?.calls) || 0);
      into.authorReads = (Number(into.authorReads) || 0) + (Number(from?.authorReads) || 0);
      for (const m of MEASURES) {
        into[m] ||= emptyHist();
        for (const b of BUCKETS) into[m][b] = (Number(into[m][b]) || 0) + (Number(from?.[m]?.[b]) || 0);
      }
    }
  }
  return days;
}
function prune(days, now = Date.now()) {
  const cutoff = utcDay(now - X_SEARCH_STATS_KEEP_DAYS * 86_400_000);
  for (const d of Object.keys(days)) if (d < cutoff) delete days[d];
  return days;
}

/** Fold the pending increments into the document. Never throws; a failed write keeps them for the next flush. */
export async function flushXSearchStats({ now = Date.now() } = {}) {
  if (flushing) return flushing;
  const batch = pending;
  if (!Object.keys(batch).length) return { ok: true, flushed: false };
  pending = {};
  const id = randomUUID();
  inflightBatch = batch;
  inflightId = id;
  flushing = (async () => {
    try {
      const r = await docOf().update((b) => {
        const x = bodyOf(b);
        mergeInto(x.days, batch);
        prune(x.days, now);
        x.landed = [...(Array.isArray(x.landed) ? x.landed : []), id].slice(-LANDED_KEEP);
        return x;
      }, { fallback: null });
      if (!r?.ok) { pending = mergeInto(pending, batch); return { ok: false }; }
      landedLocal.set(id, batch);
      while (landedLocal.size > LANDED_KEEP) landedLocal.delete(landedLocal.keys().next().value);
      // The cached stored day now holds this batch too, unless the read it came
      // from already did.
      if (storedToday.ok && !storedToday.landed.has(id)) {
        storedToday = { ...storedToday, reads: storedToday.reads + readsOf(batch[storedToday.day]), landed: new Set([...storedToday.landed, id]) };
      }
      return { ok: true, flushed: true };
    } catch {
      pending = mergeInto(pending, batch);
      return { ok: false };
    } finally { inflightBatch = null; inflightId = null; flushing = null; }
  })();
  return flushing;
}

function startTimer() {
  if (timer) return;
  timer = setInterval(() => { flushXSearchStats().catch(() => {}); }, X_SEARCH_STATS_FLUSH_MS());
  timer.unref?.();
}

/** The histogram for the operator view: stored days plus this process's unflushed counts, newest first. Counts only. */
export async function xSearchStatsReport({ days = 30, now = Date.now() } = {}) {
  let stored = { days: {} }, scope = "stored";
  try {
    const r = await docOf().read({ quiet: true });
    if (r?.ok) stored = bodyOf(r.body); else scope = "unread";
  } catch { scope = "unread"; }
  // A batch being written may or may not be in the row just read; it is
  // counted once it lands, so only the unflushed counts are added here.
  const merged = mergeInto(JSON.parse(JSON.stringify(stored.days)), pending);
  const cutoff = utcDay(now - (Math.max(1, days) - 1) * 86_400_000);
  const rows = Object.keys(merged).filter((d) => d >= cutoff).sort().reverse().map((d) => ({ day: d, ...merged[d] }));
  const sum = { all: emptyDay() };
  for (const r of rows) mergeInto(sum, { all: r });
  const totals = sum.all;
  return { buckets: BUCKETS, days: rows, totals, windowDays: Math.max(1, days), scope };
}

// The day's author reads past which xSearchAuthors reads alert. A search page
// holds at most X_MAX_POSTS_PER_CALL posts (src/tools/x-data-kit.js, default
// 10), so at most that many distinct authors: at the default, 500 is 50 full
// pages of distinct authors in one UTC day, many times the route's normal
// day, so a normal day reads ok and growth worth a look reads alert. Every
// expanded author is also on the X spend meter, so the daily X ceiling
// (X_DATA_DAILY_MAX_USD) still bounds the day's whole X spend.
export const X_SEARCH_AUTHOR_DAILY_ALERT_DEFAULT = 500;
export const xSearchAuthorDailyAlert = () => {
  const n = Number(process.env.X_SEARCH_AUTHOR_DAILY_ALERT);
  return Number.isFinite(n) && n > 0 ? n : X_SEARCH_AUTHOR_DAILY_ALERT_DEFAULT;
};
const STATUS_READ_TTL_MS = 30_000;
// The longest a status read waits on the store (loop time); past it the read
// counts as failed.
export const X_SEARCH_STATUS_READ_MS = 400;
// A failed or late store read does not turn the word to unknown at once. The
// stored figure only grows within a day, and this process adds its own landed
// batches and unflushed counts to it, so the last good read's figure, no older
// than X_SEARCH_STATUS_LAST_GOOD_MS, is still a floor under today's reads: the
// word stays ok or alert on it (scope "last-good" on the operator view) and the
// store is asked again after X_SEARCH_STATUS_RETRY_MS instead of the 30 s reuse.
// Past that age, or with no good read since boot, the word reads unknown.
export const X_SEARCH_STATUS_LAST_GOOD_MS = 5 * 60_000;
// The first read after boot opens the store's connection (a pool connection,
// a TLS handshake), which a warm read never waits on, so it alone is given
// X_SEARCH_STATUS_COLD_READ_MS: the first word after a cold start is read from
// the store instead of reading unknown because the connection was still
// opening. Every later read keeps X_SEARCH_STATUS_READ_MS.
export const X_SEARCH_STATUS_COLD_READ_MS = 2_500;
let coldReadDone = false;
export const X_SEARCH_STATUS_RETRY_MS = 5_000;
let storedToday = { day: null, reads: 0, at: 0, ok: false, landed: new Set() };
// The last read the store answered: its time, each day's stored reads and the batch ids it listed.
let lastGood = null;
let statusRead = null;
// Bumped by the test reset: a read started before a reset never writes into
// the state after it.
let generation = 0;
const readsOf = (day) => LANES.reduce((a, l) => a + (Number(day?.[l]?.authorReads) || 0), 0);

// Day d's figure from a read's stored days, with each batch this process
// landed that the read did not list added back from memory.
function storedFigure(readsByDay, landedIds, d) {
  const landed = new Set(landedIds);
  let reads = readsByDay.get(d) || 0;
  for (const [id, batch] of landedLocal) {
    if (!landed.has(id)) { reads += readsOf(batch[d]); landed.add(id); }
  }
  return { reads, landed };
}

// Why a status read failed, for the operator view (measurement only). Each
// failed read is recorded with its cause class: "deadline" (the store did not
// answer within X_SEARCH_STATUS_READ_MS of loop time, its stall correction
// included) or "error" (the read threw, or the store answered ok:false), the
// phase the read was in when it ended (pending: no statement started, the
// store not ready; connect: waiting for a pool connection; query: the
// statement sent and not answered; answered; connect-failed; query-failed),
// the wall time, the loop's active (held) time during the wait from the event
// loop utilization, the connection wait and query time from the state
// database, the pool's waiting count, and the error's class (a code or a
// shape label, never the message). The last READ_FAILURES_KEEP failures and
// counts by class are kept in memory; one log line a minute at most, only
// while failures occur.
export const READ_FAILURES_KEEP = 20;
const READ_FAILURE_LOG_MS = 60_000;
const readFailures = { counts: { deadline: 0, error: 0 }, recent: [] };
let logWindow = null; // counts since the last log line, while its timer is armed
const round = (n) => Math.round(Number(n) || 0);
function noteReadFailure(f) {
  readFailures.counts[f.cause] = (readFailures.counts[f.cause] || 0) + 1;
  readFailures.recent.push(f);
  if (readFailures.recent.length > READ_FAILURES_KEEP) readFailures.recent.shift();
  if (!logWindow) {
    logWindow = { deadline: 0, error: 0, phases: {} };
    const t = setTimeout(() => {
      const w = logWindow; logWindow = null;
      const last = readFailures.recent[readFailures.recent.length - 1] || {};
      let pool = null;
      try { pool = stateDbEnabled() ? stateDbPoolFigures() : null; } catch { /* figures only */ }
      const phases = Object.entries(w.phases).map(([k, v]) => `${k}:${v}`).join(",");
      console.warn(`[x-search-stats] status read failures in the last minute: deadline=${w.deadline} error=${w.error} phases=${phases || "-"} last: wallMs=${last.wallMs} loopActiveMs=${last.loopActiveMs} connectMs=${last.connectMs} queryMs=${last.queryMs}${last.errorClass ? ` errorClass=${last.errorClass}` : ""}${pool ? ` pool total=${pool.totalCount} idle=${pool.idleCount} waiting=${pool.waitingCount} maxWaiting5m=${pool.maxWaitingInWindow} longestConnect5mMs=${pool.longestConnectWaitMs}` : ""}`);
    }, READ_FAILURE_LOG_MS);
    t.unref?.();
  }
  logWindow[f.cause]++;
  logWindow.phases[f.phase] = (logWindow.phases[f.phase] || 0) + 1;
}
/** The status read failures for the operator view: counts by cause class and the last READ_FAILURES_KEEP. */
export function xSearchReadFailures() {
  return { counts: { ...readFailures.counts }, recent: readFailures.recent.map((f) => ({ ...f })) };
}
const DEADLINE = Symbol("deadline");

// One store read shared by every concurrent status request, bounded by
// X_SEARCH_STATUS_READ_MS. A batch this process landed that the row does not
// list yet (the read predates its write) is added back from memory.
function refreshStoredToday(d, now) {
  if (statusRead) return statusRead;
  const t0 = performance.now();
  const elu0 = performance.eventLoopUtilization();
  const { promise, timing } = measureStateDbRead(() => docOf().read({ quiet: true }));
  let thrown = null;
  const budget = coldReadDone ? X_SEARCH_STATUS_READ_MS : X_SEARCH_STATUS_COLD_READ_MS;
  coldReadDone = true;
  const gen = generation;
  const read = withLoopDeadline(promise, budget, DEADLINE)
    .catch((e) => { thrown = e; return null; })
    .then((r) => {
      if (gen !== generation) return;
      if (statusRead === read) statusRead = null;
      if (r === DEADLINE || !r?.ok) {
        const elu = performance.eventLoopUtilization(elu0);
        noteReadFailure({
          at: now,
          cause: r === DEADLINE ? "deadline" : "error",
          phase: timing.phase,
          wallMs: round(performance.now() - t0),
          loopActiveMs: round(elu.active),
          connectMs: round(timing.connectMs),
          queryMs: round(timing.queryMs),
          statements: timing.statements,
          poolWaitingAtConnect: timing.waitingAtConnect,
          ...(r === DEADLINE ? {} : { errorClass: timing.errorClass || (thrown ? stateDbErrorClass(thrown) : "store") }),
        });
        r = null;
      }
      if (!r?.ok) {
        if (lastGood && now - lastGood.at <= X_SEARCH_STATUS_LAST_GOOD_MS) {
          const { reads, landed } = storedFigure(lastGood.readsByDay, lastGood.landed, d);
          storedToday = { day: d, reads, at: now, ok: true, lastGoodAt: lastGood.at, landed };
        } else {
          storedToday = { day: d, reads: 0, at: now, ok: false, landed: new Set() };
        }
        return;
      }
      const body = bodyOf(r.body);
      const readsByDay = new Map(Object.entries(body.days).map(([day, lanes]) => [day, readsOf(lanes)]));
      const ids = Array.isArray(body.landed) ? body.landed : [];
      lastGood = { at: now, readsByDay, landed: ids };
      const { reads, landed } = storedFigure(readsByDay, ids, d);
      storedToday = { day: d, reads, at: now, ok: true, landed };
    });
  statusRead = read;
  return read;
}

/**
 * The xSearchAuthors word: today's expanded-author reads (both lanes: our own
 * probes cost the same) against X_SEARCH_AUTHOR_DAILY_ALERT. ok / alert, or
 * unknown when the stored day cannot be read (and no good read is recent
 * enough to stand for it) and this process has counted nothing over the mark.
 * One bounded store read, reused for 30 s (5 s after a failed one); never
 * rejects. `full` adds the figures for the operator view.
 */
export async function xSearchAuthorsStatus({ now = Date.now(), full = false } = {}) {
  const d = utcDay(now);
  const reuse = storedToday.ok && !storedToday.lastGoodAt ? STATUS_READ_TTL_MS : X_SEARCH_STATUS_RETRY_MS;
  if (storedToday.day !== d || now - storedToday.at >= reuse) {
    // A status request waits on the store only when it has no figure to
    // answer with: today's figure from a good read, or from the last good
    // read inside X_SEARCH_STATUS_LAST_GOOD_MS. Otherwise the read runs in the
    // background and this request answers from the figure it has (the stored
    // figure only grows within a day, and this process's own counts are added
    // below), so a store that is slow under load never holds a status request
    // (it read 400 ms deadlines under load, 2026-12-11).
    const standing = storedToday.ok && storedToday.day === d && now - (storedToday.lastGoodAt ?? storedToday.at) <= X_SEARCH_STATUS_LAST_GOOD_MS;
    const read = refreshStoredToday(d, now);
    if (!standing) await read;
  }
  // A batch being written counts too (the alarm errs toward alert while a
  // write is in flight), so a flush never dips the figure.
  const inflight = inflightId && !(storedToday.ok && storedToday.landed.has(inflightId)) ? readsOf(inflightBatch?.[d]) : 0;
  const reads = (storedToday.day === d ? storedToday.reads : 0) + readsOf(pending[d]) + inflight;
  const mark = xSearchAuthorDailyAlert();
  const status = reads > mark ? "alert" : storedToday.ok ? "ok" : "unknown";
  if (!full) return { status };
  const scope = !storedToday.ok ? "unread" : storedToday.lastGoodAt ? "last-good" : "stored";
  return { status, authorReadsToday: reads, alertAbove: mark, scope, ...(scope === "last-good" ? { lastGoodAgeMs: Math.max(0, now - storedToday.lastGoodAt) } : {}), readFailures: xSearchReadFailures() };
}

/** Test seam: the status read in flight, if any (resolves when it has landed). */
export function _xSearchStatusReadForTest() { return statusRead || Promise.resolve(); }
/** Test seam. */
export function _resetXSearchStats() { generation++; readFailures.counts = { deadline: 0, error: 0 }; readFailures.recent = []; pending = {}; inflightBatch = null; inflightId = null; landedLocal.clear(); statusRead = null; lastGood = null; coldReadDone = false; if (timer) { clearInterval(timer); timer = null; } doc = null; storedToday = { day: null, reads: 0, at: 0, ok: false, landed: new Set() }; }
/** Test seam: the document the module reads and writes. */
export function _xSearchStatsDoc() { return docOf(); }
