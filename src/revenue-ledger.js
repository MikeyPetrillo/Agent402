// All-time revenue ledger — "how much has this service ACTUALLY earned,
// since the beginning?" answered from on-chain ground truth, persistently.
//
// The live /revenue view reads a few recent hours per refresh; this module
// owns the rest of history: a ledger table in the state database (with a
// Redis journal for rows written while it is unreachable; a local SQLite
// file without one) of every inbound stablecoin transfer to the revenue
// wallet on every rail, each row classified with the scanners' shared rule
// (external = not our burner + per-call-sized). A background loop backfills
// from the wallet's first funding (LEDGER_EPOCH) in polite chunked
// eth_getLogs sweeps, persisting a per-chain cursor as it goes — restarts
// resume, they never rescan, then keeps tailing the head. Solana walks
// getSignaturesForAddress from the newest back to the last one handled and
// saves its place, so a tick cut short resumes where it stopped. Stellar
// forward-pages Horizon /payments with one ascending cursor. SUM(external) is the all-time revenue figure; every row
// keeps its tx id, so the number stays independently verifiable.
//
// Zero config: runs whenever /data exists (i.e., prod) or when
// REVENUE_LEDGER=true forces it (local/dev); CI test boots have neither, so
// tests never hammer public RPCs.
//
// With STATE_DATABASE_URL set the transfers and cursors live in the state
// database and the SQLite file is a local read mirror of them (see "The
// ledger in the state database" below); without it nothing here changes.
import { dataRoot } from "./data-root.js";
import { readJsonCapped } from "./capped-body.js";
import Database from "better-sqlite3";
import { openPrivateDatabase } from "./private-file.js";
import { leased, stateDbEnabled, stateQuery, stateDbSchema, withStateTx, importOnce, trackStoreReady, withSchemaLock } from "./state-db.js";
import { retryingLoad } from "./store-retry.js";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { REVENUE_LEDGER_SYNC_MS } from "./refresh-cadence.js";
import {
  EVM, SOLANA_RPCS, logUsd, rpcCall, pad, TRANSFER_TOPIC, USDC_SOL_MINT,
  MAX_CALL_USD, OUR_EVM_WALLETS, OUR_SOLANA_WALLETS, OUR_STELLAR_WALLETS, OUR_ALGORAND_WALLETS, USDC_ISSUER,
  getJsonAcross, ALGORAND_INDEXER_BASES, isRateLimitError,
} from "./revenue-live.js";
import { isRetiredNetwork } from "./rails.js";
import { usdcDeltaForOwner, payerFromMeta, isExternalPayment } from "../scripts/revenue-scan-solana.js";
import { isOverCapPurchase, setOutsideSaleLookup } from "./inbound-external.js";
import { solanaHistoryRead } from "./solana-history-rpc.js";
import { evmLogsRead } from "./evm-logs-rpc.js";
import { awsMarketplaceSales, cardSales, externalTempoPaymentsSteps, gatewayBatchedPayments, lightningSales, mppCardPayments, outsideSaleUsdByTx, privateRailBuyersByTx } from "./sales-ledger.js";
import { createBlockClock, rpcHeaderReader, dateFromAnchors } from "./block-clock.js";
import { NOMINAL_BLOCK_MS, blockMs, blocksForSeconds, refreshBlockMs, blockTimeChanges } from "./chain-block-time.js";
import { registerMemoryStore, registerSqliteStore } from "./memory-stores.js";
import { enableWal } from "./sqlite-wal.js";
import { associatedTokenAccount } from "./solana-token-accounts.js";

setOutsideSaleLookup(outsideSaleUsdByTx);

// The `from` of a mint; such a transfer settled no call (syncEvmChain).
const ZERO_EVM_ADDRESS = "0x0000000000000000000000000000000000000000";

const HAS_DATA_DIR = existsSync("/data");
const DB_PATH = process.env.REVENUE_LEDGER_DB || join(dataRoot(), "agent402-revenue.db");
const USE_PG = stateDbEnabled();
export const ledgerPersistent = HAS_DATA_DIR || Boolean(process.env.REVENUE_LEDGER_DB) || USE_PG;

// Before the wallet's first funding (service launched 2026-06-12; margin
// back to May). Per-chain block time turns this into a start block, so no
// per-chain block numbers need hardcoding. Env-overridable per chain with
// an absolute block: REVENUE_LEDGER_FROM_BASE=31000000 etc.
const LEDGER_EPOCH_MS = Date.parse(process.env.REVENUE_LEDGER_EPOCH || "2026-05-20T00:00:00Z");
// EVM rows carry no chain timestamp, so ledgerDaily DATES THEM FROM BLOCK
// HEIGHT using these. A chain missing from this table fell back to 2000ms, and
// every chain that fell back is exactly the set that went missing from
// /revenue: a settle 20h old on Monad (real 302ms blocks, assumed 2000ms) was
// filed ~80 HOURS in the past, so it never appeared on the day it happened.
// The rows were there the whole time, under the wrong date.
//
// Measured 2026-08-01 by sampling 5,000 blocks per chain and dividing by the
// elapsed timestamps, not taken from docs:
//   base 2000 · arbitrum 249 · optimism 2000 · avalanche 1136
//   celo 1000 · sei 448 · monad 302
// New rows no longer depend on this at all (syncEvmChain now stores the real
// block timestamp); it remains only to date rows recorded before that landed.
// The table lives in src/chain-block-time.js; each entry here reads the rate
// in force now (Base: 2 s, then 200 ms from its Denim activation, or from the
// first measured sample past it), so a count taken from it stays time-correct.
export const LEDGER_BLOCK_MS = Object.freeze(Object.defineProperties({}, Object.fromEntries(
  Object.keys(NOMINAL_BLOCK_MS).map((k) => [k, { enumerable: true, get: () => blockMs(k) }]),
)));
const msPerBlock = (chain) => blockMs(chain);

const db = openPrivateDatabase(Database, DB_PATH);
enableWal(db);
db.exec(`
CREATE TABLE IF NOT EXISTS transfers (
  chain    TEXT NOT NULL,
  wallet   TEXT NOT NULL,
  txid     TEXT NOT NULL,   -- EVM: txHash:logIndex · Solana: signature
  tx_hash  TEXT NOT NULL,
  block    INTEGER,          -- EVM block / Solana slot
  when_ts  INTEGER,          -- unix seconds when the chain reports it (Solana)
  payer    TEXT,
  usd      REAL NOT NULL,
  asset    TEXT NOT NULL,
  external INTEGER NOT NULL,
  PRIMARY KEY (chain, wallet, txid)
);
CREATE INDEX IF NOT EXISTS idx_transfers_ext ON transfers (wallet, external, chain);
-- ledgerRecent() runs once per rail at boot (revenueSnapshot warm) and asks for
-- the newest 8 transfers by (chain, wallet) ordered by block, then when_ts. With
-- only the (wallet, external, chain) index every call sorted a wallet's whole
-- history: 2.05 s of the boot event loop on prod (first-import CPU profile,
-- 2026-08-25). This index answers it as an ordered scan of 8 rows.
CREATE INDEX IF NOT EXISTS idx_transfers_recent ON transfers (chain, wallet, block DESC, when_ts DESC);
-- The buyer figures fold external Tempo settlements in from the sales ledger
-- and skip any whose tx is already a transfer here; this answers that lookup.
CREATE INDEX IF NOT EXISTS idx_transfers_txhash ON transfers (tx_hash);
-- The block anchors that date a chain's undated rows (datedPoints: its dated
-- rows grouped by block) walk this index in block order. On the other indexes
-- the read scanned the chain's whole history into a temp b-tree, inside one
-- step of a sliced read (about 17 ms at 400k rows).
CREATE INDEX IF NOT EXISTS idx_transfers_dated ON transfers (chain, block, when_ts) WHERE when_ts IS NOT NULL AND block IS NOT NULL;
CREATE TABLE IF NOT EXISTS cursors (
  chain      TEXT NOT NULL,
  wallet     TEXT NOT NULL,
  next_block INTEGER,        -- EVM: next fromBlock to scan
  newest_sig TEXT,           -- Solana: incremental anchor
  backfilled INTEGER DEFAULT 0, -- Solana: paged to account genesis
  caught_up  INTEGER DEFAULT 0,
  updated_ts INTEGER,
  PRIMARY KEY (chain, wallet)
);`);

// Ledger-wide one-shot migrations, keyed so each runs once per database.
db.exec(`CREATE TABLE IF NOT EXISTS ledger_meta (key TEXT PRIMARY KEY, value TEXT)`);
export function runLedgerMigrations() {
  const has = (k) => Boolean(db.prepare("SELECT 1 FROM ledger_meta WHERE key = ?").get(k));
  const mark = (k) => db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)").run(k, new Date().toISOString());
  const applied = [];
  // 2026-09-09: the Algorand scanner skipped one full descending page per
  // walk, so rows below the live cursor were never read. Reset the cursor
  // once; the next ticks re-walk the account (a few pages) and the transfers
  // primary key makes the re-read a no-op for everything already held.
  if (!has("algorand-rescan-2026-09-09")) {
    const r = db.prepare("UPDATE cursors SET next_block = 0, newest_sig = NULL, caught_up = 0 WHERE chain = 'algorand'").run();
    mark("algorand-rescan-2026-09-09");
    applied.push(`algorand-rescan-2026-09-09 (${r.changes} cursor row${r.changes === 1 ? "" : "s"} reset)`);
  }
  return applied;
}
for (const line of runLedgerMigrations()) console.log(`revenue-ledger: migration ${line}`);


const upsertTransfer = db.prepare(`INSERT OR IGNORE INTO transfers
  (chain, wallet, txid, tx_hash, block, when_ts, payer, usd, asset, external)
  VALUES (@chain, @wallet, @txid, @tx_hash, @block, @when_ts, @payer, @usd, @asset, @external)`);
const getCursor = db.prepare("SELECT * FROM cursors WHERE chain = ? AND wallet = ?");
const putCursor = db.prepare(`INSERT INTO cursors (chain, wallet, next_block, newest_sig, backfilled, caught_up, updated_ts)
  VALUES (@chain, @wallet, @next_block, @newest_sig, @backfilled, @caught_up, @updated_ts)
  ON CONFLICT (chain, wallet) DO UPDATE SET
    next_block = excluded.next_block, newest_sig = excluded.newest_sig,
    backfilled = excluded.backfilled, caught_up = excluded.caught_up, updated_ts = excluded.updated_ts`);

// ---------------------------------------------------------------------------
// The ledger in the state database (STATE_DATABASE_URL set)
// ---------------------------------------------------------------------------
// With a database the transfers and cursors live in two tables of the state
// schema and the SQLite file above becomes a LOCAL READ MIRROR of them: filled
// from the tables at the first load (trackStoreReady, so the server waits
// before it listens) and refreshed after every sync tick, so every reader
// below keeps its synchronous signature and its SQL unchanged. The sync loop
// reads its cursors from the tables (the truth, which another container may
// have advanced), writes a chunk's transfers and its cursor in ONE transaction
// (a cursor never advances past rows that are not stored), then applies the
// same rows to the mirror. The file is imported into the tables once
// (insert-if-absent, so two containers booting at once are safe); after that
// it is a mirror, and on a container without the volume it is a scratch file
// rebuilt from the tables at boot. A rollback to the build that reads the
// file alone resumes from the file's own cursors, and the primary key makes
// its rescan a no-op for every row it already holds.
//
// The SQLite-era migrations above (ledger_meta, user_version) keep running
// on the file: every row they would touch was migrated before the import.
const T = (t) => `${stateDbSchema()}.${t}`;
const PG_DDL = () => `
  CREATE TABLE IF NOT EXISTS ${T("revenue_transfers")} (
    seq      BIGSERIAL,
    chain    TEXT NOT NULL,
    wallet   TEXT NOT NULL,
    txid     TEXT NOT NULL,
    tx_hash  TEXT NOT NULL,
    block    BIGINT,
    when_ts  BIGINT,
    payer    TEXT,
    usd      DOUBLE PRECISION NOT NULL,
    asset    TEXT NOT NULL,
    external SMALLINT NOT NULL,
    PRIMARY KEY (chain, wallet, txid)
  );
  CREATE INDEX IF NOT EXISTS revenue_transfers_seq ON ${T("revenue_transfers")} (seq);
  CREATE TABLE IF NOT EXISTS ${T("revenue_cursors")} (
    chain      TEXT NOT NULL,
    wallet     TEXT NOT NULL,
    next_block BIGINT,
    newest_sig TEXT,
    backfilled SMALLINT NOT NULL DEFAULT 0,
    caught_up  SMALLINT NOT NULL DEFAULT 0,
    updated_ts BIGINT,
    PRIMARY KEY (chain, wallet)
  );
`;
let pgTablesReady = null;
// Under the schema lock: two containers creating these at once would otherwise race on the catalog.
const pgTables = () => (pgTablesReady ||= withSchemaLock((c) => c.query(PG_DDL())).catch((e) => { pgTablesReady = null; throw e; }));
const intOrNull = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v)));
// A row as the tables and the mirror both store it: the SQLite shape with the
// integer columns made integers (a chain timestamp is whole seconds).
const pgRow = (row) => ({
  chain: String(row.chain), wallet: String(row.wallet), txid: String(row.txid), tx_hash: row.tx_hash ?? null,
  block: intOrNull(row.block), when_ts: intOrNull(row.when_ts), payer: row.payer ?? null,
  usd: Number(row.usd), asset: row.asset ?? null, external: row.external ? 1 : 0,
});
const cursorFromPg = (r) => (r ? {
  chain: r.chain, wallet: r.wallet, next_block: intOrNull(r.next_block), newest_sig: r.newest_sig ?? null,
  backfilled: Number(r.backfilled) || 0, caught_up: Number(r.caught_up) || 0, updated_ts: intOrNull(r.updated_ts),
} : undefined);

async function pgInsertTransfers(client, rows) {
  if (!rows.length) return;
  const col = (k) => rows.map((r) => r[k] ?? null);
  await client.query(
    `INSERT INTO ${T("revenue_transfers")} (chain, wallet, txid, tx_hash, block, when_ts, payer, usd, asset, external)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::bigint[], $7::text[], $8::float8[], $9::text[], $10::smallint[])
     ON CONFLICT (chain, wallet, txid) DO NOTHING`,
    [col("chain"), col("wallet"), col("txid"), col("tx_hash"), col("block"), col("when_ts"), col("payer"), col("usd"), col("asset"), col("external")],
  );
}
async function pgPutCursor(client, c, { ifAbsent = false } = {}) {
  await client.query(
    `INSERT INTO ${T("revenue_cursors")} (chain, wallet, next_block, newest_sig, backfilled, caught_up, updated_ts)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (chain, wallet) DO ${ifAbsent ? "NOTHING" : `UPDATE SET next_block = EXCLUDED.next_block, newest_sig = EXCLUDED.newest_sig,
       backfilled = EXCLUDED.backfilled, caught_up = EXCLUDED.caught_up, updated_ts = EXCLUDED.updated_ts`}`,
    [String(c.chain), String(c.wallet), intOrNull(c.next_block), c.newest_sig ?? null, c.backfilled ? 1 : 0, c.caught_up ? 1 : 0, intOrNull(c.updated_ts)],
  );
}
async function pgGetCursor(chain, wallet) {
  await pgTables();
  const r = await stateQuery(`SELECT * FROM ${T("revenue_cursors")} WHERE chain = $1 AND wallet = $2`, [chain, wallet]);
  return cursorFromPg(r.rows[0]);
}

// The mirror never decides anything: a failed mirror write is logged once and
// the next refresh pulls the row again.
let mirrorWarned = false;
function mirror(fn) {
  try { db.transaction(fn)(); }
  catch (e) {
    if (mirrorWarned) return;
    mirrorWarned = true;
    console.warn(`revenue-ledger: mirror write failed (${String(e?.message || e).slice(0, 100)}); the next refresh retries`);
  }
}

// Transfers a scan found, waiting for the cursor write that covers them.
const staged = new Map(); // "chain|wallet" -> rows
const stageKey = (chain, wallet) => `${chain}|${wallet}`;
/** A transfer found by a scan. On the file it is written at once (as before);
 *  with a database it is held until writeCursor() stores it with its cursor. */
function stageTransfer(row) {
  if (!USE_PG) { recordTransfer(row); return; }
  const r = pgRow(row);
  const k = stageKey(r.chain, r.wallet);
  if (!staged.has(k)) staged.set(k, []);
  staged.get(k).push(r);
}
/** Write a cursor; with a database, the transfers staged for it land in the
 *  same transaction, so the cursor can never say "scanned" about rows that
 *  are not stored. On a failure nothing is kept: the scan replays from the
 *  stored cursor on the next tick and the primary key dedupes the replay.
 *  `rowsOf` names the wallet whose staged rows the cursor covers, when the
 *  cursor is filed under another key (the Solana reader's state). That reader
 *  writes again in the same tick, so its rows go back on a failure: a retry
 *  stores them with the position, never the position alone. */
async function writeCursor(cur, { rowsOf = cur.wallet } = {}) {
  if (!USE_PG) { putCursor.run(cur); return; }
  const k = stageKey(cur.chain, rowsOf);
  const rows = staged.get(k) || [];
  staged.delete(k);
  try {
    await pgTables();
    await withStateTx(async (client) => {
      await pgInsertTransfers(client, rows);
      await pgPutCursor(client, cur);
    });
  } catch (e) {
    if (rowsOf !== cur.wallet) staged.set(k, [...rows, ...(staged.get(k) || [])]);
    throw e;
  }
  mirror(() => { for (const r of rows) upsertTransfer.run(r); putCursor.run(cur); });
}
/** The cursor a scan resumes from: the tables with a database, the file without. */
const readCursor = (chain, wallet) => (USE_PG ? pgGetCursor(chain, wallet) : getCursor.get(chain, wallet));

/** Import the file once. The mirror IS the file at this point (nothing has
 *  been pulled yet), so its tables hold exactly what the file held; every row
 *  is insert-if-absent. */
const IMPORT_NAME = DB_PATH.split("/").pop();
const IMPORT_PAGE = 2000;
async function importSqliteFile() {
  let rows = 0, cursors = 0;
  const page = db.prepare("SELECT rowid, chain, wallet, txid, tx_hash, block, when_ts, payer, usd, asset, external FROM transfers WHERE rowid > ? ORDER BY rowid LIMIT ?");
  let after = 0;
  for (;;) {
    const batch = page.all(after, IMPORT_PAGE);
    if (!batch.length) break;
    await withStateTx((client) => pgInsertTransfers(client, batch.map(pgRow)));
    rows += batch.length;
    after = batch[batch.length - 1].rowid;
    if (batch.length < IMPORT_PAGE) break;
    await new Promise((r) => setImmediate(r));
  }
  const curs = db.prepare("SELECT * FROM cursors").all();
  if (curs.length) {
    await withStateTx(async (client) => { for (const c of curs) await pgPutCursor(client, c, { ifAbsent: true }); });
    cursors = curs.length;
  }
  let bytes = 0;
  try { bytes = statSync(DB_PATH).size; } catch { /* no file yet: nothing to measure */ }
  if (rows || cursors) console.log(`revenue-ledger: imported ${rows} transfer(s) and ${cursors} cursor(s) from ${DB_PATH} into the state database`);
  return { bytes, rows, cursors };
}

// Pull what the tables hold past the mirror's watermark, a page per turn.
// The watermark is this process's: a boot pulls everything (a container
// without the volume starts from an empty file). A row another container
// committed with a lower seq after this process read past it is picked up at
// the next boot; the lease keeps two ticks from writing at once, so that is
// the hand-over moment at most.
let mirrorSeq = 0;
const MIRROR_PAGE = 2000;
async function refreshMirror() {
  await pgTables();
  for (;;) {
    const r = await stateQuery(
      `SELECT seq, chain, wallet, txid, tx_hash, block, when_ts, payer, usd, asset, external FROM ${T("revenue_transfers")} WHERE seq > $1 ORDER BY seq LIMIT $2`,
      [mirrorSeq, MIRROR_PAGE],
    );
    if (!r.rows.length) break;
    const rows = r.rows.map(pgRow);
    mirror(() => { for (const x of rows) upsertTransfer.run(x); });
    mirrorSeq = Number(r.rows[r.rows.length - 1].seq);
    if (r.rows.length < MIRROR_PAGE) break;
    await new Promise((res) => setImmediate(res));
  }
  const c = await stateQuery(`SELECT * FROM ${T("revenue_cursors")}`);
  const curs = c.rows.map(cursorFromPg);
  mirror(() => { for (const x of curs) putCursor.run(x); });
}

// The first load is retried until it lands, within the boot: a failed
// attempt is forgotten and tried again by a background timer (and by the next
// tick), so a blip at boot never leaves the import or the mirror undone.
const storeLoader = USE_PG ? retryingLoad("revenue-ledger: state database", async () => {
  await pgTables();
  const imp = await importOnce(IMPORT_NAME, { source: DB_PATH, run: importSqliteFile });
  await refreshMirror();
  return imp;
}) : null;
if (storeLoader) { trackStoreReady(storeLoader.eventually); storeLoader.ready().catch(() => {}); }
const storeReadyP = () => (storeLoader ? storeLoader.ready().catch(() => ({ imported: false, error: true })) : Promise.resolve({ imported: false }));
/** Resolves once the first load has finished (the file imported once, the
 *  mirror filled), `{ error: true }` while it has not landed yet (it is
 *  retried); already resolved without a database. */
export function ledgerStoreReady() { return storeReadyP(); }
/** Tests and operators: pull the tables into the mirror now. No-op without a database. */
export async function refreshLedgerMirror() { if (USE_PG) await refreshMirror(); }

// One-off reclassification (user_version-gated): `external` is stamped at
// record time, so rule changes (the $0.50→$0.75 ceiling; wallets later added
// to the OUR_* sets, e.g. the SOR spending wallets) never touched stored
// rows. Recompute every row under the CURRENT rules whenever the migration
// version bumps. Idempotent, runs once per version, ~20k rows in well under
// a second.
const RECLASS_VERSION = 1;
function reclassifyAll() {
  if (db.pragma("user_version", { simple: true }) >= RECLASS_VERSION) return;
  const sets = { solana: OUR_SOLANA_WALLETS, stellar: OUR_STELLAR_WALLETS, algorand: OUR_ALGORAND_WALLETS };
  const rows = db.prepare("SELECT rowid, chain, payer, usd, external FROM transfers").all();
  const upd = db.prepare("UPDATE transfers SET external = ? WHERE rowid = ?");
  let flipped = 0;
  const tx = db.transaction(() => {
    for (const r of rows) {
      const ours = sets[r.chain] || OUR_EVM_WALLETS;
      const ext = isExternalPayment({ payer: r.payer, usd: r.usd }, { ourWallets: ours, maxUsd: MAX_CALL_USD }) ? 1 : 0;
      if (ext !== r.external) { upd.run(ext, r.rowid); flipped++; }
    }
    db.pragma(`user_version = ${RECLASS_VERSION}`);
  });
  tx();
  if (flipped) console.log(`revenue-ledger: reclassified ${flipped} rows under current rules (v${RECLASS_VERSION})`);
}
reclassifyAll();

/**
 * Dates a row that carries no timestamp (rows recorded before syncEvmChain
 * stored one, or whose block lookup failed). It interpolates between the
 * chain's own DATED rows on either side, and steps from the nearest one at the
 * chain's table rate only past the ends. Anchoring on the chain's own
 * timestamps is what keeps a legacy row's date right after a block-time
 * change: the old method stepped back from the cursor head at a fixed 2 s per
 * block, which after Base's move to 200 ms blocks would file every legacy row
 * days too early. The cursor (when caught up) is one more anchor. Returns a
 * function block -> ms | null; the anchors are read lazily, once.
 */
export function undatedRowDater(chain, wallet, { anchorsFor = datedAnchors } = {}) {
  let anchors = null;
  return (block) => {
    if (block == null) return null;
    if (!anchors) anchors = anchorsFor(chain, wallet);
    return dateFromAnchors(Number(block), anchors, msPerBlock(chain));
  };
}
const DATED_POINTS_SQL = "SELECT block, MIN(when_ts) AS ts FROM transfers WHERE chain = ? AND when_ts IS NOT NULL AND block IS NOT NULL GROUP BY block ORDER BY block";
const qDatedPoints = db.prepare(DATED_POINTS_SQL);
let datedPointsReads = 0;
/** Test hook: how many times a chain's dated points were read. */
export function _datedPointsReadsForTests() { return datedPointsReads; }
/** Test hook: the query plan of the dated-points read. */
export function _datedPointsPlanForTests(chain = "base") { return db.prepare(`EXPLAIN QUERY PLAN ${DATED_POINTS_SQL}`).all(chain).map((r) => r.detail); }
/** [[block, ms]] for a chain's dated rows, one per block, ascending: the
 *  anchors every wallet on the chain dates its undated rows from. */
function datedPoints(chain) {
  datedPointsReads++;
  return qDatedPoints.all(chain).map((r) => [Number(r.block), Number(r.ts) * 1000]);
}
/** Test hook: each wallet's anchors from one shared read of the chain's
 *  dated points, and that read's length before and after. */
export function _sharedAnchorsForTests(chain, wallets) {
  const pts = datedPoints(chain), before = pts.length;
  const anchors = wallets.map((w) => datedAnchors(chain, w, pts));
  return { before, after: pts.length, anchors };
}
function datedAnchors(chain, wallet, pts = datedPoints(chain)) {
  const cur = getCursor.get(chain, wallet);
  if (cur?.caught_up && cur.next_block != null && cur.updated_ts && (!pts.length || cur.next_block > pts[pts.length - 1][0])) {
    return [...pts, [Number(cur.next_block), cur.updated_ts * 1000]];
  }
  return pts;
}

const OURS_BY_CHAIN = { solana: OUR_SOLANA_WALLETS, stellar: OUR_STELLAR_WALLETS, algorand: OUR_ALGORAND_WALLETS };
/** Is this stored transfer a payment from an outside buyer? Every reader asks
 *  this, never the `external` column alone: the column holds the scan's
 *  verdict under the per-call ceiling, and a larger transfer is a purchase
 *  only once its sale is on the books (src/inbound-external.js). */
function rowIsExternal(chain, t) {
  return Boolean(t.external) || isOverCapPurchase({ payer: t.payer, usd: t.usd, tx: t.tx_hash }, { ourWallets: OURS_BY_CHAIN[chain] || OUR_EVM_WALLETS, maxUsd: MAX_CALL_USD });
}

/** Record one transfer (idempotent: the PK dedupes replays/rescans).
 *  Synchronous on the file. With a database it returns a promise that
 *  resolves once the row is stored in the tables (and mirrored); a caller
 *  that must know the row is durable awaits it. */
export function recordTransfer(row) {
  if (!USE_PG) { upsertTransfer.run({ when_ts: null, payer: null, ...row, external: row.external ? 1 : 0 }); return; }
  const r = pgRow(row);
  return pgTables()
    .then(() => withStateTx((client) => pgInsertTransfers(client, [r])))
    .then(() => { mirror(() => upsertTransfer.run(r)); });
}

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
/** Where a NEW cursor starts: the first block at or after the ledger epoch,
 *  found by block timestamp (src/block-clock.js). A block count at an assumed
 *  rate starts too late once a chain's blocks get faster (Base Denim: 2 s to
 *  200 ms), silently skipping the oldest revenue; the timestamp search is right
 *  either side of that change. Falls back to the rate estimate when no header
 *  can be read. `getHeader` is injectable for tests. */
const envStartBlock = (chain) => {
  const env = parseInt(process.env[`REVENUE_LEDGER_FROM_${chain.toUpperCase()}`] || "", 10);
  return Number.isFinite(env) ? Math.max(0, env) : null;
};

/** The lowest block a chain's scan ever needs (EVM config `fromBlock`: the
 *  wallet held nothing before it), or null. REVENUE_LEDGER_FROM_<CHAIN> takes
 *  precedence: with it set, the operator's block is the start and no floor
 *  applies. */
export function ledgerFloorBlock(chain) {
  if (envStartBlock(chain) != null) return null;
  const f = EVM[chain]?.fromBlock;
  return Number.isFinite(f) && f > 0 ? f : null;
}

export async function startBlockFor(chain, head, { getHeader = null, epochMs = LEDGER_EPOCH_MS } = {}) {
  const env = envStartBlock(chain);
  if (env != null) return env;
  const floor = ledgerFloorBlock(chain) ?? 0;
  const estimate = Math.max(0, head - Math.ceil((Date.now() - epochMs) / msPerBlock(chain)));
  // A floor at or past the epoch's estimate is the start: no block-clock
  // search (a few dozen header reads) is needed to find a lower one.
  if (floor && floor >= estimate) return floor;
  try {
    const reader = getHeader || rpcHeaderReader((m, p) => rpcCall(EVM[chain].rpcs, m, p, 6000));
    const at = await createBlockClock(reader, { fallbackMsPerBlock: msPerBlock(chain) }).blockAtOrAfter(Math.floor(epochMs / 1000), { headNumber: head });
    return Math.max(floor, at.source === "chain" ? at.block : Math.min(estimate, at.block));
  } catch { return Math.max(floor, estimate); }
}

/** getLogs window for one chain's ledger sync. Chains whose RPCs enforce a
 *  tighter range declare chunkBlocks (Sei: 1,900) — both other scanners
 *  honored it, this one didn't, so every Sei tick sent a 9,000-block range,
 *  the primary rejected it, the fallback walk ended on publicnode's archive
 *  gate, and the cursor never advanced: ZERO Sei rows ever despite daily
 *  canary settles (verified on-chain 2026-07-30). sei-apis serves any depth
 *  at ≤1,900 blocks per request, so backfill needs no archive lane. */
export const ledgerChunkBlocks = (c) => Math.min(c.chunkBlocks || 9000, 9000, Math.ceil(c.span / 4));

/** Advance one EVM chain's cursor by up to `maxChunks` getLogs windows. */
// Providers disagree, loudly and in their own words, about how many blocks one
// eth_getLogs may span. Measured against the ledger's own 9,000-block chunk:
//
//   avalanche  "requested too many blocks"
//   celo       "query exceeds range, retry smaller (max blocks ...)"
//   monad      "eth_getLogs is limited to a 100 range"
//
// Only `sei` ever declared a chunkBlocks, so every other chain's FALLBACK RPCs
// were unusable: the moment the first lane (Alchemy, where configured) has a
// bad day, rpcCall walks to a public RPC that rejects the range outright, the
// whole tick throws, and the chain simply stops reporting revenue.
//
// So a range rejection is no longer fatal. Parse the limit the provider names,
// or halve, and retry the SAME range smaller. The caller narrows its chunk for
// the rest of the run so one probe teaches the whole tick.
//
// The cursor is untouched here on purpose. It advances only after a range has
// actually been scanned, so a chunk that can never succeed throws and gets
// logged rather than silently skipping blocks - the one outcome that would
// lose revenue permanently.
export const RANGE_ERR = /too many blocks|exceeds? range|limited to a \d+ range|range too large|block range|query returned more than|exceeds max results|retry with the range/i;
const MIN_CHUNK = 100;

/**
 * Given a provider's rejection and the span we tried, what should we try next?
 * Returns null when the error is NOT a range complaint, so genuine failures
 * (auth, archive gates, network) still propagate instead of being retried into
 * a smaller shape that will fail identically.
 *
 * Exported because these three strings are real, measured provider output, and
 * a regex that stops matching them is how the fallback lanes silently die again.
 */
export function nextChunkSpan(message, span) {
  const msg = String(message || "").slice(0, 4000);
  if (!RANGE_ERR.test(msg) || span <= MIN_CHUNK) return null;
  // Prefer the number the provider states ("limited to a 100 range") over a
  // blind reduction: it converges in one step instead of several.
  const stated = Number((msg.match(/(\d{2,6})\s*(?:block)?\s*range/i) || msg.match(/max blocks?\D{0,12}(\d{2,6})/i) || [])[1]);
  if (Number.isFinite(stated) && stated >= MIN_CHUNK && stated < span) return stated;
  return Math.max(MIN_CHUNK, Math.floor(span / 4));
}

// One hour of a chain's blocks: how far behind the head a range may start and
// still be read from a public lane first (src/evm-logs-rpc.js). The ledger's
// tail is minutes; a backfill or a catch-up after downtime stays keyed-first.
// Written in seconds and counted at the live block time, so the hour stays an
// hour when the block time changes.
export const LEDGER_PUBLIC_DEPTH_SECONDS = 3600;
export const LEDGER_HEAD_MARGIN_SECONDS = 10;
export const publicDepthBlocks = (chain) => blocksForSeconds(chain, LEDGER_PUBLIC_DEPTH_SECONDS);
export const headMarginBlocks = (chain) => blocksForSeconds(chain, LEDGER_HEAD_MARGIN_SECONDS);

async function getLogsAdaptive(c, wallet, from, to, onNarrow, { chain = null, head = null } = {}) {
  let span = to - from + 1;
  for (let attempt = 0; attempt < 6; attempt++) {
    const hi = from + span - 1;
    try {
      const scannedTo = Math.min(hi, to);
      const logs = await evmLogsRead({
        address: c.token,
        topics: [TRANSFER_TOPIC, null, pad(wallet)],
        fromBlock: "0x" + from.toString(16),
        toBlock: "0x" + scannedTo.toString(16),
      }, { caller: "revenue-ledger", chain, rpcs: c.rpcs, head, maxDepthBlocks: chain ? publicDepthBlocks(chain) : 0, timeoutMs: 8000 });
      // Return the range actually covered. A narrowed retry scans LESS than the
      // caller asked for, and advancing the cursor past what was scanned would
      // skip those blocks forever - silently, since nothing throws.
      return { logs, scannedTo };
    } catch (e) {
      const msg = String(e?.message || e);
      const narrowed = nextChunkSpan(msg, span);
      if (narrowed === null) throw e;
      span = narrowed;
      onNarrow?.(span);
      console.warn(`revenue-ledger: ${c.label} narrowed getLogs chunk to ${span} blocks (provider: ${msg.slice(0, 60)})`);
    }
  }
  throw new Error(`${c.label}: getLogs kept failing down to ${span}-block ranges`);
}

const loggedRateLimit = new Set();
function rateLimitedStop(c, next, head, e) {
  if (!loggedRateLimit.has(c.label)) {
    loggedRateLimit.add(c.label);
    console.warn(`revenue-ledger: ${c.label} RPC rate-limited; this tick stops and the next resumes from the cursor (${String(e?.message || e).slice(0, 100)})`);
  }
  return { caughtUp: false, next, head, rateLimited: true };
}

export async function syncEvmChain(chain, wallet, { maxChunks = 20 } = {}) {
  const c = EVM[chain];
  // The head comes from the configured list (keyed first), as before: a
  // fallback read is answered by the same lane that named the head. The tail
  // stops a few seconds of blocks short of it, so a public node that is a
  // block or two behind can still answer it in full (src/evm-logs-rpc.js
  // refuses a public answer past that node's own head); the next tick reads
  // the rest.
  // The block time is re-read from the chain first (throttled; a failed read
  // leaves the schedule in charge), so the margin, the public depth and the
  // chunk sizes below are counted at the rate the chain runs now.
  if (blockTimeChanges(chain)) await refreshBlockMs(chain, rpcHeaderReader((m, p) => rpcCall(c.rpcs, m, p, 6000)));
  let head;
  try {
    head = Math.max(0, parseInt(await rpcCall(c.rpcs, "eth_blockNumber", [], 6000), 16) - headMarginBlocks(chain));
  } catch (e) {
    if (isRateLimitError(e)) return rateLimitedStop(c, null, null, e);
    throw e;
  }
  const cur = await readCursor(chain, wallet);
  let next = cur?.next_block ?? await startBlockFor(chain, head);
  // A cursor written before the chain had a floor (or below it) moves up to
  // it: nothing below the floor can hold a transfer to this wallet.
  const floor = ledgerFloorBlock(chain);
  if (floor != null && next < floor) next = floor;
  // Capped at 9,000 blocks like the other two scanners (revenue-scan.js and
  // the live view's recentInbound) — Alchemy rejects getLogs ranges over 10k
  // on some chains (Robinhood, verified 2026-07-08). Without the cap, any
  // cursor gap wider than the RPC limit (≈25 min of downtime at Robinhood's
  // 0.15s blocks) made every subsequent getLogs request span the whole gap,
  // fail, and never advance — the all-time figure froze with ↺ forever.
  let chunkSize = ledgerChunkBlocks(c);
  let chunks = 0;
  while (next <= head && chunks < maxChunks) {
    const to = Math.min(next + chunkSize - 1, head);
    let got;
    try {
      got = await getLogsAdaptive(c, wallet, next, to, (smaller) => { chunkSize = smaller; }, { chain, head });
    } catch (e) {
      // A rate limit is not a range error and is not retried in this tick:
      // the chain's tick stops here and the next one resumes from the cursor,
      // which already holds every chunk read so far.
      if (isRateLimitError(e)) return rateLimitedStop(c, next, head, e);
      throw e;
    }
    const { logs, scannedTo } = got;
    // EXACT dates, so a row never depends on a block-rate estimate again.
    // Only blocks that actually CONTAIN a transfer are fetched, and transfers
    // are rare (a handful per chain per day), so this is a few extra calls a
    // day rather than one per block. A failed lookup leaves when_ts null and
    // the estimate above still applies, so this can only improve accuracy.
    const blockTimes = new Map();
    for (const l of Array.isArray(logs) ? logs : []) {
      if (l?.blockNumber && !blockTimes.has(l.blockNumber)) blockTimes.set(l.blockNumber, null);
    }
    for (const bn of blockTimes.keys()) {
      try {
        const blk = await rpcCall(c.rpcs, "eth_getBlockByNumber", [bn, false], 6000);
        if (blk?.timestamp) blockTimes.set(bn, parseInt(blk.timestamp, 16));
      } catch { /* keep null - falls back to the height estimate */ }
    }
    for (const l of Array.isArray(logs) ? logs : []) {
      const usd = logUsd(l, c);
      const payer = l.topics?.[1] ? ("0x" + l.topics[1].slice(-40)).toLowerCase() : null;
      // A mint (Transfer from the zero address) settled no call: a Circle
      // Gateway withdrawal mints batched revenue the sales ledger already
      // counts (gatewayBatched below), so recording it here would count the
      // same money twice, as revenue and as throughput.
      if (payer === ZERO_EVM_ADDRESS) continue;
      stageTransfer({
        chain, wallet,
        txid: `${l.transactionHash}:${parseInt(l.logIndex ?? "0x0", 16)}`,
        tx_hash: l.transactionHash,
        block: parseInt(l.blockNumber, 16),
        when_ts: blockTimes.get(l.blockNumber) ?? null,
        payer, usd, asset: c.asset,
        external: isExternalPayment({ payer, usd }, { ourWallets: OUR_EVM_WALLETS, maxUsd: MAX_CALL_USD }),
      });
    }
    next = scannedTo + 1;   // only past what was actually scanned
    chunks++;
    await writeCursor({
      chain, wallet, next_block: next, newest_sig: null, backfilled: 1,
      caught_up: next > head ? 1 : 0, updated_ts: Math.floor(Date.now() / 1000),
    });
    await sleep(150); // stay polite to public RPCs
  }
  return { caughtUp: next > head, next, head };
}

// An EMPTY page ends a scan, and that end has to be written: every scanner used
// to `break` before its putCursor, so a wallet whose last non-empty page was a
// FULL page kept caught_up=0 and a stale updated_ts for as long as nothing new
// arrived - /revenue showed Algorand "still syncing" for ten hours on 2026-09-09
// with the scan actually complete (6,220 rows, indexer answering in 200 ms).
// The cursor itself is unchanged; only the verdict and the timestamp move.
async function markCaughtUp(chain, wallet) {
  const cur = await readCursor(chain, wallet);
  await writeCursor({
    chain, wallet,
    next_block: cur?.next_block ?? null, newest_sig: cur?.newest_sig ?? null,
    backfilled: 1, caught_up: 1, updated_ts: Math.floor(Date.now() / 1000),
  });
}

/** Which of `ids` are already stored for this wallet (the tables with a database, the file without). */
async function storedTxids(chain, wallet, ids) {
  if (!ids.length) return new Set();
  if (!USE_PG) return new Set(qStoredTxids.all(chain, wallet, JSON.stringify(ids)));
  await pgTables();
  const r = await stateQuery(`SELECT txid FROM ${T("revenue_transfers")} WHERE chain = $1 AND wallet = $2 AND txid = ANY($3::text[])`, [chain, wallet, ids]);
  return new Set(r.rows.map((x) => x.txid));
}
const qStoredTxids = db.prepare("SELECT txid FROM transfers WHERE chain = ? AND wallet = ? AND txid IN (SELECT value FROM json_each(?))").pluck();
const qStoredSpan = db.prepare("SELECT MIN(block) AS lo, MAX(block) AS hi FROM transfers WHERE chain = ? AND wallet = ?");
/** The lowest and highest block stored for this wallet, nulls when it holds no row. */
async function storedSpan(chain, wallet) {
  if (!USE_PG) return qStoredSpan.get(chain, wallet);
  await pgTables();
  const r = (await stateQuery(`SELECT MIN(block) AS lo, MAX(block) AS hi FROM ${T("revenue_transfers")} WHERE chain = $1 AND wallet = $2`, [chain, wallet])).rows[0];
  return { lo: intOrNull(r?.lo), hi: intOrNull(r?.hi) };
}

// ---- Solana -------------------------------------------------------------------
// One tick reads at most this many transactions and starts nothing past this
// long, listing included, so a backlog (or a flood of transactions naming our
// account) never holds the other chains' ticks for more than about a minute.
// It always moves by at least one page or one read, and the next tick resumes.
const SOLANA_TICK_MAX_TX = 150;
const SOLANA_TICK_MAX_MS = 45_000;
const SOLANA_LIST_PAGE = 1000; // the method's own maximum
const SOLANA_CHECKPOINT_TX = 25;
const SOLANA_NOT_HELD_RE = /-32020\b/;
// The walk over older transactions stays open, and the chain reads as still
// syncing, when a list ends above our oldest stored row (a node without the
// full history) or a read fails. After this many such ticks in a row with no
// progress it asks once an hour, so a missing node never keeps the whole loop
// on fast ticks. One transaction whose read fails this many ticks in a row
// goes to the unread list, so it never holds up the payments around it.
const SOLANA_PAST_TRIES = 10;
const SOLANA_READ_TRIES = 10;
const SOLANA_RETRY_WAIT_MS = 3_600_000;
// The walk over older transactions ends only on two ticks in a row in which
// every node answered, at the same place: one that failed may hold what the
// others lack, and one wrong empty list is not the end. Only when every tick
// for this long ends with a node failing does the others' word stand, so a
// node that is down for good never holds the end open while another has it.
const SOLANA_END_WAIT_MS = 24 * 3_600_000;
// Transactions a node listed and could not answer: asked again each tick
// (hourly after this many tries), never dropped. Past the maximum the reader
// stops rather than pass over more.
const SOLANA_UNREAD_MAX = 200, SOLANA_UNREAD_PER_TICK = 10, SOLANA_UNREAD_TRIES = 20;

// THE READER'S STATE is one cursor row of its own beside the live one, as JSON
// in newest_sig, so the live row keeps its shape and an earlier build reads it
// unchanged:
//   anchor   the signature everything newer is measured from (the live row's
//            newest_sig; `prev` the one before it, for a stop between the two writes)
//   live     a walk in progress from `top` down to the anchor, at `at`
//   past     the walk over everything older, down to the account's first
//            transaction, reading only what is not stored; `done` once finished
//   unread   listed transactions no node has answered yet
// caught_up on the row: the past walk is finished and nothing is unread.
// A live row that holds neither `anchor` nor `prev` was moved by another build
// (a rollback, a container still draining), which reads at most 100 signatures
// a tick and leaves the rest: the past walk then runs again. Until 2027-01
// every build did that, so the first run walks the whole account once.
const SOLANA_STATE = "solana-walk-1";
const solanaStateKey = (wallet) => `${SOLANA_STATE}:${wallet}`;
const isSolanaStateKey = (wallet) => String(wallet || "").startsWith("solana-walk-");
function solanaStateOf(row) {
  try { const s = JSON.parse(row?.newest_sig || "null"); return s && typeof s === "object" && s.past && Array.isArray(s.unread) ? s : null; }
  catch { return null; }
}
let solanaPastMisses = 0, solanaPastUntil = 0;
// Signatures of an unfinished slot already handled by this process, per walk:
// a position is saved only between slots (signatures of one slot carry no
// order of their own across nodes), so a tick cut inside one starts that slot
// over and skips these. An unread one is never in here (the unread list holds
// it), and the sets are dropped when the stored state is not the one this
// process wrote last: another process's state may not list what this one left.
const solanaHandled = new Map();
const solanaWritten = new Map(); // state key -> the text this process last stored
let solanaFailing = { s: null, n: 0 }; // the signature whose read failed last, and how many ticks in a row

const solanaSignatures = (account, opts, lanes = SOLANA_RPCS) => rpcCall(lanes, "getSignaturesForAddress", [account, { limit: SOLANA_LIST_PAGE, ...opts }], 8000)
  .then((r) => { if (!Array.isArray(r)) throw new Error("getSignaturesForAddress answered no list"); return r; });

/** Read one listed signature and stage its transfer, if it paid `wallet`.
 *  False when no node holds the transaction or its token balances: that is
 *  not "no transfer". */
async function stageSolanaTransfer(wallet, s, pauseMs) {
  // A read that throws means the RPC lanes themselves failed (429/timeout):
  // the caller keeps its position before it, and the next tick starts there.
  // Public RPC first, keyed lane behind it (src/solana-history-rpc.js);
  // a public null falls through, and the transaction's time lets an old one
  // skip a lane that no longer keeps it.
  const txn = await solanaHistoryRead("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }], { timeoutMs: 8000, caller: "revenue-ledger", ...(Number(s.blockTime) > 0 ? { blockTime: Number(s.blockTime) } : {}) });
  await sleep(pauseMs);
  if (!txn?.meta) return false;
  const usd = Number(usdcDeltaForOwner(txn.meta, wallet).toFixed(6));
  if (usd > 0) {
    const payer = payerFromMeta(txn.meta, wallet);
    stageTransfer({
      chain: "solana", wallet, txid: s.signature, tx_hash: s.signature,
      block: s.slot ?? null, when_ts: s.blockTime ?? null,
      payer, usd, asset: "USDC",
      external: isExternalPayment({ payer, usd }, { ourWallets: OUR_SOLANA_WALLETS, maxUsd: MAX_CALL_USD }),
    });
  }
  return true;
}

/** Walk the account's signatures from `pos` (null: the newest) toward older
 *  ones, reading what is not stored, until `stop` or a limit. `pos` moves, and
 *  `save` runs, only between slots. Answers "stop", "cut" (a limit: resume
 *  from `pos`) or "end" (the list ended first; `pos.seen` is the lowest slot
 *  listed). Nodes may order one slot's signatures differently, so a list that
 *  stops inside a slot is never continued on another node: the next page lists
 *  that slot again, and a slot longer than a page stays on the node that began
 *  it. */
async function walkSolana(name, { wallet, account, pos, stop = null, state, tick, pauseMs, save, onTop = () => {} }) {
  const key = `${name}:${wallet}`;
  const handled = solanaHandled.get(key) || new Set();
  solanaHandled.set(key, handled);
  const late = () => Date.now() >= tick.until;
  let listFrom = pos.at, last = null, sinceSave = 0, lane = 0;
  let emptied = false, lowest = null; // a node listed nothing further, and the lowest slot reached by then
  const failed = [];
  const nextPage = async () => {
    for (;;) {
      try { return await solanaSignatures(account, listFrom ? { before: listFrom } : {}, [SOLANA_RPCS[lane]]); }
      catch (e) {
        // "Transaction not found" for the signature to go on from: this node's
        // history does not reach it. No failure, and no word on the end either.
        if (listFrom && SOLANA_NOT_HELD_RE.test(String(e?.message || e))) return null;
        failed.push(String(e?.message || e).slice(0, 80));
        if (++lane >= SOLANA_RPCS.length && emptied) return null;
        if (lane >= SOLANA_RPCS.length) throw new Error(`solana: no node listed the account's transactions - ${failed.join(" | ")}`);
        listFrom = pos.at; last = null; // another node starts at the last whole slot
      }
    }
  };
  // A node that has not reached the position yet answers an empty list too, or refuses it.
  const behind = async (slot) => {
    if (!listFrom) return state.anchor != null; // it lists nothing of an account known to have transactions
    if (slot == null) return false;
    try { const [top] = await solanaSignatures(account, { limit: 1 }, [SOLANA_RPCS[lane]]); return !(top?.slot >= slot); }
    catch { return true; }
  };
  for (;;) {
    if (tick.pages > 0 && late()) { await save(); return "cut"; }
    const page = await nextPage();
    tick.pages++;
    let wholeSlot = false;
    // An empty list is the end only when no node has more: one that keeps a
    // short history may answer the same.
    if (!page?.length) {
      const slot = last?.slot ?? pos.atSlot ?? null;
      if (await behind(slot)) failed.push("a node is behind the last signature handled");
      else if (page) { emptied = true; if (slot != null && (lowest == null || slot < lowest)) lowest = slot; }
      if (lane + 1 < SOLANA_RPCS.length) { lane++; listFrom = pos.at; last = null; continue; }
      if (!emptied) throw new Error("solana: no node holds the last signature handled");
      pos.seen = lowest; pos.unasked = failed.length > 0;
      return "end";
    }
    emptied = false; lowest = null;
    if (!listFrom) onTop(page[0]);
    const stored = await storedTxids("solana", wallet, page.filter((s) => !s.err).map((s) => s.signature));
    for (const s of page) {
      if (stop && (s.signature === stop.signature || (stop.slot != null && s.slot < stop.slot))) { handled.clear(); return "stop"; }
      if (last && s.slot !== last.slot) {
        pos.at = last.signature; pos.atSlot = last.slot; handled.clear(); wholeSlot = true;
        if (sinceSave >= SOLANA_CHECKPOINT_TX) { await save(); sinceSave = 0; }
      }
      if (!s.err && !stored.has(s.signature) && !handled.has(s.signature) && !state.unread.some((u) => u.s === s.signature)) {
        if (tick.reads > 0 && (tick.reads >= tick.maxTx || late())) { await save(); return "cut"; }
        tick.reads++; sinceSave++;
        let answered = false;
        try { answered = await stageSolanaTransfer(wallet, s, pauseMs); }
        catch (e) {
          solanaFailing = { s: s.signature, n: solanaFailing.s === s.signature ? solanaFailing.n + 1 : 1 };
          if (solanaFailing.n < SOLANA_READ_TRIES) throw e;
          console.warn(`revenue-ledger: solana: one transaction's read failed ${solanaFailing.n} ticks in a row; going on, and asking for it again later`);
        }
        if (!answered) {
          if (state.unread.length >= SOLANA_UNREAD_MAX) throw Object.assign(new Error(`solana: ${SOLANA_UNREAD_MAX} listed transactions have no answer from any node`), { unreadFull: true });
          state.unread.push({ s: s.signature, slot: s.slot ?? null, t: s.blockTime ?? null, n: 1, at: tick.now });
        }
        if (answered) handled.add(s.signature);
      }
      last = s;
    }
    listFrom = wholeSlot ? pos.at : last.signature;
    await sleep(pauseMs);
  }
}

/** Ask again for the transactions no node has answered yet. A full list is
 *  asked for without the hourly wait: it holds the reader up until it drains. */
async function retryUnreadSolana(wallet, state, tick, pauseMs) {
  const full = state.unread.length >= SOLANA_UNREAD_MAX;
  const due = state.unread.filter((u) => full || u.n < SOLANA_UNREAD_TRIES || tick.now - u.at >= SOLANA_RETRY_WAIT_MS)
    .sort((a, b) => a.at - b.at || a.n - b.n).slice(0, SOLANA_UNREAD_PER_TICK); // longest waiting first
  for (const u of due) {
    if (Date.now() >= tick.until) return;
    tick.reads++;
    let answered = false, failed = false;
    try { answered = await stageSolanaTransfer(wallet, { signature: u.s, slot: u.slot, blockTime: u.t }, pauseMs); }
    catch { failed = true; } // the lanes failed, not the transaction: the rest wait for the next tick
    if (answered) state.unread = state.unread.filter((x) => x !== u);
    else { u.n++; u.at = tick.now; if (u.n === SOLANA_UNREAD_TRIES) console.warn(`revenue-ledger: solana: no node answers a listed transaction after ${u.n} tries; asking hourly`); }
    if (failed) return;
  }
}

/** One Solana tick. A tick that fails keeps what it read: the staged transfers
 *  are stored with the position reached. When even that fails they are read
 *  again, so nothing counts as handled. */
export async function syncSolana(wallet, opts = {}) {
  const keep = {};
  try { return await solanaTick(wallet, opts, keep); }
  catch (e) {
    try { await keep.save?.(); } catch { solanaHandled.clear(); staged.delete(stageKey("solana", wallet)); }
    // A full unread list waits on the nodes, not on us: the loop keeps its slow pace, and the chain reads as still syncing.
    if (e?.unreadFull) { console.warn(`revenue-ledger: ${e.message}`); return { caughtUp: true }; }
    throw e;
  }
}
/** Solana: read what is new since the anchor, then ask again for anything
 *  unanswered, then go on with the walk over older transactions. */
async function solanaTick(wallet, { maxTx = SOLANA_TICK_MAX_TX, maxMs = SOLANA_TICK_MAX_MS, pauseMs = 200, now = Date.now() }, keep) {
  const chain = "solana", key = solanaStateKey(wallet);
  // Signatures MUST be read from the USDC associated token account, not the
  // owner: an inbound SPL transfer references only the token accounts, so
  // the owner's signature list never shows incoming settles (it only carried
  // ATA-creation/funding txs; the ledger recorded those, marked itself
  // caught up, and froze).
  // The address is derived: anyone may open another USDC account in our name,
  // and a node may list that one first.
  const account = await associatedTokenAccount(wallet, USDC_SOL_MINT);
  const tick = { reads: 0, pages: 0, maxTx, until: Date.now() + maxMs, now };
  const cur = await readCursor(chain, wallet);
  const held = cur?.next_block === 1 ? (cur.newest_sig || null) : null;
  const row = await readCursor(chain, key);
  if ((row?.newest_sig ?? null) !== (solanaWritten.get(key) ?? null)) solanaHandled.clear();
  let state = solanaStateOf(row), written = JSON.stringify(state);
  const save = async () => {
    const text = JSON.stringify(state);
    // With a database, the transfers staged so far land in the same transaction as the position.
    if (text === written && !staged.get(stageKey(chain, wallet))?.length) return;
    await writeCursor({ chain, wallet: key, next_block: null, newest_sig: text, backfilled: 1, caught_up: state.past.done && !state.unread.length ? 1 : 0, updated_ts: Math.floor(Date.now() / 1000) }, { rowsOf: wallet });
    written = text;
    solanaWritten.set(key, text);
  };
  keep.save = async () => { if (state) await save(); };
  const saveLive = (caughtUp) => writeCursor({ chain, wallet, next_block: 1, newest_sig: state.anchor, backfilled: 1, caught_up: caughtUp ? 1 : 0, updated_ts: Math.floor(Date.now() / 1000) });
  const span = await storedSpan(chain, wallet);

  if (!state || (held !== state.anchor && held !== state.prev)) {
    const [top] = await solanaSignatures(account, { limit: 1 });
    if (!top && span?.hi != null) throw new Error("solana: a node listed no transaction for an account we hold payments of");
    tick.pages++;
    state = { anchor: top?.signature ?? null, anchorSlot: top?.slot ?? null, prev: held, live: null, past: { at: null, atSlot: null, done: false }, unread: state?.unread || [] };
    solanaHandled.clear();
    solanaPastMisses = 0; solanaPastUntil = 0;
    await save();
  }

  // A full unread list stops the walk below, so it is asked for first.
  if (state.unread.length >= SOLANA_UNREAD_MAX) { await retryUnreadSolana(wallet, state, tick, pauseMs); await save(); }

  const live = (state.live ||= { top: null, topSlot: null, at: null, atSlot: null });
  const outcome = await walkSolana("live", {
    wallet, account, pos: live, state, tick, pauseMs, save,
    stop: state.anchor ? { signature: state.anchor, slot: state.anchorSlot } : null,
    // A node behind the anchor has nothing new, and a top an earlier tick
    // noted was never read down from: neither may move the anchor.
    onTop: (s) => {
      const ahead = state.anchorSlot == null || s.slot >= state.anchorSlot;
      live.top = ahead ? s.signature : null; live.topSlot = ahead ? s.slot : null;
    },
  });
  if (outcome === "cut") { await save(); await saveLive(false); return { caughtUp: false }; }
  // The anchor is on the chain, so a list that ends before it came from a node
  // that lacks part of the history: nothing newer is claimed over that part.
  if (outcome === "end" && state.anchor) throw new Error("solana: the signature list ended before the last one handled");
  // The first transactions of an account that had none: one answer said where
  // they begin, so the older walk checks it.
  if (live.top && !state.anchor) state.past = { at: null, atSlot: null, done: false };
  if (live.top && live.top !== state.anchor) { state.prev = state.anchor; state.anchor = live.top; state.anchorSlot = live.topSlot; }
  state.live = null;
  await save();
  await saveLive(true);

  await retryUnreadSolana(wallet, state, tick, pauseMs);
  await save();
  if (state.past.done || now < solanaPastUntil) return { caughtUp: true };
  const miss = async (why) => {
    const wait = ++solanaPastMisses >= SOLANA_PAST_TRIES;
    if (wait) solanaPastUntil = now + SOLANA_RETRY_WAIT_MS;
    console.warn(`revenue-ledger: solana: older transactions: ${why}; asking again ${wait ? "in an hour" : "next tick"}`);
    await save();
    return { caughtUp: wait };
  };
  const from = state.past.at;
  let past;
  try { past = await walkSolana("past", {
    wallet, account, pos: state.past, state, tick, pauseMs, save,
    // It must begin at the anchor or above, or what lies between is never read.
    onTop: (s) => { if (state.anchorSlot != null && s.slot < state.anchorSlot) throw new Error("the first list began below the newest transaction handled"); },
  }); }
  catch (e) {
    delete state.past.endSince; delete state.past.endOnce;
    if (state.past.at !== from) solanaPastMisses = 0; // it moved: not the same obstacle as before
    return miss(String(e?.message || e).slice(0, 100));
  }
  if (past === "cut") {
    solanaPastMisses = 0;
    if (state.past.endSince || state.past.endOnce) { delete state.past.endSince; delete state.past.endOnce; await save(); }
    return { caughtUp: false };
  }
  const { seen, unasked } = state.past;
  delete state.past.seen; delete state.past.unasked;
  if (span?.lo != null && (seen == null || seen > span.lo)) {
    delete state.past.endSince; delete state.past.endOnce;
    return miss("the signature list ended above our oldest row");
  }
  if (unasked) {
    // Hours in which the end was not asked about prove nothing: start again.
    if (!(now - state.past.endLast <= 3 * SOLANA_RETRY_WAIT_MS)) state.past.endSince = now;
    state.past.endLast = now;
    delete state.past.endOnce;
    if (now - (state.past.endSince ||= now) < SOLANA_END_WAIT_MS) return miss("a node that may hold more did not answer");
  }
  solanaPastMisses = 0; solanaPastUntil = 0;
  const here = state.past.atSlot ?? "top"; // the slot: nodes order one slot's signatures differently
  if (!unasked && state.past.endOnce !== here) { state.past.endOnce = here; await save(); return { caughtUp: false }; }
  state.past = { at: null, atSlot: null, done: true };
  await save();
  console.log("revenue-ledger: solana: every older transaction has been read");
  return { caughtUp: true };
}

/** Stellar: forward-page Horizon /payments from account genesis, then keep
 *  following. One ascending cursor (the record paging_token, stored in the
 *  newest_sig column) covers both backfill and tail — Horizon pages are
 *  ordered and cursor-resumable, so restarts continue where they left off.
 *  Classification mirrors stellarRail: classic payments checked for the
 *  Circle USDC issuer; Soroban invoke_host_function credited from its
 *  asset_balance_changes (r.source_account is the facilitator's fee channel,
 *  the change's `from` is the actual payer). */
export async function syncStellar(wallet, { maxPages = 5 } = {}) {
  const chain = "stellar";
  const cur = await readCursor(chain, wallet);
  let cursor = cur?.newest_sig || null;
  const ours = new Set([...OUR_STELLAR_WALLETS, wallet]);
  let sawEnd = false;
  for (let pages = 0; pages < maxPages && !sawEnd; pages++) {
    const url = new URL(`https://horizon.stellar.org/accounts/${wallet}/payments`);
    url.searchParams.set("order", "asc");
    url.searchParams.set("limit", "200");
    if (cursor) url.searchParams.set("cursor", cursor);
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Horizon HTTP ${res.status}`);
    const records = (await readJsonCapped(res))?._embedded?.records || [];
    if (!records.length) { sawEnd = true; await markCaughtUp(chain, wallet); break; }
    for (const r of records) {
      cursor = r.paging_token;
      let usd = null, payer = null;
      if (r.type === "payment" || r.type === "path_payment_strict_send" || r.type === "path_payment_strict_receive") {
        if (r.to !== wallet || r.asset_code !== "USDC" || r.asset_issuer !== USDC_ISSUER) continue;
        usd = Number(r.amount) || 0;
        payer = r.from || null;
      } else if (r.type === "invoke_host_function") {
        const changes = (r.asset_balance_changes || []).filter(
          (c) => c.type === "transfer" && c.to === wallet && c.asset_code === "USDC" && c.asset_issuer === USDC_ISSUER
        );
        if (!changes.length) continue;
        usd = Number(changes.reduce((s, c) => s + Number(c.amount || 0), 0).toFixed(7));
        payer = changes[0].from || null;
      } else continue;
      stageTransfer({
        chain, wallet, txid: String(r.id), tx_hash: r.transaction_hash,
        block: null, when_ts: r.created_at ? Math.floor(Date.parse(r.created_at) / 1000) : null,
        payer, usd, asset: "USDC",
        external: isExternalPayment({ payer, usd }, { ourWallets: ours, maxUsd: MAX_CALL_USD }),
      });
    }
    if (records.length < 200) sawEnd = true;
    await writeCursor({
      chain, wallet, next_block: null, newest_sig: cursor,
      backfilled: sawEnd ? 1 : 0, caught_up: sawEnd ? 1 : 0,
      updated_ts: Math.floor(Date.now() / 1000),
    });
    if (!sawEnd) await sleep(300); // stay polite to Horizon
  }
  return { caughtUp: sawEnd };
}

/** Algorand: forward-page AlgoNode's indexer for inbound ASA 31566704 (USDC)
 *  transfers, ascending by round, using next_block as the round cursor (the
 *  AVM's block number — same role the EVM chains' next_block plays; Algorand
 *  has no signature/paging_token to reuse the way Solana/Stellar do). One
 *  indexer page (limit 1000) per chunk; a short page (< limit) means caught
 *  up. min-round is bumped past the highest confirmed-round actually seen
 *  each page (not just cursor+limit), so it's correct regardless of the
 *  indexer's internal sort order. Classification mirrors algorandRail: a
 *  per-record asset-id re-check even though the URL already filters —
 *  defense in depth against a filter regression/typo. */
// ALGORAND_INDEXER_URL pins a single indexer; otherwise walk the shared base
// list from revenue-live (Cloudflare relay first when configured — Nodely
// 403s Railway's egress IP, see workers/algorand-relay/).
const ALGORAND_INDEXER_LIST = process.env.ALGORAND_INDEXER_URL
  ? [process.env.ALGORAND_INDEXER_URL.trim().replace(/\/+$/, "")]
  : ALGORAND_INDEXER_BASES;
const ALGORAND_USDC_ASA = 31566704;
export async function syncAlgorand(wallet, { maxPages = 5 } = {}) {
  const chain = "algorand";
  const cur = await readCursor(chain, wallet);
  const ours = new Set([...OUR_ALGORAND_WALLETS, wallet]);
  // The indexer serves an account's transactions NEWEST FIRST and has no order
  // parameter, so one tick is one WALK: min-round pinned at the cursor for the
  // whole walk, pages followed by the indexer's own next-token until a short
  // page. The cursor moves only when the walk completes. The earlier loop
  // bumped min-round past the newest round of each page, which on a full
  // descending page skipped every row between the old cursor and that page's
  // oldest row - measured 2026-09-09: 7,220 inbound transfers at the indexer,
  // 6,220 in the ledger, exactly one page lost. A walk cut short by maxPages
  // persists its next-token (JSON in newest_sig) and resumes next tick.
  const minRound = cur?.next_block ?? 0;
  let token = null;
  let highestRound = minRound - 1;
  if (cur?.newest_sig) {
    try {
      const w = JSON.parse(cur.newest_sig);
      if (w && w.walkFrom === minRound && typeof w.next === "string" && w.next) {
        token = w.next;
        if (Number.isFinite(Number(w.high))) highestRound = Math.max(highestRound, Number(w.high));
      }
    } catch { /* a legacy or foreign value: start the walk over from min-round */ }
  }
  let sawEnd = false;
  for (let pages = 0; pages < maxPages && !sawEnd; pages++) {
    const path =
      `/v2/accounts/${wallet}/transactions?asset-id=${ALGORAND_USDC_ASA}` +
      `&tx-type=axfer&min-round=${minRound}&limit=1000` + (token ? `&next=${encodeURIComponent(token)}` : "");
    const res = await getJsonAcross(ALGORAND_INDEXER_LIST, path, { timeoutMs: 8000 });
    if (!res.ok) throw new Error(res.error || `indexer HTTP ${res.status}`);
    const txns = res.json?.transactions || [];
    for (const t of txns) {
      const xfer = t["asset-transfer-transaction"];
      if (!xfer || xfer["asset-id"] !== ALGORAND_USDC_ASA || xfer.receiver !== wallet) continue;
      const usd = Number(xfer.amount) / 1e6;
      const payer = t.sender || null;
      stageTransfer({
        chain, wallet, txid: t.id, tx_hash: t.id,
        block: t["confirmed-round"] ?? null,
        when_ts: t["round-time"] ?? null,
        payer, usd, asset: "USDC",
        external: isExternalPayment({ payer, usd }, { ourWallets: ours, maxUsd: MAX_CALL_USD }),
      });
      if (Number.isFinite(t["confirmed-round"])) highestRound = Math.max(highestRound, t["confirmed-round"]);
    }
    const nextToken = typeof res.json?.["next-token"] === "string" ? res.json["next-token"] : null;
    if (txns.length < 1000 || !nextToken) {
      sawEnd = true;
      await writeCursor({
        chain, wallet, next_block: highestRound + 1, newest_sig: null,
        backfilled: 1, caught_up: 1, updated_ts: Math.floor(Date.now() / 1000),
      });
    } else {
      token = nextToken;
      await writeCursor({
        chain, wallet, next_block: minRound, newest_sig: JSON.stringify({ walkFrom: minRound, next: token, high: highestRound }),
        backfilled: cur?.backfilled ? 1 : 0, caught_up: 0, updated_ts: Math.floor(Date.now() / 1000),
      });
      await sleep(150); // stay polite to AlgoNode
    }
  }
  return { caughtUp: sawEnd };
}

/** All-time totals + sync progress — cheap enough to run per request. */
// One (chain, wallet) pair per scanned wallet. baseExtraWallets are ADDITIONAL
// revenue wallets on Base only — the SOR spending wallet receives the
// route-execute Base leg (SELF_FUNDING_SLUGS), which is real revenue that the
// treasury-only scan missed entirely.
// EVM rows are stored lowercase (sync normalizes); Solana base58, Stellar
// G… addresses, and Algorand base32 addresses are all case-exact.
function walletPairs({ walletAddress, solanaWallet, stellarWallet, algorandWallet, baseExtraWallets = [], algorandExtraWallets = [] }) {
  return [
    ...Object.keys(EVM).map((k) => [k, walletAddress?.toLowerCase()]),
    ...baseExtraWallets.filter(Boolean).map((w) => ["base", w.toLowerCase()]),
    ["solana", solanaWallet], ["stellar", stellarWallet], ["algorand", algorandWallet],
    // AVM spending wallet (chain-matched self-funding). Base58-family
    // addresses are NEVER case-folded - folding merges distinct wallets
    // (same rule as src/payer.js).
    ...algorandExtraWallets.filter(Boolean).map((w) => ["algorand", w]),
  ];
}

/**
 * Per-chain sync state: where each cursor sits, how far behind the head it is,
 * and when it last moved.
 *
 * WHY THIS EXISTS. The canary settled on avalanche, celo and monad on
 * 2026-07-31 and those settlements are verifiably on-chain (two $0.001 Celo
 * transfers to the treasury, found by direct getLogs), yet the ledger reported
 * zero for all three that day. No error was logged, because none was thrown:
 * a chain that is merely BEHIND looks exactly like a chain with no activity,
 * and every surface built on this data — /revenue, the daily digest's
 * "Scan: ok" column — reported healthy throughout.
 *
 * A scan that returns nothing because it has not got there yet must not be
 * indistinguishable from a scan that returns nothing because nothing happened.
 * `lagBlocks` is the number that tells them apart, and until now nothing
 * exposed it.
 *
 * Operator-only: cursor positions and wallet addresses are not public data.
 */
/** The newest inbound transfers for a chain, in the shape the revenue rail
 *  cards already render.
 *
 *  WHY THIS EXISTS: the rail card built `recent[]` by re-scanning the chain on
 *  every snapshot refresh - chunked eth_getLogs across six EVM rails, measured
 *  at 221 Alchemy calls per refresh by a production egress census. Crawler
 *  traffic kept that cache warm, so it ran up to 144 times a day: on the order
 *  of a million billed calls a month, to redisplay transfers this table has
 *  already stored.
 *
 *  The ledger is the same data from the same source, indexed once by the
 *  background sync instead of re-derived per page view. Balances still need a
 *  live read (a balance is not a transfer, and nothing here records it), but
 *  those are single eth_call reads that already go publics-first - they were
 *  never the expensive part.
 *
 *  Returns [] when the ledger has nothing for this chain, which the caller
 *  MUST treat as "fall back to the live scan" rather than "no activity" - a
 *  cold boot or a chain we do not sync would otherwise silently render as
 *  zero settlements. */
export function ledgerRecent(chain, wallets, { limit = 8 } = {}) {
  // EVM addresses are stored lowercase by recordTransfer, and WALLET_ADDRESS is
  // checksummed - so an un-normalised IN clause matches nothing and every rail
  // silently falls back to the live chain scan. That is exactly what happened:
  // the ledger path shipped, never engaged once, and the tests passed because
  // they asserted the FALLBACK worked rather than that the ledger was used.
  //
  // ONLY 0x addresses are folded. Solana and Algorand are base58/base32 and
  // case-SENSITIVE; lowercasing those would merge or lose distinct accounts,
  // which is the rule src/payer.js states for the same reason.
  const norm = (w) => (/^0x[0-9a-fA-F]{40}$/.test(String(w)) ? String(w).toLowerCase() : String(w));
  const list = (Array.isArray(wallets) ? wallets : [wallets]).filter(Boolean).map(norm);
  if (!chain || !list.length) return [];
  try {
    const placeholders = list.map(() => "?").join(",");
    const rows = db.prepare(
      `SELECT tx_hash, block, when_ts, payer, usd, asset, external
         FROM transfers WHERE chain = ? AND wallet IN (${placeholders})
        ORDER BY block DESC, when_ts DESC
        LIMIT ?`
    ).all(chain, ...list, Math.max(1, Math.min(50, limit)));
    return rows.map((r) => ({
      usd: Number(r.usd),
      from: r.payer || null,
      txHash: r.tx_hash,
      block: r.block ?? null,
      // when_ts is unix SECONDS; the card renders an ISO string.
      when: r.when_ts ? new Date(r.when_ts * 1000).toISOString() : null,
      external: rowIsExternal(chain, r),
      // Ours means our own wallet paid. A large inbound transfer from anyone
      // else is neither ours nor a per-call settle, so it must not read internal.
      internal: r.payer != null && OUR_EVM_WALLETS.has(r.payer),
      asset: r.asset || null,
      fromLedger: true,
    }));
  } catch {
    // A ledger read must never break the revenue page - the live scan is still
    // there, and returning [] routes the caller to it.
    return [];
  }
}

/** The newest settle one of OUR wallets paid into `wallets` on `chain`
 *  (a canary or volume run): not external, payer known, call-sized. The
 *  capped `ledgerRecent` page can hold only outside buyers on a busy rail,
 *  so the rail's proof row reads this instead. Null when none is recorded. */
export function ledgerNewestOwn(chain, wallets) {
  const norm = (w) => (/^0x[0-9a-fA-F]{40}$/.test(String(w)) ? String(w).toLowerCase() : String(w));
  const list = (Array.isArray(wallets) ? wallets : [wallets]).filter(Boolean).map(norm);
  if (!chain || !list.length) return null;
  try {
    const placeholders = list.map(() => "?").join(",");
    const r = db.prepare(
      `SELECT tx_hash, block, when_ts, usd FROM transfers
        WHERE chain = ? AND wallet IN (${placeholders}) AND external = 0 AND payer IS NOT NULL AND usd > 0 AND usd <= ?
        ORDER BY block DESC, when_ts DESC LIMIT 1`
    ).get(chain, ...list, MAX_CALL_USD);
    if (!r) return null;
    return { usd: Number(r.usd), txHash: r.tx_hash, block: r.block ?? null, when: r.when_ts ? new Date(r.when_ts * 1000).toISOString() : null };
  } catch { return null; }
}

// Tx hashes this ledger has actually SEEN ON-CHAIN, for reconciling against the
// settlement receipts recorded at serve time. `tx_hash` (not `txid`) is the
// join key: EVM txids carry a `:logIndex` suffix that a settle receipt never
// has, so matching on txid would report every EVM settlement as missing.
const qTxHashes = db.prepare("SELECT DISTINCT tx_hash FROM transfers WHERE chain = ? AND tx_hash IS NOT NULL");
/** Set of tx hashes seen on-chain for a chain. Case-exact: base58/base32
 *  signatures are case-sensitive, and folding them merges distinct txs. */
export function onchainTxHashes(chain) {
  return new Set(qTxHashes.all(String(chain || "")).map((r) => r.tx_hash));
}

/** Which chains this ledger actually tracks. A chain with NO coverage is not
 *  "clean" - it is unscanned, and reconciliation must say so rather than report
 *  its settlements as missing money.
 *
 *  Coverage is a cursor OR any recorded transfer, and it needs both halves. A
 *  cursor with no transfers yet is still scanned (we would know if a payment
 *  landed), and transfers with no cursor row still prove we can see the chain.
 *  Reading cursors alone classified a chain we plainly had data for as
 *  unverifiable. */
export function ledgerTrackedChains() {
  const out = new Map();
  for (const r of db.prepare("SELECT DISTINCT chain FROM transfers").all()) {
    out.set(r.chain, { updatedTs: null, caughtUp: null });
  }
  for (const r of db.prepare("SELECT chain, MAX(updated_ts) AS updated_ts, MIN(caught_up) AS caught_up FROM cursors GROUP BY chain").all()) {
    out.set(r.chain, { updatedTs: r.updated_ts || null, caughtUp: r.caught_up === 1 });
  }
  return out;
}

export function ledgerSyncState() {
  // The Solana reader's own state row is not a chain position.
  const rows = db.prepare("SELECT chain, wallet, next_block, caught_up, updated_ts FROM cursors").all().filter((r) => !isSolanaStateKey(r.wallet));
  const now = Math.floor(Date.now() / 1000);
  return rows
    .map((r) => ({
      chain: r.chain,
      // Never expose a full wallet on an ops surface; the prefix is enough to
      // tell two cursors on the same chain apart.
      wallet: String(r.wallet || "").slice(0, 10),
      nextBlock: r.next_block,
      caughtUp: r.caught_up === 1,
      updatedAt: r.updated_ts ? new Date(r.updated_ts * 1000).toISOString() : null,
      staleSeconds: r.updated_ts ? now - r.updated_ts : null,
    }))
    .sort((a, b) => a.chain.localeCompare(b.chain) || a.wallet.localeCompare(b.wallet));
}

// ---------------------------------------------------------------------------
// Sliced reads. The all-time summary, the daily series and the buyer events
// each read every transfer a wallet has, and on a long history each read was
// one synchronous turn of the event loop (the summary alone is refreshed every
// minute for the home page count). Each is written once, as a generator that
// asks for one wallet's rows at a time (a PairRead) and may yield between
// rows; runLedgerSteps answers the reads with one query each, back to back,
// exactly as before, and runLedgerStepsSliced answers them a page of rows at a
// time and spreads the whole computation over turns of at most
// LEDGER_SLICE_MS. Same generator, same arithmetic, same row order, so the two
// runs return the same value.
const LEDGER_SLICE_MS = 20;
const LEDGER_PAGE_ROWS = 2000;
const ROW_YIELD_EVERY = 2000;
const PAIR_ROW_COLS = "chain, wallet, block, when_ts, payer, usd, asset, external, tx_hash";
const qPairRows = db.prepare(`SELECT ${PAIR_ROW_COLS} FROM transfers WHERE chain = ? AND wallet = ?`);
// The same rows' ids, in the same order (the same WHERE, answered from the
// same index), then the rows themselves fetched by id a page at a time.
const qPairRowids = db.prepare("SELECT rowid FROM transfers WHERE chain = ? AND wallet = ?").pluck();
const qRowsByRowid = db.prepare(`SELECT rowid AS rid, ${PAIR_ROW_COLS} FROM transfers WHERE rowid IN (SELECT value FROM json_each(?))`);
/** A request for one wallet's transfer rows; `agg` asks for the summary sums instead. */
const pairRead = (chain, wallet, agg = false) => ({ pairRead: true, chain, wallet, agg });
function sliceClock() {
  let until = performance.now() + LEDGER_SLICE_MS;
  return async () => {
    if (performance.now() < until) return;
    await new Promise((r) => setImmediate(r));
    until = performance.now() + LEDGER_SLICE_MS;
  };
}
async function pairRowsSliced(chain, wallet, tick) {
  const ids = qPairRowids.all(chain, wallet);
  await tick();
  const pos = new Map();
  for (let i = 0; i < ids.length; i++) pos.set(ids[i], i);
  await tick();
  const out = new Array(ids.length);
  for (let i = 0; i < ids.length; i += LEDGER_PAGE_ROWS) {
    for (const r of qRowsByRowid.all(JSON.stringify(ids.slice(i, i + LEDGER_PAGE_ROWS)))) {
      const at = pos.get(r.rid);
      if (at !== undefined && r.chain === chain && r.wallet === wallet) out[at] = r;
    }
    await tick();
  }
  // A row removed between the id read and its page is simply not there.
  return out.filter(Boolean);
}
// SQLite's own SUM over REAL values (Kahan-Babuska-Neumaier, SQLite 3.43+),
// so a sum taken here over the same rows in the same order is the number the
// summary's SQL returns.
function kbnSum() {
  let sum = 0, err = 0, any = false;
  return {
    add(r) {
      any = true;
      const t = sum + r;
      if (Math.abs(sum) > Math.abs(r)) err += (sum - t) + r; else err += (r - t) + sum;
      sum = t;
    },
    value() { return any ? sum + err : 0; },
  };
}
async function summaryAggSliced(chain, wallet, tick) {
  const rows = await pairRowsSliced(chain, wallet, tick);
  const usd = kbnSum(), extUsd = kbnSum();
  let n = 0, extN = 0;
  const bought = [];
  for (const t of rows) {
    n++; usd.add(t.usd);
    if (t.external !== 1 && t.usd > MAX_CALL_USD && rowIsExternal(chain, t)) bought.push(t.usd);
    if (t.external === 1 && t.usd + DUST_EPSILON >= payerDustFloorUsd) { extUsd.add(t.usd); extN++; }
    if (n % ROW_YIELD_EVERY === 0) await tick();
  }
  return withOverCapPurchases({ n, usd: usd.value(), extUsd: extUsd.value(), extN }, bought);
}
const qSummaryAgg = () => db.prepare(`SELECT
      COUNT(*) AS n, COALESCE(SUM(usd), 0) AS usd,
      COALESCE(SUM(CASE WHEN external = 1 AND usd + ${DUST_EPSILON} >= ? THEN usd END), 0) AS extUsd,
      COALESCE(SUM(CASE WHEN external = 1 AND usd + ${DUST_EPSILON} >= ? THEN 1 ELSE 0 END), 0) AS extN
    FROM transfers WHERE chain = ? AND wallet = ?`);
const qOverCap = db.prepare("SELECT tx_hash, payer, usd, external FROM transfers WHERE chain = ? AND wallet = ? AND external = 0 AND usd > ?");
/** The summary sums with the wallet's larger transfers that were purchases
 *  (rowIsExternal) added to the external pair. */
function withOverCapPurchases(sums, bought) {
  bought.sort((a, b) => a - b); // one order, so both readers sum to the same bit
  return bought.length ? { ...sums, extUsd: sums.extUsd + bought.reduce((a, b) => a + b, 0), extN: sums.extN + bought.length } : sums;
}
/** One wallet's summary sums, in one call. */
function summaryAgg(q, chain, wallet) {
  const bought = qOverCap.all(chain, wallet, MAX_CALL_USD).filter((t) => rowIsExternal(chain, t)).map((t) => t.usd);
  return withOverCapPurchases(q.get(payerDustFloorUsd, payerDustFloorUsd, chain, wallet), bought);
}
function runLedgerSteps(gen) {
  let q = null;
  let r = gen.next();
  while (!r.done) {
    const v = r.value;
    let answer;
    if (v?.pairRead && v.agg) answer = summaryAgg(q || (q = qSummaryAgg()), v.chain, v.wallet);
    else if (v?.pairRead) answer = qPairRows.all(v.chain, v.wallet);
    r = gen.next(answer);
  }
  return r.value;
}
async function runLedgerStepsSliced(gen) {
  const tick = sliceClock();
  let r = gen.next();
  while (!r.done) {
    const v = r.value;
    let answer;
    if (v?.pairRead && v.agg) answer = await summaryAggSliced(v.chain, v.wallet, tick);
    else if (v?.pairRead) answer = await pairRowsSliced(v.chain, v.wallet, tick);
    else await tick();
    r = gen.next(answer);
  }
  return r.value;
}

/** Test hook: the longest stretch one step of a sliced read runs between its
 *  yields, in milliseconds of `clock` (this thread's CPU by default; a test
 *  can pass a clock that also counts a blocking wait). A wallet's rows are
 *  answered outside the timing, as the sliced runner answers them a page at
 *  a time. The sliced runner can only yield where a step does. `windows`
 *  lists each step's milliseconds and whether it began with a pair's answer
 *  (its rows, or its aggregate). */
export function _longestLedgerStepForTests(kind, wallets, { clock } = {}) {
  const gen = kind === "events" ? externalPaymentEventSteps(wallets) : kind === "daily" ? ledgerDailySteps(wallets, null, { withScope: true }) : ledgerSummarySteps(wallets);
  const cpuMs = typeof clock === "function" ? clock : () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };
  let q = null, longest = 0, steps = 0, answer;
  const windows = [];
  for (;;) {
    const fed = answer !== undefined;
    const c0 = cpuMs();
    const r = gen.next(answer);
    const ms = cpuMs() - c0;
    longest = Math.max(longest, ms);
    steps++;
    windows.push({ ms, fed });
    if (r.done) return { longestMs: longest, steps, windows };
    const v = r.value;
    answer = undefined;
    if (v?.pairRead && v.agg) answer = summaryAgg(q || (q = qSummaryAgg()), v.chain, v.wallet);
    else if (v?.pairRead) answer = qPairRows.all(v.chain, v.wallet);
  }
}

export function ledgerSummary(wallets) { return runLedgerSteps(ledgerSummarySteps(wallets)); }
/** ledgerSummary spread over event-loop turns (same value). */
export function ledgerSummaryAsync(wallets) { return runLedgerStepsSliced(ledgerSummarySteps(wallets)); }
function* ledgerSummarySteps(wallets) {
  const per = {};
  let allTimeExternalUsd = 0;
  let allTimeExternalCount = 0;
  let allTimeInboundUsd = 0;
  let allTimeInboundCount = 0;
  // External = classified external AND at least the dust floor (a transfer
  // under the cheapest catalog price paid for no call). Inbound keeps every
  // transfer: it is throughput, ours and dust included (qSummaryAgg).
  for (const [chain, wallet] of walletPairs(wallets)) {
    if (!wallet) continue;
    const t = yield pairRead(chain, wallet, true);
    const cur = getCursor.get(chain, wallet);
    // Two wallets on one chain (treasury + spending) ACCUMULATE into one row.
    const p = per[chain] || (per[chain] = { externalUsd: 0, externalCount: 0, inboundUsd: 0, inboundCount: 0, caughtUp: true, syncedAt: null, oldestSyncedAt: null });
    p.externalUsd = Number((p.externalUsd + t.extUsd).toFixed(6));
    p.externalCount += t.extN;
    p.inboundUsd = Number((p.inboundUsd + t.usd).toFixed(6));
    p.inboundCount += t.n;
    // Until every older Solana transaction has been read (no row: that has not
    // begun), payments are still being added.
    const historyDone = chain !== "solana" || Boolean(getCursor.get(chain, solanaStateKey(wallet))?.caught_up);
    p.caughtUp = p.caughtUp && Boolean(cur?.caught_up) && historyDone;
    p.syncedAt = Math.max(p.syncedAt ?? 0, cur?.updated_ts ?? 0) || null;
    // The chain's figures are only as fresh as its least recently read wallet.
    p.oldestSyncedAt = cur?.updated_ts ? Math.min(p.oldestSyncedAt ?? Infinity, cur.updated_ts) : p.oldestSyncedAt;
    allTimeExternalUsd += t.extUsd;
    allTimeExternalCount += t.extN;
    allTimeInboundUsd += t.usd;
    allTimeInboundCount += t.n;
  }
  // Tempo is not a scanned chain, so its external settlements come from the
  // sales ledger (deduped against the transfers above). The on-chain figures
  // keep their meaning; the combined pair is what /revenue headlines.
  let tempoCount = 0, tempoUsd = 0;
  yield;
  for (const r of yield* tempoExternalRowsSteps()) { tempoCount++; tempoUsd += r.usd; }
  // Circle Gateway batched sales settle off chain at Gateway and are credited
  // to our Gateway balance, so no treasury transfer carries them: they come
  // from the sales ledger too. A withdrawal later mints that balance on chain,
  // and syncEvmChain records no mint, so nothing is counted twice. Present
  // only once such a sale exists.
  yield;
  const gw = gatewayBatchedPayments();
  // Lightning sales (x402 lnbtc, L402 and MPP) are paid in sats over no chain
  // the scan reads, so they come from the sales ledger too, each once by its
  // wire. Present only once such a sale exists.
  yield;
  const ln = lightningSales();
  // AWS Marketplace sales are paid on the buyer's AWS bill: no chain carries
  // them and no transfer reaches a scanned wallet, so they come from the
  // sales ledger too, each once (an aggregate; no row is published). Present
  // only once an outside sale exists.
  yield;
  const aws = awsMarketplaceSales();
  // Card payments (reports, monitor invoices, credit packs, seller ads, and
  // tool calls paid by card over MPP), net of refunds and disputes, from the
  // sales ledger: no chain carries them. A call paid from credits spends a
  // pack already counted, so it is never added. Present only once a card
  // payment exists.
  yield;
  const direct = cardSales(), overMpp = mppCardPayments();
  const cards = { allTimeCount: direct.allTimeCount + overMpp.externalCount, allTimeUsd: +(direct.allTimeUsd + overMpp.externalUsd).toFixed(2) };
  return {
    allTimeExternalUsd: Number(allTimeExternalUsd.toFixed(6)),
    allTimeExternalCount,
    tempoExternal: { count: tempoCount, usd: Number(tempoUsd.toFixed(6)), source: "sales ledger, Tempo MPP settlements (tempo/charge and tempo/subscription), external rows only" },
    allTimeExternalWithTempoCount: allTimeExternalCount + tempoCount,
    allTimeExternalWithTempoUsd: Number((allTimeExternalUsd + tempoUsd).toFixed(6)),
    ...(gw.count ? {
      gatewayBatched: {
        count: gw.count, externalCount: gw.externalCount, externalUsd: gw.externalUsd,
        settledOffChain: true,
        source: "sales ledger, Circle Gateway batched x402 settlements (wire gateway-batched): settled off chain at Circle Gateway and credited to our Gateway balance, withdrawn on chain separately; a withdrawal is not counted again",
      },
    } : {}),
    ...(ln.count ? {
      lightning: {
        count: ln.count, externalCount: ln.externalCount, externalUsd: ln.externalUsd,
        byWire: Object.fromEntries(Object.entries(ln.byWire).map(([w, e]) => [w, { count: e.count, externalCount: e.external, externalUsd: e.externalUsd }])),
        settledOffChain: true,
        source: "sales ledger, Lightning sales (wires x402-lnbtc, l402 and mpp-lightning): paid in sats over no chain the scan reads, each counted once at the USD quote it was sold for",
      },
    } : {}),
    ...(aws.externalCount ? {
      awsMarketplace: {
        externalCount: aws.externalCount, externalUsd: aws.externalUsd,
        settledOffChain: true,
        source: "sales ledger, AWS Marketplace sales (rail aws): paid on the buyer's AWS bill over no chain the scan reads, each counted once at the price it was sold for; outside sales only",
      },
    } : {}),
    ...(cards.allTimeCount ? {
      card: {
        count: cards.allTimeCount, usd: cards.allTimeUsd,
        settledOffChain: true,
        source: "sales ledger, card payments from outside buyers (reports, monitor invoices, credit packs, seller ads and tool calls paid by card over MPP), each counted once and net of refunds and disputes; a call paid from credits is not counted again. Included in allTimeExternalAllCount and allTimeExternalAllUsd",
      },
    } : {}),
    ...(gw.count || ln.count || aws.externalCount || cards.allTimeCount ? {
      // Every external figure: the on-chain transfers, Tempo, Gateway batched, Lightning, AWS Marketplace and card.
      allTimeExternalAllCount: allTimeExternalCount + tempoCount + gw.externalCount + ln.externalCount + aws.externalCount + cards.allTimeCount,
      allTimeExternalAllUsd: Number((allTimeExternalUsd + tempoUsd + gw.externalUsd + ln.externalUsd + aws.externalUsd + cards.allTimeUsd).toFixed(6)),
    } : {}),
    // ALL settled inbound transfers, our own canary/volume/test wallets
    // included — the /revenue throughput band's number. Never presented as
    // revenue: throughput proves the rails, external proves the demand.
    allTimeInboundUsd: Number(allTimeInboundUsd.toFixed(6)),
    allTimeInboundCount,
    perChain: per,
    persistent: ledgerPersistent,
    syncing: Object.values(per).some((p) => !p.caughtUp),
  };
}

let loopStarted = false;
/** Boot the background sync loop. Fast ticks while backfilling, then a
 *  5-minute tail. Errors back off to the next tick — never crash the app. */
/** Daily revenue series for the /revenue chart: one row per (day, chain) with
 *  external vs internal (canary-sized) USD + tx counts. Funding/sweep-sized
 *  non-external inbound is EXCLUDED — the chart compares revenue-shaped flows.
 *  EVM rows carry no when_ts; their day is estimated from block height
 *  anchored to the sync cursor (next_block ≈ chain head at updated_ts) via the
 *  per-chain block cadence — no network calls, accurate to sync lag, and
 *  drift over months only ever mis-buckets a row by a day at the boundary. */
// `mppTx` is an optional Set of tx hashes whose credential arrived over the MPP
// wire (from the separate sales db — on-chain, an MPP settlement is identical to
// an x402 one, so the wire cannot be derived here). When supplied, each bucket
// also carries its MPP subset, letting the chart filter by wire. Absent or
// empty, the extra fields are all zero and the series behaves exactly as before.
// `withScope` returns { days, scope } instead of the bare array. Opt-in, so
// every existing caller keeps the array it has always been handed and only
// /api/revenue/daily - the one surface that PUBLISHES this series - has to
// carry the disclosure.
//
// THREE FILTERS, NONE OF THEM DISCLOSED, until 2026-09-22. This series drops
// undateable rows, internal transfers over MAX_CALL_USD, and everything before
// REVENUE_DAILY_START - and then /revenue headlines it as "every settled
// on-chain transaction, ours included". Measured on prod that day: the days
// sum to 42,951 transactions / $571.82 against /api/revenue's own allTime of
// 43,665 / $664.70, and 24 of the missing rows are real outside customers who
// paid before the chart's epoch. Both sibling series (/api/calls/daily,
// /api/sales) carry recordingSince; this one was the odd one out, so anyone
// reconciling us found two of our own numbers disagreeing by $92.89 with
// nothing in either response to explain it.
export function ledgerDaily(wallets, mppTx = null, opts = {}) { return runLedgerSteps(ledgerDailySteps(wallets, mppTx, opts)); }
/** ledgerDaily spread over event-loop turns (same value). */
export function ledgerDailyAsync(wallets, mppTx = null, opts = {}) { return runLedgerStepsSliced(ledgerDailySteps(wallets, mppTx, opts)); }
function* ledgerDailySteps(wallets, mppTx = null, { withScope = false } = {}) {
  // Counted while filtering, never re-derived: a disclosure computed from a
  // second pass can drift from the filter it describes.
  let droppedUndateable = 0;
  const droppedOverCap = { transactions: 0, usd: 0 };
  const droppedDust = { transactions: 0, usd: 0 };
  const isMpp = (h) => {
    if (!mppTx || !mppTx.size || !h) return false;
    return mppTx.has(h) || (/^0x[0-9a-fA-F]+$/.test(h) && mppTx.has(h.toLowerCase()));
  };
  const chains = walletPairs(wallets);
  // Settled-to split: rows received by the SOR spending wallet (self-funding
  // slugs: the route-execute tiers) vs the treasury. On-chain
  // truth by receiving wallet - the /revenue SOR filter reads these fields.
  const sorWallets = new Set([
    ...(wallets.baseExtraWallets || []).filter(Boolean).map((w) => w.toLowerCase()),
    // AVM addresses join verbatim - never case-folded.
    ...(wallets.algorandExtraWallets || []).filter(Boolean),
  ]);
  const byDay = new Map(); // "YYYY-MM-DD|chain" -> {extUsd, extTx, intUsd, intTx}
  const points = new Map(); // chain -> dated points, read once per walk
  for (const [chain, wallet] of chains) {
    if (!wallet) continue;
    // As in externalPaymentEventSteps: the anchors in a step of their own.
    if (!points.has(chain)) { yield; points.set(chain, datedPoints(chain)); yield; }
    const dateOf = undatedRowDater(chain, wallet, { anchorsFor: (c, w) => datedAnchors(c, w, points.get(c)) });
    let seen = 0;
    for (const t of yield pairRead(chain, wallet)) {
      if (++seen % ROW_YIELD_EVERY === 0) yield;
      if (t.chain !== chain) continue;
      let ms = t.when_ts ? t.when_ts * 1000 : null;
      if (ms == null) ms = dateOf(t.block);
      if (ms == null) { droppedUndateable++; continue; } // undateable row — skip rather than guess
      const day = new Date(ms).toISOString().slice(0, 10);
      const key = `${day}|${chain}`;
      const b = byDay.get(key) || {
        day, chain, extUsd: 0, extTx: 0, intUsd: 0, intTx: 0,
        extMppUsd: 0, extMppTx: 0, intMppUsd: 0, intMppTx: 0,
        extSorUsd: 0, extSorTx: 0, intSorUsd: 0, intSorTx: 0,
      };
      const mpp = isMpp(t.tx_hash);
      const sor = sorWallets.has(wallet);
      const external = rowIsExternal(chain, t);
      if (external && belowDust(t.usd)) {
        // Under the cheapest catalog price: paid for no call. Out of the
        // external series exactly as ledgerSummary leaves it out of the
        // external totals (the payer dust floor), and NAMED in the scope.
        droppedDust.transactions += 1; droppedDust.usd += t.usd;
      } else if (external) {
        b.extUsd += t.usd; b.extTx += 1;
        if (mpp) { b.extMppUsd += t.usd; b.extMppTx += 1; }
        if (sor) { b.extSorUsd += t.usd; b.extSorTx += 1; }
      } else if (t.usd <= MAX_CALL_USD) { // canary-sized only
        b.intUsd += t.usd; b.intTx += 1;
        if (mpp) { b.intMppUsd += t.usd; b.intMppTx += 1; }
        if (sor) { b.intSorUsd += t.usd; b.intSorTx += 1; }
      } else {
        // A transfer larger than a call that no sale explains: treasury
        // funding, not traffic. Correctly excluded from a per-call series, and correctly
        // NAMED rather than silently missing from the totals.
        droppedOverCap.transactions += 1; droppedOverCap.usd += t.usd;
      }
      byDay.set(key, b);
    }
  }
  // Chart epoch: the pre-launch trickle (ledger backfill of pre-launch dust)
  // adds a flat run of near-zero bars — start the series at June 15 unless
  // the operator overrides.
  const start = process.env.REVENUE_DAILY_START || "2026-06-15";
  const all = [...byDay.values()];
  // The ledger's own earliest dated day, before the epoch cuts it - so the
  // response can say what it is NOT showing rather than only where it starts.
  let firstDay = null;
  const droppedPreEpoch = { transactions: 0, usd: 0 };
  for (const b of all) {
    if (firstDay === null || b.day < firstDay) firstDay = b.day;
    if (b.day < start) {
      droppedPreEpoch.transactions += b.extTx + b.intTx;
      droppedPreEpoch.usd += b.extUsd + b.intUsd;
    }
  }
  const days = all
    .filter((b) => b.day >= start)
    .map((b) => ({
      ...b,
      extUsd: Number(b.extUsd.toFixed(6)), intUsd: Number(b.intUsd.toFixed(6)),
      extMppUsd: Number(b.extMppUsd.toFixed(6)), intMppUsd: Number(b.intMppUsd.toFixed(6)),
    }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.chain.localeCompare(b.chain)));
  if (!withScope) return days;
  const usd = (n) => Number(Number(n).toFixed(6));
  const excluded = {
    beforeSeriesStart: { transactions: droppedPreEpoch.transactions, usd: usd(droppedPreEpoch.usd) },
    internalOverMaxCallUsd: { transactions: droppedOverCap.transactions, usd: usd(droppedOverCap.usd), maxCallUsd: MAX_CALL_USD },
    externalUnderDustFloor: { transactions: droppedDust.transactions, usd: usd(droppedDust.usd), dustFloorUsd: payerDustFloorUsd },
    undateable: { transactions: droppedUndateable },
  };
  // Derived from the counters, never asserted: an empty ledger is complete, and
  // one dropped row is not.
  const complete = excluded.beforeSeriesStart.transactions === 0
    && excluded.internalOverMaxCallUsd.transactions === 0
    && excluded.externalUnderDustFloor.transactions === 0
    && excluded.undateable.transactions === 0;
  return {
    days,
    scope: {
      recordingSince: firstDay,
      seriesStart: start,
      complete,
      excluded,
      note: complete
        ? `This series covers every dated transfer in the ledger from ${start}.`
        : `This series starts ${start} and is NOT the whole ledger: ${excluded.beforeSeriesStart.transactions} transactions ($${excluded.beforeSeriesStart.usd}) settled before it, ${excluded.internalOverMaxCallUsd.transactions} transfers over $${MAX_CALL_USD} are excluded because no sale in our records matches them, ${excluded.externalUnderDustFloor.transactions} outside transfers ($${excluded.externalUnderDustFloor.usd}) under the $${payerDustFloorUsd} dust floor are excluded because they cannot have paid for a call, and ${excluded.undateable.transactions} rows carry no usable date. /api/revenue allTime is the unfiltered total, and its headline pair also counts card payments (allTime.card), which this series never holds; the two will not reconcile without this object.`,
    },
  };
}

/**
 * Distinct EXTERNAL buyers per day, oldest first.
 *
 * Answers "are we winning more buyers, or is the same handful paying more?",
 * which transaction counts alone cannot: 200 calls is one whale or fifty
 * customers and the revenue line looks identical either way.
 *
 * Three things this gets right on purpose:
 *   • A buyer is counted ONCE PER DAY no matter how many chains they paid on.
 *     The transfer rows are keyed by day+chain, so counting there would report
 *     a multi-chain buyer as two buyers.
 *   • `cumulative` is a running UNION, never a sum of the daily counts. Summing
 *     distinct counts double-counts every returning buyer and would turn a
 *     stagnant handful into an impressive-looking climb — the exact illusion
 *     this series exists to dispel.
 *   • `newBuyers` is measured against ALL prior history, not just the charted
 *     window, so nobody is called "new" merely because the epoch cuts them off.
 *
 * `unattributed` counts external payments whose payer could not be read from
 * the chain scan. Those are in the revenue totals but cannot be attributed to a
 * buyer, so the page can say so instead of quietly undercounting.
 *
 * Returns counts only. Buyer addresses are public on-chain, but publishing a
 * per-day roster of who pays us is a customer list, so it stays out.
 */
/** Monday (UTC) of the ISO week holding a YYYY-MM-DD day, as YYYY-MM-DD. */
/** First day of `day`'s UTC month, the month twin of weekStartOf. */
export function monthStartOf(day) {
  return `${String(day).slice(0, 7)}-01`;
}

export function weekStartOf(day) {
  const d = new Date(`${day}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

/** A payer as one buyer identity across rails: EVM addresses are
 *  case-insensitive and fold to lowercase (so a wallet paying on Base and on
 *  Tempo is one buyer); base58/Stellar/Algorand stay case-exact (src/payer.js). */
function buyerKey(raw) {
  if (!raw) return null;
  return /^0x[0-9a-fA-F]{40}$/.test(raw) ? raw.toLowerCase() : raw;
}

/** The EVM address inside a Tempo payer, whether stored bare or as a did:pkh
 *  (`did:pkh:eip155:4217:0x...`). Anything else is unattributable. */
function tempoPayerKey(raw) {
  const m = String(raw || "").match(/0x[0-9a-fA-F]{40}/);
  return m ? m[0].toLowerCase() : null;
}

/** Lowercased tx hashes from `txs` that already appear in the transfers table. */
// One indexed lookup per Tempo tx, a bare yield every TEMPO_TX_YIELD_EVERY.
const TEMPO_TX_YIELD_EVERY = 256;
let tempoRowCostForTests = null;
/** Test hook: extra work run after every Tempo tx lookup (a slow host, simulated). */
export function _setTempoRowCostForTests(fn) { tempoRowCostForTests = typeof fn === "function" ? fn : null; }
function* onchainTxSetSteps(txs) {
  const found = new Set();
  if (!txs.length) return found;
  const q = db.prepare("SELECT 1 FROM transfers WHERE tx_hash = ? OR tx_hash = ? LIMIT 1");
  let n = 0;
  for (const tx of txs) {
    const s = String(tx);
    if (q.get(s, s.toLowerCase())) found.add(s.toLowerCase());
    if (tempoRowCostForTests) tempoRowCostForTests();
    if (++n % TEMPO_TX_YIELD_EVERY === 0) yield;
  }
  return found;
}

/**
 * External Tempo MPP settlements from the sales ledger (tempo/charge and
 * tempo/subscription), minus any whose tx is already a transfer in this
 * ledger, so a payment is never counted by both sources. Only Tempo: MPP over
 * Base/Celo settles as an ordinary on-chain transfer and is already here.
 */
// As steps: the sales-ledger read yields between its pages and the dedupe
// between lookups, so the sliced runner spreads both over turns on elapsed
// time (the read and the lookups grow with the Tempo history, and in one turn
// they held the loop for the whole of it).
function* tempoExternalRowsSteps() {
  const tempo = yield* externalTempoPaymentsSteps();
  const onchain = yield* onchainTxSetSteps(tempo.map((r) => r.tx).filter(Boolean));
  return tempo.filter((r) => !(r.tx && onchain.has(String(r.tx).toLowerCase())));
}

/**
 * Every EXTERNAL payment the buyer figures count, as {day, payer|null}: the
 * on-chain inbound transfers this ledger scans, plus external Tempo MPP
 * settlements from the sales ledger (Tempo is not a scanned chain). Internal
 * classification is each source's own, never re-derived here. A Tempo row
 * whose tx is also in the transfers table is skipped, so no payment is
 * counted twice. Undateable on-chain rows are skipped rather than guessed.
 */
// The daily, weekly and monthly buyer series, concentration and retention
// each read this full history. A caller building several of them at once
// reads it ONCE (externalPaymentEventsFor) and passes `{ events }` to each;
// a figure asked for on its own reads fresh.
// A DUST FLOOR FOR "A WALLET THAT PAID US".
//
// A transfer smaller than the cheapest price we sell cannot have paid for a
// call. Address-poisoning sends exactly that: a sub-cent transfer from a
// lookalike of a wallet we really trade with, so the lookalike lands in our
// history. Measured on /revenue: a $0.00001 transfer from an address mimicking
// the CI burner's first and last characters counted as an outside paying
// agent. The floor is DERIVED from the catalog (server.js sets it to the
// cheapest priced tool at boot), never a typed address list, so it catches the
// next lookalike too. Unset (0) means no floor, which is what tests and
// scripts that do not boot the catalog get.
let payerDustFloorUsd = 0;
const DUST_EPSILON = 1e-9;
/** Set the floor: the cheapest price in the catalog, in USD. */
export function setPayerDustFloorUsd(usd) {
  const n = Number(usd);
  payerDustFloorUsd = Number.isFinite(n) && n > 0 ? n : 0;
}
/** The current floor (0 = none). */
export function getPayerDustFloorUsd() { return payerDustFloorUsd; }
const belowDust = (usd) => payerDustFloorUsd > 0 && !(Number(usd) + DUST_EPSILON >= payerDustFloorUsd);

// A REFERRAL SALE'S BUYER. A sale through the referral network's split
// contract (REFERRAL_PAY_TO, src/referral-gate.js) reaches our wallet as a
// transfer FROM that contract, in the transaction that settled it: the
// ledger counts it once, as an outside payment, like any other. Its payer on
// chain is the contract, which bought nothing: read as a buyer, every
// referral sale would fold into one "wallet". The buyer is the one the sales
// ledger booked under that transaction (the referral rail's row, payer from
// the signed authorization), so the payment is attributed to them; a row of
// our own (a test purchase) is not an outside buyer's payment and is left
// out; with no row booked yet the payment counts, unattributed.
const referralSplitContract = () => {
  const a = String(process.env.REFERRAL_PAY_TO || "").trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(a) ? a : null;
};
/** The buyer behind a transfer from the split contract: { skip } for our own
 *  row, { payer } otherwise (null when no row is booked). `taken` counts the
 *  rows already given to earlier transfers of the same transaction. */
function referralBuyerOf(t, taken) {
  const tx = String(t.tx_hash || "").toLowerCase();
  if (!tx) return { payer: null };
  const rows = privateRailBuyersByTx(tx, "referral");
  const i = taken.get(tx) || 0;
  taken.set(tx, i + 1);
  const r = rows[i];
  if (!r) return { payer: null };
  if (r.internal) return { skip: true };
  return { payer: buyerKey(r.payer || null) };
}

export function externalPaymentEventsFor(wallets) { return readExternalPaymentEvents(wallets); }
/** externalPaymentEventsFor spread over event-loop turns (same events, same order). */
export function externalPaymentEventsForAsync(wallets) { return runLedgerStepsSliced(externalPaymentEventSteps(wallets)); }
function externalPaymentEvents(wallets, events) { return events || readExternalPaymentEvents(wallets); }
function readExternalPaymentEvents(wallets) { return runLedgerSteps(externalPaymentEventSteps(wallets)); }
function* externalPaymentEventSteps(wallets) {
  const out = [];
  const split = referralSplitContract();
  const taken = new Map(); // tx -> referral rows already attributed
  const points = new Map(); // chain -> dated points, read once per walk
  for (const [chain, wallet] of walletPairs(wallets)) {
    if (!wallet) continue;
    // The chain's block anchors in a step of their own, once per walk: read
    // on the first undated row, they held that row page's step for the read,
    // and read per wallet, once for each wallet a chain carries.
    if (!points.has(chain)) { yield; points.set(chain, datedPoints(chain)); yield; }
    const dateOf = undatedRowDater(chain, wallet, { anchorsFor: (c, w) => datedAnchors(c, w, points.get(c)) });
    let seen = 0;
    for (const t of yield pairRead(chain, wallet)) {
      if (++seen % ROW_YIELD_EVERY === 0) yield;
      if (t.chain !== chain || !rowIsExternal(chain, t)) continue;
      // Under the cheapest catalog price: not a payment for a call (see the
      // dust floor above), so not a paying agent.
      if (belowDust(t.usd)) continue;
      let ms = t.when_ts ? t.when_ts * 1000 : null;
      if (ms == null) ms = dateOf(t.block);
      if (ms == null) continue;
      if (split && String(t.payer || "").toLowerCase() === split) {
        const b = referralBuyerOf(t, taken);
        if (b.skip) continue;
        out.push({ day: new Date(ms).toISOString().slice(0, 10), payer: b.payer });
        continue;
      }
      out.push({ day: new Date(ms).toISOString().slice(0, 10), payer: buyerKey(t.payer || null) });
    }
  }
  yield;
  let tempoSeen = 0;
  for (const r of yield* tempoExternalRowsSteps()) {
    if (++tempoSeen % ROW_YIELD_EVERY === 0) yield;
    if (!Number.isFinite(r.ts)) continue;
    out.push({ day: new Date(r.ts).toISOString().slice(0, 10), payer: tempoPayerKey(r.payer) });
  }
  return out;
}

/** Per-day payer sets + first-seen map + unattributed counts, across ALL
 *  history. Shared by the daily and weekly buyer series so the two can never
 *  disagree about who a buyer is or when they were first seen. */
function buyerDaySets(wallets, events) {
  const byDay = new Map(); // day -> Set(payer)
  const unattributed = new Map(); // day -> count
  const firstSeen = new Map(); // payer -> earliest day ever, across ALL history
  for (const { day, payer } of externalPaymentEvents(wallets, events)) {
    if (!payer) { unattributed.set(day, (unattributed.get(day) || 0) + 1); continue; }
    if (!byDay.has(day)) byDay.set(day, new Set());
    byDay.get(day).add(payer);
    const prev = firstSeen.get(payer);
    if (!prev || day < prev) firstSeen.set(payer, day);
  }

  const start = process.env.REVENUE_DAILY_START || "2026-06-15";
  const allDays = [...new Set([...byDay.keys(), ...unattributed.keys()])].sort();
  return { byDay, unattributed, firstSeen, allDays, start };
}

export function ledgerBuyersDaily(wallets, { events } = {}) {
  const { byDay, unattributed, firstSeen, allDays, start } = buyerDaySets(wallets, events);
  const seen = new Set();
  const out = [];
  for (const day of allDays) {
    const set = byDay.get(day) || new Set();
    for (const p of set) seen.add(p); // union BEFORE the window filter, so the
    // cumulative line is a true all-time distinct count rather than restarting
    // at the chart epoch.
    if (day < start) continue;
    let fresh = 0;
    for (const p of set) if (firstSeen.get(p) === day) fresh++;
    out.push({
      day,
      buyers: set.size,
      newBuyers: fresh,
      returningBuyers: set.size - fresh,
      cumulative: seen.size,
      unattributed: unattributed.get(day) || 0,
    });
  }
  return out;
}

/**
 * Distinct external buyers per ISO week (Monday-start, UTC). The same four
 * invariants as the daily series, and one more that only exists at this
 * grain: a WEEK'S distinct count is the union of its days, never the sum of
 * the daily counts - a buyer paying on Monday and Wednesday is one weekly
 * buyer, and summing the daily rows would report two. That is why the client
 * cannot fold the daily series itself and this is served instead.
 *
 * `week` is the Monday; `weekEnd` the Sunday; the newest week is usually
 * partial and says so (`partial: true`, `daysCovered`) so a reader does not
 * compare a two-day week against seven-day ones. A buyer is `new` in the week
 * of their first-ever payment across all history, whatever the chart epoch.
 */
export function ledgerBuyersWeekly(wallets, { events } = {}) {
  const { byDay, unattributed, firstSeen, allDays, start } = buyerDaySets(wallets, events);
  const seen = new Set();
  const weeks = new Map(); // monday -> { set, fresh, unattributed, days }
  for (const day of allDays) {
    const set = byDay.get(day) || new Set();
    for (const p of set) seen.add(p);
    if (day < start) continue;
    const wk = weekStartOf(day);
    let w = weeks.get(wk);
    if (!w) { w = { set: new Set(), fresh: new Set(), unattributed: 0, days: new Set(), cumulative: 0 }; weeks.set(wk, w); }
    for (const p of set) { w.set.add(p); if (weekStartOf(firstSeen.get(p)) === wk) w.fresh.add(p); }
    w.unattributed += unattributed.get(day) || 0;
    w.days.add(day);
    w.cumulative = seen.size; // union as of the last day of the week seen so far
  }
  const today = new Date().toISOString().slice(0, 10);
  const out = [];
  for (const wk of [...weeks.keys()].sort()) {
    const w = weeks.get(wk);
    const end = new Date(`${wk}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + 6);
    const weekEnd = end.toISOString().slice(0, 10);
    out.push({
      week: wk,
      weekEnd,
      buyers: w.set.size,
      newBuyers: w.fresh.size,
      returningBuyers: w.set.size - w.fresh.size,
      cumulative: w.cumulative,
      unattributed: w.unattributed,
      daysCovered: w.days.size,
      partial: weekEnd >= today,
    });
  }
  return out;
}

/**
 * Monthly buyers: the same union the weekly series computes, over UTC months.
 *
 * Exists for the same reason the weekly one does, and the reason is worth
 * repeating because it is the whole hazard of adding a coarser bucket: a
 * distinct count CANNOT be folded from finer buckets. A buyer who pays on the
 * 3rd and the 20th is one monthly buyer, and summing daily or weekly rows
 * would report two. The client therefore never folds buyers itself; it asks
 * for this series, exactly as it does for weeks.
 *
 * `month` is the first of the month; `monthEnd` the last day; the newest month
 * is usually partial and says so, so nobody compares a three-day month against
 * full ones. A buyer is `new` in the month of their first-ever payment across
 * all history, whatever the chart epoch.
 */
export function ledgerBuyersMonthly(wallets, { events } = {}) {
  const { byDay, unattributed, firstSeen, allDays, start } = buyerDaySets(wallets, events);
  const seen = new Set();
  const months = new Map();
  for (const day of allDays) {
    const set = byDay.get(day) || new Set();
    for (const p of set) seen.add(p);
    if (day < start) continue;
    const mk = monthStartOf(day);
    let m = months.get(mk);
    if (!m) { m = { set: new Set(), fresh: new Set(), unattributed: 0, days: new Set(), cumulative: 0 }; months.set(mk, m); }
    for (const p of set) { m.set.add(p); if (monthStartOf(firstSeen.get(p)) === mk) m.fresh.add(p); }
    m.unattributed += unattributed.get(day) || 0;
    m.days.add(day);
    m.cumulative = seen.size;
  }
  const today = new Date().toISOString().slice(0, 10);
  const out = [];
  for (const mk of [...months.keys()].sort()) {
    const m = months.get(mk);
    const end = new Date(`${mk}T00:00:00Z`);
    end.setUTCMonth(end.getUTCMonth() + 1);
    end.setUTCDate(0); // last day of mk's month
    const monthEnd = end.toISOString().slice(0, 10);
    out.push({
      month: mk,
      monthEnd,
      buyers: m.set.size,
      newBuyers: m.fresh.size,
      returningBuyers: m.set.size - m.fresh.size,
      cumulative: m.cumulative,
      unattributed: m.unattributed,
      daysCovered: m.days.size,
      partial: monthEnd >= today,
    });
  }
  return out;
}

/**
 * Buyer concentration over the charted window: how much of our external volume
 * comes from the biggest few wallets.
 *
 * The daily series answers "how many buyers"; this answers the other half,
 * "does it matter". Two hundred buyers where one wallet is 80% of payments is a
 * single-customer business wearing a crowd as a costume, and only this number
 * says so.
 *
 * Shares are of PAYMENT COUNT, not dollars: at sub-cent prices a single
 * expensive call would otherwise masquerade as concentration. Counts and
 * percentages only, never addresses.
 */
// TWO "buyers" FIELDS, TWO POPULATIONS, ONE RESPONSE.
//
// /api/revenue/daily serves `concentration.buyers` and `retention.buyers` side
// by side. Measured on prod 2026-09-22 they read 495 and 496 - one apart,
// identically named, and neither said why: concentration starts at
// REVENUE_DAILY_START (2026-06-15) while retention is deliberately all-time,
// so the extra buyer is simply someone who paid before the chart's epoch. A
// third figure, the host entry's own `allTime.buyers`, read 443 on the same
// day over a different source again (the sales ledger, from 2026-07-03, card
// and credits included). Three true numbers, three scopes, none stated.
//
// Both figures here read the on-chain transfers ledger plus the sales ledger's
// external Tempo MPP settlements (Tempo is not a scanned chain), so they are
// blind to card and prepaid-credits buyers by construction, and they skip a
// payment whose payer is not exposed (SVM and Stellar rows carry none) or
// whose date cannot be established. Every one of those is a reason
// the number is a floor rather than a total, and a consumer cannot infer any
// of it from `buyers: 495`. /revenue renders it as "distinct agents have paid
// us", which is the reading this scope object exists to correct.
const BUYER_SCOPE = ({ since }) => ({
  scope: {
    since: since || null,
    source: "on-chain inbound transfers to our own wallets, plus Tempo MPP settlements (tempo/charge and tempo/subscription) from the sales ledger; external rows only, one buyer per wallet across rails",
    excludes: [
      "card and prepaid-credits buyers (they settle no on-chain transfer to us)",
      "settlements whose payer is not exposed (Solana, Stellar, and any Tempo settlement recorded without a payer)",
      "transfers whose date could not be established",
      ...(payerDustFloorUsd > 0 ? [`transfers under $${payerDustFloorUsd} (the cheapest catalog price), which cannot have paid for a call`] : []),
    ],
    note: since
      ? `Distinct wallets counted from ${since}; a floor, not a lifetime total of everyone who has paid us.`
      : "Distinct wallets over the whole scanned ledger; a floor, not a total of everyone who has paid us.",
  },
});

export function ledgerBuyerConcentration(wallets, { events } = {}) {
  const start = process.env.REVENUE_DAILY_START || "2026-06-15";
  const counts = new Map();
  let payments = 0;
  for (const { day, payer } of externalPaymentEvents(wallets, events)) {
    if (!payer || day < start) continue;
    counts.set(payer, (counts.get(payer) || 0) + 1);
    payments++;
  }
  return concentrationOf(counts, payments, start);
}
function concentrationOf(counts, payments, since, until = null) {
  const window = until ? { until } : {};
  if (!payments) return { buyers: 0, payments: 0, topSharePct: null, top5SharePct: null, ...window, ...BUYER_SCOPE({ since }) };
  const sorted = [...counts.values()].sort((a, b) => b - a);
  const pct = (n) => Math.round((n / payments) * 1000) / 10;
  return {
    buyers: counts.size,
    payments,
    topSharePct: pct(sorted[0]),
    top5SharePct: pct(sorted.slice(0, 5).reduce((a, b) => a + b, 0)),
    ...window,
    // The window and the exclusions, beside the number rather than in a
    // comment - see BUYER_SCOPE.
    ...BUYER_SCOPE({ since }),
  };
}

/** Per-day payment counts per attributed payer, from one read of the
 *  payment history: Map(day -> Map(payer -> payments)). Kept beside the
 *  served series so a date-ranged concentration reads it instead of the
 *  ledger. Unattributed payments are left out, as concentration leaves them. */
export function buyerDayCounts(events) {
  const out = new Map();
  for (const { day, payer } of events || []) {
    if (!payer) continue;
    let m = out.get(day);
    if (!m) { m = new Map(); out.set(day, m); }
    m.set(payer, (m.get(payer) || 0) + 1);
  }
  return out;
}

/** Buyer concentration over [from, to] (UTC days, inclusive), never before
 *  the chart epoch: the same figure ledgerBuyerConcentration serves, over a
 *  chosen window. `since` and `until` say which window it is. */
export function ledgerBuyerConcentrationIn(dayCounts, { from, to }) {
  const start = process.env.REVENUE_DAILY_START || "2026-06-15";
  const since = from && from > start ? from : start;
  const counts = new Map();
  let payments = 0;
  for (const [day, m] of dayCounts || []) {
    if (day < since || (to && day > to)) continue;
    for (const [payer, n] of m) { counts.set(payer, (counts.get(payer) || 0) + n); payments += n; }
  }
  return concentrationOf(counts, payments, since, to || null);
}

/**
 * Did our buyers ever come back?
 *
 * The daily series answers "how many buyers today" and splits them into new and
 * returning FOR THAT DAY. Concentration answers "does it matter". Neither
 * answers the question that decides whether this is a business: of everyone who
 * has ever paid us, how many tried it once and never returned.
 *
 * Measured once by hand from the sales ledger (2026-09-11), the share of
 * buyers who paid exactly once lived nowhere any surface could show it.
 *
 * RETENTION IS COUNTED IN DAYS, NOT PAYMENTS. A buyer who made forty calls in
 * one afternoon and never came back is a one-time buyer, however impressive the
 * call count: they evaluated us once. Counting payments would score that
 * session as loyalty. So the classes are:
 *
 *   oneDay      seen on exactly one calendar day, ever
 *   returned    seen on two or more distinct days
 *
 * ...and `oneDayOneCall` splits the first group again, because "called once and
 * left" and "spent an afternoon on us and left" are different failures: the
 * first is a test call, the second is an evaluation that decided no.
 *
 * All-time, never windowed: retention over a 30-day slice would relabel every
 * long-standing buyer as new the moment the window moved. Counts and
 * percentages only - a roster of who pays us is a customer list.
 */
export function ledgerBuyerRetention(wallets, { events } = {}) {
  const days = new Map();  // payer -> Set(day)
  const calls = new Map(); // payer -> payment count
  for (const { day, payer } of externalPaymentEvents(wallets, events)) {
    if (!payer) continue;
    if (!days.has(payer)) days.set(payer, new Set());
    days.get(payer).add(day);
    calls.set(payer, (calls.get(payer) || 0) + 1);
  }
  const buyers = days.size;
  if (!buyers) return { buyers: 0, oneDay: 0, oneDayOneCall: 0, returned: 0, oneDayPct: null, returnedPct: null, ...BUYER_SCOPE({ since: null }) };
  let oneDay = 0, oneDayOneCall = 0;
  for (const [payer, set] of days) {
    if (set.size > 1) continue;
    oneDay++;
    if ((calls.get(payer) || 0) === 1) oneDayOneCall++;
  }
  const pct = (n) => Math.round((n / buyers) * 1000) / 10;
  return {
    buyers,
    oneDay,
    oneDayOneCall,
    returned: buyers - oneDay,
    oneDayPct: pct(oneDay),
    returnedPct: pct(buyers - oneDay),
    // All-time here, windowed in concentration: the same field name over two
    // different populations is why both now carry their own scope.
    ...BUYER_SCOPE({ since: null }),
  };
}

/**
 * The batch goal's number: of outside buyers whose first payment is at least
 * seven days old, how many paid again on a DIFFERENT day within seven days of
 * their first. Days, not calls, for the reason retention gives: forty calls in
 * one afternoon is one evaluation, not a return. Buyers whose first day is
 * under seven days old are `pending` (their window is still open), never
 * counted as not-returned.
 *
 * `byFirstWeek` groups the same count by the ISO week (Monday, UTC) of each
 * buyer's first payment, newest first, so the history before a change is the
 * baseline for the weeks after it. Counts only, never a wallet; the scope
 * (including the rails whose payer we cannot see) rides beside the number.
 */
export function ledgerBuyerRepeat7(wallets, { events, now = Date.now(), weeks = 16 } = {}) {
  const days = new Map(); // payer -> Set(day)
  for (const { day, payer } of externalPaymentEvents(wallets, events)) {
    if (!payer) continue;
    if (!days.has(payer)) days.set(payer, new Set());
    days.get(payer).add(day);
  }
  const DAY = 86_400_000;
  const toMs = (d) => Date.parse(`${d}T00:00:00Z`);
  const today = toMs(new Date(now).toISOString().slice(0, 10));
  const weekOf = (ms) => { const d = new Date(ms); const back = (d.getUTCDay() + 6) % 7; return new Date(ms - back * DAY).toISOString().slice(0, 10); };
  let eligible = 0, returned = 0, pending = 0;
  const byWeek = new Map(); // week -> { firstTimeBuyers, returnedWithin7, pending }
  for (const set of days.values()) {
    const sorted = [...set].map(toMs).sort((a, b) => a - b);
    const first = sorted[0];
    const wk = weekOf(first);
    if (!byWeek.has(wk)) byWeek.set(wk, { week: wk, firstTimeBuyers: 0, returnedWithin7: 0, pending: 0 });
    const row = byWeek.get(wk);
    row.firstTimeBuyers++;
    const back = sorted.some((ms) => ms > first && ms - first <= 7 * DAY);
    if (today - first < 7 * DAY && !back) { pending++; row.pending++; continue; }
    eligible++;
    if (back) { returned++; row.returnedWithin7++; }
  }
  const byFirstWeek = [...byWeek.values()].sort((a, b) => (a.week < b.week ? 1 : -1)).slice(0, weeks);
  return {
    definition: "outside buyers who paid again on a different day within 7 days of their first payment; buyers whose first payment is under 7 days old are pending",
    eligible,
    returnedWithin7: returned,
    returnedWithin7Pct: eligible ? Math.round((returned / eligible) * 1000) / 10 : null,
    pending,
    byFirstWeek,
    ...BUYER_SCOPE({ since: null }),
  };
}

// The loop runs wherever its rows persist: the volume, REVENUE_LEDGER=true,
// or the state database (the only place they persist once the volume is gone).
export function revenueLedgerLoopEnabled(env = process.env, { hasDataDir = HAS_DATA_DIR } = {}) {
  return hasDataDir || env.REVENUE_LEDGER === "true" || stateDbEnabled(env);
}

export function startRevenueLedger({ walletAddress, solanaWallet, stellarWallet, algorandWallet, baseExtraWallets = [], algorandExtraWallets = [] }) {
  const enabled = revenueLedgerLoopEnabled();
  if (loopStarted || !enabled || (!walletAddress && !solanaWallet && !stellarWallet && !algorandWallet)) return false;
  loopStarted = true;
  // The sync work runs under a lease (two containers never advance the
  // cursors at once); the re-arm is outside it, so a skipped tick (another
  // holder, a database error) tries again rather than ending the loop.
  const syncOnce = leased("revenue-ledger-tick", { ttlMs: 10 * 60_000, failOpen: true }, async () => {
    let allCaughtUp = true;
    if (USE_PG) { await storeReadyP(); staged.clear(); }
    if (walletAddress) {
      // A retired rail (src/rails.js RETIRED_RAILS) takes no new payment: its
      // cursor stays where it is and its rows stay counted (walletPairs).
      for (const chain of Object.keys(EVM).filter((c) => !isRetiredNetwork(c))) {
        try {
          const r = await syncEvmChain(chain, walletAddress.toLowerCase());
          if (!r.caughtUp) allCaughtUp = false;
        } catch (e) {
          allCaughtUp = false;
          console.warn(`revenue-ledger: ${chain} sync tick failed (will retry): ${String(e?.message || e).slice(0, 100)}`);
        }
      }
    }
    // Extra Base revenue wallets (the SOR spending wallet: route-execute's
    // Base leg settles here — revenue, not float).
    for (const w of baseExtraWallets.filter(Boolean)) {
      try {
        const r = await syncEvmChain("base", w.toLowerCase());
        if (!r.caughtUp) allCaughtUp = false;
      } catch (e) {
        allCaughtUp = false;
        console.warn(`revenue-ledger: base extra-wallet sync tick failed (will retry): ${String(e?.message || e).slice(0, 100)}`);
      }
    }
    if (solanaWallet) {
      try {
        const r = await syncSolana(solanaWallet);
        if (!r.caughtUp) allCaughtUp = false;
      } catch (e) {
        allCaughtUp = false;
        console.warn(`revenue-ledger: solana sync tick failed (will retry): ${String(e?.message || e).slice(0, 100)}`);
      }
    }
    if (stellarWallet) {
      try {
        const r = await syncStellar(stellarWallet);
        if (!r.caughtUp) allCaughtUp = false;
      } catch (e) {
        allCaughtUp = false;
        console.warn(`revenue-ledger: stellar sync tick failed (will retry): ${String(e?.message || e).slice(0, 100)}`);
      }
    }
    if (algorandWallet) {
      try {
        const r = await syncAlgorand(algorandWallet);
        if (!r.caughtUp) allCaughtUp = false;
      } catch (e) {
        allCaughtUp = false;
        console.warn(`revenue-ledger: algorand sync tick failed (will retry): ${String(e?.message || e).slice(0, 100)}`);
      }
    }
    // The AVM spending wallet receives route-execute's Algorand leg (revenue,
    // same rule as the Base extra). ledgerSummary() has folded it into the
    // chain's row since 2026-07 but nothing scanned it, so it never had a
    // cursor row and the row read "not caught up" forever (/revenue: Algorand
    // "still syncing", 2026-09-09) while its inbound went unrecorded.
    for (const w of algorandExtraWallets.filter(Boolean)) {
      try {
        const r = await syncAlgorand(w);
        if (!r.caughtUp) allCaughtUp = false;
      } catch (e) {
        allCaughtUp = false;
        console.warn(`revenue-ledger: algorand extra-wallet sync tick failed (will retry): ${String(e?.message || e).slice(0, 100)}`);
      }
    }
    // The readers' mirror follows the tables after every tick (rows another
    // container wrote included).
    if (USE_PG) {
      try { await refreshMirror(); }
      catch (e) { console.warn(`revenue-ledger: mirror refresh failed (will retry next tick): ${String(e?.message || e).slice(0, 100)}`); }
    }
    return allCaughtUp;
  });
  const tick = async () => {
    let allCaughtUp = false;
    try { const r = await syncOnce(); allCaughtUp = r === true; }
    catch (e) { console.warn(`revenue-ledger: sync tick threw (will retry): ${String(e?.message || e).slice(0, 100)}`); }
    setTimeout(tick, allCaughtUp ? REVENUE_LEDGER_SYNC_MS : 20_000).unref?.();
  };
  setTimeout(tick, 5_000).unref?.(); // let boot settle first
  console.log(`revenue-ledger: sync loop started (${USE_PG ? `state database; mirror: ${DB_PATH}` : `db: ${DB_PATH}`})`);
  return true;
}

// Operator heap read (/__operator/heap.json `stores`).
registerSqliteStore("revenue-ledger.db", () => db, { note: "revenue ledger" });
registerMemoryStore("revenue-ledger.staged", () => staged, { note: "rows staged per chain wallet" });
