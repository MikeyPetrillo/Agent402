// Proof-of-work: a no-wallet alternative to USDC payment for the cheap,
// CPU-only tools. An agent that cannot pay proves it spent real CPU instead.
//
// Flow (mirrors the x402 challenge/response shape):
//   1. GET /api/pow/challenge?slug=hash  -> a signed, single-use challenge.
//   2. Agent finds a nonce so sha256("<challenge>:<nonce>") has >= difficulty
//      leading zero bits.
//   3. Agent re-sends the tool request with header
//      X-Pow-Solution: <token>:<nonce>
//   4. This module verifies (one hash + one HMAC + a single-use check) and the
//      request is served free of charge.
//
// Challenges are stateless: the token is HMAC-signed by the server, so no state
// is stored when a challenge is issued. Only a *solved* challenge writes a row
// (for replay protection), so an attacker must burn CPU before costing us any
// storage. Tunable difficulty makes spam uneconomic while staying trivial for a
// one-off legitimate call.
import { dataRoot } from "./data-root.js";
import { FREE_TIER_SLUGS } from "./free-tier.js";
import Database from "better-sqlite3";
import { openPrivateDatabase } from "./private-file.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { existsSync } from "node:fs";
import { join, basename } from "node:path";
import { stateDbEnabled, stateDbSchema, stateQuery, importOnce, trackStoreReady, withSchemaLock } from "./state-db.js";
import { retryingLoad } from "./store-retry.js";
import { registerSqliteStore } from "./memory-stores.js";
import { enableWal } from "./sqlite-wal.js";

// Replay-protection lives in /data (persistent volume) so used PoW tokens
// stay used across restarts. Falling back to /tmp on prod is unsafe: a
// redeploy resets the table and tokens within their TTL (default 300s) can
// be replayed against the fresh instance. We require /data when NODE_ENV
// looks production-ish and FREE_MODE/POW_ALLOW_EPHEMERAL haven't explicitly
// opted into the ephemeral path (local tests, edge functions, etc.).
//
// With STATE_DATABASE_URL set (src/state-db.js) the used challenges ALSO live
// in the state database, shared by every container (see "Postgres mode"
// below); the local table then only needs to outlive a request, so the
// volume is not required.
const HAS_DATA_DIR = existsSync("/data");
const PG = stateDbEnabled();
const ALLOW_EPHEMERAL =
  process.env.POW_ALLOW_EPHEMERAL === "true" ||
  process.env.FREE_MODE === "true" ||
  process.env.NODE_ENV !== "production";
if (!HAS_DATA_DIR && !ALLOW_EPHEMERAL && !PG) {
  console.error(
    "PoW replay store has no persistent volume (/data missing) and NODE_ENV=production. Mount /data, or set POW_ALLOW_EPHEMERAL=true to accept replay risk on restart."
  );
  process.exit(1);
}
const DATA_DIR = dataRoot();
// POW_DB_PATH names the local file (tests give each simulated container its own).
const POW_DB_PATH = process.env.POW_DB_PATH || join(DATA_DIR, "agent402-pow.db");
const db = openPrivateDatabase(Database, POW_DB_PATH);
enableWal(db);
db.exec("CREATE TABLE IF NOT EXISTS pow_used (challenge TEXT PRIMARY KEY, exp INTEGER NOT NULL)");
db.exec("CREATE INDEX IF NOT EXISTS pow_used_exp ON pow_used (exp)");
const markStmt = db.prepare("INSERT INTO pow_used (challenge, exp) VALUES (?, ?)");
const absorbStmt = db.prepare("INSERT OR IGNORE INTO pow_used (challenge, exp) VALUES (?, ?)");
const pruneStmt = db.prepare("DELETE FROM pow_used WHERE exp < ?");

// ── Postgres mode ────────────────────────────────────────────────────────────
// Two containers share the used challenges through `<schema>.pow_used`.
//   - THE GATE (src/server.js) redeems through claimSolution: after the local
//     checks it INSERTs the challenge (ON CONFLICT DO NOTHING) and the row
//     count decides, before anything is served. One container gets the row;
//     every other is refused "challenge already used". The wait is bounded
//     (POW_PG_CLAIM_MS, default 400 ms). A table that does not answer inside
//     it: a pure-CPU tool is served on the local check below (the write is
//     queued, and a second serving in that outage is counted), and a tool the
//     caller marks `failClosed` (a free tool with a real cost per call) is
//     refused, so it is never served twice.
//   - verifySolution stays synchronous for a caller that cannot wait: the
//     local table is its check and the challenge is written to the shared
//     table afterwards through one ordered queue. On that path alone a
//     solution accepted by one container can be accepted by another before
//     its next refresh (POW_PG_REFRESH_MS, 3 s by default).
//   - every POW_PG_REFRESH_MS a refresh (under no lease; a plain SELECT on
//     the used_at index) pulls the challenges written since its last position
//     into the local table, so a challenge another container accepted is
//     refused here without a round trip. The first load imports the local
//     file once and pulls every unexpired row before the server listens.
// A second serving is a pure-CPU answer, never a charge. Each one is counted
// (powReplayStatus windowHits), as are the claims the table decided, refused
// and did not answer.
// The refresh reads by used_at (the statement's start time) with a margin
// behind its last position rather than by id: an id assigned earlier can
// commit later than a higher one, and a position taken from the higher id
// would skip it for good. The local INSERT OR IGNORE makes a re-read free.
const T = () => `${stateDbSchema()}.pow_used`;
const PG_REFRESH_MS = clampInt(process.env.POW_PG_REFRESH_MS, 3000, 500, 60_000);
const PG_REFRESH_MARGIN_MS = 10_000;
const PG_PRUNE_EVERY_MS = 60_000;
// The longest a redemption waits for the shared table's answer.
const PG_CLAIM_MS = clampInt(process.env.POW_PG_CLAIM_MS, 400, 20, 5_000);
const claimStats = { shared: 0, refused: 0, unanswered: 0, failedClosed: 0, lastWaitMs: 0, maxWaitMs: 0 };
let pgLoader = null; // the first load, retried until it lands
// Accepted challenges not yet in the shared table. A failed write keeps them
// here; the next accept, flush or retry timer writes them. Expired ones are
// dropped (the table would refuse nothing with them), and the set is bounded.
const pgPending = new Map(); // challenge -> exp
const PG_PENDING_MAX = 100_000;
const PG_DRAIN_RETRY_MS = 5_000;
let pgDraining = null;
let pgDrainTimer = null;
let pgLastDbAt = 0;
let pgLastPruneAt = 0;
let pgPulling = false;
let pgLastError = "";
let pgWindowHits = 0;
let pgTimer = null;
const pgSay = (m) => console.error(`[pow] ${m}`);
const nowSec = () => Math.floor(Date.now() / 1000);

/** Queue the used challenge for the shared table; never rejects. */
function pgRecordUsed(challenge, exp) {
  pgPending.set(challenge, exp);
  if (pgPending.size > PG_PENDING_MAX) { const first = pgPending.keys().next().value; pgPending.delete(first); }
  return pgDrain();
}
/** Write the pending challenges in order; a failure keeps them and schedules a retry. */
function pgDrain() {
  if (pgDraining) return pgDraining;
  pgDraining = (async () => {
    try {
      try { await pgLoader.ready(); } catch { pgScheduleDrain(); return false; } // the table may not exist yet
      while (pgPending.size) {
        const [challenge, exp] = pgPending.entries().next().value;
        if (exp < nowSec()) { pgPending.delete(challenge); continue; }
        let r;
        try { r = await stateQuery(`INSERT INTO ${T()} (challenge, exp) VALUES ($1, $2) ON CONFLICT (challenge) DO NOTHING`, [challenge, exp]); }
        catch (e) {
          const why = String(e?.message || e).slice(0, 120);
          if (why !== pgLastError) pgSay(`shared replay write failed, kept for retry: ${why}`);
          pgLastError = why;
          pgScheduleDrain();
          return false;
        }
        pgPending.delete(challenge);
        pgLastError = "";
        if (r.rowCount === 0) pgWindowHits++;
      }
      return true;
    } finally { pgDraining = null; }
  })();
  return pgDraining;
}
function pgScheduleDrain() {
  if (pgDrainTimer) return;
  pgDrainTimer = setTimeout(() => { pgDrainTimer = null; void pgDrain(); }, PG_DRAIN_RETRY_MS);
  pgDrainTimer.unref?.();
}
/** Rows written since the last position into the local table; resolves how many were new here. */
async function pgPull() {
  if (pgPulling) return 0;
  pgPulling = true;
  try {
    const now = await stateQuery("SELECT now() AS at");
    const dbNow = new Date(now.rows[0].at).getTime();
    const r = await stateQuery(`SELECT challenge, exp FROM ${T()} WHERE used_at > $1 AND exp >= $2`, [new Date(pgLastDbAt - PG_REFRESH_MARGIN_MS), nowSec()]);
    let added = 0;
    db.transaction((rows) => { for (const x of rows) added += absorbStmt.run(x.challenge, Number(x.exp)).changes; })(r.rows);
    pgLastDbAt = dbNow;
    if (dbNow - pgLastPruneAt > PG_PRUNE_EVERY_MS) { pgLastPruneAt = dbNow; await stateQuery(`DELETE FROM ${T()} WHERE exp < $1`, [nowSec()]); }
    return added;
  } finally { pgPulling = false; }
}
async function pgImportLocal() {
  const rows = db.prepare("SELECT challenge, exp FROM pow_used WHERE exp >= ?").all(nowSec());
  for (let i = 0; i < rows.length; i += 1000) {
    const chunk = rows.slice(i, i + 1000);
    const params = [];
    const values = chunk.map((x, j) => { params.push(x.challenge, x.exp); return `($${j * 2 + 1}, $${j * 2 + 2})`; });
    await stateQuery(`INSERT INTO ${T()} (challenge, exp) VALUES ${values.join(", ")} ON CONFLICT (challenge) DO NOTHING`, params);
  }
  return { rows: rows.length };
}
if (PG) {
  // Retried until it lands (a failed attempt is forgotten and tried again by
  // the next call and a background timer); the pull timer starts when it
  // does, however late, so the replay window never stays open.
  pgLoader = retryingLoad("shared replay store", async () => {
    const s = stateDbSchema();
    await withSchemaLock((c) => c.query(`
      CREATE TABLE IF NOT EXISTS ${s}.pow_used (challenge TEXT PRIMARY KEY, exp BIGINT NOT NULL, used_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS pow_used_used_at_idx ON ${s}.pow_used (used_at);
      CREATE INDEX IF NOT EXISTS pow_used_exp_idx ON ${s}.pow_used (exp);
    `));
    await importOnce(basename(POW_DB_PATH), { source: POW_DB_PATH, run: pgImportLocal });
    await pgPull();
    if (!pgTimer) {
      pgTimer = setInterval(() => { pgPull().catch((e) => { const why = String(e?.message || e).slice(0, 120); if (why !== pgLastError) pgSay(`shared replay pull failed: ${why}`); pgLastError = why; }); }, PG_REFRESH_MS);
      pgTimer.unref?.();
    }
  }, { log: pgSay, onLoaded: () => { if (pgPending.size) void pgDrain(); } });
  trackStoreReady(pgLoader.eventually);
  pgLoader.ready().catch(() => {});
}
/** Resolves true once the shared replay store's first load has landed (at once without the database); false while it has not. */
export function powReplayReady() { return PG ? pgLoader.ready().then(() => true, () => false) : Promise.resolve(true); }
/** Resolves once every pending shared write has been tried (at once without the database). */
export async function powReplayFlush() { if (PG) await pgDrain(); }
/** Postgres mode only: pull the other containers' used challenges now; resolves how many were new here. */
export async function powReplaySync() { return PG ? pgPull() : 0; }
/** One word plus the count of accepted solutions the shared table already held
 *  (served twice), and what the atomic claim decided: `shared` won there,
 *  `refused` already held there, `unanswered` no answer inside the bound,
 *  `failedClosed` the part of those refused instead of served. */
export function powReplayStatus() { return { mode: PG ? "shared" : "local", windowHits: pgWindowHits, claims: { ...claimStats, boundMs: PG_CLAIM_MS } }; }

/**
 * The atomic claim of one challenge in the shared table, waited for at most
 * PG_CLAIM_MS: "won" (this container inserted the row), "taken" (the row was
 * there: another container redeemed it) or "unanswered". An insert that
 * outlives the wait is left to finish: landing late it is this container's
 * row (or, finding one, a counted second serving), and failing it is queued
 * for the ordered retry.
 */
async function pgClaim(challenge, exp) {
  const t0 = performance.now();
  let timer;
  const sent = (async () => { await pgLoader.ready(); return stateQuery(`INSERT INTO ${T()} (challenge, exp) VALUES ($1, $2) ON CONFLICT (challenge) DO NOTHING`, [challenge, exp]); })();
  let late = false;
  sent.then((r) => { if (late && r.rowCount === 0) pgWindowHits++; }, () => { if (late) pgRecordUsed(challenge, exp); });
  const verdict = await Promise.race([
    sent.then((r) => (r.rowCount === 1 ? "won" : "taken"), () => "failed"),
    new Promise((resolve) => { timer = setTimeout(() => resolve("unanswered"), PG_CLAIM_MS); }),
  ]);
  clearTimeout(timer);
  claimStats.lastWaitMs = Math.round((performance.now() - t0) * 100) / 100;
  claimStats.maxWaitMs = Math.max(claimStats.maxWaitMs, claimStats.lastWaitMs);
  if (verdict === "unanswered") { late = true; return verdict; }
  // A write that failed outright is queued at once: the local mark is made
  // either way, and the other containers learn it when the table answers.
  if (verdict === "failed") { pgRecordUsed(challenge, exp); return "unanswered"; }
  return verdict;
}

// Tools that cost real money or reach the network are NOT compute-payable —
// they stay wallet-only so PoW can't be used to farm Chromium/egress/storage.
export const WALLET_ONLY_SLUGS = new Set([
  "token-brief", "filing-report",  // token-brief-kit.js: keyless Solana egress + Opus synthesis, metered
  "linkedin-article",              // linkedin-article-kit.js: research + Opus + image generation, metered
  "v1-images-fast", "v1-images-pro", "v1-images-edit", "v1-images-edit-pro", "v1-videos", "image-animate", "v1-videos-clip", "image-animate-clip", "v1-videos-clip-lite",  // llm-images-fast-kit.js (OpenRouter spend)
  "asset-transfers", "token-balances", "token-allowance", "tx-receipt", "block-receipts", "token-price-history", "wallet-transfers-multichain",  // alchemy-data-kit.js (egress)
  "token-top-traders",  // token-traders-kit.js (egress: the keyed lane)
  "wallet-positions", "wallet-pnl",  // wallet-portfolio-kit.js: chain reads (egress)
  // chain-rpc-kit.js: one JSON-RPC read each (Alchemy CU when keyed, a public
  // node otherwise) - egress, so never free-tier.
  "chain-nonce", "chain-storage", "chain-pending", "chain-total-supply", "chain-erc1155-balance",
  "coin-price-by-contract", "coin-profile", "coin-history", "coin-ohlc", "coin-market-chart-range", "coin-categories", "global-defi", "exchanges", "exchange-tickers", "exchange-rates", "coin-search",
  "rwa-markets", "rwa-asset", "rwa-perps", "rwa-issuer",  // crypto-markets-kit.js (egress)
  "attest",  // attest-kit.js (writes an EAS attestation on Base from the spending wallet: gas, never free)
  // sanctions-kit.js. Not upstream COST - the lists are free - but a free tier
  // here is a free bulk-screening service against a copy of a government list
  // we pay egress to keep current, and the whole address set could be
  // enumerated for nothing. Paid keeps the enumeration bounded and the refresh
  // funded.
  "sanctions-wallet",
  "sanctions-name",
  "cve-lookup",  // cve-kit.js (egress: NVD, EPSS, CISA KEV)
  "funding-screener", "stablecoin-depeg-watch", "exchange-spread", "defi-screener", "chain-board", "dex-volume-board", "dex-pool-health",  // crypto-screens-kit.js (egress, keyed plan budget)
  "lending-rates",  // lending-rates-kit.js (egress: contract reads through chain-kit's transport)
  "crypto-indicators", "crypto-market-pulse",  // crypto-signals-kit.js (egress)
  "site-map", "site-crawl", "site-crawl-large",  // crawl-kit.js, crawl-large-kit.js (egress)
  "room-types-batch",  // room-types-multi.js (page reads and a model per page)
  "page-change",  // page-change-kit.js (one fetch of a caller URL: egress)
  "policy-finder",  // policy-finder-kit.js (reads a caller site's pages: egress)
  "policy-alert",  // policy-alert-kit.js (reads the site and later POSTs to the caller URL: egress)
  "form-inbox",  // form-inbox-kit.js (credits only: stores what a site's visitors post; never free)
  // derivatives-kit (Hyperliquid egress), x-data-kit (X API), b2b-enrich-kit (Hunter/Apollo) - 2026-08-22
  "perp-markets", "perp-funding", "perp-funding-screener", "perp-open-interest", "perp-klines", "perp-orderbook", "perp-basis",
  "perp-signal",  // signal-feed-kit: runs five perpetuals tools (Hyperliquid info egress)
  "perp-dexs", "perp-dex-markets", "perp-dex-limits",  // HIP-3 builder-deployed perp dexs (Hyperliquid info egress) - 2026-09-18
  "sol-token-safety", "sol-token-report", "sol-token-holders", "sol-token-pairs", "sol-token-search", "sol-trending", "sol-price",
  "x-search-recent", "x-user", "x-user-tweets", "x-tweet", "x-users-lookup",
  "hunter-domain-search", "hunter-email-finder", "hunter-email-verify", "hunter-company", "apollo-people-search", "apollo-org-enrich", "apollo-person-match",
  "extract", "meta", "dns", "render", "screenshot", "pdf", "multi-search",
  // Browser pool (a held Chromium slot per call): browser-measure-kit.js.
  "page-speed", "html-frames", "page-images",
  "browser-session",  // browser-session-kit.js: a held Chromium page per session (egress)
  "memory-write", "memory-read", "memory-incr", "memory-cas", "memory-grant", "memory-revoke",
  "memory-grants", "memory-log", "memory-remember", "memory-recall", "memory-forget",
  "http-check", "tls-cert", "whois", "domain-availability", "robots-check", "sitemap",
  "email-validate", "ip-info", "search", "search-lite", "search-news", "search-images", "search-videos", "search-suggest", "answer",
  "llm-context",  // llm-context-kit.js - spends the Brave subscription per call (never PoW-eligible)
  "pdf-info", "pdf-merge", "pdf-extract-pages", "pdf-rotate", "images-to-pdf",
  "pdf-to-markdown",
  "media-info", "audio-convert", "audio-normalize",
  "video-join",  // video-join-kit.js - reads its clips from caller URLs; a voiceover is a model call
  "gov-data", "weather-alerts", "earthquakes",
  "drug-recalls", "food-recalls", "drug-adverse-events", "vin-decode", "vehicle-recalls",
  "device-recalls", "college-lookup", "fec-candidates",
  "drug-label", "drug-ndc", "device-510k", "device-adverse-events", "drug-shortages", "drug-orange-book",
  "federal-awards", "geo-lookup", "fema-disasters",
  "barcode-lookup", "fx-rate", "weather-forecast",
  // Locale/time reference (data-kit): Nager.Date egress → wallet-only.
  // (country-info is a committed in-repo dataset now — pure CPU, PoW-eligible.)
  "public-holidays",
  // holidays-kit.js: the same holiday-source egress (market-calendar reads a
  // committed table and is in src/free-tier.js).
  "bank-holidays", "school-holidays", "next-holidays", "long-weekends",
  "country-business-days", "business-day-planner", "settlement-calendar",
  // bundle-kit.js: each runs other network tools (its legs) in process, so it
  // reads every upstream they read.
  "weather-risk-brief", "filings-brief", "token-diligence",
  "fetch-json",          // kit.js: fetches a caller-supplied URL
  "mcp-package-check",   // mcp-package-kit.js: reads the npm registry
  // Image tools that can fetch a caller-supplied URL (safeFetch egress).
  "image-exif", "image-dominant-color", "image-crop",
  "treasury-yield-curve", "treasury-yield-history", "yield-curve-spread",
  "treasury-debt", "treasury-avg-rates",
  "fx-historical", "fx-timeseries", "fx-dashboard",
  "world-bank-indicator", "world-bank-search",
  "us-macro-series",
  "sahm-rule", "cpi-yoy", "unemployment-rate", "fed-funds",
  "edgar-company-lookup", "edgar-filings", "edgar-company-concept", "edgar-company-facts", "edgar-xbrl-frame",
  "edgar-insider-trades", "edgar-13f-holdings", "edgar-recent-ipos", "edgar-search",
  "edgar-13f-datasets", "edgar-13f-dataset-head",  // sec.gov bulk 13F data sets (index page + bounded Range reads) - 2026-09-18
  "company-financials",
  "stock-quote", "stock-history",
  "crypto-price", "crypto-market", "crypto-history", "crypto-trending", "crypto-global",
  "stablecoin-peg",
  // Composite research tools fan out to multiple paid upstreams; PoW would
  // turn 1 free request into 5+ paid roundtrips. Wallet-only.
  // Network-kit: every tool hits an external resolver (DNS via 1.1.1.1/8.8.8.8/
  // 9.9.9.9) or a paid upstream (crt.sh, target site, Team Cymru). PoW would
  // let one client farm our egress; keep them wallet-only.
  "a2a-card-fetch",
  // sql-guard MINTS an Ed25519 execution certificate with SQL_CERT_SIGNING_KEY.
  // Left PoW-eligible it was a free, unlimited signing oracle for our own
  // certifying identity: anyone could obtain unbounded signed certificates for
  // nothing, and the certificate - not the verdict - is the thing a database
  // layer trusts to let a write through. Signing is also exactly what an
  // attacker wants volume of, so metering it with money rather than CPU is the
  // point. sql-cert-verify stays PoW-eligible on purpose: it verifies with the
  // PUBLIC key, mints nothing, and the gate protecting someone's database
  // should never be the step that fails for want of a wallet.
  "sql-guard",
  // action-gate has zero real upstream cost (pure deterministic checks, no
  // network I/O) but is wallet-only for the same reasoning as sql-guard just
  // above: the VERDICT, not any signed artifact, is the thing a caller
  // relies on to decide whether to proceed with a real action. Metered with
  // money so it can't be farmed at unlimited volume over PoW.
  "action-gate",
  // captcha-verify relays a secret to a provider (egress); captcha-generate
  // is pure-CPU and stays PoW-eligible (NOT listed here).
  "captcha-verify",
  "dns-lookup", "dns-propagation", "spf-check", "dmarc-check", "dkim-lookup", "email-deliverability",
  "cert-transparency", "http-headers", "tech-stack", "asn-info",
  // x402 payments toolkit — kept off the free connector (paid surface only).
  "x402-quote", "usdc-balance", "tx-status", "gas-estimate", "x402-verify", "transfer-authorization", "ens-resolve", "x402-audit",
  "route-execute-max", // external tier can spend upstream — wallet-only
  "route-execute-plus", // same reasoning: proportional middle tier, spends upstream
  "route-execute-mid", // same reasoning: the band between plus and max, spends upstream
  // route-execute-pro is the highest external tier and must never be
  // PoW-eligible: the free tier has no per-caller spend cap, because
  // external-spend-guard.js's maySpend() returns ok:true, uncapped, whenever
  // the payer is unattributable, and every free/PoW call is unattributable
  // (there is no signed EIP-3009 authorization to attribute to). Listed here,
  // a PoW solution can direct nothing from the upstream spending wallet.
  "route-execute-pro",
  // x402-trending is the PAID ecosystem-analysis layer (momentum + organic-buyer
  // grade + week-over-week growth); the raw seller ranking stays free at
  // /api/leaderboard. Pay-only so the differentiated analysis is monetized.
  "x402-trending",
  // demand-radar is the same play over the agent-demand board: the raw wish
  // clusters stay free at /api/wishes, the ranked/classified seller
  // intelligence (signalType, nearThreshold, noise flags) is pay-only.
  "demand-radar",
  // bestsellers is the same play over our own sales ledger: aggregate totals
  // stay free at /api/sales, and everything per-tool (the ranking itself, trend
  // vs previous window, organic-buyer grade, revenue share) is pay-only.
  "bestsellers",
  // seller-dossier is the assembled record over every evidence source above
  // (crawl provenance, chain joins, Bazaar, MPP, our own paid calls). Same
  // argument as bestsellers: the inputs cost us to collect, so the read is
  // metered rather than proof-of-work farmable.
  "seller-dossier", "seller-payability",
  // seller-reputation is the measured detail behind the free summary on
  // /api/reputation (scores, samples, latency, per-route history): the paid
  // tier of a free/paid split, so never proof-of-work farmable.
  "seller-reputation",
  // flights-kit.js pays outside sellers from our wallet per call.
  "flight-search", "flight-status",
  // B20 kit — RPC egress against Base (b20-feature-id is pure CPU and stays PoW-eligible).
  "b20-activation-check", "b20-token-info", "b20-verify", "b20-new-tokens", "b20-memos",
  // Chain-kit: tools talk to Alchemy (compute-unit quota) or, for evm-rpc,
  // shared-per-IP public RPC endpoints. PoW would let one client farm our
  // paid upstream / exhaust the shared quota.
  "wallet-balance", "token-metadata", "token-price", "wallet-transactions",
  "nft-holdings", "nft-metadata", "gas-snapshot", "eth-call", "evm-rpc",
  // Named chain-read primitives (2026-07-29): same shared public-RPC pool +
  // Alchemy lane as evm-rpc — PoW would let one client farm the quota.
  "block-number", "chain-info", "block-info", "erc721-owner", "contract-code", "event-logs",
  // Contract-kit: Sourcify (contract-source / contract-abi), its signature DB +
  // 4byte.directory signature DBs (selector-lookup, and calldata-decode's
  // no-ABI fallback path), and the shared keyless public RPC pool
  // (tx-simulate — same per-IP quota as evm-rpc). solidity-scan and
  // address-label are pure CPU and stay PoW-eligible.
  "contract-source", "contract-abi", "calldata-decode", "selector-lookup", "tx-simulate",
  // Enrich-kit: GLEIF (lei-lookup), Wikidata (wikidata-entity), the Software
  // Heritage archive (github-repo — a shared hourly keyless quota PoW must not farm), and
  // arbitrary caller sites (favicon-grab). All egress → wallet-only.
  "lei-lookup", "wikidata-entity", "github-repo", "favicon-grab", "name-records",
  // Company register lookup: the French and Norwegian open registers (egress).
  "company-registry",
  // UK company register: the Companies House API (egress, keyed).
  "uk-company", "uk-company-search", "uk-company-officers", "uk-company-psc", "uk-company-filings",
  // Licensed media kit: a Wikimedia Commons search.
  "licensed-media-search",
  // Launch check: reads the site the caller names.
  "launch-check",
  // Official website finder: a web search and the candidate sites' pages.
  "official-site",
  // Web-content kit: arbitrary caller feed URLs (feed-parse) and
  // redirect-chain following against arbitrary caller URLs (unshorten-url),
  // both egress. archive-snapshot builds its Wayback Machine link here with no
  // network call; it stays wallet-only by policy at its listed price
  // (WALLET_ONLY_POLICY_REASON below).
  // (search-videos rides with the other Brave routes above.)
  "archive-snapshot", "feed-parse", "unshorten-url",
  // Price-feed-kit: a public upstream whose keyless rate limit is shared per-IP. PoW would let one client exhaust the
  // shared quota for every other caller.
  "price-coingecko",
  // Dex-kit: 3 on-chain RPC readers (dex-pair, dex-pool, dex-quote read
  // through chain-kit's transport and share its quota). All wallet-only for
  // the same reasons as their underlying upstream.
  "dex-pair", "dex-pool", "dex-quote", "stock-token-price",
  // Prediction-market-kit: Kalshi. Keyless but external HTTP; PoW would let
  // one client farm the per-IP rate limits we share with everyone else.
  "kalshi-markets", "kalshi-event", "kalshi-live-data", "kalshi-weather-index",
  // MEV + L2 kit: Flashbots relay (keyless, per-IP rate-limited) and Alchemy
  // (compute-unit quota shared with chain-kit/dex-kit). All wallet-only for the same reasons.
  "mev-recent-blocks", "mev-builder-share", "mev-block-payment",
  "l2-gas-comparison",
  // Onchain-identity-kit: ensideas (keyless) and the EAS GraphQL indexers
  // (keyless). All external HTTP; wallet-only for the
  // same reasons as the other crypto kits.
  "ens-bulk-resolve",
  "eas-attestations",
  // NFT-market-kit: Alchemy NFT API v3 (shares ALCHEMY_API_KEY + compute-unit
  // pool with chain-kit / dex-kit / mev-and-l2-kit). 3 net-new market-side
  // tools that complement chain-kit's existing nft-holdings + nft-metadata.
  "nft-collection", "nft-floor",
  // Weather-kit: all 5 tools fetch from Open-Meteo (keyed when OPEN_METEO_API_KEY is set),
  // as do place-lookup, the ensemble probability tools and the planning tools.
  "weather-current", "weather-daily", "weather-hourly", "weather-history", "weather-air-quality",
  "place-lookup", "weather-probability", "weather-market-brackets", "weather-market-board",
  "weather-window", "weather-thresholds",
  // Weather energy and climate kit (src/tools/weather-energy-kit.js): every one reads Open-Meteo.
  "degree-days", "weather-anomaly", "forecast-skill", "seasonal-outlook", "solar-forecast", "solar-history", "wind-power-forecast",
  "climate-projection",
  // Weather hazard and site kit (src/tools/weather-hazard-kit.js): every one reads Open-Meteo.
  "marine-forecast", "flood-outlook", "air-quality-forecast", "elevation-profile", "forecast-accuracy",
  // Weather report kit (src/tools/weather-report-kit.js): reads the archive, flood and climate hosts.
  "climate-risk-report",
  // OCR-kit: image-ocr conditionally fetches external URLs (url param).
  "image-ocr",
  // Skill packs (bundled execution endpoints) — premium + standard tiers
  // orchestrate paid-upstream tools (EDGAR / FRED / Alchemy / Brave /
  // Databento / CoinGecko / DNS resolvers / Chromium). PoW would
  // turn one free request into N paid sub-calls. Light-tier packs that
  // call at least one wallet-only tool must also be listed here — the
  // skill runner calls handlers in-process, bypassing the route paywall.
  "skill-earnings-deep-dive", "skill-options-analytics", "skill-fixed-income-desk", "skill-defi-protocol-scanner",
  "skill-market-brief", "skill-financial-analysis",
  "skill-financial-research", "skill-sec-filings-deep-dive", "skill-macro-context",
  "skill-crypto-research", "skill-regulatory-watch", "skill-search-and-cite",
  "skill-macro-economics", "skill-macro-dashboard",
  "skill-content-extraction", "skill-media-pipeline", "skill-document-intel",
  "skill-trend-analysis", "skill-any-to-markdown", "skill-structured-scrape",
  // openapi-audit was pure-CPU and PoW-eligible only because it never actually
  // fetched anything: every step handed the caller's URL to a tool that wanted
  // the document, so the pack was inert. Fixing it gave the pack a real
  // caller-supplied fetch (safeFetch, SSRF-guarded, 5MB), and a free tier that
  // fetches arbitrary URLs on demand is what this list exists to prevent. Our
  // own free-tier egress probe caught this on the first CI run after the fix.
  "skill-openapi-audit",
  "skill-forecasting-bake-off", "skill-fraud-signals", "skill-security-audit",
  "skill-link-preview", "skill-api-investigation", "skill-email-deliverability",
  "skill-location-intel", "skill-dns-network-ops", "skill-status-snapshot",
  "skill-schema-evolution",
  // Premium dossier packs (2026-07): multi-tool chains hitting paid upstreams
  // (EDGAR, Brave Search, Databento, CoinGecko, DNS resolvers).
  "skill-company-dossier", "skill-domain-intel", "skill-crypto-dossier",
  // Strategy additions (2026-07): every underlying tool hits the network
  // (CDP-indexed balances/SQL, live gas RPCs, page fetches) — wallet-only.
  "skill-wallet-readiness", "skill-onchain-analyst", "skill-seo-audit",
  "skill-cheapest-rail",
  // Premium skill packs (2026-07): all fan out to paid-upstream tools.
  "skill-earnings-watch", "skill-insider-alert", "skill-ipo-watch",
  "skill-yield-dashboard", "skill-inflation-check", "skill-fx-monitor",
  "skill-defi-dashboard", "skill-nft-portfolio", "skill-wallet-audit",
  "skill-gas-optimizer", "skill-ssl-audit", "skill-email-security",
  "skill-brand-protection", "skill-competitor-scan", "skill-page-audit", "skill-room-types",
  "skill-launch-pack",  // launch-check, page-speed, meta and http-headers on the caller's URL (egress, a browser slot)
  // Light-tier packs that call wallet-only tools in-process:
  "skill-trip-planner",       // calls place-lookup and weather-daily (wallet-only)
  "skill-user-onboarding",   // calls email-validate (wallet-only)
  "skill-weather-brief",     // calls weather-current/daily/air-quality (all wallet-only)
  "skill-energy-weather",    // calls degree-days, seasonal-outlook, solar-forecast, wind-power-forecast (all wallet-only)
  "skill-marine-weather",    // calls marine-forecast, weather-daily (wallet-only) and sun-times
  "skill-price-monitor",     // calls stock-quote/history + crypto-price/history (all wallet-only — the exact tools buyers pay for)
  // Standard-tier batch 2 packs that call wallet-only tools in-process:
  "skill-article-digest",    // calls search + answer (both wallet-only)
  "skill-pdf-pipeline",      // calls pdf-info + pdf-to-markdown + pdf-extract-pages (all wallet-only)
  "skill-url-inspector",     // calls http-check + meta (wallet-only)
  "skill-content-grade",     // calls extract (wallet-only)
  "skill-api-health",        // calls http-check + http-headers + tls-cert (all wallet-only)
  "skill-world-data",        // calls world-bank-indicator (wallet-only)
  "skill-macro-snapshot",    // calls us-macro-series (wallet-only)
  "skill-contact-verify",    // calls email-validate + dns-lookup (both wallet-only)
  "skill-domain-age",        // calls whois + dns-lookup + tls-cert (all wallet-only)
  // "The 500" phase-2 packs (2026-07) that call wallet-only tools in-process
  // (skill-schema-guard is pure CPU and stays PoW-eligible):
  "skill-contract-audit",    // calls contract-source + selector-lookup + tx-simulate (all wallet-only)
  "skill-tx-forensics",      // calls tx-status + evm-rpc + calldata-decode + selector-lookup (all wallet-only)
  "skill-entity-enrich",     // calls wikidata-entity + lei-lookup + edgar-company-lookup + whois + tech-stack + favicon-grab (all wallet-only)
  "skill-feed-watch",        // calls feed-parse + extract (both wallet-only)
  "skill-subtitle-pipeline", // calls transcribe (wallet-only — OpenAI upstream credit)
  "skill-character-sheet",   // calls v1-images-pro and v1-images-edit-pro (wallet-only, model spend)
  "skill-locale-brief",      // calls public-holidays (wallet-only — Nager.Date egress)
  "skill-document-brief",    // calls pdf-summarize (wallet-only — real upstream LLM cost)
  // LLM proxy kit: every call burns real upstream inference credit (OpenAI).
  // PoW would let one client farm our API keys for free.
  "llm", "llm-pro", "llm-premium",
  // OpenAI-compatible gateway (OpenRouter upstream) — same reasoning.
  "v1-chat-nano", "v1-chat-auto", "v1-chat-grounded", "v1-chat", "v1-chat-pro", "v1-chat-premium", "v1-chat-metered", "v1-embeddings", "v1-rerank", "v1-images", "v1-audio-speech",
  "v1-chat-nano-messages", "v1-chat-auto-messages", "v1-chat-messages", "v1-chat-pro-messages", "v1-chat-premium-messages", "v1-chat-metered-messages",
  // Google's native generateContent wire (llm-gemini-kit): same tiers, same
  // upstream spend, so wallet-only for the same reason as every other wire.
  "v1-chat-nano-gemini", "v1-chat-auto-gemini", "v1-chat-gemini", "v1-chat-pro-gemini", "v1-chat-premium-gemini", "v1-chat-metered-gemini",
  "v1-audio-transcriptions", "v1-audio-transcriptions-pro",
  "v1-chat-nano-responses", "v1-chat-auto-responses", "v1-chat-responses", "v1-chat-pro-responses", "v1-chat-premium-responses", "v1-chat-metered-responses",
  // research-deep composites (src/tools/research-deep-kit.js) — each fans out
  // to multiple metered gateway calls (grounded search + rerank + synthesis),
  // so they cost real upstream money and are never free-tier/PoW-eligible.
  "research", "research-pro", "research-max",
  // fund-report composites (src/tools/fund-report-kit.js) — SEC 13F diff +
  // grounded search + Opus synthesis; metered upstream, never PoW-eligible.
  "fund-report", "fund-report-max",
  // recall-report (src/tools/recall-report-kit.js): free openFDA probes + Opus synthesis;
  // ipo-report (src/tools/ipo-report-kit.js): EDGAR egress, deterministic.
  "recall-report", "ipo-report",
  // contractor-report (src/tools/contractor-report-kit.js): USAspending.gov reads + Opus synthesis.
  "contractor-report",
  // insider-report (EDGAR Form 4 XML + Opus synthesis); market-brief (research pipeline).
  "insider-report", "market-brief",
  // ticker-pack (src/tools/ticker-pack-kit.js): runs the dossier + insider
  // composites in-process and reads SEC EDGAR - metered upstream, never PoW.
  "ticker-pack",
  // domain-audit composites (src/tools/domain-audit-kit.js) — live network
  // probes (egress) + Opus synthesis; egressing + metered, never PoW-eligible.
  "domain-audit", "domain-audit-pro",
  // token-risk composites (src/tools/token-risk-kit.js) - keyless token-security,
  // DEX and verification probes (egress) + Opus synthesis; never PoW-eligible.
  "token-risk", "token-safety", "token-risk-pro",
  // dossier-kit: company due-diligence dossier, fans out to EDGAR + grounded
  // web search + Opus synthesis - metered upstream, never free-tier/PoW.
  "dossier", "dossier-max",
  // Route-and-execute can dispatch to any paid/egress tool — never PoW-free.
  "route-execute",
  // Usage report: payment IS the identity (payerFromRequest) — a PoW call has
  // no wallet, so there is nothing it could ever report on.
  "my-usage",
  "receipts",
  "audit-report",
  // Feedback: the verdict is bound to the wallet that paid for the call being
  // rated, so a PoW call has no standing to write one. (The TALLY,
  // feedback-summary, is counts only and stays free.)
  "feedback",
  // Typed judgment: a paid third-party model per call, so never PoW-payable.
  "judge",
  "judge-long-context",
  "decisions",
  "loop-gate",     // sells the judge's model call per iteration
  "decide",
  "decide-execute",
  // Image generation kit: every call burns real upstream inference credit
  // (OpenAI GPT Image API). Same rationale as LLM proxy.
  "image-gen", "image-gen-hd", "image-gen-premium",
  // PDF summarize: calls the v1-chat gateway tier in-process to summarize
  // extracted text - real upstream inference credit burned per call, same
  // rationale as the LLM proxy kit above. Added at build time specifically
  // so this can never repeat the route-execute-pro gap (a paid tier that
  // shipped without this line and was free-tier-reachable for days).
  "pdf-summarize",
  // Summarize (a page or a text): the same v1-chat tier in-process, as pdf-summarize.
  "summarize",
  // A second opinion: several models asked per call over the model gateway.
  "second-opinion",
  // Image understanding: one model call per picture over the same chat tier.
  "image-describe",
  // TTS kit: every call burns upstream speech credit (ElevenLabs, Kokoro and the backup speech models).
  "tts", "tts-hd", "tts-lite",
  // Dub: runs a chat gateway tier and a tts tier in-process (both above).
  "dub",
  // Redact, then chat: runs the v1-chat gateway tier in-process on the masked text.
  "redact-chat",
  // STT kit: fetches external audio + burns OpenAI transcription credit.
  "transcribe", "transcribe-pro",
  // Embeddings kit: every call burns OpenAI embedding credit.
  "embed", "embed-large",
  // Moderation kit: OpenAI moderation API (free upstream, but wallet-only by policy).
  "moderate",
  // CDP kit: testnet-fund, onramp-link and the onchain-sql reads call the
  // Coinbase Developer Platform on our API keys. testnet-fund additionally
  // spends a shared per-account faucet budget — PoW would let one client drain
  // it for free. onchain-sql burns real SQL engine quota (100GB reads / 30s
  // per query). wallet-balances reads our keyed RPC lanes; onchain-sql-schema
  // is served from a kept schema (wallet-only by policy, below).
  "wallet-balances", "testnet-fund", "onramp-link", "onchain-sql", "onchain-sql-lean", "onchain-sql-v2", "onchain-sql-lean-v2", "onchain-sql-schema",
]);

/** Wallet-only slugs that make no network call and read no stored state: they
 *  are wallet-only by POLICY (see the comments in WALLET_ONLY_SLUGS above), so
 *  the tool page states that reason instead of the network/state one. Each
 *  value is completed by the page with ", so it is metered with money and has
 *  no proof-of-work tier". */
export const WALLET_ONLY_POLICY_REASON = new Map([
  ["sql-guard", "is pure computation, but it can mint an execution certificate signed with this server's key"],
  ["action-gate", "is pure computation, but its verdict is what a caller relies on before a real action"],
  ["onchain-sql-schema", "is served from a schema this service keeps, and is sold with the onchain-sql reads it documents"],
  ["archive-snapshot", "builds its Wayback Machine link here with no network call, and is sold at its listed price"],
]);

/** A tool is compute-payable (PoW-eligible) only when src/free-tier.js lists it
 *  (pure-CPU, ~free to serve) and WALLET_ONLY_SLUGS does not override it. A tool
 *  on neither list is wallet-only: the safe default for anything new. */
export function isComputePayable(tool) {
  return FREE_TIER_SLUGS.has(tool.slug) && !WALLET_ONLY_SLUGS.has(tool.slug);
}

function clampInt(value, dflt, min, max) {
  const n = parseInt(value, 10);
  if (Number.isNaN(n)) return dflt;
  return Math.min(Math.max(n, min), max);
}

// Stable across restarts when POW_SECRET is set; otherwise a random per-process
// secret (outstanding challenges simply expire on restart). Intentionally does
// NOT fall back to CDP_API_KEY_SECRET: that secret authenticates on-chain
// settlement, and reusing it as the PoW HMAC key would cross one credential
// across two trust domains. Set a dedicated POW_SECRET in production for a
// durable PoW token signer.
const SECRET = process.env.POW_SECRET || randomBytes(32).toString("hex");
// 16 bits ≈ 65k hashes ≈ ~0.1-0.3s of client CPU: enough to make bulk abuse of
// the (near-free-to-serve) CPU tools uneconomic, while keeping a one-off call
// snappy. Higher difficulties have brutal tail latency (difficulty 20 p90 ≈ 12s)
// because solving is a memoryless random search. Tune via POW_DIFFICULTY.
export const POW_DIFFICULTY = clampInt(process.env.POW_DIFFICULTY, 16, 8, 28);
/**
 * What one solve costs, said one way on every page and derived from the live
 * difficulty. Measured with the published client solver (client/index.js
 * solvePow) at difficulty 16 on a laptop: median 22 ms, p99 150 ms over 300
 * solves. Pages had stated it four ways ("a few seconds", "about a second",
 * "a few hundred milliseconds", "sub-second"). Above 17 bits the tail grows
 * fast enough that "a fraction of a second" stops being true, so the phrase
 * changes with the difficulty rather than staying a typed claim.
 */
export function powCostPhrase(difficulty = POW_DIFFICULTY) {
  const hashes = (2 ** difficulty).toLocaleString("en-US");
  const time = difficulty <= 17 ? "a fraction of a second of CPU on a laptop" : "a few seconds of CPU or more";
  return `about ${hashes} sha256 hashes on average, ${time}`;
}
const TTL_SECONDS = clampInt(process.env.POW_TTL_SECONDS, 300, 30, 3600);

function sign(payload) {
  return createHmac("sha256", SECRET).update(payload).digest("base64url");
}

function leadingZeroBits(buf) {
  let bits = 0;
  for (const byte of buf) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    bits += Math.clz32(byte) - 24; // clz32 of an 8-bit value is 24..31
    break;
  }
  return bits;
}

// --- Status-probe challenge ---------------------------------------------------
// The Cloudflare status Worker (workers/status-probe) observes the paid-call
// path end to end: challenge, solve, unlock, payload. It is sized to the
// tightest Workers CPU limit (10 ms per invocation), which a normal 16-bit solve
// would blow many times over, and it deliberately does not hold POW_SECRET, so
// it cannot mark its call as ours with a heartbeat token. What it walks is
// therefore NOT the buyer's challenge (difficulty, TTL and token shape all
// differ below); the GitHub heartbeat still walks the buyer's, and /status
// judges paid-call per observer so a success here cannot clear a failure
// there (stateFromSources in src/status-store.js).
//
// So a caller presenting STATUS_PROBE_TOKEN (checked in server.js, the only
// reader of that variable) is issued, for PROBE_POW_SLUG ONLY, a challenge at
// PROBE_POW_DIFFICULTY whose signed payload carries PROBE_MARK. The mark is
// inside the HMAC, so it cannot be added to a normal token or stripped from a
// probe token, and the difficulty cannot be lowered on either. A marked token
// redeems on PROBE_POW_SLUG and nowhere else, once, within PROBE_TTL_SECONDS,
// and verifySolution reports it as the probe's so the dispatcher books the
// call as internal exactly like the heartbeat's. Nothing about it reaches a
// paid route or an operator surface.
//
// 4 bits = 16 hashes expected. Sized against the Worker's measured SHA-256
// cost (see the budget note in workers/status-probe/src/index.js), not for
// abuse resistance: the token is what stands between a stranger and this
// challenge, and the Worker refuses to solve anything harder than it can.
export const PROBE_POW_SLUG = "hash";
export const PROBE_POW_DIFFICULTY = 4;
const PROBE_TTL_SECONDS = 120;
const PROBE_MARK = "probe";

/**
 * Issue a signed, single-use challenge. `slug` strictly scopes the token to
 * one tool so a challenge can't be retargeted at a different route.
 * `{ probe: true }` issues the status probe's challenge (see above); it is
 * refused for any slug but PROBE_POW_SLUG.
 */
export function issueChallenge(slug, { probe = false } = {}) {
  if (probe && slug !== PROBE_POW_SLUG) throw new Error(`the status-probe challenge is issued for "${PROBE_POW_SLUG}" only`);
  const difficulty = probe ? PROBE_POW_DIFFICULTY : POW_DIFFICULTY;
  const ttl = probe ? Math.min(PROBE_TTL_SECONDS, TTL_SECONDS) : TTL_SECONDS;
  const challenge = randomBytes(16).toString("hex");
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const payload = probe
    ? `${challenge}.${exp}.${difficulty}.${slug}.${PROBE_MARK}`
    : `${challenge}.${exp}.${difficulty}.${slug}`;
  const token = `${payload}.${sign(payload)}`;
  // Opportunistically prune expired replay rows (cheap, indexed by exp).
  pruneStmt.run(Math.floor(Date.now() / 1000));
  return {
    algorithm: "sha256",
    challenge,
    difficulty,
    slug,
    rule: `Find an integer nonce such that sha256("${challenge}:" + nonce) has at least ${difficulty} leading zero bits.`,
    expiresAt: exp,
    ttlSeconds: ttl,
    submitHeader: "X-Pow-Solution",
    submitFormat: "<token>:<nonce>",
    // You HASH one field and SEND a different one. Everything above describes
    // the work; without this line the two strings are easy to conflate, and
    // doing so yields a 402 indistinguishable from not having paid at all.
    // Spelled out here because this response is the only thing a wallet-less
    // agent reads before its first successful call.
    submitNote:
      "Hash the `challenge` field; submit the `token` field. They are different values: " +
      "`challenge` is the 32-hex puzzle input, `token` is the signed credential the server accepts. " +
      `Send header ${"X-Pow-Solution"}: <the token field>:<your nonce>`,
    token,
  };
}

/**
 * Verify a submitted "<token>:<nonce>" against the route's slug. Returns
 * { ok: true, probe } on success (and consumes the challenge), or
 * { ok:false, reason }. `probe` is true only for a status-probe token, which the
 * caller books as internal traffic.
 */
export function verifySolution(headerValue, slug) {
  const r = verifyLocal(headerValue, slug);
  if (!r.ok) return r;
  // Shared with the other containers after the fact (see Postgres mode above).
  if (PG) pgRecordUsed(r.challenge, r.exp);
  return { ok: true, probe: r.probe };
}

/** Where a redemption is refused although the solution is sound. */
export const POW_STORE_UNANSWERED_REASON = "the shared store did not answer, so this tool is not served free right now; pay for the call, or solve a fresh challenge shortly";

/**
 * verifySolution for the gate: the same checks, then, with the shared table
 * configured, the atomic claim there before the call is served (see Postgres
 * mode above). Resolves what verifySolution returns. `failClosed` is for a
 * free tool with a real cost per call: when the table does not answer inside
 * the bound it is refused (the challenge stays used) instead of served on the
 * local check.
 */
export async function claimSolution(headerValue, slug, { failClosed = false } = {}) {
  const r = verifyLocal(headerValue, slug);
  if (!r.ok) return r;
  if (!PG) return { ok: true, probe: r.probe };
  const verdict = await pgClaim(r.challenge, r.exp);
  if (verdict === "won") { claimStats.shared++; return { ok: true, probe: r.probe }; }
  if (verdict === "taken") { claimStats.refused++; return { ok: false, reason: "challenge already used" }; }
  claimStats.unanswered++;
  if (failClosed) { claimStats.failedClosed++; return { ok: false, reason: POW_STORE_UNANSWERED_REASON, storeUnanswered: true }; }
  return { ok: true, probe: r.probe };
}

/** Every check that needs no other container, ending with this one's own
 *  single-use mark. On success also the challenge and its expiry. */
function verifyLocal(headerValue, slug) {
  if (typeof headerValue !== "string" || !headerValue) return { ok: false, reason: "missing solution" };
  const sep = headerValue.lastIndexOf(":");
  if (sep < 0) return { ok: false, reason: "malformed solution (expected <token>:<nonce>)" };
  const token = headerValue.slice(0, sep);
  const nonce = headerValue.slice(sep + 1);
  if (!nonce) return { ok: false, reason: "missing nonce" };

  const parts = token.split(".");
  // Five parts is a normal token; six is a status-probe token, whose fifth part
  // must be the probe mark (it sits inside the signed payload, so it is checked
  // by the signature below as well).
  const isProbe = parts.length === 6 && parts[4] === PROBE_MARK;
  if (parts.length !== 5 && !isProbe) {
    // THE FREE TIER'S ONE SHARP EDGE, named instead of shrugged at.
    //
    // The challenge response carries two different strings: `challenge` (the
    // 32-hex value you HASH) and `token` (the signed value you SEND). An agent
    // that hashes `challenge` and then submits `challenge` has done the work
    // correctly and gets a 402 that is byte-identical to "you did not pay" —
    // a silent failure on the exact path meant to turn a wallet-less agent
    // into a user. "malformed token" did not hint at which of the two it
    // wanted. This costs one regex and converts a dead end into an instruction.
    const looksLikeChallenge = /^[0-9a-f]{32}$/i.test(token);
    return {
      ok: false,
      reason: looksLikeChallenge
        ? "sent the 'challenge' field; send the 'token' field instead - hash `challenge`, submit `token` (they are two different values in the challenge response)"
        : "malformed token - submit the `token` field from the challenge response verbatim, as `<token>:<nonce>`",
    };
  }
  const [challenge, expStr, diffStr, tokSlug] = parts;
  const sig = parts[parts.length - 1];
  const payload = isProbe
    ? `${challenge}.${expStr}.${diffStr}.${tokSlug}.${PROBE_MARK}`
    : `${challenge}.${expStr}.${diffStr}.${tokSlug}`;

  // 1. Signature (constant-time).
  if (!secretEqual(String(sig), sign(payload))) return { ok: false, reason: "bad signature" };

  // 2. Expiry.
  const exp = parseInt(expStr, 10);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return { ok: false, reason: "challenge expired" };

  // 3. Scope: token must be for exactly this tool (wildcards are not issued
  //    and not accepted — legacy "*" tokens fail here by design).
  if (tokSlug !== slug) return { ok: false, reason: `challenge scoped to "${tokSlug}", not "${slug}"` };
  // A probe token is only ever issued for PROBE_POW_SLUG; refuse one naming any
  // other slug even if it carried a valid signature (belt to the issuer's check).
  if (isProbe && tokSlug !== PROBE_POW_SLUG) return { ok: false, reason: "a status-probe challenge redeems on its own slug only" };

  // 4. Proof of work (difficulty is fixed in the signed token — cannot be downgraded).
  const difficulty = parseInt(diffStr, 10);
  const digest = createHash("sha256").update(`${challenge}:${nonce}`).digest();
  if (leadingZeroBits(digest) < difficulty) return { ok: false, reason: "insufficient work" };

  // 5. Single-use: the first valid submission wins; a replay hits the PK constraint.
  try {
    markStmt.run(challenge, exp);
  } catch {
    return { ok: false, reason: "challenge already used" };
  }
  // Prune here too, so a solve-heavy/issue-light workload can't grow the table.
  pruneStmt.run(Math.floor(Date.now() / 1000));
  return { ok: true, probe: isProbe, challenge, exp };
}

// --- Heartbeat token --------------------------------------------------------
// Internal-probe attribution. The /__operator dashboard breaks served traffic
// into three rails (USDC / PoW / Heartbeat) so the maintainer can see *real*
// external demand at a glance. We used to identify the probe by a plain
// User-Agent string ("agent402-heartbeat/1.0"), but anyone could spoof that to
// poison the heartbeat counter and hide their own traffic in our internal rail.
//
// Fix: the probe HMACs the current UTC minute with the same POW_SECRET, so a
// caller has to know the secret to mint a valid token. A ±5 minute skew window
// covers clock drift between the scheduler runner and prod, and secretEqual
// avoids signature timing leaks.
const HEARTBEAT_WINDOW_MS = 60_000;
const HEARTBEAT_SKEW_WINDOWS = 5;

function heartbeatTokenForMinute(minute) {
  return createHmac("sha256", SECRET).update(`heartbeat:${minute}`).digest("base64url").slice(0, 32);
}

/** Mint a token for the current minute — used by the heartbeat workflow probe. */
export function issueHeartbeatToken(nowMs = Date.now()) {
  return heartbeatTokenForMinute(Math.floor(nowMs / HEARTBEAT_WINDOW_MS));
}

/** Verify a header value against the rolling ±skew window. */
export function verifyHeartbeatToken(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== "string" || !headerValue) return false;
  const minute = Math.floor(nowMs / HEARTBEAT_WINDOW_MS);
  for (let offset = -HEARTBEAT_SKEW_WINDOWS; offset <= HEARTBEAT_SKEW_WINDOWS; offset++) {
    if (secretEqual(headerValue, heartbeatTokenForMinute(minute + offset))) return true;
  }
  return false;
}

/** What every place that names the bare challengeUrl says beside it: a challenge
 *  is for one tool, so the URL answers only with that tool's slug. */
export function challengeUrlHelp(baseUrl) {
  return {
    challengeUrlTemplate: `${baseUrl}/api/pow/challenge?slug={slug}`,
    challengeUrlExample: `${baseUrl}/api/pow/challenge?slug=hash`,
    challengeUrlNote: "slug is required: a challenge is issued for one tool. GET /api/pow lists the eligible slugs.",
  };
}

/** Machine-readable description of the PoW option for discovery surfaces. */
export function powInfo(baseUrl, computeSlugs) {
  return {
    type: "proof-of-work",
    summary:
      "Agents without a wallet can access the pure-CPU tools by solving a sha256 puzzle (a fraction of a second of the caller's CPU) instead of paying USDC. No money, no AI tokens, no model involved. Request a challenge, solve it, and resend with the X-Pow-Solution header.",
    challengeUrl: `${baseUrl}/api/pow/challenge`,
    ...challengeUrlHelp(baseUrl),
    difficultyBits: POW_DIFFICULTY,
    ttlSeconds: TTL_SECONDS,
    submitHeader: "X-Pow-Solution",
    submitFormat: "<token>:<nonce>",
    eligibleTools: computeSlugs,
    note: "Network/browser/storage tools (render, screenshot, pdf, memory, http-check, etc.) have no proof-of-work tier: they are paid per call, by a prepaid credits key or from a wallet (memory takes a wallet only).",
    solverExample:
      'const c = await (await fetch(BASE+"/api/pow/challenge?slug=hash")).json();\n' +
      'const { createHash } = await import("node:crypto");\n' +
      "let n = 0, lz = (b)=>{let t=0;for(const x of b){if(!x){t+=8;continue;}t+=Math.clz32(x)-24;break;}return t;};\n" +
      'while (lz(createHash("sha256").update(c.challenge+":"+n).digest()) < c.difficulty) n++;\n' +
      'const res = await fetch(BASE+"/api/hash",{method:"POST",headers:{"Content-Type":"application/json","X-Pow-Solution":c.token+":"+n},body:JSON.stringify({text:"hello"})});',
  };
}

// Operator heap read (/__operator/heap.json `stores`).
registerSqliteStore("pow.db", () => db, { note: "proof-of-work database" });
