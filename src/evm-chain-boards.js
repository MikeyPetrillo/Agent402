// The other-chain settlement boards: for every EVM rail we accept other than
// Base (Base has its own seller board and the chain-wide economy reading),
// the 7-day count of per-call USDC transfers into the payout addresses that
// sellers in our open index advertise on that chain.
//
// The chains come from the rails list (liveRails(), src/rails.js) joined to
// the scan configs (rankableChains(), src/leaderboard.js) by CAIP-2 id, so a
// rail added there is read here with no list to edit; a rail the scanner has
// no config for is named in `unscannable`, never skipped in silence
// (scripts/test-evm-chain-boards.js).
//
// Each chain is the Base board's own scan (runLeaderboard) with no registry
// walk (`bazaar: false`), the crawl's payTo wallets for that chain only, no
// funding pass and a 7-day window. Only counts are kept: the transfers that
// pass the board's per-call rules, the addresses paid, the addresses read,
// whether every range was read. No address, amount or payer is kept or served.
// This server's own receiving and spending wallets are left out of the scan.
//
// Off unless EVM_CHAIN_BOARDS=on: the rebuild is a few hundred eth_getLogs
// calls per chain twice a day, at its own board slots (src/board-refresh-slots.js).
// Off, the stats page names each of these chains as not read.
//
// RANKED CHAINS (RANKED_EVM_CHAINS: Celo). A ranked chain's sellers are also
// ranked on /leaderboard and /api/leaderboard?chain=<key> the way the Base
// board ranks Base's: the same scan's ranked rows (calls settled, USDC
// settled, distinct buyers, concentration, by the board's per-call and
// price-match rules) are kept beside its counts, in `boards`, never in
// `chains`, so the stats reading stays free of addresses. A ranked chain is
// read whatever EVM_CHAIN_BOARDS says, at the same slots, unless its own
// switch is off (CELO_BOARD=off): with the boards off, the rebuild reads the
// ranked chains alone. Its rows are bounded (RANKED_BOARD_ROWS_MAX).
import { liveRails } from "./rails.js";
import { rankableChains, runLeaderboard, DEFAULTS } from "./leaderboard.js";
import { blocksForSeconds } from "./chain-block-time.js";
import { OUR_EVM_WALLETS } from "./revenue-live.js";
import { scheduleBoardRefresh, SLOT_PEER_FRESH_MS } from "./board-refresh-slots.js";
import { createDocumentCache } from "./json-document.js";
import { trackStoreReady } from "./state-db.js";
import { registerMemoryStore } from "./memory-stores.js";
import { redactSecrets } from "./tools/redact.js";

const { docFor } = createDocumentCache();
export const EVM_CHAIN_BOARDS_FILE = process.env.EVM_CHAIN_BOARDS_FILE || "/data/evm-chain-boards.json";
export const EVM_CHAIN_BOARDS_WINDOW_SECONDS = 7 * 86_400;
const BASE_CAIP2 = "eip155:8453";
/** EVM chains (besides Base) ranked on /leaderboard: CAIP-2 id -> its switch's reading. */
const RANKED = Object.freeze({ "eip155:42220": (env) => env.CELO_BOARD });
export const RANKED_EVM_CHAINS = Object.freeze(Object.keys(RANKED));
/** The most rows a ranked board keeps (the operator's /api/leaderboard ceiling). */
export const RANKED_BOARD_ROWS_MAX = 500;

/** Whether the boards run (EVM_CHAIN_BOARDS=on). */
export function evmChainBoardsEnabled(env = process.env) {
  return String(env.EVM_CHAIN_BOARDS || "").trim().toLowerCase() === "on";
}

/** Whether a ranked chain's board runs: on unless its switch reads off (CELO_BOARD=off). */
export function rankedChainEnabled(caip2, env = process.env) {
  const sw = Object.hasOwn(RANKED, caip2) ? RANKED[caip2] : null;
  return Boolean(sw) && String(sw(env) || "").trim().toLowerCase() !== "off";
}

/** The ranked chains this server reads now (CAIP-2 ids). */
export function rankedChainsOn(env = process.env) {
  return RANKED_EVM_CHAINS.filter((c) => rankedChainEnabled(c, env));
}

/** The chains one rebuild reads: every board chain while EVM_CHAIN_BOARDS=on, else the ranked chains alone. */
export function boardChainsToRead({ chains = evmBoardChains().chains, env = process.env } = {}) {
  if (evmChainBoardsEnabled(env)) return chains;
  const on = new Set(rankedChainsOn(env));
  return chains.filter((c) => on.has(c.caip2));
}

/**
 * A ranked chain's board from its scan: the snapshot fields the Base board
 * serves, rows capped at RANKED_BOARD_ROWS_MAX; never the router's wallet
 * evidence, the funding pass or the RPC figures (pure, for tests).
 */
export function rankedBoardOf(snap, chain, now = Date.now()) {
  const rows = Array.isArray(snap?.leaderboard) ? snap.leaderboard : [];
  const keep = ["windowSeconds", "windowLabel", "maxCallUsd", "priceMatchMaxUsd", "scannedSellers", "walletsQueried", "scannedBlocks", "partial", "windowNote", "sellersSampled", "sellerSampleNote", "sellersEligible", "scanSkipped", "reason"];
  const out = { spec: "x402-leaderboard/1", chain: chain.key, network: chain.caip2, chainName: chain.name || chain.key, asOf: snap?.asOf || new Date(now).toISOString() };
  for (const k of keep) if (snap && snap[k] !== undefined) out[k] = snap[k];
  out.leaderboard = rows.slice(0, RANKED_BOARD_ROWS_MAX);
  if (rows.length > RANKED_BOARD_ROWS_MAX) { out.rowsCapped = true; out.rowsTotal = rows.length; }
  return out;
}

/**
 * The chains the boards read: every EVM rail in `rails` other than Base that
 * has a scan config, in rails order; `unscannable` names the EVM rails with
 * none. Pure over its two inputs (both derived, never typed here).
 */
export function evmBoardChains({ rails = liveRails(), scan = rankableChains() } = {}) {
  const byCaip2 = new Map(scan.map((c) => [c.caip2, c]));
  const chains = [], unscannable = [];
  for (const r of rails) {
    if (!String(r.caip2 || "").startsWith("eip155:") || r.caip2 === BASE_CAIP2) continue;
    const c = byCaip2.get(r.caip2);
    if (c) chains.push({ key: c.key, caip2: r.caip2, name: r.name, asset: r.asset });
    else unscannable.push({ caip2: r.caip2, name: r.name, asset: r.asset });
  }
  return { chains, unscannable };
}

/** One chain's counts from a board snapshot (pure, for tests). */
export function chainCounts(snap) {
  const ev = snap?.walletEvidence && typeof snap.walletEvidence === "object" ? Object.values(snap.walletEvidence) : [];
  return {
    transfers7d: ev.reduce((s, w) => s + (Number(w?.callsSettled) || 0), 0),
    addressesPaid7d: ev.filter((w) => Number(w?.callsSettled) > 0).length,
    addressesRead: Number(snap?.walletsQueried) || 0,
    complete: !snap?.partial,
  };
}

/** The crawl's payTo map for a chain with our own wallets removed (same Map shape). */
export function withoutOwnWallets(map, own) {
  if (!map || typeof map.entries !== "function") return new Map();
  const out = new Map();
  for (const [w, origins] of map.entries()) if (!own.has(String(w).toLowerCase())) out.set(w, origins);
  if (map.verified) Object.defineProperty(out, "verified", { value: map.verified });
  return out;
}

/** The scan's call figures: eth_getLogs calls, failed ones, and calls per answering host. */
export function rpcFigures(snap) {
  const r = snap?.rpcScan || {};
  const hosts = r.hosts && typeof r.hosts === "object" ? Object.fromEntries(Object.entries(r.hosts).map(([h, v]) => [String(h).replace(/[^a-z0-9.:-]/gi, "").slice(0, 80), Number(v) || 0])) : {};
  return { getLogsCalls: Number(r.getLogsCalls) || 0, failedCalls: Number(r.failedCalls) || 0, rpcHosts: hosts };
}
const rpcHostsWord = (hosts) => Object.keys(hosts).length ? Object.entries(hosts).map(([h, v]) => `${h} x${v}`).join(", ") : "no host";

/**
 * The eth_getLogs calls one full read of a chain makes: block ranges of the
 * board's chunk size over the 7-day window at the chain's block time, times
 * wallet chunks of the board's chunk size. The logged figure is the read's own.
 */
export function plannedGetLogsCalls(chainKey, wallets, { blocksFor = blocksForSeconds, chunkBlocks = DEFAULTS.chunkBlocks, walletChunk = DEFAULTS.walletChunk } = {}) {
  const span = blocksFor(chainKey, EVM_CHAIN_BOARDS_WINDOW_SECONDS);
  return Math.ceil((span + 1) / chunkBlocks) * Math.ceil(Math.max(0, wallets) / walletChunk);
}

let current = null; // { generatedAt, windowSeconds, chains: { [caip2]: {...counts, asOf} | { error } } }
let slotSchedule = null;

/** The served reading: counts per chain, or null before the first rebuild (never a ranked board's rows). */
export function evmChainBoardsSnapshot() {
  if (!current) return null;
  const { boards: _rows, ...counts } = current;
  return { ...counts, chains: { ...current.chains } };
}

/** The keys of the ranked chains served now ("celo"). */
export function rankedBoardKeysOn(env = process.env) {
  const on = new Set(rankedChainsOn(env));
  return evmBoardChains().chains.filter((c) => on.has(c.caip2)).map((c) => c.key);
}

/**
 * What /api/leaderboard's ?chain= value names: a ranked chain's key when its
 * board is on, false when it names a ranked chain switched off (a 404), null
 * for anything else (the route serves Base for no value or `base`, and
 * answers 400 for any other).
 */
export function rankedBoardForQuery(value, env = process.env) {
  const k = String(value || "").toLowerCase();
  const c = k ? evmBoardChains().chains.find((x) => x.key === k && RANKED_EVM_CHAINS.includes(x.caip2)) : null;
  if (!c) return null;
  return rankedChainEnabled(c.caip2, env) ? c.key : false;
}

/**
 * A ranked chain's board by its key ("celo") or CAIP-2 id, as /leaderboard
 * and /api/leaderboard?chain= serve it; a warming placeholder before its
 * first rebuild; null for a chain that is not ranked or whose switch is off.
 */
export function rankedEvmBoard(chainKey, env = process.env) {
  const k = String(chainKey || "").toLowerCase();
  const c = evmBoardChains().chains.find((x) => x.key === k || x.caip2 === k);
  if (!c || !rankedChainEnabled(c.caip2, env)) return null;
  const b = current?.boards?.[c.caip2];
  if (b && Array.isArray(b.leaderboard)) return { ...b, warming: false, cache: { cachedAt: b.asOf || null, lastError: b.lastError || null, generatedAt: current.generatedAt || null } };
  return { spec: "x402-leaderboard/1", chain: c.key, network: c.caip2, chainName: c.name || c.key, asOf: null, warming: true, scannedBlocks: 0, windowSeconds: EVM_CHAIN_BOARDS_WINDOW_SECONDS, windowLabel: "7d", maxCallUsd: DEFAULTS.maxCallUsd, leaderboard: [], cache: { cachedAt: null, lastError: b?.error || null, generatedAt: current?.generatedAt || null } };
}

/**
 * One rebuild: each chain in turn, its counts kept on success; a chain whose
 * scan fails keeps its previous counts (marked with the error) or reads the
 * error alone. Never throws.
 */
export async function refreshEvmChainBoards({ payTosFor, prices = null, own = new Set(), signal = null, scan = runLeaderboard, chains = evmBoardChains().chains, ranked = new Set(rankedChainsOn()), now = () => Date.now(), log = (line) => console.log(line) } = {}) {
  const prev = current?.chains || {};
  const prevBoards = current?.boards || {};
  // Only the chains this rebuild reads stand in the new reading (each keeps its
  // last counts when its scan fails), so a chain no longer read is not served.
  const next = {};
  const boards = {};
  const summary = [];
  for (const c of chains) {
    if (signal?.aborted) return { aborted: true };
    try {
      const snap = await scan({
        chain: c.key, bazaar: false, fundingScan: false, reportRpc: true, windowSeconds: EVM_CHAIN_BOARDS_WINDOW_SECONDS, signal,
        crawledWallets: async () => withoutOwnWallets(await payTosFor(c.caip2), own),
        ...(prices ? { crawledPrices: () => prices(c.caip2) } : {}),
      });
      if (snap?.aborted) return { aborted: true };
      const rpc = rpcFigures(snap);
      next[c.caip2] = { ...chainCounts(snap), ...rpc, asOf: snap?.asOf || new Date(now()).toISOString() };
      if (ranked.has(c.caip2)) boards[c.caip2] = rankedBoardOf(snap, c, now());
      summary.push(`${c.key} ${rpc.getLogsCalls} eth_getLogs${rpc.failedCalls ? ` (${rpc.failedCalls} failed)` : ""} via ${rpcHostsWord(rpc.rpcHosts)}`);
    } catch (e) {
      const error = redactSecrets(String(e?.message || e)).slice(0, 160);
      next[c.caip2] = prev[c.caip2] && !prev[c.caip2].error ? { ...prev[c.caip2], lastError: error } : { error };
      if (ranked.has(c.caip2)) boards[c.caip2] = prevBoards[c.caip2] && Array.isArray(prevBoards[c.caip2].leaderboard) ? { ...prevBoards[c.caip2], lastError: error } : { error };
      summary.push(`${c.key} failed`);
    }
  }
  // One line per rebuild: each chain's eth_getLogs calls and the hosts that
  // answered them (host only, never a URL: an Alchemy URL carries its key).
  log(`[evm-chain-boards] rebuild: ${summary.join("; ")}`);
  current = { generatedAt: now(), windowSeconds: EVM_CHAIN_BOARDS_WINDOW_SECONDS, chains: next, ...(Object.keys(boards).length ? { boards } : {}) };
  try { docFor(EVM_CHAIN_BOARDS_FILE).saveSync(current); } catch { /* the reading stays in memory */ }
  return current;
}

const wellFormed = (j) => Boolean(j && Number.isFinite(j.generatedAt) && j.chains && typeof j.chains === "object");
/**
 * The saved reading, read once at start: the state database's row on a build
 * with one (document `evm-chain-boards.json`; production has no /data
 * volume), else the file. Resolves true when a reading was adopted.
 */
export function loadEvmChainBoards() {
  const d = docFor(EVM_CHAIN_BOARDS_FILE);
  if (d.backend === "pg") {
    const p = d.load(null, { onLoad: (j) => { if (wellFormed(j) && !current) current = j; } }).then(() => current != null, () => false);
    trackStoreReady(p);
    return p;
  }
  try { const j = d.loadSync(null); if (wellFormed(j)) { current = j; return Promise.resolve(true); } } catch { /* cold start */ }
  return Promise.resolve(false);
}
/** Adopt the stored reading when it is newer than ours and inside the slot's freshness window. */
export async function adoptFreshStored(now = Date.now()) {
  let r;
  try { r = await docFor(EVM_CHAIN_BOARDS_FILE).read({ quiet: true }); } catch { return false; }
  const j = r?.ok && r.exists ? r.body : null;
  if (!wellFormed(j) || now - j.generatedAt >= SLOT_PEER_FRESH_MS) return false;
  if (!current || j.generatedAt > current.generatedAt) current = j;
  return true;
}
/** Where the reading is kept: "pg" (the state database) or "file". */
export function evmChainBoardsBackend() { return docFor(EVM_CHAIN_BOARDS_FILE).backend; }
/** Resolves once the last save has landed (tests, shutdown). */
export function flushEvmChainBoards() { return docFor(EVM_CHAIN_BOARDS_FILE).flush(); }

/** Start the boards at their slots (no-op unless EVM_CHAIN_BOARDS=on or a ranked chain is on). */
export function startEvmChainBoards({ payTosFor, prices = null, ownWallets = [], delayMs = 240_000 } = {}) {
  if (!evmChainBoardsEnabled() && !rankedChainsOn().length) { console.log("[evm-chain-boards] off (EVM_CHAIN_BOARDS is not on and no ranked chain is on)"); return; }
  if (!evmChainBoardsEnabled()) console.log(`[evm-chain-boards] ranked chains only: ${boardChainsToRead().map((c) => c.key).join(", ") || "none"}`);
  if (slotSchedule) return;
  loadEvmChainBoards();
  const own = new Set([...OUR_EVM_WALLETS, ...ownWallets].filter((w) => typeof w === "string" && w).map((w) => w.toLowerCase()));
  slotSchedule = scheduleBoardRefresh({
    board: "evm",
    run: async ({ slot, signal }) => {
      // A reading another container saved for this slot is adopted, not read again.
      if (slot && await adoptFreshStored()) return current;
      return refreshEvmChainBoards({ payTosFor, prices, own, signal, chains: boardChainsToRead() });
    },
    snapshotAt: () => Number(current?.generatedAt) || 0,
    bootDelayMs: delayMs,
  });
}
export function stopEvmChainBoards() { if (slotSchedule) slotSchedule.stop(); slotSchedule = null; }
export function __testReset() { current = null; stopEvmChainBoards(); }

registerMemoryStore("evm-chain-boards.current", () => current, { note: "other-chain settlement counts and the ranked chains' boards" });
