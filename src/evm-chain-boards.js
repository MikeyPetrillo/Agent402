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
import { rankableChains, runLeaderboard } from "./leaderboard.js";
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
export async function refreshEvmChainBoards({ payTosFor, prices = null, own = new Set(), signal = null, scan = runLeaderboard, chains = evmBoardChains().chains, now = () => Date.now() } = {}) {
  const prev = current?.chains || {};
  const next = { ...prev };
  for (const c of chains) {
    if (signal?.aborted) return { aborted: true };
    try {
      const snap = await scan({
        chain: c.key, bazaar: false, fundingScan: false, windowSeconds: EVM_CHAIN_BOARDS_WINDOW_SECONDS, signal,
        crawledWallets: async () => withoutOwnWallets(await payTosFor(c.caip2), own),
        ...(prices ? { crawledPrices: () => prices(c.caip2) } : {}),
      });
      if (snap?.aborted) return { aborted: true };
      next[c.caip2] = { ...chainCounts(snap), asOf: snap?.asOf || new Date(now()).toISOString() };
    } catch (e) {
      const error = redactSecrets(String(e?.message || e)).slice(0, 160);
      next[c.caip2] = prev[c.caip2] && !prev[c.caip2].error ? { ...prev[c.caip2], lastError: error } : { error };
    }
  }
  current = { generatedAt: now(), windowSeconds: EVM_CHAIN_BOARDS_WINDOW_SECONDS, chains: next };
  try { docFor(EVM_CHAIN_BOARDS_FILE).saveSync(current); } catch { /* the reading stays in memory */ }
  return current;
}

const wellFormed = (j) => Boolean(j && Number.isFinite(j.generatedAt) && j.chains && typeof j.chains === "object");
function loadPersisted() {
  const d = docFor(EVM_CHAIN_BOARDS_FILE);
  if (d.backend === "pg") {
    trackStoreReady(d.load(null, { onLoad: (j) => { if (wellFormed(j) && !current) current = j; } }));
    return;
  }
  try { const j = d.loadSync(null); if (wellFormed(j)) current = j; } catch { /* cold start */ }
}

/** Start the boards at their slots (no-op unless EVM_CHAIN_BOARDS=on). */
export function startEvmChainBoards({ payTosFor, prices = null, ownWallets = [], delayMs = 240_000 } = {}) {
  if (!evmChainBoardsEnabled()) { console.log("[evm-chain-boards] off (EVM_CHAIN_BOARDS is not on)"); return; }
  if (slotSchedule) return;
  loadPersisted();
  const own = new Set([...OUR_EVM_WALLETS, ...ownWallets].filter((w) => typeof w === "string" && w).map((w) => w.toLowerCase()));
  slotSchedule = scheduleBoardRefresh({
    board: "evm",
    run: ({ slot, signal }) => {
      // A peer container that rebuilt this slot already: nothing to do.
      if (slot && current && Date.now() - current.generatedAt < SLOT_PEER_FRESH_MS) return Promise.resolve(current);
      return refreshEvmChainBoards({ payTosFor, prices, own, signal });
    },
    snapshotAt: () => Number(current?.generatedAt) || 0,
    bootDelayMs: delayMs,
  });
}
export function stopEvmChainBoards() { if (slotSchedule) slotSchedule.stop(); slotSchedule = null; }
export function __testReset() { current = null; stopEvmChainBoards(); }

registerMemoryStore("evm-chain-boards.current", () => current, { note: "other-chain settlement counts" });
