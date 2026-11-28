// Uniswap v3 Swap events to UTC bars: the pure half of the stock token swap
// reader (src/stock-swap-reader.js).
//
// A Swap log carries the pool's sqrtPriceX96 AFTER the swap and the two
// signed token amounts, so each swap is one price point (the pool price the
// swap left) and one volume (the absolute amounts). Bars are built per pool
// per UTC day and per UTC hour from those points: open is the first swap's
// price, close the last one's, high and low over every swap, volume in quote
// and base units, the swap count and the first and last block. A day or hour
// with no swap has no bar; nothing is carried forward or filled in.
//
// A bar is a compact array, so a stored body of many pools and days stays
// small: [open, high, low, close, volumeQuote, volumeBase, swaps, firstBlock,
// lastBlock]. Two bars of the same bucket merge in chain order
// (mergeBar(older, newer)), which is what lets the reader walk the chain
// forward from its newest block and backward from its oldest one into the
// same buckets.
//
// No I/O here: the reader feeds logs and block times in.
import { priceFromSqrtPriceX96, unitsOf } from "./onchain-pool-price.js";

// keccak256("Swap(address,address,int256,int256,uint160,uint128,int24)")
export const V3_SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

export const BAR = Object.freeze({ OPEN: 0, HIGH: 1, LOW: 2, CLOSE: 3, VOL_QUOTE: 4, VOL_BASE: 5, SWAPS: 6, FIRST_BLOCK: 7, LAST_BLOCK: 8 });

const WORD = 64;
const intOf = (w) => { const v = BigInt("0x" + w); return v >= 1n << 255n ? v - (1n << 256n) : v; };
const abs = (v) => (v < 0n ? -v : v);
const sig = (n, d = 12) => Number(Number(n).toPrecision(d));

/** UTC hour key "YYYY-MM-DDTHH" and day key "YYYY-MM-DD" of a unix time in seconds. */
export const hourKeyOf = (ts) => new Date(ts * 1000).toISOString().slice(0, 13);
export const dayKeyOf = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);
/** The unix second an hour or day key starts at. */
export const hourStartOf = (key) => Date.parse(`${key}:00:00Z`) / 1000;
export const dayStartOf = (key) => Date.parse(`${key}T00:00:00Z`) / 1000;

/**
 * One Swap log decoded for a pool whose base token is token0 or token1.
 * Resolves { block, logIndex, ts (or null: the log names no time), price,
 * volQuote, volBase }, or null for a log that is not a usable swap (a removed
 * log, a short data field, a zero price).
 */
export function decodeSwapLog(log, { baseIsToken0, baseDecimals, quoteDecimals }) {
  if (!log || log.removed === true) return null;
  const data = String(log.data || "").replace(/^0x/, "");
  if (!/^[0-9a-fA-F]*$/.test(data) || data.length < WORD * 5) return null;
  const a0 = intOf(data.slice(0, WORD)), a1 = intOf(data.slice(WORD, 2 * WORD));
  const sqrtPriceX96 = BigInt("0x" + data.slice(2 * WORD, 3 * WORD));
  const decimals0 = baseIsToken0 ? baseDecimals : quoteDecimals;
  const decimals1 = baseIsToken0 ? quoteDecimals : baseDecimals;
  const price = priceFromSqrtPriceX96(sqrtPriceX96, { decimals0, decimals1, baseIsToken0 });
  if (price == null || !Number.isFinite(price) || price <= 0) return null;
  const block = Number.parseInt(log.blockNumber, 16);
  const logIndex = Number.parseInt(log.logIndex, 16);
  if (!Number.isFinite(block)) return null;
  const tsRaw = log.blockTimestamp == null ? NaN : Number.parseInt(log.blockTimestamp, 16);
  return {
    block, logIndex: Number.isFinite(logIndex) ? logIndex : 0,
    ts: Number.isFinite(tsRaw) ? tsRaw : null,
    price,
    volQuote: unitsOf(abs(baseIsToken0 ? a1 : a0), quoteDecimals),
    volBase: unitsOf(abs(baseIsToken0 ? a0 : a1), baseDecimals),
  };
}

/** A one-swap bar. */
export function barOfSwap(s) {
  return [s.price, s.price, s.price, s.price, s.volQuote, s.volBase, 1, s.block, s.block];
}

/** Two bars of one bucket, `older` before `newer` in chain order. */
export function mergeBar(older, newer) {
  if (!older) return newer ? [...newer] : null;
  if (!newer) return [...older];
  return [
    older[0], Math.max(older[1], newer[1]), Math.min(older[2], newer[2]), newer[3],
    sig(older[4] + newer[4]), sig(older[5] + newer[5]), older[6] + newer[6],
    Math.min(older[7], newer[7]), Math.max(older[8], newer[8]),
  ];
}

/**
 * Bars for one chunk's swaps (already in chain order, each with its UTC
 * hour key in `hour`): { days: { day: bar }, hours: { hour: bar } }.
 */
export function barsOfSwaps(swaps) {
  const days = {}, hours = {};
  for (const s of swaps) {
    const b = barOfSwap(s);
    const d = s.hour.slice(0, 10);
    days[d] = mergeBar(days[d], b);
    hours[s.hour] = mergeBar(hours[s.hour], b);
  }
  return { days, hours };
}

/**
 * Fold a chunk's bars into stored buckets. `direction` "forward" means the
 * chunk is newer than everything stored, "backward" older.
 */
export function foldBars(stored, chunk, direction) {
  for (const [k, bar] of Object.entries(chunk)) {
    stored[k] = direction === "backward" ? mergeBar(bar, stored[k]) : mergeBar(stored[k], bar);
  }
  return stored;
}

/** Order logs as the chain did: block, then log index. */
export function chainOrder(a, b) {
  return a.block - b.block || a.logIndex - b.logIndex;
}

/**
 * The UTC hour of each block in `blocks` (sorted ascending, distinct), given
 * a lower bound `lowTs` on the time of the first and an upper bound `highTs`
 * on the time of the last (block times never decrease). A run of blocks whose
 * bounds share an hour is in that hour without a read; otherwise the middle
 * block's time is read (`readTs(block)`) and each half is classified the
 * same way. Exact, and about log2(n) reads per hour boundary the run crosses.
 * Resolves Map(block -> hour key).
 */
export async function hoursOfBlocks(blocks, lowTs, highTs, readTs) {
  const out = new Map();
  async function walk(i, j, lo, hi) {
    if (i > j) return;
    if (hourKeyOf(lo) === hourKeyOf(hi)) { const h = hourKeyOf(lo); for (let k = i; k <= j; k++) out.set(blocks[k], h); return; }
    const m = (i + j) >> 1;
    const t = await readTs(blocks[m]);
    if (!Number.isFinite(t)) throw new Error(`no time for block ${blocks[m]}`);
    out.set(blocks[m], hourKeyOf(t));
    await walk(i, m - 1, lo, t);
    await walk(m + 1, j, t, hi);
  }
  await walk(0, blocks.length - 1, lowTs, highTs);
  return out;
}

/** A stored bar as the history answer prints it. */
export function barView(key, bar) {
  return {
    date: key,
    open: bar[0], high: bar[1], low: bar[2], close: bar[3],
    volumeQuote: sig(bar[4], 10), volumeBase: sig(bar[5], 10), swaps: bar[6],
    firstBlock: bar[7], lastBlock: bar[8],
  };
}
