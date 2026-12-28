// The demand board's caller code: what separate callers are counted by, never
// the address and nothing that leads back to it. A code is HMAC(day key,
// address). The day key is random, new for each UTC day, shared by our servers
// and kept across a restart, and deleted for good once its day is over; from
// then on no one, ourselves included, can make that day's codes again.
//
// WHERE THE KEY IS. With the state database: a table of its own per day
// (UNLOGGED, so it is in no write-ahead log) in a schema of its own, which the
// nightly backup and the exports never read (both read the state schema
// alone). The database makes the key, so it is in no statement either.
// Dropping the table deletes its file. Without the database: a private file
// beside the board's, which src/backup.js leaves out.
//
// WHEN IT GOES. DAY_KEY_GRACE_MS after the day ends (for a server whose clock
// is a little behind), on the next tick, so within DAY_KEY_GONE_MINUTES of the
// day's end, which /privacy states; a server that is down then does it as it
// starts. The next day's key is read DAY_KEY_LEAD_MS early so no request at
// midnight goes without one.
//
// A key that cannot be read means no code (null). There is no other key.
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { privateReadFile, privateWriteAtomic } from "./private-file.js";
import { stateDbEnabled, stateDbSchema, stateQuery } from "./state-db.js";

export const DAY_KEY_FILE = "wish-day-key.json";
export const DAY_KEY_GRACE_MS = 5 * 60_000;
export const DAY_KEY_LEAD_MS = 5 * 60_000;
export const DAY_KEY_TICK_MS = 60_000;
/** The most minutes after a day ends that its key can still exist while a server runs. */
export const DAY_KEY_GONE_MINUTES = 10;
/** A code this module made (16 hex). The earlier ones, made with a permanent key, had 12. */
export const isOldCode = (c) => typeof c === "string" && /^[0-9a-f]{12}$/.test(c);
export const randomCode = () => randomBytes(8).toString("hex");

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
const KEY_RE = /^[0-9a-f]{64}$/;
let keys = new Map(); // day -> key
let file = null;
const schema = () => `${stateDbSchema()}_day`;
const wanted = (now) => [...new Set([dayOf(now - DAY_KEY_GRACE_MS), dayOf(now), dayOf(now + DAY_KEY_LEAD_MS)])];

function readFileKeys() {
  try { return Object.entries(JSON.parse(privateReadFile(file))).filter(([d, k]) => /^\d{8}$/.test(d) && KEY_RE.test(k)); } catch { return []; }
}
/** Make the file hold exactly the keys of the days wanted now; a day over is gone from it and from memory. */
function tickFile(now) {
  const want = wanted(now), held = readFileKeys();
  const next = new Map(held.filter(([d]) => want.includes(d)));
  for (const d of want) if (!next.has(d) && d >= dayOf(now)) next.set(d, keys.get(d) || randomBytes(32).toString("hex"));
  keys = next;
  if (held.length === next.size && held.every(([d, k]) => next.get(d) === k)) return;
  try { privateWriteAtomic(file, JSON.stringify(Object.fromEntries(next))); }
  catch { try { if (existsSync(file)) unlinkSync(file); } catch { /* no volume: the key is in memory alone */ } }
}
async function tickDb(now) {
  const s = schema(), want = wanted(now);
  for (const d of keys.keys()) if (!want.includes(d)) keys.delete(d);
  await stateQuery(`CREATE SCHEMA IF NOT EXISTS ${s}`);
  const there = (await stateQuery("SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [s])).rows.map((r) => String(r.table_name)).filter((t) => /^k_\d{8}$/.test(t));
  // Days over first: what may not be kept goes even when nothing new can be made.
  for (const t of there) if (t.slice(2) < want[0]) await stateQuery(`DROP TABLE IF EXISTS ${s}.${t}`);
  for (const d of want) {
    if (keys.has(d) || (d < dayOf(now) && !there.includes(`k_${d}`))) continue;
    const t = `${s}.k_${d}`;
    if (!there.includes(`k_${d}`)) await stateQuery(`CREATE UNLOGGED TABLE IF NOT EXISTS ${t} (one BOOLEAN PRIMARY KEY DEFAULT true CHECK (one), key TEXT NOT NULL)`);
    // Two servers can meet here: the first row stands, and both read it.
    await stateQuery(`INSERT INTO ${t} (key) VALUES (replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')) ON CONFLICT DO NOTHING`);
    const k = (await stateQuery(`SELECT key FROM ${t}`)).rows[0]?.key;
    if (KEY_RE.test(String(k))) keys.set(d, k);
  }
}
let running = null, lastSaid = "", askedAt = 0;
/** Read the keys wanted now and delete those of days that are over. Never throws; true when today's key is held. */
export function tickDayKeys(now = Date.now()) {
  if (!stateDbEnabled()) { if (file) tickFile(now); return Promise.resolve(keys.has(dayOf(now))); }
  running ||= (async () => {
    // A second try covers two servers making the same table at once.
    for (let i = 0; i < 2; i++) {
      try { await tickDb(now); lastSaid = ""; break; }
      catch (e) {
        const kind = String(e?.code || e?.name || "error").slice(0, 40);
        if (i && kind !== lastSaid) { lastSaid = kind; console.warn(`[wish] the day's caller key was not read (${kind}); requests are kept without a caller code until it is`); }
      }
    }
    return keys.has(dayOf(now));
  })().finally(() => { running = null; });
  return running;
}
/** Use the file beside `wishFile` when there is no state database. */
export function useDayKeyFile(wishFile) {
  const next = wishFile.replace(/[^/\\]*$/, "") + DAY_KEY_FILE;
  if (next !== file) { file = next; keys = new Map(); }
}
/** Test-only: forget the keys in memory, as a restart does. */
export function __forgetDayKeysForTest() { keys = new Map(); }
/** The caller code of an address on the day of `ts`, or null when that day's key is not held. */
export function callerCode(ip, ts = Date.now()) {
  const now = Date.now(), day = dayOf(ts);
  // Held in memory past its day until the next tick, and never used then.
  if (!wanted(now).includes(day)) return null;
  if (!keys.has(day)) {
    if (!stateDbEnabled()) { if (file) tickFile(now); }
    else if (Math.abs(now - askedAt) > 5_000) { askedAt = now; void tickDayKeys(now); }
  }
  const key = keys.get(day);
  return key ? createHmac("sha256", key).update(String(ip || "?")).digest("hex").slice(0, 16) : null;
}
let timer = null;
/** Keep the keys current for as long as the server runs. */
export function startDayKeys() {
  if (timer) return;
  timer = setInterval(() => void tickDayKeys(), DAY_KEY_TICK_MS);
  timer.unref?.();
  void tickDayKeys();
}
