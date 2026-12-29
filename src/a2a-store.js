// The tasks the A2A endpoint holds (src/a2a-http.js), bounded in count, bytes
// and time.
//
// A task is one record: its id, context id, tool, state, status message and
// result. The caller's input is on it only while it waits for a payment, and is
// dropped as the run starts. No address is ever on a record: the per-caller
// count lives in this process's index alone.
//
// Where a body is kept: in the shared database when one is configured (several
// replicas answer one address, so the next request may land elsewhere), else in
// this process's memory. Each process indexes what it created, and the index
// enforces the caps. A task a charge is confirmed for stays until it expires:
// for room only unpaid ones are dropped, and past the paid caps a new call is
// refused before its payment.
//
// Who may read a task: it has no owner a request could prove without a sign-in,
// so its id is the credential, 128 random bits after 128 bits derived from the
// context id. A task paid from a credits key also needs that key (the caller
// module checks `keyDigest`). Tasks of a context are listed only for a context
// id that is itself unguessable (listableContext).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { A2A_TASK_MINUTES, A2A_SWEEP_MINUTES, A2A_KEPT_ANSWER_MB } from "./a2a-switch.js";

const MB = 1024 * 1024;
/** The tasks' collection in the shared database (left out of the nightly backup, src/backup.js). */
const COLLECTION = "a2a-tasks";
/** An expired task reads as gone at once, and its row leaves within this long. */
const SWEEP_MS = A2A_SWEEP_MINUTES * 60_000;
export const WAITING = "TASK_STATE_INPUT_REQUIRED";
export const WORKING = "TASK_STATE_WORKING";
const ID_RE = /^[0-9a-f]{64}$/;
const UUID4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const newContextId = () => randomUUID();
/** A context id random enough that knowing it proves its caller was given it. */
export const listableContext = (id) => typeof id === "string" && UUID4_RE.test(id);
const prefixOf = (contextId) => createHash("sha256").update(`a2a-context:${contextId}`).digest("hex").slice(0, 32);
export const newTaskId = (contextId) => prefixOf(contextId) + randomBytes(16).toString("hex");

const intEnv = (name, dflt) => { const n = Math.floor(Number(process.env[name])); return Number.isFinite(n) && n > 0 ? n : dflt; };

/** The sweep's statement and the index it reads: the rows of this collection by
 *  the time they expire, so a sweep reads the expired rows and no result of a
 *  live one. The collection is written into the statement, so the planner can
 *  match the index's predicate. */
export const A2A_SWEEP_SQL = (t) => `DELETE FROM ${t} WHERE collection = 'a2a-tasks' AND (body->>'expiresAt')::numeric < $1::numeric`;
export const A2A_INDEXES = Object.freeze([
  { name: "a2a_tasks_expiry_idx", expr: "(((body->>'expiresAt')::numeric))", where: "collection = 'a2a-tasks'" },
]);

/** The shared database behind the store (src/state-db.js), or null. */
export function sharedTaskBodies(sdb) {
  if (!sdb?.stateDbEnabled?.()) return null;
  const { stateQuery, stateDbSchema, records, largeRowTimeoutMs, ensureRecordsIndexes } = sdb;
  const table = () => `${stateDbSchema()}.records`;
  return {
    get: (id) => records.get(COLLECTION, id),
    async put(rec) {
      const body = JSON.stringify(rec);
      await stateQuery(
        `INSERT INTO ${table()} (collection, id, body) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
        [COLLECTION, rec.id, body], { idempotent: true, timeoutMs: largeRowTimeoutMs(Buffer.byteLength(body)) },
      );
    },
    /** Deletes the row only in the state this process knew: another replica may
     *  have run and paid the task since. */
    async del(id, state) {
      await stateQuery(`DELETE FROM ${table()} WHERE collection = $1 AND id = $2 AND body->>'state' = $3`, [COLLECTION, id, state], { idempotent: true });
    },
    /** One caller wins a transition out of `from`, whichever replica asks. */
    async move(id, from, patch, drop) {
      const r = await stateQuery(
        `UPDATE ${table()} t SET body = (t.body - $5::text) || $4::jsonb, updated_at = now()
         FROM (SELECT id, body FROM ${table()} WHERE collection = $1 AND id = $2 FOR UPDATE) old
         WHERE t.collection = $1 AND t.id = old.id AND old.body->>'state' = $3
         RETURNING old.body AS was`,
        [COLLECTION, id, from, JSON.stringify(patch), drop],
      );
      return r.rows[0]?.was ?? null;
    },
    async list(contextId, limit) {
      const p = prefixOf(contextId);
      const r = await stateQuery(`SELECT body - 'artifacts' AS body FROM ${table()} WHERE collection = $1 AND id >= $2 AND id < $3 ORDER BY updated_at DESC LIMIT $4`, [COLLECTION, p, `${p}g`, limit]);
      return r.rows.map((x) => x.body);
    },
    /** The records of these contexts that one of these messages made. */
    async sentAs(contextIds, names) {
      const ps = contextIds.map(prefixOf);
      const r = await stateQuery(
        `SELECT t.body - 'artifacts' AS body FROM unnest($2::text[], $3::text[]) AS c(lo, hi)
         JOIN ${table()} t ON t.collection = $1 AND t.id >= c.lo AND t.id < c.hi
         WHERE t.body->'sentAs' ?| $4::text[] ORDER BY t.updated_at DESC LIMIT 20`,
        [COLLECTION, ps, ps.map((p) => `${p}g`), names]);
      return r.rows.map((x) => x.body);
    },
    async sweep() {
      await stateQuery(A2A_SWEEP_SQL(table()), [Date.now()], { idempotent: true });
    },
    /** Builds the sweep's index when it is missing. The sweep is right without it, and slower. */
    async ensureIndexes(opts) { return ensureRecordsIndexes ? ensureRecordsIndexes("a2a-indexes", A2A_INDEXES, opts) : null; },
  };
}

/** No room: `reason` "paid" (the caller's own paid results, kept for the time
 *  promised, fill its share), "caller" (its calls are still running) or
 *  "server". `retryAfter`: for "paid", the seconds until enough of them expire. */
export class StoreBusy extends Error {
  constructor(reason, retryAfter = 10) { super(reason); this.reason = reason; this.retryAfter = retryAfter; }
}

const PAYING_BYTES = MB; // what a paying run holds of the byte caps until its answer comes
// A paid task is kept its whole time, so it is counted apart from the unpaid
// ones, with room no buyer paying call after call reaches in that time.
const PAID_PER_TASK = 40; // paid tasks held for each unpaid one
const FAIR_SHARE = 8; // once half the paid room is taken, one caller adds to it only up to an eighth, and the last eighth is for callers that hold nothing
const DB_BYTES = 4; // times the byte cap, where a database and not this process holds the results

export function createA2aStore({
  shared = null, now = () => Date.now(), ttlMs = A2A_TASK_MINUTES * 60_000,
  maxTasks = intEnv("A2A_MAX_TASKS", 500), maxBytes = intEnv("A2A_MAX_TASKS_MB", 128) * MB,
  callerTasks = Math.max(1, Math.floor(maxTasks / 10)), callerBytes = Math.floor(maxBytes / 4),
  paidTasks = maxTasks * PAID_PER_TASK, callerPaidTasks = Math.max(1, Math.floor(paidTasks / 4)),
  allBytes = shared ? maxBytes * DB_BYTES : maxBytes, callerPaidBytes = Math.max(callerBytes, Math.floor(allBytes / 2)),
  maxTaskBytes = A2A_KEPT_ANSWER_MB * MB, log = console.warn,
} = {}) {
  maxTaskBytes = Math.min(maxTaskBytes, callerBytes); // a paid result always fits its caller's share
  const index = new Map(); // id -> { bytes, who, at, expiresAt, state, paid }
  const bodies = new Map(); // id -> { head, artifacts, sentAs }, for a task no database holds: its JSON as bytes, so the byte cap is the memory it takes
  const pack = ({ artifacts, ...head }) => ({ head: Buffer.from(JSON.stringify(head)), artifacts: artifacts === undefined ? null : Buffer.from(JSON.stringify(artifacts)), sentAs: head.sentAs || null });
  const sizeOf = (b) => (b ? b.head.length + (b.artifacts?.length || 0) : 0);
  let held = 0; // bytes of bodies in this process
  const keepBody = (id, b) => { held += sizeOf(b) - sizeOf(bodies.get(id)); bodies.set(id, b); };
  const dropBody = (id) => { held -= sizeOf(bodies.get(id)); bodies.delete(id); };
  const headOf = (id) => { const b = bodies.get(id); return b ? JSON.parse(b.head) : null; };
  const pinned = new Map(); // id of a waiting task a payment has arrived for -> how many messages
  let total = 0, stopped = false;
  const reserved = new Map(); // id of a task admitted or running -> { who, bytes, paid }: room held until its outcome is written

  const forget = (id) => {
    const e = index.get(id);
    if (e) { total -= e.bytes; index.delete(id); }
    dropBody(id);
  };
  const expired = (rec) => !(Number(rec?.expiresAt) > now());
  async function drop(id, state = index.get(id)?.state) {
    const inDb = shared && !bodies.has(id) && state;
    forget(id);
    if (inDb) { try { await shared.del(id, state); } catch (e) { log(`[a2a] a dropped task stays until it expires: ${e?.code || e?.name || "error"}`); } }
  }
  function sweep() {
    for (const [id, e] of index) if (e.expiresAt <= now() && !reserved.has(id) && !pinned.has(id)) forget(id);
  }
  /** What goes first when a cap is reached: a finished task nothing was charged
   *  for, then one waiting for a payment (a price somebody was told). A run in
   *  progress is never dropped, and a paid task never before its time is up. */
  const rank = (e) => (e.state === WAITING ? 1 : 0);
  const mayGo = ([id, e]) => !e.paid && e.state !== WORKING && !reserved.has(id) && !pinned.has(id);
  /** What is held apart from the task `id`: by `who` and by everyone, each
   *  { paid, unpaid } as { n, bytes }. A paying run counts as paid. */
  function usage(who, id) {
    const none = () => ({ paid: { n: 0, bytes: 0 }, unpaid: { n: 0, bytes: 0 } });
    const mine = none(), all = none();
    const add = (e) => { const k = e.paid ? "paid" : "unpaid"; for (const u of e.who === who ? [mine[k], all[k]] : [all[k]]) { u.n++; u.bytes += e.bytes; } };
    for (const [k, e] of reserved) if (k !== id) add(e);
    for (const [k, e] of index) if (k !== id && !reserved.has(k)) add(e);
    return { mine, all };
  }
  /** The ids to drop so that one more task of `who` with `bytes` fits both its
   *  own caps and the store's, or the reason there is no such room. Only unpaid
   *  tasks give way. For the store's caps the caller that holds the most of it
   *  gives way first, so a flood drops its own tasks and not a buyer's quotes. */
  function roomFor(who, id, bytes, paid) {
    const { mine, all } = usage(who, id), gone = new Set();
    // Two or three callers must not fill the store for everyone else. This never
    // turns the caller away: its run is answered in the reply, not kept
    // (src/a2a-http.js room).
    const unfair = (used, taken, more, cap) => used > 0 && ((used + more > cap / FAIR_SHARE && taken + more > cap / 2) || taken + more > cap - cap / FAIR_SHARE);
    if (paid && (unfair(mine.paid.n, all.paid.n, 1, paidTasks) || unfair(mine.paid.bytes, all.paid.bytes, bytes, allBytes))) return { reason: "server" };
    if (paid && (mine.paid.n + 1 > callerPaidTasks || mine.paid.bytes + bytes > callerPaidBytes)) return { reason: "caller" };
    const free = [...index].filter((x) => x[0] !== id && mayGo(x)).sort((a, b) => rank(a[1]) - rank(b[1]) || a[1].at - b[1].at);
    const take = (over, rows) => {
      for (const [k, e] of rows) {
        if (!over()) break;
        gone.add(k); all.unpaid.n--; all.unpaid.bytes -= e.bytes;
        if (e.who === who) { mine.unpaid.n--; mine.unpaid.bytes -= e.bytes; }
      }
      return !over();
    };
    if (!paid && !take(() => mine.unpaid.n + 1 > callerTasks || mine.unpaid.bytes + bytes > callerBytes, free.filter(([, e]) => e.who === who))) return { reason: "caller" };
    const over = () => (paid ? all.paid.n + 1 > paidTasks : all.unpaid.n + 1 > maxTasks) || all.paid.bytes + all.unpaid.bytes + bytes > allBytes;
    if (!over()) return { gone };
    if (paid && all.paid.n + 1 > paidTasks) return { reason: "server" };
    const n = new Map(), size = new Map();
    for (const e of index.values()) if (!e.paid) { n.set(e.who, (n.get(e.who) || 0) + 1); size.set(e.who, (size.get(e.who) || 0) + e.bytes); }
    const shareOf = (w) => Math.max(n.get(w) / maxTasks, size.get(w) / allBytes);
    const rest = free.filter(([k]) => !gone.has(k)).sort((a, b) => rank(a[1]) - rank(b[1]) || shareOf(b[1].who) - shareOf(a[1].who) || a[1].at - b[1].at);
    return take(over, rest) ? { gone } : { reason: "server" };
  }
  /** The seconds until enough of a caller's paid tasks have expired for one more
   *  of `bytes`, or null when it is its runs, not those, that take the room. */
  function paidWait(who, id, bytes) {
    const u = usage(who, id).mine.paid;
    const kept = [...index].filter(([k, e]) => k !== id && e.who === who && e.paid && !reserved.has(k)).map(([, e]) => e).sort((a, b) => a.expiresAt - b.expiresAt);
    for (const e of kept) {
      u.n--; u.bytes -= e.bytes;
      if (u.n + 1 <= callerPaidTasks && u.bytes + bytes <= callerPaidBytes) return Math.max(1, Math.ceil((e.expiresAt - now()) / 1000));
    }
    return null;
  }

  /** Room for the task `id` of `who`, before anything runs or a payment is
   *  presented. `paying` holds PAYING_BYTES, which most answers fit: holding the
   *  largest would let a buyer run only a few calls at once. An answer over it
   *  takes what room there is when it comes (put), and with none is sent to its
   *  caller, not kept, and owed to one that left. Returns the release. Throws StoreBusy. */
  function admit(who, { id, paying = false }) {
    sweep();
    const bytes = paying ? Math.min(maxTaskBytes, PAYING_BYTES) : 0;
    // Results the database refused are in this process, whose own cap they keep.
    if (paying && shared && held + bytes > maxBytes) throw new StoreBusy("server");
    const room = roomFor(who, id, bytes, paying);
    if (room.reason) {
      const wait = paying && room.reason === "caller" ? paidWait(who, id, bytes) : null;
      throw wait ? new StoreBusy("paid", wait) : new StoreBusy(room.reason);
    }
    for (const k of room.gone) void drop(k);
    const mine = { who, bytes, paid: paying };
    reserved.set(id, mine);
    return () => { if (reserved.get(id) === mine) reserved.delete(id); };
  }
  /** Keeps a waiting task from being dropped for room, from the moment a payment
   *  for it arrives. Answers the release. */
  function pin(id) {
    pinned.set(id, (pinned.get(id) || 0) + 1);
    return () => { const n = pinned.get(id) - 1; if (n > 0) pinned.set(id, n); else pinned.delete(id); };
  }

  const writing = new Map(); // id of a finished task the database refused -> whether a later write landed
  /** A promise of whether that later write landed, or null for a task with none under way. */
  const lateWrite = (id) => writing.get(id) || null;
  /** A finished task the database did not take is written again until it does or
   *  the task expires: its row there still says the run is working, and another
   *  replica answers from that row. A finished task never changes, so a late
   *  write cannot undo a newer one. */
  function writeLater(id) {
    const p = writeUntilTaken(id).finally(() => { if (writing.get(id) === p) writing.delete(id); });
    writing.set(id, p);
  }
  async function writeUntilTaken(id) {
    const body = bodies.get(id);
    for (let i = 0; bodies.get(id) === body; i++) {
      await new Promise((r) => { setTimeout(r, Math.min(60_000, 1000 * 2 ** i)).unref?.(); });
      if (stopped || bodies.get(id) !== body) return false;
      const rec = { ...JSON.parse(body.head), ...(body.artifacts ? { artifacts: JSON.parse(body.artifacts) } : {}) };
      if (expired(rec)) return false;
      try { await shared.put(rec); if (bodies.get(id) === body) dropBody(id); return true; } catch { /* tried again, less often */ }
    }
    return false;
  }

  /** Writes a task. A result over the kept size is not kept: the record then
   *  says so and `kept` is false; so is one with no room left for it, of which
   *  nothing at all is written when the store is full. Never throws: a run that finished is answered whether
   *  or not its record could be written. `paid`: a charge is confirmed. */
  async function put(rec, { who = "-", paid = false } = {}) {
    let bytes = Buffer.byteLength(JSON.stringify(rec));
    let kept = true;
    if (bytes > maxTaskBytes) {
      rec = { ...rec, artifacts: undefined, notKept: true };
      bytes = Buffer.byteLength(JSON.stringify(rec)); kept = false;
    }
    const was = index.get(rec.id), asPaid = paid || was?.paid === true;
    if (!reserved.has(rec.id) || reserved.get(rec.id).bytes < bytes) {
      const room = roomFor(who, rec.id, bytes, asPaid);
      if (room.gone) for (const k of room.gone) void drop(k);
      else {
        // Its words are kept without the result, or nothing at all where even those have no room.
        rec = { ...rec, artifacts: undefined, notKept: true };
        bytes = Buffer.byteLength(JSON.stringify(rec)); kept = false;
        const small = reserved.has(rec.id) || index.has(rec.id) ? { gone: [] } : roomFor(who, rec.id, bytes, asPaid);
        if (!small.gone) return false;
        for (const k of small.gone) void drop(k);
      }
    }
    if (was) total -= was.bytes;
    index.set(rec.id, { bytes, who, at: was?.at ?? now(), expiresAt: rec.expiresAt, state: rec.state, paid: asPaid });
    total += bytes;
    if (shared) {
      try { await shared.put(rec); dropBody(rec.id); return kept; } catch (e) {
        const body = pack(rec);
        if (held - sizeOf(bodies.get(rec.id)) + sizeOf(body) > maxBytes) { forget(rec.id); return false; }
        // Kept here instead: this process still answers for it.
        log(`[a2a] the database did not keep a task; this process holds it: ${e?.code || e?.name || "error"}`);
        keepBody(rec.id, body);
        if (rec.state !== WAITING && rec.state !== WORKING) writeLater(rec.id);
        return kept;
      }
    }
    keepBody(rec.id, pack(rec));
    return kept;
  }

  async function get(id) {
    if (typeof id !== "string" || !ID_RE.test(id)) return null;
    let rec = headOf(id);
    if (rec && bodies.get(id).artifacts) rec.artifacts = JSON.parse(bodies.get(id).artifacts);
    if (!rec && shared) rec = await shared.get(id);
    if (!rec) return null;
    if (expired(rec)) { void drop(id, rec.state); return null; }
    return rec;
  }

  /** Moves a waiting task on, once: the record as it was for the one caller
   *  that wins, null for every other. The kept input leaves the record. */
  async function leaveWaiting(id, patch) {
    const local = headOf(id);
    let was = null;
    if (local) {
      if (local.state !== WAITING) return null;
      was = local;
      const { input: _input, ...rest } = local;
      keepBody(id, pack({ ...rest, ...patch }));
    } else if (shared) was = await shared.move(id, WAITING, patch, "input");
    if (!was) return null;
    const e = index.get(id);
    if (e) { e.state = patch.state; e.expiresAt = patch.expiresAt ?? e.expiresAt; }
    return was;
  }

  async function list(contextId, { limit = 1000 } = {}) {
    if (!listableContext(contextId)) return [];
    const p = prefixOf(contextId);
    const seen = new Map();
    for (const id of bodies.keys()) if (id.startsWith(p)) seen.set(id, headOf(id));
    if (shared) for (const rec of await shared.list(contextId, limit)) if (!seen.has(rec.id)) seen.set(rec.id, rec);
    return [...seen.values()].filter((r) => !expired(r));
  }

  /** The records under these contexts that a message of one of these names made
   *  (their `sentAs`), without their results, the newest first. */
  async function sentAs(contextIds, names) {
    const ps = contextIds.map(prefixOf), here = [];
    for (const [id, b] of bodies) if (b.sentAs?.some((k) => names.includes(k)) && ps.some((p) => id.startsWith(p))) here.push(headOf(id));
    const there = shared ? (await shared.sentAs(contextIds, names)).filter((r) => !bodies.has(r.id)) : [];
    return [...here, ...there].filter((r) => !expired(r)).sort((a, b) => b.at - a.at);
  }

  // Runs with the switch off too, so the last tasks of a server that turned
  // the endpoint off still leave the database.
  // The index is built in the background with the first sweep, minutes after the
  // boot, and tried again at each one until the build went through or it was there.
  let indexed = !shared?.ensureIndexes;
  const sweepShared = async () => {
    if (!indexed) {
      try { indexed = (await shared.ensureIndexes({ log })).ran === true; } catch (e) { log(`[a2a] index build failed (the sweep runs without it): ${String(e?.message || e).slice(0, 160)}`); }
    }
    await shared.sweep();
  };
  const timer = setInterval(() => { sweep(); if (shared) sweepShared().catch(() => {}); }, SWEEP_MS);
  timer.unref?.();
  return { admit, pin, put, get, leaveWaiting, list, sentAs, lateWrite, drop, ttlMs, sweep, sweepShared, figures: () => ({ tasks: index.size, bytes: total, bodies: bodies.size, held, reserved: reserved.size }), stop: () => { stopped = true; clearInterval(timer); } };
}
