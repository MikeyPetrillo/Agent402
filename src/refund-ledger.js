// The refund ledger: every buyer who paid and did not get their answer, until
// they are made whole.
//
// Settlement ordering makes charged-but-failed RARE - a >=400 cancels
// settlement, so the buyer normally keeps their money - but rare is not never:
// a settle receipt with success:true on a response that then went out non-200
// means USDC moved and nothing was delivered. Today that moment is an odometer
// (stats.js charged_failures) and a PostHog event; neither can drive a refund,
// because the odometer keeps only slug/status/ts and events are not a ledger.
//
// This table records the debt itself: who is owed, how much, on which chain,
// with the settle transaction as evidence, and whether it has been repaid.
// The refund EXECUTOR (scripts/refund-run.js, a dispatch-only workflow with
// its own keys and caps) reads this via the operator endpoint - the server
// never holds a spending key and never sends money.
//
// Design rules:
//   * IDEMPOTENT on evidence: one settle tx = one debt, however many times the
//     detection path fires. Without a tx (some rails omit it), the fallback
//     identity is payer+slug+minute+request (fallbackEvidence): one request is
//     one debt, and two requests in one minute are two.
//   * synthetic (canary/heartbeat) rows are recorded but FLAGGED - the ledger
//     must reflect reality, and the executor skips them by default because
//     refunding our own burner is churn, not justice.
//   * append + status only; rows are never deleted. paid/void need a note or
//     tx so the ledger stays auditable.
//   * never throws into the serving path - recording a debt must not break
//     the response that just failed.
//
// Where it lives. Without a state database (STATE_DATABASE_URL unset) the
// table is the SQLite file on the volume and every export is synchronous, as
// it always was. With one, the table is in Postgres and the SQLite handle
// below is an in-memory MIRROR of it: the readers (listRefunds, refundTotals,
// refundAlarmStatus, refundsCreatedBetween, refundsForPayer, refundByEvidence)
// stay synchronous and read the mirror; every WRITE is one Postgres statement
// with RETURNING, lands in call order, is written into the mirror when it
// lands, and the function returns a Promise of the same verdict it returns
// synchronously in file mode. A status transition is decided by Postgres
// alone (UPDATE ... WHERE status = ... RETURNING), so two containers can never
// both claim one row. The mirror pulls other containers' writes every
// REFRESH_MS. The file is imported once (agent402-refunds.db in the imports
// table) at the first boot with the database on, and while its directory is
// there every landed write is also written into it (write-through), so a
// rollback to the file-only build reads a current ledger; at every boot while
// the file exists its rows are reconciled into the table per row
// (reconcileFile: insert-if-absent by evidence, forward-only status). A debt
// Postgres refuses is kept in a local dead-letter and replayed.
import { dataRoot } from "./data-root.js";
import Database from "better-sqlite3";
import { openPrivateDatabase } from "./private-file.js";
import { randomUUID, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { withSchemaLock, stateDbEnabled, stateDbSchema, stateQuery, importOnce, trackStoreReady } from "./state-db.js";
import { PG_NOW_MS, REFRESH_MS, REFRESH_MARGIN_MS, NEWER_FILE_GRACE_MS, ledgerFileMtime, sqliteFileRows, serialQueue, insertRows, syncIdSequence, everyMs, makeWarnOnce, pgNowMs, noNul, cleanRow, createDeadLetter, isRowError, createLedgerWriter } from "./ledger-mirror.js";
import { retryingLoad } from "./store-retry.js";
import { registerSqliteStore } from "./memory-stores.js";
import { enableWal } from "./sqlite-wal.js";
import { dormancyStart, forgetUnclaimedReportWord } from "./refund-dormancy.js";
import { OWED_REFUND_OVERDUE_DAYS } from "./refunds-owed-word.js";
import { lightningClaimBy, LIGHTNING_CLAIM_DAYS } from "./lightning-claim-window.js";
import { LARGE_CRAWL_UNREAD, CRAWL_LARGE_SLUG, CRAWL_REMAINDER_SUFFIX, CRAWL_UNREAD_SUFFIX, UNREAD_SHARE_CLASSES, isUnreadShareSlug, crawlRemainderBaseOf, crawlUnreadBaseOf } from "./tools/crawl-large-price.js";
// The slugs whose debts land by the large crawl's rule (one row a settlement
// beside its unread share), as SQL: a fixed list of literal slugs.
const UNREAD_SHARE_SQL = `slug IN (${Object.keys(UNREAD_SHARE_CLASSES).map((k) => `'${k.replace(/[^a-z0-9-]/g, "")}'`).join(", ")})`;

const HAS_DATA_DIR = existsSync("/data");
const DATA_DIR = process.env.REFUND_DB_DIR || dataRoot();
const DB_FILE = join(DATA_DIR, "agent402-refunds.db");
const IMPORT_NAME = "agent402-refunds.db";
const USE_PG = stateDbEnabled();
/** "pg" when the ledger lives in the state database, "file" when it is the SQLite file. */
export const refundLedgerBackend = USE_PG ? "pg" : "file";
const db = openPrivateDatabase(Database, USE_PG ? ":memory:" : DB_FILE);
if (!USE_PG) enableWal(db);
// Write-through (database mode): while the volume is still mounted, every
// landed write is also applied to the file, so a rollback to the previous
// build reads a current ledger. Best effort, never the verdict, logged once.
const fileDb = USE_PG && existsSync(DATA_DIR) ? (() => { try { const f = openPrivateDatabase(Database, DB_FILE); enableWal(f); return f; } catch { return null; } })() : null;

for (const h of [db, fileDb]) if (h) h.exec(`
  CREATE TABLE IF NOT EXISTS refunds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    evidence TEXT NOT NULL UNIQUE,      -- settle tx, or payer|slug|minute fallback
    slug TEXT NOT NULL,
    network TEXT,                       -- CAIP-2 as settled
    payer TEXT,                         -- verified payer address (case preserved!)
    priceUsd REAL NOT NULL DEFAULT 0,
    httpStatus INTEGER,
    synthetic INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'owed',-- owed | sending | paid | void | blocked | remitted
    paidTx TEXT,
    note TEXT,
    createdAt INTEGER NOT NULL,
    resolvedAt INTEGER
  );
  CREATE INDEX IF NOT EXISTS refunds_status ON refunds (status);
  CREATE INDEX IF NOT EXISTS refunds_created ON refunds (createdAt);
`);
// Additive column (2026-09-24): which payment wire carried the charge
// ("x402", "mpp", "mpp-tempo", "mpp-stripe"). The MPP reconciliation job
// (src/mpp-reconcile.js) counts paid-but-failed MPP calls from it; a NULL is
// a row recorded before the column existed.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE refunds ADD COLUMN wire TEXT"); } catch { /* exists */ } }
// Additive column: on a disconnect debt (http 499), why the run was not
// forgiven - the forgiveness ticket's denial reason ("payer budget", "ip
// budget", "global budget", "lasting effect", ...), "settled in flight" when a
// granted ticket lost the race to a settle already under way, "no ticket" when
// none was reserved. The refund planner holds the budget denials for review
// (scripts/refund-run.js). NULL on every other debt and on rows written before
// the column existed.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE refunds ADD COLUMN hangupReason TEXT"); } catch { /* exists */ } }
// Additive column (2026-10-06): when a row was claimed for sending, so the
// refund alarm can tell a run in progress (seconds) from a row stuck mid-send.
// NULL on a sending row means it was claimed before the column existed:
// treated as stuck.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE refunds ADD COLUMN claimedAt INTEGER"); } catch { /* exists */ } }
// Additive column (2026-12-10): the last moment the buyer may claim an owed
// Lightning refund (network "lightning": a payment names no payer, so the
// buyer claims it with an invoice, src/lightning-refunds.js), recorded when
// the debt is booked: LIGHTNING_CLAIM_DAYS after it. Past it, a row nobody
// claimed moves to `unclaimed` (markRefundUnclaimed): still owed on our books
// and reported as unclaimed property, never kept. NULL on every other row.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE refunds ADD COLUMN claimBy INTEGER"); } catch { /* exists */ } }

const insertOwed = db.prepare(`
  INSERT OR IGNORE INTO refunds (evidence, slug, network, payer, priceUsd, httpStatus, synthetic, createdAt, wire, hangupReason, note, claimBy)
  VALUES (@evidence, @slug, @network, @payer, @priceUsd, @httpStatus, @synthetic, @createdAt, @wire, @hangupReason, @note, @claimBy)
`);
const selectByEvidence = db.prepare("SELECT * FROM refunds WHERE evidence = ?");
// THE LARGE CRAWL'S ONE ROW A SETTLEMENT (site-crawl-large). Its unread pages
// are booked at settlement; a later debt for the same transaction (the answer
// was lost after it settled) is a larger amount owed for the same payment, so
// it RAISES that owed row to the larger amount instead of being dropped as a
// duplicate, never adds to it. Owed rows only; see recordOwed.
const raiseCrawlOwed = db.prepare(`
  UPDATE refunds SET priceUsd = @priceUsd, httpStatus = @httpStatus, note = @note, hangupReason = @hangupReason
  WHERE evidence = @evidence AND status = 'owed' AND ${UNREAD_SHARE_SQL} AND priceUsd < @priceUsd
`);
// A settlement's whole-charge row, lowered by its unread-pages row's amount
// when that row lands after it (guarded on the amount read, so it lowers once),
// or voided when nothing is left of it. See landCrawlUnread.
const lowerCrawlBase = db.prepare(`
  UPDATE refunds SET priceUsd = @priceUsd
  WHERE evidence = @evidence AND status = 'owed' AND ${UNREAD_SHARE_SQL} AND priceUsd = @from
`);
const voidCrawlBase = db.prepare(`
  UPDATE refunds SET status = 'void', note = CASE WHEN note IS NULL OR note = '' THEN @note ELSE note || '; ' || @note END, resolvedAt = @resolvedAt
  WHERE evidence = @evidence AND status = 'owed' AND ${UNREAD_SHARE_SQL} AND priceUsd = @from
`);
// EVM TRANSACTION HASHES ARE HEX, so two spellings of one hash are one
// payment. Such a key (and a referral payment's `<tx>#<nonce>`) is written in
// lowercase; a row an earlier build wrote in another case keeps its spelling
// and every read and owed-row change resolves to it, so one payment is one
// debt. Only the 0x-hex shape is folded: base58 (Solana), base32 (Algorand)
// and every other id is kept exactly as given.
db.exec("CREATE INDEX IF NOT EXISTS refunds_evidence_lc ON refunds (lower(evidence))");
const EVM_HEX_EVIDENCE = /^0[xX][0-9a-fA-F]{64}(#0[xX][0-9a-fA-F]{64})?$/;
const selectByEvidenceLc = db.prepare("SELECT evidence FROM refunds WHERE lower(evidence) = ? ORDER BY id ASC LIMIT 1");
/** The ledger key for `raw` (trimmed): an EVM hex hash resolves to the row
 *  already booked under any spelling of it, else its lowercase form. */
function evidenceKey(raw) {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (!EVM_HEX_EVIDENCE.test(t)) return t;
  const lc = t.toLowerCase();
  try { const have = selectByEvidenceLc.get(lc); if (have?.evidence) return have.evidence; } catch { /* the lowercase key */ }
  return lc;
}
// Only an OWED row: a row already being sent or paid is never quietly voided.
const voidOwedByEvidence = db.prepare(`
  UPDATE refunds SET status = 'void', note = CASE WHEN note IS NULL OR note = '' THEN @note ELSE note || '; ' || @note END, resolvedAt = @resolvedAt
  WHERE evidence = @evidence AND status = 'owed'
`);
const renoteOwed = db.prepare("UPDATE refunds SET note = @to WHERE evidence = @evidence AND status = 'owed' AND note = @from");
// A push debt booked as "input refused" whose transfer was then claimed on a
// retry that the buyer hung up on: the same evidence, now a disconnect. Owed
// rows only, and only while the note still reads the input refusal.
const promoteHangup = db.prepare(`
  UPDATE refunds SET httpStatus = 499, hangupReason = @hangupReason,
    note = CASE WHEN note IS NULL OR note = '' THEN @append ELSE note || '; ' || @append END
  WHERE evidence = @evidence AND status = 'owed' AND note = @from
`);
// The same rewrite for a claimed push whose handler then failed: the owed
// input-refused row takes the handler's status and says what happened.
const restateHandlerFailure = db.prepare(`
  UPDATE refunds SET httpStatus = @httpStatus,
    note = CASE WHEN note IS NULL OR note = '' THEN @append ELSE note || '; ' || @append END
  WHERE evidence = @evidence AND status = 'owed' AND note = @from
`);
// A push debt voided by a claim that was held for serving (voidOwedForServe)
// whose run then did not end in a served 200: back to owed, taking the
// failure's status and note. Only while the note still reads the hold's.
const reopenHeld = db.prepare(`
  UPDATE refunds SET status = 'owed', resolvedAt = NULL, httpStatus = @httpStatus, hangupReason = @hangupReason, note = @note
  WHERE evidence = @evidence AND status = 'void' AND note = @held
`);
const renoteVoid = db.prepare("UPDATE refunds SET note = @to WHERE evidence = @evidence AND status = 'void' AND note = @from");
// A served debt's void row (a push claim held and then served) whose answer
// turned out partial: the part not delivered is owed under the same evidence,
// once, while the note still reads the served void's (owePartOfVoid).
const owePartOfVoidRow = db.prepare(`
  UPDATE refunds SET status = 'owed', resolvedAt = NULL, priceUsd = @priceUsd, httpStatus = 200, hangupReason = NULL, note = @note
  WHERE evidence = @evidence AND status = 'void' AND note = @from
`);
const selectByStatus = db.prepare("SELECT * FROM refunds WHERE status = ? ORDER BY id DESC LIMIT ?");
const selectAll = db.prepare("SELECT * FROM refunds ORDER BY id DESC LIMIT ?");
const resolveRow = db.prepare(`
  UPDATE refunds SET status = @status, paidTx = @paidTx, note = @note, resolvedAt = @resolvedAt
  WHERE id = @id AND status IN ('owed', 'sending')
`);
// Remit an owed row as unclaimed property. See markRefundRemitted().
const remitRow = db.prepare(`
  UPDATE refunds SET status = 'remitted', paidTx = NULL, note = @note, resolvedAt = @resolvedAt
  WHERE id = @id AND status IN ('owed', 'unclaimed') AND createdAt <= @dormantBefore
`);
// Owed and held (blocked) rows created at or before a time, for the
// unclaimed-property report (src/refund-dormancy.js), which lists a held row
// flagged as held. The payer is read for owner grouping only.
const selectOwedCreatedBy = db.prepare("SELECT id, status, slug, network, payer, priceUsd, synthetic, createdAt FROM refunds WHERE status IN ('owed', 'blocked', 'unclaimed') AND createdAt <= ? ORDER BY id ASC");
// Claim a row BEFORE money moves. See claimRefundForSend().
const claimRow = db.prepare(`
  UPDATE refunds SET status = 'sending', note = @note, resolvedAt = NULL, claimedAt = @claimedAt
  WHERE id = @id AND status = 'owed'
`);
// Release a stuck claim back to owed. See releaseStuckSend().
const releaseRow = db.prepare(`
  UPDATE refunds SET status = 'owed', note = @note, resolvedAt = NULL, claimedAt = NULL
  WHERE id = @id AND status = 'sending'
`);
const oldestOwedQ = db.prepare("SELECT count(*) AS n, min(createdAt) AS oldest FROM refunds WHERE status = 'owed' AND createdAt < ?");
// The owed rows older than a time, one line per payer and synthetic flag: what
// the alarm reads when the caller names our own payers (refundAlarmStatus
// `ownPayer`), so a debt to one of our own wallets is counted apart.
const owedByPayerQ = db.prepare("SELECT payer, synthetic, count(*) AS n, min(createdAt) AS oldest FROM refunds WHERE status = 'owed' AND createdAt < ? GROUP BY payer, synthetic");
// Any buyer's debt (our own synthetic rows left out) past the notice grace.
const owedNoticeQ = db.prepare("SELECT count(*) AS n, count(DISTINCT payer) AS buyers FROM refunds WHERE status = 'owed' AND synthetic = 0 AND createdAt < ?");
// A buyer's debt (our own synthetic rows left out) owed past the overdue age:
// the refundsOwed word reads overdue (src/refunds-owed-word.js).
const overdueOwedQ = db.prepare("SELECT count(*) AS n, min(createdAt) AS oldest FROM refunds WHERE status = 'owed' AND synthetic = 0 AND createdAt < ?");
// The Lightning debts among them (network "lightning", keyed on the payment
// hash): one waiting for its buyer to claim it (no refund invoice on file,
// src/lightning-refunds.js) is not our delay, so the caller reads the claim
// store and the alarm leaves those out of the overdue count.
const overdueLightningQ = db.prepare("SELECT evidence FROM refunds WHERE status = 'owed' AND synthetic = 0 AND network = 'lightning' AND createdAt < ? ORDER BY createdAt ASC LIMIT ?");
// How many overdue owed Lightning rows of buyers name one payment hash: a count
// read by the database, never the length of a capped list.
const overdueLightningCountQ = db.prepare("SELECT COUNT(*) AS n FROM refunds WHERE status = 'owed' AND synthetic = 0 AND network = 'lightning' AND createdAt < ? AND evidence = ?");
// Owed Lightning debts of buyers whose claim window has ended (claimBy past):
// the caller reads the claim store for which of them nobody claimed and moves
// those to `unclaimed` (markRefundUnclaimed).
const pastClaimLightningQ = db.prepare("SELECT id, evidence FROM refunds WHERE status = 'owed' AND synthetic = 0 AND network = 'lightning' AND claimBy IS NOT NULL AND claimBy <= ? ORDER BY claimBy ASC LIMIT ?");
const unclaimRow = db.prepare(`
  UPDATE refunds SET status = 'unclaimed', note = CASE WHEN note IS NULL OR note = '' THEN @note ELSE note || '; ' || @note END, resolvedAt = @resolvedAt
  WHERE id = @id AND status = 'owed' AND network = 'lightning' AND claimBy IS NOT NULL AND claimBy <= @now
`);
// A buyer's valid claim on an `unclaimed` Lightning refund (reopenUnclaimedRefund):
// the claim window ends only the wait, never the right, so the row is owed again.
const reopenRow = db.prepare(`
  UPDATE refunds SET status = 'owed', note = CASE WHEN note IS NULL OR note = '' THEN @note ELSE note || '; ' || @note END, resolvedAt = NULL
  WHERE id = @id AND status = 'unclaimed' AND network = 'lightning'
`);
const unclaimedQ = db.prepare("SELECT count(*) AS n, sum(priceUsd) AS usd FROM refunds WHERE status = 'unclaimed' AND synthetic = 0");
const stuckSendingQ = db.prepare("SELECT count(*) AS n FROM refunds WHERE status = 'sending' AND (claimedAt IS NULL OR claimedAt < ?)");
const totalsQ = db.prepare(`
  SELECT status, count(*) AS n, sum(priceUsd) AS usd, sum(synthetic) AS synth
  FROM refunds GROUP BY status
`);

// ---- the state database -------------------------------------------------------
// Postgres columns are snake_case; the mirror keeps the file's camelCase so
// every reader above, and every consumer of its rows, sees the same shape.
const T = (t) => `${stateDbSchema()}.${t}`;
const PG_COLS = ["id", "evidence", "slug", "network", "payer", "price_usd", "http_status", "synthetic", "status", "paid_tx", "note", "created_at", "resolved_at", "wire", "hangup_reason", "claimed_at", "claim_by"];
const PG_DDL = () => `
  CREATE TABLE IF NOT EXISTS ${T("refunds")} (
    id            BIGSERIAL PRIMARY KEY,
    evidence      TEXT NOT NULL UNIQUE,
    slug          TEXT NOT NULL,
    network       TEXT,
    payer         TEXT,
    price_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
    http_status   INTEGER,
    synthetic     INTEGER NOT NULL DEFAULT 0,
    status        TEXT NOT NULL DEFAULT 'owed',
    paid_tx       TEXT,
    note          TEXT,
    created_at    BIGINT NOT NULL,
    resolved_at   BIGINT,
    wire          TEXT,
    hangup_reason TEXT,
    claimed_at    BIGINT,
    claim_by      BIGINT,
    updated_at    BIGINT NOT NULL DEFAULT ${PG_NOW_MS}
  );
  ALTER TABLE ${T("refunds")} ADD COLUMN IF NOT EXISTS claim_by BIGINT;
  CREATE INDEX IF NOT EXISTS refunds_status ON ${T("refunds")} (status);
  CREATE INDEX IF NOT EXISTS refunds_updated_at ON ${T("refunds")} (updated_at);
  CREATE INDEX IF NOT EXISTS refunds_evidence_lc ON ${T("refunds")} (lower(evidence));
  CREATE TABLE IF NOT EXISTS ${T("refund_marks")} (
    evidence TEXT PRIMARY KEY,
    state    TEXT NOT NULL,
    at       BIGINT NOT NULL
  );
`;
const mirrorUpsert = db.prepare(`
  INSERT OR REPLACE INTO refunds (id, evidence, slug, network, payer, priceUsd, httpStatus, synthetic, status, paidTx, note, createdAt, resolvedAt, wire, hangupReason, claimedAt, claimBy)
  VALUES (@id, @evidence, @slug, @network, @payer, @priceUsd, @httpStatus, @synthetic, @status, @paidTx, @note, @createdAt, @resolvedAt, @wire, @hangupReason, @claimedAt, @claimBy)
`);
const fileUpsert = fileDb ? fileDb.prepare(mirrorUpsert.source) : null;
// Beside each written-through row, the table's updated_at it was written at
// (its own table in the file, so the refunds table keeps the file-only build's
// shape; named *_meta so the migration check reads it as bookkeeping). At the next boot's reconcile, a file row whose stamp still equals
// the table row's updated_at was changed in the file alone since (a rollback);
// any other difference means the table moved on, and the table wins.
if (fileDb) { try { fileDb.exec("CREATE TABLE IF NOT EXISTS pg_sync_meta (evidence TEXT PRIMARY KEY, updated_at INTEGER NOT NULL)"); } catch { /* best effort */ } }
const fileSync = fileDb ? (() => { try { return fileDb.prepare("INSERT OR REPLACE INTO pg_sync_meta (evidence, updated_at) VALUES (?, ?)"); } catch { return null; } })() : null;
const num = (v) => (v == null ? null : Number(v));
let watermark = 0;     // refresh pulls rows stamped after this (database clock, ms)
let importedThrough = 0; // the newest updated_at an import in this process wrote (database clock, ms)
let loaded = false;    // the first pull finished: the readers answer from a full mirror
let refreshing = false;
const warnOnce = makeWarnOnce("refund-ledger");
const enqueue = serialQueue();

const pgToMirror = (r) => ({
  id: Number(r.id), evidence: r.evidence, slug: r.slug, network: r.network ?? null, payer: r.payer ?? null,
  priceUsd: Number(r.price_usd) || 0, httpStatus: num(r.http_status), synthetic: Number(r.synthetic) || 0,
  status: r.status, paidTx: r.paid_tx ?? null, note: r.note ?? null, createdAt: Number(r.created_at),
  resolvedAt: num(r.resolved_at), wire: r.wire ?? null, hangupReason: r.hangup_reason ?? null, claimedAt: num(r.claimed_at),
  claimBy: num(r.claim_by),
});
function applyPgRow(r) {
  mirrorUpsert.run(pgToMirror(r));
}
let writeThroughWarned = false;
/** The landed row into the file (same id, same evidence), so a rolled-back build reads it. */
function writeThroughRow(r) {
  if (!fileUpsert) return;
  try { fileUpsert.run(pgToMirror(r)); if (fileSync && r.updated_at != null) fileSync.run(r.evidence, Number(r.updated_at)); }
  catch (e) { if (!writeThroughWarned) { writeThroughWarned = true; console.warn(`[refund-ledger] write-through to ${DB_FILE} failed: ${String(e?.message || e).slice(0, 120)}`); } }
}
const applyPgRows = db.transaction((rows) => { for (const r of rows) applyPgRow(r); });
const fileToPg = (r) => cleanRow({
  id: r.id, evidence: r.evidence, slug: r.slug, network: r.network ?? null, payer: r.payer ?? null,
  price_usd: Number(r.priceUsd) || 0, http_status: r.httpStatus ?? null, synthetic: r.synthetic ? 1 : 0,
  status: r.status || "owed", paid_tx: r.paidTx ?? null, note: r.note ?? null, created_at: Number(r.createdAt) || 0,
  resolved_at: r.resolvedAt ?? null, wire: r.wire ?? null, hangup_reason: r.hangupReason ?? null, claimed_at: r.claimedAt ?? null,
  claim_by: r.claimBy ?? null,
});
// A debt, and every change to an owed debt's status or note, is written here
// (the ledger file while it is open, else an NDJSON beside it) when it is
// queued and removed once Postgres holds it; an entry left behind (refused,
// timed out, killed) is replayed in the order it was written: a debt insert-
// if-absent by evidence, a change as the same guarded UPDATE. See
// createDeadLetter.
// With REDIS_URL set the entries live in Redis, shared by every container on
// this database (src/ledger-journal-redis.js), and the file is the fallback.
const deadLetter = USE_PG ? createDeadLetter({ db: fileDb, file: join(DATA_DIR, "agent402-refunds.dead-letter.ndjson"), name: "refunds", journalKey: `${stateDbSchema()}:refunds` }) : null;
// One mark per evidence (refund_marks), written by every debt insert and by
// every void on claim, so the two serialize on its primary key across
// containers: a debt inserts its mark "owed" (or, when a mark is already
// there, waits for it and reads it) and lands its row only when the mark
// reads "owed"; a void sets the mark "void" FIRST and then voids an owed row
// as a second statement, which therefore sees any debt whose mark came
// first. So a void for a debt that has not landed yet (it waits in another
// container's dead-letter, or is in flight) is never undone when that debt's
// insert-if-absent arrives later: it finds the mark "void" and books nothing.
const INSERT_OWED_SQL = () => `WITH m AS (
             INSERT INTO ${T("refund_marks")} (evidence, state, at) VALUES ($1, 'owed', $8)
             ON CONFLICT (evidence) DO UPDATE SET at = ${T("refund_marks")}.at RETURNING state)
           INSERT INTO ${T("refunds")} (evidence, slug, network, payer, price_usd, http_status, synthetic, created_at, wire, hangup_reason, note, claim_by)
           SELECT $1::text, $2::text, $3::text, $4::text, $5::double precision, $6::integer, $7::integer, $8::bigint, $9::text, $10::text, $11::text, $12::bigint FROM m WHERE m.state = 'owed'
           ON CONFLICT (evidence) DO NOTHING RETURNING *`;
const VOID_MARK_SQL = () => `INSERT INTO ${T("refund_marks")} (evidence, state, at) VALUES ($1, 'void', $2)
           ON CONFLICT (evidence) DO UPDATE SET state = 'void', at = EXCLUDED.at`;
const owedParams = (row) => [row.evidence, row.slug, row.network, row.payer, row.priceUsd, row.httpStatus, row.synthetic, row.createdAt, row.wire, row.hangupReason, row.note, row.claimBy ?? null];
const NOTE_CASE = (p) => `CASE WHEN note IS NULL OR note = '' THEN ${p}::text ELSE note || '; ' || ${p}::text END`;
/**
 * The changes to an OWED debt that the Tempo push flow makes (src/tempo-push-
 * debts.js), by name, each one guarded UPDATE keyed on evidence ($1). Every
 * guard reads the state the change moves FROM (status owed, and the note it
 * rewrites), so running one twice, or after the row moved on, changes
 * nothing: safe to replay.
 */
const OWED_CHANGES = {
  void: () => `UPDATE ${T("refunds")} SET status = 'void', note = ${NOTE_CASE("$2")}, resolved_at = $3, updated_at = ${PG_NOW_MS}
         WHERE evidence = $1 AND status = 'owed' RETURNING *`,
  renote: () => `UPDATE ${T("refunds")} SET note = $3, updated_at = ${PG_NOW_MS} WHERE evidence = $1 AND status = 'owed' AND note = $2 RETURNING *`,
  promote: () => `UPDATE ${T("refunds")} SET http_status = 499, hangup_reason = $3, note = ${NOTE_CASE("$4")}, updated_at = ${PG_NOW_MS}
         WHERE evidence = $1 AND status = 'owed' AND note = $2 RETURNING *`,
  restate: () => `UPDATE ${T("refunds")} SET http_status = $3, note = ${NOTE_CASE("$4")}, updated_at = ${PG_NOW_MS}
         WHERE evidence = $1 AND status = 'owed' AND note = $2 RETURNING *`,
  // The large crawl's one row a settlement, raised to a larger debt for the
  // same transaction (raiseCrawlOwed above, the file mode's twin). Its reason
  // goes with its note: the lookup reads the one, the refund run the other.
  raise: () => `UPDATE ${T("refunds")} SET price_usd = $2, http_status = $3, note = $4, hangup_reason = $5, updated_at = ${PG_NOW_MS}
         WHERE evidence = $1 AND status = 'owed' AND ${UNREAD_SHARE_SQL} AND price_usd < $2 RETURNING *`,
  // The whole-charge row lowered by the unread-pages row that landed after it
  // ($3: the amount read, so it lowers once), or voided when nothing is left
  // (lowerCrawlBase / voidCrawlBase above, the file mode's twins).
  lowerCrawl: () => `UPDATE ${T("refunds")} SET price_usd = $2, updated_at = ${PG_NOW_MS}
         WHERE evidence = $1 AND status = 'owed' AND ${UNREAD_SHARE_SQL} AND price_usd = $3 RETURNING *`,
  voidCrawl: () => `UPDATE ${T("refunds")} SET status = 'void', note = ${NOTE_CASE("$2")}, resolved_at = $4, updated_at = ${PG_NOW_MS}
         WHERE evidence = $1 AND status = 'owed' AND ${UNREAD_SHARE_SQL} AND price_usd = $3 RETURNING *`,
  // The void a claim takes BEFORE it is served (voidOwedForServe). The same
  // guarded UPDATE as "void" but without the evidence mark: the row lock it
  // takes serializes it with a refund send's claim (that UPDATE is guarded on
  // status 'owed' as well), so exactly one of the two wins the row.
  hold: () => `UPDATE ${T("refunds")} SET status = 'void', note = ${NOTE_CASE("$2")}, resolved_at = $3, updated_at = ${PG_NOW_MS}
         WHERE evidence = $1 AND status = 'owed' RETURNING *`,
  // A held claim whose run was not served: the row (still void with the
  // hold's note, $2) is owed again, and so is its mark, so a send can claim it.
  reopen: () => `WITH r AS (
           UPDATE ${T("refunds")} SET status = 'owed', resolved_at = NULL, http_status = $3, hangup_reason = $4, note = $5, updated_at = ${PG_NOW_MS}
           WHERE evidence = $1 AND status = 'void' AND note = $2 RETURNING *),
         m AS (UPDATE ${T("refund_marks")} SET state = 'owed' WHERE evidence IN (SELECT evidence FROM r))
         SELECT * FROM r`,
  // The undo of a resend's void the store did not confirm (voidOwedOnResend):
  // a row voided under exactly that void's note ($2) with nobody served is
  // owed again under the note it had ($3), and a void mark over a row that is
  // owed (or owed again) is taken back, so a send can claim it. A row whose
  // note has moved on (answered on a later resend) is left as it is.
  unserve: () => `WITH r AS (
           UPDATE ${T("refunds")} SET status = 'owed', resolved_at = NULL, note = $3::text, updated_at = ${PG_NOW_MS}
           WHERE evidence = $1 AND status = 'void' AND note = $2 RETURNING *),
         m AS (UPDATE ${T("refund_marks")} SET state = 'owed' WHERE evidence = $1 AND state = 'void'
               AND (EXISTS (SELECT 1 FROM r) OR EXISTS (SELECT 1 FROM ${T("refunds")} x WHERE x.evidence = $1 AND x.status = 'owed')))
         SELECT * FROM r`,
  // A served void row whose answer was partial (owePartOfVoid): the part not
  // delivered is owed, and so is the row's mark, so a send can claim it.
  owePart: () => `WITH r AS (
           UPDATE ${T("refunds")} SET status = 'owed', resolved_at = NULL, price_usd = $3, http_status = 200, hangup_reason = NULL, note = $4, updated_at = ${PG_NOW_MS}
           WHERE evidence = $1 AND status = 'void' AND note = $2 RETURNING *),
         m AS (UPDATE ${T("refund_marks")} SET state = 'owed' WHERE evidence IN (SELECT evidence FROM r))
         SELECT * FROM r`,
  // A held claim that was served: its note says so, so reopen never matches it.
  renoteVoid: () => `UPDATE ${T("refunds")} SET note = $3, updated_at = ${PG_NOW_MS} WHERE evidence = $1 AND status = 'void' AND note = $2 RETURNING *`,
};
/** The key an EVM hex hash is written under, read from Postgres itself inside
 *  the queued write (the mirror may not hold a row another container wrote,
 *  or one written before this process's first pull): the row already there
 *  under any spelling of it, else the lowercase form. Any other key as given. */
async function pgEvidenceKey(ev) {
  if (typeof ev !== "string" || !EVM_HEX_EVIDENCE.test(ev)) return ev;
  const lc = ev.toLowerCase();
  const r = await stateQuery(EVIDENCE_LC_SQL(), [lc]);
  return r.rows[0]?.evidence ?? lc;
}
// The matches are found by the lower(evidence) index and only then sorted by
// id. With ORDER BY id LIMIT 1 on the bare filter, a table whose expression
// has no statistics yet (the index is new, or never analyzed) is walked in id
// order by its primary key looking for a match, the whole table for a new
// key, and almost every debt is a new key. OFFSET 0 keeps the filter its own
// query, planned without the LIMIT (scripts/test-refund-ledger-pg.js).
const EVIDENCE_LC_SQL = () => `SELECT evidence FROM (SELECT id, evidence FROM ${T("refunds")} WHERE lower(evidence) = $1 OFFSET 0) m ORDER BY id ASC LIMIT 1`;
/** Test seam: the statement pgEvidenceKey runs (database mode). */
export function __evidenceKeySql() { return EVIDENCE_LC_SQL(); }
/** Insert-if-absent of one debt, under the key Postgres resolves (pgEvidenceKey). */
async function insertOwedPg(row) {
  row.evidence = await pgEvidenceKey(row.evidence);
  return stateQuery(INSERT_OWED_SQL(), owedParams(row));
}
/** One owed-debt change: the void marks its evidence first (see INSERT_OWED_SQL), then each is one guarded UPDATE.
 *  `params[0]` is resolved in place to the key Postgres holds (pgEvidenceKey). */
async function runOwedChange(op, params) {
  params[0] = await pgEvidenceKey(params[0]);
  if (op === "void") await stateQuery(VOID_MARK_SQL(), [params[0], Number(params[2]) || Date.now()]);
  return stateQuery(OWED_CHANGES[op](), params);
}
let replaying = false;
/**
 * Land every dead-lettered debt and change, oldest first (a change after the
 * debt it changes), skipping entries whose write this process still has
 * queued. Stops at the first connection failure (the next tick retries).
 */
async function replayDeadLetters() {
  if (!deadLetter || replaying) return 0;
  replaying = true;
  let landed = 0;
  try {
    // Claimed (one drainer per journal across containers, in the order
    // written), each entry removed only once Postgres holds it.
    landed = await deadLetter.drain(async (e) => {
      const v = e.payload;
      const isDebt = e.kind === "refund" && v?.evidence;
      // A large-crawl debt lands by the live path's own rule (one row a
      // settlement: insert, else raise, else the remainder), never a bare insert.
      if (isDebt && isUnreadShareSlug(v.slug)) {
        let landedCrawl;
        try { landedCrawl = await landCrawlDebtPg(v); writer.answered(); }
        catch (err) { if (isRowError(err)) { warnOnce("dead-letter row", err); return "keep"; } writer.failed(err); throw err; }
        return landedCrawl ? "landed" : "drop";
      }
      const isChange = e.kind === "refund-change" && OWED_CHANGES[v?.op] && Array.isArray(v.params) && v.params[0];
      if (!isDebt && !isChange) return "drop";
      let r;
      try { r = await (isDebt ? insertOwedPg(v) : runOwedChange(v.op, v.params)); writer.answered(); }
      catch (err) { if (isRowError(err)) { warnOnce("dead-letter row", err); return "keep"; } writer.failed(err); throw err; }
      if (r.rows[0]) { applyPgRow(r.rows[0]); writeThroughRow(r.rows[0]); return "landed"; }
      await refreshWhere("evidence = $1", [isDebt ? v.evidence : v.params[0]]).catch(() => {});
      return "drop";
    });
  } finally { replaying = false; }
  if (landed) console.log(`[refund-ledger] landed ${landed} debt(s) or change(s) that had waited in the local dead-letter`);
  return landed;
}

/** The file's rows into the table, once: insert-if-absent, so a second container importing at the same time is harmless. */
async function importFile() {
  const { rows, bytes } = sqliteFileRows(DB_FILE, "refunds");
  if (!rows.length) return { bytes, rows: 0 };
  const n = await insertRows(stateQuery, T("refunds"), PG_COLS, rows.map(fileToPg), { conflict: "ON CONFLICT DO NOTHING" });
  await syncIdSequence(stateQuery, T("refunds"));
  // The newest stamp the import wrote: the boot pull holds those rows, so
  // the refreshes start after it (see pullAll).
  if (n) importedThrough = Number((await stateQuery(`SELECT MAX(updated_at) AS m FROM ${T("refunds")}`)).rows[0]?.m) || 0;
  console.log(`[refund-ledger] imported ${n} of ${rows.length} row(s) from ${DB_FILE}`);
  return { bytes, rows: n };
}
const RANK = { owed: 0, sending: 1, paid: 2, void: 2, blocked: 2, remitted: 2, unclaimed: 2 };
const rankOf = (st) => RANK[st] ?? 0;
const COMPARE_COLS = ["status", "paid_tx", "note", "resolved_at", "http_status", "hangup_reason", "claimed_at"];
const same = (a, b) => (a == null && b == null) || (a != null && b != null && String(a) === String(b));
/**
 * Every boot while the ledger file exists: the file's rows against the table,
 * per row, never by file mtime against the table's newest stamp.
 *  - A debt the table lacks (by evidence) is inserted, with the file's id when
 *    that id is free and a fresh one otherwise. This lands what a file-only
 *    build wrote during the cutover window or a rollback.
 *  - A debt the table holds moves FORWARD only, judged per row, never by
 *    the file's mtime alone (a container clock ahead of the database's, or a
 *    copied file, stamps a stale file in the future). The file row is applied
 *    when its status is further along (owed < sending < paid/void), the file
 *    was written after the table row, and the table row has not been written
 *    since the file row's own step: its write-through stamp (pg_sync_meta) still
 *    equals the table's updated_at, or the step's own time (claimedAt for
 *    sending, resolvedAt for paid/void) is at or after it. At the same,
 *    unresolved status only when the stamp still equals the table's
 *    updated_at and the file was written past the grace after it. A table
 *    row that is further along, resolved, or written since is never
 *    overwritten, so a stale or foreign file can never turn paid back into
 *    owed, send a released row again, or drop a held hang-up's reason.
 */
async function reconcileFile() {
  const mtime = ledgerFileMtime(DB_FILE);
  if (!Number.isFinite(mtime)) return null;
  const { rows } = sqliteFileRows(DB_FILE, "refunds");
  if (!rows.length) return null;
  const file = rows.map(fileToPg).filter((v) => v.evidence);
  const synced = new Map(sqliteFileRows(DB_FILE, "pg_sync_meta").rows.map((x) => [x.evidence, Number(x.updated_at)]));
  const cur = new Map();
  for (let i = 0; i < file.length; i += 1000) {
    const r = await stateQuery(`SELECT * FROM ${T("refunds")} WHERE evidence = ANY($1::text[])`, [file.slice(i, i + 1000).map((v) => v.evidence)]);
    for (const x of r.rows) cur.set(x.evidence, x);
  }
  let inserted = 0, advanced = 0;
  const cols = PG_COLS.filter((c) => c !== "id");
  for (const v of file) {
    const d = cur.get(v.evidence);
    if (!d) {
      let r = await stateQuery(
        `INSERT INTO ${T("refunds")} (${PG_COLS.join(", ")}) VALUES (${PG_COLS.map((_, i) => `$${i + 1}`).join(", ")}) ON CONFLICT DO NOTHING RETURNING id`,
        PG_COLS.map((c) => v[c] ?? null));
      if (!r.rows[0]) {
        r = await stateQuery(
          `INSERT INTO ${T("refunds")} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) ON CONFLICT (evidence) DO NOTHING RETURNING id`,
          cols.map((c) => v[c] ?? null));
      }
      if (r.rows[0]) inserted++;
      continue;
    }
    if (COMPARE_COLS.every((c) => same(v[c], d[c]))) continue;
    const rf = rankOf(v.status), rd = rankOf(d.status), du = Number(d.updated_at) || 0;
    // The table row as the file last saw it: nothing has written it since.
    const untouched = synced.has(v.evidence) && synced.get(v.evidence) === du;
    // When the file row took the step it is ahead by (container clock, ms).
    const stepAt = Number(rf === 1 ? v.claimed_at : v.resolved_at) || 0;
    const forward = rf > rd && du <= mtime && (untouched || stepAt >= du);
    const sameStage = rf === rd && rd < 2 && du + NEWER_FILE_GRACE_MS < mtime && untouched;
    if (!forward && !sameStage) continue;
    // Guarded on the row as compared: a write that landed since is never overwritten.
    const r = await stateQuery(
      `UPDATE ${T("refunds")} SET ${COMPARE_COLS.map((c, i) => `${c} = $${i + 3}`).join(", ")}, updated_at = ${PG_NOW_MS}
       WHERE evidence = $1 AND updated_at = $2 RETURNING *`,
      [v.evidence, d.updated_at, ...COMPARE_COLS.map((c) => v[c] ?? null)]);
    if (r.rows[0]) { writeThroughRow(r.rows[0]); advanced++; }
  }
  if (inserted) await syncIdSequence(stateQuery, T("refunds"));
  if (inserted || advanced) console.log(`[refund-ledger] reconciled ${DB_FILE}: ${inserted} debt(s) the table lacked inserted, ${advanced} row(s) moved forward`);
  return { inserted, advanced };
}
async function pullAll() {
  const now = await pgNowMs(stateQuery);
  const r = await stateQuery(`SELECT * FROM ${T("refunds")} ORDER BY id`);
  db.transaction((rows) => { db.exec("DELETE FROM refunds"); for (const x of rows) applyPgRow(x); })(r.rows);
  // An import this process just ran stamped every row it inserted within
  // the margin: the full pull holds them, so the refreshes start after the
  // newest imported stamp instead of pulling them again.
  watermark = Math.max(now - REFRESH_MARGIN_MS, importedThrough);
  loaded = true;
}
/**
 * Rows another container wrote since the last pull. The watermark advances to
 * the database clock (minus REFRESH_MARGIN_MS) read before the query, not to
 * the newest stamp seen, so rows sharing one stamp range (an import) are not
 * pulled again on every refresh. Returns how many rows were pulled.
 */
async function refresh() {
  if (refreshing) return 0;
  refreshing = true;
  try {
    const now = await pgNowMs(stateQuery);
    const r = await stateQuery(`SELECT * FROM ${T("refunds")} WHERE updated_at > $1 ORDER BY updated_at, id`, [Math.max(0, watermark)]);
    writer.answered();
    if (r.rows.length) applyPgRows(r.rows);
    watermark = Math.max(watermark, now - REFRESH_MARGIN_MS);
    return r.rows.length;
  } finally { refreshing = false; }
}
async function refreshWhere(where, params) {
  const r = await stateQuery(`SELECT * FROM ${T("refunds")} WHERE ${where}`, params);
  if (r.rows.length) applyPgRows(r.rows);
}
async function firstLoad() {
  await withSchemaLock((c) => c.query(PG_DDL())); // two boots at once never race on the catalog
  await importOnce(IMPORT_NAME, { source: DB_FILE, run: importFile });
  await reconcileFile();
  await replayDeadLetters();
  await pullAll();
  everyMs(() => enqueue(replayDeadLetters).then(refresh), REFRESH_MS);
}
// The first load is retried until it lands (src/store-retry.js): a failed
// attempt is forgotten so the next write or refresh tries again, and a
// backoff timer retries it when nothing calls, so a database blip at boot
// never leaves the mirror empty until the next deploy.
const loader = USE_PG ? retryingLoad("refund ledger", firstLoad, { log: (m) => console.warn(m) }) : null;
function readyP() { return loader ? loader.ready() : Promise.resolve(); }
if (USE_PG) {
  trackStoreReady(loader.eventually);
  readyP().catch(() => {});
  // A dead-lettered debt is retried even while the first load keeps failing
  // (the refresh timer starts only after it succeeds).
  everyMs(() => (deadLetter.size() ? enqueue(async () => { await readyP(); await replayDeadLetters(); }) : null), REFRESH_MS);
}

// The queued write path: write-ahead to the dead-letter for debts and their
// changes, fail fast on a hung database, and before every write the
// dead-lettered entries older than it land first, so a void or a claim never
// runs ahead of the debt it acts on. See createLedgerWriter.
const writer = createLedgerWriter({
  enqueue, ready: () => readyP(), deadLetter, warnOnce, label: "refund-ledger",
  before: async () => { if (deadLetter.hasWaiting()) await replayDeadLetters(); },
});
/** One queued Postgres write: lands after every earlier write, never rejects (a failed write resolves `failed`, false unless the caller names another value; logged once a minute). */
function pgWrite(label, fn, failed = false) {
  return writer.write(label, fn, { onError: failed });
}
// What a write that the store did not take returns to a caller that asked to
// tell it apart from "no row changed" (recordRefundOwedVerdict,
// refundRowUpdate); every boolean export returns false for both, as always.
const FAILED = Symbol("refund ledger write failed");
/** One change to an owed debt (OWED_CHANGES), dead-lettered while it is queued; resolves true when it changed the row. */
function owedChange(label, op, params) {
  return writer.write(label, async () => {
    const r = await runOwedChange(op, params);
    return applyOrRefresh(r, "evidence = $1", [params[0]]);
  }, { kind: "refund-change", payload: { op, params } });
}
/** A refusal before any write: the same `false`, in the mode's shape. */
const refuse = () => (USE_PG ? Promise.resolve(false) : false);
/** Apply an UPDATE's RETURNING row; on no row, re-read what another container left there. */
async function applyOrRefresh(r, where, params) {
  if (r.rows[0]) { applyPgRow(r.rows[0]); writeThroughRow(r.rows[0]); return true; }
  await refreshWhere(where, params).catch(() => {});
  return false;
}

/** Resolves once the first load (DDL, the one-time file import, the full pull) is done; immediately in file mode. */
export function refundLedgerReady() { return readyP().catch(() => {}); }
/** Resolves once every queued write has landed (tests and shutdown). */
export function refundLedgerFlush() { return enqueue(async () => {}); }
/** Land any dead-lettered debts, then pull other containers' writes now (the timer does this every REFRESH_MS). Resolves the rows pulled. */
export async function refundLedgerRefresh() {
  if (!USE_PG) return 0;
  await readyP();
  await enqueue(replayDeadLetters);
  return refresh();
}
/** Debts waiting in the local dead-letter (database mode; 0 in file mode). */
export function refundDeadLetterCount() { return deadLetter ? deadLetter.size() : 0; }
/** The dead-letter for the gateway-status word: entries waiting for the replay, all entries on disk, and when the oldest was written (null when none). */
export function refundDeadLetterState() {
  return deadLetter ? deadLetter.state() : { waiting: 0, total: 0, oldestAt: null };
}

/**
 * Does this settle receipt PROVE the buyer was charged?
 *
 * The charged-failure ALARM deliberately fires on ambiguity too - for a
 * warning, unclear should be loud. A DEBT is money leaving a wallet, so it
 * needs positive proof: only an explicit `success === true`.
 *
 * Without this split, any future middleware change that made the receipt
 * unparseable would mint a refundable debt on every failing paid call, with no
 * evidence anyone was charged - and with no tx to key on, one fresh row per
 * slug per minute. The receipt itself is unforgeable (a RESPONSE header
 * written only by @x402/express, never echoed from a request), so
 * `success:true` is trustworthy; the gap was trusting the ABSENCE of a field.
 */
export function receiptProvesCharge(receipt) {
  return !!receipt && typeof receipt === "object" && receipt.success === true;
}

// A request id as the server stamps it (X-Request-Id: a UUID, or the load
// balancer's id in this alphabet). Anything else is not used as one.
const REQUEST_ID_RE = /^[A-Za-z0-9_.-]{6,128}$/;
/**
 * The ledger key of a debt with no settle transaction: payer, slug and minute,
 * and the request it was charged on. Without the request two failures of one
 * payer on one route in one minute were one key, so the second debt was never
 * booked (and a payer the rail does not name, a card payment, shared it with
 * every other such buyer). A caller that has the request's id passes it, so
 * a second detection of the same request is still one debt; without one each
 * call is its own request.
 */
export function fallbackEvidence({ payer, slug, requestId, now = Date.now() } = {}) {
  const rid = typeof requestId === "string" && REQUEST_ID_RE.test(requestId) ? requestId : randomUUID();
  return `${payer || "unknown"}|${slug || "unknown"}|${Math.floor(now / 60_000)}|${rid}`;
}

/** Record a debt. Returns true when a NEW row was created (false = duplicate
 *  evidence, already on the books). Addresses are stored exactly as given -
 *  base58/base32 rails are case-sensitive and must never be folded.
 *  Database mode: returns a Promise of that verdict, resolved only once the
 *  row is in Postgres (the write is queued behind earlier writes).
 *  `requestId`: the request the charge was made on (fallbackEvidence), read
 *  only when there is no `tx`. */
export function recordRefundOwed(args = {}) { return recordOwed(args, false); }
/**
 * recordRefundOwed's verdict by name: "minted" (a new row), "exists" (the
 * evidence is already on the books, or was voided before this debt landed),
 * or "failed" (the store did not take the write; in database mode the debt
 * waits in the dead-letter and lands on replay). A failed write is never
 * reported as already recorded. Database mode: a Promise of it.
 */
export function recordRefundOwedVerdict(args = {}) {
  const name = (v) => (v === FAILED ? "failed" : v ? "minted" : "exists");
  const v = recordOwed(args, FAILED);
  return v && typeof v.then === "function" ? v.then(name) : name(v);
}
function recordOwed({ slug, network, payer, priceUsd, tx, httpStatus, synthetic, wire, hangupReason, note = null, requestId = null, crawlPart = null } = {}, failed) {
  try {
    const hasTx = typeof tx === "string" && !!tx.trim();
    // The large crawl's unread pages (crawlPart "unread") are keyed apart
    // from the settlement's whole-charge debt: `<tx>#unread`.
    const unreadPart = hasTx && isUnreadShareSlug(slug) && crawlPart === "unread";
    const evidence = hasTx
      ? `${evidenceKey(tx)}${unreadPart ? CRAWL_UNREAD_SUFFIX : ""}`
      : fallbackEvidence({ payer, slug, requestId });
    const row = cleanRow({
      evidence,
      slug: String(slug || "unknown"),
      network: network ? String(network) : null,
      payer: payer ? String(payer) : null,
      priceUsd: Number(priceUsd) || 0,
      httpStatus: Number(httpStatus) || null,
      synthetic: synthetic ? 1 : 0,
      createdAt: Date.now(),
      wire: wire ? String(wire).slice(0, 40) : null,
      hangupReason: hangupReason ? String(hangupReason).slice(0, 40) : null,
      note: typeof note === "string" && note.trim() ? note.trim().slice(0, 200) : null,
    });
    // An owed Lightning refund records the last moment its buyer may claim it.
    row.claimBy = row.network === "lightning" ? lightningClaimBy(row.createdAt) : null;
    // A large-crawl debt is always in its refund class (scripts/refund-run.js
    // CLASS_CAPS), whatever path booked it: a lost answer after settlement is
    // the whole charge less the pages delivered (none), owed back under it.
    // The other unread-share slugs land by the same rule; their notes stay
    // the booking path's own (they meet the ordinary per-refund cap).
    const crawl = isUnreadShareSlug(row.slug);
    if (row.slug === CRAWL_LARGE_SLUG && !(row.note || "").startsWith(`${LARGE_CRAWL_UNREAD}: `)) row.note = `${LARGE_CRAWL_UNREAD}: undelivered (HTTP ${row.httpStatus ?? "?"})${row.note ? `; ${row.note}` : ""}`.slice(0, 200);
    if (USE_PG) {
      if (crawl) return writer.write("record", () => landCrawlDebtPg(row), { kind: "refund", payload: row, onError: failed });
      // On local disk BEFORE it is queued, removed once it lands: a debt that
      // is refused, times out, or whose process is killed first is replayed
      // insert-if-absent by evidence, so it is never dropped.
      return writer.write("record", async () => {
        const r = await insertOwedPg(row);
        return applyOrRefresh(r, "evidence = $1", [row.evidence]);
      }, { kind: "refund", payload: row, onError: failed });
    }
    if (crawl) return landCrawlDebtFile(row);
    return insertOwed.run(row).changes > 0;
  } catch {
    // recording a debt must never break the serving path
    return USE_PG ? Promise.resolve(failed) : failed;
  }
}

// THE LARGE CRAWL'S TWO DEBTS A SETTLEMENT. Its unread pages are one row,
// `<tx>#unread` (at most one a settlement, never raised, and never voided by a
// resend: the stored answer it was promised in still promises it). Every other
// debt of the settlement (the answer was lost or left unread after it settled)
// is the whole charge and is keyed on the transaction itself, booked LESS the
// unread-pages row already on the books, so the two together never exceed the
// charge and a resend that serves the stored answer voids only the part it
// delivers. An unread-pages row that lands after the whole-charge row lowers
// that row by its amount instead; one whose whole-charge row was already sent
// or paid books nothing (the charge went back whole).
const CRAWL_GONE = ["sending", "paid", "remitted"];
const usd6 = (n) => Math.round(n * 1e6) / 1e6;
const CRAWL_BASE_COVERED = "the unread pages are owed under their own row";
function landCrawlDebtFile(row) {
  const base = crawlUnreadBaseOf(row);
  if (base) {
    const prior = selectByEvidence.get(base);
    if (prior && CRAWL_GONE.includes(prior.status)) return false;
    if (insertOwed.run(row).changes === 0) return false;
    if (prior && prior.status === "owed") {
      const rest = usd6((Number(prior.priceUsd) || 0) - row.priceUsd);
      if (rest >= 0.000001) lowerCrawlBase.run({ evidence: base, priceUsd: rest, from: prior.priceUsd });
      else voidCrawlBase.run({ evidence: base, note: CRAWL_BASE_COVERED, resolvedAt: Date.now(), from: prior.priceUsd });
    }
    return true;
  }
  const unread = selectByEvidence.get(`${row.evidence}${CRAWL_UNREAD_SUFFIX}`);
  if (unread && unread.status !== "void") row.priceUsd = usd6(row.priceUsd - (Number(unread.priceUsd) || 0));
  if (!(row.priceUsd >= 0.000001)) return false;
  if (insertOwed.run(row).changes > 0) return true;
  if (raiseCrawlOwed.run(row).changes > 0) return true;
  return crawlDifferenceRow(row);
}
// A large-crawl debt in database mode, live or replayed from the dead-letter,
// by the same rule: the unread-pages row inserts (and lowers the whole-charge
// row), any other inserts less it, else raises the owed row, else the
// remainder. True when it changed the books.
const SELECT_ROW_SQL = () => `SELECT * FROM ${T("refunds")} WHERE evidence = $1`;
async function landCrawlDebtPg(debt) {
  // A copy: the dead-letter keeps the debt as written, so a replay after a
  // write that failed part way subtracts from the original amount, never twice.
  const row = { ...debt };
  const base = crawlUnreadBaseOf(row);
  if (base) {
    const baseKey = await pgEvidenceKey(base);
    row.evidence = `${baseKey}${CRAWL_UNREAD_SUFFIX}`;
    const prior = (await stateQuery(SELECT_ROW_SQL(), [baseKey])).rows[0] || null;
    if (prior && CRAWL_GONE.includes(prior.status)) return false;
    const r = await insertOwedPg(row);
    if (!r.rows[0]) { await refreshWhere("evidence = $1", [row.evidence]).catch(() => {}); return false; }
    await applyOrRefresh(r, "evidence = $1", [row.evidence]);
    if (prior && prior.status === "owed") {
      const from = Number(prior.price_usd) || 0;
      const rest = usd6(from - row.priceUsd);
      const ch = rest >= 0.000001
        ? await runOwedChange("lowerCrawl", [baseKey, rest, from])
        : await runOwedChange("voidCrawl", [baseKey, CRAWL_BASE_COVERED, from, Date.now()]);
      await applyOrRefresh(ch, "evidence = $1", [baseKey]);
    }
    return true;
  }
  row.evidence = await pgEvidenceKey(row.evidence);
  const unread = (await stateQuery(SELECT_ROW_SQL(), [`${row.evidence}${CRAWL_UNREAD_SUFFIX}`])).rows[0] || null;
  if (unread && unread.status !== "void") row.priceUsd = usd6(row.priceUsd - (Number(unread.price_usd) || 0));
  if (!(row.priceUsd >= 0.000001)) return false;
  const r = await insertOwedPg(row);
  if (r.rows[0]) return applyOrRefresh(r, "evidence = $1", [row.evidence]);
  const up = await runOwedChange("raise", [row.evidence, row.priceUsd, row.httpStatus, row.note, row.hangupReason ?? null]);
  if (up.rows[0]) return applyOrRefresh(up, "evidence = $1", [row.evidence]);
  await refreshWhere("evidence = $1", [row.evidence]).catch(() => {});
  return crawlDifferenceRow(row);
}
// The large crawl's row for this transaction could not be raised because it is
// no longer owed (a refund run already claimed or paid it): the rest of the
// larger debt, and only the rest, is booked once under a key derived from the
// transaction, so the buyer is owed the larger amount in all and never twice.
// A void row (a reviewer's decision) is left as it is.
function crawlDifferenceRow(row) {
  const prior = selectByEvidence.get(row.evidence);
  if (!prior || !["sending", "paid", "remitted"].includes(prior.status)) return false;
  const rest = Math.round((row.priceUsd - (Number(prior.priceUsd) || 0)) * 1e6) / 1e6;
  if (!(rest >= 0.000001)) return false;
  const diff = { ...row, evidence: `${row.evidence}${CRAWL_REMAINDER_SUFFIX}`, priceUsd: rest };
  if (USE_PG) return insertOwedPg(diff).then((r) => applyOrRefresh(r, "evidence = $1", [diff.evidence]));
  return insertOwed.run(diff).changes > 0;
}

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function listRefunds({ status = "owed", limit = 200 } = {}) {
  try {
    return status === "all" ? selectAll.all(limit) : selectByStatus.all(status, limit);
  } catch { return []; }
}

/**
 * Claim a debt for sending, BEFORE the transfer is broadcast.
 *
 * Without this the pipeline had a double-refund window: the executor sent the
 * money and then marked the row paid, so a failure in between (network blip on
 * the mark call) left the row `owed` while the funds were already gone. The
 * next run re-verifies the INBOUND payment - which is true forever, that is the
 * point of it - and pays a second time. Verification proves we were paid; it
 * can never prove we have not already refunded.
 *
 * So a row is moved to `sending` first, and only `owed` rows can be claimed:
 * a crash after this point leaves it stuck in `sending`, which the executor
 * refuses to touch and a human resolves. A stuck row costs a delay; a double
 * refund costs money twice and is invisible.
 *
 * Returns true only for the claimer that won the row. Database mode: a
 * Promise of it, decided by one `UPDATE ... WHERE status = 'owed' RETURNING`
 * in Postgres, so two containers can never both win. A row whose evidence
 * carries a void mark (refund_marks: a Tempo push transfer claimed for the
 * request it paid, see voidOwedOnClaim) is never claimed, even in the moment
 * between the mark and the row's own void.
 */
export function claimRefundForSend(id, note = null) { return claimFor(id, note, false); }
function claimFor(id, note, failed) {
  if (USE_PG) {
    return pgWrite("claim", async () => {
      const r = await stateQuery(
        `UPDATE ${T("refunds")} SET status = 'sending', note = $2, resolved_at = NULL, claimed_at = $3, updated_at = ${PG_NOW_MS}
         WHERE id = $1 AND status = 'owed'
           AND NOT EXISTS (SELECT 1 FROM ${T("refund_marks")} m WHERE m.evidence = ${T("refunds")}.evidence AND m.state = 'void')
         RETURNING *`,
        [Number(id), note, Date.now()],
      );
      return applyOrRefresh(r, "id = $1", [Number(id)]);
    }, failed);
  }
  try { return claimRow.run({ id, note, claimedAt: Date.now() }).changes > 0; } catch { return failed; }
}

/**
 * Put a row stuck in `sending` back in the owed queue. Only for a human who
 * has checked the chain and found that nothing left the wallet (no transfer to
 * the payer, nonce not advanced): the next run then verifies and pays it like
 * any other debt. Requires a note saying what was checked. Never touches an
 * owed, paid or void row. Database mode: a Promise of the verdict.
 */
export function releaseStuckSend(id, note) { return releaseFor(id, note, false); }
function releaseFor(id, note, failed) {
  if (!usableNote(note)) return refuse();
  if (USE_PG) {
    return pgWrite("release", async () => {
      const r = await stateQuery(
        `UPDATE ${T("refunds")} SET status = 'owed', note = $2, resolved_at = NULL, claimed_at = NULL, updated_at = ${PG_NOW_MS}
         WHERE id = $1 AND status = 'sending' RETURNING *`,
        [Number(id), note.trim()],
      );
      return applyOrRefresh(r, "id = $1", [Number(id)]);
    }, failed);
  }
  try { return releaseRow.run({ id, note: note.trim() }).changes > 0; } catch { return failed; }
}

function resolvePg(label, id, status, paidTx, note, failed) {
  return pgWrite(label, async () => {
    const r = await stateQuery(
      `UPDATE ${T("refunds")} SET status = $2, paid_tx = $3, note = $4, resolved_at = $5, updated_at = ${PG_NOW_MS}
       WHERE id = $1 AND status IN ('owed', 'sending') RETURNING *`,
      [Number(id), status, paidTx, note, Date.now()],
    );
    return applyOrRefresh(r, "id = $1", [Number(id)]);
  }, failed);
}

const usableNote = (note) => typeof note === "string" && !!note.trim();
// "undefined"/"null" as a STRING is what a sender produces when it reads the
// wrong field off an SDK response. It passes a non-empty check while being
// no evidence at all, in the one column the ledger treats as proof.
const NOT_A_TX = new Set(["undefined", "null", "nan", "false", "0"]);
const usablePaidTx = (tx) => typeof tx === "string" && !!tx.trim() && !NOT_A_TX.has(tx.trim().toLowerCase());

/** Mark a debt repaid. Requires the outbound transaction - a refund without
 *  evidence is a deletion wearing a nicer name. Only `owed` rows transition.
 *  Database mode: a Promise of the verdict. */
export function markRefundPaid(id, paidTx, note = null) { return markPaidFor(id, paidTx, note, false); }
function markPaidFor(id, paidTx, note, failed) {
  if (!usablePaidTx(paidTx)) return refuse();
  if (USE_PG) return resolvePg("paid", id, "paid", paidTx.trim(), note, failed);
  try {
    return resolveRow.run({ id, status: "paid", paidTx: paidTx.trim(), note, resolvedAt: Date.now() }).changes > 0;
  } catch { return failed; }
}

/** Void a debt (bad detection, unreachable payer, dust). Requires a note -
 *  writing off a customer's money silently is exactly what this ledger exists
 *  to prevent. Database mode: a Promise of the verdict. */
export function markRefundVoid(id, note) { return markVoidFor(id, note, false); }
function markVoidFor(id, note, failed) {
  if (!usableNote(note)) return refuse();
  if (USE_PG) return resolvePg("void", id, "void", null, note.trim(), failed);
  try {
    return resolveRow.run({ id, status: "void", paidTx: null, note: note.trim(), resolvedAt: Date.now() }).changes > 0;
  } catch { return failed; }
}

/** Hold a debt as blocked property: its payee is on a sanctions list, so the
 *  money is neither sent nor written off (31 CFR 501.603). Requires a note
 *  (the reason). Only an owed or sending row moves. Database mode: a Promise. */
export function markRefundBlocked(id, note) { return markBlockedFor(id, note, false); }
function markBlockedFor(id, note, failed) {
  if (!usableNote(note)) return refuse();
  if (USE_PG) return resolvePg("blocked", id, "blocked", null, note.trim(), failed);
  try {
    return resolveRow.run({ id, status: "blocked", paidTx: null, note: note.trim(), resolvedAt: Date.now() }).changes > 0;
  } catch { return failed; }
}

/** The latest createdAt a row may have and be remitted at `now`: the
 *  dormancy period (src/refund-dormancy.js) runs from when the debt accrued. */
function dormantBefore(now) { return dormancyStart(now); }
/** A report reference: printable text, 1 to 120 characters. */
export const usableReportRef = (ref) => typeof ref === "string" && /^[\x20-\x7e]{1,120}$/.test(ref.trim()) && !!ref.trim();
/** Record an owed debt as reported and paid to the state as unclaimed
 *  property. Operator only (POST /__operator/refunds/update action "remit"),
 *  never automatic: requires the report reference and a note, moves an OWED
 *  row only (never one being sent, paid, void or blocked), and only once the
 *  dormancy period has run from the row's createdAt. A remitted row is no
 *  longer owed and never moves again. Database mode: a Promise of the verdict. */
export function markRefundRemitted(id, reference, note, now = Date.now()) { return markRemittedFor(id, reference, note, false, now); }
function markRemittedFor(id, reference, note, failed, now = Date.now()) {
  if (!usableReportRef(reference) || !usableNote(note)) return refuse();
  // A landed remit forgets the public unclaimedReport word's memo.
  const landed = (v) => { if (v === true) forgetUnclaimedReportWord(); return v; };
  const text = `unclaimed property remitted, report ${reference.trim()}: ${note.trim()}`;
  const cut = dormantBefore(now);
  if (USE_PG) {
    return pgWrite("remit", async () => {
      const r = await stateQuery(
        `UPDATE ${T("refunds")} SET status = 'remitted', paid_tx = NULL, note = $2, resolved_at = $3, updated_at = ${PG_NOW_MS}
         WHERE id = $1 AND status IN ('owed', 'unclaimed') AND created_at <= $4 RETURNING *`,
        [Number(id), noNul(text), now, cut],
      );
      return applyOrRefresh(r, "id = $1", [Number(id)]);
    }, failed).then(landed);
  }
  try {
    return landed(remitRow.run({ id, note: text, resolvedAt: now, dormantBefore: cut }).changes > 0);
  } catch { return failed; }
}
/** The note an owed Lightning refund moved to `unclaimed` carries. */
export const UNCLAIMED_NOTE = `unclaimed: not claimed within ${LIGHTNING_CLAIM_DAYS} days; held on our books as unclaimed property`;
/** Move an owed Lightning refund whose claim window has ended to `unclaimed`:
 *  still owed on our books and listed for the unclaimed-property report
 *  (src/refund-dormancy.js), never sent by a refund run and never kept. Only
 *  an owed Lightning row past its recorded claimBy moves; the caller has read
 *  the claim store and found no claim of ours to send (src/lightning-refunds.js
 *  sweepUnclaimedLightningRefunds). Database mode: a Promise of the verdict. */
export function markRefundUnclaimed(id, now = Date.now()) {
  if (USE_PG) {
    return pgWrite("unclaimed", async () => {
      const r = await stateQuery(
        `UPDATE ${T("refunds")} SET status = 'unclaimed', note = ${NOTE_CASE("$2")}, resolved_at = $3, updated_at = ${PG_NOW_MS}
         WHERE id = $1 AND status = 'owed' AND network = 'lightning' AND claim_by IS NOT NULL AND claim_by <= $3 RETURNING *`,
        [Number(id), UNCLAIMED_NOTE, now],
      );
      return applyOrRefresh(r, "id = $1", [Number(id)]);
    }, false);
  }
  try { return unclaimRow.run({ id: Number(id), note: UNCLAIMED_NOTE, resolvedAt: now, now }).changes > 0; } catch { return false; }
}
/** The note a reopened Lightning refund carries. */
export const REOPENED_NOTE = "claimed by its buyer after the claim window; owed again";
/** Move an `unclaimed` Lightning refund back to owed on its buyer's valid
 *  claim (src/lightning-refunds.js judgeRefundClaim): the claim window ends
 *  only the wait for a claim, never the buyer's right to it, which lasts until
 *  the row is remitted to the state. Only an unclaimed Lightning row moves.
 *  Database mode: a Promise of the verdict. */
export function reopenUnclaimedRefund(id) {
  if (USE_PG) {
    return pgWrite("reopen-unclaimed", async () => {
      const r = await stateQuery(
        `UPDATE ${T("refunds")} SET status = 'owed', note = ${NOTE_CASE("$2")}, resolved_at = NULL, updated_at = ${PG_NOW_MS}
         WHERE id = $1 AND status = 'unclaimed' AND network = 'lightning' RETURNING *`,
        [Number(id), REOPENED_NOTE],
      );
      return applyOrRefresh(r, "id = $1", [Number(id)]);
    }, false);
  }
  try { return reopenRow.run({ id: Number(id), note: REOPENED_NOTE }).changes > 0; } catch { return false; }
}
/** Owed Lightning debts of buyers past their claim window: [{ id, evidence }],
 *  oldest deadline first, at most `limit`. */
export function lightningPastClaim({ now = Date.now(), limit = 200 } = {}) {
  if (USE_PG && !loaded) return [];
  try { return pastClaimLightningQ.all(now, Math.max(1, Math.min(1000, Number(limit) || 200))).map((r) => ({ id: Number(r.id), evidence: String(r.evidence) })); } catch { return []; }
}

/** Owed and held (blocked, with their status) rows created at or before
 *  `createdBy` (ms), payer included: for the
 *  server-side unclaimed-property report only, which never prints a payer.
 *  Database mode: reads the in-memory mirror. null when the ledger cannot be
 *  read (a failed query, or database mode before the first pull from
 *  Postgres has finished), so a reader never takes a failed read for "none
 *  owed". */
export function owedRowsCreatedBy(createdBy) {
  if (USE_PG && !loaded) return null;
  try { return selectOwedCreatedBy.all(Number(createdBy) || 0); } catch { return null; }
}

/**
 * One operator change to a row (POST /__operator/refunds/update), by verdict:
 *  - "updated": the row moved;
 *  - "invalid": paid without a usable outbound tx, void or release without a
 *    note, or an unknown action (nothing was written);
 *  - "conflict": no row in the state the action moves from (missing, already
 *    resolved, claimed by another run, not sending for a release);
 *  - "store_failed": the store did not confirm the write. In database mode a
 *    statement that timed out may still have landed, so the row is read
 *    before anything is retried.
 * Every mode: a Promise of it.
 */
export async function refundRowUpdate({ id, action, tx, note, reference } = {}) {
  const rowId = Number(id);
  let v;
  if (action === "paid") { if (!usablePaidTx(tx)) return "invalid"; v = await markPaidFor(rowId, tx, note || null, FAILED); }
  else if (action === "void") { if (!usableNote(note)) return "invalid"; v = await markVoidFor(rowId, note, FAILED); }
  else if (action === "claim") v = await claimFor(rowId, note || null, FAILED);
  else if (action === "release") { if (!usableNote(note)) return "invalid"; v = await releaseFor(rowId, note, FAILED); }
  else if (action === "block") { if (!usableNote(note)) return "invalid"; v = await markBlockedFor(rowId, note, FAILED); }
  else if (action === "remit") { if (!usableReportRef(reference) || !usableNote(note)) return "invalid"; v = await markRemittedFor(rowId, reference, note, FAILED); }
  else return "invalid";
  return v === FAILED ? "store_failed" : v ? "updated" : "conflict";
}

/** One row by id, read from the store itself, or null. Throws when it cannot be read. */
export async function refundRowFresh(id) {
  if (USE_PG) { await readyP(); await refreshWhere("id = $1", [Number(id)]); }
  return db.prepare("SELECT * FROM refunds WHERE id = ?").get(Number(id)) || null;
}

/** The row recorded under this evidence (a settle tx or push hash), or null.
 *  Database mode: from the mirror (this process's landed writes, plus other
 *  containers' writes as of the last refresh). */
/** A crawl remainder row's base settlement row status ("paid", "owed", ...), or
 *  null for any other row or a base not on the books. refund-run pays a
 *  remainder only after its base is paid. */
export function crawlRemainderBaseStatus(row) {
  const base = crawlRemainderBaseOf(row);
  if (!base) return null;
  try { return selectByEvidence.get(evidenceKey(base))?.status || null; } catch { return null; }
}
export function refundByEvidence(evidence) {
  try { return (typeof evidence === "string" && evidence.trim() && selectByEvidence.get(evidenceKey(evidence))) || null; } catch { return null; }
}
/** The USD of a settlement's unread-share row (`<tx>#unread`) unless it is
 *  void: the part the ledger took off the settlement's own row
 *  (src/refund-settled-amount.js reads it off the sale). 0 when there is none. */
export function unreadShareUsdOf(tx) {
  const row = refundByEvidence(`${tx}${CRAWL_UNREAD_SUFFIX}`);
  return row && row.status !== "void" ? Number(row.priceUsd) || 0 : 0;
}
// Every debt of one settlement transaction: the row keyed on the transaction
// itself, and the rows keyed `<tx>#<authorization nonce>` (one per payment,
// where several payments settled in one transaction: src/referral-gate.js
// referralRefundEvidence). An exact key and one bounded index range ("#" to
// the character after it), never a pattern: `tx` is one whole hash.
const selectByTransaction = db.prepare("SELECT * FROM refunds WHERE evidence = ? OR (evidence >= ? AND evidence < ?) ORDER BY id ASC LIMIT 50");
// An EVM hash matches its rows in any spelling (the lowercase index).
const selectByTransactionLc = db.prepare("SELECT * FROM refunds WHERE lower(evidence) = ? OR (lower(evidence) >= ? AND lower(evidence) < ?) ORDER BY id ASC LIMIT 50");
// Database mode: reads the in-memory mirror, as refundByEvidence does.
export function refundsByTransaction(tx) {
  const t = typeof tx === "string" ? tx.trim() : "";
  if (!t || t.includes("#")) return [];
  if (EVM_HEX_EVIDENCE.test(t)) {
    const lc = t.toLowerCase();
    try { return selectByTransactionLc.all(lc, `${lc}#`, `${lc}$`); } catch { return []; }
  }
  try { return selectByTransaction.all(t, `${t}#`, `${t}$`); } catch { return []; }
}

/**
 * refundByEvidence for a decision another container may have just changed (a
 * refund marked sending or paid there): the mirror pulls once first, bounded
 * at `ms` so a slow database never holds the caller, then answers. File mode
 * answers from the mirror alone.
 */
export async function refundByEvidenceFresh(evidence, { ms = 1500 } = {}) {
  if (USE_PG) {
    await Promise.race([refundLedgerRefresh().catch(() => 0), new Promise((r) => setTimeout(r, ms).unref?.())]);
  }
  return refundByEvidence(evidence);
}

/** A debt booked for a payment that has since been claimed for the request it
 *  paid (a Tempo push transfer refused on input, then presented again and
 *  served): void it, so the buyer is never both served and refunded. Requires
 *  a note like every void; touches an OWED row only. Returns true when a row
 *  was voided (database mode: a Promise of it). Database mode: the evidence
 *  is marked void even when no row exists yet, so a debt for it that lands
 *  later (from another container's dead-letter) books nothing. */
export function voidOwedOnClaim(evidence, note) {
  if (typeof evidence !== "string" || !evidence.trim() || !note || typeof note !== "string" || !note.trim()) return refuse();
  evidence = evidenceKey(evidence);
  if (USE_PG) {
    return owedChange("void-on-claim", "void", [evidence.trim(), noNul(note.trim()), Date.now()]);
  }
  try { return voidOwedByEvidence.run({ evidence: evidence.trim(), note: note.trim(), resolvedAt: Date.now() }).changes > 0; } catch { return false; }
}

/** What a void row's note gains once its stored answer went out on a resend. */
export const RESEND_ANSWER_SENT = "answer sent";
/**
 * The void a resend of a charged, undelivered answer takes before that answer
 * is served (src/server.js onReplay). Like voidOwedOnClaim, except that it
 * lands now or not at all: a write the database did not confirm is NOT kept
 * for a later replay, because the buyer is then asked to retry and may never
 * do so, and a void landing after the stored answer has expired would leave
 * them charged, unserved and unrefunded. What IS kept (dead-lettered) for such
 * a write is its undo (`unserve`): the write may have landed in part or in
 * full before the connection failed, so once the database answers a void mark
 * over a still-owed row is taken back and a row voided under this void's own
 * note is owed again. A retry that arrives first lands the undo ahead of its
 * own void (every write drains the dead-letter first) and is served.
 *
 * Each call's void carries a mark of its own after the note (" [attempt
 * <8 hex>]"), and its undo matches that exact note. Two resends of one
 * payment that arrive together both read the row owed and would otherwise
 * write the same note: when one void is confirmed (its answer goes out) and
 * the other's write fails, the second's undo would find the first's void
 * under "its" note and put a served row back to owed. With the mark, an undo
 * takes back only the void its own call wrote. `attempt` is a test seam.
 * File mode: one synchronous statement, which lands or throws.
 */
const RESEND_ATTEMPT_RE = / \[attempt [0-9a-f]{8}\]$/;
export function voidOwedOnResend(evidence, note, { attempt = null } = {}) {
  if (typeof evidence !== "string" || !evidence.trim() || !note || typeof note !== "string" || !note.trim()) return refuse();
  evidence = evidenceKey(evidence);
  if (!USE_PG) return voidOwedOnClaim(evidence, note);
  const id = typeof attempt === "string" && /^[0-9a-f]{8}$/.test(attempt) ? attempt : randomBytes(4).toString("hex");
  const ev = evidence.trim(), n = `${noNul(note.trim())} [attempt ${id}]`;
  const prior = String(refundByEvidence(ev)?.note || "") || null;
  const full = prior ? `${prior}; ${n}` : n;
  return writer.write("void-on-resend", async () => {
    const r = await runOwedChange("void", [ev, n, Date.now()]);
    return applyOrRefresh(r, "evidence = $1", [ev]);
  }, { onFail: () => { owedChange("unserve-resend", "unserve", [ev, full, prior]).catch(() => {}); } });
}

/** A resend served from a row that was ALREADY void under a resend's note
 *  (voided by an earlier attempt whose answer never went out): the note says
 *  the answer was sent, so that attempt's undo no longer matches the row.
 *  True when the note was rewritten; database mode: a Promise of it. */
export function noteResendAnswerSent(evidence, row, note) {
  const held = typeof row?.note === "string" ? row.note : "";
  // The note as the resend's void wrote it: with its attempt mark, or
  // without one (a row voided by a build that wrote none, or in file mode).
  const base = held.replace(RESEND_ATTEMPT_RE, "");
  if (row?.status !== "void" || !note || !(base === note || base.endsWith(`; ${note}`))) return refuse();
  return renoteVoidRefund(evidence, held, `${held}; ${RESEND_ANSWER_SENT}`);
}

/** The void a Tempo push claim takes BEFORE its handler runs, so a refund
 *  send and a serve can never both win one debt: one guarded UPDATE (status
 *  owed), serialized with claimRefundForSend's on the row. True when this call
 *  voided the row (database mode: a Promise of it); false when there is no
 *  owed row, and then refundByEvidence reads what is there (in database mode
 *  re-read from Postgres for this evidence). Writes no evidence mark: a debt
 *  that lands later for a run that then fails must still book. */
export function voidOwedForServe(evidence, note) {
  if (typeof evidence !== "string" || !evidence.trim() || !note || typeof note !== "string" || !note.trim()) return refuse();
  evidence = evidenceKey(evidence);
  if (USE_PG) return owedChange("void-for-serve", "hold", [evidence.trim(), noNul(note.trim()), Date.now()]);
  try { return voidOwedByEvidence.run({ evidence: evidence.trim(), note: note.trim(), resolvedAt: Date.now() }).changes > 0; } catch { return false; }
}

/** Undo a voidOwedForServe whose run was not served: the row, while it is
 *  still void with exactly the note `held`, is owed again with `httpStatus`
 *  (499 with `hangupReason` for a disconnect) and the note `note`. Never
 *  touches an owed, sending or paid row. True when it did; database mode: a
 *  Promise of it. */
export function reopenHeldClaim(evidence, { held, httpStatus, hangupReason = null, note } = {}) {
  const st = Number(httpStatus);
  if (typeof evidence !== "string" || !evidence.trim() || !held || !note || !Number.isInteger(st) || st < 400) return refuse();
  const ev = evidenceKey(evidence);
  const reason = st === 499 && hangupReason ? String(hangupReason).slice(0, 40) : null;
  const n = String(note).slice(0, 200);
  if (USE_PG) return owedChange("reopen-held", "reopen", [ev, held, st, noNul(reason), noNul(n)]);
  try { return reopenHeld.run({ evidence: ev, held, httpStatus: st, hangupReason: reason, note: n }).changes > 0; } catch { return false; }
}

/** Rewrite a VOID row's note from `from` to `to`, exactly once (a held push
 *  claim that was served: reopenHeldClaim then no longer matches it). True
 *  when it did; database mode: a Promise of it. */
export function renoteVoidRefund(evidence, from, to) {
  const ev = evidenceKey(String(evidence || ""));
  if (!ev || !from || !to) return refuse();
  if (USE_PG) return owedChange("renote-void", "renoteVoid", [ev, from, noNul(String(to).slice(0, 200))]);
  try { return renoteVoid.run({ evidence: ev, from, to: String(to).slice(0, 200) }).changes > 0; } catch { return false; }
}

/** A second debt on a transaction whose row was voided because its call was
 *  served: the answer it served was partial (a stream this server's own time
 *  limit cut, src/stream-cap-cut.js), so `priceUsd`, the part not delivered,
 *  is owed. The row is the one the transaction already has (its evidence is
 *  unique): while it is still void with exactly the note `from`, it is owed
 *  again at `priceUsd` with `note`, once (its note no longer matches). Never
 *  touches an owed, sending or paid row: an owed one already repays the whole
 *  charge, a sent one sent it. True when it did; database mode: a Promise. */
export function owePartOfVoid(evidence, { from, priceUsd, note } = {}) {
  const ev = evidenceKey(String(evidence || ""));
  const usd = usd6(Number(priceUsd));
  if (!ev || typeof from !== "string" || !from || !(usd >= 0.000001) || typeof note !== "string" || !note.trim()) return refuse();
  const n = noNul(note.trim().slice(0, 200));
  if (USE_PG) return owedChange("owe-part-of-void", "owePart", [ev, from, usd, n]);
  try { return owePartOfVoidRow.run({ evidence: ev, from, priceUsd: usd, note: n }).changes > 0; } catch { return false; }
}

/** Rewrite an OWED row's note from `from` to `to`, exactly once: the row
 *  changes only while its note currently reads `from`. Returns true
 *  when it did (so a caller can act once per transition); database mode: a
 *  Promise of it. */
export function renoteOwedRefund(evidence, from, to) {
  evidence = evidenceKey(String(evidence || ""));
  if (USE_PG) {
    const ev = evidence;
    if (!ev) return refuse();
    return owedChange("renote", "renote", [ev, from, noNul(to)]);
  }
  try { return renoteOwed.run({ evidence, from, to }).changes > 0; } catch { return false; }
}

/** Turn an OWED row whose note reads `from` into a disconnect debt (http 499,
 *  `hangupReason`, `append` added to the note), so the refund planner's
 *  hang-up holds apply to it. Never touches a sending, paid or void row.
 *  Returns true when it did; database mode: a Promise of it. */
export function promoteOwedToHangup(evidence, { from, hangupReason, append } = {}) {
  if (typeof evidence !== "string" || !evidence.trim() || !from || !append) return refuse();
  const ev = evidenceKey(evidence);
  const reason = hangupReason ? String(hangupReason).slice(0, 40) : null;
  const add = String(append).slice(0, 120);
  if (USE_PG) {
    return owedChange("promote-hangup", "promote", [ev, from, noNul(reason), noNul(add)]);
  }
  try {
    return promoteHangup.run({ evidence: ev, from, append: add, hangupReason: reason }).changes > 0;
  } catch { return false; }
}

/** An OWED row whose note is exactly `from` takes a handler's failure status
 *  (>= 400, never 499: disconnects go through promoteOwedToHangup) and gains
 *  `append` in its note. Rows being sent, paid or void are never touched.
 *  True when the row changed; database mode: a Promise of it. */
export function restateOwedAsHandlerFailure(evidence, { from, httpStatus, append } = {}) {
  const st = Number(httpStatus);
  if (typeof evidence !== "string" || !evidence.trim() || !from || !append || !Number.isInteger(st) || st < 400 || st === 499) return refuse();
  const ev = evidenceKey(evidence);
  const add = String(append).slice(0, 120);
  if (USE_PG) {
    return owedChange("restate-failure", "restate", [ev, from, st, noNul(add)]);
  }
  try {
    return restateHandlerFailure.run({ evidence: ev, from, append: add, httpStatus: st }).changes > 0;
  } catch { return false; }
}

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function refundTotals() {
  try {
    const out = { owed: { n: 0, usd: 0 }, paid: { n: 0, usd: 0 }, void: { n: 0, usd: 0 } };
    out.sending = { n: 0, usd: 0 };   // in-flight or stuck mid-send; needs a human
    out.blocked = { n: 0, usd: 0 };   // payee listed: held as blocked property, never sent
    out.remitted = { n: 0, usd: 0 };  // reported and paid to the state as unclaimed property
    for (const r of totalsQ.all()) {
      if (out[r.status]) out[r.status] = { n: r.n, usd: Number((r.usd || 0).toFixed(6)), synthetic: r.synth || 0 };
    }
    return out;
  } catch { return { owed: { n: 0, usd: 0 }, paid: { n: 0, usd: 0 }, void: { n: 0, usd: 0 } }; }
}

/**
 * One word for the alarm: is anyone waiting on money we owe them?
 *  - "stuck": a row has sat in `sending` past `stuckMinutes` (a run takes
 *    seconds per row), so a human must check the chain and resolve it.
 *  - "aging": a debt has been owed longer than `owedHours`. Debts held for
 *    review (hang-up budget denials) count too: 44 of them sat unnoticed for
 *    a day before this alarm existed.
 *  - "owed": a buyer's debt (not one of our synthetic rows) has stood past
 *    `noticeMinutes`, a short grace in which a Tempo push debt can still be
 *    voided by its claim on retry. Every debt is repaid by a dispatched run,
 *    so every one pages, not only an old one.
 *  - "ok" otherwise; "unknown" if the ledger cannot be read (in database
 *    mode, also until the first pull from Postgres has finished).
 * Counts are for the operator view only; the public view is the word.
 *
 * `ownPayer(payer)`: true for a payer that is one of our own (a wallet of
 * ours on any rail, the CI burner, our own credits key). A debt to one is
 * money we would send to ourselves: nobody is waiting on it, so it makes none
 * of the words owed, aging or overdue, however old it is. The row itself is
 * recorded, listed and repaid as any other; only this word leaves it out, and
 * `ownOwedCount` says how many there are. A sending row stuck past its bound
 * still reads stuck, whoever it pays: that is a send to check on the chain.
 * A predicate that throws reads as "not ours", so the alarm still rings.
 */
export function refundAlarmStatus({ owedHours = 48, stuckMinutes = 30, noticeMinutes = 15, overdueDays = OWED_REFUND_OVERDUE_DAYS, awaitingClaim = null, ownPayer = null, now = Date.now() } = {}) {
  if (USE_PG && !loaded) return { status: "unknown" };
  try {
    const isOwn = typeof ownPayer === "function" ? (p) => { try { return p != null && p !== "" && ownPayer(p) === true; } catch { return false; } } : null;
    // With our own payers named: the same three reads, each without their rows.
    const less = (before, { buyersOnly }) => {
      let n = 0, oldest = null, own = 0;
      const payers = new Set();
      for (const g of owedByPayerQ.all(before)) {
        if (isOwn(g.payer)) { own += g.n; continue; }
        if (buyersOnly && g.synthetic) continue;
        n += g.n; if (g.payer != null) payers.add(g.payer);
        if (g.oldest != null && (oldest === null || g.oldest < oldest)) oldest = g.oldest;
      }
      return { n, oldest, buyers: payers.size, own };
    };
    const owed = isOwn ? less(now - owedHours * 3600_000, { buyersOnly: false }) : oldestOwedQ.get(now - owedHours * 3600_000);
    const stuck = stuckSendingQ.get(now - stuckMinutes * 60_000);
    const notice = isOwn ? less(now - noticeMinutes * 60_000, { buyersOnly: true }) : owedNoticeQ.get(now - noticeMinutes * 60_000);
    // A buyer's debt owed longer than overdueDays: the promise is a review
    // within OWED_REFUND_REVIEW_DAYS (src/settle-first-copy.js), so it pages
    // as overdue before that passes. A Lightning debt the claim store says is
    // waiting on its buyer's claim (`awaitingClaim`: payment hashes, read by
    // the caller, overdueLightningEvidence) waits on the buyer, not on us: it
    // stays owed (and aging) but is not overdue.
    const overdue = isOwn ? less(now - overdueDays * 86_400_000, { buyersOnly: true }) : overdueOwedQ.get(now - overdueDays * 86_400_000);
    const waiting = awaitingClaimCount(awaitingClaim, now - overdueDays * 86_400_000);
    const overdueN = Math.max(0, overdue.n - waiting);
    const status = stuck.n > 0 ? "stuck" : overdueN > 0 ? "overdue" : owed.n > 0 ? "aging" : notice.n > 0 ? "owed" : "ok";
    // Lightning refunds whose claim window ended unclaimed: not owed to a
    // claim any more (no word reads them), held on our books as unclaimed
    // property; counted for the operator.
    const unclaimed = unclaimedQ.get();
    return { status, owedHours, stuckMinutes, noticeMinutes, overdueDays, agingCount: owed.n, stuckCount: stuck.n, overdueCount: overdueN, awaitingClaimCount: waiting,
      unclaimedCount: Number(unclaimed?.n) || 0, unclaimedUsd: Number((Number(unclaimed?.usd) || 0).toFixed(6)),
      owedCount: notice.n, owedBuyers: notice.buyers,
      // Owed rows of any age that pay one of our own, left out of every count above.
      ...(isOwn ? { ownOwedCount: less(now + 1, { buyersOnly: false }).own } : {}),
      oldestOwedHours: owed.oldest ? Math.floor((now - owed.oldest) / 3600_000) : null };
  } catch { return { status: "unknown" }; }
}

/** The overdue Lightning debts' payment hashes (owed, a buyer's, owed longer
 *  than overdueDays), oldest first, at most `limit`: the hashes the caller
 *  looks up in the claim store before reading refundAlarmStatus. */
export function overdueLightningEvidence({ overdueDays = OWED_REFUND_OVERDUE_DAYS, now = Date.now(), limit = 200 } = {}) {
  if (USE_PG && !loaded) return [];
  try { return overdueLightningQ.all(now - overdueDays * 86_400_000, Math.max(1, Math.min(1000, Number(limit) || 200))).map((r) => String(r.evidence)); } catch { return []; }
}
// How many of the overdue Lightning debts are in `awaiting` (a Set or list of
// payment hashes): read from the same rows, so a hash that is not an overdue
// owed Lightning row of a buyer counts for nothing.
function awaitingClaimCount(awaiting, before) {
  const set = awaiting instanceof Set ? awaiting : Array.isArray(awaiting) ? new Set(awaiting) : null;
  if (!set || !set.size) return 0;
  let n = 0;
  for (const hash of set) if (typeof hash === "string" && hash) n += Number(overdueLightningCountQ.get(before, hash)?.n) || 0;
  return n;
}

const selectCreatedBetween = db.prepare(
  "SELECT id, evidence, slug, network, priceUsd, httpStatus, synthetic, status, createdAt, wire FROM refunds WHERE createdAt >= ? AND createdAt < ? ORDER BY id ASC LIMIT ?"
);
/** Debts recorded in [sinceMs, untilMs), WITHOUT the payer column: the
 *  reconciliation job reads this and publishes counts, and nothing it holds
 *  should be able to leak an address. Bounded by `limit`. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function refundsCreatedBetween(sinceMs, untilMs = Date.now(), { limit = 5000 } = {}) {
  try { return selectCreatedBetween.all(Number(sinceMs) || 0, Number(untilMs) || Date.now(), limit); } catch { return []; }
}
const selectOldestCreated = db.prepare("SELECT MIN(createdAt) AS t FROM refunds");
/** The oldest row's createdAt, or null for an empty ledger: where a walk by
 *  createdAt starts, instead of the epoch. Same mirror as refundsCreatedBetween. */
export function oldestRefundCreatedAt() {
  try { const t = selectOldestCreated.get()?.t; return Number.isFinite(Number(t)) && t != null ? Number(t) : null; } catch { return null; }
}

// A payer's OWN rows, for identity-bound surfaces only (my-usage, the weekly
// digest): the caller has already proved the address. EVM addresses match
// case-insensitively (hex); every other address matches exactly, because
// base58/base32 rails are case-sensitive and must never be folded.
const selectForPayerExact = db.prepare(
  "SELECT evidence, network, priceUsd, status, paidTx, createdAt, resolvedAt FROM refunds WHERE payer = ? ORDER BY id DESC LIMIT ?"
);
const selectForPayerEvm = db.prepare(
  "SELECT evidence, network, priceUsd, status, paidTx, createdAt, resolvedAt FROM refunds WHERE lower(payer) = ? ORDER BY id DESC LIMIT ?"
);
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function refundsForPayer(payer, { limit = 50 } = {}) {
  const p = typeof payer === "string" ? payer.trim() : "";
  if (!p) return [];
  const n = Math.max(1, Math.min(500, Number(limit) || 50));
  try {
    return /^0x[0-9a-fA-F]{40}$/.test(p) ? selectForPayerEvm.all(p.toLowerCase(), n) : selectForPayerExact.all(p, n);
  } catch { return []; }
}

/** Test seam (file mode): a row written exactly as an earlier build wrote it. */
export function __insertRefundVerbatim({ evidence, slug = "legacy", network = null, payer = null, priceUsd = 0 } = {}) {
  return db.prepare("INSERT INTO refunds (evidence, slug, network, payer, priceUsd, createdAt) VALUES (?, ?, ?, ?, ?, ?)").run(evidence, slug, network, payer, priceUsd, Date.now()).changes > 0;
}

/** Test seam. Database mode: a Promise, and the Postgres table is emptied too. */
export function __resetRefunds() {
  if (USE_PG) {
    return enqueue(async () => {
      await readyP();
      await stateQuery(`DELETE FROM ${T("refunds")}`);
      db.exec("DELETE FROM refunds");
      if (fileDb) fileDb.exec("DELETE FROM refunds");
    });
  }
  db.exec("DELETE FROM refunds");
}

// Operator heap read (/__operator/heap.json `stores`).
registerSqliteStore("refund-ledger.db", () => db, { note: "refund ledger (in memory with a state database)" });
registerSqliteStore("refund-ledger.fileDb", () => fileDb, { note: "refund ledger write-through file" });


/**
 * Retention (src/ledger-retention.js): resolved debts (paid or void) created
 * before `cutoffMs`, and rows remitted as unclaimed property whose remit
 * (resolvedAt) is before `remittedBefore` (five years after the report; none
 * when it is not given). An owed, sending or blocked row is never removed (a
 * blocked row is held property, kept as long as it is blocked). Counts only
 * unless `apply` is true. Resolves { due, removed }.
 */
export async function pruneResolvedRefundsBefore(cutoffMs, { apply = false, remittedBefore = 0 } = {}) {
  const cut = Math.floor(Number(cutoffMs));
  if (!Number.isFinite(cut) || cut <= 0) throw new Error("a cutoff time is required");
  const rcut = Math.max(0, Math.floor(Number(remittedBefore) || 0));
  if (USE_PG) {
    const where = `((created_at < $1 AND status IN ('paid', 'void')) OR (status = 'remitted' AND resolved_at IS NOT NULL AND resolved_at < $2))`;
    const due = Number((await stateQuery(`SELECT count(*)::bigint AS n FROM ${T("refunds")} WHERE ${where}`, [cut, rcut])).rows[0].n);
    if (!apply || !due) return { due, removed: 0 };
    const r = await stateQuery(`DELETE FROM ${T("refunds")} WHERE ${where}`, [cut, rcut]);
    for (const h of [db, fileDb]) if (h) { try { h.prepare(`DELETE FROM refunds WHERE ${LOCAL_PRUNE}`).run(cut, rcut); } catch { /* the table is the record */ } }
    return { due, removed: r.rowCount };
  }
  const due = Number(db.prepare(`SELECT count(*) AS n FROM refunds WHERE ${LOCAL_PRUNE}`).get(cut, rcut).n);
  if (!apply || !due) return { due, removed: 0 };
  return { due, removed: db.prepare(`DELETE FROM refunds WHERE ${LOCAL_PRUNE}`).run(cut, rcut).changes };
}
const LOCAL_PRUNE = "(createdAt < ? AND status IN ('paid', 'void')) OR (status = 'remitted' AND resolvedAt IS NOT NULL AND resolvedAt < ?)";
