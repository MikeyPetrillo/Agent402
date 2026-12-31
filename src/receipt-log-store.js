// The receipt log's store: which receipt hash belongs to which UTC day, and
// each day's root and where it was published (src/receipt-log.js).
//
// A leaf row is a receipt's hash and its day, nothing else: no payer, no
// route, no price, no time. The receipt itself is never kept here.
//
// A day row also holds the day's key (32 random bytes, made with the row):
// the tree's places and fill values come from it (src/receipt-log-tree.js).
// It is read only by dayKey(), never by the functions that answer a day row,
// so it cannot ride along into anything public. The count stays here too.
//
// A sealed day's tree is kept as level rows (`receipt_log_levels`: day, level,
// group of places, the hashes in it), so a proof reads 22 rows and builds
// nothing. The rows of a day can be deleted (dropLevels) and made again from
// its leaves and key; nothing in them is a second source of truth.
//
// Where it lives: the state database when STATE_DATABASE_URL is set (tables
// `receipt_log_days`, `receipt_log_leaves` and `receipt_log_levels`), else a
// SQLite file (RECEIPT_LOG_DB, default agent402-receipt-log.db under the
// data root).
//
// A DAY IS FINAL BY CONSTRUCTION. A day row goes open -> closing -> sealed and
// never back. A leaf is written by one statement that reads the day row as
// open under a share lock, and the close is an update of that row, so the
// close waits for every write in flight and every write after it finds the
// day closed and writes nothing. The root is set once, by the one update that
// moves closing to sealed, and no statement in this file changes a sealed
// day's count or root or adds a leaf to it.
//
// A DAY'S HASHES ARE DELETED WITH ITS RECEIPTS. Once a sealed day is older
// than the receipts' own keeping period (RECEIPT_STORE_DAYS), its leaves and
// level rows are deleted a bounded number at a time (expireDayPass) and the
// day is marked expired. The day's row, with its root, stays.
import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { dataRoot } from "./data-root.js";
import { openPrivateDatabase } from "./private-file.js";
import { enableWal } from "./sqlite-wal.js";
import { stateDbEnabled, stateDbSchema, stateQuery, withSchemaLock } from "./state-db.js";
import { isLogDay } from "./receipt-log-tree.js";

const USE_PG = stateDbEnabled();
export const receiptLogBackend = USE_PG ? "pg" : "file";
const HEX64_RE = /^[0-9a-f]{64}$/;
const COLS = "day, status, count, root, sealed_at, levels_at, expiring_at, expired_at";
const DAY_COLUMNS = `
  day TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open',
  count BIGINT,
  root TEXT,
  sealed_at BIGINT,
  day_key TEXT,
  levels_at BIGINT,
  expiring_at BIGINT,
  expired_at BIGINT`;

const D = () => `${stateDbSchema()}.receipt_log_days`;
const L = () => `${stateDbSchema()}.receipt_log_leaves`;
const V = () => `${stateDbSchema()}.receipt_log_levels`;
let pgReady = null;
function pgTables() {
  if (!pgReady) {
    pgReady = withSchemaLock(async (c) => {
      await c.query(`CREATE TABLE IF NOT EXISTS ${D()} (${DAY_COLUMNS})`);
      await c.query(`CREATE TABLE IF NOT EXISTS ${L()} (h TEXT PRIMARY KEY, day TEXT NOT NULL)`);
      await c.query(`CREATE INDEX IF NOT EXISTS receipt_log_leaves_day_h_idx ON ${L()} (day, h COLLATE "C")`);
      for (const col of ["day_key TEXT", "levels_at BIGINT", "expiring_at BIGINT", "expired_at BIGINT"]) await c.query(`ALTER TABLE ${D()} ADD COLUMN IF NOT EXISTS ${col}`);
      await c.query(`CREATE TABLE IF NOT EXISTS ${V()} (day TEXT NOT NULL, level SMALLINT NOT NULL, chunk INTEGER NOT NULL, data BYTEA NOT NULL, PRIMARY KEY (day, level, chunk))`);
    }).catch((e) => { pgReady = null; throw e; });
  }
  return pgReady;
}
let fileDb = null;
function file() {
  if (fileDb) return fileDb;
  const db = openPrivateDatabase(Database, process.env.RECEIPT_LOG_DB || join(dataRoot(), "agent402-receipt-log.db"));
  enableWal(db);
  db.exec(`CREATE TABLE IF NOT EXISTS receipt_log_days (${DAY_COLUMNS});
CREATE TABLE IF NOT EXISTS receipt_log_leaves (h TEXT PRIMARY KEY, day TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS receipt_log_leaves_day_h_idx ON receipt_log_leaves (day, h);
CREATE TABLE IF NOT EXISTS receipt_log_levels (day TEXT NOT NULL, level INTEGER NOT NULL, chunk INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (day, level, chunk));`);
  fileDb = db;
  return db;
}
/** One statement on whichever backend: `$n` placeholders, rows and rowCount back. */
async function q(text, params = [], opts = {}) {
  if (USE_PG) { await pgTables(); return stateQuery(text.replaceAll("{D}", D()).replaceAll("{L}", L()).replaceAll("{V}", V()).replaceAll("{C}", ' COLLATE "C"'), params, opts); }
  const order = [];
  const sql = text.replaceAll("{D}", "receipt_log_days").replaceAll("{L}", "receipt_log_leaves").replaceAll("{V}", "receipt_log_levels").replaceAll("{C}", "").replace(/\$(\d+)/g, (_m, n) => { order.push(params[Number(n) - 1]); return "?"; });
  const st = file().prepare(sql);
  if (st.reader) { const rows = st.all(...order); return { rows, rowCount: rows.length }; }
  return { rows: [], rowCount: st.run(...order).changes };
}
const n = (v) => (v == null ? null : Number(v));
const fromRow = (r) => (r ? {
  day: r.day, status: r.status, count: n(r.count), root: r.root || null, sealedAt: n(r.sealed_at), levelsAt: n(r.levels_at), expiringAt: n(r.expiring_at), expiredAt: n(r.expired_at),
} : null);
const needDay = (day) => { if (!isLogDay(day)) throw new Error("not a UTC day"); return day; };

const newKey = () => randomBytes(32).toString("hex");
/** Make the day's row (open, with its key) when there is none. The first writer's key stands. */
export async function ensureDay(day) {
  await q(`INSERT INTO {D} (day, status, day_key) VALUES ($1, 'open', $2) ON CONFLICT (day) DO NOTHING`, [needDay(day), newKey()], { idempotent: true });
}
/** The day's key (32 bytes), or null when the day has no row. Never part of a day row that is answered. */
export async function dayKey(day) {
  if (!isLogDay(day)) return null;
  const k = (await q(`SELECT day_key FROM {D} WHERE day = $1`, [day])).rows[0]?.day_key;
  return typeof k === "string" && HEX64_RE.test(k) ? Buffer.from(k, "hex") : null;
}
export async function getDay(day) {
  if (!isLogDay(day)) return null;
  return fromRow((await q(`SELECT ${COLS} FROM {D} WHERE day = $1`, [day])).rows[0]);
}
/**
 * Add receipt hashes (hex) to an open day. Answers { closed }: true when the
 * day is no longer open, and then the caller adds them to a later day (a hash
 * already in any day stays where it is). Throws when the store does not answer.
 */
export async function appendLeaves(day, hexes) {
  needDay(day);
  const list = [...new Set(hexes)].filter((h) => typeof h === "string" && HEX64_RE.test(h));
  if (!list.length) return { closed: false };
  await ensureDay(day);
  if (USE_PG) {
    // The share lock on the day row is what makes a close wait for this
    // statement, and makes this statement read the row again after a close.
    await q(`INSERT INTO {L} (h, day) SELECT x.h, d.day FROM unnest($2::text[]) AS x(h) CROSS JOIN {D} d WHERE d.day = $1 AND d.status = 'open' FOR SHARE OF d ON CONFLICT (h) DO NOTHING`, [day, list], { idempotent: true });
  } else {
    const db = file();
    db.transaction(() => {
      if (db.prepare("SELECT status FROM receipt_log_days WHERE day = ?").get(day)?.status !== "open") return;
      const ins = db.prepare("INSERT OR IGNORE INTO receipt_log_leaves (h, day) VALUES (?, ?)");
      for (const h of list) ins.run(h, day);
    })();
  }
  return { closed: (await getDay(day))?.status !== "open" };
}
/** Close a day to new leaves (open -> closing). Safe to repeat; a sealed day is left alone. */
export async function closeDay(day) {
  await q(`INSERT INTO {D} (day, status, day_key) VALUES ($1, 'closing', $2) ON CONFLICT (day) DO UPDATE SET status = 'closing' WHERE {D}.status = 'open'`, [needDay(day), newKey()], { idempotent: true });
}
/** Every receipt hash (hex) of a day, ascending. For small days and tests; a build reads pages. */
export async function leavesOf(day) {
  return (await q(`SELECT h FROM {L} WHERE day = $1 ORDER BY h{C}`, [needDay(day)], { timeoutMs: 60_000 })).rows.map((r) => r.h);
}
/** One page of a day's receipt hashes (hex), ascending by their bytes, after `after` ("" for the first page). */
export async function leavesPage(day, after = "", limit = 4000) {
  return (await q(`SELECT h FROM {L} WHERE day = $1 AND h{C} > $2 ORDER BY h{C} LIMIT ${Math.min(10_000, Math.max(1, Math.floor(limit)))}`, [needDay(day), String(after)])).rows.map((r) => r.h);
}
/** Which of these receipt hashes (hex) the log holds, in any day. */
export async function leavesPresent(hexes) {
  const list = [...new Set(hexes)].filter((h) => typeof h === "string" && HEX64_RE.test(h)).slice(0, 2000);
  if (!list.length) return [];
  if (USE_PG) return (await q(`SELECT h FROM {L} WHERE h = ANY($1::text[])`, [list])).rows.map((r) => r.h);
  const st = file().prepare("SELECT 1 FROM receipt_log_leaves WHERE h = ?");
  return list.filter((h) => st.get(h));
}
/** Store rows of a built tree's levels ({ level, chunk, data }). Safe to repeat: a row already there is the same row. */
export async function putLevelChunks(day, rows) {
  needDay(day);
  if (!rows.length) return;
  if (USE_PG) { await q(`INSERT INTO {V} (day, level, chunk, data) SELECT $1, x.l, x.c, x.d FROM unnest($2::int[], $3::int[], $4::bytea[]) AS x(l, c, d) ON CONFLICT (day, level, chunk) DO NOTHING`, [day, rows.map((r) => r.level), rows.map((r) => r.chunk), rows.map((r) => r.data)], { idempotent: true }); return; }
  const db = file();
  const st = db.prepare("INSERT OR IGNORE INTO receipt_log_levels (day, level, chunk, data) VALUES (?, ?, ?, ?)");
  db.transaction(() => { for (const r of rows) st.run(day, r.level, r.chunk, r.data); })();
}
/** The stored rows a proof reads: for each { level, chunk } asked, its data when the row exists. */
export async function levelChunksOf(day, keys) {
  needDay(day);
  if (!keys.length) return [];
  if (USE_PG) return (await q(`SELECT v.level, v.chunk, v.data FROM {V} v JOIN unnest($2::int[], $3::int[]) AS x(l, c) ON v.level = x.l AND v.chunk = x.c WHERE v.day = $1`, [day, keys.map((k) => k.level), keys.map((k) => k.chunk)])).rows.map((r) => ({ level: Number(r.level), chunk: Number(r.chunk), data: r.data }));
  const st = file().prepare("SELECT level, chunk, data FROM receipt_log_levels WHERE day = ? AND level = ? AND chunk = ?");
  return keys.map((k) => st.get(day, k.level, k.chunk)).filter(Boolean);
}
/** Mark a day's level rows as all written (at `at`). */
export async function markLevels(day, at) {
  await q(`UPDATE {D} SET levels_at = $2 WHERE day = $1`, [needDay(day), at]);
}
/** The newest sealed day, or null. */
export async function lastSealedDay() {
  return (await q(`SELECT MAX(day) AS day FROM {D} WHERE status = 'sealed'`)).rows[0]?.day ?? null;
}
/**
 * Seal a closing day with its count and root. The first seal stands: the row
 * that comes back is the sealed one, whoever wrote it, and a second seal
 * changes nothing.
 */
export async function sealDay(day, { count, root, sealedAt = Date.now() }) {
  if (!Number.isSafeInteger(count) || count < 0 || !HEX64_RE.test(String(root))) throw new Error("a seal needs a count and a root");
  await q(`UPDATE {D} SET status = 'sealed', count = $2, root = $3, sealed_at = $4 WHERE day = $1 AND status = 'closing'`, [needDay(day), count, root, sealedAt]);
  return getDay(day);
}
/** The day a receipt hash was added to: { day }, or null when the log does not hold it. */
export async function dayOfLeaf(hex) {
  if (!HEX64_RE.test(String(hex))) return null;
  const r = (await q(`SELECT day FROM {L} WHERE h = $1`, [hex])).rows[0];
  return r ? { day: r.day } : null;
}
/** Sealed days, newest first: at most `limit`, before `before` when given. */
export async function listSealedDays({ limit = 90, before = null } = {}) {
  const lim = Math.min(400, Math.max(1, Math.floor(limit)));
  const rows = isLogDay(before)
    ? (await q(`SELECT ${COLS} FROM {D} WHERE status = 'sealed' AND day < $1 ORDER BY day DESC LIMIT ${lim}`, [before])).rows
    : (await q(`SELECT ${COLS} FROM {D} WHERE status = 'sealed' ORDER BY day DESC LIMIT ${lim}`)).rows;
  return rows.map(fromRow);
}
/** Days before `day` that are not sealed yet, oldest first. */
export async function unsealedBefore(day, limit = 7) {
  return (await q(`SELECT ${COLS} FROM {D} WHERE status <> 'sealed' AND day < $1 ORDER BY day ASC LIMIT ${Math.max(1, Math.floor(limit))}`, [needDay(day)])).rows.map(fromRow);
}
/** The first and last day the log holds, or nulls. */
export async function dayRange() {
  const r = (await q(`SELECT MIN(day) AS first, MAX(day) AS last FROM {D}`)).rows[0];
  return { first: r?.first ?? null, last: r?.last ?? null };
}

// ---- deleting a day's hashes once its receipts are no longer kept ----
/** Sealed days before `beforeDay` whose leaves and level rows are not all deleted yet, oldest first. */
export async function expirableDays(beforeDay, limit = 2) {
  return (await q(`SELECT day FROM {D} WHERE status = 'sealed' AND expired_at IS NULL AND day < $1 ORDER BY day ASC LIMIT ${Math.max(1, Math.floor(limit))}`, [needDay(beforeDay)])).rows.map((r) => r.day);
}
/**
 * Delete at most `maxRows` leaves and `maxRows` level rows of a sealed day.
 * The day is marked as being deleted before the first row goes; when none is
 * left it is marked expired (its row, with its root, stays).
 * Safe to repeat. Answers { leaves, levels, done }.
 */
export async function expireDayPass(day, maxRows = 20_000, now = Date.now()) {
  needDay(day);
  const lim = Math.min(100_000, Math.max(1, Math.floor(maxRows)));
  const row = await getDay(day);
  if (!row || row.status !== "sealed") return { leaves: 0, levels: 0, done: false };
  if (row.expiredAt != null) return { leaves: 0, levels: 0, done: true };
  // Marked before the first row goes: from here on a proof request for this day is answered as no longer kept,
  // whichever rows are left (src/receipt-log.js inclusionProofByHash).
  if (row.expiringAt == null) await q(`UPDATE {D} SET expiring_at = $2 WHERE day = $1 AND status = 'sealed' AND expiring_at IS NULL`, [day, now], { idempotent: true });
  const leaves = (await q(`DELETE FROM {L} WHERE h IN (SELECT h FROM {L} WHERE day = $1 LIMIT ${lim})`, [day], { idempotent: true, timeoutMs: 60_000 })).rowCount;
  const levels = (await q(`DELETE FROM {V} WHERE day = $1 AND (level, chunk) IN (SELECT level, chunk FROM {V} WHERE day = $1 LIMIT ${lim})`, [day], { idempotent: true, timeoutMs: 60_000 })).rowCount;
  const done = leaves < lim && levels < lim;
  if (done) await q(`UPDATE {D} SET expired_at = $2, levels_at = NULL WHERE day = $1 AND status = 'sealed' AND expired_at IS NULL`, [day, now], { idempotent: true });
  return { leaves, levels, done };
}
/**
 * Is any per-receipt hash or level row held? Asked while the switch is off, so
 * it makes nothing: no file and no table. `file` names another SQLite file
 * (tests).
 */
export async function receiptLogDataHeld({ file: path = null } = {}) {
  if (USE_PG && !path) {
    for (const t of [L(), V()]) {
      if (!(await stateQuery("SELECT to_regclass($1) AS t", [t], { idempotent: true })).rows[0]?.t) continue;
      if ((await stateQuery(`SELECT 1 FROM ${t} LIMIT 1`, [], { idempotent: true })).rows.length) return true;
    }
    return false;
  }
  if (!path && fileDb) return ["receipt_log_leaves", "receipt_log_levels"].some((t) => fileDb.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get() !== undefined);
  const f = path || process.env.RECEIPT_LOG_DB || join(dataRoot(), "agent402-receipt-log.db");
  if (!existsSync(f)) return false;
  const db = new Database(f, { readonly: true, fileMustExist: true });
  try {
    const has = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !== undefined && db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get() !== undefined;
    return has("receipt_log_leaves") || has("receipt_log_levels");
  } finally { db.close(); }
}
/** Tests only: close the file. */
export function __closeReceiptLogStore() { try { fileDb?.close(); } catch { /* closed */ } fileDb = null; }
