// Token traders kit: the most active traders of a token by volume over a
// recent block window, from the token's Uniswap v2 and v3 pool Swap logs read
// on chain here. Data only: amounts, counts and blocks, never a rating, a
// label or a recommendation.
//
// One call, in rounds (every read is a JSON-RPC request on the chain's lanes):
//   1. one batch: the head block, the token's decimals and symbol, the v3
//      factory's getPool for each quote token and fee tier, the v2 factory's
//      getPair for each quote token, and the reference WETH/USDC pool's
//      address (to value WETH in USD);
//   2. getLogs over the found pools for both Swap topics, newest range first,
//      in chunks of CHUNK_BLOCKS (a range the lane refuses for its size is
//      halved, down to MIN_CHUNK_BLOCKS), at most MAX_LOG_READS requests;
//      the walk stops once more than MAX_TXS transactions are seen;
//   3. one batch per TX_BATCH transactions: eth_getTransactionByHash for each
//      swap's transaction (the trader is its sender), plus the reference
//      pool's slot0.
// So a call makes at most 1 + MAX_LOG_READS + ceil(MAX_TXS / TX_BATCH) HTTP
// requests carrying at most readCeilingOf(network) JSON-RPC calls; the answer
// reports what it used (`reads`).
//
// Coverage: when more than MAX_TXS transactions swapped in the window, the
// answer keeps the newest whole blocks that fit (coveredFromBlock), and when
// the log reads run out before the window's first block, the window read so
// far; either way `complete` is false and `partialReasons` says why, in
// fields (src/partial-answer.js).
//
// Lanes: an operator's EVM_RPC_<chainId> (EVM_RPC_8453, EVM_RPC_1), then the
// keyed lane (ALCHEMY_API_KEY), never a PublicNode host; with neither the
// tool answers 503 (Base's own public RPC refuses eth_getLogs to it).
// Keyed reads count against the "alchemy" daily ceiling one unit per JSON-RPC
// call: the fetch hook (src/upstream-hard-caps.js) counts the HTTP request,
// and a batch's other calls are taken here.
//
// Covered by scripts/test-token-traders-kit.js (offline, stubbed fetch).

import { upstreamFetch, bodyUnderDeadline, underBudgetAll, PAYMENT_WINDOW_BUDGET_MS } from "../upstream-deadline.js";
import { readJsonCapped, readTextCapped, rpcAnswerCap } from "../capped-body.js";
import { priceFromSqrtPriceX96, unitsOf, V3_SELECTORS, V3_FEE_TIERS } from "../onchain-pool-price.js";
import { V3_SWAP_TOPIC } from "../stock-swap-bars.js";
import { partialFields, clampFields } from "../partial-answer.js";
import { redactSecrets } from "./redact.js";
import { hardCapNameForHost, takeHardCapShare, releaseHardCapShare, takeHardCap, releaseHardCap, hardCapError, neverReachedUpstream } from "../upstream-hard-caps.js";
import { notChargedHere } from "../not-charged.js";

// This tool's share of the keyed host's shared daily ceiling (HARD_CAP_SHARES
// in src/upstream-hard-caps.js, TOKEN_TOP_TRADERS_KEYED_DAILY_MAX): one unit
// per JSON-RPC call to that host (a batch counts each call), so its many-read calls never spend the
// ceiling other tools' keyed reads need.
export const KEYED_SHARE = "token-top-traders";

/** Seconds until the next 00:00 UTC (at least 1). */
export function secondsToNextUtcDay(now = Date.now()) {
  const next = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}
/** The share is spent: a 503 that charges nothing, retried at the next UTC day. */
export function shareSpentError(now = Date.now()) {
  const e = new Error(`This tool's daily share of its chain data reads is used up - retry after 00:00 UTC.${notChargedHere()}`);
  e.statusCode = 503;
  e.retryAfter = secondsToNextUtcDay(now);
  e.shareSpent = true;
  return e;
}

// keccak256("Swap(address,uint256,uint256,uint256,uint256,address)"), the Uniswap v2 pair's event.
export const V2_SWAP_TOPIC = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const GET_PAIR = "0xe6a43905"; // UniswapV2Factory.getPair(address,address)

const READ_MS = 10_000;
export const CHUNK_BLOCKS = 2_000;
export const MIN_CHUNK_BLOCKS = 50;
export const MAX_LOG_READS = 6;
export const MAX_TXS = 150;
export const TX_BATCH = 50;
export const MAX_LIMIT = 50;
export const DEFAULT_LIMIT = 20;
const HEAD_LAG_BLOCKS = 2; // a lane a block or two behind the head never reads as "no swaps"

// Uniswap deployments (https://docs.uniswap.org/contracts/v3/reference/deployments,
// .../v2/reference/smart-contracts/v2-deployments). Quotes are the tokens a
// pool's other side is valued in; stablecoins are valued at 1 USD.
export const NETWORKS = Object.freeze({
  base: Object.freeze({
    name: "base", chainId: 8453, alchemy: "base-mainnet", blockSeconds: 2,
    defaultBlocks: 1_800, maxBlocks: 7_200,
    v3Factory: "0x33128a8fc17869897dce68ed026d694621f6fdfd",
    v2Factory: "0x8909dc15e40173ff4699343b6eb8132c65e18ec6",
    weth: "0x4200000000000000000000000000000000000006",
    quotes: Object.freeze([
      Object.freeze({ symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18, stable: false }),
      Object.freeze({ symbol: "USDC", address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6, stable: true }),
    ]),
  }),
  ethereum: Object.freeze({
    name: "ethereum", chainId: 1, alchemy: "eth-mainnet", blockSeconds: 12,
    defaultBlocks: 300, maxBlocks: 1_200,
    v3Factory: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    v2Factory: "0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f",
    weth: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    quotes: Object.freeze([
      Object.freeze({ symbol: "WETH", address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", decimals: 18, stable: false }),
      Object.freeze({ symbol: "USDC", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, stable: true }),
      Object.freeze({ symbol: "USDT", address: "0xdac17f958d2ee523a2206206994597c13d831ec7", decimals: 6, stable: true }),
    ]),
  }),
});
const REF_FEE = 500; // the WETH/USDC 0.05% v3 pool values WETH in USD

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO = "0x0000000000000000000000000000000000000000";
const RANKS = Object.freeze(["volume", "bought", "sold"]);

// A lane's refusal of a getLogs range for its size, answered by halving.
const RANGE_REFUSAL_RE = /response size exceeded|up to an? [\d,]+ block range|block range (?:is )?too (?:large|wide)|range too large|query returned more than|exceeds? (?:max )?(?:range|results)|too many blocks|limited to a \d+ range|range is too large|ranges? over [\d,]+ blocks/i;
export const isRangeRefusal = (e) => !!e?.rangeRefusal || RANGE_REFUSAL_RE.test(String(e?.rpcMessage || e?.message || ""));

const METHOD = Object.freeze({
  trader: "The trader is the sender (from) of the transaction that made the swap, read per transaction, so a swap routed through a router or aggregator is credited to the wallet that signed it. A contract that settles other wallets' orders in one transaction is credited as one trader.",
  amounts: "Per swap, the token amount the pool paid out is bought and the amount it took in is sold; a transaction that swaps through two of the token's pools counts both legs. net = bought - sold.",
  usd: "USD values are the quote side of each swap: stablecoin quotes at 1 USD, WETH at the reference WETH/USDC v3 pool's price at the window's last block (not at each swap's time).",
  window: "The window is the last `blocks` blocks up to two blocks under the head. firstSeenBlock and lastSeenBlock are the wallet's first and last swap blocks inside the covered window.",
  pools: "The token's Uniswap v3 pools (every fee tier) and v2 pair against each quote token listed in quotePricesUsd. Swaps on other venues are not read.",
});

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

/** The lanes for a network: an operator's EVM_RPC_<chainId>, then the keyed
 *  lane; never a PublicNode host. Empty (the tool answers 503) without either:
 *  the keyless public lanes this kit could use do not serve eth_getLogs to it. */
export function lanesFor(network, env = process.env) {
  const key = String(env.ALCHEMY_API_KEY || "").trim();
  return [env[`EVM_RPC_${network.chainId}`], key ? `https://${network.alchemy}.g.alchemy.com/v2/${key}` : ""]
    .map((u) => String(u || "").trim())
    .filter((u, i, a) => u && a.indexOf(u) === i && !isPublicNode(u));
}
const isPublicNode = (u) => { try { return /(^|\.)publicnode\.com$/i.test(new URL(u).hostname); } catch { return true; } };

/** The most JSON-RPC calls one call can make on a network. */
export function readCeilingOf(network) {
  const q = network.quotes.length;
  const first = 3 + q * V3_FEE_TIERS.length + q + 1;
  return first + MAX_LOG_READS + MAX_TXS + 1;
}

function hostOf(url) { try { return new URL(url).host; } catch { return "?"; } }

/**
 * A JSON-RPC transport over `lanes` that counts what it sends. `send(calls)`
 * sends one HTTP request holding the calls (a batch when more than one) and
 * returns each call's result in order; a call's error is thrown as a 502
 * carrying `rpcMessage` (logged, never relayed). A lane that fails (transport,
 * HTTP status, malformed body) moves to the next one; a range refusal is
 * thrown at once for the caller to split.
 */
export function makeTransport(lanes) {
  const reads = { httpRequests: 0, rpcCalls: 0 };
  async function sendOn(url, calls, step) {
    const ctx = { label: "Chain data", step, timeoutMs: READ_MS, tag: "[token-traders]" };
    const body = calls.length === 1
      ? { jsonrpc: "2.0", id: 1, method: calls[0].method, params: calls[0].params }
      : calls.map((c, i) => ({ jsonrpc: "2.0", id: i + 1, method: c.method, params: c.params }));
    let capName = null;
    try { capName = hardCapNameForHost(new URL(url).host); } catch { capName = null; }
    const takenAt = Date.now();
    // A batch is counted per call: the share takes calls.length units, and
    // the shared ceiling, whose fetch hook counts the HTTP request as one,
    // takes the batch's other calls here.
    const units = calls.length;
    if (capName && !takeHardCapShare(KEYED_SHARE, capName, takenAt, units)) throw shareSpentError(takenAt);
    const extra = units - 1;
    if (capName && extra > 0 && !takeHardCap(capName, takenAt, extra)) {
      releaseHardCapShare(KEYED_SHARE, capName, takenAt, Date.now(), units);
      throw hardCapError();
    }
    reads.httpRequests++;
    reads.rpcCalls += calls.length;
    let res;
    try {
      res = await upstreamFetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }, ctx);
    } catch (e) {
      // A request that never left this process gives its units back.
      if (capName && (e?.hardCap || neverReachedUpstream(e?.cause ?? e))) {
        releaseHardCapShare(KEYED_SHARE, capName, takenAt, Date.now(), units);
        if (extra > 0) releaseHardCap(capName, takenAt, Date.now(), extra);
      }
      throw e;
    }
    if (res.status === 429) throw Object.assign(bad("Chain data rate limit reached upstream - retry shortly", 503), { upstreamStatus: 429, laneFailure: true });
    if (!res.ok) {
      let excerpt = "";
      try { excerpt = redactSecrets(await readTextCapped(res, 64_000)).slice(0, 200); } catch { /* ignore */ }
      console.warn(`[token-traders] upstream HTTP ${res.status} from ${hostOf(url)}: ${excerpt}`);
      throw Object.assign(bad(`Chain data upstream error (HTTP ${res.status})`, 502), { upstreamStatus: res.status, laneFailure: true });
    }
    let data;
    try { data = await bodyUnderDeadline(readJsonCapped(res, rpcAnswerCap(calls[0].method)), ctx); }
    catch (err) {
      if (err?.statusCode) throw err;
      // Past the cap: every lane holds the same rows, so the caller splits the range.
      if (err?.tooLarge && calls[0].method === "eth_getLogs") throw Object.assign(bad("Chain data upstream answered more than one read holds", 502), { rangeRefusal: true });
      throw Object.assign(bad("Chain data upstream returned a malformed response", 502), { laneFailure: true });
    }
    const list = calls.length === 1 && !Array.isArray(data) ? [{ ...data, id: 1 }] : data;
    if (!Array.isArray(list)) {
      const msg = typeof data?.error?.message === "string" ? data.error.message : "malformed batch";
      throw Object.assign(bad("Chain data upstream rejected the request", 502), { rpcMessage: msg, laneFailure: !RANGE_REFUSAL_RE.test(msg) });
    }
    const byId = new Map(list.map((d) => [d?.id, d]));
    return calls.map((c, i) => {
      const d = byId.get(i + 1);
      if (!d) throw Object.assign(bad("Chain data upstream returned an incomplete batch response", 502), { laneFailure: true });
      if (d.error) {
        const msg = typeof d.error === "string" ? d.error : String(d.error?.message ?? "unknown");
        console.warn(`[token-traders] ${c.method} JSON-RPC error from ${hostOf(url)}: ${redactSecrets(msg).slice(0, 200)}`);
        throw Object.assign(bad("Chain data upstream rejected the request", 502), { rpcMessage: msg, laneFailure: !RANGE_REFUSAL_RE.test(msg) });
      }
      return d.result;
    });
  }
  async function send(calls, step = calls[0]?.method || "data") {
    if (!lanes.length) throw bad("Chain data tools are not configured on this deployment for this network", 503);
    let last = null;
    for (const url of lanes) {
      try { return await sendOn(url, calls, step); }
      catch (e) {
        if (isRangeRefusal(e)) throw e;
        if (e?.hardCap || e?.shareSpent) throw e;
        last = e;
        if (!e?.laneFailure && !e?.upstreamFailure) throw e;
      }
    }
    throw last;
  }
  return { send, reads };
}

// ---- ABI helpers ------------------------------------------------------------
const pad32 = (hex) => String(hex).replace(/^0x/, "").toLowerCase().padStart(64, "0");
const word = (hex, i = 0) => {
  const d = String(hex ?? "").replace(/^0x/, "");
  return d.length >= (i + 1) * 64 && /^[0-9a-fA-F]*$/.test(d) ? d.slice(i * 64, (i + 1) * 64) : null;
};
const addrOfWord = (w) => (w ? "0x" + w.slice(-40).toLowerCase() : null);
const uintOfWord = (w) => BigInt("0x" + w);
const intOfWord = (w) => { const v = BigInt("0x" + w); return v >= 1n << 255n ? v - (1n << 256n) : v; };
const abs = (v) => (v < 0n ? -v : v);
const call = (to, data) => ({ method: "eth_call", params: [{ to, data }, "latest"] });

/** An ERC-20 symbol: an ABI string, or a bytes32 (older tokens). Null when unreadable. */
export function decodeSymbol(hex) {
  const d = String(hex ?? "").replace(/^0x/, "");
  if (!/^[0-9a-fA-F]*$/.test(d) || d.length < 64) return null;
  let bytes;
  try {
    if (d.length >= 128 && BigInt("0x" + d.slice(0, 64)) === 32n) {
      const len = Number(BigInt("0x" + d.slice(64, 128)));
      if (len > 64 || d.length < 128 + len * 2) return null;
      bytes = Buffer.from(d.slice(128, 128 + len * 2), "hex");
    } else {
      bytes = Buffer.from(d.slice(0, 64), "hex");
      const end = bytes.indexOf(0);
      bytes = end < 0 ? bytes : bytes.subarray(0, end);
    }
  } catch { return null; }
  const s = bytes.toString("utf8").replace(/[^\x20-\x7e]/g, "").trim();
  return s ? s.slice(0, 32) : null;
}

/**
 * One Swap log as the token's delta to the trader: { block, logIndex, tx,
 * pool, boughtRaw, soldRaw, quoteRaw } (raw token units, BigInt), or null
 * for a log that is not a usable swap of this pool.
 */
export function decodeSwap(log, pool) {
  if (!log || log.removed === true) return null;
  const data = String(log.data || "").replace(/^0x/, "");
  if (!/^[0-9a-fA-F]*$/.test(data)) return null;
  const block = Number.parseInt(log.blockNumber, 16);
  const logIndex = Number.parseInt(log.logIndex, 16);
  const tx = typeof log.transactionHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(log.transactionHash) ? log.transactionHash.toLowerCase() : null;
  const txIndex = Number.parseInt(log.transactionIndex, 16);
  if (!Number.isFinite(block) || !tx) return null;
  const topic = String(log.topics?.[0] || "").toLowerCase();
  let token0Delta, token1Delta; // the pool's deltas: positive = the pool took it in
  if (pool.version === "v3" && topic === V3_SWAP_TOPIC) {
    if (data.length < 64 * 5) return null;
    token0Delta = intOfWord(data.slice(0, 64));
    token1Delta = intOfWord(data.slice(64, 128));
  } else if (pool.version === "v2" && topic === V2_SWAP_TOPIC) {
    if (data.length < 64 * 4) return null;
    const [in0, in1, out0, out1] = [0, 1, 2, 3].map((i) => uintOfWord(data.slice(i * 64, (i + 1) * 64)));
    token0Delta = in0 - out0;
    token1Delta = in1 - out1;
  } else return null;
  const tokenDelta = pool.tokenIsToken0 ? token0Delta : token1Delta;
  const quoteDelta = pool.tokenIsToken0 ? token1Delta : token0Delta;
  if (tokenDelta === 0n) return null;
  return {
    block, logIndex: Number.isFinite(logIndex) ? logIndex : 0, txIndex: Number.isFinite(txIndex) ? txIndex : 0, tx,
    pool: pool.address,
    boughtRaw: tokenDelta < 0n ? -tokenDelta : 0n,
    soldRaw: tokenDelta > 0n ? tokenDelta : 0n,
    quoteRaw: abs(quoteDelta),
    quote: pool.quote,
  };
}

/**
 * Keep the newest whole blocks whose transactions fit in `cap`. `swaps` are
 * any order. Returns { kept, coveredFromBlock (the first block the kept swaps
 * fully cover, or null for none trimmed), txsSeen, txsKept, firstBlockPartial }.
 */
export function trimToTxCap(swaps, cap, windowFrom) {
  const txBlock = new Map();
  for (const s of swaps) if (!txBlock.has(s.tx)) txBlock.set(s.tx, { block: s.block, txIndex: s.txIndex });
  const txsSeen = txBlock.size;
  if (txsSeen <= cap) return { kept: swaps, coveredFromBlock: windowFrom, txsSeen, txsKept: txsSeen, firstBlockPartial: false };
  const byBlock = new Map();
  for (const [tx, v] of txBlock) { if (!byBlock.has(v.block)) byBlock.set(v.block, []); byBlock.get(v.block).push({ tx, txIndex: v.txIndex }); }
  const blocks = [...byBlock.keys()].sort((a, b) => b - a);
  const keep = new Set();
  let coveredFromBlock = windowFrom, firstBlockPartial = false;
  for (let i = 0; i < blocks.length; i++) {
    const txs = byBlock.get(blocks[i]);
    if (keep.size + txs.length > cap) {
      if (i === 0) {
        // One block alone holds more than the cap: its newest transactions, flagged.
        txs.sort((a, b) => b.txIndex - a.txIndex).slice(0, cap).forEach((t) => keep.add(t.tx));
        firstBlockPartial = true;
        coveredFromBlock = blocks[0];
      } else coveredFromBlock = blocks[i] + 1;
      break;
    }
    txs.forEach((t) => keep.add(t.tx));
  }
  return { kept: swaps.filter((s) => keep.has(s.tx)), coveredFromBlock, txsSeen, txsKept: keep.size, firstBlockPartial };
}

const sig = (n) => Number(Number(n).toPrecision(10));
const usd = (n) => Math.round(n * 100) / 100;

/** Swaps (with `trader`) to per-wallet rows. Pure. */
export function tradersOf(swaps, { decimals, quoteUsd, quoteDecimals }) {
  const rows = new Map();
  for (const s of swaps) {
    if (!s.trader) continue;
    let r = rows.get(s.trader);
    if (!r) {
      r = { address: s.trader, boughtUsd: 0, soldUsd: 0, boughtRaw: 0n, soldRaw: 0n, trades: 0, txs: new Set(), firstSeenBlock: s.block, lastSeenBlock: s.block };
      rows.set(s.trader, r);
    }
    const value = unitsOf(s.quoteRaw, quoteDecimals[s.quote]) * quoteUsd[s.quote];
    if (s.boughtRaw > 0n) { r.boughtRaw += s.boughtRaw; r.boughtUsd += value; }
    else { r.soldRaw += s.soldRaw; r.soldUsd += value; }
    r.trades++;
    r.txs.add(s.tx);
    r.firstSeenBlock = Math.min(r.firstSeenBlock, s.block);
    r.lastSeenBlock = Math.max(r.lastSeenBlock, s.block);
  }
  return [...rows.values()].map((r) => {
    const bought = unitsOf(r.boughtRaw, decimals), sold = unitsOf(r.soldRaw, decimals);
    const net = r.boughtRaw - r.soldRaw;
    return {
      address: r.address,
      volumeUsd: usd(r.boughtUsd + r.soldUsd), boughtUsd: usd(r.boughtUsd), soldUsd: usd(r.soldUsd), netUsd: usd(r.boughtUsd - r.soldUsd),
      boughtToken: bought, soldToken: sold, netToken: sig((net < 0n ? -1 : 1) * unitsOf(abs(net), decimals)),
      trades: r.trades, transactions: r.txs.size,
      firstSeenBlock: r.firstSeenBlock, lastSeenBlock: r.lastSeenBlock,
    };
  });
}

/** Rows ranked: volume (gross), bought (largest net buyers), sold (largest net sellers). */
export function rankTraders(rows, rank) {
  const tie = (a, b) => b.volumeUsd - a.volumeUsd || (a.address < b.address ? -1 : 1);
  if (rank === "bought") return rows.filter((r) => r.netUsd > 0).sort((a, b) => b.netUsd - a.netUsd || tie(a, b));
  if (rank === "sold") return rows.filter((r) => r.netUsd < 0).sort((a, b) => a.netUsd - b.netUsd || tie(a, b));
  return rows.slice().sort(tie);
}

function takeInput(i) {
  const raw = typeof i?.token === "string" ? i.token.trim() : "";
  if (!ADDR_RE.test(raw)) throw bad(`"token" must be a 0x-prefixed 40-char hex EVM token address`);
  const name = i.network === undefined || i.network === null || i.network === "" ? "base" : typeof i.network === "string" ? i.network.trim().toLowerCase() : "";
  if (!Object.hasOwn(NETWORKS, name)) throw bad(`Unsupported "network" - supported: ${Object.keys(NETWORKS).join(", ")}`);
  const network = NETWORKS[name];
  const intField = (v, field, min, max, dflt) => {
    if (v === undefined || v === null || v === "") return dflt;
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN;
    if (!Number.isInteger(n) || n < min) throw bad(`"${field}" must be an integer between ${min} and ${max}`);
    return Math.min(n, max);
  };
  const blocks = intField(i.blocks, "blocks", 10, network.maxBlocks, network.defaultBlocks);
  const limit = intField(i.limit, "limit", 1, MAX_LIMIT, DEFAULT_LIMIT);
  const rank = i.rank === undefined || i.rank === null || i.rank === "" ? "volume" : typeof i.rank === "string" ? i.rank.trim().toLowerCase() : null;
  if (!RANKS.includes(rank)) throw bad(`"rank" must be one of ${RANKS.join(", ")}`);
  const asked = (v) => (typeof v === "number" || typeof v === "string" ? v : undefined);
  return { token: raw.toLowerCase(), network, blocks, limit, rank, askedLimit: asked(i.limit), askedBlocks: asked(i.blocks) };
}
/** The input checks of token-top-traders, run before payment and before any source is read. */
function readTokenTopTradersInput(i) {
  const { token, network, blocks, limit, rank, askedLimit, askedBlocks } = takeInput(i);
  return { token, network, blocks, limit, rank, askedLimit, askedBlocks };
}

async function handle(i) {
  const { token, network, blocks, limit, rank, askedLimit, askedBlocks } = readTokenTopTradersInput(i);
  const t = makeTransport(lanesFor(network));
  const quotes = network.quotes.filter((q) => q.address !== token);
  const usdc = network.quotes.find((q) => q.symbol === "USDC");

  // Round 1: head, token facts, pool addresses.
  const first = [{ method: "eth_blockNumber", params: [] }, call(token, V3_SELECTORS.decimals), call(token, V3_SELECTORS.symbol)];
  const lookups = [];
  for (const q of quotes) {
    for (const fee of V3_FEE_TIERS) { lookups.push({ version: "v3", fee, quote: q }); first.push(call(network.v3Factory, V3_SELECTORS.getPool + pad32(token) + pad32(q.address) + pad32(fee.toString(16)))); }
    lookups.push({ version: "v2", fee: 3000, quote: q }); first.push(call(network.v2Factory, GET_PAIR + pad32(token) + pad32(q.address)));
  }
  first.push(call(network.v3Factory, V3_SELECTORS.getPool + pad32(network.weth) + pad32(usdc.address) + pad32(REF_FEE.toString(16))));
  const r1 = await t.send(first, "pool lookup");
  const head = Number.parseInt(r1[0], 16);
  if (!Number.isFinite(head)) throw bad("Chain data upstream answered no head block", 502);
  const decWord = word(r1[1]);
  const decimals = decWord ? Number(uintOfWord(decWord)) : NaN;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw bad(`${token} answered no ERC-20 decimals on ${network.name}: not a token contract there`, 404);
  const symbol = decodeSymbol(r1[2]);
  const pools = [];
  lookups.forEach((l, k) => {
    const a = addrOfWord(word(r1[3 + k]));
    if (a && a !== ZERO) pools.push({ address: a, version: l.version, fee: l.version === "v3" ? l.fee : null, quote: l.quote.symbol, tokenIsToken0: token < l.quote.address });
  });
  const refPool = addrOfWord(word(r1[3 + lookups.length]));
  if (!pools.length) throw bad(`No Uniswap v2 or v3 pool pairs ${token} with ${quotes.map((q) => q.symbol).join(" or ")} on ${network.name}`, 404);
  const poolBy = new Map(pools.map((p) => [p.address, p]));

  // Round 2: Swap logs, newest range first.
  const toBlock = head - HEAD_LAG_BLOCKS;
  const fromBlock = toBlock - blocks + 1;
  const swaps = [];
  const txs = new Set();
  let chunk = Math.min(CHUNK_BLOCKS, blocks);
  let readTo = toBlock, logReads = 0, stoppedBy = null;
  while (readTo >= fromBlock) {
    if (logReads >= MAX_LOG_READS) { stoppedBy = "log-reads"; break; }
    const from = Math.max(fromBlock, readTo - chunk + 1);
    let logs;
    logReads++;
    try {
      [logs] = await t.send([{ method: "eth_getLogs", params: [{ address: pools.map((p) => p.address), topics: [[V3_SWAP_TOPIC, V2_SWAP_TOPIC]], fromBlock: "0x" + from.toString(16), toBlock: "0x" + readTo.toString(16) }] }], "eth_getLogs");
    } catch (e) {
      if (!isRangeRefusal(e)) throw e;
      if (chunk <= MIN_CHUNK_BLOCKS) throw bad("Chain data upstream refused even the smallest log range", 502);
      chunk = Math.max(MIN_CHUNK_BLOCKS, Math.floor(chunk / 2));
      continue;
    }
    for (const log of Array.isArray(logs) ? logs : []) {
      const p = poolBy.get(String(log?.address || "").toLowerCase());
      const s = p && decodeSwap(log, p);
      if (s && s.block >= from && s.block <= readTo) { swaps.push(s); txs.add(s.tx); }
    }
    readTo = from - 1;
    if (txs.size > MAX_TXS && readTo >= fromBlock) { stoppedBy = "transactions"; break; }
  }
  const readFrom = readTo + 1; // the first block the log reads covered
  const trim = trimToTxCap(swaps, MAX_TXS, readFrom);
  const coveredFromBlock = Math.max(readFrom, trim.coveredFromBlock);

  // Round 3: each kept transaction's sender, and the reference price.
  const keptTxs = [...new Set(trim.kept.map((s) => s.tx))];
  const senders = new Map();
  let refSqrt = null;
  const needWeth = quotes.some((q) => q.symbol === "WETH") && pools.some((p) => p.quote === "WETH");
  const parts = [];
  for (let k = 0; k < keptTxs.length; k += TX_BATCH) parts.push(keptTxs.slice(k, k + TX_BATCH));
  const withRef = needWeth && refPool && refPool !== ZERO;
  if (!parts.length && withRef) parts.push([]);
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k];
    const batch = part.map((h) => ({ method: "eth_getTransactionByHash", params: [h] }));
    if (k === 0 && withRef) batch.push(call(refPool, V3_SELECTORS.slot0));
    const res = await t.send(batch, "eth_getTransactionByHash");
    part.forEach((h, j) => { const from = res[j]?.from; if (typeof from === "string" && ADDR_RE.test(from)) senders.set(h, from.toLowerCase()); });
    if (k === 0 && withRef) { const w = word(res[part.length]); refSqrt = w ? uintOfWord(w) : null; }
  }
  const quoteUsd = {}, quoteDecimals = {};
  for (const q of network.quotes) { quoteDecimals[q.symbol] = q.decimals; if (q.stable) quoteUsd[q.symbol] = 1; }
  if (needWeth) {
    const wethIs0 = network.weth < usdc.address;
    const p = refSqrt ? priceFromSqrtPriceX96(refSqrt, { decimals0: wethIs0 ? 18 : usdc.decimals, decimals1: wethIs0 ? usdc.decimals : 18, baseIsToken0: wethIs0 }) : null;
    if (!(p > 0)) throw bad("Chain data upstream answered no WETH reference price", 502);
    quoteUsd.WETH = sig(p);
  }
  for (const s of trim.kept) s.trader = senders.get(s.tx) || null;
  const unattributed = trim.kept.filter((s) => !s.trader).length;

  const rows = tradersOf(trim.kept, { decimals, quoteUsd, quoteDecimals });
  const ranked = rankTraders(rows, rank);
  const top = ranked.slice(0, limit);
  const attributed = trim.kept.filter((s) => s.trader);
  let volumeUsd = 0, tokenTotal = 0n;
  for (const s of attributed) { volumeUsd += unitsOf(s.quoteRaw, quoteDecimals[s.quote]) * quoteUsd[s.quote]; tokenTotal += s.boughtRaw + s.soldRaw; }

  const partialReasons = [];
  if (stoppedBy === "log-reads") partialReasons.push(`the log reads stopped at ${MAX_LOG_READS} requests before the window's first block`);
  if (trim.txsSeen > trim.txsKept || stoppedBy === "transactions") partialReasons.push(`more than ${MAX_TXS} transactions swapped in the window; the newest blocks that fit are covered`);
  if (trim.firstBlockPartial) partialReasons.push(`the newest block alone held more than ${MAX_TXS} transactions; its latest ${MAX_TXS} are covered`);
  if (unattributed) partialReasons.push(`${unattributed} swaps' transactions did not answer and are left out`);
  const windowComplete = partialReasons.length === 0;

  return {
    network: network.name, chainId: network.chainId,
    token: { address: token, symbol, decimals },
    rank,
    window: {
      fromBlock, toBlock, blocks, approxSeconds: blocks * network.blockSeconds,
      coveredFromBlock, coveredBlocks: toBlock - coveredFromBlock + 1, complete: windowComplete,
    },
    partial: !windowComplete,
    partialReasons,
    pools: pools.map((p) => ({ address: p.address, version: p.version, fee: p.fee, quote: p.quote })),
    quotePricesUsd: quoteUsd,
    totals: {
      swaps: attributed.length, transactions: new Set(attributed.map((s) => s.tx)).size, traders: rows.length,
      volumeUsd: usd(volumeUsd), tokenVolume: unitsOf(tokenTotal, decimals),
    },
    traders: top,
    ...partialFields(ranked.length, top.length),
    ...clampFields(askedLimit, MAX_LIMIT, "limit"),
    ...clampFields(askedBlocks, network.maxBlocks, "blocks"),
    method: METHOD,
    reads: { httpRequests: t.reads.httpRequests, rpcCalls: t.reads.rpcCalls, rpcCallCeiling: readCeilingOf(network) },
    source: "onchain",
    fetchedAt: new Date().toISOString(),
  };
}

const EXAMPLE_TOKEN = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf"; // cbBTC on Base

export const TOKEN_TRADERS_TOOLS = [
  {
    route: "POST /api/token-top-traders",
    name: "Top traders of a token by volume",
    slug: "token-top-traders", aliases: ["token-traders", "token-active-wallets"],
    category: "crypto",
    price: "$0.01",
    upstreamHosts: ["base-mainnet.g.alchemy.com", "eth-mainnet.g.alchemy.com"],
    description:
      "Most active traders of a token by volume over a recent block window on Base or Ethereum, read from the token's Uniswap v2 and v3 pool Swap logs on chain. Each wallet (the sender of the swapping transaction, so router and aggregator swaps are credited to the signer) with its bought, sold and net amounts in the token and in USD, its trade and transaction counts, and its first and last block in the window. Rank by gross volume, net bought or net sold. Bounded reads: a capped window and transaction count, with a partial window flagged in fields. Amounts and counts only, not a rating or a recommendation.",
    tags: ["crypto", "dex", "uniswap", "swaps", "traders", "wallets", "volume", "token", "base", "ethereum", "onchain"],
    discovery: {
      bodyType: "json",
      input: { token: EXAMPLE_TOKEN, network: "base", limit: 5 },
      inputSchema: {
        properties: {
          token: { type: "string", description: "ERC-20 token address (0x...)." },
          network: { type: "string", description: "base (default) or ethereum." },
          blocks: { type: "number", description: "Window length in blocks up to the head: base default 1800 (about an hour), at most 7200; ethereum default 300, at most 1200." },
          limit: { type: "number", description: "Wallets returned, 1-50 (default 20)." },
          rank: { type: "string", description: "volume (gross USD volume, default), bought (largest net buyers) or sold (largest net sellers)." },
        },
        required: ["token"],
      },
      // ILLUSTRATIVE: the shape and field names are the tool's own, and the
      // pool and token are real (cbBTC's Uniswap v3 USDC pool on Base, prices
      // near the time written); the trader row is made up (shortened, never a
      // person's wallet) and the counts are round. A live read needs the keyed
      // lane (Base's own public RPC does not serve these log reads).
      output: {
        example: {
          network: "base", chainId: 8453,
          token: { address: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", symbol: "cbBTC", decimals: 8 },
          rank: "volume",
          window: { fromBlock: 63796100, toBlock: 63797899, blocks: 1800, approxSeconds: 3600, coveredFromBlock: 63796100, coveredBlocks: 1800, complete: true },
          partial: false, partialReasons: [],
          pools: [{ address: "0xfbb6eed8e7aa03b138556eedaf5d271a5e1e43ef", version: "v3", fee: 500, quote: "USDC" }],
          quotePricesUsd: { USDC: 1, WETH: 1651.42 },
          totals: { swaps: 120, transactions: 95, traders: 30, volumeUsd: 149025.4, tokenVolume: 2.5 },
          traders: [{ address: "0x1a2b…9f0e", volumeUsd: 24440.16, boughtUsd: 12518.13, soldUsd: 11922.03, netUsd: 596.1, boughtToken: 0.21, soldToken: 0.2, netToken: 0.01, trades: 12, transactions: 9, firstSeenBlock: 63796210, lastSeenBlock: 63797880 }],
          returned: 5, matched: 30, complete: false, truncated: true,
          method: METHOD,
          reads: { httpRequests: 4, rpcCalls: 110, rpcCallCeiling: readCeilingOf(NETWORKS.base) },
          source: "onchain", fetchedAt: "2026-11-29T12:00:00.000Z",
        },
      },
    },
    validateInput: readTokenTopTradersInput,
    handler: handle,
  },
];

export const __test = { takeInput, handle };

underBudgetAll(TOKEN_TRADERS_TOOLS, PAYMENT_WINDOW_BUDGET_MS);
