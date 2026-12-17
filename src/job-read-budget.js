// Reading a finished job's large result: a memory budget and a streamed answer.
//
// A job or task record can hold a generated video or image in base64, tens of
// megabytes (src/job-result-ceiling.js). A poll of such a record used to build
// its answer whole: the record read, then the JSON text of the answer, then the
// bytes sent, about twice the result each time, with nothing bounding how many
// polls did it at once. Some tens of polls of one video could pass the heap.
//
// Two parts here, used by GET /api/jobs/:id (src/async-jobs.js), the
// connector's tasks/get (src/mcp-http.js) and a credits job's page and file
// (src/credits-jobs.js):
//  - a read budget: a read of a large result reserves its size from one
//    process-wide budget (JOB_READ_MEMORY_MAX_MB, default 512) until its answer
//    is written, and a read the budget cannot hold answers 503 with
//    Retry-After (the result stays where it is; nothing is run or charged
//    again), as a large replay answer's read does (src/idempotency-large.js).
//    Concurrent reads of one job share one hold and one copy of its record
//    (readHold `id`, `load`): polls of the same result never count twice, and
//    reads of one job load its record once while a load is in flight, whether
//    or not a hold exists yet (the budget's in-flight loads, by job id). A
//    read reserves before it loads: the size the store knows (its
//    resultBytesHint), else the size it reads without the result
//    (resultSizeOf: the record's status and stored size), else a provisional
//    hold of the largest record the store keeps, counted in the budget but
//    not against the caller's share until it is set to the record's own size
//    once read (`reserve`, `fit`), so a neighbor's poll of a small job is
//    never refused for a size it lacks. A record whose size read says it
//    holds no large result (a job still working) is read with no hold; when
//    it finished between that read and its load, its result's size is held
//    as soon as it is read (`fit`), against the budget and the caller's
//    share, before anything is kept or sent, and a read the budget cannot
//    hold answers busy. A load that has not finished in
//    JOB_READ_LOAD_DEADLINE_MS (90 s) is given up by its reads, which answer
//    busy; the load itself stays in flight, and its job's hold stays held,
//    until its read settles, so a new read of that job joins it (and answers
//    busy) rather than starting a second read.
//    A hold is counted under the keys its request proves
//    (src/dispatch-caller.js provenCallerKeysOf: a credits key the request
//    verified, and the client address), never a payment header (no paywall
//    stands before a read, so nothing verified it), and under the wider
//    networks an address belongs to (networkGroupKeys: an IPv6 /64's /56 and
//    /48, an IPv4 address's /24), as src/caller-places.js groups callers that
//    sign nothing; a request that proves neither shares the one anonymous
//    key. Once any of
//    those keys holds a result, it holds at most a quarter of the budget, so
//    one party's polls of its own results, from one address or many of one
//    network, never spend it all; a caller none of whose keys holds anything
//    is admitted while the budget has room, and past it up to half as much
//    again (JOB_READ_HARD_MULTIPLE; the heap arithmetic is in
//    src/job-result-ceiling.js), so another caller's poll is answered while one party holds its share (as
//    src/caller-places.js admits a newcomer). The first read of all is
//    always admitted, so no result is too large to read.
//  - a streamed answer (sendJson, sendBase64Span): a long string in the
//    answer is written in slices, so the answer is never built as one text;
//    an answer with no long string is sent exactly as res.json sends it. A
//    reader must take the answer at a pace: past JOB_READ_GRACE_MS (30 s), at
//    least JOB_READ_MIN_BYTES_PER_SECOND (64 KiB/s, about 0.5 Mbit/s) on
//    average since the answer began, else it is cut off and its hold given
//    back. A 100 MB answer may take up to 30 s + 1,600 s (about 27 minutes),
//    so a phone link at 1 Mbit/s (about 14 minutes) is never cut off, while a
//    reader that takes a little now and then cannot hold its place for long.
//    A reader cut for its pace marks its keys (its own key and an address's
//    networks) slow for JOB_READ_SLOW_MARK_MS (10 minutes); one that closes a
//    poll before taking its answer gives its hold back at once and marks its
//    own keys only, never its neighbors' network: while marked, a new read by those
//    keys has no grace (the pace counts from its first byte), its hold
//    counts double toward the share, and it is never admitted past the budget
//    (the room up to the hard bound is kept for callers that take their
//    answers). A party that re-polls and stalls from many networks then holds
//    at most the budget, half a share per network, while a client cut once on
//    a bad link still reads its answer whole at the pace.
//
// JsonTextOf marks a text that is the pretty JSON of a value the record already
// holds (a task result's text block beside its structuredContent,
// src/mcp-tasks.js storedResultView): the record keeps the value once, and the
// text is written from it, in slices, when it is read.
import { randomBytes } from "node:crypto";
import { responseOnce, responseOff } from "./response-events.js";
import { networkGroupKeys } from "./dispatch-caller.js";
import { JOB_ANSWER_MAX_BYTES, JOB_RECORD_ENVELOPE_BYTES, JOB_RESULT_DEFAULT_BYTES } from "./job-result-ceiling.js";
import { maxOf } from "./spread-safe.js";

const MB = 1024 * 1024;
/** A result at or over this many bytes is read under the budget. */
export const JOB_READ_LARGE_BYTES = MB;
/** What a busy read tells the caller to wait, in seconds. */
export const JOB_READ_BUSY_RETRY_SECONDS = 5;
export const JOB_READ_MEMORY_DEFAULT_MB = 512;
/** A string this long or longer is written in slices. */
const LONG_STRING_CHARS = 256 * 1024;
/** The size of one slice, and of a batch of small pieces, in characters. */
const SLICE_CHARS = 256 * 1024;

const maxBytesFromEnv = () => {
  const mb = Number(process.env.JOB_READ_MEMORY_MAX_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : JOB_READ_MEMORY_DEFAULT_MB) * MB;
};

/** The hard bound over the budget: a caller holding nothing is admitted past
 *  the budget up to this many times it. */
export const JOB_READ_HARD_MULTIPLE = 1.5;
/** The time a reader has before its pace is held to the minimum. */
export const JOB_READ_GRACE_MS = 30_000;
/** The least average pace, in bytes a second since the answer began, a reader keeps once its grace is over. */
export const JOB_READ_MIN_BYTES_PER_SECOND = 64 * 1024;
/** How long a reader cut for its pace, or gone before its answer, keeps its keys marked slow. */
export const JOB_READ_SLOW_MARK_MS = 10 * 60_000;
/** How long a read waits for its record's load before it answers busy (the
 *  state database's limit for the largest record, about 53 s, with its one
 *  retry under the default limit, fits inside). */
export const JOB_READ_LOAD_DEADLINE_MS = 90_000;
/** The most keys marked slow at once (the oldest marks go first). */
const SLOW_MARKS_MAX = 50_000;
/** The own key of a request that names no caller (src/dispatch-caller.js ANONYMOUS_CALLER). */
const ANONYMOUS = "anonymous";

/**
 * One memory budget for reads. A read takes it through readHold. `take(n)`
 * (a hold with no job and no caller) answers a release function (call it
 * once; a second call does nothing) or null when the budget cannot hold `n`
 * more now. The first read is always admitted.
 */
export function createReadBudget({ keysOf = holdKeysOf, maxBytes = maxBytesFromEnv(), hardBytes = Math.floor(JOB_READ_HARD_MULTIPLE * maxBytes), shareBytes = Math.floor(maxBytes / 4), slowMarkMs = JOB_READ_SLOW_MARK_MS, loadDeadlineMs = JOB_READ_LOAD_DEADLINE_MS, now = () => Date.now() } = {}) {
  let held = 0, peak = 0;
  const counts = { admitted: 0, busy: 0, busyShare: 0, joined: 0, markedSlow: 0, provisional: 0, loadsTimedOut: 0, loadsPinned: 0 };
  const slowUntil = new Map(); // a key -> when its slow mark ends
  /** True while any of `keys` is marked slow. */
  const isSlow = (keys) => {
    const t = now();
    let slow = false;
    for (const k of keys) {
      const until = slowUntil.get(k);
      if (until === undefined) continue;
      if (until > t) slow = true; else slowUntil.delete(k);
    }
    return slow;
  };
  const entries = new Map(); // job id -> its one hold, shared by every read of it
  const loads = new Map(); // job id -> its record's load in flight, shared by every read of it
  const keyHeld = new Map(); // a caller key or network key -> bytes the holds counted under it take
  const bump = (keys, d) => { for (const k of keys) { const n = (keyHeld.get(k) || 0) + d; if (n > 0) keyHeld.set(k, n); else keyHeld.delete(k); } };
  /** May a caller with `keys` add `delta` to an entry that holds `entryBytes` now?
   *  `share` false (a provisional hold): the budget's bounds only, never the
   *  share, which the hold meets once its record's own size is known. */
  const admits = (keys, entryBytes, delta, { share = true } = {}) => {
    if (held - entryBytes === 0) return true; // the first read of all
    let holds = false;
    const slow = isSlow(keys);
    const weight = slow ? 2 : 1; // a slow party's holds count double toward its share
    for (const k of keys) {
      const others = (keyHeld.get(k) || 0) - entryBytes; // what the key holds besides this entry
      if (others <= 0) continue;
      holds = true;
      if (share && weight * (others + entryBytes + delta) > shareBytes) { counts.busyShare++; return false; }
    }
    if (held + delta <= maxBytes) return true;
    // Past the budget: the party's own excess, or a party marked slow (the
    // room up to the hard bound is kept for callers that take their answers).
    if (holds || slow) return false;
    return held + delta <= hardBytes; // a caller holding nothing: up to the hard bound
  };
  // A provisional hold is counted in the budget, never under its keys: it
  // ends here, and the record's own size is then held as any hold is.
  const endProvisional = (e) => { held = Math.max(0, held - e.bytes); e.bytes = 0; e.provisional = false; };
  const grow = (e, n) => {
    if (e.provisional) { endProvisional(e); return n > 0 ? grow(e, n) : true; }
    const delta = n - e.bytes;
    if (delta <= 0) return true;
    if (!admits(e.keys, e.bytes, delta)) { counts.busy++; return false; }
    held += delta; e.bytes = n; bump(e.keys, delta);
    peak = Math.max(peak, held);
    return true;
  };
  // A load that has not settled by `loadDeadlineMs` is given up by its
  // readers: each answers busy (503, Retry-After) and leaves its hold. The
  // read itself cannot be stopped, so the load stays in flight until it
  // settles, and so does the hold of its job (pinned at the deadline): a new
  // read of the job joins that load and answers busy at once, rather than
  // starting a second, uncounted read beside one that is still running. Its
  // late answer is dropped, and only then is its hold given back.
  const deadlineMs = () => { const ms = Number(loadDeadlineMs); return Number.isFinite(ms) && ms > 0 ? ms : 0; };
  const timedOutError = () => Object.assign(new Error(`a job record's read did not finish in ${deadlineMs()} ms`), { loadTimedOut: true });
  // One load: its read, and the promise that rejects at its deadline.
  const startLoad = (id, loader) => {
    const raw = Promise.resolve().then(loader);
    const l = { raw, expired: null, timedOut: false, pinned: null };
    const ms = deadlineMs();
    let timer = null;
    if (ms) {
      l.expired = new Promise((_, reject) => {
        timer = setTimeout(() => {
          l.timedOut = true;
          counts.loadsTimedOut++;
          // The job's hold stays until the read settles.
          const e = id ? entries.get(id) : null;
          if (e && !l.pinned) { e.refs++; l.pinned = e; counts.loadsPinned++; }
          reject(timedOutError());
        }, ms);
        timer.unref?.();
      });
      l.expired.catch(() => {});
    }
    const settled = () => {
      if (timer) clearTimeout(timer);
      if (id && loads.get(id) === l) loads.delete(id);
      if (l.pinned) { const e = l.pinned; l.pinned = null; leave(e); }
    };
    raw.then(settled, settled);
    return l;
  };
  // A reader's wait on load `l`: its answer, or busy at its deadline (at
  // once, for a reader that comes after it).
  const waitOn = (l) => (l.timedOut ? Promise.reject(timedOutError()) : l.expired ? Promise.race([l.raw, l.expired]) : l.raw);
  const drop = (e) => {
    if (e.provisional) endProvisional(e);
    held = Math.max(0, held - e.bytes); bump(e.keys, -e.bytes); e.bytes = 0;
    if (e.id && entries.get(e.id) === e) entries.delete(e.id);
  };
  function leave(e) { if (--e.refs <= 0) drop(e); }
  return {
    keysOf,
    /** Join the live hold of job `id`, if any (a read of the same job). */
    join(id) {
      const e = id ? entries.get(id) : null;
      if (!e) return null;
      e.refs++; counts.joined++;
      return e;
    },
    /** A new hold of `n` bytes for `id` (or none) by the caller `who` (its keys, own key first), or null. */
    open(id, who, n) {
      const e = { id: id || null, keys: keysOf(who), bytes: 0, refs: 1, value: null, memo: new Map() };
      if (!grow(e, n)) return null;
      counts.admitted++;
      if (e.id) entries.set(e.id, e);
      return e;
    },
    /** A provisional hold of `n` bytes for `id` by `who` (a read whose size
     *  its store cannot tell): counted in the budget and its bounds, never
     *  under the caller's keys or against its share, until fit (or grow)
     *  sets it to the record's own size, which then meets the share. */
    openProvisional(id, who, n) {
      const e = { id: id || null, keys: keysOf(who), bytes: 0, refs: 1, value: null, memo: new Map(), provisional: true };
      if (!admits(e.keys, 0, n, { share: false })) { counts.busy++; return null; }
      held += n; e.bytes = n;
      peak = Math.max(peak, held);
      counts.admitted++; counts.provisional++;
      if (e.id) entries.set(e.id, e);
      return e;
    },
    grow,
    /** Set hold `e` to `n` bytes: down at once, up as grow admits (a
     *  provisional hold ends, and `n` is held as a new hold's would be). */
    fit(e, n) {
      if (e.provisional) { endProvisional(e); return n > 0 ? grow(e, n) : true; }
      if (n >= e.bytes) return grow(e, n);
      const d = e.bytes - n;
      held = Math.max(0, held - d); bump(e.keys, -d); e.bytes = n;
      return true;
    },
    leave,
    /** The load of job `id`'s record: the one in flight, else `loader()`,
     *  so concurrent reads load it once. A load stays in flight until its
     *  read settles, past its deadline too (startLoad). */
    loadOnce(id, loader) {
      if (!id) return waitOn(startLoad(null, loader));
      let l = loads.get(id);
      if (!l) { l = startLoad(id, loader); loads.set(id, l); }
      return waitOn(l);
    },
    isSlow,
    /** Mark `keys` slow for `slowMarkMs` (a reader cut for its pace, or gone before its answer). */
    markSlow(keys) {
      const until = now() + slowMarkMs;
      for (const k of keys) { slowUntil.delete(k); slowUntil.set(k, until); }
      while (slowUntil.size > SLOW_MARKS_MAX) slowUntil.delete(slowUntil.keys().next().value);
      counts.markedSlow++;
    },
    take(n) {
      const bytes = Math.max(0, Math.ceil(Number(n) || 0));
      if (held > 0 && held + bytes > maxBytes) { counts.busy++; return null; }
      held += bytes;
      peak = Math.max(peak, held);
      counts.admitted++;
      let done = false;
      return () => { if (done) return; done = true; held = Math.max(0, held - bytes); };
    },
    view: () => ({ heldBytes: held, peakBytes: peak, maxBytes, hardBytes, shareBytes, jobs: entries.size, loading: loads.size, keys: keyHeld.size, slowKeys: slowUntil.size, ...counts }),
  };
}

/** A key a read's request proves: its address, or a credits key it verified. */
const PROVEN_KEY_RE = /^(?:ip:|credits:)\S/;
/** The keys a hold is counted under: every proven key the caller gives (a
 *  verified credits key, its address: provenCallerKeysOf), and the wider
 *  networks an address belongs to; the one anonymous key when it gives none.
 *  A key of any other kind (a payer or a sender read from a header no
 *  paywall verified) counts nothing here and is left out, so a made-up key
 *  never opens a share of its own, and a caller's address bounds it whatever
 *  else it names. */
export function holdKeysOf(who, { networks = true } = {}) {
  const out = [];
  const add = (k) => { if (!out.includes(k)) out.push(k); };
  for (const k of Array.isArray(who) ? who : [who]) {
    if (typeof k !== "string" || !PROVEN_KEY_RE.test(k)) continue;
    add(k);
    if (networks) for (const n of networkGroupKeys(k)) add(n);
  }
  return out.length ? out : [ANONYMOUS];
}

/** The size `store` knows job `id`'s result takes (its resultBytesHint: a
 *  number), or null when it does not know it (the read then holds a
 *  provisional size until the record is read). */
export function storeHintOf(store, id) {
  try {
    const n = store?.resultBytesHint?.(id);
    return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
  } catch { return null; }
}
/** The size job `id`'s result takes as far as `store` can tell before it
 *  reads the record: its hint, else its own size read (resultSizeOf: the
 *  record's status and stored size, never its result; 0 for a record that is
 *  not there, not finished or small), else null (a provisional hold). */
export async function storeSizeOf(store, id) {
  const hint = storeHintOf(store, id);
  if (hint !== null) return hint;
  if (typeof store?.resultSizeOf !== "function") return null;
  try {
    const n = await store.resultSizeOf(id);
    return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
  } catch { return null; }
}
/** The largest job record any job route keeps (src/job-result-ceiling.js). */
const LARGEST_JOB_RECORD_BYTES = Math.max(JOB_RESULT_DEFAULT_BYTES, maxOf(Object.values(JOB_ANSWER_MAX_BYTES).map((b) => b + JOB_RECORD_ENVELOPE_BYTES)));
/** A provisional hold's size: the largest record the stores keep
 *  (largestResultBytes), and never less than the largest any job route keeps. */
export function provisionalBytesOf(...stores) {
  let n = LARGEST_JOB_RECORD_BYTES;
  for (const s of stores) { const b = Number(s?.largestResultBytes); if (Number.isFinite(b) && b > n) n = b; }
  return n;
}

/** The process's one read budget, shared by job reads, connector task reads and credits job pages. */
export const jobReadBudget = createReadBudget();

/** A text that is the pretty JSON (two spaces) of `value`, written from it when read. */
export class JsonTextOf {
  constructor(value) { this.value = value; }
  toJSON() { return JSON.stringify(this.value, null, 2); }
}

/**
 * About how many bytes `value` takes as JSON, without building it: the
 * length of every string plus a few bytes per value. A JsonTextOf counts its
 * value once more (its text is written from it).
 */
export function jsonBytesOf(value) {
  let n = 0;
  const walk = (v) => {
    if (typeof v === "string") { n += v.length + 2; return; }
    if (v instanceof JsonTextOf) { walk(v.value); walk(v.value); return; }
    if (!v || typeof v !== "object") { n += 8; return; }
    if (Array.isArray(v)) { n += 2; for (const x of v) { n += 1; walk(x); } return; }
    n += 2;
    for (const k of Object.keys(v)) { n += k.length + 4; walk(v[k]); }
  };
  walk(value);
  return n;
}

/** The bytes a read of finished record `rec` holds: its result's stored size
 *  (the bytes it takes on the wire, so text past ASCII counts in full), and
 *  never less than its strings' own lengths. */
export const resultBytesOf = (rec) => Math.max(Number.isFinite(rec?.resultBytes) ? rec.resultBytes : 0, jsonBytesOf(rec?.result));

/** The 503 a read answers while the budget is spent. */
export function sendReadBusy(res, body) {
  return res.status(503).set({ "Retry-After": String(JOB_READ_BUSY_RETRY_SECONDS), "Cache-Control": "no-store" }).json(body);
}

/**
 * One read's hold on `budget`, for job `id` (namespaced by the surface: "job:",
 * "task:", "credits:") by caller `who` (the keys its request proves:
 * provenCallerKeysOf). `reserve(hint, provisionalBytes)`, before the record
 * is read, holds the size the store knows (`hint`, a number), else
 * `provisionalBytes`, which `fit(bytes, value)` sets to the record's own size
 * once it is read. `grow(bytes, value)` raises the hold to `bytes` when
 * that is at least JOB_READ_LARGE_BYTES (a smaller read holds nothing) and
 * answers false, holding nothing more, when the budget cannot hold it; while
 * another read of the same id holds, this one joins that hold (whatever
 * `bytes` says) and takes nothing more. `load(loader)` reads the record once
 * for every read in the hold (`value`, when given to grow, is that record).
 * `memo(key, fn)` keeps a value worked out from the record for the hold's
 * reads. `release()` leaves the hold (once).
 */
export function readHold(budget = jobReadBudget, { id = null, who = null } = {}) {
  const keys = typeof budget.keysOf === "function" ? budget.keysOf(who) : holdKeysOf(who);
  let entry = null, done = false;
  const tryJoin = () => { if (!entry && id && !done) entry = budget.join?.(id) || null; return entry; };
  const sizeOf = (bytes) => Math.max(0, Math.ceil(Number(bytes) || 0));
  const self = {
    /** Hold before the record is read: `hint` bytes when the store knows its
     *  size (a number), else a provisional `provisionalBytes`, or the hold
     *  of another read of this job. False when the budget cannot hold it. */
    reserve(hint, provisionalBytes) {
      if (done) return false;
      if (typeof hint === "number" && Number.isFinite(hint) && hint >= 0) return self.grow(hint);
      if (!entry) tryJoin();
      if (entry) return true;
      const n = sizeOf(provisionalBytes);
      if (n < JOB_READ_LARGE_BYTES || typeof budget.openProvisional !== "function") return self.grow(n);
      entry = budget.openProvisional(id, who, n);
      return Boolean(entry);
    },
    /** The record is read: its result takes `bytes`. A provisional hold is
     *  set to that (down at once, up as the budget admits); any other is
     *  raised as grow raises it. False when the budget cannot hold it. */
    fit(bytes, value) {
      if (done) return false;
      if (!entry) tryJoin();
      if (entry && entry.provisional && !entry.release && typeof budget.fit === "function") {
        const n = sizeOf(bytes) >= JOB_READ_LARGE_BYTES ? sizeOf(bytes) : 0;
        if (!budget.fit(entry, n)) return false;
        // A small record is not kept for later reads (they read it afresh).
        if (!n) entry.value = null;
      }
      return self.grow(bytes, value);
    },
    grow(bytes, value) {
      if (done) return false;
      const n = sizeOf(bytes);
      if (!entry) tryJoin();
      if (!entry) {
        if (n < JOB_READ_LARGE_BYTES) return true;
        if (typeof budget.open !== "function") { // a bare budget ({ take }): one reservation per read
          const r = budget.take(n);
          if (!r) return false;
          entry = { bytes: n, value: null, memo: new Map(), release: r };
        } else {
          entry = budget.open(id, who, n);
          if (!entry) return false;
        }
      } else if (n > entry.bytes) {
        if (entry.release) return false;
        if (!budget.grow(entry, n)) return false;
      }
      if (value !== undefined && entry.value == null) entry.value = Promise.resolve(value);
      return true;
    },
    /** The record: the hold's shared read, else the load of this job in
     *  flight (budget.loadOnce), else `loader()`. */
    load(loader) {
      if (!entry) tryJoin();
      if (entry && !entry.release && entry.value) return entry.value;
      const p = typeof budget.loadOnce === "function" ? budget.loadOnce(id, loader) : Promise.resolve().then(loader);
      if (entry && !entry.release) {
        const e = entry;
        e.value = p;
        p.catch(() => { if (e.value === p) e.value = null; });
      }
      return p;
    },
    /**
     * Read the record under the hold: `sizeOf()` is the size the store knows
     * (a number, or null: provisional). A size of 0 says the job holds no
     * result, and a job can finish between that answer and its record's read,
     * so the record is then read without its result (`loadState`, when the
     * store has one): a working, unknown or expired job is answered from it,
     * and one that has finished holds its stored size before its record is
     * read. `recOf` finds the record in what the two loaders resolve.
     * Resolves { value }, or { busy: true } when the budget cannot hold it.
     */
    async read({ sizeOf: sizeNow, provisionalBytes, load, loadState = null, recOf = (v) => v }) {
      let size = await sizeNow();
      if (size === 0 && loadState) {
        const value = await (id && typeof budget.loadOnce === "function" ? budget.loadOnce(`${id}:state`, loadState) : loadState());
        const state = recOf(value);
        if (!state || state === "expired" || state.status === "working") return { value };
        if (state.status === "completed") size = Number.isFinite(state.resultBytes) ? state.resultBytes : null;
      }
      if (!self.reserve(size, provisionalBytes)) return { busy: true };
      return { value: await self.load(load) };
    },
    async memo(key, fn) {
      if (!entry) return fn();
      if (!entry.memo.has(key)) {
        const p = Promise.resolve().then(fn);
        entry.memo.set(key, p);
        p.catch(() => entry?.memo.get(key) === p && entry.memo.delete(key));
      }
      return entry.memo.get(key);
    },
    get bytes() { return entry ? entry.bytes : 0; },
    /** The pace this read's answer is written at (readPaceOf): no grace
     *  while the caller's keys are marked slow, and a reader that falls
     *  under it marks them. With `markOnClose`, one that closes before its
     *  answer is written marks its own keys, never its network's. A media file's ranges pass markOnClose false: a
     *  player closes them as it seeks. */
    pace(base = {}, { markOnClose = true } = {}) {
      const slow = typeof budget.isSlow === "function" && budget.isSlow(keys);
      const mark = (ks) => () => { try { budget.markSlow?.(ks); } catch { /* a mark never fails a read */ } };
      return { ...base, ...(slow ? { graceMs: 0 } : {}), onCut: mark(keys), ...(markOnClose ? { onClosedEarly: mark(keys.filter((k) => !k.startsWith("net:"))) } : {}) };
    },
    release() {
      if (done) return;
      done = true;
      if (!entry) return;
      if (entry.release) entry.release(); else budget.leave(entry);
      entry = null;
    },
  };
  return self;
}

// ---- the streamed answer --------------------------------------------------------

/**
 * Replace every long string and every JsonTextOf in `value` by a placeholder,
 * copying only the objects on the way to one. `held` collects them in order.
 */
function planOf(value, mark, held) {
  if (typeof value === "string") return value.length >= LONG_STRING_CHARS ? mark(held.push({ s: value }) - 1) : value;
  if (value instanceof JsonTextOf) return mark(held.push({ text: value.value }) - 1);
  if (!value || typeof value !== "object" || typeof value.toJSON === "function") return value;
  if (Array.isArray(value)) {
    let out = null;
    for (let i = 0; i < value.length; i++) {
      const v = planOf(value[i], mark, held);
      if (v !== value[i]) { out ||= value.slice(); out[i] = v; }
    }
    return out || value;
  }
  let out = null;
  for (const k of Object.keys(value)) {
    const v = planOf(value[k], mark, held);
    if (v !== value[k]) { out ||= { ...value }; out[k] = v; }
  }
  return out || value;
}

const escapeJson = (s) => JSON.stringify(s).slice(1, -1);
/** Slices of `s`, never splitting a surrogate pair. */
function* slicesOf(s) {
  for (let i = 0; i < s.length;) {
    let end = Math.min(s.length, i + SLICE_CHARS);
    if (end < s.length) { const c = s.charCodeAt(end - 1); if (c >= 0xd800 && c <= 0xdbff) end--; }
    yield s.slice(i, end);
    i = end;
  }
}

/** The pieces of JSON.stringify(value, null, space), with long strings in slices. */
function* jsonPieces(value, space) {
  const nonce = randomBytes(8).toString("hex");
  const held = [];
  const mark = (i) => `\u0000agent402-long-${nonce}-${i}\u0000`;
  const plan = planOf(value, mark, held);
  const text = space ? JSON.stringify(plan, null, space) : JSON.stringify(plan);
  if (text === undefined) return;
  if (!held.length) { yield text; return; }
  const re = new RegExp(`"\\\\u0000agent402-long-${nonce}-(\\d+)\\\\u0000"`, "g");
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > at) yield text.slice(at, m.index);
    at = m.index + m[0].length;
    const h = held[Number(m[1])];
    yield "\"";
    if (h.text !== undefined) {
      // The value's pretty JSON, escaped as the content of a string.
      for (const piece of jsonPieces(h.text, 2)) yield escapeJson(piece);
    } else {
      for (const slice of slicesOf(h.s)) yield escapeJson(slice);
    }
    yield "\"";
  }
  if (at < text.length) yield text.slice(at);
}

/** True when `value` holds a long string or a JsonTextOf (it is then streamed). */
function holdsLong(value) {
  if (typeof value === "string") return value.length >= LONG_STRING_CHARS;
  if (value instanceof JsonTextOf) return true;
  if (!value || typeof value !== "object" || typeof value.toJSON === "function") return false;
  if (Array.isArray(value)) return value.some(holdsLong);
  return Object.keys(value).some((k) => holdsLong(value[k]));
}

/**
 * A writer of one answer in slices: `write(chunk)` waits for the socket to
 * take what it has before the next slice, and gives up (the read is cut off:
 * the socket is destroyed) when the reader has not taken it by the time its
 * pace allows: `graceMs` after the answer began, plus the time the bytes
 * handed over so far take at `minBytesPerSecond`. The time is counted from the
 * answer's start, never from the last drain, so a reader that takes a little
 * now and then is held to the same average. `gone` reads true once the
 * caller hung up or was cut off.
 */
export function readPaceOf({ graceMs = JOB_READ_GRACE_MS, minBytesPerSecond = JOB_READ_MIN_BYTES_PER_SECOND } = {}) {
  const g = Number(graceMs), r = Number(minBytesPerSecond);
  return { graceMs: Number.isFinite(g) && g >= 0 ? g : JOB_READ_GRACE_MS, minBytesPerSecond: Number.isFinite(r) && r > 0 ? r : JOB_READ_MIN_BYTES_PER_SECOND };
}
function sliceWriter(res, pace = {}) {
  const { graceMs, minBytesPerSecond } = readPaceOf(pace);
  const startedAt = Date.now();
  let sent = 0;
  let gone = false, ended = false, cut = false;
  let wake = null;
  const call = (fn) => { try { if (typeof fn === "function") fn(); } catch { /* never fails the write */ } };
  // A close before the answer was written (not one the pace cut made).
  const onClose = () => { const early = !gone && !ended && !cut; gone = true; if (early) call(pace.onClosedEarly); if (wake) wake(); };
  responseOnce(res, "close", onClose);
  return {
    get gone() { return gone; },
    async write(chunk) {
      if (gone || !chunk || !chunk.length) return;
      let more = true;
      sent += chunk.length;
      try { more = res.write(chunk); } catch { gone = true; return; }
      if (more || gone) return;
      // Everything handed over so far is due by then.
      const dueAt = startedAt + graceMs + (sent * 1000) / minBytesPerSecond;
      await new Promise((resolve) => {
        const onDrain = () => wake?.();
        const timer = setTimeout(() => {
          // The reader fell under the pace: cut it off, so what it holds is given back.
          cut = true;
          call(pace.onCut);
          gone = true;
          try { res.destroy(); } catch { /* gone */ }
          wake?.();
        }, Math.max(1, dueAt - Date.now()));
        timer.unref?.();
        wake = () => { wake = null; clearTimeout(timer); res.off("drain", onDrain); resolve(); };
        res.once("drain", onDrain);
      });
    },
    end() {
      ended = true;
      responseOff(res, "close", onClose);
      if (!gone) { try { res.end(); } catch { /* gone */ } }
    },
  };
}

/**
 * Send `value` as JSON on `res`. Without a long string it is res.json(value);
 * with one, the answer is written in slices with the same text, waiting for
 * the socket between them (the reader held to `pace`: readPaceOf), and stops
 * when the caller hangs up or falls under the pace. Resolves once the answer
 * is written or the caller is gone.
 */
export async function sendJson(res, value, pace = {}) {
  if (!holdsLong(value)) { res.json(value); return; }
  if (!res.getHeader("Content-Type")) res.setHeader("Content-Type", "application/json; charset=utf-8");
  const w = sliceWriter(res, pace);
  try {
    let batch = "";
    let n = 0;
    for (const piece of jsonPieces(value, 0)) {
      if (w.gone) break;
      batch += piece;
      if (batch.length >= SLICE_CHARS) { await w.write(batch); batch = ""; }
      // Let other requests run between slices.
      if (++n % 16 === 0) await new Promise((r) => setImmediate(r));
    }
    if (batch) await w.write(batch);
  } finally { w.end(); }
}

// ---- a file kept as base64 --------------------------------------------------------

/** Characters of base64 decoded at once: 192 KiB of bytes. */
const B64_SLICE_CHARS = 256 * 1024;
/** Characters checked in one event-loop turn. */
const B64_CHECK_CHARS = 1024 * 1024;

/**
 * How `b64` lays out: `clean` when it is plain base64 (A-Z a-z 0-9 + /, padded
 * to a multiple of four), so any span of its bytes is decoded from the span's
 * own characters; `bytes`, the decoded length. Checked a slice per turn, so a
 * long text never holds the loop. Not clean: `bytes` is null (decode it whole).
 */
export async function base64Layout(b64) {
  const s = typeof b64 === "string" ? b64 : "";
  if (s.length % 4 !== 0) return { clean: false, bytes: null };
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  const body = s.length - pad;
  for (let i = 0; i < body; i += B64_CHECK_CHARS) {
    if (/[^A-Za-z0-9+/]/.test(s.slice(i, Math.min(body, i + B64_CHECK_CHARS)))) return { clean: false, bytes: null };
    if (i + B64_CHECK_CHARS < body) await new Promise((r) => setImmediate(r));
  }
  return { clean: true, bytes: (s.length / 4) * 3 - pad };
}

/**
 * Write bytes `from`..`to` (inclusive) of the clean base64 `b64`
 * (base64Layout) on `res`, decoding only the characters of that span, a slice
 * at a time, as sendJson writes. The headers are the caller's.
 */
export async function sendBase64Span(res, b64, from, to, pace = {}) {
  const sliceBytes = (B64_SLICE_CHARS / 4) * 3;
  const w = sliceWriter(res, pace);
  try {
    for (let at = Math.floor(from / 3) * 3; at <= to && !w.gone; at += sliceBytes) {
      const c0 = (at / 3) * 4;
      const buf = Buffer.from(b64.slice(c0, Math.min(b64.length, c0 + B64_SLICE_CHARS)), "base64");
      await w.write(buf.subarray(Math.max(0, from - at), Math.min(buf.length, to + 1 - at)));
      await new Promise((r) => setImmediate(r));
    }
  } finally { w.end(); }
}

/** Write the first `bytes` of `file` (a FileHandle) on `res` in slices, as
 *  sendBase64Span: one slice is in memory at a time. A file that ends early
 *  destroys the response, so a short answer never reads as a whole one. */
export async function sendFileBytes(res, file, bytes, pace = {}) {
  const w = sliceWriter(res, pace);
  let at = 0;
  try {
    while (at < bytes && !w.gone) {
      const buf = Buffer.allocUnsafe(Math.min(SLICE_CHARS, bytes - at));
      const { bytesRead } = await file.read(buf, 0, buf.length, at);
      if (!bytesRead) break;
      at += bytesRead;
      await w.write(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } catch { /* read below */ }
  if (at < bytes && !w.gone) { res.destroy(); return; }
  w.end();
}

/** Write `bytes` (a Buffer) from `from` to `to` (inclusive) on `res` in slices, as sendBase64Span. */
export async function sendBytesSpan(res, bytes, from, to, pace = {}) {
  const w = sliceWriter(res, pace);
  try {
    for (let at = from; at <= to && !w.gone; at += SLICE_CHARS) {
      await w.write(bytes.subarray(at, Math.min(to + 1, at + SLICE_CHARS)));
      await new Promise((r) => setImmediate(r));
    }
  } finally { w.end(); }
}
