// The store behind MPP session payments (src/mpp-sessions.js): the channel
// records mppx's tempo/session method keeps (accepted vouchers, spend, what
// settled on chain) and this server's own list of open channels.
//
// A channel record is money: an accepted voucher is the only proof of what a
// buyer owes, and `spent` is the only record of what was served. So, unlike
// the replay claims in src/mppx-store.js, this store never falls back to a
// per-process map when its backend fails. Every operation either lands in the
// backend or throws, and the gate answers "nothing charged" on a throw.
//
// Backends, in the order they are chosen (sessionStoreMode):
//   - "pg": the state database (STATE_DATABASE_URL), table `records`, one row
//     per key. An update runs in one transaction under a per-key advisory
//     lock, so two replicas never interleave on a channel.
//   - "redis": REDIS_URL, one string per key with no expiry, updated by
//     compare-and-set in one script.
//   - "memory": only when MPP_SESSION_STORE=memory names it (one process, lost
//     on restart): local runs and tests.
//   - null: no durable store, and sessions are not offered.
// Values round-trip through ox's Json (it keeps bigints), the serializer
// mppx's own stores use.
import { Json } from "ox";
import { Store } from "mppx";
import { stateDbEnabled, stateDbSchema, withStateTx, stateQuery } from "./state-db.js";
import { getSharedRedisClient } from "./shared-limit.js";
import { boundedRedisClient } from "./bounded-redis.js";

export const SESSION_RECORDS = "mpp-session";
export const SESSION_OPEN_RECORDS = "mpp-session-open";
export const SESSION_HOLD_RECORDS = "mpp-session-hold";
export const SESSION_ACCEPT_RECORDS = "mpp-session-accept";
export const SESSION_SETTLEMENT_RECORDS = "mpp-session-settlement";
export const SESSION_REDIS_PREFIX = "a402-mpps:";
const KEY_MAX = 200;
const CAS_ATTEMPTS = 32;
const casPause = (attempt) => new Promise((r) => setTimeout(r, Math.floor(Math.random() * Math.min(25, 2 + attempt * 2))));

const CAS_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if ARGV[1] == '1' then
  if cur then return 0 end
elseif cur ~= ARGV[2] then
  return 0
end
if ARGV[3] == 'set' then
  redis.call('SET', KEYS[1], ARGV[4])
  if ARGV[5] ~= '' and redis.call('HSETNX', KEYS[2], ARGV[5], ARGV[6]) == 1 then redis.call('ZADD', KEYS[3], 0, ARGV[5]) end
else
  redis.call('DEL', KEYS[1])
end
return 1
`;

// One row of a list (a hash field) by compare-and-set: the note a list
// update read is the one it replaces, or the update is tried again.
const LIST_CAS_SCRIPT = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if ARGV[2] == '1' then
  if cur then return 0 end
elseif cur ~= ARGV[3] then
  return 0
end
if ARGV[4] == 'set' then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[5])
  redis.call('ZADD', KEYS[2], 0, ARGV[1])
else
  redis.call('HDEL', KEYS[1], ARGV[1])
  redis.call('ZREM', KEYS[2], ARGV[1])
end
return 1
`;

// A list's ids are also kept in a sorted set beside its hash (`<list>:ix`,
// every member at score 0, so in byte order), written in the same script as
// the hash, so a page is read by its id range: bounded by the page, never by
// the list.
//
// The index can drift from the hash when a writer that does not keep it (a
// build from before the index, still running in a deploy's overlap) adds or
// removes a field. A page read mends both kinds:
// - an indexed id whose field is gone is dropped from the index and the read
//   goes on, so a page is short only at the list's end;
// - a field the index lacks shows as unequal counts (read first, and again
//   after any dropped id: one unindexed add and one unindexed removal leave
//   the counts equal until the removed id is met, which a full walk always
//   does), and the index is rebuilt from the hash. A rebuild reads this page
//   again from its start, and tells the caller (the first value, "1"), so a
//   walk that began before it walks again from the list's start.
const LIST_ADD_SCRIPT = `
if redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2]) == 1 then redis.call('ZADD', KEYS[2], 0, ARGV[1]) end
return 1
`;
const LIST_REMOVE_SCRIPT = `
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
return 1
`;
const LIST_PAGE_SCRIPT = `
local limit = tonumber(ARGV[2])
local function rebuild()
  redis.call('DEL', KEYS[2])
  local ks = redis.call('HKEYS', KEYS[1])
  for i = 1, #ks do redis.call('ZADD', KEYS[2], 0, ks[i]) end
end
local function page()
  local out, n, dropped, from = {}, 0, 0, ARGV[1]
  while n < limit do
    local ids = redis.call('ZRANGEBYLEX', KEYS[2], from, '+', 'LIMIT', 0, limit - n)
    if #ids == 0 then break end
    for i = 1, #ids do
      local v = redis.call('HGET', KEYS[1], ids[i])
      if v then
        out[#out + 1] = ids[i]
        out[#out + 1] = v
        n = n + 1
      else
        redis.call('ZREM', KEYS[2], ids[i])
        dropped = dropped + 1
      end
    end
    from = '(' .. ids[#ids]
  end
  return out, dropped
end
local rebuilt = '0'
if redis.call('HLEN', KEYS[1]) ~= redis.call('ZCARD', KEYS[2]) then rebuild(); rebuilt = '1' end
local out, dropped = page()
if dropped > 0 and redis.call('HLEN', KEYS[1]) ~= redis.call('ZCARD', KEYS[2]) then
  rebuild()
  rebuilt = '1'
  out = page()
end
table.insert(out, 1, rebuilt)
return out
`;

// The acceptance record an update may write beside the value it sets, in the
// same atomic step (src/mpp-sessions.js): `record(previous, next)` answers
// `{ id, meta }` or null, and is asked only for a "set".
function recordOf(opts, previous, change) {
  if (!opts || typeof opts.record !== "function" || change?.op !== "set") return null;
  const r = opts.record(previous, change.value);
  return r && typeof r.id === "string" && r.id ? { id: checkKey(r.id), meta: r.meta || {} } : null;
}

/** Which backend holds session state: "pg", "redis", "memory" or null. */
export function sessionStoreMode(env = process.env) {
  const named = String(env.MPP_SESSION_STORE || "").trim().toLowerCase();
  if (named === "memory") return "memory";
  if (stateDbEnabled(env)) return "pg";
  if (env.REDIS_URL) return "redis";
  return null;
}

function checkKey(key) {
  const k = String(key ?? "");
  if (!k || k.length > KEY_MAX) throw new Error("mpp session store: key must be 1-200 characters");
  return k;
}
const replayMarker = (expires, owner) => ({ expires, ...(owner === undefined ? {} : { owner }), type: "mppx:replay" });
const isReplayMarker = (v) => v !== null && typeof v === "object" && v.type === "mppx:replay" && typeof v.expires === "number";

// tryClaim and releaseClaim in terms of update: the marker is one more value.
function claims(update) {
  return {
    async tryClaim(key, expires, owner) {
      if (!Number.isFinite(expires) || expires <= Date.now()) return false;
      return update(key, (current) => {
        if (isReplayMarker(current) && current.expires > Date.now()) return { op: "noop", result: false };
        if (current !== null && !isReplayMarker(current)) return { op: "noop", result: false };
        return { op: "set", value: replayMarker(expires, owner), result: true };
      });
    },
    async releaseClaim(key, owner) {
      await update(key, (current) => (isReplayMarker(current) && current.owner === owner ? { op: "delete", result: undefined } : { op: "noop", result: undefined }));
    },
  };
}

// A list of ids with a small JSON note each, in its own collection: the open
// channels, and the holds of calls still running.
function pgList(collection) {
  const T = () => `${stateDbSchema()}.records`;
  return {
    async add(id, meta) {
      await stateQuery(
        `INSERT INTO ${T()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING`,
        [collection, checkKey(id), JSON.stringify(meta || {})],
      );
    },
    async remove(id) {
      await stateQuery(`DELETE FROM ${T()} WHERE collection = $1 AND id = $2`, [collection, checkKey(id)]);
    },
    async get(id) {
      const r = await stateQuery(`SELECT id, body FROM ${T()} WHERE collection = $1 AND id = $2`, [collection, checkKey(id)]);
      return r.rows[0] ? { ...(r.rows[0].body || {}), channelId: r.rows[0].id, id: r.rows[0].id } : null;
    },
    // In id order, `limit` at a time, from past `after` (a page walk).
    async list({ limit = 5000, after = "" } = {}) {
      const r = await stateQuery(`SELECT id, body FROM ${T()} WHERE collection = $1 AND id > $3 ORDER BY id LIMIT $2`, [collection, limit, String(after || "")]);
      return r.rows.map((x) => ({ ...(x.body || {}), channelId: x.id, id: x.id }));
    },
    // One row's note read and changed in one transaction under the row's lock.
    async update(id, fn) {
      const key = checkKey(id);
      const out = await withStateTx(async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${collection}:${key}`]);
        // The row stays locked to the commit: a removal sent meanwhile waits, so
        // a renewal never writes back what was removed.
        const r = await c.query(`SELECT body FROM ${T()} WHERE collection = $1 AND id = $2 FOR UPDATE`, [collection, key]);
        let change;
        try { change = fn(r.rows[0] ? { ...(r.rows[0].body || {}) } : null); } catch (e) { return { threw: e }; }
        if (change?.op === "set") {
          await c.query(
            `INSERT INTO ${T()} (collection, id, body) VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
            [collection, key, JSON.stringify(change.value || {})],
          );
        } else if (change?.op === "delete") {
          await c.query(`DELETE FROM ${T()} WHERE collection = $1 AND id = $2`, [collection, key]);
        }
        return { result: change?.result };
      });
      if (out.threw) throw out.threw;
      return out.result;
    },
  };
}

function pgStore() {
  const T = () => `${stateDbSchema()}.records`;
  const read = (row) => (row ? Json.parse(row.body.j) : null);
  async function update(key, fn, opts) {
    const id = checkKey(key);
    // A refusal the update function throws (a voucher that adds nothing, a
    // closed channel) is not a database failure: the transaction ends clean
    // and the refusal is thrown after it.
    const out = await withStateTx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${SESSION_RECORDS}:${id}`]);
      const r = await c.query(`SELECT body FROM ${T()} WHERE collection = $1 AND id = $2 FOR UPDATE`, [SESSION_RECORDS, id]);
      let change, record;
      const previous = read(r.rows[0]);
      try { change = fn(previous); record = recordOf(opts, previous, change); } catch (e) { return { threw: e }; }
      if (change.op === "set") {
        await c.query(
          `INSERT INTO ${T()} (collection, id, body) VALUES ($1, $2, $3::jsonb)
           ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
          [SESSION_RECORDS, id, JSON.stringify({ j: Json.stringify(change.value) })],
        );
        if (record) {
          await c.query(
            `INSERT INTO ${T()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING`,
            [SESSION_ACCEPT_RECORDS, record.id, JSON.stringify(record.meta)],
          );
        }
      } else if (change.op === "delete") {
        await c.query(`DELETE FROM ${T()} WHERE collection = $1 AND id = $2`, [SESSION_RECORDS, id]);
      }
      return { result: change.result };
    });
    if (out.threw) throw out.threw;
    return out.result;
  }
  return {
    mode: "pg",
    async get(key) {
      const r = await stateQuery(`SELECT body FROM ${T()} WHERE collection = $1 AND id = $2`, [SESSION_RECORDS, checkKey(key)]);
      return read(r.rows[0]);
    },
    async put(key, value) {
      await stateQuery(
        `INSERT INTO ${T()} (collection, id, body) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
        [SESSION_RECORDS, checkKey(key), JSON.stringify({ j: Json.stringify(value) })],
      );
    },
    async delete(key) {
      await stateQuery(`DELETE FROM ${T()} WHERE collection = $1 AND id = $2`, [SESSION_RECORDS, checkKey(key)]);
    },
    update,
    ...claims(update),
    open: pgList(SESSION_OPEN_RECORDS),
    holds: pgList(SESSION_HOLD_RECORDS),
    accepts: pgList(SESSION_ACCEPT_RECORDS),
    settlements: pgList(SESSION_SETTLEMENT_RECORDS),
  };
}

function redisStore({ getClient = getSharedRedisClient, prefix = SESSION_REDIS_PREFIX } = {}) {
  const k = (key) => `${prefix}k:${checkKey(key)}`;
  const redisList = (name) => ({
    async add(id, meta) { await (await redis()).eval(LIST_ADD_SCRIPT, { keys: [name, `${name}:ix`], arguments: [checkKey(id), JSON.stringify(meta || {})] }); },
    async remove(id) { await (await redis()).eval(LIST_REMOVE_SCRIPT, { keys: [name, `${name}:ix`], arguments: [checkKey(id)] }); },
    async get(id) {
      const raw = await (await redis()).hGet(name, checkKey(id));
      if (raw == null) return null;
      let meta = {};
      try { meta = JSON.parse(raw) || {}; } catch { meta = {}; }
      return { ...meta, channelId: id, id };
    },
    // In id order, `limit` at a time, from past `after` (a page walk).
    async list({ limit = 5000, after = "" } = {}) {
      const from = String(after || "");
      const flat = await (await redis()).eval(LIST_PAGE_SCRIPT, { keys: [name, `${name}:ix`], arguments: [from ? `(${from}` : "-", String(Math.max(1, Math.floor(Number(limit) || 1)))] });
      const rows = Array.isArray(flat) ? flat : [];
      // Every id the script answers has its field (an id without one left
      // the index there), so the page is short only at the list's end.
      const out = [];
      for (let i = 1; i + 1 < rows.length; i += 2) {
        const id = String(rows[i]);
        let meta = {};
        try { meta = JSON.parse(rows[i + 1]) || {}; } catch { meta = {}; }
        out.push({ ...meta, channelId: id, id });
      }
      if (String(rows[0]) === "1") Object.defineProperty(out, "reindexed", { value: true });
      return out;
    },
    // One row's note read and changed by compare-and-set on the field.
    async update(id, fn) {
      const field = checkKey(id);
      const c = await redis();
      for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
        const raw = await c.hGet(name, field);
        let meta = null;
        if (raw != null) { try { meta = JSON.parse(raw) || {}; } catch { meta = {}; } }
        const change = fn(meta);
        if (!change || change.op === "noop") return change?.result;
        const applied = await c.eval(LIST_CAS_SCRIPT, {
          keys: [name, `${name}:ix`],
          arguments: [field, raw == null ? "1" : "0", raw == null ? "" : raw, change.op === "set" ? "set" : "delete", change.op === "set" ? JSON.stringify(change.value || {}) : ""],
        });
        if (Number(applied) === 1) return change.result;
        await casPause(attempt);
      }
      throw new Error(`mpp session store: list update lost ${CAS_ATTEMPTS} races in a row`);
    },
  });
  async function redis() {
    const c = boundedRedisClient(await getClient());
    if (!c) throw new Error("mpp session store: redis is not reachable");
    return c;
  }
  async function update(key, fn, opts) {
    const c = await redis();
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const raw = await c.get(k(key));
      const previous = raw == null ? null : Json.parse(raw);
      const change = fn(previous);
      if (change.op === "noop") return change.result;
      const record = recordOf(opts, previous, change);
      const applied = await c.eval(CAS_SCRIPT, {
        keys: [k(key), `${prefix}accepts`, `${prefix}accepts:ix`],
        arguments: [raw == null ? "1" : "0", raw == null ? "" : raw, change.op === "set" ? "set" : "delete", change.op === "set" ? Json.stringify(change.value) : "", record ? record.id : "", record ? JSON.stringify(record.meta) : ""],
      });
      if (Number(applied) === 1) return change.result;
      await casPause(attempt);
    }
    throw new Error(`mpp session store: update lost ${CAS_ATTEMPTS} races in a row`);
  }
  return {
    mode: "redis",
    async get(key) { const raw = await (await redis()).get(k(key)); return raw == null ? null : Json.parse(raw); },
    async put(key, value) { await (await redis()).set(k(key), Json.stringify(value)); },
    async delete(key) { await (await redis()).del(k(key)); },
    update,
    ...claims(update),
    open: redisList(`${prefix}open`),
    holds: redisList(`${prefix}holds`),
    accepts: redisList(`${prefix}accepts`),
    settlements: redisList(`${prefix}settlements`),
  };
}

function memoryStore() {
  const inner = Store.memory();
  const memoryList = () => {
    const m = new Map();
    return {
      async add(id, meta) { if (!m.has(checkKey(id))) m.set(id, { ...(meta || {}) }); },
      async remove(id) { m.delete(id); },
      async get(id) { return m.has(id) ? { ...m.get(id), channelId: id, id } : null; },
      // In id order, `limit` at a time, from past `after` (a page walk).
      async list({ limit = 5000, after = "" } = {}) {
        const from = String(after || "");
        return [...m].filter(([id]) => id > from).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).slice(0, limit).map(([id, meta]) => ({ ...meta, channelId: id, id }));
      },
      // One process: the read and the change happen in one turn.
      async update(id, fn) {
        const key = checkKey(id);
        const change = fn(m.has(key) ? { ...m.get(key) } : null);
        if (change?.op === "set") m.set(key, { ...(change.value || {}) });
        else if (change?.op === "delete") m.delete(key);
        return change?.result;
      },
    };
  };
  const accepts = memoryList();
  return {
    mode: "memory",
    get: async (key) => inner.get(checkKey(key)),
    put: async (key, value) => inner.put(checkKey(key), value),
    delete: async (key) => inner.delete(checkKey(key)),
    // One process: the record is written in the same turn the value is set.
    update: async (key, fn, opts) => {
      let record = null;
      const out = await inner.update(checkKey(key), (previous) => {
        const change = fn(previous);
        record = recordOf(opts, previous, change);
        return change;
      });
      if (record) await accepts.add(record.id, record.meta);
      return out;
    },
    ...claims(async (key, fn) => inner.update(checkKey(key), fn)),
    open: memoryList(),
    holds: memoryList(),
    accepts,
    settlements: memoryList(),
  };
}

/**
 * The session store for `mode` (default: sessionStoreMode()), or null when no
 * backend is configured. An mppx Store.AtomicStore (get, put, delete, update,
 * tryClaim, releaseClaim) plus two lists: `open`, the channels this server
 * still supervises (`add` before a channel's first charge, `remove` once it
 * closed), and `holds`, the calls whose price is held and whose answer has
 * not ended (`add` at the hold, `remove` once the call is kept, given back or
 * booked; one a restart left behind is given back by the sweep). Each list
 * also has `update(id, fn)`: `fn(note | null)` answers `{ op: "set", value,
 * result }`, `{ op: "delete", result }` or `{ op: "noop", result }`, applied
 * atomically to that one row across replicas (a hold's lease is renewed,
 * reclaimed and decided this way). A third,
 * `accepts`, is written only by `update(key, fn, { record })`, in the same
 * atomic step as the value it sets: the per-voucher acceptance record of
 * src/mpp-sessions.js, so a voucher accepted whose acknowledgement never
 * reached the gate is still on the books. A fourth, `settlements`, keeps
 * each settlement transaction this server made or saw land for a channel
 * (keyed by its hash): the daily MPP reconcile reads it against the chain.
 */
export function createSessionStore({ mode = sessionStoreMode(), getClient, prefix } = {}) {
  if (mode === "pg") return pgStore();
  if (mode === "redis") return redisStore({ getClient, prefix });
  if (mode === "memory") return memoryStore();
  return null;
}
