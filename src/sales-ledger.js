// Sales ledger — every served paid/proven call, BY NAME, persistently.
//
// The stats odometer answers "how many calls"; the chain answers "how much
// money"; neither answers the merchant question: WHICH tools do external
// wallets actually buy? This module records one row per served catalog call
// at settle time — slug, price, rail, settlement chain, verified payer, tx —
// and classifies it internal/external so canary + burner + heartbeat traffic
// never masquerades as demand. Rows live in the state database, with a Redis
// journal for writes made while it is unreachable (a local SQLite file
// without either): rows survive redeploys, and every USDC row
// keeps its settle tx so the ledger stays independently verifiable on-chain.
//
// Classification (internal = our own money/traffic):
//   - request carried a valid POW_SECRET-signed X-Heartbeat-Token (canary,
//     heartbeat probe, CI smoke — unspoofable), or
//   - the verified EIP-3009 payer is one of our burner wallets.
// Solana-settled calls carry no server-visible payer (the SVM payload embeds
// a signed transaction, not an authorization object) — the canary's Solana
// leg is covered by the heartbeat token instead.
//
// Privacy: rows hold ONLY slug, price, rail, chain, payer wallet (already
// public on-chain in the settle tx), tx hash, the arrival path (a fixed
// word, or one of our own packages' User-Agent product token; never the full
// User-Agent), and the buyer's country and region for tax records
// (src/buyer-location.js). Never inputs or IPs.
//
// Zero config: persists wherever /data exists (prod); elsewhere it lands in
// /tmp (ephemeral, still functional) — SALES_LEDGER_DB overrides for tests.
//
// Where it lives. Without a state database (STATE_DATABASE_URL unset) the
// tables are the SQLite file and every export is synchronous, as it always
// was. With one, the tables are in Postgres and the SQLite handle below is an
// in-memory MIRROR of them: every reader keeps its SQL and stays synchronous,
// reading the mirror; every WRITE (recordSale, setAttestation,
// recordSaleFeedback) is one Postgres statement with RETURNING, lands in call
// order, is written into the mirror when it lands, and returns a Promise. The
// mirror pulls other containers' writes every REFRESH_MS, so in database mode
// a reader is exact for this process's own landed writes and at most one
// refresh interval behind another container's. The file is imported once
// (agent402-sales.db in the imports table) at the first boot with the
// database on, and while its directory is there every landed write is also
// written into it (write-through), so a rollback reads a current ledger; a
// file written after that build ran alone is rolled forward into the tables
// at the next boot (rollForwardIfFileNewer, the file winning per row).
import { dataRoot } from "./data-root.js";
import Database from "better-sqlite3";
import { openPrivateDatabase } from "./private-file.js";
import { GATEWAY_WIRE, settlementKindOf } from "./gateway-wire.js";
import { LIGHTNING_WIRES } from "./mpp-settled-method.js";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { OUR_EVM_WALLETS, OUR_SOLANA_WALLETS, OUR_STELLAR_WALLETS, OUR_ALGORAND_WALLETS } from "./revenue-live.js";
import { normalizePayerAddress } from "./payer.js";
import { PAYING_RAILS_SQL, isPaidRail, PUBLIC_RAIL_SQL, BUYER_RAILS_SQL, BUYER_AMOUNT_SQL, PRIVATE_RAILS, COUNTED_RAILS_SQL, SALE_AMOUNT_SQL, isCountedRail, isPrivateRail, publicRailName } from "./paid-rails.js";
import { withSchemaLock, stateDbEnabled, stateDbSchema, stateQuery, importOnce, imports, trackStoreReady } from "./state-db.js";
import { PG_NOW_MS, REFRESH_MS, REFRESH_MARGIN_MS, fileNewerThan, ledgerFileMtime, sqliteFileRows, serialQueue, singleFlight, insertRows, syncIdSequence, everyMs, makeWarnOnce, pgNowMs, noNul, cleanRow, createDeadLetter, isRowError, createLedgerWriter } from "./ledger-mirror.js";
import { retryingLoad } from "./store-retry.js";
import { registerMemoryStore, registerSqliteStore } from "./memory-stores.js";
import { cleanSalePath, salePathGroup } from "./sale-path.js";
import { cleanSaleSource } from "./sale-source.js";
import { cleanBuyerOrigin, buyerOriginOn, BUYER_ORIGIN_UNRECORDED, CHECKER_ORIGIN } from "./buyer-origin.js";
import { labelWallets, walletLabelRules } from "./wallet-labels.js";
import { cleanBuyerCountry, cleanBuyerRegion } from "./buyer-location.js";
import { ARRIVALS, arrivalOfSale } from "./funnel.js";
import { enableWal } from "./sqlite-wal.js";
import { isOneSaleSettlement, oneSaleScopeSql, repeatRowsSql } from "./sale-repeats.js";
import { x402SalesSql } from "./payer-origin.js";
import { buildSourceBreakdown, PACK_RAIL, SELLER_AD_SALE_SLUG, WALLET_PACK_RAIL, MPP_WIRES, saleSourceOf } from "./revenue-sources.js";
import { NON_DOLLAR_ASSET_META } from "./non-dollar-assets.js";
import { isOwnCreditsKey, isOwnCardEmail, ownCreditsKeyIds } from "./own-sales.js";
import { partialFields } from "./partial-answer.js";

const HAS_DATA_DIR = existsSync("/data");
const DB_PATH = process.env.SALES_LEDGER_DB || join(dataRoot(), "agent402-sales.db");
const USE_PG = stateDbEnabled();
/** "pg" when the ledger lives in the state database, "file" when it is the SQLite file. */
export const salesLedgerBackend = USE_PG ? "pg" : "file";
/** The ledger file this process writes when the state database is off (the operator correction reads it). */
export const salesLedgerFilePath = DB_PATH;
export const salesPersistent = HAS_DATA_DIR || Boolean(process.env.SALES_LEDGER_DB) || USE_PG;

// EVM burners lowercase; Solana/Stellar/Algorand burners case-exact (base58
// and Stellar/Algorand base32 addresses are case-sensitive — lowercasing
// them breaks matching).
const BURNERS = new Set([
  ...[...OUR_EVM_WALLETS].map((w) => String(w).toLowerCase()),
  ...OUR_SOLANA_WALLETS,
  ...OUR_STELLAR_WALLETS,
  ...OUR_ALGORAND_WALLETS,
]);

const db = openPrivateDatabase(Database, USE_PG ? ":memory:" : DB_PATH);
if (!USE_PG) enableWal(db);
// Write-through handle (database mode, while the file's directory exists).
const fileDb = USE_PG && existsSync(dirname(DB_PATH)) ? (() => { try { const f = openPrivateDatabase(Database, DB_PATH); enableWal(f); return f; } catch { return null; } })() : null;
for (const h of [db, fileDb]) if (h) h.exec(`
CREATE TABLE IF NOT EXISTS sales (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        INTEGER NOT NULL,   -- unix ms, server clock at response finish
  slug      TEXT    NOT NULL,
  price_usd REAL    NOT NULL,   -- price paid on the settling chain (src/paid-price.js)
  rail      TEXT    NOT NULL,   -- usdc | pow | heartbeat | marketplace
  network   TEXT,               -- settlement chain (usdc rail only)
  payer     TEXT,               -- verified EIP-3009 payer, lowercase (EVM only)
  tx        TEXT,               -- settle tx hash/signature from the receipt
  internal  INTEGER NOT NULL    -- 1 = our own traffic, 0 = external demand
);
CREATE INDEX IF NOT EXISTS idx_sales_ext_ts ON sales (internal, ts);
CREATE INDEX IF NOT EXISTS idx_sales_slug   ON sales (slug);
CREATE INDEX IF NOT EXISTS idx_sales_payer  ON sales (payer, ts);

-- Feedback bound to a settled payment (2026-09-12).
--
-- Reviews are worthless when anyone can leave one. Here the credential is the
-- settlement transaction: a row can only be written by the wallet the ledger
-- records as having PAID for that exact call. Not a rating anyone can mint -
-- a statement by a provable customer about a provable purchase.
--
-- UNIQUE on tx, so one payment is one verdict. A buyer can change their mind
-- (the row is replaced) but cannot stack five reviews on one call, which is
-- the cheapest way to distort any review system.
CREATE TABLE IF NOT EXISTS sale_feedback (
  tx        TEXT    PRIMARY KEY,   -- the settlement tx: the credential and the dedupe key
  sale_id   INTEGER NOT NULL,
  slug      TEXT    NOT NULL,      -- denormalised so a per-tool read needs no join
  payer     TEXT    NOT NULL,      -- lowercased EVM payer, verified from the signed authorization
  verdict   TEXT    NOT NULL,      -- "good" | "bad" - deliberately two, see recordSaleFeedback
  reason    TEXT,                  -- the buyer's own words, bounded
  ts        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_slug ON sale_feedback (slug, ts);
`);
// Additive column (2026-07-24): which HTTP wire carried the credential —
// "x402" (PAYMENT-SIGNATURE) or "mpp" (Authorization: Payment via
// src/mpp-shim.js). Same settlement either way; recorded so MPP adoption is
// answerable from the ledger history the day it starts, and /revenue can
// surface the split once external MPP sales exist. NULL = pre-column rows.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN wire TEXT"); } catch { /* exists */ } }
// Additive column (2026-08-27): the QUOTED ceiling of a metered call, next to
// the settled amount in price_usd, so "settled under the quote" is a fact the
// ledger can prove per row (see proofFeed / GET /api/proof). NULL on flat
// routes and pre-column rows.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN quote_usd REAL"); } catch { /* exists */ } }
// Additive columns (2026-09-03, the attest tool): sha256 of the JSON body the
// buyer received (hex, recorded by the dispatcher for JSON responses only;
// NULL for streamed/binary bodies and pre-column rows), and the EAS
// attestation written for this sale on Base, once one exists.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN response_sha256 TEXT"); } catch { /* exists */ } }
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN attest_uid TEXT"); } catch { /* exists */ } }
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN attest_tx TEXT"); } catch { /* exists */ } }
for (const h of [db, fileDb]) if (h) { try { h.exec("CREATE INDEX IF NOT EXISTS idx_sales_tx ON sales (tx)"); } catch { /* exists */ } }
// wire and ts carried no index of their own, so the MPP/Tempo aggregates
// (WHERE wire IN ...) and the window totals (WHERE ts >= ?, MIN(ts)) scanned
// the whole table on every /revenue and /api/stats build (2026-09-25 audit).
for (const h of [db, fileDb]) if (h) { try { h.exec("CREATE INDEX IF NOT EXISTS idx_sales_wire_ts ON sales (wire, ts)"); } catch { /* exists */ } }
for (const h of [db, fileDb]) if (h) { try { h.exec("CREATE INDEX IF NOT EXISTS idx_sales_ts ON sales (ts)"); } catch { /* exists */ } }
// A private rail's rows over a window (the operator's referral reconciliation,
// up to 90 days) are a small share of the table: read through (rail, ts), not
// a scan of every row in the window (measured at 400k rows: about 0.5 s held).
// Built once on an existing file at boot; the in-memory mirror builds it empty.
for (const h of [db, fileDb]) if (h) { try { h.exec("CREATE INDEX IF NOT EXISTS idx_sales_rail_ts ON sales (rail, ts)"); } catch { /* exists */ } }
// Additive column: the path the paid call arrived on (src/sale-path.js):
// "mcp", a client package's User-Agent product token, or "http". NULL on rows
// recorded before it existed and on sales no request carried (card checkout,
// subscription invoices); readers report those as "unknown".
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN via TEXT"); } catch { /* exists */ } }
// Additive column: the run a sale was made for (32 hex), set only on a sale
// our own loopback made for a task or an async job that named its run
// (src/sale-path.js saleRunKeyOf), so an interrupted run's sweep reads its
// own sale by that key and never another call's (src/mcp-tasks.js). NULL on
// every other sale. Read only by that sweep. The partial index holds only
// keyed rows, so building it on an existing file is one pass and no entries.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN run_key TEXT"); } catch { /* exists */ } }
for (const h of [db, fileDb]) if (h) { try { h.exec("CREATE INDEX IF NOT EXISTS idx_sales_run_key ON sales (run_key) WHERE run_key IS NOT NULL"); } catch { /* exists */ } }
// One settlement, one sale (src/sale-repeats.js). The rows that repeat an
// earlier row's Solana settlement signature are listed here by id, and every
// reader that counts or sums sales leaves them out (ONCE_SQL), so a settlement
// is one sale in every figure while the rows themselves stay on the books.
// The list is derived, never stored: a TEMP table of this connection, built
// from the rows at open (file mode) and kept as rows arrive (the mirror).
db.exec("CREATE TEMP TABLE IF NOT EXISTS sale_repeats (sale_id INTEGER PRIMARY KEY)");
const ONCE_SQL = "id NOT IN (SELECT sale_id FROM temp.sale_repeats)";
db.exec(`INSERT OR IGNORE INTO temp.sale_repeats (sale_id) ${repeatRowsSql("sales")}`);
const unmarkRepeatsOfTx = db.prepare("DELETE FROM temp.sale_repeats WHERE sale_id IN (SELECT id FROM sales WHERE tx = ?)");
const markRepeatsOfTx = db.prepare(`INSERT OR IGNORE INTO temp.sale_repeats (sale_id)
  SELECT r.id FROM sales r WHERE r.tx = ? AND ${oneSaleScopeSql("r")}
    AND r.id > (SELECT MIN(f.id) FROM sales f WHERE f.tx = r.tx AND ${oneSaleScopeSql("f")})`);
/** Re-read which rows under this settlement id are repeats (after a row under it was written). */
function noteSettlementRows(tx) { if (typeof tx === "string" && tx) { unmarkRepeatsOfTx.run(tx); markRepeatsOfTx.run(tx); } }
// The writer asks this once per Solana sale, on the loop. INDEXED BY pins the
// lookup to the settlement id: the table carries no ANALYZE statistics, and
// left to itself the planner reads every usdc row through (rail, ts).
const qSettlementBooked = db.prepare(`SELECT 1 AS hit FROM sales f INDEXED BY idx_sales_tx WHERE f.tx = ? AND ${oneSaleScopeSql("f")} AND f.${PUBLIC_RAIL_SQL} LIMIT 1`).pluck();
/** The plan of the writer's settlement lookup, for scripts/test-sale-repeats.js. */
export function settlementBookedPlan() { return db.prepare(`EXPLAIN QUERY PLAN ${qSettlementBooked.source}`).all("x").map((r) => r.detail); }
const qRepeatRowCount = db.prepare("SELECT COUNT(*) FROM temp.sale_repeats").pluck();
let repeatSalesRefused = 0;
/** A second sale for a settlement that already holds one is not written; counted and logged (slug and network only). */
function refuseRepeatSale(slug, network) {
  repeatSalesRefused++;
  console.warn(`[sales-ledger] a sale was not written: its settlement already holds one (${String(slug).slice(0, 60)} on ${String(network).slice(0, 40)}; ${repeatSalesRefused} since boot)`);
}
/** Operator figures: the rows on the books that repeat an earlier row's settlement, and the repeats refused since boot. */
export function saleRepeatStats() {
  let rows = 0;
  try { rows = Number(qRepeatRowCount.get()) || 0; } catch { /* unreadable: 0 */ }
  return { repeatRows: rows, refusedSinceBoot: repeatSalesRefused };
}
// Additive column: the named source a card sale arrived from
// (src/sale-source.js), carried from the checkout request through the checkout
// session's metadata. NULL on every sale that named none and on every rail
// but the card's. Read only by the operator's count of card sales by source.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN source TEXT"); } catch { /* exists */ } }
// Additive columns: the token a sale was paid in and the amount in that
// token's base units (a decimal string), from the payment the buyer signed
// (src/paid-price.js paidTokenOf). NULL on rows recorded before them and on
// rails that carry no token amount (card, credits, Tempo). Never read into a
// USD figure: price_usd stays the sale's USD price (for a CASHCAT sale, the
// route's list price on that chain), and no public reader selects them.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN asset TEXT"); } catch { /* exists */ } }
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN token_amount TEXT"); } catch { /* exists */ } }
// Additive columns: the buyer's country (ISO 3166-1) and first-level region
// (ISO 3166-2) for tax records (src/buyer-location.js): on a wallet sale from
// the CDN's own location headers on a request proven to come through it, on a
// card or credits sale from the billing address. NULL when unproven and on
// rows recorded before them. Never an IP, city or postal code; no public
// reader selects them (the operator's tax reports do).
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN buyer_country TEXT"); } catch { /* exists */ } }
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN buyer_region TEXT"); } catch { /* exists */ } }
// Additive column: a credits sale's VAT treatment, EU and UK buyers only.
// "consumer" when the buyer gave no VAT number (VAT inside the price),
// "consumer-unverified" when
// the buyer gave a VAT number the authority has not yet confirmed (sold as a
// consumer, VAT inside the price), "reverse-charge" once it is confirmed
// (relabelCreditsTax; the balance never changes), NULL otherwise.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN tax_status TEXT"); } catch { /* exists */ } }
// Additive column: the credits key id (12 hex) on a credits pack, top-up or
// debit row. `payer` holds only wallet addresses (src/payer.js), so a key id
// passed there is stored NULL; this column is how the operator's tax reports
// find the key's billing address and VAT status. No public reader selects it.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN credits_key TEXT"); } catch { /* exists */ } }
// Additive column: where the paying buyer came from (src/buyer-origin.js), a
// short label from the private setting BUYER_ORIGIN_SOURCES or "direct",
// stored on a wallet (usdc rail) or credits sale while sources are loaded.
// NULL on rows recorded before it, while the setting is unset or refused, and
// on every other rail. Never a header, an address or an IP; read only by the
// operator's count of sales per origin (/__operator/sales-by-origin.json).
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN buyer_origin TEXT"); } catch { /* exists */ } }
/** A credits key id safe to store (12 lower-case hex), else null. */
export const cleanCreditsKey = (v) => (typeof v === "string" && /^[0-9a-f]{12}$/.test(v) ? v : null);
// Additive columns: what came back of a card charge (rails card and
// card-prepaid only). `refunded_usd` is the charge's running refunded total
// (the charge.refunded webhook), at most the price; `disputed` is 1 while a
// dispute holds the payment and stays 1 when it is lost (a won dispute clears
// it). The row and its amount never change: a reversed charge leaves the
// card payments figure (cardSales), nothing else. NULL on every other row.
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN refunded_usd REAL"); } catch { /* exists */ } }
for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN disputed INTEGER"); } catch { /* exists */ } }
// "collected": the tax was computed and collected at sale (Stripe Tax, a
// credits key bought while CREDITS_PERSONAL_ALL is on), so no report taxes the row again.
const TAX_STATUSES = new Set(["consumer", "consumer-unverified", "reverse-charge", "collected"]);
/** A tax status safe to store, else null. */
export const cleanTaxStatus = (v) => (typeof v === "string" && TAX_STATUSES.has(v) ? v : null);
const ASSET_RE = /^[A-Za-z0-9:_\-]{1,128}$/;
const TOKEN_AMOUNT_RE = /^[0-9]{1,78}$/;
/** A token id safe to store (an EVM address, a mint, an ASA id), else null. */
export const cleanSaleAsset = (v) => (typeof v === "string" && ASSET_RE.test(v) ? v : null);
/** A base-unit amount safe to store (decimal digits, uint256 at most), else null. */
export const cleanTokenAmount = (v) => (typeof v === "string" && TOKEN_AMOUNT_RE.test(v) ? v : typeof v === "bigint" && v >= 0n ? String(v) : null);
const RUN_KEY_RE = /^[0-9a-f]{32}$/;
/** A run key safe to store: 32 lower-case hex characters, else null. */
export const cleanRunKey = (v) => (typeof v === "string" && RUN_KEY_RE.test(v) ? v : null);

// Boot-time reclassification (2026-08-20): `internal` is decided at record
// time, so a wallet that JOINS the burner/test set later leaves stale
// external rows behind. Idempotent sweep: any row whose recorded payer is in
// today's burner set is ours. Plus a small tx-hash allowlist for payer-less
// rows the sweep can't reach: AgentCore/Privy validation buys from the operator's
// test wallet 0x24e6a249… made BEFORE the same-day mppTempoPayer fix, when
// tempo settles recorded payer NULL (04:11 and 12:58 UTC self-buys — the
// wallet is in OUR_EVM_WALLETS, so every buy AFTER the fix classifies
// internal on its own and this list stops growing).
const INTERNAL_TX_ALLOWLIST = [
  "0xa3c18eeacc2f0dff61a7144f93d8d33c60148adc31a07832c390769da2bd85a0",
  "0x913e5fa8322cc54a499d73214af76449781831d732ab0344139edce37f35dcba",
  // The first call paid in each Lightning format, by our test wallet (a Lightning payment names no payer).
  "561fe173ad9014ba96b4192561617df277015dcd6772b4e5ef93ed951bc6be47",
  "de87dd82801ce94ae78c204202d34752503c3d7f9f0f5ba65a647d81bb2d933b",
  "1947d770a561d3c611486edb8ceca0d2e3bbd9e8e4cbffd5f8a68f72d49623aa",
  // Our own first live card payment over MPP, 2026-08-26 (a card payment names no payer).
  "pi_3U8VOXRaPcokjIwV0WvAvBAb",
];
const sweepLog = (swept, oneOff) => { if (swept + oneOff > 0) console.log(`[sales-ledger] reclassified ${swept + oneOff} row(s) internal (burner-set membership${oneOff ? ` + ${oneOff} pre-fix AgentCore test buy(s)` : ""})`); };
if (!USE_PG) {
  try {
    const bList = [...BURNERS].map(() => "?").join(",");
    const swept = db.prepare(`UPDATE sales SET internal = 1 WHERE internal = 0 AND payer IN (${bList})`).run(...BURNERS).changes;
    const tList = INTERNAL_TX_ALLOWLIST.map(() => "?").join(",");
    const oneOff = db.prepare(`UPDATE sales SET internal = 1 WHERE internal = 0 AND tx IN (${tList})`).run(...INTERNAL_TX_ALLOWLIST).changes;
    sweepLog(swept, oneOff);
  } catch (e) { console.warn(`[sales-ledger] internal reclassification sweep failed: ${String(e?.message || e).slice(0, 200)}`); }
}
// The same sweep in database mode runs against Postgres in firstLoad(), before the first pull.
async function sweepPg() {
  try {
    const swept = (await stateQuery(`UPDATE ${T("sales")} SET internal = 1, updated_at = ${PG_NOW_MS} WHERE internal = 0 AND payer = ANY($1::text[])`, [[...BURNERS]])).rowCount || 0;
    const oneOff = (await stateQuery(`UPDATE ${T("sales")} SET internal = 1, updated_at = ${PG_NOW_MS} WHERE internal = 0 AND tx = ANY($1::text[])`, [INTERNAL_TX_ALLOWLIST])).rowCount || 0;
    sweepLog(swept, oneOff);
  } catch (e) { console.warn(`[sales-ledger] internal reclassification sweep failed: ${String(e?.message || e).slice(0, 200)}`); }
}

// ---- the state database -------------------------------------------------------
const T = (t) => `${stateDbSchema()}.${t}`;
const IMPORT_NAME = basename(DB_PATH);
// sale_uid (database mode): an id each sale gets when it is recorded, so the
// live write, the dead-letter replay and the file reconcile all name the SAME
// sale, and two distinct sales in one millisecond never collapse into one.
// NULL on rows recorded before it existed and on rows a file-only build wrote;
// those are matched by the whole row (ts, slug, rail, payer, tx). Added to the
// in-memory mirror and the write-through file only in database mode, so file
// mode's file is untouched.
if (USE_PG) for (const h of [db, fileDb]) if (h) { try { h.exec("ALTER TABLE sales ADD COLUMN sale_uid TEXT"); } catch { /* exists */ } }
const SALE_COLS = ["id", "ts", "slug", "price_usd", "rail", "network", "payer", "tx", "internal", "wire", "quote_usd", "response_sha256", "attest_uid", "attest_tx", "via", "run_key", "source", "asset", "token_amount", "buyer_country", "buyer_region", "tax_status", "credits_key", "refunded_usd", "disputed", "buyer_origin", ...(USE_PG ? ["sale_uid"] : [])];
const FEEDBACK_COLS = ["tx", "sale_id", "slug", "payer", "verdict", "reason", "ts"];
const PG_DDL = () => `
  CREATE TABLE IF NOT EXISTS ${T("sales")} (
    id              BIGSERIAL PRIMARY KEY,
    ts              BIGINT NOT NULL,
    slug            TEXT NOT NULL,
    price_usd       DOUBLE PRECISION NOT NULL,
    rail            TEXT NOT NULL,
    network         TEXT,
    payer           TEXT,
    tx              TEXT,
    internal        INTEGER NOT NULL,
    wire            TEXT,
    quote_usd       DOUBLE PRECISION,
    response_sha256 TEXT,
    attest_uid      TEXT,
    attest_tx       TEXT,
    updated_at      BIGINT NOT NULL DEFAULT ${PG_NOW_MS}
  );
  CREATE INDEX IF NOT EXISTS sales_tx ON ${T("sales")} (tx);
  CREATE INDEX IF NOT EXISTS sales_updated_at ON ${T("sales")} (updated_at);
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS sale_uid TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS sales_sale_uid ON ${T("sales")} (sale_uid);
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS via TEXT;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS run_key TEXT;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS source TEXT;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS asset TEXT;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS token_amount TEXT;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS buyer_country TEXT;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS buyer_region TEXT;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS tax_status TEXT;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS credits_key TEXT;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS refunded_usd DOUBLE PRECISION;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS disputed INTEGER;
  ALTER TABLE ${T("sales")} ADD COLUMN IF NOT EXISTS buyer_origin TEXT;
  CREATE TABLE IF NOT EXISTS ${T("sale_feedback")} (
    tx          TEXT PRIMARY KEY,
    sale_id     BIGINT NOT NULL,
    slug        TEXT NOT NULL,
    payer       TEXT NOT NULL,
    verdict     TEXT NOT NULL,
    reason      TEXT,
    ts          BIGINT NOT NULL,
    updated_at  BIGINT NOT NULL DEFAULT ${PG_NOW_MS}
  );
  CREATE INDEX IF NOT EXISTS sale_feedback_updated_at ON ${T("sale_feedback")} (updated_at);
`;
const MIRROR_SALE_SQL = `INSERT OR REPLACE INTO sales (${SALE_COLS.join(", ")}) VALUES (${SALE_COLS.map((c) => "@" + c).join(", ")})`;
const MIRROR_FEEDBACK_SQL = `INSERT OR REPLACE INTO sale_feedback (${FEEDBACK_COLS.join(", ")}) VALUES (${FEEDBACK_COLS.map((c) => "@" + c).join(", ")})`;
const mirrorSale = db.prepare(MIRROR_SALE_SQL);
const mirrorFeedback = db.prepare(MIRROR_FEEDBACK_SQL);
const fileSale = fileDb ? fileDb.prepare(MIRROR_SALE_SQL) : null;
const fileFeedback = fileDb ? fileDb.prepare(MIRROR_FEEDBACK_SQL) : null;
const num = (v) => (v == null ? null : Number(v));
const saleRowOf = (r) => cleanRow({
  id: Number(r.id), ts: Number(r.ts), slug: r.slug, price_usd: Number(r.price_usd) || 0, rail: r.rail, network: r.network ?? null,
  payer: r.payer ?? null, tx: r.tx ?? null, internal: Number(r.internal) ? 1 : 0, wire: r.wire ?? null, quote_usd: num(r.quote_usd),
  response_sha256: r.response_sha256 ?? null, attest_uid: r.attest_uid ?? null, attest_tx: r.attest_tx ?? null,
  via: r.via ?? null,
  run_key: cleanRunKey(r.run_key),
  source: r.source ?? null,
  asset: cleanSaleAsset(r.asset ?? null),
  token_amount: cleanTokenAmount(r.token_amount ?? null),
  buyer_country: cleanBuyerCountry(r.buyer_country ?? null),
  buyer_region: cleanBuyerRegion(r.buyer_region ?? null),
  tax_status: cleanTaxStatus(r.tax_status ?? null),
  credits_key: cleanCreditsKey(r.credits_key ?? null),
  refunded_usd: num(r.refunded_usd),
  disputed: r.disputed == null ? null : (Number(r.disputed) ? 1 : 0),
  buyer_origin: cleanBuyerOrigin(r.buyer_origin ?? null),
  ...(USE_PG ? { sale_uid: r.sale_uid ?? null } : {}),
});
const feedbackRowOf = (r) => cleanRow({ tx: r.tx, sale_id: Number(r.sale_id), slug: r.slug, payer: r.payer, verdict: r.verdict, reason: r.reason ?? null, ts: Number(r.ts) });
let watermark = 0; // refresh pulls rows stamped after this (database clock, ms)
let importedThrough = 0; // the newest updated_at an import in this process wrote (database clock, ms)
const warnOnce = makeWarnOnce("sales-ledger");
const enqueue = serialQueue();
function applySale(r) { mirrorSale.run(saleRowOf(r)); if (isOneSaleSettlement(r)) noteSettlementRows(r.tx); }
function applyFeedback(r) { mirrorFeedback.run(feedbackRowOf(r)); }
const applySales = db.transaction((rows) => { for (const r of rows) applySale(r); });
const applyFeedbacks = db.transaction((rows) => { for (const r of rows) applyFeedback(r); });
let writeThroughWarned = false;
/** The landed row into the file (same id), so a rolled-back build reads it. Best effort, never the verdict. */
function writeThrough(stmt, row) {
  if (!stmt) return;
  try { stmt.run(row); }
  catch (e) { if (!writeThroughWarned) { writeThroughWarned = true; console.warn(`[sales-ledger] write-through to ${DB_PATH} failed: ${String(e?.message || e).slice(0, 120)}`); } }
}

// A sale or verdict Postgres refused or never answered waits here (the ledger
// file while it is open, else an NDJSON beside it) and is replayed
// insert-if-absent (a sale by ts/slug/rail/payer/tx, never by tx alone; a
// verdict by tx, never over a newer one); see createDeadLetter.
// With REDIS_URL set the entries live in Redis, shared by every container on
// this database (src/ledger-journal-redis.js), and the file is the fallback.
const deadLetter = USE_PG ? createDeadLetter({ db: fileDb, file: `${DB_PATH}.dead-letter.ndjson`, name: "sales", journalKey: `${stateDbSchema()}:sales` }) : null;
// The queued write path (write-ahead to the dead-letter, fail fast on a hung
// database); see createLedgerWriter. readyP is hoisted (a function).
const writer = createLedgerWriter({ enqueue, ready: () => readyP(), deadLetter, warnOnce, label: "sales-ledger" });
const SALE_INS_COLS = ["ts", "slug", "price_usd", "rail", "network", "payer", "tx", "internal", "wire", "quote_usd", "response_sha256"];
const SALE_INS_TYPES = ["bigint", "text", "double precision", "text", "text", "text", "text", "integer", "text", "double precision", "text"];
/** A sale's values carry its sale_uid as a twelfth value (an entry queued
 *  before sale_uid existed has eleven), its path as a thirteenth (an entry
 *  queued before the path existed has twelve and lands with NULL) and its run
 *  key as a fourteenth (an entry queued before it existed lands with NULL),
 *  and its source as a fifteenth (the same), and its asset and token amount
 *  as the sixteenth and seventeenth (the same), and the buyer's country and
 *  region as the eighteenth and nineteenth (the same), and its tax status as
 *  the twentieth and its credits key as the twenty-first (the same), and its
 *  buyer origin as the twenty-second (the same). */
const uidOf = (vals) => (Array.isArray(vals) && typeof vals[11] === "string" && vals[11] ? vals[11] : null);
/** INSERT a sale unless the same sale is already there. With a sale_uid that
 *  is the identity (the live write and the replay of one sale share it, two
 *  sales in one millisecond never do). Without one (an entry queued before it
 *  existed), the whole row: ts, slug, rail, payer and tx. A tx alone is never
 *  a sale's identity: two sales can name one payment (a subscription invoice,
 *  a webhook sent twice), so a replay must not drop the second. */
/** False for a sale whose settlement can hold one sale only (src/sale-repeats.js) and already holds one. */
const PG_NOT_BOOKED = () => `NOT (${oneSaleScopeSql().replace(/\brail\b/g, "$4::text").replace(/\bnetwork\b/g, "$5::text").replace(/\btx\b/g, "$7::text")}
    AND EXISTS (SELECT 1 FROM ${T("sales")} f WHERE f.tx = $7::text AND ${oneSaleScopeSql("f")}))`;
const INSERT_SALE_BY_UID = () => `INSERT INTO ${T("sales")} (${SALE_INS_COLS.join(", ")}, sale_uid, via, run_key, source, asset, token_amount, buyer_country, buyer_region, tax_status, credits_key, buyer_origin)
  SELECT ${SALE_INS_COLS.map((_, i) => `$${i + 1}::${SALE_INS_TYPES[i]}`).join(", ")}, $12::text, $13::text, $14::text, $15::text, $16::text, $17::text, $18::text, $19::text, $20::text, $21::text, $22::text
  WHERE ${PG_NOT_BOOKED()}
  ON CONFLICT (sale_uid) DO NOTHING RETURNING *`;
const INSERT_SALE_IF_ABSENT_ROW = () => `INSERT INTO ${T("sales")} (${SALE_INS_COLS.join(", ")})
  SELECT ${SALE_INS_COLS.map((_, i) => `$${i + 1}::${SALE_INS_TYPES[i]}`).join(", ")}
  WHERE NOT EXISTS (SELECT 1 FROM ${T("sales")} WHERE tx IS NOT DISTINCT FROM $7::text
    AND ts = $1::bigint AND slug = $2::text AND rail = $4::text AND payer IS NOT DISTINCT FROM $6::text)
    AND ${PG_NOT_BOOKED()}
  RETURNING *`;
/** Insert-if-absent for one queued sale; resolves the row when this call inserted it. */
async function insertSaleIfAbsent(vals) {
  if (uidOf(vals)) return (await stateQuery(INSERT_SALE_BY_UID(), [...vals.slice(0, 12), cleanSalePath(vals[12]), cleanRunKey(vals[13]), cleanSaleSource(vals[14]), cleanSaleAsset(vals[15] ?? null), cleanTokenAmount(vals[16] ?? null), cleanBuyerCountry(vals[17] ?? null), cleanBuyerRegion(vals[18] ?? null), cleanTaxStatus(vals[19] ?? null), cleanCreditsKey(vals[20] ?? null), cleanBuyerOrigin(vals[21] ?? null)])).rows[0] || null;
  return (await stateQuery(INSERT_SALE_IF_ABSENT_ROW(), vals.slice(0, 11))).rows[0] || null;
}
const FEEDBACK_IF_NEWER = () => `INSERT INTO ${T("sale_feedback")} (tx, sale_id, slug, payer, verdict, reason, ts) VALUES ($1, $2, $3, $4, $5, $6, $7)
  ON CONFLICT (tx) DO UPDATE SET verdict = EXCLUDED.verdict, reason = EXCLUDED.reason, ts = EXCLUDED.ts, updated_at = ${PG_NOW_MS}
  WHERE ${T("sale_feedback")}.ts < EXCLUDED.ts RETURNING *`;
let replaying = false;
/** Land every dead-lettered sale and verdict not in the tables yet. Stops at the first connection failure (the next tick retries). */
async function replayDeadLetters() {
  if (!deadLetter || replaying) return 0;
  replaying = true;
  let landed = 0;
  try {
    // Claimed (one drainer per journal across containers), each entry
    // removed only once its row is in the table.
    landed = await deadLetter.drain(async (e) => {
      const v = e.payload;
      try {
        if (e.kind === "sale" && Array.isArray(v)) {
          const row = await insertSaleIfAbsent(v);
          writer.answered();
          if (row) { applySale(row); writeThrough(fileSale, saleRowOf(row)); return "landed"; }
        } else if (e.kind === "feedback" && v?.tx) {
          const r = await stateQuery(FEEDBACK_IF_NEWER(), [v.tx, v.saleId, v.slug, v.payer, v.verdict, v.reason, v.ts]);
          writer.answered();
          if (r.rows[0]) { applyFeedback(r.rows[0]); writeThrough(fileFeedback, feedbackRowOf(r.rows[0])); return "landed"; }
        }
        return "drop";
      } catch (err) { if (isRowError(err)) { warnOnce("dead-letter row", err); return "keep"; } writer.failed(err); throw err; }
    });
  } finally { replaying = false; }
  if (landed) console.log(`[sales-ledger] landed ${landed} row(s) that had waited in the local dead-letter`);
  return landed;
}

/** The newest updated_at in either table (database clock, ms). Every other
 *  container's writer waits for its own first load (this import included),
 *  so right after an import the rows at or below it are the import's. */
async function newestStamp() {
  return Math.max(
    Number((await stateQuery(`SELECT MAX(updated_at) AS m FROM ${T("sales")}`)).rows[0]?.m) || 0,
    Number((await stateQuery(`SELECT MAX(updated_at) AS m FROM ${T("sale_feedback")}`)).rows[0]?.m) || 0,
  );
}
/** Both tables of the file into Postgres, once: insert-if-absent with the file's ids, so a second container importing at the same time is harmless. */
async function importFile() {
  const sales = sqliteFileRows(DB_PATH, "sales");
  const fb = sqliteFileRows(DB_PATH, "sale_feedback");
  let n = 0, m = 0;
  if (sales.rows.length) {
    n = await insertRows(stateQuery, T("sales"), SALE_COLS, sales.rows.map(saleRowOf), { conflict: "ON CONFLICT DO NOTHING" });
    await syncIdSequence(stateQuery, T("sales"));
  }
  if (fb.rows.length) m = await insertRows(stateQuery, T("sale_feedback"), FEEDBACK_COLS, fb.rows.map(feedbackRowOf), { conflict: "ON CONFLICT DO NOTHING" });
  if (n || m) importedThrough = await newestStamp();
  if (sales.rows.length || fb.rows.length) console.log(`[sales-ledger] imported ${n} of ${sales.rows.length} sale(s) and ${m} of ${fb.rows.length} feedback row(s) from ${DB_PATH}`);
  return { bytes: sales.bytes, rows: n + m };
}
// A verdict from the file replaces the table's only when it is the newer one (its own ts).
const FEEDBACK_UPSERT = () => `ON CONFLICT (tx) DO UPDATE SET ${FEEDBACK_COLS.filter((c) => c !== "tx").map((c) => `${c} = EXCLUDED.${c}`).join(", ")}, updated_at = ${PG_NOW_MS} WHERE ${T("sale_feedback")}.ts < EXCLUDED.ts`;
/** Rows a file-only build may have written are at most this much older than the import mark. */
const RECONCILE_LOOKBACK_MS = 10 * 60_000;
/**
 * The file's sales (from `sinceTs`) the table lacks, inserted with fresh ids:
 * matched by ts/slug/rail/payer/tx, so a row
 * whose file id is taken in the table is still inserted and a row already
 * there never twice. Returns how many were inserted.
 */
async function insertAbsentFileSales(sinceTs) {
  const { rows } = sqliteFileRows(DB_PATH, "sales", { where: "ts >= ?", params: [Math.max(0, Math.floor(sinceTs))] });
  if (!rows.length) return 0;
  const file = rows.map(saleRowOf);
  // A sale's identity is its sale_uid when it has one, else ts/slug/rail/payer/tx, never the tx alone (see insertSaleIfAbsent).
  const rowKeyOf = (r) => `${Number(r.ts)}|${r.slug}|${r.rail}|${r.payer ?? ""}|${r.tx ?? ""}`;
  const keyOf = (r) => (r.sale_uid ? `uid|${r.sale_uid}` : rowKeyOf(r));
  // A loop, never Math.min(...spread): a spread of every file row overflows the stack past ~110k rows.
  let minTs = Infinity;
  for (const x of file) if (Number(x.ts) < minTs) minTs = Number(x.ts);
  const have = new Set();
  const r = await stateQuery(`SELECT ts, slug, rail, payer, tx, sale_uid FROM ${T("sales")} WHERE ts >= $1`, [minTs]);
  // A table row is known by its uid AND by its whole row, so a file row without
  // a uid (a file-only build's) is matched as it always was.
  for (const x of r.rows) { have.add(rowKeyOf(x)); if (x.sale_uid) have.add(`uid|${x.sale_uid}`); }
  // A repeat row the correction moved to sales_repeats (src/sale-repeats-correction.js)
  // is still in the file: it counts as present, so a boot never puts it back.
  if ((await stateQuery(`SELECT to_regclass($1) AS t`, [T("sales_repeats")])).rows[0]?.t) {
    const moved = await stateQuery(`SELECT ts, slug, rail, payer, tx, sale_uid FROM ${T("sales_repeats")} WHERE ts >= $1`, [minTs]);
    for (const x of moved.rows) { have.add(rowKeyOf(x)); if (x.sale_uid) have.add(`uid|${x.sale_uid}`); }
  }
  const seen = new Set();
  const missing = file.filter((x) => {
    const k = keyOf(x);
    if (seen.has(k)) return false; // the file's own duplicates are inserted once per key, like the replay
    seen.add(k);
    return !have.has(k);
  });
  if (!missing.length) return 0;
  const cols = SALE_COLS.filter((c) => c !== "id");
  // ON CONFLICT: a sale_uid another container's reconcile inserted a moment ago.
  return insertRows(stateQuery, T("sales"), cols, missing, { conflict: "ON CONFLICT DO NOTHING" });
}
/**
 * Every boot while the ledger file exists: sales written to the file since
 * the import mark (with a lookback) that the table lacks are inserted, and
 * verdicts the table lacks are inserted. This lands what the file-only build
 * wrote during the cutover window or a rollback, whatever the file's mtime.
 */
async function reconcileFile() {
  if (!existsSync(DB_PATH)) return null;
  const mark = await imports.done(IMPORT_NAME);
  const since = (mark?.importedAt?.getTime?.() || 0) - RECONCILE_LOOKBACK_MS;
  const n = await insertAbsentFileSales(since);
  const fb = sqliteFileRows(DB_PATH, "sale_feedback");
  const m = fb.rows.length ? await insertRows(stateQuery, T("sale_feedback"), FEEDBACK_COLS, fb.rows.map(feedbackRowOf), { conflict: "ON CONFLICT (tx) DO NOTHING" }) : 0;
  if (n || m) console.log(`[sales-ledger] reconciled ${DB_PATH}: ${n} sale(s) and ${m} verdict(s) the tables lacked inserted`);
  return { sales: n, feedback: m };
}
/**
 * Roll-forward after a rollback: the file-only build writes the file alone,
 * so when the file was written more than NEWER_FILE_GRACE_MS after the
 * tables' newest row (write-through lands within milliseconds) it carries
 * sales and verdicts the tables lack. Sales are inserted where absent (by
 * ts/slug/rail/payer/tx, with fresh ids); a verdict replaces
 * the table's only when it is newer (its own ts). Returns the counts or null.
 */
async function rollForwardIfFileNewer() {
  const mtime = ledgerFileMtime(DB_PATH);
  if (!Number.isFinite(mtime)) return null;
  const newest = Math.max(
    Number((await stateQuery(`SELECT MAX(updated_at) AS m FROM ${T("sales")}`)).rows[0]?.m) || 0,
    Number((await stateQuery(`SELECT MAX(updated_at) AS m FROM ${T("sale_feedback")}`)).rows[0]?.m) || 0,
  );
  const markedAt = newest ? 0 : (await imports.done(IMPORT_NAME))?.importedAt?.getTime?.() || 0;
  if (!fileNewerThan(mtime, newest || markedAt)) return null;
  const fb = sqliteFileRows(DB_PATH, "sale_feedback");
  // Every sale the file holds that the table lacks (by its full key; fresh ids).
  const n = await insertAbsentFileSales(0);
  let m = 0;
  if (fb.rows.length) m = await insertRows(stateQuery, T("sale_feedback"), FEEDBACK_COLS, fb.rows.map(feedbackRowOf), { conflict: FEEDBACK_UPSERT() });
  console.log(`[sales-ledger] rolled forward ${n} sale(s) and ${m} feedback row(s) from ${DB_PATH}: the file was written ${Math.round((mtime - (newest || markedAt)) / 1000)} s after the tables' newest row (a rollback window)`);
  return { sales: n, feedback: m };
}
async function pullAll() {
  const now = await pgNowMs(stateQuery);
  const s = await stateQuery(`SELECT * FROM ${T("sales")} ORDER BY id`);
  const f = await stateQuery(`SELECT * FROM ${T("sale_feedback")} ORDER BY ts`);
  db.transaction(() => { db.exec("DELETE FROM sales; DELETE FROM sale_feedback; DELETE FROM temp.sale_repeats"); for (const r of s.rows) applySale(r); for (const r of f.rows) applyFeedback(r); })();
  // An import this process just ran stamped every row it inserted within
  // the margin: the full pull holds them, so the refreshes start after the
  // newest imported stamp instead of pulling them again.
  watermark = Math.max(now - REFRESH_MARGIN_MS, importedThrough);
}
/**
 * Rows another container wrote since the last pull. The watermark advances to
 * the database clock (minus REFRESH_MARGIN_MS) read before the query, not to
 * the newest stamp seen, so rows sharing one stamp range (an import of 55k
 * sales) are not pulled again on every refresh. Returns the rows pulled.
 */
async function pullNewer() {
  const now = await pgNowMs(stateQuery);
  const s = await stateQuery(`SELECT * FROM ${T("sales")} WHERE updated_at > $1 ORDER BY updated_at, id`, [Math.max(0, watermark)]);
  if (s.rows.length) applySales(s.rows);
  const f = await stateQuery(`SELECT * FROM ${T("sale_feedback")} WHERE updated_at > $1 ORDER BY updated_at`, [Math.max(0, watermark)]);
  if (f.rows.length) applyFeedbacks(f.rows);
  writer.answered();
  watermark = Math.max(watermark, now - REFRESH_MARGIN_MS);
  return s.rows.length + f.rows.length;
}
// One pull in flight per process; the timer skips while one runs.
const puller = singleFlight(pullNewer);
function refresh() { return puller.run() || Promise.resolve(0); }
async function firstLoad() {
  await withSchemaLock((c) => c.query(PG_DDL())); // two boots at once never race on the catalog
  await importOnce(IMPORT_NAME, { source: DB_PATH, run: importFile });
  await rollForwardIfFileNewer();
  await reconcileFile();
  await replayDeadLetters();
  await sweepPg();
  await pullAll();
  everyMs(() => enqueue(replayDeadLetters).then(refresh), REFRESH_MS);
}
// The first load is retried until it lands (src/store-retry.js): a failed
// attempt is forgotten so the next write or refresh tries again, and a
// backoff timer retries it when nothing calls, so a database blip at boot
// never leaves the mirror empty until the next deploy.
const loader = USE_PG ? retryingLoad("sales ledger", firstLoad, { log: (m) => console.warn(m) }) : null;
function readyP() { return loader ? loader.ready() : Promise.resolve(); }
if (USE_PG) {
  trackStoreReady(loader.eventually);
  readyP().catch(() => {});
  // A dead-lettered row is retried even while the first load keeps failing
  // (the refresh timer starts only after it succeeds).
  everyMs(() => (deadLetter.size() ? enqueue(async () => { await readyP(); await replayDeadLetters(); }) : null), REFRESH_MS);
}
/** One queued Postgres write: lands after every earlier write; never rejects (a failed write resolves `onError`, logged once a minute; `onFail` runs first). */
function pgWrite(label, fn, onError = false, onFail = null) {
  return writer.write(label, fn, { onError, onFail });
}
/** Resolves once the first load (DDL, the one-time file import, the sweep, the full pull) is done; immediately in file mode. */
export function salesLedgerReady() { return readyP().catch(() => {}); }
/** False in database mode until the first Postgres load lands: the mirror is
 *  empty before then, so a read of it answers "no row" for every payer. File
 *  mode is always loaded. */
export function salesLedgerLoaded() { return loader ? loader.isLoaded() : true; }
/** Resolves once every queued write has landed (tests and shutdown). */
export function salesLedgerFlush() { return enqueue(async () => {}); }
/** Land any dead-lettered rows, then pull other containers' writes now (the timer does this every REFRESH_MS). Resolves the rows pulled. */
export async function salesLedgerRefresh() {
  if (!USE_PG) return 0;
  await readyP();
  await enqueue(replayDeadLetters);
  return refresh();
}
/** Rows waiting in the local dead-letter (database mode; 0 in file mode). */
export function salesDeadLetterCount() { return deadLetter ? deadLetter.size() : 0; }
/** The dead-letter for the gateway-status word: entries waiting for the replay, all entries on disk, and when the oldest was written (null when none). */
export function salesDeadLetterState() {
  return deadLetter ? deadLetter.state() : { waiting: 0, total: 0, oldestAt: null };
}
/** Test hook: the queued entries (Redis and local disk), oldest first. */
export async function _salesDeadLetterEntries() { return deadLetter ? deadLetter.entries() : []; }

const insertSale = db.prepare(
  "INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire, quote_usd, response_sha256, via, run_key, source, asset, token_amount, buyer_country, buyer_region, tax_status, credits_key, buyer_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
);

/** Settle tx hash/signature out of the base64 PAYMENT-RESPONSE receipt. */
export function txFromPaymentResponse(headerValue) {
  if (typeof headerValue !== "string" || !headerValue) return null;
  try {
    const tx = JSON.parse(Buffer.from(headerValue, "base64").toString("utf8"))?.transaction;
    return typeof tx === "string" && tx ? tx : null;
  } catch {
    return null;
  }
}

// Our own card-side purchases (src/own-sales.js): a credits call or pack load
// on one of our credits keys, or a card checkout whose buyer email is ours.
// `buyerEmail` is only compared here (by digest), never stored.
const OWN_KEY_RAILS = new Set(["credits", "card-prepaid", WALLET_PACK_RAIL]);
function isOwnCardSideSale({ rail, creditsKey, buyerEmail }) {
  if (OWN_KEY_RAILS.has(rail)) return isOwnCreditsKey(creditsKey);
  if (rail === "card") return isOwnCardEmail(buyerEmail);
  return false;
}

/**
 * Record one served catalog call. Fire-and-forget from the serving path:
 * never throws, and a broken disk only costs the row, not the response.
 * Database mode: returns a Promise (true once the row is in Postgres, false
 * when the write failed), queued behind earlier writes so rows land in call
 * order; the serving path does not wait on it.
 */
export function recordSale({ slug, priceUsd, rail, network, payer, tx, synthetic, wire, quoteUsd, responseSha256, via, runKey = null, source = null, asset = null, tokenAmount = null, buyerCountry = null, buyerRegion = null, taxStatus = null, creditsKey = null, buyerEmail = null, buyerOrigin = null }) {
  try {
    const p = normalizePayerAddress(payer); // lowercases EVM only — base58/Stellar stay case-exact
    const internal = Boolean(synthetic) || rail === "heartbeat" || (p !== null && BURNERS.has(p)) || isOwnCardSideSale({ rail, creditsKey, buyerEmail });
    const q = Number(quoteUsd);
    const vals = [
      Date.now(),
      String(slug || "unknown"),
      Number(priceUsd) || 0,
      String(rail || "unknown"),
      network ? String(network) : null,
      p,
      tx ? String(tx) : null,
      internal ? 1 : 0,
      wire ? String(wire) : null,
      Number.isFinite(q) && q > 0 ? q : null,
      /^[0-9a-f]{64}$/i.test(String(responseSha256 || "")) ? String(responseSha256).toLowerCase() : null,
    ].map(noNul);
    if (USE_PG) {
      // The sale's own id, and the sale on local disk BEFORE it is queued: a
      // crash, a kill or a database that hangs through the shutdown flush
      // leaves it there, and the replay lands it once (by this id).
      const pgVals = [...vals, randomUUID(), cleanSalePath(via), cleanRunKey(runKey), cleanSaleSource(source), cleanSaleAsset(asset), cleanTokenAmount(tokenAmount), cleanBuyerCountry(buyerCountry), cleanBuyerRegion(buyerRegion), cleanTaxStatus(taxStatus), cleanCreditsKey(creditsKey), cleanBuyerOrigin(buyerOrigin)];
      return trackQueuedSale(pgVals[6], writer.write("record-sale", async () => {
        let row = await insertSaleIfAbsent(pgVals);
        // No row: this sale is already there (an earlier attempt whose reply was lost).
        if (!row) row = (await stateQuery(`SELECT * FROM ${T("sales")} WHERE sale_uid = $1`, [pgVals[11]])).rows[0];
        if (row) { applySale(row); writeThrough(fileSale, saleRowOf(row)); }
        // Neither written nor there: its settlement already holds a sale.
        else if (isOneSaleSettlement({ rail: pgVals[3], network: pgVals[4], tx: pgVals[6] })) refuseRepeatSale(pgVals[1], pgVals[4]);
        return true;
      }, { kind: "sale", payload: pgVals, onError: false }));
    }
    if (isOneSaleSettlement({ rail: vals[3], network: vals[4], tx: vals[6] }) && qSettlementBooked.get(vals[6])) { refuseRepeatSale(vals[1], vals[4]); return undefined; }
    insertSale.run(...vals, cleanSalePath(via), cleanRunKey(runKey), cleanSaleSource(source), cleanSaleAsset(asset), cleanTokenAmount(tokenAmount), cleanBuyerCountry(buyerCountry), cleanBuyerRegion(buyerRegion), cleanTaxStatus(taxStatus), cleanCreditsKey(creditsKey), cleanBuyerOrigin(buyerOrigin));
  } catch { /* never break serving for accounting */ }
  return USE_PG ? Promise.resolve(false) : undefined;
}

// A private-rail row (src/paid-rails.js) is not a sale this lookup returns:
// the attest and feedback tools and the settlement books read it, and what
// they would state (a price, a served settlement) is the direct routes'.
const selectByTx = db.prepare(
  `SELECT id, ts, slug, price_usd, rail, network, payer, tx, internal, wire, quote_usd, response_sha256, attest_uid, attest_tx FROM sales WHERE tx = ? AND ${PUBLIC_RAIL_SQL} ORDER BY id DESC LIMIT 1`
);
// The one reader of a private-rail row by its transaction: the gate that
// booked it (has this settlement been booked?) and the operator.
const selectPrivateByTx = db.prepare(
  "SELECT id, ts, slug, price_usd, quote_usd, rail, network, payer, tx, internal, wire, response_sha256 FROM sales /* private-rail */ WHERE tx = ? AND rail = ? ORDER BY id DESC LIMIT 1"
);
/** The newest row booked on a private rail under this transaction, or null:
 *  `{ id, ts, slug, netUsd, grossUsd, rail, network, payer, tx, internal, wire, responseSha256 }`.
 *  Operator and gate use only; never a public or buyer-facing answer. */
export function privateRailSaleByTx(tx, rail) {
  const t = String(tx || "").trim();
  if (!t || !rail) return null;
  try {
    const r = selectPrivateByTx.get(t, String(rail));
    return r ? { id: r.id, ts: r.ts, slug: r.slug, netUsd: Number(r.price_usd) || 0, grossUsd: r.quote_usd == null ? null : Number(r.quote_usd), rail: r.rail, network: r.network || null, payer: r.payer || null, tx: r.tx, internal: !!r.internal, wire: r.wire || null, responseSha256: r.response_sha256 || null } : null;
  } catch { return null; }
}
const updateAttestation = db.prepare("UPDATE sales SET attest_uid = ?, attest_tx = ? WHERE id = ? AND attest_uid IS NULL");
const updatePrivateNet = db.prepare("UPDATE sales /* private-rail */ SET price_usd = ? WHERE tx = ? AND rail = ? AND lower(payer) = ? AND (? IS NULL OR slug = ?) AND (? IS NULL OR quote_usd = ?) AND price_usd != ? AND (quote_usd IS NULL OR quote_usd >= ?)");
const selectPrivateByTxPayer = db.prepare(
  "SELECT COUNT(*) AS n FROM sales /* private-rail */ WHERE tx = ? AND rail = ? AND lower(payer) = ? AND (? IS NULL OR slug = ?)"
);
const qPayerPrivateSale = db.prepare("SELECT 1 AS hit FROM sales /* private-rail */ WHERE payer = ? AND rail = ? LIMIT 1");
/** True when this payer has a sale on the given PRIVATE rail. For that
 *  rail's own gate only (a returning buyer there); no public or
 *  buyer-facing figure reads it, and payerHasPaidSale is unchanged. */
export function payerHasPrivateRailSale(payer, rail) {
  const p = normalizePayerAddress(payer);
  if (!p || !PRIVATE_RAILS.includes(String(rail))) return false;
  try { return Boolean(qPayerPrivateSale.get(p, String(rail))); } catch { return false; }
}
const selectPrivateAllByTx = db.prepare("SELECT id, slug, price_usd, quote_usd, payer FROM sales /* private-rail */ WHERE tx = ? AND rail = ? ORDER BY id");
/** Every row booked on a private rail under this transaction, oldest first:
 *  `[{ id, slug, netUsd, grossUsd, payer }]`. Operator and gate use only. */
export function privateRailSalesByTx(tx, rail) {
  const t = String(tx || "").trim();
  if (!t || !PRIVATE_RAILS.includes(String(rail))) return [];
  try { return selectPrivateAllByTx.all(t, String(rail)).map((r) => ({ id: r.id, slug: r.slug, netUsd: Number(r.price_usd) || 0, grossUsd: r.quote_usd == null ? null : Number(r.quote_usd), payer: r.payer || null })); } catch { return []; }
}
const selectPrivateBuyersByTx = db.prepare("SELECT payer, internal FROM sales /* private-rail */ WHERE tx = ? AND rail = ? ORDER BY id");
/** The buyers of the rows booked on a private rail under this transaction,
 *  oldest first: `[{ payer, internal }]`. Read by the on-chain buyer figures
 *  (src/revenue-ledger.js), which see the split contract's payout to us and
 *  name the buyer behind it; never an amount. */
export function privateRailBuyersByTx(tx, rail) {
  const t = String(tx || "").trim();
  if (!t || !PRIVATE_RAILS.includes(String(rail))) return [];
  try { return selectPrivateBuyersByTx.all(t, String(rail)).map((r) => ({ payer: r.payer || null, internal: !!r.internal })); } catch { return []; }
}
// The unary plus keeps those two columns' indexes out of the plan: without it
// SQLite walks every outside sale (idx_sales_ext_ts) for each transaction asked.
const selectOutsideSalesByTx = db.prepare("SELECT price_usd, quote_usd, wire FROM sales /* private-rail */ WHERE tx IN (?, ?) AND +internal = 0 AND +rail IN ('usdc', 'marketplace', 'referral')");
/** The dollars of the largest outside sale this on-chain transaction settled
 *  (its price, or its quote when higher), or null when it settled none. The
 *  on-chain revenue figures (src/inbound-external.js) read it to tell a
 *  purchase above the per-call ceiling from a top-up. A sale settled off
 *  chain proves nothing about a transfer; never a payer or a slug. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function outsideSaleUsdByTx(tx) {
  const t = String(tx || "").trim();
  if (!t) return null;
  // Only an EVM hash is case-insensitive: folding a base58 signature could name another transaction.
  const fold = /^0x[0-9a-f]+$/i.test(t) ? t.toLowerCase() : t;
  let best = null;
  try {
    for (const r of selectOutsideSalesByTx.all(t, fold)) {
      if (settlementKindOf(r.wire) !== "onchain") continue;
      best = Math.max(best ?? 0, Number(r.price_usd) || 0, Number(r.quote_usd) || 0);
    }
  } catch { return null; }
  return best;
}
const selectPrivateSlugWindow = db.prepare(`
  SELECT slug, internal, COUNT(*) AS n, SUM(price_usd) AS net, SUM(COALESCE(quote_usd, price_usd)) AS gross,
         MIN(ts) AS first_ts, MAX(ts) AS last_ts
  FROM sales /* private-rail */ WHERE rail = ? AND ts >= ? AND ts < ?
  GROUP BY slug, internal`);
const selectPrivateSlugPayers = db.prepare(`
  SELECT slug, COUNT(DISTINCT payer) AS payers
  FROM sales /* private-rail */ WHERE rail = ? AND ts >= ? AND ts < ? AND payer IS NOT NULL
  GROUP BY slug`);
/** Per slug, the sales booked on a private rail over [sinceMs, untilMs):
 *  `{ [slug]: { sales, external, internal, grossUsd, netUsd, payers, firstAt, lastAt } }`.
 *  Operator use only (the referral reconciliation): the net is ours. */
export function privateRailSlugWindow(rail, sinceMs, untilMs = Date.now()) {
  if (!PRIVATE_RAILS.includes(String(rail))) return {};
  const out = {};
  for (const r of selectPrivateSlugWindow.all(String(rail), Number(sinceMs) || 0, Number(untilMs) || Date.now())) {
    const e = out[r.slug] || (out[r.slug] = { sales: 0, external: 0, internal: 0, grossUsd: 0, netUsd: 0, payers: 0, firstAt: null, lastAt: null });
    const n = Number(r.n) || 0;
    e.sales += n;
    if (r.internal) e.internal += n; else e.external += n;
    e.grossUsd = +(e.grossUsd + (Number(r.gross) || 0)).toFixed(6);
    e.netUsd = +(e.netUsd + (Number(r.net) || 0)).toFixed(6);
    if (r.first_ts != null && (e.firstAt === null || r.first_ts < Date.parse(e.firstAt))) e.firstAt = new Date(r.first_ts).toISOString();
    if (r.last_ts != null && (e.lastAt === null || r.last_ts > Date.parse(e.lastAt))) e.lastAt = new Date(r.last_ts).toISOString();
  }
  for (const r of selectPrivateSlugPayers.all(String(rail), Number(sinceMs) || 0, Number(untilMs) || Date.now())) if (out[r.slug]) out[r.slug].payers = Number(r.payers) || 0;
  return out;
}
/** How many sales stand on a private rail under this transaction for this
 *  payer (and this slug, when given). */
export function privateRailSaleCount(tx, rail, payer, slug = null) {
  const t = String(tx || "").trim(), who = String(payer || "").trim().toLowerCase();
  if (!t || !rail || !who) return 0;
  const s = slug ? String(slug) : null;
  try { return Number(selectPrivateByTxPayer.get(t, String(rail), who, s, s)?.n) || 0; } catch { return 0; }
}
/** Whether a sale stands on a private rail under this transaction FOR THIS
 *  PAYER: one transaction can settle several payers' payments, and each is
 *  a sale of its own. */
export function privateRailSaleStands(tx, rail, payer) {
  const t = String(tx || "").trim(), who = String(payer || "").trim().toLowerCase();
  if (!t || !rail || !who) return false;
  return privateRailSaleCount(t, rail, who) > 0;
}

/**
 * Correct the net amount of the sale booked on a PRIVATE rail under this
 * transaction to `netUsd`: the amount its receipt shows, for a sale that was
 * booked before the receipt could be read. `payer` is required: the row is
 * this payer's under this transaction, never another payment settled in the
 * same transaction: `slug` and `grossUsd` (the row's quoted gross), when
 * given, pick THIS payment's row among several of one payer in one
 * transaction. The one row is UPDATED IN PLACE
 * (no second row, so no reader counts the sale twice; every reader of the
 * table sees the corrected amount from then on). Never a paying rail, never
 * above the row's quoted gross. True when a row changed; false when none
 * stands, it already carries that amount, or the amount is not usable.
 * Database mode: a Promise of the verdict.
 */
export function amendPrivateRailSaleNet(tx, rail, netUsd, payer, slug = null, grossUsd = null) {
  const t = String(tx || "").trim(), who = String(payer || "").trim().toLowerCase();
  const n = Number(netUsd);
  if (!t || !who || !PRIVATE_RAILS.includes(String(rail)) || !Number.isFinite(n) || !(n > 0)) return false;
  if (USE_PG) {
    return pgWrite("amend-private-net", async () => {
      await queuedSaleLanded(t);
      const r = await stateQuery(
        `UPDATE ${T("sales")} SET price_usd = $1, updated_at = ${PG_NOW_MS} WHERE tx = $2 AND rail = $3 AND lower(payer) = $4 AND ($5::text IS NULL OR slug = $5::text) AND ($6::double precision IS NULL OR quote_usd = $6::double precision) AND price_usd <> $1 AND (quote_usd IS NULL OR quote_usd >= $1) RETURNING *`,
        [n, t, String(rail), who, slug ? String(slug) : null, Number.isFinite(Number(grossUsd)) && Number(grossUsd) > 0 ? Number(grossUsd) : null]);
      for (const row of r.rows) { applySale(row); writeThrough(fileSale, saleRowOf(row)); }
      return r.rows.length > 0;
    });
  }
  const g = Number.isFinite(Number(grossUsd)) && Number(grossUsd) > 0 ? Number(grossUsd) : null;
  try { const s = slug ? String(slug) : null; return updatePrivateNet.run(n, t, String(rail), who, s, s, g, g, n, n).changes > 0; }
  catch { return false; }
}

// One of our own AWS Marketplace buys booked before its buyer was listed in
// AWS_MARKETPLACE_OWN_BUYERS: an "aws" row carries no payer, so the boot
// sweep cannot reach it, and the operator marks it internal by its payment id
// or by a window of at most a day (POST /__operator/aws/mark-own-sales). A
// dry run lists what would change; nothing but an aws row's internal flag is
// ever written.
export const AWS_OWN_SALE_MAX_WINDOW_MS = 86_400_000;
/** Rows one call marks at most; the answer says `more: true` when others match. */
export const AWS_OWN_SALE_MAX_ROWS = 50;
const selectAwsExternal = db.prepare(`SELECT id, ts, slug, price_usd, tx FROM sales /* private-rail */ WHERE rail = 'aws' AND internal = 0 AND ((@tx IS NOT NULL AND tx = @tx) OR (@tx IS NULL AND ts >= @from AND ts < @to)) ORDER BY ts LIMIT ${AWS_OWN_SALE_MAX_ROWS + 1}`);
const markAwsInternal = db.prepare("UPDATE sales /* private-rail */ SET internal = 1 WHERE rail = 'aws' AND internal = 0 AND id = ?");
/**
 * Mark our own AWS Marketplace sales internal. `paymentId` names one row;
 * else `fromMs`..`toMs` (at most AWS_OWN_SALE_MAX_WINDOW_MS) names the rows in
 * that window. Returns { apply, matched: [{ ts, slug, priceUsd, paymentIdTail }],
 * changed, limit, more }: at most `limit` rows per call, and `more: true` when
 * other rows match, so the operator calls again. Throws a 400 error on an unusable selector. Database mode writes
 * Postgres and the mirror; file mode the file.
 */
export async function markAwsSalesInternal({ paymentId = null, fromMs = null, toMs = null, apply = false } = {}) {
  const id = paymentId == null ? "" : String(paymentId).trim();
  const from = Number(fromMs), to = Number(toMs);
  const bad = (m) => Object.assign(new Error(m), { statusCode: 400 });
  if (id && !/^[\x21-\x7e]{1,200}$/.test(id)) throw bad("paymentId must be the payment id on the record");
  if (!id && !(Number.isFinite(from) && Number.isFinite(to) && to > from && to - from <= AWS_OWN_SALE_MAX_WINDOW_MS)) throw bad("name a paymentId, or a from and to at most a day apart");
  if (USE_PG) await readyP();
  const found = selectAwsExternal.all({ tx: id || null, from: id ? 0 : from, to: id ? 0 : to });
  const more = found.length > AWS_OWN_SALE_MAX_ROWS;
  const rows = found.slice(0, AWS_OWN_SALE_MAX_ROWS);
  const page = { limit: AWS_OWN_SALE_MAX_ROWS, more };
  const matched = rows.map((r) => ({ ts: new Date(Number(r.ts)).toISOString(), slug: r.slug, priceUsd: Number(r.price_usd) || 0, paymentIdTail: String(r.tx || "").slice(-6) }));
  if (apply !== true || !rows.length) return { apply: apply === true, matched, changed: 0, ...page };
  const ids = rows.map((r) => Number(r.id));
  if (USE_PG) {
    const changed = await pgWrite("mark-aws-internal", async () => {
      const r = await stateQuery(`UPDATE ${T("sales")} SET internal = 1, updated_at = ${PG_NOW_MS} WHERE rail = 'aws' AND internal = 0 AND id = ANY($1::bigint[]) RETURNING *`, [ids]);
      for (const row of r.rows) { applySale(row); writeThrough(fileSale, saleRowOf(row)); }
      return r.rows.length;
    }, 0);
    return { apply: true, matched, changed, ...page };
  }
  let changed = 0;
  for (const i of ids) changed += markAwsInternal.run(i).changes;
  return { apply: true, matched, changed, ...page };
}

/** The mark-own-sales request body as markAwsSalesInternal reads it: `from`
 *  and `to` as ISO times or ms, and `apply` only when it is the JSON `true`
 *  (any other value, the string "true" included, is a dry run). */
export function awsMarkRequestOf(body) {
  const b = body && typeof body === "object" ? body : {};
  const at = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : Date.parse(String(v)));
  return { paymentId: b.paymentId ?? null, fromMs: at(b.from), toMs: at(b.to), apply: b.apply === true };
}

// The AWS Marketplace sales record the operator reads (GET /__operator/aws.json
// `sales`): every row on the private rail "aws", newest first, a page at a
// time, with counts and dollars for all time and a recent window. Operator
// only: it returns each row's payment id, which no public reader does.
export const AWS_SALES_PAGE_DEFAULT = 100;
export const AWS_SALES_PAGE_MAX = 500;
const selectAwsSalesPage = db.prepare(`SELECT id, ts, slug, price_usd, tx, internal FROM sales /* private-rail */ WHERE rail = 'aws' AND (@cts IS NULL OR ts < @cts OR (ts = @cts AND id < @cid)) ORDER BY ts DESC, id DESC LIMIT @lim`);
const selectAwsSalesTotals = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(price_usd), 0) AS usd, COALESCE(SUM(CASE WHEN internal = 0 THEN 1 ELSE 0 END), 0) AS xn, COALESCE(SUM(CASE WHEN internal = 0 THEN price_usd ELSE 0 END), 0) AS xusd FROM sales /* private-rail */ WHERE rail = 'aws' AND ts >= @from`);
/** The cursor a page hands back: the last row's time and id, opaque to callers. */
function awsSalesCursorOf(r) { return Buffer.from(`${Number(r.ts)}:${Number(r.id)}`).toString("base64url"); }
function awsSalesCursorParse(c) {
  if (c == null || c === "") return null;
  const m = /^(\d{1,16}):(\d{1,16})$/.exec(Buffer.from(String(c).slice(0, 64), "base64url").toString("latin1"));
  if (!m) throw Object.assign(new Error("cursor must be the nextCursor of an earlier page"), { statusCode: 400 });
  return { ts: Number(m[1]), id: Number(m[2]) };
}
/**
 * One page of AWS Marketplace sales, newest first: { rows: [{ at, slug,
 * priceUsd, paymentId, internal }], limit, nextCursor (null on the last page),
 * allTime and recent: { sales, usd, outside: { sales, usd } } (outside leaves
 * out rows marked internal; `recent` also names its `days`) }. `limit` is
 * 1..AWS_SALES_PAGE_MAX (default 100). Database mode waits for the first load
 * and one fresh pull of other containers' writes, then reads the mirror, as
 * every other reader does. Throws a 400 error on an unusable cursor or limit.
 */
export async function awsSalesPage({ limit = AWS_SALES_PAGE_DEFAULT, cursor = null, days = 30, now = Date.now() } = {}) {
  const lim = limit == null || limit === "" ? AWS_SALES_PAGE_DEFAULT : Number(limit);
  if (!Number.isInteger(lim) || lim < 1 || lim > AWS_SALES_PAGE_MAX) throw Object.assign(new Error(`limit must be a whole number from 1 to ${AWS_SALES_PAGE_MAX}`), { statusCode: 400 });
  const after = awsSalesCursorParse(cursor);
  if (USE_PG) { try { await readyP(); await puller.fresh(); } catch { /* the database is unreachable: answer from the mirror */ } }
  const found = selectAwsSalesPage.all({ cts: after ? after.ts : null, cid: after ? after.id : null, lim: lim + 1 });
  const rows = found.slice(0, lim);
  const money = (v) => +(Number(v) || 0).toFixed(6);
  const totals = (from) => {
    const t = selectAwsSalesTotals.get({ from });
    return { sales: Number(t.n) || 0, usd: money(t.usd), outside: { sales: Number(t.xn) || 0, usd: money(t.xusd) } };
  };
  const d = Number.isFinite(Number(days)) && Number(days) > 0 ? Number(days) : 30;
  return {
    rows: rows.map((r) => ({ at: new Date(Number(r.ts)).toISOString(), slug: r.slug, priceUsd: Number(r.price_usd) || 0, paymentId: r.tx ?? null, internal: Number(r.internal) === 1 })),
    limit: lim,
    nextCursor: found.length > lim ? awsSalesCursorOf(rows[rows.length - 1]) : null,
    allTime: totals(0),
    recent: { days: d, ...totals(Number(now) - d * 86_400_000) },
  };
}

// Our own card-side sales booked as outside sales before their key or email
// was listed (src/own-sales.js), marked internal by the operator (POST
// /__operator/sales/mark-own). Credits rows (calls and pack loads) are matched
// by the configured OWN_CREDITS_KEY_IDS against the row's credits_key (a row
// booked before the ledger kept the key names none and is not matched: its
// payer column is empty, a key id not being a wallet). A card row keeps no email, so card
// checkouts and subscription invoices are named one by one: `paymentIds`, the
// PaymentIntent or invoice id the row carries. A preview unless `confirm` is
// the JSON true; nothing but the matched rows' internal flag is written, and a
// second run finds nothing left to mark.
export const OWN_SALE_MAX_ROWS = 200;
export const OWN_SALE_MAX_PAYMENT_IDS = 50;
const ownSaleSelectSql = (nKeys, nIds) => {
  const parts = [];
  if (nKeys) { const h = Array(nKeys).fill("?").join(","); parts.push(`(rail IN ('credits', 'card-prepaid', '${WALLET_PACK_RAIL}') AND credits_key IN (${h}))`); }
  if (nIds) parts.push(`(rail = 'card' AND tx IN (${Array(nIds).fill("?").join(",")}))`);
  return `SELECT id, ts, slug, price_usd, rail, tx, credits_key FROM sales /* private-rail */ WHERE internal = 0 AND (${parts.join(" OR ")}) ORDER BY ts LIMIT ${OWN_SALE_MAX_ROWS + 1}`;
};
const markOwnInternal = db.prepare(`UPDATE sales /* private-rail */ SET internal = 1 WHERE internal = 0 AND rail IN ('credits', 'card-prepaid', '${WALLET_PACK_RAIL}', 'card') AND id = ?`);
/**
 * Mark our own credits and card sales internal. Returns { confirm, keys,
 * paymentIds, matched: [{ ts, slug, rail, priceUsd, idTail }], changed, limit,
 * more }: at most `limit` rows per call, `more: true` when others match (call
 * again). Throws a 400 error on an unusable selector. Database mode writes
 * Postgres and the mirror; file mode the file.
 */
export async function markOwnSalesInternal({ paymentIds = [], confirm = false, keyIds = ownCreditsKeyIds() } = {}) {
  const bad = (m) => Object.assign(new Error(m), { statusCode: 400 });
  if (paymentIds != null && !Array.isArray(paymentIds)) throw bad("paymentIds must be a list of PaymentIntent or invoice ids");
  const ids = [...new Set((paymentIds || []).map((v) => (typeof v === "string" ? v.trim() : v)))];
  if (ids.length > OWN_SALE_MAX_PAYMENT_IDS) throw bad(`name at most ${OWN_SALE_MAX_PAYMENT_IDS} paymentIds per call`);
  if (ids.some((v) => typeof v !== "string" || !/^(pi|in)_[A-Za-z0-9]{1,200}$/.test(v))) throw bad("each paymentId is a PaymentIntent (pi_...) or invoice (in_...) id");
  const keys = [...new Set(keyIds || [])].filter((k) => /^[0-9a-f]{12}$/.test(k));
  const page = { limit: OWN_SALE_MAX_ROWS, keys: keys.length, paymentIds: ids.length };
  if (!keys.length && !ids.length) return { confirm: false, matched: [], changed: 0, more: false, ...page, note: "nothing to match: set OWN_CREDITS_KEY_IDS or pass paymentIds" };
  if (USE_PG) await readyP();
  const found = db.prepare(ownSaleSelectSql(keys.length, ids.length)).all(...keys, ...ids);
  const more = found.length > OWN_SALE_MAX_ROWS;
  const rows = found.slice(0, OWN_SALE_MAX_ROWS);
  const matched = rows.map((r) => ({ ts: new Date(Number(r.ts)).toISOString(), slug: r.slug, rail: r.rail, priceUsd: Number(r.price_usd) || 0, idTail: String(r.rail === "card" ? r.tx || "" : r.credits_key || "").slice(-4) }));
  if (confirm !== true || !rows.length) return { confirm: confirm === true, matched, changed: 0, more, ...page };
  const rowIds = rows.map((r) => Number(r.id));
  if (USE_PG) {
    const changed = await pgWrite("mark-own-internal", async () => {
      const r = await stateQuery(`UPDATE ${T("sales")} SET internal = 1, updated_at = ${PG_NOW_MS} WHERE internal = 0 AND rail IN ('credits', 'card-prepaid', '${WALLET_PACK_RAIL}', 'card') AND id = ANY($1::bigint[]) RETURNING *`, [rowIds]);
      for (const row of r.rows) { applySale(row); writeThrough(fileSale, saleRowOf(row)); }
      return r.rows.length;
    }, 0);
    return { confirm: true, matched, changed, more, ...page };
  }
  let changed = 0;
  for (const i of rowIds) changed += markOwnInternal.run(i).changes;
  return { confirm: true, matched, changed, more, ...page };
}

/** The mark-own request body as markOwnSalesInternal reads it: `paymentIds`
 *  a list, and `confirm` only when it is the JSON `true` (any other value, the
 *  string "true" included, is a preview). The key ids come from the
 *  environment, never the body. */
export function ownMarkRequestOf(body) {
  const b = body && typeof body === "object" ? body : {};
  return { paymentIds: b.paymentIds ?? [], confirm: b.confirm === true };
}

/** The newest sale settled by this transaction (hash or signature, as the
 *  receipt carried it), or null. Read by the attest tool: a settlement we did
 *  not record is not ours to attest. */
const upsertFeedback = db.prepare(`
  INSERT INTO sale_feedback (tx, sale_id, slug, payer, verdict, reason, ts)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(tx) DO UPDATE SET verdict = excluded.verdict, reason = excluded.reason, ts = excluded.ts
`);
const selectFeedbackByTx = db.prepare("SELECT tx, slug, verdict, reason, ts FROM sale_feedback WHERE tx = ?");
// Distinct payers per tool as well as raw counts: ten verdicts from one wallet
// is one opinion, and a tally that cannot say so is a tally that can be gamed
// by anyone willing to buy the same call ten times.
// Joined to the sale so the operator sees WHICH bytes are being complained
// about, not just which tool. Payer deliberately not selected: the complaint is
// what needs acting on, and the address adds nothing to that.
const selectBadFeedback = db.prepare(`
  SELECT f.ts, f.slug, f.reason, f.tx, s.response_sha256
  FROM sale_feedback f LEFT JOIN sales s ON s.id = f.sale_id
  WHERE f.verdict = 'bad' AND f.ts >= ? ORDER BY f.ts DESC LIMIT ?
`);
// A verdict written by one of our own wallets (the ledger's BURNERS: the CI
// burner's keep-alive rates a call of its own run, scripts/lib/keepalive-plan.js)
// is kept for the operator and counted by no tally: the counts are what paying
// buyers said, and our own traffic is not a buyer.
const OWN_FEEDBACK_PAYERS = [...BURNERS].map((w) => String(w).toLowerCase());
const selectFeedbackTally = db.prepare(`
  SELECT slug,
         SUM(CASE WHEN verdict = 'good' THEN 1 ELSE 0 END) AS good,
         SUM(CASE WHEN verdict = 'bad'  THEN 1 ELSE 0 END) AS bad,
         COUNT(DISTINCT payer) AS raters
  FROM sale_feedback WHERE ts >= ?${OWN_FEEDBACK_PAYERS.length ? ` AND payer NOT IN (${OWN_FEEDBACK_PAYERS.map(() => "?").join(", ")})` : ""}
  GROUP BY slug ORDER BY (good + bad) DESC
`);

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function saleByTx(tx) {
  const t = String(tx || "").trim();
  if (!t) return null;
  const r = selectByTx.get(t);
  if (!r) return null;
  return {
    id: r.id, ts: r.ts, slug: r.slug, priceUsd: Number(r.price_usd) || 0, rail: r.rail, network: r.network || null,
    payer: r.payer || null, tx: r.tx, internal: !!r.internal, wire: r.wire || null,
    // A Circle Gateway batched sale settled off chain (its tx is Gateway's id).
    settlement: settlementKindOf(r.wire), settledOffChain: settlementKindOf(r.wire) === "offchain",
    responseSha256: r.response_sha256 || null, attestUid: r.attest_uid || null, attestTx: r.attest_tx || null,
  };
}

const selectAllByTx = db.prepare(
  `SELECT id, ts, slug, price_usd, rail, network, payer, tx, internal, wire FROM sales WHERE tx = ? AND ${PUBLIC_RAIL_SQL} ORDER BY id ASC LIMIT ?`
);
/** Every sale recorded under this settle transaction, oldest first, up to
 *  `limit` (the refund backfill for named sales needs to know that a
 *  transaction names exactly one sale, which saleByTx's newest row cannot
 *  say). The tx is matched as stored, never case-folded; the payer is
 *  returned as stored. Same mirror as saleByTx. */
export function salesByTx(tx, { limit = 5 } = {}) {
  const t = String(tx || "").trim();
  if (!t) return [];
  try {
    return selectAllByTx.all(t, Math.max(1, Math.min(50, Number(limit) || 5))).map((r) => ({
      id: r.id, ts: r.ts, slug: r.slug, priceUsd: Number(r.price_usd) || 0, rail: r.rail, network: r.network || null,
      payer: r.payer || null, tx: r.tx, internal: !!r.internal, wire: r.wire || null,
    }));
  } catch { return []; }
}
// Sales this process has queued for Postgres and not landed yet, by settle
// tx: the queued write (the newest when one tx books twice; writes land in
// order, so it resolves last) and when the oldest was queued.
const queuedSales = new Map();
/** The longest a lookup waits on this process's own queued write of the sale it asks for. */
export const QUEUED_SALE_WAIT_MS = 5000;
const QUEUED_SALE_SLOW_MS = 250;
function trackQueuedSale(tx, landed) {
  if (!tx) return landed;
  const entry = { landed, since: queuedSales.get(tx)?.since ?? Date.now() };
  queuedSales.set(tx, entry);
  landed.then(() => { if (queuedSales.get(tx) === entry) queuedSales.delete(tx); });
  return landed;
}
/** Sale writes this process has queued and not landed: how many, and how long the oldest has waited (ms). Read by a refusal's log line. */
export function queuedSaleWrites(now = Date.now()) {
  let oldest = null;
  for (const e of queuedSales.values()) if (oldest == null || e.since < oldest) oldest = e.since;
  return { count: queuedSales.size, oldestMs: oldest == null ? 0 : Math.max(0, now - oldest) };
}
/** Resolves once this process's queued write of `tx` has landed (true), at once when none is queued (false), or after `waitMs` (false). */
async function queuedSaleLanded(tx, waitMs = QUEUED_SALE_WAIT_MS) {
  const entry = queuedSales.get(String(tx || "").trim());
  if (!entry) return false;
  const t0 = Date.now();
  let timer = null;
  const landed = await Promise.race([
    entry.landed.then(() => true),
    new Promise((r) => { timer = setTimeout(() => r(false), waitMs); timer.unref?.(); }),
  ]);
  clearTimeout(timer);
  const waited = Date.now() - t0;
  if (waited >= QUEUED_SALE_SLOW_MS) {
    const q = queuedSaleWrites();
    console.warn(`[sales-ledger] a lookup waited ${waited} ms on its sale's queued write (${landed ? "landed" : "still queued"}; ${q.count} sale write(s) queued, oldest ${q.oldestMs} ms)`);
  }
  return landed;
}

/**
 * saleByTx, for a caller that may have bought on ANOTHER container: the local
 * mirror pulls the other containers' writes on a timer, so a receipt check
 * made moments after the purchase can miss a sale that is already in
 * Postgres. On a miss this pulls the newer rows once and looks again before
 * the caller refuses; `force` pulls even on a hit (a caller about to act on
 * a field another container may have just set, like the attestation UID).
 * File mode (one process) answers from the mirror alone.
 */
export async function saleByTxFresh(tx, { force = false } = {}) {
  let hit = saleByTx(tx);
  if ((hit && !force) || !USE_PG) return hit;
  // This process booked the sale and its write is still queued: the buyer
  // already holds the receipt (the sale is booked on the final response),
  // so the row is in neither the mirror nor Postgres yet. Wait for that
  // write, bounded, before anything is read.
  if (!hit) {
    await queuedSaleLanded(tx);
    hit = saleByTx(tx);
    if (hit && !force) return hit;
  }
  // puller.fresh(): a pull already running may have read the table before
  // this sale landed, so wait for it and share one follow-up pull.
  try { await readyP(); await puller.fresh(); } catch { /* the database is unreachable: answer from the mirror */ }
  return saleByTx(tx);
}

/** Record the attestation written for a sale. Write-once: a second call for
 *  the same row is a no-op (returns false), so a racing double attest can
 *  never overwrite the first UID. Database mode: a Promise of the verdict,
 *  decided by `UPDATE ... WHERE attest_uid IS NULL RETURNING` in Postgres. */
/**
 * A credits key's VAT number was confirmed: the credits it was loaded with
 * (the pack and top-up sales, rail card-prepaid, by their PaymentIntents, and
 * the packs a wallet paid for, rail wallet-prepaid, by their transfers)
 * recorded as consumer-unverified are relabeled reverse-charge. A debit
 * carries the key's status when it is booked (the ledger keeps no key id on
 * it). Amounts never change. Answers the rows changed (database mode: a
 * Promise of it).
 */
export function relabelCreditsTax(paymentIntents, status = "reverse-charge", { walletTxs = [] } = {}) {
  // A pack a wallet paid for (rail wallet-prepaid) is keyed by its transfer's hash.
  const pis = [...(Array.isArray(paymentIntents) ? paymentIntents : []).filter((x) => typeof x === "string" && /^pi_[A-Za-z0-9_]{1,200}$/.test(x)), ...(Array.isArray(walletTxs) ? walletTxs : []).filter((x) => typeof x === "string" && /^0x[0-9a-f]{64}$/.test(x))];
  const st = cleanTaxStatus(status);
  if (!pis.length || !st) return USE_PG ? Promise.resolve(0) : 0;
  if (USE_PG) {
    return pgWrite("relabel-credits-tax", async () => {
      const r = await stateQuery(`UPDATE ${T("sales")} SET tax_status = $1, updated_at = ${PG_NOW_MS} WHERE tx = ANY($2::text[]) AND rail IN ('card-prepaid', 'wallet-prepaid') AND tax_status = 'consumer-unverified' RETURNING *`, [st, pis]);
      for (const row of r.rows) { applySale(row); writeThrough(fileSale, saleRowOf(row)); }
      return r.rows.length;
    }, 0);
  }
  try { return db.prepare(`UPDATE sales SET tax_status = ? WHERE tx IN (${pis.map(() => "?").join(",")}) AND rail IN ('card-prepaid', 'wallet-prepaid') AND tax_status = 'consumer-unverified'`).run(st, ...pis).changes; }
  catch { return 0; }
}

// The rows a card charge paid for: card sales, and tool calls paid by card over
// the MPP wire (booked on a paying rail, known by their wire).
const REVERSIBLE_SQL = "(rail IN ('card', 'card-prepaid') OR wire = 'mpp-stripe')";
// The ids a card sale row carries in tx: a PaymentIntent (a checkout or a
// credit pack) or an invoice (a subscription invoice).
const CARD_PAYMENT_ID_RE = /^(pi|in)_[A-Za-z0-9_]{1,200}$/;
const cardPaymentIds = (ids) => [...new Set((Array.isArray(ids) ? ids : [ids]).filter((x) => typeof x === "string" && CARD_PAYMENT_ID_RE.test(x)))].slice(0, 20);
/**
 * A card charge was refunded (in part or whole) or disputed: the card sale
 * rows it paid for (REVERSIBLE_SQL, matched by the PaymentIntent or invoice id
 * in tx) are marked. `refundedUsd` is the charge's running
 * refunded total, held to the row's price. An event can be old, so the total
 * only grows on a row, unless `chargedUsd` says it was read from the charge
 * itself (and what that charge came to): then it replaces the stored one, so a
 * refund that failed counts no more. An invoice's row that one payment did not
 * pay whole still only grows: its other payments have totals of their own.
 * `fullyRefunded` sets it to the price; `disputed` marks the dispute.
 * Nothing else on the row changes. Answers the rows changed (database mode:
 * a Promise of it).
 */
export function markCardChargeReversed(paymentIds, { refundedUsd = null, fullyRefunded = false, disputed = false, chargedUsd = null } = {}) {
  const ids = cardPaymentIds(paymentIds);
  const read = Number(chargedUsd) > 0 ? Number(chargedUsd) : -1;
  const amt = refundedUsd == null ? null : Number(refundedUsd);
  const refund = fullyRefunded === true || (amt !== null && Number.isFinite(amt) && (amt > 0 || (amt === 0 && read > 0)));
  if (!ids.length || (!refund && disputed !== true)) return USE_PG ? Promise.resolve(0) : 0;
  // The refunded total: the price when full, else the larger of the stored and
  // the new running total, never above the price. -1 means "no refund news".
  const full = fullyRefunded === true ? 1 : 0;
  const total = refund && amt !== null && Number.isFinite(amt) ? Math.max(0, amt) : -1;
  const dis = disputed === true ? 1 : 0;
  if (USE_PG) {
    return pgWrite("mark-card-reversed", async () => {
      const r = await stateQuery(`UPDATE ${T("sales")} SET
          refunded_usd = CASE WHEN $2::int = 1 THEN price_usd WHEN $3::double precision >= 0 AND $5::double precision > 0 AND (LEFT(tx, 3) = 'pi_' OR price_usd <= $5::double precision + 0.001) THEN NULLIF(LEAST(price_usd, $3::double precision), 0)
            WHEN $3::double precision >= 0 THEN LEAST(price_usd, GREATEST(COALESCE(refunded_usd, 0), $3::double precision)) ELSE refunded_usd END,
          disputed = CASE WHEN $4::int = 1 THEN 1 ELSE disputed END,
          updated_at = ${PG_NOW_MS}
        WHERE tx = ANY($1::text[]) AND ${REVERSIBLE_SQL} RETURNING *`, [ids, full, total, dis, read]);
      for (const row of r.rows) { applySale(row); writeThrough(fileSale, saleRowOf(row)); }
      return r.rows.length;
    }, 0);
  }
  try {
    return db.prepare(`UPDATE sales SET
        refunded_usd = CASE WHEN @full = 1 THEN price_usd
          WHEN @total >= 0 AND @read > 0 AND (substr(tx, 1, 3) = 'pi_' OR price_usd <= @read + 0.001) THEN NULLIF(MIN(price_usd, @total), 0)
          WHEN @total >= 0 THEN MIN(price_usd, MAX(COALESCE(refunded_usd, 0), @total)) ELSE refunded_usd END,
        disputed = CASE WHEN @dis = 1 THEN 1 ELSE disputed END
      WHERE tx IN (SELECT value FROM json_each(@ids)) AND ${REVERSIBLE_SQL}`).run({ full, total, read, dis, ids: JSON.stringify(ids) }).changes;
  } catch { return 0; }
}
/** A dispute on a card charge closed. Won (or an inquiry closed with the
 *  money kept): the dispute mark is cleared, so the payment counts again.
 *  Lost: the mark stays. Answers the rows changed (database mode: a Promise). */
/** The card sale rows a reversal can mark (rails card and card-prepaid, and card
 *  payments over MPP, with a payment id), for the operator backfill (src/card-reversal-backfill.js):
 *  each row's payment id, kind, price and current marks. Operator only. */
export function cardSaleReversalRows() {
  return db.prepare(`SELECT tx, rail, wire, price_usd AS priceUsd, refunded_usd AS refundedUsd, disputed
    FROM sales /* private-rail */ WHERE ${REVERSIBLE_SQL} AND tx IS NOT NULL ORDER BY id`).all()
    .filter((r) => CARD_PAYMENT_ID_RE.test(String(r.tx)));
}
export function markCardDisputeClosed(paymentIds, { won = false } = {}) {
  const ids = cardPaymentIds(paymentIds);
  if (!ids.length || won !== true) return USE_PG ? Promise.resolve(0) : 0;
  if (USE_PG) {
    return pgWrite("mark-card-dispute-won", async () => {
      const r = await stateQuery(`UPDATE ${T("sales")} SET disputed = 0, updated_at = ${PG_NOW_MS} WHERE tx = ANY($1::text[]) AND ${REVERSIBLE_SQL} AND disputed = 1 RETURNING *`, [ids]);
      for (const row of r.rows) { applySale(row); writeThrough(fileSale, saleRowOf(row)); }
      return r.rows.length;
    }, 0);
  }
  try { return db.prepare(`UPDATE sales SET disputed = 0 WHERE tx IN (${ids.map(() => "?").join(",")}) AND ${REVERSIBLE_SQL} AND disputed = 1`).run(...ids).changes; }
  catch { return 0; }
}

export function setAttestation(id, { uid, attestTx }) {
  if (USE_PG) {
    return pgWrite("set-attestation", async () => {
      const r = await stateQuery(
        `UPDATE ${T("sales")} SET attest_uid = $1, attest_tx = $2, updated_at = ${PG_NOW_MS} WHERE id = $3 AND attest_uid IS NULL RETURNING *`,
        [String(uid), attestTx ? String(attestTx) : null, Number(id)]);
      if (!r.rows[0]) {
        // Another container won: show its row.
        const cur = await stateQuery(`SELECT * FROM ${T("sales")} WHERE id = $1`, [Number(id)]).catch(() => null);
        if (cur?.rows[0]) applySale(cur.rows[0]);
        return false;
      }
      applySale(r.rows[0]);
      writeThrough(fileSale, saleRowOf(r.rows[0]));
      return true;
    });
  }
  try { return updateAttestation.run(String(uid), attestTx ? String(attestTx) : null, Number(id)).changes === 1; }
  catch { return false; }
}

const qExtBySlug = db.prepare(`
  SELECT slug, COUNT(*) AS sales, SUM(${SALE_AMOUNT_SQL}) AS revenue, MAX(ts) AS last_ts
  FROM sales WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?
  GROUP BY slug ORDER BY sales DESC, revenue DESC LIMIT 20`);
const qExtRecent = db.prepare(`
  SELECT ts, slug, ${SALE_AMOUNT_SQL} AS price_usd, rail, network, payer, tx
  FROM sales WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL}
  ORDER BY ts DESC LIMIT 20`);
const qIntRecent = db.prepare(`
  SELECT ts, slug, price_usd, rail, network, payer, tx
  FROM sales WHERE internal = 1 AND ${PUBLIC_RAIL_SQL}
  ORDER BY ts DESC LIMIT 20`);
// Settlements whose credential arrived over an MPP wire — either "mpp"
// (evm-translated, same on-chain USDC settlement as x402 via mpp-shim.js) or
// "mpp-tempo" (native TIP-1034/TIP-20 via Tempo's own relay, src/mpp-tempo.js
// — genuinely NOT the same settlement mechanism, just also arrived over an
// MPP wire). Was `wire = 'mpp'` only, which silently excluded every Tempo
// settlement from /api/revenue/mpp — caught in the post-launch Tempo audit,
// 2026-08-17. Both external buys and internal (canary) MPP settlements are
// included, since MPP is new and most current MPP traffic is the daily
// canary's Base+Celo native-wire legs.
const qMppRecent = db.prepare(`
  SELECT ts, slug, price_usd, rail, network, payer, tx, internal
  FROM sales WHERE wire IN ('mpp', 'mpp-tempo', 'mpp-stripe', 'mpp-lightning', 'mpp-tempo-subscription', 'mpp-session')
  ORDER BY ts DESC LIMIT ?`);
// PUBLIC aggregate sources (cost audit 2026-08-19): the public view used to be
// derived from the 30 NEWEST rows, so once the Tempo volume runner started
// settling ~1,000 internal buys a day the 30 newest were always our own and
// /api/revenue/mpp read "externalCount 0" with only our hashes on the rail
// cards - a public misstatement by crowding. Totals now come from the whole
// ledger grouped by network x internal, and the recent hashes are EXTERNAL
// rows first (internal hashes only fill a rail that has no external settle yet).
// MPP rails were keyed by the raw recorded `network`, so Celo settled two
// ways - the friendly "celo" (evm/charge via the shim) and the CAIP-2
// "eip155:42220" - and rendered as TWO cards ("Celo 51" + "celo 1"). Collapse
// CAIP-2 EVM ids to the friendly rail key so one chain is one rail everywhere
// (2026-08-20). Unknown ids pass through unchanged.
const CAIP_TO_RAIL = {
  "eip155:8453": "base", "eip155:42220": "celo", "eip155:137": "polygon",
  "eip155:42161": "arbitrum", "eip155:10": "optimism", "eip155:43114": "avalanche",
};
const canonRail = (network) => CAIP_TO_RAIL[String(network || "").toLowerCase()] || (network || "unknown");

const qMppTotals = db.prepare(`
  SELECT network, internal, COUNT(*) AS n, SUM(price_usd) AS usd, MIN(ts) AS first_ts, MAX(ts) AS last_ts
  FROM sales WHERE wire IN ('mpp', 'mpp-tempo', 'mpp-stripe', 'mpp-lightning', 'mpp-tempo-subscription', 'mpp-session')
  GROUP BY network, internal`);
// Our own (internal) MPP settlements, newest per network: the only hashes the
// public view lists. Partitioned per network so the Tempo volume runner's
// volume cannot crowd a Base or Celo canary hash out of the list.
const qMppRecentOwnByNetwork = db.prepare(`
  SELECT ts, network, tx FROM (
    SELECT ts, network, tx, ROW_NUMBER() OVER (PARTITION BY network ORDER BY ts DESC) AS rn
    FROM sales WHERE wire IN ('mpp', 'mpp-tempo', 'mpp-stripe', 'mpp-lightning', 'mpp-tempo-subscription') AND internal = 1 AND tx IS NOT NULL
  ) WHERE rn <= 12 ORDER BY ts DESC`);
// Every MPP tx hash, for joining the wire onto the on-chain revenue ledger
// (separate db) so the chart can filter by wire. Unbounded by design: the
// series spans the whole chart window, not just the recent list. Widened to
// 'mpp-tempo' for consistency with qMppRecent above, though it's currently a
// no-op there: the on-chain revenue ledger only scans RAILS-listed chains,
// and Tempo is deliberately excluded from RAILS (not x402-settleable), so no
// Tempo tx hash could match anyway — see the revenue-chart Tempo gap noted
// in the same audit (Tempo settlements aren't a chart series yet).
const qMppTx = db.prepare("SELECT tx FROM sales WHERE wire IN ('mpp', 'mpp-tempo', 'mpp-stripe', 'mpp-lightning') AND tx IS NOT NULL");
// Settlement RECEIPTS we recorded: one row per call we served on a paying rail
// and believed was paid for, carrying the tx the FACILITATOR said it settled.
// Reconciling these against transfers actually seen on-chain is the only way to
// catch a facilitator that reports success for a payment that never lands - we
// deliver the answer, and nothing arrives. Rows with no tx are excluded: they
// carry no claim that can be checked (see settlement-reconcile.js, which counts
// them separately rather than treating them as either confirmed or missing).
// `payer` is deliberately NOT selected. Reconciliation needs none of it, and
// this row set is serialized to JSON downstream - so a future `...row` spread
// into the samples list would silently publish wallet addresses on an endpoint
// that promises aggregates. Not selecting it makes that regression structurally
// impossible rather than a comment someone has to remember.
const qClaimedSettlements = db.prepare(`
  SELECT ts, slug, price_usd AS usd, network, tx
  FROM sales
  WHERE internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts < ?
  ORDER BY ts`);
/** External paid settlements in [since, until) as recorded at serve time. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function claimedSettlements(since, until = Date.now()) {
  return qClaimedSettlements.all(since, until);
}

// The summaries' window passes (salesSummary, externalByNetwork) read the
// ledger one page of row ids at a time: a page is a bounded piece of work
// however many rows the window holds, so the Async exports yield between pages
// on elapsed time (runStepsAsync) instead of holding the loop for a whole pass,
// which a slow host stretched past 100 ms on 60k rows. Counts and sums add
// across pages; the sync and Async exports walk the same pages in the same
// order, so they return the same value. NOT INDEXED keeps each page on the
// rowid range (the rowid stays usable); an index would walk the whole window
// once per page.
const SUMMARY_PAGE_IDS = 2000;
const WINDOW_PAGE = `FROM sales NOT INDEXED WHERE id >= ? AND id < ? AND ts >= ? AND ${ONCE_SQL}`;
// The first id the window can hold and the last id on the books when the walk
// starts (a row recorded during the walk is read by the next summary).
const qWindowIdSpan = db.prepare("SELECT (SELECT MIN(id) FROM sales WHERE ts >= ?) AS lo, (SELECT MAX(id) FROM sales) AS hi");
let pageCostForTests = null;
/** Test hook: extra work run after every page (a slow host, simulated). */
export function _setSummaryPageCostForTests(fn) { pageCostForTests = typeof fn === "function" ? fn : null; }
function* windowPages(since, readPage) {
  const { lo, hi } = qWindowIdSpan.get(since) || {};
  if (lo == null || hi == null) return;
  for (let a = lo; a <= hi; a += SUMMARY_PAGE_IDS) {
    readPage(a, Math.min(a + SUMMARY_PAGE_IDS, hi + 1));
    if (pageCostForTests) pageCostForTests();
    yield;
  }
}
// GROUP BY's order (NULL first, then ascending), so a figure keyed by these
// values keeps the key order the one-query read gave it.
const groupOrder = (a, b) => (a === b ? 0 : a == null ? -1 : b == null ? 1 : a < b ? -1 : 1);

// TRUE distinct counts. These must NOT be derived from the ranked lists below:
// those carry LIMIT 20 / LIMIT 10 for display, so `list.length` silently
// becomes min(actual, limit) and can never report more. That is exactly what
// happened - `distinctToolsSoldExternal` read 20 and `distinctExternalBuyers`
// read 10 against real figures many times larger, both PUBLISHED on
// /marketplace, /leaderboard, every chain page and /api/index, and the capped
// "20 of 627 tools had any external use" was the measurement that justified
// retiring 40 tools and 29 skill packs on 2026-08-25. A ceiling that looks like
// a count is worse than no count: it reads as a finding.
//
// The window passes behind the summaries read the ledger one page of row ids at
// a time (windowPages below), so these are gathered as sets across the pages
// and counted once at the end: a distinct count is never added.
const qExtDistinctSlugsPage = db.prepare(`
  SELECT DISTINCT slug ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL}`).pluck();
const qExtDistinctPayersPage = db.prepare(`
  SELECT DISTINCT payer ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND payer IS NOT NULL`).pluck();
const qExtByPayer = db.prepare(`
  SELECT payer, COUNT(*) AS sales, SUM(${SALE_AMOUNT_SQL}) AS revenue, MAX(ts) AS last_ts
  FROM sales WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND payer IS NOT NULL AND ts >= ?
  GROUP BY payer ORDER BY revenue DESC LIMIT 10`);
// Demand composition: external tools ranked by how many DISTINCT verified
// wallets bought each (breadth, not dollars) — the public /index "what agents
// actually buy" widget. payer IS NOT NULL keeps it to attributable settlements
// (EVM exposes the payer; SVM rows carry none), and internal=0 excludes our
// own canary/burner traffic, so this only ever counts independent demand.
const qExtBuyersBySlug = db.prepare(`
  SELECT slug, COUNT(DISTINCT payer) AS buyers, COUNT(*) AS sales, SUM(${SALE_AMOUNT_SQL}) AS revenue
  FROM sales
  WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND payer IS NOT NULL AND ts >= ?
  GROUP BY slug ORDER BY buyers DESC, sales DESC LIMIT ?`);
// Money is added across pages as integer nano-dollars (each row's price rounded
// to 1e-9 USD, exact for any price the ledger records): a float sum's value
// depends on the order its terms are added in, so per-page float sums added in
// JS land a different last bit than one pass would, and a total sitting on a
// rounding boundary moved by $0.0001. Integers add exactly in any order.
const NANO_PER_USD = 1e9;
// The totals count served calls. A credit pack purchase (rail card-prepaid)
// is not a call: the calls it pays for are counted (rail credits) when they
// are made, so the pack itself is left out of the counts and the dollars
// alike (the /revenue card payments line, cardSales, counts it as money).
const qTotalsPage = db.prepare(`
  SELECT internal, rail, COUNT(*) AS n, SUM(CAST(ROUND(${SALE_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano
  ${WINDOW_PAGE} AND (${PUBLIC_RAIL_SQL} OR rail IN ${COUNTED_RAILS_SQL}) AND rail <> 'card-prepaid' AND rail <> '${WALLET_PACK_RAIL}' GROUP BY internal, rail`);
// Exact nano-dollars to dollars at 4 decimals, half up, in integers (no float
// rounding of the total itself). Exact while |nano| < 2^53 ($9M).
function nanoToUsd4(nano) {
  const unit = NANO_PER_USD / 1e4;
  let q = Math.floor(nano / unit);
  if ((nano - q * unit) * 2 >= unit) q += 1;
  return q / 1e4;
}
const qFirstTs = db.prepare(`SELECT MIN(ts) AS ts FROM sales WHERE ${PUBLIC_RAIL_SQL}`);
// Per-slug external paid aggregation over a half-open window [since, until) —
// the bestsellers tool's data feed. COUNT(DISTINCT payer) skips NULLs, so
// `buyers` counts only attributable settlements (EVM exposes the signed payer;
// SVM/Stellar rows carry none and count toward sales but never buyers). No
// LIMIT: the row count is bounded by the catalog size, and the ranking lens
// (buyers vs sales vs revenue) is the caller's choice, not the query's.
const qExtSlugWindow = db.prepare(`
  SELECT slug, COUNT(*) AS sales, SUM(${SALE_AMOUNT_SQL}) AS revenue,
         COUNT(DISTINCT payer) AS buyers, MIN(ts) AS first_ts, MAX(ts) AS last_ts
  FROM sales WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts < ?
  GROUP BY slug`);

// Payer-scoped view (the /api/my-usage tool). Money rails only — PoW rows
// carry no payer, so they can never appear in a wallet-keyed report anyway.
// A buyer's own rows on a private rail (src/paid-rails.js) are in its history
// at what the buyer PAID (the gross, BUYER_AMOUNT_SQL): the net booked beside
// it is ours, and the difference is never shown.
const qPayerReceiptsTotal = db.prepare(
  "SELECT COUNT(*) AS n FROM sales /* buyer-view */ WHERE payer = ? AND internal = 0 AND ts >= ? AND ts <= ?"
);
const qPayerReceipts = db.prepare(`
  SELECT ts, slug, ${BUYER_AMOUNT_SQL} AS price_usd, quote_usd, rail, network, wire, tx, response_sha256, attest_uid
    FROM sales /* buyer-view */
   WHERE payer = ? AND internal = 0 AND ts >= ? AND ts <= ?
   ORDER BY ts DESC
   LIMIT ?`);
// One tool's sales to one wallet in a window, with the path each arrived on
// (read only by the interrupted-run sweep, src/mcp-tasks.js).
const qPayerToolSales = db.prepare(`
  SELECT ts, ${BUYER_AMOUNT_SQL} AS price_usd, network, tx, via, run_key
    FROM sales /* buyer-view */
   WHERE payer = ? AND slug = ? AND internal = 0 AND ts >= ? AND ts <= ?
   ORDER BY ts ASC
   LIMIT ?`);
// The sales booked for one run (its key), and one tool's outside sales in a
// window by any wallet (read only by the same sweep).
const qRunSales = db.prepare(`
  SELECT ts, slug, ${BUYER_AMOUNT_SQL} AS price_usd, network, tx, payer, internal, via, run_key
    FROM sales /* buyer-view */
   WHERE run_key = ?
   ORDER BY ts ASC
   LIMIT ?`);
const qToolSalesInWindow = db.prepare(`
  SELECT ts, run_key
    FROM sales /* buyer-view */
   WHERE slug = ? AND internal = 0 AND ts >= ? AND ts <= ?
   ORDER BY ts ASC
   LIMIT ?`);
const qPayerTotals = db.prepare(`
  SELECT COUNT(*) AS n, SUM(${BUYER_AMOUNT_SQL}) AS usd, MIN(ts) AS first_ts, MAX(ts) AS last_ts
  FROM sales /* buyer-view */ WHERE payer = ? AND rail IN ${BUYER_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?`);
const qPayerBySlug = db.prepare(`
  SELECT slug, COUNT(*) AS n, SUM(${BUYER_AMOUNT_SQL}) AS usd, MAX(ts) AS last_ts
  FROM sales /* buyer-view */ WHERE payer = ? AND rail IN ${BUYER_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?
  GROUP BY slug ORDER BY n DESC, usd DESC LIMIT 50`);
const qPayerAnySale = db.prepare(`SELECT 1 AS hit FROM sales WHERE payer = ? AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} LIMIT 1`);
const qPayerPaidUsd = db.prepare(`SELECT SUM(price_usd) AS usd FROM sales WHERE payer = ? AND internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL}`);
/** What this payer's outside paid sales come to, at any time, in dollars (the
 *  headroom of its runs on short-lived payments, src/paid-record.js; the
 *  caller keeps the answer a short time). Database mode: the mirror. */
export function payerPaidUsd(payer) {
  const p = normalizePayerAddress(payer);
  if (!p) return 0;
  return Number(qPayerPaidUsd.get(p)?.usd) || 0;
}
/** True when this payer has any paid sale on the books, at any time (the
 *  first-call allowance's "not new" test, src/first-call-allowance.js).
 *  Database mode: the mirror, at most REFRESH_MS behind another container. */
export function payerHasPaidSale(payer) {
  const p = normalizePayerAddress(payer);
  if (!p) return false;
  return Boolean(qPayerAnySale.get(p));
}
const qPayerFirstSale = db.prepare(`SELECT MIN(ts) AS ts FROM sales WHERE payer = ? AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL}`);
/** When this payer's first paid sale on the books was (ms), or null for none.
 *  The request board reads it to tell a wallet with a paying history from one
 *  made for the job (src/request-board.js noteRouterBuy). Database mode: the mirror. */
export function payerFirstPaidAt(payer) {
  const p = normalizePayerAddress(payer);
  if (!p) return null;
  const ts = Number(qPayerFirstSale.get(p)?.ts);
  return Number.isFinite(ts) && ts > 0 ? ts : null;
}
// Distinct UTC days on which a payer has an outside paid sale since `sinceMs`
// (the returning-wallet price's bar, src/returning-wallet.js). One seek on
// idx_sales_payer over that payer's rows in the window; INDEXED BY pins it
// (the table carries no ANALYZE statistics). The caller caches the answer.
// A day counts only when that day's sales sum to at least the caller's floor
// (in whole micro-dollars, so a float sum of many small prices meets a floor
// it reaches exactly); a floor of 0 counts every paid day.
const qPayerPaidDays = db.prepare(`
  SELECT COUNT(*) AS d FROM (
    SELECT CAST(ts / 86400000 AS INTEGER) AS day
      FROM sales INDEXED BY idx_sales_payer
     WHERE payer = ? AND ts >= ? AND internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL}
     GROUP BY day
    HAVING ROUND(SUM(price_usd) * 1000000) >= ?)`);
/** Distinct paid UTC days of a payer since `sinceMs` on which it spent at least
 *  `minDayUsd` (0 for an unreadable address). Database mode: the mirror. */
export function payerPaidDays(payer, sinceMs, minDayUsd = 0) {
  const p = normalizePayerAddress(payer);
  if (!p) return 0;
  const floor = Number(minDayUsd);
  const floorMicro = Number.isFinite(floor) && floor > 0 ? Math.round(floor * 1e6) : 0;
  return Number(qPayerPaidDays.get(p, Number(sinceMs) || 0, floorMicro)?.d) || 0;
}
// The return rate of outside payers over a window, for the operator view: how
// many wallets paid on one day only, on two, and on `minPaidDays` or more.
// Read a page at a time (one row per payer and day), our own wallets left out.
const qPayerDaysPage = db.prepare(`
  SELECT DISTINCT payer, CAST(ts / 86400000 AS INTEGER) AS day
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND payer IS NOT NULL`);
function* externalReturnRateSteps({ days = 60, minPaidDays = 3, now = Date.now() } = {}) {
  const since = now - days * 86_400_000;
  const byPayer = new Map();
  yield* windowPages(since, (a, b) => {
    for (const r of qPayerDaysPage.all(a, b, since)) {
      if (BURNERS.has(r.payer) || BURNERS.has(String(r.payer).toLowerCase())) continue;
      let set = byPayer.get(r.payer);
      if (!set) { set = new Set(); byPayer.set(r.payer, set); }
      set.add(r.day);
    }
  });
  let one = 0, two = 0, more = 0, qualifying = 0;
  for (const set of byPayer.values()) {
    if (set.size === 1) one++; else if (set.size === 2) two++; else more++;
    if (set.size >= minPaidDays) qualifying++;
  }
  const payers = byPayer.size;
  return { windowDays: days, minPaidDays, payers, paidOneDayOnly: one, paidTwoDays: two, paidThreeOrMoreDays: more, paidAgainOnAnotherDay: two + more, returnRate: payers ? Math.round(((two + more) / payers) * 1000) / 1000 : null, qualifying };
}
/** The outside payers' return rate over `days`, spread over event-loop turns. */
export function externalReturnRateAsync({ days = 60, minPaidDays = 3, now = Date.now() } = {}) { return runStepsAsync(externalReturnRateSteps({ days, minPaidDays, now })); }
/** The same, in one turn (tests and small ledgers). */
export function externalReturnRate({ days = 60, minPaidDays = 3, now = Date.now() } = {}) { return runSteps(externalReturnRateSteps({ days, minPaidDays, now })); }

// Steady outside buyers (operator only, never public): outside wallets that
// paid on at least `minDays` distinct UTC days in EACH of the last `weeks`
// seven-day windows, counted over every rail together and per rail (the
// settlement network, or the wire for a sale with none). Our own wallets are
// left out by address as well as by the internal mark. Read a page at a time
// (one row per payer, day and network), like the return rate above. `byRoute`
// lists the routes the wallets steady in all paid in the window: per slug, how
// many of them paid it and their paid calls (counts only, never an address).
const qPayerDayNetworkPage = db.prepare(`
  SELECT DISTINCT payer, CAST(ts / 86400000 AS INTEGER) AS day, CAST((? - ts) / 604800000 AS INTEGER) AS week, network, rail
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND payer IS NOT NULL AND ts <= ?`);
// A rail's key: the friendly chain name (every Solana network reads solana,
// every Stellar network stellar), else the network as recorded.
// The same window's paid calls per payer and route, for `byRoute`: the
// routes the steady wallets paid (counts only, never an address).
const qPayerSlugPage = db.prepare(`
  SELECT payer, slug, COUNT(*) AS calls
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND payer IS NOT NULL AND ts <= ?
  GROUP BY payer, slug`);
const steadyRailKey = (network) => { const c = String(canonRail(network)); return /^solana:/i.test(c) ? "solana" : /^stellar:/i.test(c) ? "stellar" : /^algorand:/i.test(c) ? "algorand" : c; };
function* steadyExternalPayersSteps({ weeks = 2, minDays = 2, now = Date.now() } = {}) {
  const w = Math.max(1, Math.min(8, Math.floor(Number(weeks) || 2)));
  const need = Math.max(1, Math.min(7, Math.floor(Number(minDays) || 2)));
  const since = now - w * 7 * 86_400_000;
  // payer -> rail key ("all" or a rail) -> week index (0 = the latest) -> days
  const seen = new Map();
  const note = (payer, key, week, day) => {
    let byKey = seen.get(payer);
    if (!byKey) seen.set(payer, (byKey = new Map()));
    let weeksOf = byKey.get(key);
    if (!weeksOf) byKey.set(key, (weeksOf = Array.from({ length: w }, () => new Set())));
    weeksOf[week].add(day);
  };
  // payer -> slug -> paid calls in the window
  const routesOf = new Map();
  yield* windowPages(since, (a, b) => {
    // Each sale is placed in its week by its own time (week 0 ends now).
    for (const r of qPayerDayNetworkPage.all(now, a, b, since, now)) {
      if (BURNERS.has(r.payer) || BURNERS.has(String(r.payer).toLowerCase())) continue;
      const k = Math.max(0, Math.min(w - 1, Number(r.week)));
      note(r.payer, "all", k, r.day);
      note(r.payer, steadyRailKey(r.network || r.rail), k, r.day);
    }
    for (const r of qPayerSlugPage.all(a, b, since, now)) {
      if (BURNERS.has(r.payer) || BURNERS.has(String(r.payer).toLowerCase())) continue;
      let slugs = routesOf.get(r.payer);
      if (!slugs) routesOf.set(r.payer, (slugs = new Map()));
      slugs.set(r.slug, (slugs.get(r.slug) || 0) + Number(r.calls || 0));
    }
  });
  let steady = 0;
  const byRail = {};
  // slug -> { steadyPayers, calls }, over the wallets steady in all only
  const routes = new Map();
  for (const [payer, byKey] of seen) {
    for (const [key, weeksOf] of byKey) {
      if (!weeksOf.every((days) => days.size >= need)) continue;
      if (key === "all") {
        steady++;
        for (const [slug, calls] of routesOf.get(payer) || []) {
          const row = routes.get(slug) || { slug, steadyPayers: 0, calls: 0 };
          row.steadyPayers++;
          row.calls += calls;
          routes.set(slug, row);
        }
      } else byRail[key] = (byRail[key] || 0) + 1;
    }
  }
  // Most wallets first, then most calls, then the slug: a stable order.
  const byRoute = [...routes.values()].sort((x, y) => y.steadyPayers - x.steadyPayers || y.calls - x.calls || (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
  return { weeks: w, minDaysPerWeek: need, windowEnd: new Date(now).toISOString(), steadyPayers: steady, byRail: Object.fromEntries(Object.entries(byRail).sort(([a], [b]) => (a < b ? -1 : 1))), byRoute, payersSeen: seen.size };
}
// The slugs scripts/refresh-protected-tools.js lists, by the private setting's
// `stable` rule (src/wallet-labels.js; unset: none). Operator only, names only.
const qProtectedPage = db.prepare(`
  SELECT DISTINCT payer, slug, CAST(ts / 86400000 AS INTEGER) AS day
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND payer IS NOT NULL AND ts <= ?`);
function* protectedSlugsSteps({ now = Date.now(), settings = walletLabelRules() } = {}) {
  if (!settings.stable) return [];
  const since = now - settings.stable.days * 86_400_000;
  const days = new Map(); // payer|slug -> Set(day)
  yield* windowPages(since, (a, b) => {
    for (const r of qProtectedPage.all(a, b, since, now)) {
      if (BURNERS.has(r.payer) || BURNERS.has(String(r.payer).toLowerCase())) continue;
      const k = `${r.payer}|${r.slug}`;
      const s = days.get(k);
      if (s) s.add(r.day); else days.set(k, new Set([r.day]));
    }
  });
  const slugs = new Set();
  for (const [k, s] of days) if (s.size >= settings.stable.minDays) slugs.add(k.slice(k.indexOf("|") + 1));
  return [...slugs].sort();
}
/** The slugs above, spread over event-loop turns. */
export function protectedSlugsAsync(opts = {}) { return runStepsAsync(protectedSlugsSteps(opts)); }

/** Outside wallets that paid on `minDays`+ distinct days in each of the last
 *  `weeks` weeks, in all and by rail (operator only), spread over turns. */
export function steadyExternalPayersAsync(opts = {}) { return runStepsAsync(steadyExternalPayersSteps(opts)); }
/** The same, in one turn (tests and small ledgers). */
export function steadyExternalPayers(opts = {}) { return runSteps(steadyExternalPayersSteps(opts)); }

// Returning grant holders (the first-call allowance's operator figure): for
// each (payer, grant time) pair, the first outside paid sale strictly after
// the grant. One query per chunk of pairs, never one per wallet. Each pair is
// one correlated seek on idx_sales_payer (payer = ? AND ts > ?) that stops at
// the first paying row, so a chunk costs (pairs x log rows) whatever a payer
// bought later. INDEXED BY pins the index: the sales table carries no ANALYZE
// statistics (the file and the database mode's in-memory mirror alike), and
// without them the planner drives a plain join from idx_sales_ext_ts and
// rescans the pair list once per outside sale, which held the loop for minutes
// on a large ledger (scripts/test-first-call-allowance-returned.js pins the
// plan). MIN over the pairs folds a payer listed twice; a NULL is no sale and
// is dropped by the caller.
const qFirstPaidAfter = db.prepare(`
  WITH g(payer, gts) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
  SELECT payer, MIN(first_ts) AS first_ts FROM (
    SELECT g.payer AS payer,
           (SELECT s.ts FROM sales s INDEXED BY idx_sales_payer
             WHERE s.payer = g.payer AND s.ts > g.gts AND s.internal = 0 AND s.rail IN ${PAYING_RAILS_SQL}
             ORDER BY s.ts LIMIT 1) AS first_ts
      FROM g)
   GROUP BY payer`);
/** EXPLAIN QUERY PLAN details of the returning-payers read (tests pin the index). */
export function firstPaidAfterPlan() { return db.prepare(`EXPLAIN QUERY PLAN ${qFirstPaidAfter.source}`).all("[]").map((r) => r.detail); }
export const FIRST_PAID_AFTER_CHUNK = 500;
function* firstPaidSaleAfterSteps(grants, chunk) {
  const pairs = [];
  for (const g of Array.isArray(grants) ? grants : []) {
    const p = normalizePayerAddress(g?.payer);
    const t = Number(g?.grantedAtMs);
    if (p && Number.isFinite(t)) pairs.push([p, t]);
  }
  const out = new Map();
  const size = Math.max(1, Math.min(FIRST_PAID_AFTER_CHUNK, Number(chunk) || FIRST_PAID_AFTER_CHUNK));
  for (let i = 0; i < pairs.length; i += size) {
    for (const r of qFirstPaidAfter.all(JSON.stringify(pairs.slice(i, i + size)))) if (r.first_ts != null) out.set(r.payer, Number(r.first_ts));
    yield;
  }
  return out;
}
/** Map of payer to the ts of its first outside paid sale after its grant
 *  time, for `grants` = [{ payer, grantedAtMs }]. Payers are normalized as the
 *  ledger stores them (EVM lowercased, other chains case-exact). Chunked, and
 *  spread over event-loop turns like the summaries. Database mode: the mirror. */
export function firstPaidSaleAfterAsync(grants, { chunk = FIRST_PAID_AFTER_CHUNK } = {}) {
  return runStepsAsync(firstPaidSaleAfterSteps(grants, chunk));
}
const qPayerByNetwork = db.prepare(`
  SELECT network, COUNT(*) AS n, SUM(${BUYER_AMOUNT_SQL}) AS usd
  FROM sales /* buyer-view */ WHERE payer = ? AND rail IN ${BUYER_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?
  GROUP BY network`);
// External settlements and distinct external buyers per settlement network,
// for the per-rail host entry on the chain marketplace pages (2026-08-28).
// Same PAYING_RAILS / internal=0 line the summary draws; CAIP-2 ids collapse
// to the friendly rail key like everywhere else.
//
// A DISTINCT COUNT CANNOT BE SUMMED, and this grouped by the RAW network while
// the answer is keyed by the CANONICAL rail. The same chain is recorded under
// two spellings - "base" and "eip155:8453", "celo" and "eip155:42220" (the
// reason canonRail exists at all: the MPP board once rendered Celo as two
// rows) - so a wallet that paid under both spellings of ONE rail arrived as
// two grouped rows and `buyers` added them. Reproduced 2026-09-22: one wallet,
// one rail, two spellings, and the /base host card reports 2 distinct buyers
// against a true 1. Exactly the shape we decline to publish about anybody
// else: a third-party index summed a per-resource unique-payer metric across
// our resources and reported 701 payers against our real 158, and
// foldBazaarQuality folds payers with MAX for this reason, with the reason
// written beside it.
//
// So the payers are counted, never added: one row per (rail, payer) and a set
// per canonical rail. Row count is bounded by buyers x rails, and NULL payers
// (SVM/Stellar rows carry none) are skipped exactly as COUNT(DISTINCT) did -
// they still count toward settlements, never toward buyers.
const qExternalByNetworkPage = db.prepare(`
  SELECT network, COUNT(*) AS n
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL}
  GROUP BY network`);
const qExternalByNetworkPayersPage = db.prepare(`
  SELECT DISTINCT network, payer
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND payer IS NOT NULL`);
// The outside payers that spent the most over a window, for the top-buyer
// failure alarm (src/top-buyer-failures.js): money rails only, external rows
// only, and every wallet of ours left out again by address (BURNERS: the
// canary and burner wallets and the spending wallets the router buys with),
// so a row recorded before a wallet joined the set never ranks. Exact
// nano-dollar sums, read a page at a time. [{ payer, usd }], highest first,
// ties by address; at most `limit`.
const qTopPayersPage = db.prepare(`
  SELECT payer, SUM(CAST(ROUND(price_usd * ${NANO_PER_USD}) AS INTEGER)) AS nano
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND payer IS NOT NULL
  GROUP BY payer`);
function* topExternalPayersSteps({ days = 7, limit = 10, now = Date.now() } = {}) {
  const since = now - days * 86_400_000;
  const nano = new Map();
  yield* windowPages(since, (a, b) => {
    for (const r of qTopPayersPage.all(a, b, since)) nano.set(r.payer, (nano.get(r.payer) || 0) + (Number(r.nano) || 0));
  });
  return [...nano]
    .filter(([p, n]) => n > 0 && !BURNERS.has(p) && !BURNERS.has(String(p).toLowerCase()))
    .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
    .slice(0, Math.max(0, limit))
    .map(([payer, n]) => ({ payer, usd: n / NANO_PER_USD }));
}
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
/** topExternalPayers, spread over event-loop turns on elapsed time (same answer). */
export function topExternalPayersAsync({ days = 7, limit = 10, now = Date.now() } = {}) { return runStepsAsync(topExternalPayersSteps({ days, limit, now })); }

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function externalByNetwork({ days = 30 } = {}) { return runSteps(externalByNetworkSteps({ days })); }
/** externalByNetwork, spread over event-loop turns on elapsed time (same answer). */
export function externalByNetworkAsync({ days = 30 } = {}) { return runStepsAsync(externalByNetworkSteps({ days })); }
function* externalByNetworkSteps({ days = 30 } = {}) {
  const since = Date.now() - days * 86_400_000;
  const byNetwork = new Map();
  const payersByRail = new Map();
  yield* windowPages(since, (a, b) => {
    for (const r of qExternalByNetworkPage.all(a, b, since)) byNetwork.set(r.network, (byNetwork.get(r.network) || 0) + r.n);
    for (const r of qExternalByNetworkPayersPage.all(a, b, since)) {
      const key = canonRail(r.network);
      let set = payersByRail.get(key);
      if (!set) payersByRail.set(key, (set = new Set()));
      set.add(r.payer);
    }
  });
  const out = {};
  const row = (key) => out[key] || (out[key] = { settlements: 0, buyers: 0 });
  for (const network of [...byNetwork.keys()].sort(groupOrder)) row(canonRail(network)).settlements += byNetwork.get(network);
  for (const [key, set] of payersByRail) row(key).buyers = set.size;
  return out;
}
const qPayerRecent = db.prepare(`
  SELECT ts, slug, ${BUYER_AMOUNT_SQL} AS price_usd, network, tx
  FROM sales /* buyer-view */ WHERE payer = ? AND rail IN ${BUYER_RAILS_SQL} AND ${ONCE_SQL}
  ORDER BY ts DESC LIMIT ?`);

/**
 * One wallet's own purchase history — ONLY ever called with a payer address
 * the payment middleware verified (payment = identity, same model as the
 * memory tools). No internal/external filter: a wallet always sees all of
 * its own rows.
 */
/** External settlements of specific slugs in a window, with the settle tx.
 *  Read-only, for the refund backfill: the charged-failure detector only mints
 *  a debt on a NON-200, and the packs that shipped broken all answered 200 with
 *  an empty envelope, so this is the only record of who was charged. Internal
 *  rows (our own canaries and burners) are excluded by the ledger's own
 *  classification - refunding ourselves would just burn gas. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function externalSalesForSlugs(slugs, sinceMs, untilMs) {
  const list = (Array.isArray(slugs) ? slugs : []).filter((s) => typeof s === "string" && s);
  if (!list.length) return [];
  const holes = list.map(() => "?").join(",");
  try {
    return db.prepare(
      `SELECT ts, slug, price_usd AS priceUsd, network, payer, tx, rail, buyer_country AS buyerCountry, buyer_region AS buyerRegion, credits_key AS creditsKey, tax_status AS taxStatus
         FROM sales
        WHERE internal = 0 AND ${PUBLIC_RAIL_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts < ? AND slug IN (${holes})
        ORDER BY ts ASC`
    ).all(Number(sinceMs) || 0, Number(untilMs) || Date.now(), ...list);
  } catch { return []; }
}

/**
 * Prepaid credits by US state and calendar year (UTC), from the key's billing
 * address: packs sold (dollars and count) and the calls paid from them, the two
 * figures a state's sales tax threshold counts. A pack is counted however it
 * was paid: by card (card-prepaid) or from a wallet (wallet-prepaid). Private,
 * like the reader below.
 */
export function creditsSalesByState() {
  try {
    return db.prepare(
      `SELECT strftime('%Y', ts / 1000, 'unixepoch') AS year, substr(buyer_region, 4) AS state,
              SUM(rail IN ('card-prepaid', '${WALLET_PACK_RAIL}')) AS packs, ROUND(SUM(CASE WHEN rail IN ('card-prepaid', '${WALLET_PACK_RAIL}') THEN price_usd ELSE 0 END), 2) AS packsUsd,
              SUM(rail = 'credits') AS calls, ROUND(SUM(CASE WHEN rail = 'credits' THEN price_usd ELSE 0 END), 4) AS callsUsd
         FROM sales
        WHERE internal = 0 AND rail IN ('card-prepaid', 'credits', '${WALLET_PACK_RAIL}') AND ${ONCE_SQL} AND buyer_region LIKE 'US-%'
        GROUP BY year, state ORDER BY year DESC, state`
    ).all();
  } catch { return []; }
}

/**
 * External card, wallet and credits sales whose buyer country is one of `countries`,
 * in [sinceMs, untilMs), oldest first: the operator's VAT report
 * (src/vat-report.js). Private: no public reader selects the location.
 */
export function salesForBuyerCountries(countries, sinceMs, untilMs) {
  const list = (Array.isArray(countries) ? countries : []).filter((c) => typeof c === "string" && /^[A-Z]{2}$/.test(c));
  if (!list.length) return [];
  const holes = list.map(() => "?").join(",");
  try {
    return db.prepare(
      `SELECT ts, slug, price_usd AS priceUsd, rail, buyer_country AS buyerCountry, tax_status AS taxStatus
         FROM sales
        WHERE internal = 0 AND rail IN ('card', 'usdc', 'credits') AND ${ONCE_SQL} AND ts >= ? AND ts < ? AND buyer_country IN (${holes})
        ORDER BY ts ASC`
    ).all(Number(sinceMs) || 0, Number(untilMs) || Date.now(), ...list);
  } catch { return []; }
}

/**
 * One payer's settled calls as ACCOUNTING ROWS, newest first.
 *
 * payerUsage answers "how much have I spent" for a person reading a report.
 * This answers "what do I post to the general ledger", which is a different
 * shape: one row per settled payment, each carrying what was bought, the amount
 * actually settled, the counterparty, and the independent evidence - the
 * settlement transaction, the sha256 of the bytes delivered, and the EAS
 * attestation UID where one was written. Those three are what makes a row
 * auditable by someone who does not trust us, which is the whole point of
 * handing it to a finance system.
 *
 * Identity-bound by the caller, never by a parameter: the route derives the
 * payer from the signed authorization, so this can only ever return the
 * caller's OWN rows. A global feed of who paid whom is the customer list we
 * refuse to publish anywhere else, and an ERP does not want one anyway - it
 * wants its own payables.
 *
 * Internal rows (our canaries, volume runs) are excluded: they are not
 * anybody's purchases.
 */
/**
 * Record one buyer's verdict on one call they paid for.
 *
 * THE CALLER MUST HAVE ALREADY PROVEN OWNERSHIP. This function trusts `payer`
 * because its only call site derives it from the signed EIP-3009 authorization
 * and compares it against the sale's own recorded payer - the same check the
 * attest tool makes, for the same reason. Nothing here re-verifies that, and a
 * second call site that skipped it would be a way to write reviews as somebody
 * else.
 *
 * TWO VERDICTS, NOT FIVE STARS. A scale invites an average, an average invites
 * a ranking, and a ranking built on a handful of self-selected reviews is a
 * number that looks like a measurement and is not one. "It delivered" or "it
 * did not" is what a buyer actually knows, and it is the only thing we would
 * be willing to publish about someone else.
 *
 * Database mode: returns a Promise of the row (null when the write failed),
 * one row per tx in Postgres (INSERT ... ON CONFLICT (tx) DO UPDATE).
 */
export function recordSaleFeedback({ tx, saleId, slug, payer, verdict, reason }) {
  const v = verdict === "good" || verdict === "bad" ? verdict : null;
  if (!tx || !saleId || !slug || !payer || !v) return USE_PG ? Promise.resolve(null) : null;
  const row = {
    tx: String(tx), saleId: Number(saleId), slug: String(slug),
    payer: String(payer).toLowerCase(), verdict: v,
    // Bounded: a buyer's words, stored and later shown, so they can never be
    // an unbounded span in anything that renders them.
    // U+0000 is stripped: Postgres refuses it in text.
    reason: reason == null ? null : noNul(String(reason)).slice(0, 1000),
    ts: Date.now(),
  };
  for (const k of ["tx", "slug", "payer"]) row[k] = noNul(row[k]);
  if (USE_PG) {
    return pgWrite("record-feedback", async () => {
      const r = await stateQuery(
        `INSERT INTO ${T("sale_feedback")} (tx, sale_id, slug, payer, verdict, reason, ts) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tx) DO UPDATE SET verdict = EXCLUDED.verdict, reason = EXCLUDED.reason, ts = EXCLUDED.ts, updated_at = ${PG_NOW_MS}
         RETURNING *`,
        [row.tx, row.saleId, row.slug, row.payer, row.verdict, row.reason, row.ts]);
      applyFeedback(r.rows[0]);
      writeThrough(fileFeedback, feedbackRowOf(r.rows[0]));
      return row;
    }, null, () => { deadLetter.add("feedback", row); });
  }
  upsertFeedback.run(row.tx, row.saleId, row.slug, row.payer, row.verdict, row.reason, row.ts);
  return row;
}

/** This buyer's own verdict on one tx, or null. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function feedbackForTx(tx) {
  const r = selectFeedbackByTx.get(String(tx || ""));
  return r ? { tx: r.tx, slug: r.slug, verdict: r.verdict, reason: r.reason, at: new Date(r.ts).toISOString() } : null;
}

/**
 * Per-tool counts. COUNTS ONLY - never the payer, never the reason text.
 * A verdict written by one of our own wallets is not counted (OWN_FEEDBACK_PAYERS).
 *
 * A roster of who said what about which tool is a customer list with opinions
 * attached, and the same rule that keeps buyer addresses off every other
 * surface applies here.
 */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function feedbackByTool({ days = 90 } = {}) {
  const since = Date.now() - Math.max(1, days) * 86_400_000;
  return selectFeedbackTally.all(since, ...OWN_FEEDBACK_PAYERS).map((r) => ({
    slug: r.slug, good: r.good, bad: r.bad, total: r.good + r.bad,
    raters: r.raters,
  }));
}

/**
 * Operator view: the bad verdicts, with the buyer's words and the digest of the
 * bytes they were served, newest first.
 *
 * The words live here and NOWHERE public. A complaint that nobody reads is the
 * failure mode this whole table exists to avoid (a buyer's fault report once sat
 * unread for eleven days on the wish board), so the log line at write time and
 * this list are the two places a person actually finds them.
 */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function badFeedback({ days = 30, limit = 50 } = {}) {
  const since = Date.now() - Math.max(1, days) * 86_400_000;
  return selectBadFeedback.all(since, Math.max(1, Math.min(500, Number(limit) || 50))).map((r) => ({
    at: new Date(r.ts).toISOString(), item: r.slug, reason: r.reason,
    settlementTx: r.tx, responseSha256: r.response_sha256 || null,
  }));
}

/** Sales of `slug` to `payer` between two times (ms), oldest first, at most
 *  `limit`: [{ ts, priceUsd, network, tx, via }]. Database mode reads the
 *  in-memory mirror, as payerReceipts does. */
export function payerSalesOfTool(payer, slug, { fromMs, toMs, limit = 5 } = {}) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  return qPayerToolSales.all(payer, slug, fromMs, toMs, Math.min(Math.max(limit, 1), 50)).map((r) => ({
    ts: r.ts, priceUsd: Number(r.price_usd) || null, network: r.network || null, tx: r.tx || null, via: r.via || null, runKey: r.run_key || null,
  }));
}
/** The sales booked under one run key, oldest first, at most `limit`:
 *  [{ ts, slug, priceUsd, network, tx, payer, internal, via, runKey }]; null
 *  for a value that is not a run key. Database mode reads the mirror. */
export function salesOfRun(runKey, { limit = 5 } = {}) {
  const k = cleanRunKey(runKey);
  if (!k) return null;
  return qRunSales.all(k, Math.min(Math.max(limit, 1), 50)).map((r) => ({
    ts: r.ts, slug: r.slug, priceUsd: Number(r.price_usd) || null, network: r.network || null, tx: r.tx || null,
    payer: r.payer || null, internal: !!r.internal, via: r.via || null, runKey: r.run_key || null,
  }));
}
/** One tool's outside sales between two times (ms), by any wallet, oldest
 *  first, at most `limit`: [{ ts, runKey }]. Database mode reads the mirror. */
export function toolSalesInWindow(slug, { fromMs, toMs, limit = 20 } = {}) {
  if (typeof slug !== "string" || !slug || !Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  return qToolSalesInWindow.all(slug, fromMs, toMs, Math.min(Math.max(limit, 1), 50)).map((r) => ({ ts: r.ts, runKey: r.run_key || null }));
}

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function payerReceipts(payer, { from = null, to = null, limit = 500 } = {}) {
  const lo = from ? Date.parse(from) : Date.now() - 90 * 86_400_000;
  const hi = to ? Date.parse(to) : Date.now();
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { error: "unparseable from/to" };
  const cap = Math.min(Math.max(limit, 1), 5000);
  const rows = qPayerReceipts.all(payer, lo, hi, cap);
  // UNCAPPED, deliberately. `returned` is this page; `total` is the window. A
  // count-named field holding the length of a LIMITed result is how a capped
  // query once got published as a business figure, and for an accounting
  // consumer it is worse than useless: it would under-report payables and the
  // reader would have no way to know.
  const total = qPayerReceiptsTotal.get(payer, lo, hi)?.n || 0;
  return {
    wallet: payer,
    from: new Date(lo).toISOString(),
    to: new Date(hi).toISOString(),
    returned: rows.length,
    total,
    // Stated so a consumer never mistakes a page for the period.
    truncated: rows.length < total,
    currency: "USD",
    rows: rows.map((r) => ({
      settledAt: new Date(r.ts).toISOString(),
      item: r.slug,
      // What was actually charged. On a metered call quotedUsd is the ceiling
      // that was authorized and amountUsd is what settled under it - both are
      // kept because the difference is the thing a buyer reconciles.
      amountUsd: +Number(r.price_usd || 0).toFixed(6),
      quotedUsd: r.quote_usd == null ? null : +Number(r.quote_usd).toFixed(6),
      rail: r.rail,
      network: r.network || null,
      wire: r.wire || null,
      // Evidence, all independently checkable without asking us.
      settlementTx: r.tx || null,
      responseSha256: r.response_sha256 || null,
      attestationUid: r.attest_uid || null,
    })),
  };
}

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function payerUsage(payer, { days = 30, limit = 50 } = {}) {
  const since = Date.now() - days * 86_400_000;
  const t = qPayerTotals.get(payer, since);
  return {
    wallet: payer,
    days,
    persistent: salesPersistent,
    totals: {
      calls: t?.n || 0,
      paidUsd: +(t?.usd || 0).toFixed(4),
      firstAt: t?.first_ts ? new Date(t.first_ts).toISOString() : null,
      lastAt: t?.last_ts ? new Date(t.last_ts).toISOString() : null,
    },
    byNetwork: Object.fromEntries(
      qPayerByNetwork.all(payer, since).map((r) => [r.network || "unknown", { calls: r.n, usd: +(r.usd || 0).toFixed(4) }])
    ),
    bySlug: qPayerBySlug.all(payer, since).map((r) => ({
      slug: r.slug, calls: r.n, usd: +(r.usd || 0).toFixed(4), lastAt: new Date(r.last_ts).toISOString(),
    })),
    recent: qPayerRecent.all(payer, limit).map((r) => ({
      at: new Date(r.ts).toISOString(), slug: r.slug, priceUsd: r.price_usd, network: r.network, tx: r.tx,
    })),
    note: "Rows are recorded at settle time and every USDC row keeps its settle tx, so this report is independently verifiable on-chain. The call that paid for this report will appear in the next one.",
  };
}

// The audit report (src/tools/audit-report-kit.js): one wallet's own paid
// calls over a window, oldest first, a page at a time by (ts, id), plus the
// window's totals by tool and by UTC day. Like payerUsage, every row the
// wallet paid for (its own history, whichever way the call was classified),
// on the buyer's rails at what the buyer paid (BUYER_AMOUNT_SQL).
const qAuditPage = db.prepare(`
  SELECT id, ts, slug, ${BUYER_AMOUNT_SQL} AS price_usd, quote_usd, rail, network, wire, tx, response_sha256
    FROM sales /* buyer-view */
   WHERE payer = ? AND rail IN ${BUYER_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts <= ? AND (ts > ? OR (ts = ? AND id > ?))
   ORDER BY ts, id
   LIMIT ?`);
const qAuditTotals = db.prepare(`
  SELECT COUNT(*) AS n, SUM(CAST(ROUND(${BUYER_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano, MIN(ts) AS first_ts, MAX(ts) AS last_ts
    FROM sales /* buyer-view */ WHERE payer = ? AND rail IN ${BUYER_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts <= ?`);
const qAuditBySlug = db.prepare(`
  SELECT slug, COUNT(*) AS n, SUM(CAST(ROUND(${BUYER_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano
    FROM sales /* buyer-view */ WHERE payer = ? AND rail IN ${BUYER_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts <= ?
   GROUP BY slug ORDER BY slug`);
const qAuditByDay = db.prepare(`
  SELECT CAST(ts / 86400000 AS INTEGER) AS day, COUNT(*) AS n, SUM(CAST(ROUND(${BUYER_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano
    FROM sales /* buyer-view */ WHERE payer = ? AND rail IN ${BUYER_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts <= ?
   GROUP BY day ORDER BY day`);
const usdOfNano = (n) => Number(((Number(n) || 0) / NANO_PER_USD).toFixed(6));

/**
 * One wallet's audit rows over [fromMs, toMs], oldest first, after the
 * position `after` ({ ts, id }, exclusive; none for the first page), at most
 * `limit`. ONLY ever called with a payer the payment middleware verified.
 * Answers { rows, matched, totals, byTool, byDay }: `matched` and the totals
 * cover the whole window, `rows` the page. Database mode: the mirror, at most
 * REFRESH_MS behind another container's writes.
 */
export function payerAuditRows(payer, { fromMs, toMs, after = null, limit = 200 } = {}) {
  const p = normalizePayerAddress(payer);
  const empty = { rows: [], matched: 0, totals: { calls: 0, paidUsd: 0, firstAt: null, lastAt: null }, byTool: [], byDay: [] };
  if (!p || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return empty;
  const aTs = Number.isFinite(after?.ts) ? after.ts : -1;
  const aId = Number.isFinite(after?.id) ? after.id : -1;
  const cap = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 200)));
  const rows = qAuditPage.all(p, fromMs, toMs, aTs, aTs, aId, cap).map((r) => {
    const priv = PRIVATE_RAILS.includes(String(r.rail));
    return {
      id: r.id,
      ts: Number(r.ts),
      slug: r.slug,
      priceUsd: Number(Number(r.price_usd || 0).toFixed(6)),
      // A private rail's quote column holds the gross, already the amount.
      quotedUsd: priv || r.quote_usd == null ? null : Number(Number(r.quote_usd).toFixed(6)),
      rail: r.rail,
      network: r.network || null,
      wire: r.wire || null,
      tx: r.tx || null,
      responseSha256: r.response_sha256 || null,
    };
  });
  const t = qAuditTotals.get(p, fromMs, toMs) || {};
  return {
    rows,
    matched: Number(t.n) || 0,
    totals: {
      calls: Number(t.n) || 0,
      paidUsd: usdOfNano(t.nano),
      firstAt: t.first_ts ? new Date(Number(t.first_ts)).toISOString() : null,
      lastAt: t.last_ts ? new Date(Number(t.last_ts)).toISOString() : null,
    },
    byTool: qAuditBySlug.all(p, fromMs, toMs).map((r) => ({ slug: r.slug, calls: Number(r.n) || 0, usd: usdOfNano(r.nano) })),
    byDay: qAuditByDay.all(p, fromMs, toMs).map((r) => ({ day: new Date(Number(r.day) * 86_400_000).toISOString().slice(0, 10), calls: Number(r.n) || 0, usd: usdOfNano(r.nano) })),
  };
}

/**
 * Public demand widget on /index — external tools ranked by DISTINCT verified
 * buyers over `days`. Breadth of demand, not revenue: the tools the most
 * independent wallets reach for. Canary/burner traffic excluded (internal=0).
 */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function topByBuyers({ days = 30, limit = 8 } = {}) {
  const since = Date.now() - days * 86_400_000;
  return qExtBuyersBySlug.all(since, limit).map((r) => ({
    slug: r.slug,
    buyers: r.buyers,
    sales: r.sales,
    revenueUsd: +(r.revenue || 0).toFixed(4),
  }));
}

/**
 * Raw rows for the bestsellers tool: every externally-paid tool's window
 * aggregate over [sinceMs, untilMs). One row per slug — sales, revenue,
 * distinct attributable buyers, first/last sale ts. Ranking, lenses, and
 * trend math live in the tool's pure compute (x402-kit computeBestsellers).
 */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
/** The x402 settled sales in [sinceMs, untilMs) as { ts, payer, internal }
 *  rows, each Solana settlement once (src/payer-origin.js). Operator only:
 *  /__operator/sales-by-payer-origin.json reads it and returns counts. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
let qX402Window = null;
export function x402SalesWindow(sinceMs, untilMs = Date.now()) {
  qX402Window ||= db.prepare(x402SalesSql("sales"));
  return qX402Window.all(sinceMs, untilMs);
}

let qX402SlugWindow = null;
/** The same x402 settled sales with each sale's slug (src/buyer-split.js). */
export function x402SalesSlugWindow(sinceMs, untilMs = Date.now()) {
  qX402SlugWindow ||= db.prepare(x402SalesSql("sales", () => "?", { slug: true }));
  return qX402SlugWindow.all(sinceMs, untilMs);
}

let qX402SlugPage = null;
/** The same rows, read one page of row ids at a time across event-loop turns
 *  (windowPages, as the steady buyers view reads), so a long window never
 *  holds the loop for one whole query. Rows come in id order per page. */
export function x402SalesSlugWindowAsync(sinceMs, untilMs = Date.now()) {
  qX402SlugPage ||= db.prepare(x402SalesSql("sales", () => "?", { slug: true, idRange: true }));
  return runStepsAsync((function* () {
    const out = [];
    yield* windowPages(sinceMs, (a, b) => { for (const r of qX402SlugPage.all(sinceMs, untilMs, a, b)) out.push(r); });
    return out;
  })());
}

export function externalSlugWindow(sinceMs, untilMs) {
  return qExtSlugWindow.all(sinceMs, untilMs);
}

/**
 * Per slug over [sinceMs, untilMs): external sales that recorded a response
 * digest, how many distinct digests they returned and how many distinct
 * payers bought. Counts only (no digest, no payer leaves this function); the
 * operator's identical-answer read (src/tool-failure-monitor.js) flags a
 * live-data slug whose many sales all returned one body.
 */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
let qAnswerDigests = null;
export function answerDigestWindow(sinceMs, untilMs = Date.now()) {
  qAnswerDigests ||= db.prepare(`
    SELECT slug, COUNT(*) AS sales, COUNT(DISTINCT response_sha256) AS distinctAnswers, COUNT(DISTINCT payer) AS payers
    FROM sales WHERE internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND response_sha256 IS NOT NULL AND ts >= ? AND ts < ?
    GROUP BY slug`);
  return qAnswerDigests.all(Number(sinceMs) || 0, Number(untilMs) || Date.now());
}

/** When the ledger recorded its first row (unix ms), or null when empty. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function firstRecordedTs() {
  return qFirstTs.get()?.ts ?? null;
}

/**
 * The merchant view: external paid sales by name, recent named sales,
 * repeat buyers, and honest internal/external totals. `days` bounds the
 * by-slug/by-payer aggregations (recent list is always the latest rows).
 */
// The on-chain ledger (agent402-revenue.db) records settlements scanned from
// each RAILS-listed chain. A "mpp" (evm-translated) settlement is byte-
// identical on-chain to an x402 one, so its tx hash can join against that
// scan — the wire is an HTTP-layer fact only this table knows. A
// "mpp-tempo" settlement's tx would never join here even in principle:
// Tempo is deliberately excluded from RAILS (not x402-settleable), so the
// on-chain ledger never scans it. The tx hash is the join key between the
// two databases, so the revenue chart can offer a wire filter. EVM hashes
// are hex (case-insensitive, normalized to lowercase); Solana/Stellar
// signatures are base58/base32 and case-SENSITIVE, so those are kept verbatim
// and both forms are carried.
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function mppTxHashes() {
  const out = new Set();
  for (const r of qMppTx.all()) {
    if (!r.tx) continue;
    out.add(r.tx);
    if (/^0x[0-9a-fA-F]+$/.test(r.tx)) out.add(r.tx.toLowerCase());
  }
  return out;
}

// Every MPP-wire row in a time window, for the daily reconciliation job
// (src/mpp-reconcile.js). Includes the Tempo subscription charges and the
// credits packs a wallet paid for (wire mpp-tempo-credits), which pay the
// same recipient. The payer rides along ONLY because the EVM leg's
// on-chain check needs it (from == payer); the reconciler never copies it
// into its summary. Bounded by `limit`.
const qMppWindow = db.prepare(`
  SELECT id, ts, slug, price_usd, quote_usd, rail, network, payer, tx, internal, wire
  FROM sales WHERE wire IN ('mpp', 'mpp-tempo', 'mpp-stripe', 'mpp-lightning', 'mpp-tempo-subscription', 'mpp-session', 'mpp-tempo-credits') AND ts >= ? AND ts < ?
  ORDER BY id ASC LIMIT ?`);
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function mppLedgerRows(sinceMs, untilMs = Date.now(), { limit = 50_000 } = {}) {
  try {
    return qMppWindow.all(Number(sinceMs) || 0, Number(untilMs) || Date.now(), limit).map((r) => ({
      id: r.id, ts: r.ts, slug: r.slug, priceUsd: Number(r.price_usd) || 0,
      quoteUsd: r.quote_usd == null ? null : Number(r.quote_usd), rail: r.rail, network: r.network || null,
      payer: r.payer || null, tx: r.tx || null, internal: !!r.internal, wire: r.wire || null,
    }));
  } catch { return []; }
}

/** Recent MPP-wire settlements (Authorization: Payment) with on-chain tx + payer. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function mppSales({ limit = 30, detailed = false } = {}) {
  if (!detailed) return runSteps(mppSalesPublicSteps());
  const rows = qMppRecent.all(Math.min(Math.max(1, limit | 0), 100));
  return {
    persistent: salesPersistent,
    // `returned`, not `count`: rows is capped at the requested limit, so its
    // length describes THIS PAGE and nothing else. The all-time total sits
    // beside it, from the aggregate. Naming a page size `count` is how the
    // capped figures on the public surfaces happened.
    returned: rows.length,
    count: qMppTotals.all().reduce((n, t) => n + t.n, 0),
    // No payer. This feed is public (the /revenue MPP section + /api/revenue/mpp)
    // and exists to make MPP-wire adoption verifiable, which the tx hash does on
    // its own - anyone who wants chain truth can resolve the payer from the tx.
    // Carrying the address here made this a per-call customer list on a public
    // route, which is the same thing salesSummary's contract below refuses.
    settlements: rows.map((r) => ({
      at: new Date(r.ts).toISOString(), slug: r.slug, priceUsd: r.price_usd,
      rail: r.rail, network: r.network, tx: r.tx, internal: !!r.internal,
    })),
  };
}
/** The public view of mppSales, built across event-loop turns (the same value):
 *  each of its two all-time statements reads every MPP sale, and in one turn
 *  with the figures around them they held the loop (src/server.js revenueAllTime). */
export function mppSalesAsync() { return runStepsAsync(mppSalesPublicSteps()); }
function* mppSalesPublicSteps() {
  // Dropping the payer was not enough. Each row still pairs a TOOL NAME with a
  // PRICE and a TIMESTAMP, which is a per-call purchase feed - the same thing
  // salesSummary was reduced to aggregates for, and the same thing the paid
  // bestsellers tool sells. This endpoint was missed in that pass, and it only
  // surfaced later because the leak gate had no MPP rows to look at and was
  // passing vacuously.
  //
  // The feed exists to make MPP-wire adoption VERIFIABLE, and that needs a
  // count and chain-resolvable tx hashes, not a shopping list. Unauthenticated
  // callers get exactly that; the operator view keeps the full rows.
  // All-time totals per network x internal (see qMppTotals) - never "the 30
  // newest rows", which our own volume runner now dominates.
  const totals = qMppTotals.all();
  yield;
  const rails = {};
  let count = 0, externalCount = 0, firstTs = null, lastTs = null;
  for (const t of totals) {
    const n = canonRail(t.network);
    const e = rails[n] || (rails[n] = { count: 0, external: 0, externalUsd: 0, internal: 0, lastAt: null, lastExternalAt: null, txs: [], txsInternal: false });
    e.count += t.n; count += t.n;
    if (t.internal) e.internal += t.n; else { e.external += t.n; e.externalUsd = +(e.externalUsd + Number(t.usd || 0)).toFixed(6); externalCount += t.n; if (!e.lastExternalAt || t.last_ts > Date.parse(e.lastExternalAt)) e.lastExternalAt = new Date(t.last_ts).toISOString(); }
    if (!e.lastAt || t.last_ts > Date.parse(e.lastAt)) e.lastAt = new Date(t.last_ts).toISOString();
    if (firstTs === null || t.first_ts < firstTs) firstTs = t.first_ts;
    if (lastTs === null || t.last_ts > lastTs) lastTs = t.last_ts;
  }
  // On-chain proof: OUR OWN settlements only (daily canary, Tempo volume
  // runner). An outside buyer's tx hash resolves to that buyer's wallet on
  // chain, so publishing it would publish who pays us; outside settlements
  // are counted above and never listed.
  yield;
  const own = qMppRecentOwnByNetwork.all();
  yield;
  for (const r of own) { const e = rails[canonRail(r.network)]; if (e && e.txs.length < 12) { e.txs.push(r.tx); e.txsInternal = true; } }
  return {
    persistent: salesPersistent,
    count,
    // Adoption evidence without the purchase pattern: WHEN the wire was used,
    // on WHICH rails, and the tx hashes that prove it on-chain.
    firstAt: firstTs !== null ? new Date(firstTs).toISOString() : null,
    lastAt: lastTs !== null ? new Date(lastTs).toISOString() : null,
    byNetwork: Object.fromEntries(Object.entries(rails).map(([n, e]) => [n, e.count])),
    externalCount,
    internalCount: count - externalCount,
    txs: own.map((r) => r.tx),
    txsInternal: true,
    // Per-rail slice of the same evidence (all-time count, external/internal
    // split, newest settlement, recent external hashes) so /revenue can give
    // each MPP rail its own card and link every hash to the RIGHT explorer.
    // Still aggregate: no tool, no per-call price, no payer, no per-tx
    // timestamp. externalUsd is the rail's all-time outside total, the same
    // aggregate the x402 table shows per chain.
    rails,
    note: "Aggregate view, all-time. internal = settlements paid by our own wallets (daily canary, Tempo volume runner); external = everyone else. Per-settlement tool/price rows are operator-only. The tx hashes are our own settlements only and resolve on-chain for independent verification; outside buyers' hashes are never listed, because a hash names its payer on chain.",
  };
}

/**
 * Sales summary. Two modes, same rule the wish board follows:
 *
 *  - default (PUBLIC): aggregate only — totals, recording window, and COUNTS.
 *    "Real demand exists, come sell" stays public because it pulls buyers and
 *    sellers in; "who pays us, how often, and which tools earn most" does not.
 *    Three things kept this out of the public shape: per-call rows carry payer
 *    addresses (a customer list, however public the chain is, and the /revenue
 *    Buyers metric is counts-only for exactly this reason), repeatBuyers ranked
 *    our own customers by spend, and topExternal is the ranking the PAID
 *    bestsellers tool sells — serving it free undercut our own product.
 *
 *  - detailed:true (OPERATOR ONLY): the itemized rows. Never wire this to a
 *    public route; it lives behind the operator token at /__operator/sales.json.
 */
// Card payments (the /revenue page's "card payments" line): every Stripe
// charge an outside buyer paid, counted once and in dollars: one-off card
// reports (rail card, wire stripe-checkout), monitor subscription invoices
// (rail card, wire stripe-subscription) and credit pack purchases (rail
// card-prepaid). A credits call (rail credits) is a call paid from a pack
// already counted here, so it is never a payment on this line: it stays a
// paid call wherever paid calls are counted (/api/sales, /api/stats). A
// charge fully refunded, or held or lost in a dispute, leaves the line; a
// partly refunded one counts what was kept. External only, counts and
// dollars; last-payment time is truncated to the hour (no per-buyer timing),
// like the metered proof feed. Until 2026-12 this line counted card rows plus
// credits calls and left pack purchases out.
const CARD_KEPT_SQL = "COALESCE(disputed, 0) = 0 AND COALESCE(refunded_usd, 0) < price_usd";
const CARD_KEPT_USD_SQL = "(price_usd - MIN(price_usd, COALESCE(refunded_usd, 0)))";
// The unary plus sends this to the rail index: without it SQLite walks every
// outside sale (idx_sales_ext_ts), and the revenue summary runs it in one step.
const qCard = db.prepare(`
  SELECT COUNT(*) AS n, COALESCE(SUM(${CARD_KEPT_USD_SQL}), 0) AS usd, MAX(ts) AS last_ts,
         COALESCE(SUM(rail = 'card' AND wire = 'stripe-subscription'), 0) AS subs,
         COALESCE(SUM(rail = 'card-prepaid'), 0) AS packs
  FROM sales WHERE +internal = 0 AND rail IN ('card', 'card-prepaid') AND ${CARD_KEPT_SQL} AND ts >= ?`);
// Card payments made over the MPP wire (wire mpp-stripe): a tool call paid by
// card. An MPP sale on every per-wire view, so cardSales leaves it out; the
// /revenue headline adds it from here, by the same kept rule.
const qMppCard = db.prepare(`
  SELECT COUNT(*) AS n, COALESCE(SUM(${CARD_KEPT_USD_SQL}), 0) AS usd
  FROM sales WHERE internal = 0 AND wire = 'mpp-stripe' AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND ${CARD_KEPT_SQL}`);
/** { externalCount, externalUsd } of outside card payments over MPP, net of refunds and disputes; zeros on an unreadable ledger. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function mppCardPayments() {
  try { const r = qMppCard.get(); return { externalCount: Number(r?.n || 0), externalUsd: +Number(r?.usd || 0).toFixed(6) }; }
  catch { return { externalCount: 0, externalUsd: 0 }; }
}
// Decide (the paid planner) and its execute route, for the /revenue monitor.
// Counts, dollars and DISTINCT payers only, per slug x internal: never a
// per-call row (the mppSales lesson). Paying rails only, so a proof-of-work
// or trial row never reads as a sale. Uncapped aggregates by design (feeds
// distinct counts; see test-capped-counts).
const DECIDE_SLUGS = ["decide", "decide-execute"];
// A wallet that buys this many distinct tools inside one UTC day is walking the
// catalog, not choosing a planner: its decide settlements are real sales but
// not demand, so the surface counts them apart.
export const SWEEP_DISTINCT_TOOLS_PER_DAY = 30;
const qSweepPayers = db.prepare(`
  SELECT DISTINCT payer FROM (
    SELECT payer, (ts / 86400000) AS day, COUNT(DISTINCT slug) AS n
    FROM sales WHERE internal = 0 AND payer IS NOT NULL AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?
    GROUP BY payer, day)
  WHERE n >= ${SWEEP_DISTINCT_TOOLS_PER_DAY}`);
const qDecideSales = db.prepare(`
  SELECT slug, internal, payer, COUNT(*) AS n, SUM(price_usd) AS usd, MAX(ts) AS last_ts
  FROM sales WHERE slug IN ('decide', 'decide-execute') AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?
  GROUP BY slug, internal, payer`);
function decideWindow(since) {
  const out = {};
  for (const slug of DECIDE_SLUGS) out[slug] = { count: 0, internal: 0, external: 0, externalUsd: 0, externalBuyers: 0, lastExternalAt: null, sweeps: { count: 0, usd: 0, buyers: 0 } };
  const sweeps = new Set(qSweepPayers.all(since).map((r) => r.payer));
  let lastTs = {};
  for (const r of qDecideSales.all(since)) {
    const e = out[r.slug];
    if (!e) continue;
    e.count += r.n;
    if (r.internal) { e.internal += r.n; continue; }
    // An outside wallet is an outside buyer whatever else it bought that day:
    // a catalog sweeper's plan counts as external like any other. The sweeps
    // sub-object says how many of those external settlements came from
    // sweepers, as information, never as a subtraction.
    if (r.payer && sweeps.has(r.payer)) {
      e.sweeps.count += r.n;
      e.sweeps.usd = +(e.sweeps.usd + Number(r.usd || 0)).toFixed(6);
      e.sweeps.buyers += 1;
    }
    e.external += r.n;
    e.externalUsd = +(e.externalUsd + Number(r.usd || 0)).toFixed(6);
    if (r.payer) e.externalBuyers += 1;
    if (r.last_ts && r.last_ts > (lastTs[r.slug] || 0)) lastTs[r.slug] = r.last_ts;
  }
  // Truncated to the hour, like every other external timestamp we publish.
  for (const slug of DECIDE_SLUGS) if (lastTs[slug]) out[slug].lastExternalAt = new Date(Math.floor(lastTs[slug] / 3_600_000) * 3_600_000).toISOString();
  return out;
}
/** { days, sweepRule, window: {decide, decide-execute}, allTime: {...} } - see decideWindow. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function decideSales({ days = 30 } = {}) {
  return {
    days,
    sweepRule: `a wallet that bought ${SWEEP_DISTINCT_TOOLS_PER_DAY} or more distinct tools in one UTC day is a catalog sweep; its plans and runs count as external like any other outside buyer, and sweeps says how many of the external settlements came from such wallets`,
    window: decideWindow(Date.now() - days * 86_400_000),
    allTime: decideWindow(0),
  };
}

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function cardSales({ days = 30 } = {}) {
  const since = Date.now() - days * 86_400_000;
  const w = qCard.get(since), all = qCard.get(0);
  const lastAt = all?.last_ts ? new Date(Math.floor(all.last_ts / 3_600_000) * 3_600_000).toISOString() : null;
  // count/usd (window) and allTimeCount/allTimeUsd are the Stripe charges kept;
  // subscriptionInvoices and creditPacks say how many of the all-time count
  // they are (the rest are card reports). Read by the /revenue headline (src/revenue-ledger.js ledgerSummary).
  return { days, count: Number(w?.n || 0), usd: +Number(w?.usd || 0).toFixed(2), allTimeCount: Number(all?.n || 0), allTimeUsd: +Number(all?.usd || 0).toFixed(2), subscriptionInvoices: Number(all?.subs || 0), creditPacks: Number(all?.packs || 0), lastAt };
}

/**
 * External PAID revenue per UTC day: [{day, revenueUsd, sales}]. The margin
 * view's revenue side (operator only) - external rows on the counted rails,
 * the same set salesSummary counts (a pow row's price is what it WOULD have
 * cost). Revenue here is what REACHED us: a referral sale adds its net, the
 * one figure that reads it, because a margin is taken on money received.
 */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function externalDailyRevenue({ days = 60 } = {}) {
  const since = Date.now() - days * 86_400_000;
  const rows = db.prepare(
    `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS day,
            SUM(price_usd) AS usd, COUNT(*) AS n
     FROM sales /* net-received */ WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?
     GROUP BY day ORDER BY day`
  ).all(since);
  return rows.map((r) => ({ day: r.day, revenueUsd: +Number(r.usd || 0).toFixed(6), sales: r.n }));
}

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
// Each summary is a few passes over the ledger window, read a page at a time
// (windowPages). The steps yield after every page and query: the sync export
// runs them back to back, and the Async export yields to the event loop
// whenever SUMMARY_SLICE_MS of work has run, so a turn holds at most one slice
// plus one page whatever the host's speed (a count of steps per turn would
// stretch with a slower host).
const SUMMARY_SLICE_MS = 8;
function runSteps(gen) { let r = gen.next(); while (!r.done) r = gen.next(); return r.value; }
async function runStepsAsync(gen) {
  let start = performance.now();
  let r = gen.next();
  while (!r.done) {
    if (performance.now() - start >= SUMMARY_SLICE_MS) {
      await new Promise((ok) => setImmediate(ok));
      start = performance.now();
    }
    r = gen.next();
  }
  return r.value;
}
export function salesSummary({ days = 30, detailed = false } = {}) { return runSteps(salesSummarySteps({ days, detailed })); }
/** salesSummary, spread over event-loop turns on elapsed time (same answer). */
export function salesSummaryAsync({ days = 30, detailed = false } = {}) { return runStepsAsync(salesSummarySteps({ days, detailed })); }
function* salesSummarySteps({ days = 30, detailed = false } = {}) {
  const since = Date.now() - days * 86_400_000;
  const groups = new Map();
  const extPayers = new Set(), extSlugs = new Set();
  yield* windowPages(since, (a, b) => {
    for (const r of qTotalsPage.all(a, b, since)) {
      const key = `${r.internal}\u0000${r.rail}`;
      const g = groups.get(key);
      const nano = Number(r.nano) || 0;
      if (g) { g.n += r.n; g.nano += nano; } else groups.set(key, { internal: r.internal, rail: r.rail, n: r.n, nano });
    }
    for (const p of qExtDistinctPayersPage.all(a, b, since)) extPayers.add(p);
    for (const s of qExtDistinctSlugsPage.all(a, b, since)) extSlugs.add(s);
  });
  const totals = { external: { sales: 0, revenueUsd: 0 }, internal: { sales: 0, revenueUsd: 0 }, byRail: {} };
  const nanoBySide = { external: 0, internal: 0 };
  const ordered = [...groups.values()].sort((x, y) => groupOrder(x.internal, y.internal) || groupOrder(x.rail, y.rail));
  for (const r of ordered) {
    const side = r.internal ? "internal" : "external";
    // Free-tier (pow) rows count as usage, not revenue — price is what it
    // WOULD have cost; only money rails add to revenueUsd. Shared with the SQL
    // above via paid-rails.js: this line was a TENTH hand-written copy of the
    // set, and it survived the first pass of that consolidation because it is
    // JavaScript and the sweep matched the SQL spelling. A mutation test found
    // it — dropping a rail from the constant left this total still counting it.
    const paid = isCountedRail(r.rail);
    totals[side].sales += r.n;
    if (paid) nanoBySide[side] += r.nano;
    // A private rail is named as a public figure names it (paid-rails.js publicRailName).
    const railKey = `${side}:${publicRailName(r.rail)}`;
    totals.byRail[railKey] = (totals.byRail[railKey] || 0) + r.n;
  }
  totals.external.revenueUsd = nanoToUsd4(nanoBySide.external);
  totals.internal.revenueUsd = nanoToUsd4(nanoBySide.internal);
  // What revenueUsd counts a sale at, where it differs from the on-chain
  // revenue figures (src/revenue-ledger.js), which count what reached the
  // wallet: a marketplace sale counts here at what its buyer paid.
  totals.revenueBasis = { marketplace: "buyer price" };
  totals.revenueNote = "revenueUsd counts each sale at the price its buyer paid; for a marketplace sale the on-chain revenue figures count the payout this server received for it, so the two totals can differ.";
  const recordingSince = qFirstTs.get()?.ts ?? null;
  // Counts, never rosters or rankings: enough to show the market is real
  // without naming a single buyer or ranking a single tool.
  const distinctExternalBuyers = extPayers.size;
  const distinctToolsSoldExternal = extSlugs.size;
  const base = { days, persistent: salesPersistent, recordingSince, totals, distinctExternalBuyers, distinctToolsSoldExternal };
  if (!detailed) return base;
  // The payer ranking is read only for the detailed view that shows it.
  yield;
  const byPayer = qExtByPayer.all(since);
  yield;
  return {
    ...base,
    // The weekly number: external buyers on the metered route (counts only).
    meteredExternal7d: meteredExternal({ days: 7 }),
    topExternal: qExtBySlug.all(since).map((r) => ({
      slug: r.slug, sales: r.sales, revenueUsd: +r.revenue.toFixed(4), lastAt: new Date(r.last_ts).toISOString(),
    })),
    recentExternal: qExtRecent.all().map((r) => ({
      at: new Date(r.ts).toISOString(), slug: r.slug, priceUsd: r.price_usd, rail: r.rail,
      network: r.network, payer: r.payer, tx: r.tx,
    })),
    recentInternal: qIntRecent.all().map((r) => ({
      at: new Date(r.ts).toISOString(), slug: r.slug, priceUsd: r.price_usd, rail: r.rail,
      network: r.network, payer: r.payer, tx: r.tx,
    })),
    repeatBuyers: byPayer.map((r) => ({
      payer: r.payer, sales: r.sales, revenueUsd: +r.revenue.toFixed(4), lastAt: new Date(r.last_ts).toISOString(),
    })),
    byPath: salesByPath({ days }),
    cardBySource: cardSalesBySource({ days }),
  };
}

// Revenue by payment source (src/revenue-sources.js), an operator view only
// (/__operator/revenue-by-source.json): external rows on the counted rails,
// valued at what the buyer paid (SALE_AMOUNT_SQL), plus the prepaid-credits
// packs sold (PACK_RAIL), which the breakdown shows and never adds. One walk
// of the whole ledger gives the all-time and the recent window together
// (`recent` marks a row at or after the window's start). Grouped, never a
// row: no tx and no payer is selected, so an "aws" or "referral" row is read
// only as a count and a sum.
// A pack sold is read by the card payments rule (cardSales): a pack fully
// refunded, or held or lost in a dispute, is not a pack sold, and a partly
// refunded one is valued at what was kept, so this view and the /revenue
// line agree.
const qSourcePage = db.prepare(`
  SELECT rail, network, wire, asset, CASE WHEN slug = '${SELLER_AD_SALE_SLUG}' THEN 1 ELSE 0 END AS ad, CASE WHEN ts >= ? THEN 1 ELSE 0 END AS recent, COUNT(*) AS n,
         SUM(CAST(ROUND((CASE WHEN rail = '${PACK_RAIL}' THEN ${CARD_KEPT_USD_SQL} ELSE ${SALE_AMOUNT_SQL} END) * ${NANO_PER_USD}) AS INTEGER)) AS nano
  ${WINDOW_PAGE} AND internal = 0 AND (rail IN ${COUNTED_RAILS_SQL} OR (rail = '${PACK_RAIL}' AND ${CARD_KEPT_SQL}) OR rail = '${WALLET_PACK_RAIL}')
  GROUP BY rail, network, wire, asset, ad, recent`);
// The token amounts of the external sales paid in a non-dollar token
// (CASHCAT), summed in BigInt: an 18-decimal amount does not fit a SQL sum.
const MPP_WIRES_SQL = "(" + MPP_WIRES.map((w) => "'" + w + "'").join(",") + ")";
const NON_DOLLAR_ASSETS_SQL = "(" + Object.keys(NON_DOLLAR_ASSET_META).map((a) => "'" + a + "'").join(",") + ")";
const qSourceTokensPage = db.prepare(`
  SELECT asset, token_amount AS units, CASE WHEN ts >= ? THEN 1 ELSE 0 END AS recent
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND token_amount IS NOT NULL
    AND LOWER(asset) IN ${NON_DOLLAR_ASSETS_SQL}
    AND (wire IS NULL OR wire NOT IN ${MPP_WIRES_SQL})`);
/** { allTime, recent: { days, ... } }: each a buildSourceBreakdown answer. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function salesBySource({ days = 30, now = Date.now() } = {}) { return runSteps(salesBySourceSteps({ days, now })); }
/** salesBySource, spread over event-loop turns on elapsed time (same answer). */
export function salesBySourceAsync({ days = 30, now = Date.now() } = {}) { return runStepsAsync(salesBySourceSteps({ days, now })); }
function* salesBySourceSteps({ days = 30, now = Date.now() } = {}) {
  const d = Math.max(1, Math.floor(Number(days)) || 30);
  const recentSince = now - d * 86_400_000;
  const groups = new Map();
  const tokens = [];
  yield* windowPages(0, (a, b) => {
    for (const r of qSourcePage.all(recentSince, a, b, 0)) {
      const key = [r.rail, r.network, r.wire, r.asset, r.ad, r.recent].join("\u0000");
      const g = groups.get(key);
      if (g) { g.n += r.n; g.nano += Number(r.nano) || 0; } else groups.set(key, { rail: r.rail, network: r.network, wire: r.wire, asset: r.asset, ad: r.ad, recent: r.recent, n: r.n, nano: Number(r.nano) || 0 });
    }
    for (const t of qSourceTokensPage.all(recentSince, a, b, 0)) tokens.push(t);
  });
  const all = [...groups.values()];
  return {
    allTime: buildSourceBreakdown(all, tokens),
    recent: { days: d, ...buildSourceBreakdown(all.filter((g) => g.recent), tokens.filter((t) => t.recent)) },
  };
}

// A credit pack is counted by the card payments rule (cardSales): fully
// refunded or disputed packs are out, a partly refunded one counts what was
// kept, so creditPacks and creditPacksUsd agree with the /revenue line.
// External card sales per named source (operator only): one-off reports,
// subscription invoices and credit pack purchases (cash received, rail
// card-prepaid), counted apart. A pack is cash received, not revenue earned
// (revenue counts it when it is spent), so packs are counted in their own
// fields and never in `sales` or `revenueUsd`. A sale that named no source
// is under `noSource`.
const qCardBySource = db.prepare(`
  SELECT source, rail, wire, COUNT(*) AS n, COALESCE(SUM(CASE WHEN rail = 'card-prepaid' THEN ${CARD_KEPT_USD_SQL} ELSE price_usd END), 0) AS usd
  FROM sales WHERE internal = 0 AND (rail = 'card' OR (rail = 'card-prepaid' AND ${CARD_KEPT_SQL})) AND ts >= ?
  GROUP BY source, rail, wire`);
/** { days, sources: { [name]: { sales, revenueUsd, reports, subscriptionInvoices, creditPacks, creditPacksUsd } }, noSource: {...} } over the window. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function cardSalesBySource({ days = 30 } = {}) {
  const since = Date.now() - Math.max(0, Number(days) || 0) * 86_400_000;
  const blank = () => ({ sales: 0, revenueUsd: 0, reports: 0, subscriptionInvoices: 0, creditPacks: 0, creditPacksUsd: 0 });
  const sources = {}, noSource = blank();
  for (const r of qCardBySource.all(since)) {
    const e = r.source ? (sources[r.source] || (sources[r.source] = blank())) : noSource;
    const n = Number(r.n) || 0;
    if (r.rail === "card-prepaid") { e.creditPacks += n; e.creditPacksUsd += Number(r.usd) || 0; continue; }
    e.sales += n;
    e.revenueUsd += Number(r.usd) || 0;
    if (r.wire === "stripe-subscription") e.subscriptionInvoices += n; else e.reports += n;
  }
  for (const e of [noSource, ...Object.values(sources)]) { e.revenueUsd = +e.revenueUsd.toFixed(2); e.creditPacksUsd = +e.creditPacksUsd.toFixed(2); }
  return { days, sources, noSource };
}

// External paid sales per arrival path (operator only). One row per (stored
// path, payer), folded in JS: distinct payers are counted per path group as a
// set, never added across versions or rows.
const qExtByPathPayer = db.prepare(`
  SELECT via, payer, COUNT(*) AS n, SUM(${SALE_AMOUNT_SQL}) AS usd
  FROM sales WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?
  GROUP BY via, payer`);
/**
 * { [path]: { sales, revenueUsd, payers, versions } } over the window: path is
 * "x402-mcp", "mcp", "http", a client package name, or "unknown" (rows recorded before the
 * path existed, and sales no request carried). `versions` counts sales per
 * stored product token for the package paths.
 */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function salesByPath({ days = 30 } = {}) {
  const since = Date.now() - Math.max(0, Number(days) || 0) * 86_400_000;
  const out = {};
  const sets = new Map();
  for (const r of qExtByPathPayer.all(since)) {
    const group = salePathGroup(r.via);
    const e = out[group] || (out[group] = { sales: 0, revenueUsd: 0, payers: 0, versions: {} });
    const n = Number(r.n) || 0;
    e.sales += n;
    e.revenueUsd += Number(r.usd) || 0;
    if (r.via && group !== r.via) e.versions[r.via] = (e.versions[r.via] || 0) + n;
    if (r.payer) { let set = sets.get(group); if (!set) sets.set(group, (set = new Set())); set.add(r.payer); }
  }
  for (const [group, e] of Object.entries(out)) {
    e.revenueUsd = +e.revenueUsd.toFixed(6);
    e.payers = sets.get(group)?.size || 0;
    if (!Object.keys(e.versions).length) delete e.versions;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The paid-call funnel's ledger half and the weekly figures (operator only,
// computed on read, nothing stored). Outside sales only: internal = 0 drops
// our own traffic (signed probes, and every wallet of ours, the router's
// spending wallets among them), on the counted rails.
//
// Per UTC day and arrival path (src/funnel.js arrivalOfSale): sales, dollars
// at the buyer's price, distinct paying wallets. Weekly figures over the
// `weekDays` whole UTC days before today: paying wallets, the share of them
// that paid on two or more of those days (repeat), the share that had paid
// before the week (returning), and outside dollars per day. Wallets, not
// operators: no wallet is resolved to the operator behind it here.
//
// Cost: one pass over the window's rows a page of ids at a time (windowPages,
// yielding between pages), grouped per page by day, rail, path, wire and
// payer; memory is one entry per distinct payer and per (day, path). The
// returning check is one index read (payer, ts) per wallet of the week,
// yielding every FUNNEL_RETURNING_STEP wallets.
export const FUNNEL_MAX_DAYS = 30;
const FUNNEL_RETURNING_STEP = 200;
const qFunnelPage = db.prepare(`
  SELECT (ts / 86400000) AS d, rail, via, wire, payer, COUNT(*) AS n,
         SUM(CAST(ROUND(${SALE_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL}
  GROUP BY d, rail, via, wire, payer`);
const qPaidBefore = db.prepare(`
  SELECT 1 FROM sales INDEXED BY idx_sales_payer WHERE payer = ? AND ts < ? AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} LIMIT 1`).pluck();
const dayKey = (d) => new Date(d * 86_400_000).toISOString().slice(0, 10);
function* funnelLedgerSteps({ days = 14, weekDays = 7, now = Date.now() } = {}) {
  const n = Math.max(1, Math.min(FUNNEL_MAX_DAYS, Math.floor(Number(days)) || 14));
  const w = Math.max(1, Math.min(FUNNEL_MAX_DAYS - 1, Math.floor(Number(weekDays)) || 7));
  const today = Math.floor(now / 86_400_000);
  const firstDay = Math.min(today - n + 1, today - w);
  const since = firstDay * 86_400_000;
  const weekFrom = today - w; // whole days [weekFrom, today)
  const cells = new Map(); // `${d}|${arrival}` -> { sales, nano, payers:Set }
  const payerDays = new Map(); // payer -> Set(day numbers inside the week)
  const dayNano = new Map(); // d -> nano (all arrivals)
  let weekSalesNoPayer = 0;
  yield* windowPages(since, (a, b) => {
    for (const r of qFunnelPage.all(a, b, since)) {
      const d = Number(r.d);
      const cnt = Number(r.n) || 0, nano = Number(r.nano) || 0;
      dayNano.set(d, (dayNano.get(d) || 0) + nano);
      if (d >= weekFrom && d < today) {
        if (r.payer) { let s = payerDays.get(r.payer); if (!s) payerDays.set(r.payer, (s = new Set())); s.add(d); }
        else weekSalesNoPayer += cnt;
      }
      if (d < today - n + 1) continue;
      const arrival = arrivalOfSale({ rail: r.rail, via: r.via, wire: r.wire });
      const k = `${d}|${arrival}`;
      const c = cells.get(k) || { sales: 0, nano: 0, payers: new Set() };
      c.sales += cnt; c.nano += nano;
      if (r.payer) c.payers.add(r.payer);
      cells.set(k, c);
    }
  });
  const byDay = [];
  for (let d = today; d > today - n; d--) {
    const byArrival = {};
    let sales = 0, nano = 0, unknownSales = 0;
    for (const a of ARRIVALS) {
      const c = cells.get(`${d}|${a}`);
      byArrival[a] = { sales: c?.sales || 0, revenueUsd: nanoToUsd4(c?.nano || 0), payers: c?.payers.size || 0 };
      sales += c?.sales || 0; nano += c?.nano || 0;
      if (a === "unknown") unknownSales = c?.sales || 0;
    }
    byDay.push({ day: dayKey(d), partial: d === today, sales, revenueUsd: nanoToUsd4(nano), unknownShare: sales ? +(unknownSales / sales).toFixed(3) : null, byArrival });
  }
  yield;
  const weekStart = weekFrom * 86_400_000;
  let repeat = 0, returning = 0, i = 0;
  for (const [payer, set] of payerDays) {
    if (set.size >= 2) repeat++;
    if (qPaidBefore.get(payer, weekStart)) returning++;
    if (++i % FUNNEL_RETURNING_STEP === 0) yield;
  }
  const wallets = payerDays.size;
  const perDay = [];
  let weekNano = 0;
  for (let d = weekFrom; d < today; d++) { const v = dayNano.get(d) || 0; weekNano += v; perDay.push({ day: dayKey(d), revenueUsd: nanoToUsd4(v) }); }
  return {
    window: { days: n, from: dayKey(today - n + 1), to: dayKey(today), todayPartial: true },
    byDay,
    week: {
      from: dayKey(weekFrom), to: dayKey(today - 1), days: w,
      outsidePayingWallets: wallets,
      outsidePayingOperators: null,
      repeatShare: wallets ? +(repeat / wallets).toFixed(3) : null,
      returningShare: wallets ? +(returning / wallets).toFixed(3) : null,
      salesWithoutPayer: weekSalesNoPayer,
      organicUsdPerDay: perDay,
      organicUsdPerDayAvg: nanoToUsd4(Math.round(weekNano / w)),
    },
  };
}
/** The funnel's ledger half (see above), synchronously. */
export function funnelLedger(opts = {}) { return runSteps(funnelLedgerSteps(opts)); }
/** funnelLedger, spread over event-loop turns on elapsed time (same answer). */
export function funnelLedgerAsync(opts = {}) { return runStepsAsync(funnelLedgerSteps(opts)); }

// ---------------------------------------------------------------------------
// Sweep and burst cohorts (operator only, computed on read, nothing stored).
//
// A wallet that buys more than `toolsPerDay` distinct tools inside one UTC day
// is walking the catalog; one that makes more than `callsPerHour` calls inside
// one UTC hour is bursting. Both are real outside buyers and every public
// figure counts them as such: this view only names them for the operator and
// serves, beside the unadjusted daily series, an "organic" one without them.
// The default tools threshold matches the decide sweep rule above (more than
// 29 is 30 or more).
export const COHORT_MAX_DAYS = 30;
export const COHORT_DEFAULTS = Object.freeze({
  toolsPerDay: Number(process.env.COHORT_TOOLS_PER_DAY) || SWEEP_DISTINCT_TOOLS_PER_DAY - 1,
  callsPerHour: Number(process.env.COHORT_CALLS_PER_HOUR) || 300,
});
const COHORT_CACHE_MS = 60_000;
const qCohortDayTools = db.prepare(`
  SELECT payer, MAX(n) AS n FROM (
    SELECT payer, (ts / 86400000) AS d, COUNT(DISTINCT slug) AS n
    FROM sales WHERE internal = 0 AND payer IS NOT NULL AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts < ?
    GROUP BY payer, d)
  GROUP BY payer HAVING MAX(n) > ?`);
const qCohortHourCalls = db.prepare(`
  SELECT payer, MAX(n) AS n FROM (
    SELECT payer, (ts / 3600000) AS h, COUNT(*) AS n
    FROM sales WHERE internal = 0 AND payer IS NOT NULL AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts < ?
    GROUP BY payer, h)
  GROUP BY payer HAVING MAX(n) > ?`);
const qCohortPayer = db.prepare(`
  SELECT COUNT(DISTINCT slug) AS tools, COUNT(*) AS calls, SUM(${SALE_AMOUNT_SQL}) AS usd, MIN(ts) AS first_ts, MAX(ts) AS last_ts
  FROM sales WHERE internal = 0 AND payer = ? AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts < ?`);
const qCohortDaily = db.prepare(`
  SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS day, payer, COUNT(*) AS n, SUM(${SALE_AMOUNT_SQL}) AS usd
  FROM sales WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ? AND ts < ?
  GROUP BY day, payer`);
let cohortCache = null; // { key, at, value }
/**
 * { window, thresholds, wallets: [...], daily: [{day, sales, revenueUsd,
 * organicSales, organicRevenueUsd, cohortSales, cohortRevenueUsd}] }.
 * Operator only: the wallets carry addresses, and the organic series is never
 * a public figure.
 */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function salesCohorts({ days = COHORT_MAX_DAYS, toolsPerDay = COHORT_DEFAULTS.toolsPerDay, callsPerHour = COHORT_DEFAULTS.callsPerHour, now = Date.now(), fresh = false } = {}) {
  const d = Math.max(1, Math.min(COHORT_MAX_DAYS, Math.floor(Number(days)) || COHORT_MAX_DAYS));
  const tN = Math.max(1, Math.floor(Number(toolsPerDay)) || COHORT_DEFAULTS.toolsPerDay);
  const cM = Math.max(1, Math.floor(Number(callsPerHour)) || COHORT_DEFAULTS.callsPerHour);
  const key = `${d}|${tN}|${cM}`;
  if (!fresh && cohortCache && cohortCache.key === key && now - cohortCache.at < COHORT_CACHE_MS) return cohortCache.value;
  const until = now + 1;
  const since = now - d * 86_400_000;
  const flagged = new Map(); // payer -> { maxToolsInDay, maxCallsInHour }
  for (const r of qCohortDayTools.all(since, until, tN)) flagged.set(r.payer, { maxToolsInDay: Number(r.n) || 0, maxCallsInHour: null });
  for (const r of qCohortHourCalls.all(since, until, cM)) {
    const e = flagged.get(r.payer) || { maxToolsInDay: null, maxCallsInHour: null };
    e.maxCallsInHour = Number(r.n) || 0;
    flagged.set(r.payer, e);
  }
  const wallets = [];
  for (const [payer, why] of flagged) {
    const a = qCohortPayer.get(payer, since, until) || {};
    wallets.push({
      payer,
      kind: why.maxToolsInDay != null && why.maxCallsInHour != null ? "sweep+burst" : why.maxToolsInDay != null ? "sweep" : "burst",
      maxToolsInDay: why.maxToolsInDay, maxCallsInHour: why.maxCallsInHour,
      tools: Number(a.tools) || 0, calls: Number(a.calls) || 0, usd: +Number(a.usd || 0).toFixed(6),
      firstSeen: a.first_ts ? new Date(a.first_ts).toISOString() : null,
      lastSeen: a.last_ts ? new Date(a.last_ts).toISOString() : null,
    });
  }
  wallets.sort((x, y) => y.usd - x.usd || y.calls - x.calls);
  const byDay = new Map();
  for (const r of qCohortDaily.all(since, until)) {
    const e = byDay.get(r.day) || { day: r.day, sales: 0, revenueUsd: 0, organicSales: 0, organicRevenueUsd: 0, cohortSales: 0, cohortRevenueUsd: 0 };
    const n = Number(r.n) || 0, usd = Number(r.usd) || 0;
    e.sales += n; e.revenueUsd += usd;
    // A row with no recorded payer cannot belong to a flagged wallet: it stays organic.
    if (r.payer && flagged.has(r.payer)) { e.cohortSales += n; e.cohortRevenueUsd += usd; }
    else { e.organicSales += n; e.organicRevenueUsd += usd; }
    byDay.set(r.day, e);
  }
  const daily = [...byDay.values()].sort((x, y) => (x.day < y.day ? -1 : 1)).map((e) => ({
    ...e, revenueUsd: +e.revenueUsd.toFixed(6), organicRevenueUsd: +e.organicRevenueUsd.toFixed(6), cohortRevenueUsd: +e.cohortRevenueUsd.toFixed(6),
  }));
  const value = {
    window: { days: d, from: new Date(since).toISOString(), to: new Date(now).toISOString() },
    thresholds: { toolsPerDay: tN, callsPerHour: cM, rule: `a wallet is listed when it bought more than ${tN} distinct tools in one UTC day (sweep) or made more than ${cM} paid calls in one UTC hour (burst)` },
    wallets,
    daily,
    scope: "External paid sales only (internal = 0 on paying rails). Operator view: public revenue figures count every outside buyer, listed wallets included; organic* is the same series without the listed wallets.",
    generatedAt: new Date(now).toISOString(),
  };
  cohortCache = { key, at: now, value };
  return value;
}

// ---------------------------------------------------------------------------
// Returning buyers (operator only, counts only, computed on read): the
// baseline any returning-buyer program is measured against. Outside wallets
// only (internal = 0, our own wallets left out again by address), money rails
// only. A paid day is a UTC day with at least one such sale from the wallet.
//
//   - per window (30 and 60 days): wallets with a paid day in it, how many
//     paid days each had there (1, 2, 3-7, 8 or more), the one-day share and
//     the median;
//   - the day-1 to day-2 return rate: a wallet is new on its first paid day in
//     the RETURNING_SCAN_DAYS scanned; a new wallet whose first day is in the
//     window and whose RETURNING_FOLLOW_UP_DAYS have all ended is followed up,
//     and it returned when it paid again on a later UTC day inside them. Per
//     rail of its first sale, and by the UTC week (Monday) of its first day;
//   - each figure for every outside wallet and again without the sweep and
//     burst cohort (salesCohorts' rule, applied over the whole scan).
export const RETURNING_SCAN_DAYS = 120;
export const RETURNING_WINDOWS = Object.freeze([30, 60]);
export const RETURNING_FOLLOW_UP_DAYS = 7;
export const RETURNING_WEEKS = 8;
const DAY_MS = 86_400_000;
const qReturningPage = db.prepare(`
  SELECT payer, ts, network, slug ${WINDOW_PAGE} AND internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND payer IS NOT NULL`);
function* returningBuyersSteps({ now = Date.now(), toolsPerDay = COHORT_DEFAULTS.toolsPerDay, callsPerHour = COHORT_DEFAULTS.callsPerHour } = {}) {
  const since = now - RETURNING_SCAN_DAYS * DAY_MS;
  const today = Math.floor(now / DAY_MS);
  // payer -> { days:Set, firstTs, firstNetwork, dayTools:Map<day,Set>, hourCalls:Map<hour,n>, swept }
  const wallets = new Map();
  yield* windowPages(since, (a, b) => {
    for (const r of qReturningPage.all(a, b, since)) {
      if (r.ts >= now + 1) continue;
      const payer = String(r.payer);
      if (BURNERS.has(payer) || BURNERS.has(payer.toLowerCase())) continue;
      let w = wallets.get(payer);
      if (!w) wallets.set(payer, (w = { days: new Set(), firstTs: Infinity, firstNetwork: null, dayTools: new Map(), hourCalls: new Map(), swept: false }));
      const day = Math.floor(r.ts / DAY_MS);
      w.days.add(day);
      if (r.ts < w.firstTs) { w.firstTs = r.ts; w.firstNetwork = r.network; }
      if (w.swept) continue;
      let tools = w.dayTools.get(day);
      if (!tools) w.dayTools.set(day, (tools = new Set()));
      tools.add(r.slug);
      const hour = Math.floor(r.ts / 3_600_000);
      const calls = (w.hourCalls.get(hour) || 0) + 1;
      w.hourCalls.set(hour, calls);
      if (tools.size > toolsPerDay || calls > callsPerHour) { w.swept = true; w.dayTools = null; w.hourCalls = null; }
    }
  });
  const empty = () => ({ wallets: 0, paidDays: { "1": 0, "2": 0, "3-7": 0, "8+": 0 }, oneDayShare: null, medianPaidDays: null, newWallets: 0, followedUp: 0, returned: 0, dayOneToDayTwoRate: null, byRail: {} });
  const rate = (n, d) => (d ? +(n / d).toFixed(3) : null);
  const windows = {};
  for (const days of RETURNING_WINDOWS) {
    const start = today - days + 1; // the window's first UTC day (today included)
    const all = empty(), organic = empty();
    const counts = { all: [], organic: [] };
    for (const w of wallets.values()) {
      const inWindow = [...w.days].filter((d) => d >= start).length;
      const firstDay = Math.floor(w.firstTs / DAY_MS);
      for (const [key, s] of [["all", all], ["organic", organic]]) {
        if (key === "organic" && w.swept) continue;
        if (inWindow > 0) {
          s.wallets++;
          counts[key].push(inWindow);
          s.paidDays[inWindow === 1 ? "1" : inWindow === 2 ? "2" : inWindow <= 7 ? "3-7" : "8+"]++;
        }
        if (firstDay < start) continue;
        s.newWallets++;
        if (firstDay + RETURNING_FOLLOW_UP_DAYS >= today) continue;
        const back = [...w.days].some((d) => d > firstDay && d <= firstDay + RETURNING_FOLLOW_UP_DAYS);
        const rail = canonRail(w.firstNetwork);
        const r = s.byRail[rail] || (s.byRail[rail] = { followedUp: 0, returned: 0, rate: null });
        s.followedUp++; r.followedUp++;
        if (back) { s.returned++; r.returned++; }
      }
    }
    for (const [key, s] of [["all", all], ["organic", organic]]) {
      const c = counts[key].sort((x, y) => x - y);
      s.oneDayShare = rate(s.paidDays["1"], s.wallets);
      s.medianPaidDays = c.length ? (c.length % 2 ? c[(c.length - 1) / 2] : (c[c.length / 2 - 1] + c[c.length / 2]) / 2) : null;
      s.dayOneToDayTwoRate = rate(s.returned, s.followedUp);
      for (const r of Object.values(s.byRail)) r.rate = rate(r.returned, r.followedUp);
      s.byRail = Object.fromEntries(Object.entries(s.byRail).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    windows[days] = { all, organic };
  }
  // Weekly cohorts of new wallets by the UTC week (Monday) of their first day;
  // only weeks whose every member's follow-up has ended.
  const weekOf = (day) => day - ((new Date(day * DAY_MS).getUTCDay() + 6) % 7);
  const weeks = new Map();
  for (const w of wallets.values()) {
    const firstDay = Math.floor(w.firstTs / DAY_MS);
    const wk = weekOf(firstDay);
    if (wk + 6 + RETURNING_FOLLOW_UP_DAYS >= today) continue;
    const back = [...w.days].some((d) => d > firstDay && d <= firstDay + RETURNING_FOLLOW_UP_DAYS);
    const row = weeks.get(wk) || { all: { newWallets: 0, returned: 0 }, organic: { newWallets: 0, returned: 0 } };
    weeks.set(wk, row);
    row.all.newWallets++; if (back) row.all.returned++;
    if (!w.swept) { row.organic.newWallets++; if (back) row.organic.returned++; }
  }
  // The scan's first weeks hold wallets that bought before it began, so only
  // weeks that start a full 60 days into the scan are listed.
  const firstListed = Math.floor(since / DAY_MS) + 60;
  const weekly = [...weeks].filter(([wk]) => wk >= firstListed).sort(([a], [b]) => b - a).slice(0, RETURNING_WEEKS)
    .map(([wk, row]) => ({
      weekStart: new Date(wk * DAY_MS).toISOString().slice(0, 10),
      all: { ...row.all, rate: rate(row.all.returned, row.all.newWallets) },
      organic: { ...row.organic, rate: rate(row.organic.returned, row.organic.newWallets) },
    }));
  return {
    generatedAt: new Date(now).toISOString(),
    scanDays: RETURNING_SCAN_DAYS, followUpDays: RETURNING_FOLLOW_UP_DAYS,
    organicExcludes: { toolsPerDayOver: toolsPerDay, callsPerHourOver: callsPerHour },
    windows, weekly,
  };
}
/** The returning-buyer baseline (above), spread over event-loop turns. */
export function returningBuyersAsync(opts = {}) { return runStepsAsync(returningBuyersSteps(opts)); }
/** The same, synchronously (tests). */
export function returningBuyers(opts = {}) { return runSteps(returningBuyersSteps(opts)); }

// Day-bucketed Tempo settlements (wire 'mpp-tempo', plus tempo/subscription charges), UTC, straight from
// this table — NOT the on-chain wallet scan /api/revenue/daily reads. Tempo
// is deliberately excluded from RAILS (not x402-settleable), so no scan
// ever sees it; this is the ONLY place Tempo revenue is visible day-by-day,
// same "second data source, same chart" pattern as the free-tier (PoW) lane
// (getDailyCalls() in stats.js, its own table for the same structural
// reason: free calls settle nowhere either). Real dollars either way, so
// unlike the free-tier lane this reports usd, not just tx counts.
const qTempoDaily = db.prepare(`
  SELECT date(ts / 1000, 'unixepoch') AS day,
    SUM(CASE WHEN internal = 0 THEN price_usd ELSE 0 END) AS extUsd,
    SUM(CASE WHEN internal = 0 THEN 1 ELSE 0 END) AS extTx,
    SUM(CASE WHEN internal = 1 THEN price_usd ELSE 0 END) AS intUsd,
    SUM(CASE WHEN internal = 1 THEN 1 ELSE 0 END) AS intTx
  FROM sales WHERE wire IN ('mpp-tempo', 'mpp-tempo-subscription')
  GROUP BY day ORDER BY day`);

/** [{day, extUsd, extTx, intUsd, intTx}], oldest first. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function tempoDailyRevenue() {
  return qTempoDaily.all().map((r) => ({
    day: r.day,
    extUsd: +r.extUsd.toFixed(6),
    extTx: r.extTx,
    intUsd: +r.intUsd.toFixed(6),
    intTx: r.intTx,
  }));
}

/** First day any Tempo settlement was recorded, or null before the first one. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function tempoDailyRecordingSince() {
  const rows = qTempoDaily.all();
  return rows.length ? rows[0].day : null;
}

// External Tempo payments (per-call tempo/charge and tempo/subscription
// charges), for the revenue ledger's buyer figures. Tempo is not one of the
// chains the on-chain transfer scan reads, so without this the buyer counts
// on /revenue could not see a Tempo buyer at all, and the external payment
// headline could not see a Tempo payment. `internal` is this table's
// own classification and is never re-derived by the reader. Uncapped on
// purpose: these rows feed distinct counts.
// Read a page at a time: each wire's rows are walked on its (wire, ts) index
// in (ts, id) order, TEMPO_PAGE_ROWS index rows per page whatever they hold
// (internal and free rows are dropped here, not in the query, so a page is
// bounded in rows read, not in rows kept), and the two wires are merged in
// (ts, id) order. The revenue ledger's sliced reads run these steps across
// event-loop turns; the one-call export runs them back to back, so both read
// the same rows in the same order.
const TEMPO_WIRES = ["mpp-tempo", "mpp-tempo-subscription"];
const TEMPO_PAGE_ROWS = 1000;
const qTempoWirePage = db.prepare("SELECT id, ts, payer, tx, price_usd, rail, internal FROM sales WHERE wire = ? AND (ts, id) > (?, ?) ORDER BY ts, id LIMIT ?");
/** externalTempoPayments as steps: a bare yield between pages and while
 *  merging. An unreadable ledger reads as no Tempo payments. */
export function* externalTempoPaymentsSteps() {
  try { return yield* tempoPaymentPages(); } catch { return []; }
}
function* tempoPaymentPages() {
  const lists = [];
  for (const wire of TEMPO_WIRES) {
    const kept = [];
    let ts = Number.MIN_SAFE_INTEGER, id = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const page = qTempoWirePage.all(wire, ts, id, TEMPO_PAGE_ROWS);
      for (const r of page) if (r.internal === 0 && isPaidRail(r.rail)) kept.push(r);
      if (page.length < TEMPO_PAGE_ROWS) break;
      ({ ts, id } = page[page.length - 1]);
      yield;
    }
    lists.push(kept);
    yield;
  }
  const [a, b] = lists;
  const out = new Array(a.length + b.length);
  for (let i = 0, j = 0, k = 0; k < out.length; k++) {
    const takeA = j >= b.length || (i < a.length && (a[i].ts < b[j].ts || (a[i].ts === b[j].ts && a[i].id < b[j].id)));
    const r = takeA ? a[i++] : b[j++];
    out[k] = { ts: r.ts, payer: r.payer || null, tx: r.tx || null, usd: Number(r.price_usd) || 0 };
    if ((k + 1) % TEMPO_PAGE_ROWS === 0) yield;
  }
  return out;
}

/** [{ts, payer, tx, usd}] for every external Tempo settlement, oldest first. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function externalTempoPayments() { return runSteps(externalTempoPaymentsSteps()); }

// Circle Gateway batched sales (wire gateway-batched): settled off chain at
// Gateway and credited to our Gateway balance, so no on-chain transfer to the
// treasury carries them and the revenue ledger's chain scan never sees them.
// Their tx is Gateway's transfer id. Aggregates only (no payer, no tx): the
// revenue figures need a count and a sum, ours and external apart.
const qGatewayBatched = db.prepare(`
  SELECT internal, COUNT(*) AS n, SUM(price_usd) AS usd FROM sales
  WHERE rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND wire = '${GATEWAY_WIRE}'
  GROUP BY internal`);

/** { count, usd, externalCount, externalUsd } over every Circle Gateway
 *  batched sale (count and usd include our own; external* are others' only). */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function gatewayBatchedPayments() {
  const out = { count: 0, usd: 0, externalCount: 0, externalUsd: 0 };
  try {
    for (const r of qGatewayBatched.all()) {
      const n = Number(r.n) || 0, usd = Number(r.usd) || 0;
      out.count += n; out.usd += usd;
      if (!r.internal) { out.externalCount += n; out.externalUsd += usd; }
    }
  } catch { /* an unreadable ledger reads as no batched sales */ }
  out.usd = +out.usd.toFixed(6); out.externalUsd = +out.externalUsd.toFixed(6);
  return out;
}

// AWS Marketplace sales (src/aws-marketplace-gate.js): paid on the buyer's AWS
// bill, booked on the private rail "aws" with no payer and the payment id as
// the tx. No chain carries them, so the revenue ledger's chain scan never sees
// one: the /revenue headline adds them from here, once each. Aggregates only
// (a count and dollars, ours and others' apart); no row leaves this reader.
const qAwsMarketplace = db.prepare(`
  SELECT internal, COUNT(*) AS n, SUM(price_usd) AS usd FROM sales /* private-rail */
  WHERE rail = 'aws' AND ${ONCE_SQL} GROUP BY internal`);
/** { count, usd, externalCount, externalUsd } of every AWS Marketplace sale; zeros on an unreadable ledger. */
export function awsMarketplaceSales() {
  const out = { count: 0, usd: 0, externalCount: 0, externalUsd: 0 };
  try {
    for (const r of qAwsMarketplace.all()) {
      const n = Number(r.n) || 0, usd = Number(r.usd) || 0;
      out.count += n; out.usd += usd;
      if (!r.internal) { out.externalCount += n; out.externalUsd += usd; }
    }
  } catch { /* an unreadable ledger reads as no AWS sales */ }
  out.usd = +out.usd.toFixed(6); out.externalUsd = +out.externalUsd.toFixed(6);
  return out;
}

// Lightning sales (src/lightning-rail.js): paid in sats before the run and
// booked at the USD quote on the usdc rail, network "lightning", no payer, the
// invoice's payment hash as the tx. One wire per surface (LIGHTNING_WIRES:
// x402 lnbtc, L402, MPP). No chain carries them, so the revenue ledger's chain
// scan never sees one: the revenue figures read them here. Aggregates per
// wire, ours and others' apart, plus our own newest payment hash per wire (an
// outside buyer's hash is never read, as the MPP view lists only ours).
const LIGHTNING_SALE_WIRES = Object.freeze(Object.values(LIGHTNING_WIRES));
const LIGHTNING_WIRES_SQL = `(${LIGHTNING_SALE_WIRES.map((w) => `'${w}'`).join(", ")})`;
const qLightningByWire = db.prepare(`
  SELECT wire, internal, COUNT(*) AS n, SUM(price_usd) AS usd, MAX(ts) AS last_ts FROM sales
  WHERE wire IN ${LIGHTNING_WIRES_SQL} AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} GROUP BY wire, internal`);
const qLightningOwnNewest = db.prepare(`
  SELECT wire, tx FROM (
    SELECT wire, tx, ROW_NUMBER() OVER (PARTITION BY wire ORDER BY ts DESC, id DESC) AS rn
    FROM sales WHERE wire IN ${LIGHTNING_WIRES_SQL} AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND internal = 1 AND tx IS NOT NULL
  ) WHERE rn = 1`);
const qLightningDaily = db.prepare(`
  SELECT date(ts / 1000, 'unixepoch') AS day, wire, internal, COUNT(*) AS n, SUM(price_usd) AS usd FROM sales
  WHERE wire IN ${LIGHTNING_WIRES_SQL} AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} GROUP BY day, wire, internal ORDER BY day`);

/** Every Lightning sale by wire: { count, usd, externalCount, externalUsd,
 *  byWire: { [wire]: { count, external, internal, externalUsd, lastAt,
 *  lastExternalAt, ownHash } } }. count and usd include our own. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function lightningSales() {
  const byWire = Object.fromEntries(LIGHTNING_SALE_WIRES.map((w) => [w, { count: 0, external: 0, internal: 0, externalUsd: 0, lastAt: null, lastExternalAt: null, ownHash: null }]));
  const out = { count: 0, usd: 0, externalCount: 0, externalUsd: 0, byWire };
  try {
    for (const r of qLightningByWire.all()) {
      const e = byWire[r.wire];
      if (!e) continue;
      const n = Number(r.n) || 0, usd = Number(r.usd) || 0;
      const last = Number(r.last_ts) ? new Date(Number(r.last_ts)).toISOString() : null;
      e.count += n; out.count += n; out.usd += usd;
      if (r.internal) e.internal += n;
      else {
        e.external += n; e.externalUsd = +(e.externalUsd + usd).toFixed(6);
        out.externalCount += n; out.externalUsd += usd;
        if (last && (!e.lastExternalAt || last > e.lastExternalAt)) e.lastExternalAt = last;
      }
      if (last && (!e.lastAt || last > e.lastAt)) e.lastAt = last;
    }
    for (const r of qLightningOwnNewest.all()) if (byWire[r.wire]) byWire[r.wire].ownHash = String(r.tx);
  } catch { /* an unreadable ledger reads as no Lightning sales */ }
  out.usd = +out.usd.toFixed(6); out.externalUsd = +out.externalUsd.toFixed(6);
  return out;
}

/** Lightning sales per UTC day as /api/revenue/daily rows (chain "lightning"):
 *  the MPP wire's share in the ext/intMpp fields, the L402 wire's in
 *  ext/intOtherWire (neither x402 nor MPP), no self-funding share. */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function lightningDailyRevenue() {
  const days = new Map();
  try {
    for (const r of qLightningDaily.all()) {
      const d = days.get(r.day) || {
        day: r.day, chain: "lightning", extUsd: 0, extTx: 0, intUsd: 0, intTx: 0,
        extMppUsd: 0, extMppTx: 0, intMppUsd: 0, intMppTx: 0,
        extSorUsd: 0, extSorTx: 0, intSorUsd: 0, intSorTx: 0,
        extOtherWireUsd: 0, extOtherWireTx: 0, intOtherWireUsd: 0, intOtherWireTx: 0,
      };
      const side = r.internal ? "int" : "ext";
      const n = Number(r.n) || 0, usd = Number(r.usd) || 0;
      d[`${side}Usd`] += usd; d[`${side}Tx`] += n;
      if (r.wire === LIGHTNING_WIRES.mpp) { d[`${side}MppUsd`] += usd; d[`${side}MppTx`] += n; }
      if (r.wire === LIGHTNING_WIRES.l402) { d[`${side}OtherWireUsd`] += usd; d[`${side}OtherWireTx`] += n; }
      days.set(r.day, d);
    }
  } catch { return []; }
  const fix = (v) => +v.toFixed(6);
  return [...days.values()].map((d) => ({ ...d, extUsd: fix(d.extUsd), intUsd: fix(d.intUsd), extMppUsd: fix(d.extMppUsd), intMppUsd: fix(d.intMppUsd), extOtherWireUsd: fix(d.extOtherWireUsd), intOtherWireUsd: fix(d.intOtherWireUsd) }));
}

// ---------------------------------------------------------------------------
// Public receipts for the metered tier (GET /api/proof, /proof).
//
// Shape is deliberately NOT a purchase feed (the mppSales lesson: tool + price
// + timestamp per row is a customer's buying pattern). It is aggregates plus
// ONE latest external row and ONE latest internal (canary) row, never a payer.
// Only the canary row carries its settle tx (a hash names its payer on chain).
const qProofAgg = db.prepare(`
  SELECT COUNT(*) AS n, SUM(price_usd) AS settled, SUM(quote_usd) AS quoted,
         SUM(CASE WHEN quote_usd IS NOT NULL THEN 1 ELSE 0 END) AS quoted_n
  FROM sales WHERE slug = ? AND internal = ? AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL}`);
const qProofLatest = db.prepare(`
  SELECT ts, price_usd, quote_usd, network, tx, wire, rail
  FROM sales WHERE slug = ? AND internal = ? AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL}
  ORDER BY ts DESC LIMIT 1`);
const qMeteredExtWindow = db.prepare(`
  SELECT COUNT(*) AS n, COUNT(DISTINCT payer) AS buyers, SUM(price_usd) AS settled, MAX(ts) AS last_ts
  FROM sales WHERE slug = ? AND internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?`);
/** External metered settlements in a window: counts only, never a roster. The
 *  weekly number the distribution work is measured by (PostHog mirror:
 *  "External metered buyers per week"). */
// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function meteredExternal({ days = 7, slug = "v1-chat-metered" } = {}) {
  const r = qMeteredExtWindow.get(slug, Date.now() - days * 86_400_000) || {};
  return { days, slug, settlements: Number(r.n) || 0, buyers: Number(r.buyers) || 0, settledUsd: +Number(r.settled || 0).toFixed(6), lastAt: r.last_ts ? new Date(r.last_ts).toISOString() : null };
}

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function proofFeed({ slug = "v1-chat-metered" } = {}) {
  const side = (internal) => {
    const a = qProofAgg.get(slug, internal ? 1 : 0) || {};
    const l = qProofLatest.get(slug, internal ? 1 : 0) || null;
    // External rows carry the hour, not the second: /api/revenue/mpp withholds
    // per-tx timestamps for the same reason, and the block explorer already
    // has the exact time for anyone who wants it. Our own canary row keeps it.
    const at = new Date(l ? l.ts : 0);
    if (l && !internal) at.setUTCMinutes(0, 0, 0);
    const row = l ? {
      at: at.toISOString(),
      atPrecision: internal ? "second" : "hour",
      settledUsd: +Number(l.price_usd).toFixed(6),
      quoteUsd: l.quote_usd == null ? null : +Number(l.quote_usd).toFixed(6),
      underQuote: l.quote_usd == null ? null : Number(l.price_usd) <= Number(l.quote_usd) + 1e-9,
      network: l.network, wire: l.wire, rail: l.rail,
      // A Circle Gateway batched row settled off chain: its tx is Gateway's
      // transaction id, and no block explorer resolves it.
      settlement: settlementKindOf(l.wire), settledOffChain: settlementKindOf(l.wire) === "offchain",
      // An outside buyer's tx hash resolves to that buyer's wallet on chain,
      // so only our own canary row carries one; the external row is the
      // amount, the quote and the hour.
      tx: internal ? l.tx : null,
      txWithheld: !internal,
    } : null;
    return {
      count: Number(a.n) || 0,
      settledUsd: +Number(a.settled || 0).toFixed(6),
      quotedUsd: a.quoted == null ? null : +Number(a.quoted).toFixed(6),
      quotedCount: Number(a.quoted_n) || 0,
      latest: row,
    };
  };
  const week = meteredExternal({ days: 7, slug });
  return { slug, persistent: salesPersistent, external: { ...side(false), buyers7d: week.buyers, settlements7d: week.settlements }, internal: side(true), generatedAt: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// Weekly OUTSIDE MPP agents (operator-only, counts only).
//
// Distinct external payers per UTC week (weeks start Monday 00:00 UTC) on the
// MPP wires, split by method, beside the same series over every paying rail
// for comparison. `internal` is this table's own classification (canary,
// Tempo volume runner, burners, heartbeat), never recomputed here. A payer is
// "new" in the week of its FIRST payment in that scope across ALL history,
// not the charted window, so nobody is relabelled new when the window moves.
// Payer strings are already normalized at record time (EVM lowercase), so one
// wallet paying over Tempo and over the Base evm challenge is one agent.
// Addresses never leave this function.
const WEEK_MS = 7 * 86_400_000;
const WEEK_EPOCH_MS = 4 * 86_400_000; // 1970-01-05, a Monday
export const MPP_AGENT_METHODS = Object.freeze({
  "mpp-tempo": "tempoCharge",
  "mpp-tempo-subscription": "tempoSubscription",
  "mpp": "evm",
});
const MPP_AGENT_WIRES_SQL = `(${Object.keys(MPP_AGENT_METHODS).map((w) => `'${w}'`).join(", ")})`;
const qAgentRowsAll = db.prepare(`
  SELECT CAST((ts - ${WEEK_EPOCH_MS}) / ${WEEK_MS} AS INTEGER) AS wk, payer, wire,
         COUNT(*) AS n, SUM(${SALE_AMOUNT_SQL}) AS usd
  FROM sales WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND ts >= ?
  GROUP BY wk, payer, wire`);
const qAgentFirstAll = db.prepare(`
  SELECT payer, MIN(ts) AS first_ts FROM sales
  WHERE internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND payer IS NOT NULL GROUP BY payer`);
const qAgentFirstMpp = db.prepare(`
  SELECT payer, MIN(ts) AS first_ts FROM sales
  WHERE internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND payer IS NOT NULL AND wire IN ${MPP_AGENT_WIRES_SQL} GROUP BY payer`);

// The current week's distinct MPP agents alone (the operator's sales page):
// mppAgentsWeekly also reads every payer's first payment across all history
// for its new/returning split, two whole-ledger scans that held the loop for
// tens of milliseconds per read. This count needs neither: one range read of
// the week on the (internal, ts) index.
const qMppAgentsInWeek = db.prepare(`
  SELECT COUNT(DISTINCT payer) AS n FROM sales
  WHERE internal = 0 AND rail IN ${PAYING_RAILS_SQL} AND ${ONCE_SQL} AND wire IN ${MPP_AGENT_WIRES_SQL}
    AND payer IS NOT NULL AND payer <> '' AND ts >= ? AND ts < ?`);
/** mppAgentsWeekly({ weeks: 1, now }).weeks[0].distinctAgents, read without the history scans. */
export function mppAgentsThisWeek(now = Date.now()) {
  const start = weekStartOf(now);
  return qMppAgentsInWeek.get(start, start + WEEK_MS)?.n ?? 0;
}

export function weekStartOf(ts) {
  return Math.floor((ts - WEEK_EPOCH_MS) / WEEK_MS) * WEEK_MS + WEEK_EPOCH_MS;
}

// Database mode: reads the in-memory mirror; exact for this process's landed writes, at most REFRESH_MS (15 s) behind another container's.
export function mppAgentsWeekly({ weeks = 12, now = Date.now() } = {}) {
  const n = Math.max(1, Math.min(104, Math.floor(Number(weeks)) || 12));
  const currentWk = Math.floor((now - WEEK_EPOCH_MS) / WEEK_MS);
  const firstWk = currentWk - n + 1;
  const since = firstWk * WEEK_MS + WEEK_EPOCH_MS;
  const firstAll = new Map(qAgentFirstAll.all().map((r) => [r.payer, r.first_ts]));
  const firstMpp = new Map(qAgentFirstMpp.all().map((r) => [r.payer, r.first_ts]));
  const blank = () => ({ agents: new Set(), payments: 0, usd: 0, unattributedPayments: 0 });
  const buckets = new Map();
  for (let wk = firstWk; wk <= currentWk; wk++) {
    buckets.set(wk, { all: blank(), mpp: blank(), byMethod: Object.fromEntries(Object.values(MPP_AGENT_METHODS).map((m) => [m, blank()])) });
  }
  const add = (b, payer, cnt, usd) => {
    b.payments += cnt; b.usd += usd;
    if (payer) b.agents.add(payer); else b.unattributedPayments += cnt;
  };
  for (const r of qAgentRowsAll.all(since)) {
    const b = buckets.get(r.wk);
    if (!b) continue;
    const cnt = Number(r.n) || 0, usd = Number(r.usd) || 0;
    add(b.all, r.payer, cnt, usd);
    const method = Object.hasOwn(MPP_AGENT_METHODS, r.wire || "") ? MPP_AGENT_METHODS[r.wire] : null;
    if (method) { add(b.mpp, r.payer, cnt, usd); add(b.byMethod[method], r.payer, cnt, usd); }
  }
  const shape = (b, weekStart, firsts) => {
    let newAgents = 0;
    if (firsts) for (const p of b.agents) { const f = firsts.get(p); if (f !== undefined && f >= weekStart) newAgents++; }
    const out = { distinctAgents: b.agents.size, payments: b.payments, usd: +b.usd.toFixed(6), unattributedPayments: b.unattributedPayments };
    if (firsts) Object.assign(out, { newAgents, returningAgents: b.agents.size - newAgents });
    return out;
  };
  const mpp = [], all = [];
  for (const [wk, b] of buckets) {
    const weekStart = wk * WEEK_MS + WEEK_EPOCH_MS;
    const iso = new Date(weekStart).toISOString().slice(0, 10);
    const row = { weekStart: iso, ...shape(b.mpp, weekStart, firstMpp), byMethod: {} };
    for (const [m, mb] of Object.entries(b.byMethod)) row.byMethod[m] = shape(mb, weekStart, null);
    mpp.push(row);
    all.push({ weekStart: iso, ...shape(b.all, weekStart, firstAll) });
  }
  return {
    weeks: mpp,
    allRails: { weeks: all },
    methods: { ...MPP_AGENT_METHODS },
    window: { weeks: n, from: new Date(since).toISOString().slice(0, 10), weekStartsOn: "Monday 00:00 UTC", currentWeekPartial: true },
    scope: "External payers only (the ledger's internal=0 on paying rails). newAgents = first payment in that scope across all history; an agent paying on several MPP methods counts once in the MPP total and once in each method row. unattributedPayments are payments with no recorded payer, counted in payments/usd but never as agents.",
    persistent: salesPersistent,
    generatedAt: new Date(now).toISOString(),
  };
}

// The buyer scorecard's monthly figures (src/scorecard.js, GET /api/scorecard):
// outside paying wallets per UTC calendar month, how many of them paid in an
// earlier month too or on two or more days of the month, and settled calls and
// USD by network. Rows counted: internal = 0 (the heartbeat token and our
// wallets at record time), a paying rail, a recorded paying wallet, and a payer
// outside every wallet of ours read again now (BURNERS: canary and burner
// wallets and the spending wallets the router buys with), so a row recorded
// before a wallet joined the set is left out too. The whole ledger is read one
// page of row ids at a time (bounded work per page, spread over event-loop
// turns by runStepsAsync): rows before the window only answer "paid before".
// Wallet sets never leave this function: a network (keyed by `networkKey`)
// with fewer than `minGroup` wallets in a month is folded into one "other"
// row, and the smallest named network joins it until that row holds
// `minGroup` or more, so no row's calls or USD are one or two wallets' own.
// Sample settlements are the month's first `samples` rows by ledger id whose
// transaction `sampleOk(network, tx)` accepts (never a Circle Gateway batch
// id), the same pick on every read; settlementsWithTx counts the month's rows
// that carry a transaction. The sample read runs only on a page holding rows
// of a month that still lacks its samples.
const SCORECARD_ROWS = `FROM sales NOT INDEXED
  WHERE id >= ? AND id < ? AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL} AND payer IS NOT NULL
    AND payer NOT IN (SELECT value FROM json_each(?))`;
const qScorecardPriorPage = db.prepare(`SELECT DISTINCT payer ${SCORECARD_ROWS} AND ts < ?`).pluck();
const qScorecardPage = db.prepare(`
  SELECT payer, network, CAST(ts / 86400000 AS INTEGER) AS day, COUNT(*) AS n,
         SUM(CAST(ROUND(${SALE_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano,
         SUM(CASE WHEN tx IS NOT NULL AND (wire IS NULL OR wire <> '${GATEWAY_WIRE}') THEN 1 ELSE 0 END) AS with_tx
  ${SCORECARD_ROWS} AND ts >= ? AND ts < ?
  GROUP BY payer, network, day`);
// (A sample is a direct sale's own settlement: a marketplace sale's
// transaction is the split contract's, and is never published as a sample.)
const qScorecardTxPage = db.prepare(`
  SELECT ts, network, tx ${SCORECARD_ROWS} AND ts >= ? AND ts < ?
    AND tx IS NOT NULL AND (wire IS NULL OR wire <> '${GATEWAY_WIRE}') AND ${PUBLIC_RAIL_SQL}
  ORDER BY id`);
const qAllIdSpan = db.prepare("SELECT MIN(id) AS lo, MAX(id) AS hi FROM sales");
function* buyerScorecardSteps({ now = Date.now(), months = 7, minGroup = 3, samples = 3, sampleOk = () => true, networkKey = canonRail } = {}) {
  const d = new Date(now);
  const keys = [];
  for (let i = months - 1; i >= 0; i--) keys.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  const windowStart = Date.parse(`${keys[0]}-01T00:00:00Z`);
  const burners = JSON.stringify([...BURNERS]);
  const before = new Set(); // payers with a paid row before the window
  const firstDay = new Map(); // payer -> first paying day inside the window
  const month = new Map(keys.map((k) => [k, { payerDays: new Map(), nets: new Map(), calls: 0, nano: 0, withTx: 0, txs: [] }]));
  // Month of a UTC day number by comparison with the months' first days (no date object per row).
  const startDays = keys.map((k) => Math.floor(Date.parse(`${k}-01T00:00:00Z`) / 86_400_000));
  const monthOfDay = (day) => { let i = startDays.length - 1; while (i >= 0 && day < startDays[i]) i--; return i < 0 ? null : keys[i]; };
  const { lo, hi } = qAllIdSpan.get() || {};
  if (lo != null && hi != null) {
    for (let a = lo; a <= hi; a += SUMMARY_PAGE_IDS) {
      const b = Math.min(a + SUMMARY_PAGE_IDS, hi + 1);
      for (const p of qScorecardPriorPage.all(a, b, burners, windowStart)) before.add(p);
      const wanting = new Set();
      for (const r of qScorecardPage.all(a, b, burners, windowStart, now)) {
        const day = Number(r.day);
        const f = firstDay.get(r.payer);
        if (f === undefined || day < f) firstDay.set(r.payer, day);
        const key = monthOfDay(day);
        const m = key && month.get(key);
        if (!m) continue;
        let days = m.payerDays.get(r.payer);
        if (!days) m.payerDays.set(r.payer, (days = new Set()));
        days.add(day);
        const nk = networkKey(r.network);
        let net = m.nets.get(nk);
        if (!net) m.nets.set(nk, (net = { payers: new Set(), calls: 0, nano: 0 }));
        net.payers.add(r.payer);
        net.calls += r.n; net.nano += Number(r.nano) || 0;
        m.calls += r.n; m.nano += Number(r.nano) || 0;
        m.withTx += Number(r.with_tx) || 0;
        if (r.with_tx > 0 && m.txs.length < samples) wanting.add(key);
      }
      if (wanting.size) {
        for (const r of qScorecardTxPage.all(a, b, burners, windowStart, now)) {
          const m = month.get(monthOfDay(Math.floor(r.ts / 86_400_000)));
          if (m && m.txs.length < samples && sampleOk(r.network, String(r.tx))) m.txs.push({ network: r.network, tx: String(r.tx) });
        }
      }
      if (pageCostForTests) pageCostForTests();
      yield;
    }
  }
  const rows = [];
  for (const k of keys) {
    const m = month.get(k);
    const monthStartDay = Math.floor(Date.parse(`${k}-01T00:00:00Z`) / 86_400_000);
    let returning = 0, multiDay = 0;
    for (const [p, days] of m.payerDays) {
      if (before.has(p) || firstDay.get(p) < monthStartDay) returning++;
      if (days.size >= 2) multiDay++;
    }
    // Fold small networks: never a row whose figures are one or two wallets' own.
    const named = [...m.nets].map(([network, v]) => ({ network, ...v })).sort((x, y) => y.payers.size - x.payers.size || y.calls - x.calls || (x.network < y.network ? -1 : 1));
    const kept = named.filter((n) => n.payers.size >= minGroup);
    let folded = named.filter((n) => n.payers.size < minGroup);
    const foldedPayers = () => { const s = new Set(); for (const n of folded) for (const p of n.payers) s.add(p); return s; };
    while (folded.length && kept.length && foldedPayers().size < minGroup) folded = [...folded, kept.pop()];
    const networks = kept.map((n) => ({ network: n.network, wallets: n.payers.size, calls: n.calls, usd: nanoToUsd4(n.nano) }));
    if (folded.length) {
      const fp = foldedPayers();
      networks.push({ network: "other", networks: folded.map((n) => n.network).sort(), wallets: fp.size, calls: folded.reduce((s, n) => s + n.calls, 0), usd: nanoToUsd4(folded.reduce((s, n) => s + n.nano, 0)) });
    }
    rows.push({ month: k, wallets: m.payerDays.size, returningWallets: returning, multiDayWallets: multiDay, calls: m.calls, usd: nanoToUsd4(m.nano), networks, samples: m.txs, settlementsWithTx: m.withTx });
    // One month's fold walks every payer of that month: a turn of its own.
    yield;
  }
  return { months: rows, windowStart, now };
}
/** The buyer scorecard's monthly aggregates (see buyerScorecardSteps). Spread
 *  over event-loop turns on elapsed time. Database mode: the mirror. */
export function buyerScorecardAsync(opts = {}) { return runStepsAsync(buyerScorecardSteps(opts)); }
/** The same answer in one pass (tests). */
export function buyerScorecard(opts = {}) { return runSteps(buyerScorecardSteps(opts)); }

// Operator heap read (/__operator/heap.json `stores`).
registerSqliteStore("sales-ledger.db", () => db, { note: "sales ledger (in memory with a state database)" });
registerSqliteStore("sales-ledger.fileDb", () => fileDb, { note: "sales ledger write-through file" });
registerMemoryStore("sales-ledger.answerDigests", () => qAnswerDigests, { note: "answer digests" });

// ---------------------------------------------------------------------------
// The operator scoreboard's ledger half (src/scoreboard.js; operator only,
// computed on read, nothing stored). Outside sales on the counted rails, as
// the funnel reads them (internal = 0: our wallets, the router's spending
// wallets, burners and signed probes are already out).
//   weekPayers      the week's paying wallets with their dollars and paying
//                   days, handed to the operator resolver and never answered
//   concentration   over the `days` window: outside dollars, paying wallets,
//                   tools sold, the largest wallet's and the largest tool's
//                   share of the dollars, and that tool's slug (ours)
//   newPayersPerDay wallets whose first counted sale ever falls on that day,
//                   a sale on `excludeNetworks` (Arc by default) not counted
// One paged pass (windowPages) plus one index read per wallet of the window.
const SCOREBOARD_STEP = 200;
const qScoreboardPage = db.prepare(`
  SELECT (ts / 86400000) AS d, slug, network, payer, COUNT(*) AS n,
         SUM(CAST(ROUND(${SALE_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL}
  GROUP BY d, slug, network, payer`);
function* scoreboardLedgerSteps({ days = 30, weekDays = 7, now = Date.now(), excludeNetworks = ["eip155:5042"] } = {}) {
  const n = Math.max(1, Math.min(FUNNEL_MAX_DAYS, Math.floor(Number(days)) || 30));
  const w = Math.max(1, Math.min(n, Math.floor(Number(weekDays)) || 7));
  const today = Math.floor(now / 86_400_000);
  const from = today - n; // whole days [from, today)
  const weekFrom = today - w;
  const since = from * 86_400_000;
  const excluded = new Set((excludeNetworks || []).map((x) => String(x).toLowerCase()));
  const byPayer = new Map(); // payer -> nano (window)
  const bySlug = new Map(); // slug -> nano (window)
  const firstDay = new Map(); // payer -> first day in the window on a counted network
  const week = new Map(); // payer -> { nano, days:Set }
  let totalNano = 0;
  yield* windowPages(since, (a, b) => {
    for (const r of qScoreboardPage.all(a, b, since)) {
      const d = Number(r.d);
      if (d < from || d >= today) continue;
      const nano = Number(r.nano) || 0;
      totalNano += nano;
      bySlug.set(r.slug, (bySlug.get(r.slug) || 0) + nano);
      if (!r.payer) continue;
      byPayer.set(r.payer, (byPayer.get(r.payer) || 0) + nano);
      if (!excluded.has(String(r.network || "").toLowerCase())) {
        const f = firstDay.get(r.payer);
        if (f === undefined || d < f) firstDay.set(r.payer, d);
      }
      if (d >= weekFrom) {
        const e = week.get(r.payer) || { nano: 0, days: new Set() };
        e.nano += nano; e.days.add(d);
        week.set(r.payer, e);
      }
    }
  });
  const newByDay = new Map();
  let i = 0;
  for (const [payer, d] of firstDay) {
    if (!qPaidBefore.get(payer, since)) newByDay.set(d, (newByDay.get(d) || 0) + 1);
    if (++i % SCOREBOARD_STEP === 0) yield;
  }
  const top = (m) => { let k = null, v = 0; for (const [kk, vv] of m) if (vv > v) { k = kk; v = vv; } return { k, v }; };
  const tp = top(byPayer), ts = top(bySlug);
  const newPayersPerDay = [];
  for (let d = from; d < today; d++) newPayersPerDay.push({ day: dayKey(d), newPayers: newByDay.get(d) || 0 });
  return {
    window: { days: n, from: dayKey(from), to: dayKey(today - 1) },
    week: { days: w, from: dayKey(weekFrom), to: dayKey(today - 1) },
    weekPayers: [...week].map(([payer, e]) => ({ payer, usd: nanoToUsd4(e.nano), days: e.days.size })),
    concentration: {
      outsideUsd: nanoToUsd4(totalNano),
      payingWallets: byPayer.size,
      toolsSold: bySlug.size,
      topWalletShare: totalNano ? +(tp.v / totalNano).toFixed(4) : null,
      topToolShare: totalNano ? +(ts.v / totalNano).toFixed(4) : null,
      topTool: ts.k,
    },
    newPayersPerDay,
    newPayersExcludedNetworks: [...excluded],
  };
}
/** The scoreboard's ledger half (see above), synchronously. */
export function scoreboardLedger(opts = {}) { return runSteps(scoreboardLedgerSteps(opts)); }
/** scoreboardLedger across event-loop turns (same answer). */
export function scoreboardLedgerAsync(opts = {}) { return runStepsAsync(scoreboardLedgerSteps(opts)); }


// ---------------------------------------------------------------------------
// What a seller who may advertise here is told of our buyers
// (src/ad-audience.js): the paid tool calls of outside buyers in [from, to),
// and how many wallets paid for them. Two numbers and no address leave here.
// A purchase on a card page (rail card: a report, a subscription, an ad) and a
// subscription's recurring payment are no tool call, and a row that moved no
// money is no paid one. A credits row's payer is a key, not a wallet.
const qAudiencePage = db.prepare(`
  SELECT rail, payer, COUNT(*) AS n
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND rail <> 'card' AND ${SALE_AMOUNT_SQL} > 0
    AND (wire IS NULL OR wire <> 'mpp-tempo-subscription') AND ts < ?
  GROUP BY rail, payer`);
function* outsideAudienceSteps({ from, to }) {
  let calls = 0;
  const wallets = new Set();
  yield* windowPages(from, (a, b) => {
    for (const r of qAudiencePage.all(a, b, from, to)) {
      const wallet = r.payer ? String(r.payer).replace(/^tempo:/, "") : null, evm = wallet && /^0x[0-9a-f]{40}$/i.test(wallet);
      const key = evm ? wallet.toLowerCase() : wallet;
      if (key && BURNERS.has(key)) continue;
      calls += Number(r.n) || 0;
      if (key && r.rail !== "credits") wallets.add(key);
    }
  });
  return { calls, wallets: wallets.size };
}
/** `{ calls, wallets }` in [from, to), across event-loop turns. */
export function outsideAudienceAsync(opts) { return runStepsAsync(outsideAudienceSteps(opts)); }

// ---------------------------------------------------------------------------
// Wallets by week (operator only, counts only, computed on read): the paying
// wallets of each UTC week (Monday), in all and per label (src/wallet-labels.js;
// the rules are a private setting, none by default). Our own wallets are out by
// the internal mark and by address. One paged pass over the weeks plus the
// setting's lookback, and one index read per wallet for an earlier sale.
export const WALLET_WEEKS_MAX = 12;
const qBuyerDayPage = db.prepare(`
  SELECT (ts / 86400000) AS d, payer, slug, COALESCE(network, rail) AS network, COUNT(*) AS n, MAX(CASE WHEN buyer_origin = '${CHECKER_ORIGIN}' THEN 1 ELSE 0 END) AS checker
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND payer IS NOT NULL AND ts <= ?
  GROUP BY d, payer, slug, network`);
function* walletsByWeekSteps({ weeks = 8, now = Date.now(), settings = walletLabelRules() } = {}) {
  const n = Math.max(1, Math.min(WALLET_WEEKS_MAX, Math.floor(Number(weeks)) || 8));
  const today = Math.floor(now / 86_400_000);
  const monday = today - ((new Date(today * 86_400_000).getUTCDay() + 6) % 7);
  const firstWeek = monday - 7 * (n - 1);
  const since = Math.min(firstWeek, firstWeek + 7 - settings.lookbackDays) * 86_400_000;
  const wallets = new Map(); // payer -> { firstDay, days: Map<day, { calls, tools, networks, checker }> }
  yield* windowPages(since, (a, b) => {
    for (const r of qBuyerDayPage.all(a, b, since, now)) {
      const payer = String(r.payer);
      if (BURNERS.has(payer) || BURNERS.has(payer.toLowerCase())) continue;
      const d = Number(r.d);
      let w = wallets.get(payer);
      if (!w) wallets.set(payer, (w = { firstDay: d, days: new Map() }));
      if (d < w.firstDay) w.firstDay = d;
      let e = w.days.get(d);
      if (!e) w.days.set(d, (e = { calls: 0, tools: new Set(), networks: new Set(), checker: false }));
      e.calls += Number(r.n) || 0;
      e.tools.add(r.slug); e.networks.add(canonRail(r.network));
      if (Number(r.checker)) e.checker = true;
    }
  });
  let i = 0;
  for (const [payer, w] of wallets) {
    if (qPaidBefore.get(payer, since)) w.firstDay = -Infinity;
    if (++i % FUNNEL_RETURNING_STEP === 0) yield;
  }
  const rows = [];
  for (let start = monday; start >= firstWeek; start -= 7) {
    const end = Math.min(start + 6, today);
    const labels = labelWallets(wallets, { endDay: end, settings });
    const count = () => ({ wallets: 0, repeatWallets: 0 });
    const row = {
      week: dayKey(start), partial: start === monday, ...count(),
      unlabeled: count(), checkers: count(),
      labels: Object.fromEntries(settings.rules.map((r) => [r.label, count()])),
    };
    for (const [payer, w] of wallets) {
      let paidDays = 0;
      for (let d = start; d <= end; d++) if (w.days.has(d)) paidDays++;
      if (!paidDays) continue;
      let checker = false;
      for (const [d, e] of w.days) if (e.checker && d <= end) { checker = true; break; }
      const label = labels.get(payer);
      for (const c of [row, checker ? row.checkers : label ? row.labels[label] : row.unlabeled]) { c.wallets++; if (paidDays >= 2) c.repeatWallets++; }
    }
    rows.push(row);
    yield;
  }
  return { weeks: rows, checkersRecorded: buyerOriginOn(), notes: Object.fromEntries(settings.rules.map((r) => [r.label, r.note])) };
}
/** Wallets by week (see above), synchronously. */
export function walletsByWeek(opts = {}) { return runSteps(walletsByWeekSteps(opts)); }
/** walletsByWeek across event-loop turns (same answer). */
export function walletsByWeekAsync(opts = {}) { return runStepsAsync(walletsByWeekSteps(opts)); }

/**
 * Retention (src/ledger-retention.js): the sales older than `cutoffMs`, and
 * the feedback bound to them. Counts only unless `apply` is true; with a state
 * database the rows go from the table, the mirror and the write-through file
 * alike. Resolves { due, removed }.
 */
export async function pruneSalesBefore(cutoffMs, { apply = false } = {}) {
  const cut = Math.floor(Number(cutoffMs));
  if (!Number.isFinite(cut) || cut <= 0) throw new Error("a cutoff time is required");
  if (USE_PG) {
    const due = Number((await stateQuery(`SELECT count(*)::bigint AS n FROM ${T("sales")} WHERE ts < $1`, [cut])).rows[0].n);
    if (!apply || !due) return { due, removed: 0 };
    await stateQuery(`DELETE FROM ${T("sale_feedback")} WHERE sale_id IN (SELECT id FROM ${T("sales")} WHERE ts < $1)`, [cut]);
    const r = await stateQuery(`DELETE FROM ${T("sales")} WHERE ts < $1`, [cut]);
    for (const h of [db, fileDb]) if (h) { try { h.prepare("DELETE FROM sale_feedback WHERE sale_id IN (SELECT id FROM sales WHERE ts < ?)").run(cut); h.prepare("DELETE FROM sales WHERE ts < ?").run(cut); } catch { /* the table is the record */ } }
    return { due, removed: r.rowCount };
  }
  const due = Number(db.prepare("SELECT count(*) AS n FROM sales WHERE ts < ? /* retention-view: every row past its period, whatever its rail */").get(cut).n);
  if (!apply || !due) return { due, removed: 0 };
  db.prepare("DELETE FROM sale_feedback WHERE sale_id IN (SELECT id FROM sales WHERE ts < ?)").run(cut);
  const removed = db.prepare("DELETE FROM sales WHERE ts < ?").run(cut).changes;
  return { due, removed };
}

// ---- operator sales views (/__operator/sales-by-tool.json, /__operator/sales-by-wallet.json)
// Outside sales only (internal = 0), counted rails (the private ones too, at
// what the buyer paid: SALE_AMOUNT_SQL), each row once (ONCE_SQL). A private
// rail is named as a public figure names it (publicRailName) and no row's
// payment id is returned. The whole-window reads walk the ledger a page of
// row ids at a time (windowPages, yielding between pages); the one-payer read
// walks that payer's rows through the payer index a page at a time.
export const OPERATOR_SALES_MAX_DAYS = 365;
const DAY = 86_400_000;
const qOpSlugPage = db.prepare(`
  SELECT slug, COUNT(*) AS n, SUM(CAST(ROUND(${SALE_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano, MAX(ts) AS last_ts
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} GROUP BY slug`);
const qOpSlugPayersPage = db.prepare(`
  SELECT DISTINCT slug, payer ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND payer IS NOT NULL`);
const qOpPayerSlugPage = db.prepare(`
  SELECT payer, slug, COUNT(*) AS n, SUM(CAST(ROUND(${SALE_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND payer IS NOT NULL GROUP BY payer, slug`);
const OP_PAYER_PAGE = 2000;
// INDEXED BY pins the payer seek: with no ANALYZE statistics SQLite would
// walk idx_sales_ext_ts over the whole window and sort it, once per page.
const qOpPayerRows = db.prepare(`
  SELECT id, ts, slug, rail, network, CAST(ROUND(${SALE_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER) AS nano
  FROM sales INDEXED BY idx_sales_payer WHERE payer IN (?, ?) AND ts >= ? AND id > ? AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND ${ONCE_SQL}
  ORDER BY id LIMIT ${OP_PAYER_PAGE}`);
export function operatorPayerRowsPlan() { return db.prepare(`EXPLAIN QUERY PLAN ${qOpPayerRows.source}`).all("a", "b", 0, 0).map((r) => r.detail); }
/** The window an operator sales view names: `days` 1..365 (default 30) or "all". Throws a 400. */
export function operatorSalesWindow({ days = 30, now = Date.now() } = {}) {
  const raw = days === undefined || days === null || days === "" ? 30 : days;
  if (String(raw).toLowerCase() === "all") return { days: "all", since: 0, from: null, to: new Date(now).toISOString() };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > OPERATOR_SALES_MAX_DAYS) throw Object.assign(new Error(`days must be a whole number from 1 to ${OPERATOR_SALES_MAX_DAYS}, or all`), { statusCode: 400 });
  return { days: n, since: now - n * DAY, from: new Date(now - n * DAY).toISOString(), to: new Date(now).toISOString() };
}
/** The spellings a payer is stored under: an EVM address in any case reads
 *  its lowercase form (and as written); anything else (base58, Stellar) only
 *  exactly as written, never case-folded. */
export function payerSpellings(payer) {
  const p = String(payer || "").trim();
  if (!p) return null;
  return /^0x[0-9a-fA-F]{40}$/.test(p) ? [p.toLowerCase(), p] : [p, p];
}
const isoOf = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
function* salesByToolSteps({ days = 30, q = "", categoryOf = () => null, now = Date.now() } = {}) {
  const w = operatorSalesWindow({ days, now });
  const acc = new Map(); // slug -> { n, nano, last, payers:Set }
  yield* windowPages(w.since, (a, b) => {
    for (const r of qOpSlugPage.all(a, b, w.since)) {
      const s = acc.get(r.slug) || { n: 0, nano: 0, last: 0, payers: new Set() };
      s.n += r.n; s.nano += Number(r.nano) || 0; s.last = Math.max(s.last, Number(r.last_ts) || 0);
      acc.set(r.slug, s);
    }
    for (const r of qOpSlugPayersPage.all(a, b, w.since)) acc.get(r.slug)?.payers.add(r.payer);
  });
  const needle = String(q || "").trim().toLowerCase().slice(0, 80);
  const tools = [];
  for (const [slug, s] of acc) {
    let category = null;
    try { category = categoryOf(slug) ?? null; } catch { category = null; }
    if (needle && !slug.toLowerCase().includes(needle) && !String(category || "").toLowerCase().includes(needle)) continue;
    tools.push({ slug, category, sales: s.n, revenueUsd: nanoToUsd4(s.nano), payers: s.payers.size, lastAt: isoOf(s.last) });
  }
  tools.sort((x, y) => y.sales - x.sales || y.revenueUsd - x.revenueUsd || (x.slug < y.slug ? -1 : 1));
  const total = tools.reduce((t, x) => ({ sales: t.sales + x.sales, nano: t.nano + Math.round(x.revenueUsd * NANO_PER_USD) }), { sales: 0, nano: 0 });
  return { days: w.days, from: w.from, to: w.to, q: needle || null, tools: tools.length, sales: total.sales, revenueUsd: nanoToUsd4(total.nano), rows: tools };
}
/** Every slug with outside sales in the window (no cap): sales, revenue at
 *  buyer price, distinct payers, last sale and category; `q` filters on slug
 *  or category. Yields between pages. */
export function operatorSalesByToolAsync(opts = {}) { return runStepsAsync(salesByToolSteps(opts)); }
function* salesByWalletSteps({ payer, days = 30, now = Date.now() } = {}) {
  const w = operatorSalesWindow({ days, now });
  const sp = payerSpellings(payer);
  if (!sp) throw Object.assign(new Error("payer is required"), { statusCode: 400 });
  const slugs = new Map(), rails = new Map(), daily = new Map();
  let after = 0, n = 0, nano = 0;
  for (;;) {
    const page = qOpPayerRows.all(sp[0], sp[1], w.since, after);
    for (const r of page) {
      after = r.id; n++; nano += Number(r.nano) || 0;
      const s = slugs.get(r.slug) || { sales: 0, nano: 0, first: r.ts, last: r.ts };
      s.sales++; s.nano += Number(r.nano) || 0; s.first = Math.min(s.first, r.ts); s.last = Math.max(s.last, r.ts);
      slugs.set(r.slug, s);
      const rk = `${publicRailName(r.rail)}\u0000${r.network ?? ""}`;
      const rv = rails.get(rk) || { rail: publicRailName(r.rail), network: r.network ?? null, sales: 0, nano: 0 };
      rv.sales++; rv.nano += Number(r.nano) || 0; rails.set(rk, rv);
      const day = new Date(r.ts).toISOString().slice(0, 10);
      daily.set(day, (daily.get(day) || 0) + 1);
    }
    yield;
    if (page.length < OP_PAYER_PAGE) break;
  }
  return {
    payer: String(payer).trim(), days: w.days, from: w.from, to: w.to, sales: n, revenueUsd: nanoToUsd4(nano),
    bySlug: [...slugs].map(([slug, s]) => ({ slug, sales: s.sales, revenueUsd: nanoToUsd4(s.nano), firstAt: isoOf(s.first), lastAt: isoOf(s.last) })).sort((x, y) => y.sales - x.sales || (x.slug < y.slug ? -1 : 1)),
    byRail: [...rails.values()].map((r) => ({ rail: r.rail, network: r.network, sales: r.sales, revenueUsd: nanoToUsd4(r.nano) })).sort((x, y) => y.sales - x.sales),
    daily: [...daily].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, sales]) => ({ day, sales })),
  };
}
function* topPayersSteps({ days = 30, limit = 20, now = Date.now() } = {}) {
  const w = operatorSalesWindow({ days, now });
  const lim = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 20));
  const acc = new Map(); // payer -> { n, nano, slugs: Map(slug -> n) }
  yield* windowPages(w.since, (a, b) => {
    for (const r of qOpPayerSlugPage.all(a, b, w.since)) {
      const p = acc.get(r.payer) || { n: 0, nano: 0, slugs: new Map() };
      p.n += r.n; p.nano += Number(r.nano) || 0; p.slugs.set(r.slug, (p.slugs.get(r.slug) || 0) + r.n);
      acc.set(r.payer, p);
    }
  });
  const rows = [...acc].sort((x, y) => y[1].n - x[1].n || y[1].nano - x[1].nano || (x[0] < y[0] ? -1 : 1)).slice(0, lim)
    .map(([payer, p]) => ({ payer, sales: p.n, revenueUsd: nanoToUsd4(p.nano), topSlugs: [...p.slugs].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, 3).map(([slug, sales]) => ({ slug, sales })) }));
  return { days: w.days, from: w.from, to: w.to, payers: acc.size, limit: lim, rows };
}
/** One payer's outside sales (per slug, per rail and network, per UTC day),
 *  or without a payer the top `limit` payers by sales with their top 3 slugs. */
export function operatorSalesByWalletAsync({ payer = null, days = 30, limit = 20, now = Date.now() } = {}) {
  return runStepsAsync(payer ? salesByWalletSteps({ payer, days, now }) : topPayersSteps({ days, limit, now }));
}

// ---- operator sales per buyer origin (/__operator/sales-by-origin.json)
// Outside sales (internal = 0), each row once, per origin. A sale on a channel
// the ledger already tells apart needs no header: the revenue sources' own
// rule (src/revenue-sources.js saleSourceOf) names it "marketplace" (the
// referral and marketplace rails) or "aws" (the AWS Marketplace rail), and
// the path column names a hosted connector sale "connector", on every row
// whatever its age (the path column predates this one). A direct-route sale (usdc and credits) reads its
// stored label (src/buyer-origin.js); a NULL label (rows before the column, or
// booked while no sources were loaded) reads "unrecorded". Card sales keep
// their own source count (cardSalesBySource) and are not read here. Per label: sales, distinct paying
// wallets, revenue at what the buyer paid, and new wallets (no outside sale on
// any counted rail before the window). Counts and totals only, no address.
// The window walk is a page of row ids at a time (windowPages); the new-wallet
// check is one (payer, ts) index read per wallet, yielding every
// FUNNEL_RETURNING_STEP wallets.
export const ORIGIN_RAILS = Object.freeze(["usdc", "credits"]);
const CHANNEL_ORIGINS = Object.freeze(["marketplace", "aws", "connector"]);
// The paths the hosted connector books a sale under (src/sale-path.js): its
// paid loopback replay ("mcp": every connector call paid by wallet or credits,
// the directory connector and its jobs among them) and its x402 transport.
const CONNECTOR_PATHS = new Set(["mcp", "x402-mcp"]);
/** The origin a sales row counts under, first that applies: "marketplace" or
 *  "aws" from its rail, "connector" from its stored path, else (a direct
 *  route) its stored label or "unrecorded"; null for a row not counted here. */
export function originOfSaleRow({ rail, network, wire, asset, via, origin } = {}) {
  const src = saleSourceOf({ rail, network, wire, asset })?.source;
  if (src === "marketplace" || src === "aws") return src;
  if (!ORIGIN_RAILS.includes(String(rail || ""))) return null;
  if (CONNECTOR_PATHS.has(salePathGroup(via))) return "connector";
  return cleanBuyerOrigin(origin) || BUYER_ORIGIN_UNRECORDED;
}
const qOriginPage = db.prepare(`
  SELECT rail, network, wire, asset, via, buyer_origin AS origin, payer, COUNT(*) AS n, SUM(CAST(ROUND(${SALE_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER)) AS nano
  ${WINDOW_PAGE} AND internal = 0 AND rail IN ${COUNTED_RAILS_SQL} AND rail NOT IN ('card') GROUP BY rail, network, wire, asset, via, buyer_origin, payer`);
function* salesByOriginSteps({ days = 30, now = Date.now() } = {}) {
  const w = operatorSalesWindow({ days, now });
  const acc = new Map(); // label -> { n, nano, payers:Set, noPayer }
  yield* windowPages(w.since, (a, b) => {
    for (const r of qOriginPage.all(a, b, w.since)) {
      const label = originOfSaleRow(r);
      if (!label) continue;
      const e = acc.get(label) || { n: 0, nano: 0, payers: new Set(), noPayer: 0 };
      e.n += Number(r.n) || 0; e.nano += Number(r.nano) || 0;
      if (r.payer) e.payers.add(r.payer); else e.noPayer += Number(r.n) || 0;
      acc.set(label, e);
    }
  });
  const isNew = new Map(); // payer -> bool, read once whatever label it bought under
  let read = 0;
  for (const e of acc.values()) for (const p of e.payers) {
    if (isNew.has(p)) continue;
    isNew.set(p, w.since <= 0 ? true : !qPaidBefore.get(p, w.since));
    if (++read % FUNNEL_RETURNING_STEP === 0) yield;
  }
  const origins = [...acc].map(([origin, e]) => ({
    origin, sales: e.n, payers: e.payers.size, newPayers: [...e.payers].filter((p) => isNew.get(p)).length,
    revenueUsd: nanoToUsd4(e.nano), ...(e.noPayer ? { salesWithoutPayer: e.noPayer } : {}),
  })).sort((x, y) => y.sales - x.sales || y.revenueUsd - x.revenueUsd || (x.origin < y.origin ? -1 : 1));
  const all = new Set(); for (const e of acc.values()) for (const p of e.payers) all.add(p);
  const sales = origins.reduce((t, o) => t + o.sales, 0);
  const nano = [...acc.values()].reduce((t, e) => t + e.nano, 0);
  return { days: w.days, from: w.from, to: w.to, channels: [...CHANNEL_ORIGINS], sales, payers: all.size, newPayers: [...all].filter((p) => isNew.get(p)).length, revenueUsd: nanoToUsd4(nano), origins };
}
/** Outside sales per buyer origin over the window (operator only); yields between pages. */
export function operatorSalesByOriginAsync({ days = 30, now = Date.now() } = {}) { return runStepsAsync(salesByOriginSteps({ days, now })); }

// ---- operator sales range (/__operator/sales-range.json)
// Itemized rows for a window of at most OPERATOR_RANGE_MAX_DAYS, in ts order,
// with each row's settle tx, so a named charge can be found by date and payer
// (and then booked by tx through /__operator/refunds/backfill-sales). Reads
// only: the SQLite file, or in database mode the mirror of the tables (the
// same rows every other reader reads). Every value is a bound parameter. The
// walk reads at most RANGE_PAGE rows per query through a ts (or payer) index
// and filters in JS, so a filter that matches little never turns one query
// into a scan of the window; it yields between pages and stops at
// RANGE_SCAN_MAX rows or RANGE_WALL_MS, answering a cursor to read on.
// Counted rails only (as the other operator views), each settlement once
// (ONCE_SQL); a private rail is named as a public figure names it and its
// payment id is not returned.
export const OPERATOR_RANGE_MAX_DAYS = 31;
export const OPERATOR_RANGE_MAX_LIMIT = 1000;
const OPERATOR_RANGE_DEFAULT_LIMIT = 200;
let RANGE_PAGE = 2000;
let RANGE_SCAN_MAX = 250_000;
let RANGE_WALL_MS = 3000;
/** Test hook: a smaller page, scan cap or time cap for the range walk (no argument restores the defaults). */
export function _setRangeBudgetForTests({ page = 2000, scanMax = 250_000, wallMs = 3000 } = {}) { RANGE_PAGE = page; RANGE_SCAN_MAX = scanMax; RANGE_WALL_MS = wallMs; }
const RANGE_COLS = `id, ts, slug, rail, network, payer, tx, wire, internal, ${SALE_AMOUNT_SQL} AS amount, CAST(ROUND(${SALE_AMOUNT_SQL} * ${NANO_PER_USD}) AS INTEGER) AS nano`;
const RANGE_TAIL = `ts >= @curTs AND ts < @to AND (ts > @curTs OR id > @curId) AND ${ONCE_SQL} ORDER BY ts, id LIMIT @lim`;
// range-walk: these read every rail so a page stays RANGE_PAGE index rows
// (proof-of-work rows can outnumber sales); the walk keeps a counted rail's
// row only (isCountedRail, the same list as COUNTED_RAILS_SQL).
const qRangeByTs = db.prepare(`SELECT ${RANGE_COLS} FROM sales /* range-walk */ INDEXED BY idx_sales_ts WHERE ${RANGE_TAIL}`);
const qRangeByPayer = db.prepare(`SELECT ${RANGE_COLS} FROM sales /* range-walk */ INDEXED BY idx_sales_payer WHERE payer IN (@p0, @p1) AND ${RANGE_TAIL}`);
export function operatorRangePlans() {
  const args = { curTs: 0, to: 1, curId: 0, lim: 1, p0: "a", p1: "b" };
  return { ts: db.prepare(`EXPLAIN QUERY PLAN ${qRangeByTs.source}`).all(args).map((r) => r.detail), payer: db.prepare(`EXPLAIN QUERY PLAN ${qRangeByPayer.source}`).all(args).map((r) => r.detail) };
}
const rangeBad = (m) => Object.assign(new Error(m), { statusCode: 400 });
const RANGE_ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;
function rangeTime(v, name) {
  const s = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
  if (!s) throw rangeBad(`${name} is required: an ISO 8601 date, a time with a zone (Z or +hh:mm), or unix ms`);
  const ms = /^\d{1,15}$/.test(s) ? Number(s) : RANGE_ISO.test(s) ? Date.parse(s) : NaN;
  if (!Number.isFinite(ms) || ms < 0 || ms > 8.64e15) throw rangeBad(`${name} must be an ISO 8601 date, a time with a zone (Z or +hh:mm), or unix ms`);
  return ms;
}
function rangeText(v, name, re) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !re.test(v)) throw rangeBad(`${name} is not a value the ledger holds`);
  return v;
}
function rangeInt(v, name, lo, hi) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" && typeof v !== "number") throw rangeBad(`${name} must be a whole number`);
  const s = String(v).trim();
  if (!/^\d{1,9}$/.test(s) || Number(s) < lo) throw rangeBad(`${name} must be a whole number from ${lo}${hi ? ` to ${hi}` : ""}`);
  return hi ? Math.min(Number(s), hi) : Number(s);
}
function rangeUsd(v, name, max) {
  if (v === undefined || v === null || v === "") return null;
  const s = typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
  if (!/^\d{1,6}(\.\d{1,9})?$/.test(s) || Number(s) > max) throw rangeBad(`${name} must be a dollar amount from 0 to ${max}`);
  return Math.round(Number(s) * NANO_PER_USD);
}
const truthy = (v) => v === "1" || v === "true" || v === 1 || v === true;
/** The window and filters a sales-range read names, checked. Throws a 400. */
export function operatorSalesRangeParams(q = {}) {
  const from = rangeTime(q.from, "from"), to = rangeTime(q.to, "to");
  if (to <= from) throw rangeBad("to must be after from");
  if (to - from > OPERATOR_RANGE_MAX_DAYS * DAY) throw rangeBad(`the range is at most ${OPERATOR_RANGE_MAX_DAYS} days per call`);
  const payer = rangeText(typeof q.payer === "string" ? q.payer.trim() : q.payer, "payer", /^[A-Za-z0-9_:.-]{1,128}$/);
  const slug = rangeText(q.slug, "slug", /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,119}$/);
  const network = rangeText(q.network, "network", /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,119}$/);
  const internalRaw = q.internal === undefined || q.internal === "" ? "0" : q.internal;
  if (!["0", "1", "all"].includes(internalRaw)) throw rangeBad("internal is 0 (outside sales, the default), 1 (our own) or all");
  const requested = rangeInt(q.limit, "limit", 1, null);
  const limit = Math.min(requested ?? OPERATOR_RANGE_DEFAULT_LIMIT, OPERATOR_RANGE_MAX_LIMIT);
  let cursor = null;
  if (q.cursor !== undefined && q.cursor !== "") {
    const m = typeof q.cursor === "string" ? /^(\d{1,15})\.(\d{1,15})$/.exec(q.cursor) : null;
    if (!m) throw rangeBad("cursor is the nextCursor of an earlier answer");
    cursor = { ts: Number(m[1]), id: Number(m[2]) };
    if (cursor.ts < from || cursor.ts >= to) throw rangeBad("cursor is outside the range");
  }
  const groupByPayer = truthy(q.groupByPayer);
  const count = rangeInt(q.count, "count", 1, OPERATOR_RANGE_MAX_LIMIT);
  const sumNano = rangeUsd(q.sumUsd, "sumUsd", 100000);
  const tolNano = rangeUsd(q.tolerance, "tolerance", 1) ?? Math.round(0.0005 * NANO_PER_USD);
  if (!groupByPayer && (count !== null || sumNano !== null)) throw rangeBad("count and sumUsd select payer groups: send them with groupByPayer=1");
  if (groupByPayer && cursor) throw rangeBad("groupByPayer=1 reads the whole range: it takes no cursor");
  return { from, to, payer, slug, network, internal: internalRaw, limit, limitRequested: requested, cursor, groupByPayer, count, sumNano, tolNano };
}
function* salesRangeSteps(o) {
  const t0 = performance.now();
  const sp = o.payer ? payerSpellings(o.payer) : null;
  const q = sp ? qRangeByPayer : qRangeByTs;
  const args = { curTs: o.cursor ? o.cursor.ts : o.from, curId: o.cursor ? o.cursor.id : -1, to: o.to, lim: RANGE_PAGE, ...(sp ? { p0: sp[0], p1: sp[1] } : {}) };
  const rows = [], groups = o.groupByPayer ? new Map() : null;
  let nano = 0, scanned = 0, stop = null;
  for (;;) {
    const page = q.all(args);
    for (const r of page) {
      args.curTs = r.ts; args.curId = r.id; scanned++;
      if (!isCountedRail(r.rail)) continue;
      if (o.internal !== "all" && Number(r.internal) !== Number(o.internal)) continue;
      if (o.slug !== null && r.slug !== o.slug) continue;
      if (o.network !== null && r.network !== o.network) continue;
      const n = Number(r.nano) || 0;
      if (groups) {
        const g = groups.get(r.payer) || { payer: r.payer ?? null, sales: 0, nano: 0, first: r.ts, last: r.ts, slugs: new Set() };
        g.sales++; g.nano += n; g.last = r.ts; g.slugs.add(r.slug);
        groups.set(r.payer, g);
        continue;
      }
      nano += n;
      rows.push({ id: r.id, ts: isoOf(r.ts), tsMs: r.ts, slug: r.slug, priceUsd: r.amount, rail: publicRailName(r.rail), network: r.network ?? null, payer: r.payer ?? null, tx: isPrivateRail(r.rail) ? null : (r.tx ?? null), wire: r.wire ?? null, internal: Number(r.internal) === 1 });
      if (rows.length >= o.limit) { stop = "limit"; break; }
    }
    if (stop || page.length < RANGE_PAGE) break;
    if (scanned >= RANGE_SCAN_MAX || performance.now() - t0 >= RANGE_WALL_MS) { stop = "budget"; break; }
    yield;
  }
  const head = { from: isoOf(o.from), to: isoOf(o.to), payer: o.payer, slug: o.slug, network: o.network, internal: o.internal, scanned };
  if (groups) {
    const all = [...groups.values()]
      .filter((g) => (o.count === null || g.sales === o.count) && (o.sumNano === null || Math.abs(g.nano - o.sumNano) <= o.tolNano))
      .sort((a, b) => b.sales - a.sales || b.nano - a.nano || String(a.payer ?? "").localeCompare(String(b.payer ?? "")));
    const out = all.slice(0, o.limit).map((g) => ({ payer: g.payer, sales: g.sales, sumUsd: nanoToUsd4(g.nano), firstAt: isoOf(g.first), lastAt: isoOf(g.last), slugs: [...g.slugs].sort() }));
    return { ...head, groupByPayer: true, count: o.count, sumUsd: o.sumNano === null ? null : o.sumNano / NANO_PER_USD, toleranceUsd: o.tolNano / NANO_PER_USD, limit: o.limit,
      ...(() => { const p = partialFields(all.length, out.length); return { ...p, complete: p.complete && stop === null, truncated: p.truncated || stop !== null }; })(),
      walkComplete: stop === null, scannedThrough: stop ? isoOf(args.curTs) : null, groups: out };
  }
  return { ...head, limit: o.limit, ...(o.limitRequested !== null && o.limitRequested > o.limit ? { limitRequested: o.limitRequested } : {}),
    returned: rows.length, sumUsd: nanoToUsd4(nano), complete: stop === null, truncated: stop !== null, stoppedBy: stop, nextCursor: stop ? `${args.curTs}.${args.curId}` : null, rows };
}
/** Itemized sales in [from, to) (at most 31 days), ts order, with each row's
 *  settle tx; or with groupByPayer, per payer counts and sums (filtered by
 *  count and sumUsd within tolerance). Reads only. Throws 400 on a bad
 *  parameter, 503 while database mode's first load has not landed. */
export function operatorSalesRangeAsync(query = {}) {
  const o = operatorSalesRangeParams(query);
  if (!salesLedgerLoaded()) return Promise.reject(Object.assign(new Error("the sales ledger has not loaded yet"), { statusCode: 503 }));
  return runStepsAsync(salesRangeSteps(o));
}
