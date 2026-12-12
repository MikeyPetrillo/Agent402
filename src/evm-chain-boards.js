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

/** Whether the boards run (EVM_CHAIN_BOARDS=on). */
export function evmChainBoardsEnabled(env = process.env) {
  return String(env.EVM_CHAIN_BOARDS || "").trim().toLowerCase() === "on";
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

/** The served reading: counts per chain, or null before the first rebuild. */
export function evmChainBoardsSnapshot() {
  return current ? { ...current, chains: { ...current.chains } } : null;
}

/**
 * One rebuild: each chain in turn, its counts kept on success; a chain whose
 * scan fails keeps its previous counts (marked with the error) or reads the
 * error alone. Never throws.
 */
export async function refreshEvmChainBoards({ payTosFor, prices = null, own = new Set(), signal = null, scan = runLeaderboard, chains = evmBoardChains().chains, now = () => Date.now(), log = (line) => console.log(line) } = {}) {
  const prev = current?.chains || {};
  const next = { ...prev };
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
      summary.push(`${c.key} ${rpc.getLogsCalls} eth_getLogs${rpc.failedCalls ? ` (${rpc.failedCalls} failed)` : ""} via ${rpcHostsWord(rpc.rpcHosts)}`);
    } catch (e) {
      const error = redactSecrets(String(e?.message || e)).slice(0, 160);
      next[c.caip2] = prev[c.caip2] && !prev[c.caip2].error ? { ...prev[c.caip2], lastError: error } : { error };
      summary.push(`${c.key} failed`);
    }
  }
  // One line per rebuild: each chain's eth_getLogs calls and the hosts that
  // answered them (host only, never a URL: an Alchemy URL carries its key).
  log(`[evm-chain-boards] rebuild: ${summary.join("; ")}`);
  current = { generatedAt: now(), windowSeconds: EVM_CHAIN_BOARDS_WINDOW_SECONDS, chains: next };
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

/** Start the boards at their slots (no-op unless EVM_CHAIN_BOARDS=on). */
export function startEvmChainBoards({ payTosFor, prices = null, ownWallets = [], delayMs = 240_000 } = {}) {
  if (!evmChainBoardsEnabled()) { console.log("[evm-chain-boards] off (EVM_CHAIN_BOARDS is not on)"); return; }
  if (slotSchedule) return;
  loadEvmChainBoards();
  const own = new Set([...OUR_EVM_WALLETS, ...ownWallets].filter((w) => typeof w === "string" && w).map((w) => w.toLowerCase()));
  slotSchedule = scheduleBoardRefresh({
    board: "evm",
    run: async ({ slot, signal }) => {
      // A reading another container saved for this slot is adopted, not read again.
      if (slot && await adoptFreshStored()) return current;
      return refreshEvmChainBoards({ payTosFor, prices, own, signal });
    },
    snapshotAt: () => Number(current?.generatedAt) || 0,
    bootDelayMs: delayMs,
  });
}
export function stopEvmChainBoards() { if (slotSchedule) slotSchedule.stop(); slotSchedule = null; }
export function __testReset() { current = null; stopEvmChainBoards(); }

registerMemoryStore("evm-chain-boards.current", () => current, { note: "other-chain settlement counts" });
