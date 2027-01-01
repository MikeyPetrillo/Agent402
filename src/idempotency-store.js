// Where the idempotency middleware keeps a settled answer and the in-flight
// claims (src/idempotency.js). Until this module both lived in the process:
// a retry that landed on the other container during a deploy's overlap, or
// on another replica, found nothing and ran (and charged) again. With a Redis
// in reach (REDIS_URL, the same client the shared limiter and the replay guard
// use) both live there with the same ten-minute life AND in the process-local
// store below, so a Redis outage never drops below what we had before Redis.
// Without Redis the local store is the whole guard (per process: a retry on
// the other container during an overlap runs again).
//
// Keys are the middleware's sha256 binding (credential + route + body), never
// the credential itself. An entry here is at most IDEM_INLINE_MAX_BYTES (the
// local store also caps total bytes and entries); a larger answer is kept by
// reference (src/idempotency-large.js), and only its small reference is here.
import { randomUUID } from "node:crypto";
import { getSharedRedisClient } from "./shared-limit.js";
import { withLoopTimeout } from "./loop-deadline.js";
import { delIfValue } from "./bounded-redis.js";
import { stateDbEnabled } from "./state-db.js";
import { createJsonDocument } from "./json-document.js";
import { maxOf } from "./spread-safe.js";

// Ten minutes; IDEM_TTL_MS overrides it (a paid-mode test shortens it to prove
// a replay past the window is not served from the store).
export const IDEM_TTL_MS = (() => { const n = Number(process.env.IDEM_TTL_MS); return Number.isFinite(n) && n >= 1000 ? n : 10 * 60 * 1000; })();
const IDEM_MAX_ENTRIES = 5000;
const IDEM_MAX_BYTES = 32 * 1024 * 1024;
const PREFIX = "idem:";
// Renewed every INFLIGHT_RENEW_MS while the handler runs (the slow routes run
// for minutes); a crashed holder's claim lapses within this.
const INFLIGHT_TTL_SECONDS = 120;
export const INFLIGHT_RENEW_MS = 30_000;
// The longest a claim is held for a run whose response never ends (the
// middleware releases it when the run ends; this bounds a handler that hangs).
// IDEM_INFLIGHT_MAX_MS overrides it.
export const INFLIGHT_MAX_MS = (() => { const n = Number(process.env.IDEM_INFLIGHT_MAX_MS); return Number.isFinite(n) && n >= 1000 ? n : 2 * 60 * 60 * 1000; })();

export function createLocalIdempotencyStore({ ttlMs = IDEM_TTL_MS, maxEntries = IDEM_MAX_ENTRIES, maxBytes = IDEM_MAX_BYTES } = {}) {
  const entries = new Map(); // key -> { at, body, bytes, ttl? }
  // An entry may carry a life of its own (set's `ttlMs`); the store's otherwise.
  const lifeOf = (v) => (Number(v?.ttl) > 0 ? Number(v.ttl) : ttlMs);
  const inFlight = new Set();
  let bytes = 0;
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of entries) if (now - v.at >= lifeOf(v)) { bytes -= v.bytes; entries.delete(k); }
  }, 60_000);
  sweep.unref?.();
  return {
    kind: "local",
    async get(key) {
      const hit = entries.get(key);
      if (!hit) return null;
      if (Date.now() - hit.at >= lifeOf(hit)) { bytes -= hit.bytes; entries.delete(key); return null; }
      return hit.body;
    },
    async set(key, body, size, { ttlMs: life = null, replaces = false } = {}) {
      // Evict oldest entries (Map preserves insertion order: FIFO) until we fit.
      while ((entries.size >= maxEntries || bytes + size > maxBytes) && entries.size > 0) {
        const firstKey = entries.keys().next().value;
        const ev = entries.get(firstKey);
        if (ev) bytes -= ev.bytes;
        entries.delete(firstKey);
      }
      entries.set(key, { at: Date.now(), body, bytes: size, ...(Number(life) > 0 ? { ttl: Number(life) } : {}) });
      bytes += size;
      return true;
    },
    /** True when this call now owns the in-flight claim; false when another copy holds it. */
    async claim(key) { if (inFlight.has(key)) return false; inFlight.add(key); return true; },
    async renew() { return true; },
    async release(key) { inFlight.delete(key); },
    size() { return entries.size; },
    stop() { clearInterval(sweep); },
  };
}

/**
 * The shared store: Redis when reachable, ALWAYS backed by the local one.
 * Answers and claims are written to both, so a Redis outage (its 30 s
 * cooldown, or commands that throw) never makes this process forget what it
 * already stored or claimed: the per-process guarantee from before Redis is
 * the floor, and Redis only adds the cross-container one. Reads check Redis,
 * then the local store. A release clears both; a Redis delete that fails is
 * retried, and a later claim of a key this process released while Redis was
 * down clears its own stale Redis claim instead of refusing for 120 s.
 * Each claim is written under a token of its own, and a claim whose command
 * was sent and never answered (Redis paused past the bound: it may land
 * later) is remembered by that token too, so its release drops it once it
 * lands. Every drop is by token: a claim another container holds is never
 * dropped by one that only sent its own.
 */
const REDIS_OP_MS = 1_000;
const RELEASE_RETRY_MS = 5_000;
// The removals Redis did not take, kept where every process reads them: one
// document in the state database (key -> when the answer's own life ends).
// The process that could not remove a key writes it there; every process
// reads the list on a timer and at boot, reads a listed key as holding
// nothing, and sends the removal itself until Redis takes it, so neither
// another process nor this one after a restart replays the copy Redis still
// holds. Bounded by age (an entry ends with the answer's life, when Redis
// has dropped the copy itself) and by count (the soonest to end goes first).
// Without a state database the list is this process's memory alone.
export const PENDING_REMOVALS_DOC = "idempotency-pending-removals";
export const PENDING_REMOVALS_MAX = 1_000;
/** A removal still not taken after this long reads as stuck in the operator view. */
export const PENDING_REMOVAL_STUCK_MS = 60_000;
const defaultPendingDoc = () => (stateDbEnabled() ? createJsonDocument({ name: PENDING_REMOVALS_DOC, log: () => {}, failLog: () => {} }) : null);
export function createIdempotencyStore({ ttlMs = IDEM_TTL_MS, redis = getSharedRedisClient, local = createLocalIdempotencyStore({ ttlMs }), opTimeoutMs = REDIS_OP_MS, releaseRetryMs = RELEASE_RETRY_MS, pendingDoc = defaultPendingDoc(), pendingPollMs = releaseRetryMs, pendingMax = PENDING_REMOVALS_MAX } = {}) {
  // Whether Redis ever answered this process: until then nothing was written there.
  let reached = false;
  const client = async () => { try { const c = await redis(); if (c) reached = true; return c; } catch { return null; } };
  // Keys whose stored answer was to be removed while Redis did not take the
  // write: this process reads them as holding nothing, and the removal is sent
  // again until Redis takes it or the answer's own life has ended.
  const pendingClear = new Map(); // key -> until (ms)
  // The shared list as this process last read it (key -> until), and when
  // each of its keys was first seen pending here (for the operator view).
  let listed = new Map();
  const pendingSince = new Map();
  const counts = { persisted: 0, persistFailed: 0, resent: 0, listReadFailed: 0, droppedForRoom: 0 };
  let clearTimer = null, pollTimer = null, stopped = false;
  // When this process last kept an answer for a key, and whether Redis has it
  // ("sending" until it says). A removal asked for before that is over: the
  // list may still name it, read a moment before its line was taken off.
  // What this process did, in order: no two of its steps share a time.
  let lastTick = 0;
  const tick = () => (lastTick = Math.max(Date.now(), lastTick + 1));
  const kept = new Map(); // key -> { at, inRedis: true | false | "sending" }
  const noteKept = (key) => { const k = { at: tick(), inRedis: "sending" }; kept.delete(key); kept.set(key, k); while (kept.size > IDEM_MAX_ENTRIES) kept.delete(kept.keys().next().value); return k; };
  const keptSince = (key, until) => { const k = kept.get(key); return k && k.at >= until - ttlMs ? k : null; };
  const sendClear = async (key, { carried = false } = {}) => {
    const c = await client();
    // No Redis: nothing was written there by this process. A key another
    // process (or this one before a restart) listed may still be there.
    if (!c) return !reached && !carried;
    try { await op(c.set(PREFIX + "b:" + key, "null", { PX: 1 })); return true; } catch { return false; }
  };
  // An answer in Redis carries when it was kept, so a removal that arrives late,
  // from this process or another, takes only an answer older than itself. The
  // time is written after the JSON as 48 spaces and tabs (its bits), which every
  // JSON reader skips: a container of the version before reads the same answer.
  const stamped = (body, at) => JSON.stringify(body) + at.toString(2).padStart(48, "0").replace(/0/g, " ").replace(/1/g, "\t");
  /** What Redis holds: { body, at }; null for nothing. `at` is 0 without a time. */
  const readKept = (raw) => {
    const body = raw == null ? null : JSON.parse(raw);
    if (body === null) return null;
    const end = /^[ \t]{48}$/.exec(String(raw).slice(-48))?.[0] || "";
    return { body, at: end ? parseInt(end.replace(/ /g, "0").replace(/\t/g, "1"), 2) : 0 };
  };
  const newerThan = (held, until) => Boolean(held && held.at > until - ttlMs);
  /** Send a removal asked for earlier. True when it is over: Redis holds nothing
   *  as old as it any more. The drop is by value, so an answer that lands
   *  between the read and the drop stays. */
  const sendOldClear = async (key, until, { carried = false, unless }) => {
    const c = await client();
    if (unless()) return false;
    if (!c) return !reached && !carried;
    try {
      const raw = await op(c.get(PREFIX + "b:" + key));
      let held; try { held = readKept(raw); } catch { held = { at: 0 }; }
      if (held && !newerThan(held, until)) await op(delIfValue(c, PREFIX + "b:" + key, raw));
      return true;
    } catch { return false; }
  };
  const entriesOf = (body) => (body && typeof body === "object" && !Array.isArray(body) && body.keys && typeof body.keys === "object" ? body.keys : {});
  /** Add and remove keys of the shared list in one read-modify-write. Each is
   *  [key, until]: a line is taken off only for the removal it was written for,
   *  never for one asked for since. */
  const editList = async (add, remove) => {
    if (!pendingDoc) return true;
    let dropped = 0; // of the write that took: the store runs this again when another writer came first
    const r = await pendingDoc.update((b) => {
      dropped = 0;
      const keys = { ...entriesOf(b) }, now = Date.now();
      for (const [k, until] of remove) if (!(Number(keys[k]) > until)) delete keys[k];
      for (const [k, until] of add) keys[k] = until;
      for (const [k, until] of Object.entries(keys)) if (!(Number(until) > now)) delete keys[k];
      const order = Object.entries(keys).sort((x, y) => x[1] - y[1]);
      while (order.length > pendingMax) { delete keys[order.shift()[0]]; dropped++; }
      return { keys };
    }, { fallback: { keys: {} } }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
    if (r?.ok) { listed = new Map(Object.entries(entriesOf(r.body)).map(([k, v]) => [k, Number(v)])); counts.droppedForRoom += dropped; }
    return r?.ok === true;
  };
  const notePending = (key) => { if (!pendingSince.has(key)) pendingSince.set(key, Date.now()); };
  const holdClear = async (key, until) => {
    pendingClear.set(key, until);
    notePending(key);
    if (!pendingDoc) return;
    if (await editList([[key, until]], [])) counts.persisted++; else counts.persistFailed++;
  };
  const doneClear = (key) => {
    pendingClear.delete(key);
    pendingSince.delete(key);
    if (pendingDoc && listed.has(key)) { const until = listed.get(key); listed.delete(key); void editList([], [[key, until]]); }
  };
  /** Read the shared list and send each of its removals; true when it was read. */
  const pollList = async () => {
    if (!pendingDoc) return true;
    let r;
    try { r = await pendingDoc.read({ quiet: true }); } catch { r = { ok: false }; }
    if (!r?.ok) { counts.listReadFailed++; return false; }
    const now = Date.now();
    listed = new Map(Object.entries(entriesOf(r.body)).map(([k, v]) => [k, Number(v)]).filter(([, until]) => until > now));
    for (const k of listed.keys()) notePending(k);
    for (const k of [...pendingSince.keys()]) if (!listed.has(k) && !pendingClear.has(k)) pendingSince.delete(k);
    // A key this process holds that the list lost (a failed write) is written again.
    const missing = [...pendingClear].filter(([k, until]) => until > now && !listed.has(k));
    if (missing.length && await editList(missing, [])) counts.persisted += missing.length;
    const taken = [], asked = new Map(listed); // as read now: `listed` may be read again meanwhile
    for (const [key, until] of asked) {
      if (stopped) break;
      const newer = () => { const k = keptSince(key, until); return Boolean(k && k.inRedis !== false); };
      if (!newer() && await sendOldClear(key, until, { carried: true, unless: newer })) { taken.push(key); counts.resent++; continue; }
      if (!newer()) break; // Redis did not take it: the rest wait too
      if (keptSince(key, until).inRedis === true) taken.push(key); // over; one still being written waits for the next read
    }
    if (taken.length) {
      // Whatever this process kept for the key goes with it, as on the process that asked.
      for (const k of taken) {
        if (!pendingClear.has(k) && !keptSince(k, asked.get(k))) await local.set(k, null, 4, { ttlMs: 1 }).catch(() => {});
        if (pendingClear.get(k) > asked.get(k)) continue; // asked for again since: still to be sent
        pendingClear.delete(k); pendingSince.delete(k);
      }
      await editList([], taken.map((k) => [k, asked.get(k)]));
    }
    return true;
  };
  // The first read of the list, which a lookup waits for (bounded): after a
  // restart nothing is replayed before the removals left pending are known.
  let firstPoll = pendingDoc ? withLoopTimeout(pollList(), opTimeoutMs, () => new Error("pending list read timeout")).catch(() => false).finally(() => { firstPoll = null; }) : null;
  if (pendingDoc && Number(pendingPollMs) > 0) {
    pollTimer = setInterval(() => { pollList().catch(() => {}); }, pendingPollMs);
    pollTimer.unref?.();
  }
  // Named by the list, and not answered again since by this process.
  const isListed = (key) => listed.has(key) && !(keptSince(key, listed.get(key))?.inRedis ?? false);
  const isPending = (key) => pendingClear.has(key) || isListed(key);
  const scheduleClear = () => {
    if (clearTimer || pendingClear.size === 0) return;
    clearTimer = setTimeout(async () => {
      clearTimer = null;
      for (const [key, until] of [...pendingClear]) {
        // An answer kept while an earlier key's removal was sent ended this one.
        const over = () => pendingClear.get(key) !== until;
        if (over()) continue;
        if (Date.now() >= until) { doneClear(key); continue; }
        if (await sendOldClear(key, until, { unless: over })) { if (!over()) doneClear(key); } else if (!over()) break;
      }
      scheduleClear();
    }, releaseRetryMs);
    clearTimer.unref?.();
  };
  // A Redis command that neither answers nor fails must not park the request.
  // Loop time (src/loop-deadline.js): an answer that landed while the loop was
  // held is read, not taken for a store that did not answer.
  const op = (p) => withLoopTimeout(p, opTimeoutMs, () => new Error("redis op timeout"));
  // Keys this process released locally whose Redis claim could not be dropped.
  const pendingRelease = new Map(); // key -> { until (ms), token }
  // Keys whose claim this process holds in Redis, or sent there with no
  // answer (it may land later), by the claim's token: only those need a drop.
  const heldInRedis = new Map(); // key -> token
  let retryTimer = null;
  const tryRedisDel = async (key, token) => {
    const c = await client();
    if (!c) return false;
    try { await op(delIfValue(c, PREFIX + "f:" + key, token)); return true; } catch { return false; }
  };
  const scheduleRetry = () => {
    if (retryTimer || pendingRelease.size === 0) return;
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      const now = Date.now();
      for (const [key, { until, token }] of [...pendingRelease]) {
        if (now >= until) { pendingRelease.delete(key); continue; } // the Redis ttl has lapsed it
        if (await tryRedisDel(key, token)) pendingRelease.delete(key);
      }
      scheduleRetry();
    }, releaseRetryMs);
    retryTimer.unref?.();
  };
  /** get, and whether its null can be taken at its word: `{ body, failed }`. `failed` is true when nothing was found
   *  and Redis could not be asked (on cooldown, an error, a timeout), so the key may hold something all the same. */
  const read = async (key) => {
    let failed = false;
    if (firstPoll) await firstPoll;
    // While a removal waits, only an answer kept since is one: Redis may hold it
    // from another process, which has not taken the line off the list yet.
    const until = isPending(key) ? pendingClear.get(key) ?? listed.get(key) : null;
    const c = await client();
    if (c) {
      try {
        const held = readKept(await op(c.get(PREFIX + "b:" + key)));
        if (held && (until === null || newerThan(held, until))) return { body: held.body, failed };
        // A miss in Redis is not a miss: an answer stored while Redis was on
        // cooldown lives in the local store, and must still replay.
      } catch { failed = true; /* fall through to local */ }
    } else failed = reached || Boolean(String(process.env.REDIS_URL || "").trim());
    if (until !== null && !pendingClear.has(key) && !keptSince(key, until)) return { body: null, failed };
    const here = await local.get(key);
    return { body: here, failed: failed && (here === null || here === undefined) };
  };
  return {
    kind: "shared",
    local,
    async get(key) { return (await read(key)).body; },
    read,
    /** `body` null removes what the key holds; that answers false when Redis
     *  did not take the removal (an earlier answer may still be there for
     *  another process to read), and it is then sent again (pendingClear).
     *  `replaces`: this answer stands in for an earlier copy of the key;
     *  false when Redis did not take it. */
    async set(key, body, size, { ttlMs: life = null, replaces = false } = {}) {
      const px = Number(life) > 0 ? Math.ceil(Number(life)) : ttlMs;
      await local.set(key, body, size, { ttlMs: px });
      if (body === null) {
        kept.delete(key);
        if (await sendClear(key, { carried: listed.has(key) })) { doneClear(key); return true; }
        await holdClear(key, tick() + ttlMs);
        scheduleClear();
        return false;
      }
      // A new answer for a key whose removal is still pending: the removal
      // must land first, or it would take this answer with it later.
      if (isPending(key)) {
        if (!(await sendClear(key, { carried: true }))) { await local.set(key, null, 4, { ttlMs: 1 }); return false; }
        doneClear(key);
      }
      const mine = noteKept(key);
      const c = await client();
      let taken = false;
      if (c) {
        try { await op(c.set(PREFIX + "b:" + key, stamped(body, mine.at), { PX: px })); taken = true; }
        catch { /* the local copy still replays on this container */ }
      }
      mine.inRedis = taken;
      // An answer kept again in place of an earlier copy (`replaces`: the
      // charged form of one first kept without its charge) is kept only when
      // Redis took it: otherwise the earlier copy may still be there for
      // another process to read, and the caller drops the key.
      if (replaces && !taken && reached) return false;
      return true;
    },
    async claim(key) {
      // The local claim first: a duplicate in this process is refused whatever
      // Redis says, exactly as before Redis.
      if (!(await local.claim(key))) return false;
      const c = await client();
      if (!c) return true;
      const token = randomUUID();
      try {
        let r = await op(c.set(PREFIX + "f:" + key, token, { NX: true, EX: INFLIGHT_TTL_SECONDS }));
        if (r !== "OK" && pendingRelease.has(key)) {
          // Our own claim, released while Redis was down: drop it (by its
          // token, never another container's) and retry.
          await op(delIfValue(c, PREFIX + "f:" + key, pendingRelease.get(key).token));
          pendingRelease.delete(key);
          r = await op(c.set(PREFIX + "f:" + key, token, { NX: true, EX: INFLIGHT_TTL_SECONDS }));
        }
        if (r === "OK") { pendingRelease.delete(key); heldInRedis.set(key, token); return true; }
        await local.release(key);
        return false;
      } catch {
        // Redis did not answer: the local claim guards this process. A claim
        // that was sent may still land; the release drops it by its token.
        heldInRedis.set(key, token);
        return true;
      }
    },
    /** Keep a claim alive while its handler runs: the longest routes outlive INFLIGHT_TTL_SECONDS. */
    async renew(key) {
      const c = await client();
      if (c) { try { await op(c.expire(PREFIX + "f:" + key, INFLIGHT_TTL_SECONDS)); } catch { /* the next renew retries */ } }
      return true;
    },
    async release(key) {
      await local.release(key);
      const token = heldInRedis.get(key);
      if (token === undefined) return; // never sent to Redis: nothing to clear there
      heldInRedis.delete(key);
      // On one connection the drop runs after a claim that lands late.
      if (!(await tryRedisDel(key, token))) {
        pendingRelease.set(key, { until: Date.now() + INFLIGHT_TTL_SECONDS * 1000, token });
        scheduleRetry();
      }
    },
    /** The removals Redis has not taken, for the operator view: how many
     *  this process holds and the shared list names, the longest any has
     *  waited here, and how many have waited past PENDING_REMOVAL_STUCK_MS. */
    pendingRemovals() {
      const now = Date.now(), ages = [...pendingSince.values()].map((at) => now - at);
      return { held: pendingClear.size, listed: listed.size, shared: Boolean(pendingDoc), oldestMs: ages.length ? maxOf(ages) : 0, stuck: ages.filter((a) => a >= PENDING_REMOVAL_STUCK_MS).length, ...counts };
    },
    /** Test seam: read the shared list and send its removals now. */
    _pollPendingRemovals: () => pollList(),
    stop() { stopped = true; local.stop(); if (clearTimer) clearTimeout(clearTimer); clearTimer = null; if (retryTimer) clearTimeout(retryTimer); retryTimer = null; if (pollTimer) clearInterval(pollTimer); pollTimer = null; },
  };
}
