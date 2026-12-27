// wallet-pnl: realized and unrealized profit and loss of one EVM wallet on one
// chain over a bounded window, computed here from our own chain reads
// (src/tools/wallet-evm-reads.js):
//
//   1. The wallet's ERC-20 Transfer logs for the committed token list
//      (src/tools/wallet-evm-list.js), in and out, and the Uniswap v3 Swap
//      events that paid the wallet directly, walked newest first in block
//      ranges, PNL_LOG_CONCURRENCY at once, under a read budget. On the
//      keyed lane a range is at most GETLOGS_MAX_BLOCKS blocks
//      (src/evm-log-ranges.js) and the budget is PNL_LOG_RANGES_MAX ranges
//      (PNL_LOG_READS_MAX calls): the whole requested window, since `days`
//      is held to what that many ranges cover at the chain's block time
//      (pnlMaxDays). On a lane without that bound the walk starts at the
//      whole window under PNL_LOG_READS_UNKEYED calls. A range the lane
//      refuses as too wide is split; when the budget is spent the window that
//      was read is what the answer covers, and it says so (window.coversRequested).
//   2. The listed tokens' balances and USDC pool prices at the block before
//      the covered window (the opening position, costed at that block's pool
//      price) and at the head (the closing price).
//   3. The transfers grouped by transaction. A transaction where the wallet
//      sent one listed token and received another is a trade: with USDC on one
//      side and one token on the other, the token's price is the trade's own
//      USDC amount per token; otherwise the pool price at that block, read for
//      at most PNL_PRICE_BLOCKS_MAX blocks. A transfer in is an acquisition at
//      the pool price; a transfer out leaves at average cost and realizes
//      nothing.
//   4. Average cost per token, in block order: realized = amount sold x (sale
//      price - average cost); unrealized = closing amount x head price -
//      remaining cost.
//
//   5. Native coin legs: a transaction the wallet sent whose listed-token
//      transfers all go one way (one token in, or one token out, no USDC) may
//      have been paid or settled in the native coin, which leaves no Transfer
//      log. For up to PNL_NATIVE_RECEIPTS_MAX of them (newest first) the
//      receipt is read: the wrapped native token's Deposit events (a buy paid
//      in the coin, wrapped on the way) or Withdrawal events (a sale settled
//      in the coin, unwrapped on the way) give the coin amount, priced from
//      the wrapped native token's USDC pool at that block. A candidate past
//      the budget stays a plain transfer, and the answer counts it.
//
// What it does not read: tokens outside the list, fees paid in gas. A token with any lot that could
// not be priced inside the budget answers null PnL with the reason; a token
// whose tracked amount differs from its balance at the head says so
// (reconciled: false). Facts computed from chain state, not advice.
import {
  ABI, call, multicall, headBlock, countingRpc, findUsdcPools, poolStateCalls, priceFromPoolState, POOL_STATE_CALLS,
  units, unitsString, usd, isoOfSeconds, toTag, hasKeyedLane, walletRpcLanes, USDC_PRICE_BASIS,
} from "./wallet-evm-reads.js";
import { MULTICALL3, WALLET_CHAINS } from "./wallet-evm-list.js";
import { blockMs } from "../chain-block-time.js";
import { partialFields } from "../partial-answer.js";
import { GETLOGS_MAX_BLOCKS, laneLogBlocks } from "../evm-log-ranges.js";

export const PNL_DEFAULT_DAYS = 7;
export const PNL_MAX_DAYS = 30;
// THE LOG BUDGET. On the keyed lane one range is at most GETLOGS_MAX_BLOCKS
// blocks, three eth_getLogs calls each, so a window costs calls in proportion
// to its blocks: 7 days of Base at 2 s is 302,400 blocks, 31 ranges, 93
// calls. PNL_LOG_RANGES_MAX is the most one answer reads; `days` is held to
// what that covers at the chain's block time now (pnlMaxDays), so a request
// that is accepted is read whole. A lane without that bound keeps the walk
// it had: the whole window first, narrowed on refusal, PNL_LOG_READS_UNKEYED calls.
export const PNL_LOG_RANGES_MAX = 48;
export const PNL_LOG_READS_MAX = 3 * PNL_LOG_RANGES_MAX; // eth_getLogs calls (three per range)
export const PNL_LOG_READS_UNKEYED = 18;
export const PNL_LOG_CONCURRENCY = 4;    // ranges read at once
export const PNL_PRICE_BLOCKS_MAX = 8;   // historical price reads, one per block
export const PNL_EVENTS_MAX = 3000;      // Transfer logs processed
export const PNL_NATIVE_RECEIPTS_MAX = 6; // receipts read for native coin legs
export const PNL_TRADES_SHOWN = 25;
// This tool's bounded share of the keyed ceiling (src/upstream-hard-caps.js).
export const PNL_SHARE = "wallet-pnl";
// head + logs + pools + opening + closing + receipts + price blocks
const PNL_OTHER_READS = 1 + 1 + 1 + 1 + PNL_NATIVE_RECEIPTS_MAX + PNL_PRICE_BLOCKS_MAX;
export const PNL_READS_MAX = PNL_LOG_READS_MAX + PNL_OTHER_READS;
export const PNL_READS_MAX_UNKEYED = PNL_LOG_READS_UNKEYED + PNL_OTHER_READS;
// keccak256("Deposit(address,uint256)") and ("Withdrawal(address,uint256)"), the wrapped native token's events.
export const WRAP_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
export const WRAP_WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const V3_SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
// A lane's refusal of a range as too wide (each provider words its own).
export const RANGE_REFUSAL = /block range|answer is too large|range (?:is )?too|ranges over|range \d+ exceeds|greater than \d+ max|returned more than|exceeds? max results|response size|too many blocks|limited to|query timeout/i;

export const PNL_METHOD = Object.freeze({
  costBasis: "Average cost per token, in block order. The opening balance (at the block before the covered window) is costed at that block's pool price.",
  trades: "A transaction in which the wallet sent one listed token and received another. With USDC on one side and one token on the other, the token's price is the trade's own USDC amount per token; otherwise the pool price at that block.",
  transfers: "A transfer in is an acquisition at the pool price at its block; a transfer out leaves at average cost and realizes nothing.",
  realized: "Amount sold x (sale price - average cost at the sale).",
  unrealized: "Closing tracked amount x the head block's pool price - the remaining cost.",
  prices: USDC_PRICE_BASIS,
  nativeLegs: `A transaction the wallet sent whose listed-token transfers go one way (one token, no USDC) is read for a native coin leg (up to ${PNL_NATIVE_RECEIPTS_MAX} receipts, newest first): the wrapped native token's Deposit events for a buy, Withdrawal events for a sale, priced from the wrapped native token's USDC pool at that block.`,
  notRead: "Tokens outside the list, gas fees, native coin legs past the receipt budget.",
});

const pad = (a) => "0x" + a.slice(2).padStart(64, "0");
const addrOfTopic = (t) => "0x" + String(t || "").slice(-40).toLowerCase();

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

const blockTimeMs = (chain) => (chain === "ethereum" ? 12_000 : blockMs(chain));
/** Blocks covering `days` at the chain's block time now. */
export function windowBlocks(chain, days) {
  return Math.max(1, Math.ceil((days * 86_400_000) / blockTimeMs(chain)));
}
/** The longest window, in whole days, a call reads on `chain`: PNL_MAX_DAYS,
 *  held on the keyed lane to what PNL_LOG_RANGES_MAX ranges cover at the
 *  chain's block time now (at least 1). */
export function pnlMaxDays(chain, env = process.env) {
  if (!hasKeyedLane(env)) return PNL_MAX_DAYS;
  const days = Math.floor((PNL_LOG_RANGES_MAX * GETLOGS_MAX_BLOCKS * blockTimeMs(chain)) / 86_400_000);
  return Math.max(1, Math.min(PNL_MAX_DAYS, days));
}
/** The window a call without `days` reads on `chain`. */
export const pnlDefaultDays = (chain, env = process.env) => Math.min(PNL_DEFAULT_DAYS, pnlMaxDays(chain, env));

/**
 * Walk [fromBlock, toBlock] newest first under the log-read budget.
 *   maxReads     eth_getLogs calls this walk may send (three per range)
 *   span         the widest range, in blocks (inclusive): the keyed lane's
 *                GETLOGS_MAX_BLOCKS by default; Infinity starts at the whole
 *                window and narrows on a lane's refusal
 *   concurrency  ranges read at once (each is three calls)
 * Ranges are folded newest first and only as an unbroken run from the head:
 * a range that fails ends the run there, and what was read below it in the
 * same wave is not counted. Resolves
 * { transfers, swapTxs, coveredFrom, ranges, stopReason, capped, reads }.
 */
export async function walkLogs(rpc, chain, address, fromBlock, toBlock, { maxReads = PNL_LOG_READS_MAX, maxEvents = PNL_EVENTS_MAX, span: maxSpan = GETLOGS_MAX_BLOCKS, concurrency = 1 } = {}) {
  const c = WALLET_CHAINS[chain];
  const tokens = c.tokens.map((t) => t.address);
  const me = pad(address);
  const transfers = [];
  const swapTxs = new Set();
  const atOnce = Math.max(1, Math.min(PNL_LOG_CONCURRENCY, Math.floor(concurrency) || 1));
  let hi = toBlock, span = Math.max(1, Math.min(toBlock - fromBlock + 1, maxSpan)), ranges = 0, reads = 0, stopReason = null, capped = false, retried = false;
  const readRange = ([lo, top]) => {
    const range = { fromBlock: toTag(lo), toBlock: toTag(top) };
    reads += 3;
    return Promise.all([
      rpc("eth_getLogs", [{ ...range, address: tokens, topics: [TRANSFER_TOPIC, null, me] }]),
      rpc("eth_getLogs", [{ ...range, address: tokens, topics: [TRANSFER_TOPIC, me] }]),
      rpc("eth_getLogs", [{ ...range, topics: [V3_SWAP_TOPIC, null, me] }]),
    ]);
  };
  walk: while (hi >= fromBlock) {
    // The next ranges below `hi`, as many as the budget and the wave allow.
    const wave = [];
    for (let top = hi; top >= fromBlock && wave.length < atOnce && reads + 3 * (wave.length + 1) <= maxReads; ) {
      const lo = Math.max(fromBlock, top - span + 1);
      wave.push([lo, top]);
      top = lo - 1;
    }
    if (!wave.length) { stopReason = "log read budget spent"; break; }
    const settled = await Promise.allSettled(wave.map(readRange));
    const spent = settled.find((x) => x.status === "rejected" && x.reason?.shareSpent);
    if (spent) throw spent.reason;
    for (let i = 0; i < wave.length; i++) {
      const [lo, top] = wave[i];
      if (settled[i].status === "rejected") {
        const e = settled[i].reason;
        if (RANGE_REFUSAL.test(String(e?.message)) && span > 1) { span = Math.max(1, Math.ceil(span / 4)); continue walk; }
        // Any other failure gets one more try of the same range (a lane's
        // momentary throttle), then ends the walk.
        if (!retried && Number(e?.statusCode) !== 400) { retried = true; continue walk; }
        stopReason = Number(e?.statusCode) === 400 ? "the lane refused the log read" : "a log read did not complete";
        break walk;
      }
      const got = settled[i].value;
      if (!got.every(Array.isArray)) { stopReason = "a log read answered no list"; break walk; }
      ranges++;
      retried = false;
      const seen = new Set();
      for (const l of [...got[0], ...got[1]]) {
        const id = `${l?.transactionHash}|${l?.logIndex}`;
        if (seen.has(id)) continue; // a self-transfer is in both lists
        seen.add(id);
        const b = Number.parseInt(l?.blockNumber, 16);
        if (!(b >= lo && b <= top) || !Array.isArray(l.topics) || l.topics.length < 3) continue;
        const token = String(l.address || "").toLowerCase();
        if (!tokens.includes(token)) continue;
        let value;
        try { value = BigInt(l.data === "0x" ? 0 : l.data); } catch { continue; }
        transfers.push({ block: b, logIndex: Number.parseInt(l.logIndex, 16) || 0, tx: String(l.transactionHash).toLowerCase(), token, from: addrOfTopic(l.topics[1]), to: addrOfTopic(l.topics[2]), value });
      }
      for (const l of got[2]) if (l?.transactionHash) swapTxs.add(String(l.transactionHash).toLowerCase());
      hi = lo - 1;
      if (transfers.length >= maxEvents) { capped = true; stopReason = "event cap reached"; break walk; }
    }
  }
  return { transfers, swapTxs, coveredFrom: hi + 1, ranges, stopReason, capped, reads };
}

/** The listed tokens' balances, the block's timestamp and every pool's
 *  state at one block, in one batched read. */
async function snapshot(rpc, chain, address, poolsByToken, blockTag) {
  const c = WALLET_CHAINS[chain];
  const priced = c.tokens.filter((t) => t.address !== c.usdc.address);
  const calls = [
    call(MULTICALL3, ABI.multicall, "getCurrentBlockTimestamp"),
    ...c.tokens.map((t) => call(t.address, ABI.erc20, "balanceOf", [address])),
    ...priced.flatMap((t) => poolStateCalls(chain, poolsByToken.get(t.address) || [])),
  ];
  const r = await multicall(rpc, calls, blockTag);
  const balances = new Map(c.tokens.map((t, i) => [t.address, r[1 + i].ok ? BigInt(r[1 + i].value) : null]));
  const prices = pricesFrom(chain, priced, poolsByToken, r.slice(1 + c.tokens.length));
  return { time: r[0].ok ? isoOfSeconds(r[0].value) : null, balances, prices };
}

function pricesFrom(chain, tokens, poolsByToken, results) {
  const c = WALLET_CHAINS[chain];
  const out = new Map([[c.usdc.address, { priceUsd: 1 }]]);
  let off = 0;
  for (const t of tokens) {
    const pools = poolsByToken.get(t.address) || [];
    out.set(t.address, priceFromPoolState(chain, t.address, t.decimals, pools, results.slice(off, off + pools.length * POOL_STATE_CALLS)));
    off += pools.length * POOL_STATE_CALLS;
  }
  return out;
}

/** Pool prices for `tokens` at each of `blocks` (one batched read per block). */
async function pricesAtBlocks(rpc, chain, blocks, tokensByBlock, poolsByToken) {
  const c = WALLET_CHAINS[chain];
  const byAddr = new Map(c.tokens.map((t) => [t.address, t]));
  const out = new Map();
  await Promise.all(blocks.map(async (b) => {
    const tokens = [...tokensByBlock.get(b)].map((a) => byAddr.get(a));
    const calls = [call(MULTICALL3, ABI.multicall, "getCurrentBlockTimestamp"), ...tokens.flatMap((t) => poolStateCalls(chain, poolsByToken.get(t.address) || []))];
    try {
      const r = await multicall(rpc, calls, toTag(b));
      out.set(b, { time: r[0].ok ? isoOfSeconds(r[0].value) : null, prices: pricesFrom(chain, tokens, poolsByToken, r.slice(1)) });
    } catch (e) { if (e?.shareSpent) throw e; out.set(b, null); }
  }));
  return out;
}

/** Group transfers into transactions, oldest first: { tx, block, deltas Map }. */
export function groupByTx(transfers, address) {
  const txs = new Map();
  for (const t of transfers) {
    let g = txs.get(t.tx);
    if (!g) { g = { tx: t.tx, block: t.block, first: t.logIndex, deltas: new Map() }; txs.set(t.tx, g); }
    g.first = Math.min(g.first, t.logIndex);
    const d = (t.to === address ? t.value : 0n) - (t.from === address ? t.value : 0n);
    g.deltas.set(t.token, (g.deltas.get(t.token) || 0n) + d);
  }
  return [...txs.values()]
    .map((g) => { for (const [k, v] of g.deltas) if (v === 0n) g.deltas.delete(k); return g; })
    .filter((g) => g.deltas.size)
    .sort((a, b) => a.block - b.block || a.first - b.first);
}

/** The one-sided transactions that may hide a native coin leg: every listed
 *  delta one way, a single token that is neither USDC nor the wrapped native
 *  token (wrapping is not a trade), newest first. */
export function nativeLegCandidates(chain, txs) {
  const c = WALLET_CHAINS[chain];
  return txs.filter((g) => {
    if (g.deltas.size !== 1) return false;
    const [token] = g.deltas.keys();
    return token !== c.usdc.address && token !== c.wrappedNative;
  }).sort((a, b) => b.block - a.block || b.first - a.first);
}

/** The native coin leg of `g` from its receipt: { side, raw } or null. Only
 *  a transaction the wallet itself sent, that succeeded, and whose receipt
 *  holds the wrapped native token's Deposit (buy) or Withdrawal (sale). */
export async function readNativeLeg(rpc, chain, address, g) {
  const c = WALLET_CHAINS[chain];
  const receipt = await rpc("eth_getTransactionReceipt", [g.tx]);
  if (!receipt || typeof receipt !== "object" || receipt.status === "0x0") return null;
  if (String(receipt.from || "").toLowerCase() !== address) return null;
  const [delta] = g.deltas.values();
  const side = delta > 0n ? "buy" : "sell";
  const topic = side === "buy" ? WRAP_DEPOSIT_TOPIC : WRAP_WITHDRAWAL_TOPIC;
  let raw = 0n;
  for (const l of Array.isArray(receipt.logs) ? receipt.logs : []) {
    if (String(l?.address || "").toLowerCase() !== c.wrappedNative || String(l?.topics?.[0] || "").toLowerCase() !== topic) continue;
    try { raw += BigInt(l.data === "0x" ? 0 : l.data); } catch { /* not a uint */ }
  }
  return raw > 0n ? { side, raw } : null;
}

/**
 * Average-cost ledger over the grouped transactions. `priceAt(tx, token)`
 * resolves the pool price for a lot that has no execution price (or null).
 * Pure: every price is passed in.
 */
export function ledger(chain, txs, { opening, openingPrices, closingPrices, balancesNow, priceAt, swapTxs = new Set(), nativeLegs = new Map() }) {
  const c = WALLET_CHAINS[chain];
  const usdcAddr = c.usdc.address;
  const tokens = new Map();
  const rowOf = (t) => {
    let r = tokens.get(t.address);
    if (!r) {
      r = { t, qty: 0, cost: 0, realized: 0, opening: 0, openingPrice: null, acquired: 0, disposed: 0, transferredIn: 0, transferredOut: 0, untrackedOut: 0, unpricedLots: 0, lots: 0 };
      tokens.set(t.address, r);
    }
    return r;
  };
  for (const t of c.tokens) {
    if (t.address === usdcAddr) continue;
    const raw = opening?.get(t.address);
    if (raw && raw > 0n) {
      const r = rowOf(t);
      r.opening = units(raw, t.decimals);
      r.openingPrice = openingPrices?.get(t.address)?.priceUsd ?? null;
      r.qty = r.opening; r.lots++;
      if (r.openingPrice == null) r.unpricedLots++; else r.cost = r.opening * r.openingPrice;
    }
  }
  const byAddr = new Map(c.tokens.map((t) => [t.address, t]));
  const trades = [];
  for (const g of txs) {
    const legs = [...g.deltas].map(([addr, raw]) => ({ t: byAddr.get(addr), raw, amount: units(raw < 0n ? -raw : raw, byAddr.get(addr).decimals) }));
    const outs = legs.filter((l) => l.raw < 0n), ins = legs.filter((l) => l.raw > 0n);
    const native = nativeLegs.get(g.tx) || null;
    const nativeAmount = native ? units(native.raw, 18) : null;
    if (native) (native.side === "buy" ? outs : ins).push({ t: { symbol: c.native }, amount: nativeAmount, native: true });
    const isTrade = outs.length > 0 && ins.length > 0;
    const usdcLeg = legs.find((l) => l.t.address === usdcAddr);
    const others = legs.filter((l) => l.t.address !== usdcAddr);
    let exec = isTrade && usdcLeg && others.length === 1 && Math.sign(Number(usdcLeg.raw)) !== Math.sign(Number(others[0].raw)) && others[0].amount > 0
      ? usdcLeg.amount / others[0].amount : null;
    let basis = exec != null ? "execution" : "pool";
    if (native) {
      const coin = priceAt(g, c.wrappedNative);
      exec = coin != null && others[0].amount > 0 ? (nativeAmount * coin) / others[0].amount : null;
      basis = exec != null ? "native-leg" : "unpriced";
    }
    for (const l of others) {
      const r = rowOf(l.t);
      const p = exec != null ? exec : native ? null : priceAt(g, l.t.address);
      if (p == null) basis = "unpriced";
      r.lots++;
      if (l.raw > 0n) {
        if (isTrade) r.acquired += l.amount; else r.transferredIn += l.amount;
        if (p == null) r.unpricedLots++; else r.cost += l.amount * p;
        r.qty += l.amount;
      } else {
        const tracked = Math.min(l.amount, r.qty);
        const avg = r.qty > 0 ? r.cost / r.qty : 0;
        if (isTrade) {
          r.disposed += l.amount;
          if (p == null) r.unpricedLots++; else r.realized += tracked * (p - avg);
        } else r.transferredOut += l.amount;
        if (l.amount > r.qty) r.untrackedOut += l.amount - r.qty;
        r.cost -= tracked * avg;
        r.qty -= tracked;
      }
    }
    if (isTrade) trades.push({
      tx: g.tx, block: g.block,
      sold: outs.map((l) => ({ symbol: l.t.symbol, amount: l.amount })), bought: ins.map((l) => ({ symbol: l.t.symbol, amount: l.amount })),
      venue: swapTxs.has(g.tx) ? "uniswap-v3-pool" : null, priceBasis: basis,
    });
  }
  const rows = [...tokens.values()].map((r) => {
    const now = closingPrices.get(r.t.address)?.priceUsd ?? null;
    const bal = balancesNow.get(r.t.address);
    const balNow = bal == null ? null : units(bal, r.t.decimals);
    const qty = Number(r.qty.toPrecision(12));
    const reconciled = balNow == null ? null : Math.abs(balNow - qty) <= Math.max(1e-9, Math.abs(balNow) * 1e-6);
    let state = "ok", reason;
    if (r.unpricedLots) { state = "incomplete"; reason = `${r.unpricedLots} lot(s) had no price inside the read budget or no usable pool`; }
    else if (now == null && qty > 0) { state = "incomplete"; reason = "no usable pool price at the head block"; }
    else if (r.untrackedOut > 0) { state = "partial"; reason = "more left the wallet than the covered window shows it holding; realized PnL covers the tracked amount only"; }
    const ok = state !== "incomplete";
    return {
      symbol: r.t.symbol, contract: r.t.address,
      openingAmount: r.opening, openingPriceUsd: r.openingPrice,
      acquiredAmount: r.acquired, disposedAmount: r.disposed, transferredInAmount: r.transferredIn, transferredOutAmount: r.transferredOut,
      ...(r.untrackedOut > 0 ? { untrackedOutAmount: Number(r.untrackedOut.toPrecision(12)) } : {}),
      closingAmount: qty, balanceNow: balNow, reconciled,
      priceNowUsd: now, averageCostUsd: qty > 0 && ok ? Number((r.cost / qty).toPrecision(10)) : null,
      costBasisUsd: ok ? usd(r.cost) : null,
      realizedUsd: ok ? usd(r.realized) : null,
      unrealizedUsd: ok && now != null ? usd(qty * now - r.cost) : (ok && qty === 0 ? 0 : null),
      lots: r.lots, pnlState: state, ...(reason ? { reason } : {}),
    };
  });
  return { rows, trades };
}

/** The whole answer. `days` and `chain` are validated by the caller. */
export async function walletPnl(address, chain, days, { env = process.env, jsonRpc } = {}) {
  const c = WALLET_CHAINS[chain];
  const rpc = countingRpc(chain, { env, share: PNL_SHARE, ...(jsonRpc ? { jsonRpc } : {}) });
  if (!rpc) throw bad(`wallet-pnl has no RPC lane for ${chain} on this deployment`, 503);
  const head = await headBlock(rpc);
  const requestedFrom = Math.max(1, head.number - windowBlocks(chain, days) + 1);
  const priced = c.tokens.filter((t) => t.address !== c.usdc.address).map((t) => t.address);
  // The lane decides the walk: the keyed lane's range bound and the budget
  // that covers the window, or the walk a lane without that bound had.
  const laneBound = laneLogBlocks(walletRpcLanes(chain, env));
  const keyedWalk = Number.isFinite(laneBound);
  const [poolsByToken, logs] = await Promise.all([
    findUsdcPools(rpc, chain, priced, head.tag),
    walkLogs(rpc, chain, address, requestedFrom, head.number, keyedWalk
      ? { maxReads: PNL_LOG_READS_MAX, span: laneBound, concurrency: PNL_LOG_CONCURRENCY }
      : { maxReads: PNL_LOG_READS_UNKEYED, span: Infinity, concurrency: 1 }),
  ]);
  if (logs.ranges === 0) throw bad(`wallet-pnl could not read ${chain}'s logs on this deployment (${logs.stopReason})`, 503);
  const openingTag = toTag(logs.coveredFrom - 1);
  const [closing, opening] = await Promise.all([
    snapshot(rpc, chain, address, poolsByToken, head.tag),
    snapshot(rpc, chain, address, poolsByToken, openingTag).catch((e) => { if (e?.shareSpent) throw e; return null; }),
  ]);

  const txs = groupByTx(logs.transfers, address);
  // Native coin legs: the newest candidates' receipts, under their budget.
  const candidates = nativeLegCandidates(chain, txs);
  const readFor = candidates.slice(0, PNL_NATIVE_RECEIPTS_MAX);
  const nativeLegs = new Map();
  let receiptsUnread = 0;
  await Promise.all(readFor.map(async (g) => {
    try { const leg = await readNativeLeg(rpc, chain, address, g); if (leg) nativeLegs.set(g.tx, leg); }
    catch (e) { if (e?.shareSpent) throw e; receiptsUnread++; }
  }));
  // Lots with no execution price need the pool price at their block.
  const need = new Map();
  for (const g of txs) {
    const keys = [...g.deltas.keys()];
    const others = keys.filter((k) => k !== c.usdc.address);
    const signs = [...g.deltas.values()].map((v) => v > 0n);
    const isTrade = signs.includes(true) && signs.includes(false);
    const exec = isTrade && keys.includes(c.usdc.address) && others.length === 1 && (g.deltas.get(c.usdc.address) > 0n) !== (g.deltas.get(others[0]) > 0n);
    if (exec || !others.length) continue;
    if (!need.has(g.block)) need.set(g.block, new Set());
    // A native coin leg is priced from the wrapped native token's pool.
    if (nativeLegs.has(g.tx)) { need.get(g.block).add(c.wrappedNative); continue; }
    for (const o of others) need.get(g.block).add(o);
  }
  const blocksNeeded = [...need.keys()].sort((a, b) => b - a);
  const readBlocks = blocksNeeded.slice(0, PNL_PRICE_BLOCKS_MAX);
  const atBlock = await pricesAtBlocks(rpc, chain, readBlocks, need, poolsByToken);
  const priceAt = (g, token) => atBlock.get(g.block)?.prices.get(token)?.priceUsd ?? null;

  const { rows, trades } = ledger(chain, txs, {
    opening: opening?.balances, openingPrices: opening?.prices, closingPrices: closing.prices,
    balancesNow: closing.balances, priceAt, swapTxs: logs.swapTxs, nativeLegs,
  });
  const shown = trades.slice(-PNL_TRADES_SHOWN).reverse();
  const counted = rows.filter((r) => r.pnlState !== "incomplete");
  const timeOf = new Map([...atBlock].filter(([, v]) => v?.time).map(([b, v]) => [b, v.time]));
  return {
    address, network: chain, chainId: c.chainId,
    window: {
      days, requestedFromBlock: requestedFrom, fromBlock: logs.coveredFrom, toBlock: head.number,
      fromTime: opening?.time ?? null, toTime: closing.time,
      coversRequested: logs.coveredFrom <= requestedFrom, logRangesRead: logs.ranges,
      ...(logs.stopReason && logs.coveredFrom > requestedFrom ? { stopReason: logs.stopReason } : {}),
    },
    tokens: rows,
    totals: {
      realizedUsd: usd(counted.reduce((s, r) => s + (r.realizedUsd || 0), 0)),
      unrealizedUsd: usd(counted.reduce((s, r) => s + (r.unrealizedUsd || 0), 0)),
      tokensCounted: counted.length, tokensIncomplete: rows.length - counted.length,
      basis: "Sums over the tokens whose every lot was priced; incomplete tokens are not in them.",
    },
    trades: shown.map((t) => ({ ...t, time: timeOf.get(t.block) ?? null })),
    tradesTotal: trades.length, ...partialFields(trades.length, shown.length),
    transfersRead: logs.transfers.length,
    skipped: {
      nativeLegs: { candidates: candidates.length, receiptsRead: readFor.length - receiptsUnread, found: nativeLegs.size, skipped: candidates.length - readFor.length + receiptsUnread },
      unlistedTokens: `only the ${c.tokens.length} listed tokens are read`,
      priceBlocksSkipped: blocksNeeded.length - readBlocks.length,
      openingRead: opening != null,
      eventCapReached: logs.capped,
      ...(hasKeyedLane(env) ? {} : { lane: "no keyed lane on this deployment: wide log ranges and historical reads may be refused" }),
    },
    tokenList: c.tokens.map((t) => t.symbol),
    method: PNL_METHOD,
    reads: { rpcCalls: rpc.counter.calls, max: keyedWalk ? PNL_READS_MAX : PNL_READS_MAX_UNKEYED },
    fetchedAt: new Date().toISOString(),
  };
}
