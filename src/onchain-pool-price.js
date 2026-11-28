// Uniswap v3 pool price from our own chain reads.
//
// Given a pool (or a token pair and fee tiers, resolved through the pool
// factory), read the pool's state at ONE block and price a base token in a
// quote token: slot0's sqrtPriceX96 decoded with both tokens' decimals, the
// pool's in-range liquidity, and the pool's token balances valued at its own
// price. Every read is an eth_call pinned to the block the answer names, so
// price, balances and block agree.
//
// Pure: the RPC caller is injected (`rpc(method, params) -> result`, the
// JSON-RPC `result` value), so a test answers from recorded eth_call results
// and a caller picks its own lanes. No module state, no network of its own.
//
// What this is not: a swap quote (no multi-tick simulation), an oracle, or a
// time-weighted price. It is the pool's spot price at the named block.

export const V3_FEE_TIERS = Object.freeze([100, 500, 3000, 10000]);

// keccak256(signature).slice(0, 4), standard Uniswap v3 and ERC-20 selectors.
export const V3_SELECTORS = Object.freeze({
  getPool: "0x1698ee82",   // factory.getPool(address,address,uint24)
  slot0: "0x3850c7bd",     // pool.slot0()
  liquidity: "0x1a686502", // pool.liquidity()
  token0: "0x0dfe1681",    // pool.token0()
  token1: "0xd21220a7",    // pool.token1()
  fee: "0xddca3f43",       // pool.fee()
  factory: "0xc45a0155",   // pool.factory()
  decimals: "0x313ce567",  // erc20.decimals()
  symbol: "0x95d89b41",    // erc20.symbol()
  balanceOf: "0x70a08231", // erc20.balanceOf(address)
});

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO = "0x0000000000000000000000000000000000000000";
const Q192 = 1n << 192n;
const SCALE_DIGITS = 18;

function fail(message, statusCode = 502) {
  return Object.assign(new Error(message), { statusCode });
}
function addr(a, field) {
  if (typeof a !== "string" || !ADDR_RE.test(a)) throw fail(`"${field}" must be a 0x-prefixed 40-hex address`, 400);
  return a.toLowerCase();
}
const pad32 = (hex) => String(hex).replace(/^0x/, "").toLowerCase().padStart(64, "0");
const encUint = (n) => pad32(BigInt(n).toString(16));
function words(hex, field) {
  const data = String(hex ?? "").replace(/^0x/, "");
  if (!/^[0-9a-fA-F]*$/.test(data) || data.length < 64) throw fail(`the chain answered no value for ${field}`);
  const out = [];
  for (let i = 0; i + 64 <= data.length; i += 64) out.push(data.slice(i, i + 64));
  return out;
}
const uintOf = (w) => BigInt("0x" + w);
const intOf = (w) => { const v = BigInt("0x" + w); return v >= 1n << 255n ? v - (1n << 256n) : v; };
const addrOf = (w) => "0x" + w.slice(-40).toLowerCase();

/** A scaled BigInt (value x 10^digits) to a Number with 10 significant digits. */
function scaledToNumber(v, digits) {
  if (v === 0n) return 0;
  const s = v.toString().padStart(digits + 1, "0");
  const n = Number(`${s.slice(0, s.length - digits)}.${s.slice(s.length - digits)}`);
  return Number(n.toPrecision(10));
}

/**
 * The price of `base` in `quote` units from a pool's sqrtPriceX96.
 * sqrtPriceX96 = sqrt(token1_raw / token0_raw) x 2^96. `baseIsToken0` says
 * which side the base token is. Null when the pool has no price (zero).
 */
export function priceFromSqrtPriceX96(sqrtPriceX96, { decimals0, decimals1, baseIsToken0 }) {
  const sp = BigInt(sqrtPriceX96);
  if (sp === 0n) return null;
  const d0 = 10n ** BigInt(decimals0), d1 = 10n ** BigInt(decimals1);
  const scale = 10n ** BigInt(SCALE_DIGITS);
  const r = sp * sp; // token1_raw/token0_raw x 2^192
  // base token0: token1 per token0 = r/2^192 x 10^dec0/10^dec1
  // base token1: token0 per token1 = 2^192/r x 10^dec1/10^dec0
  const scaled = baseIsToken0 ? (r * d0 * scale) / (Q192 * d1) : (Q192 * d1 * scale) / (r * d0);
  return scaledToNumber(scaled, SCALE_DIGITS);
}

/** A raw ERC-20 amount to a Number in whole units. */
export function unitsOf(raw, decimals) {
  const v = BigInt(raw);
  const s = v.toString().padStart(Number(decimals) + 1, "0");
  const cut = s.length - Number(decimals);
  return Number(Number(`${s.slice(0, cut)}.${s.slice(cut) || "0"}`).toPrecision(12));
}

const callAt = (rpc, to, data, blockTag) => rpc("eth_call", [{ to, data }, blockTag]);

/** The latest block: { number, blockTag, asOf (ISO, the block's own timestamp) }. */
export async function readHeadBlock(rpc) {
  const b = await rpc("eth_getBlockByNumber", ["latest", false]);
  const number = Number.parseInt(b?.number, 16);
  const ts = Number.parseInt(b?.timestamp, 16);
  if (!Number.isFinite(number) || !Number.isFinite(ts)) throw fail("the chain answered no latest block");
  return { number, blockTag: "0x" + number.toString(16), asOf: new Date(ts * 1000).toISOString() };
}

/** factory.getPool for each fee tier: [{ fee, pool }] for the pools that exist. */
export async function findV3Pools({ rpc, factory, tokenA, tokenB, fees = V3_FEE_TIERS, blockTag = "latest" }) {
  const f = addr(factory, "factory"), a = addr(tokenA, "tokenA"), b = addr(tokenB, "tokenB");
  const found = await Promise.all(fees.map(async (fee) => {
    const raw = await callAt(rpc, f, V3_SELECTORS.getPool + pad32(a) + pad32(b) + encUint(fee), blockTag);
    const pool = addrOf(words(raw, "getPool")[0]);
    return pool === ZERO ? null : { fee, pool };
  }));
  return found.filter(Boolean);
}

/** An ERC-20's decimals (a uint8 answer). */
export async function readDecimals(rpc, token, blockTag = "latest") {
  const d = Number(uintOf(words(await callAt(rpc, addr(token, "token"), V3_SELECTORS.decimals, blockTag), "decimals")[0]));
  if (!Number.isInteger(d) || d < 0 || d > 36) throw fail(`the chain answered an unusable decimals value for ${token}`);
  return d;
}

/**
 * One pool's state and the base token's price in the quote token, at blockTag.
 * Known immutables (token0, token1, decimals0, decimals1) may be passed to
 * save reads; anything missing is read. Returns
 *   { pool, fee?, token0, token1, decimals0, decimals1, baseIsToken0,
 *     sqrtPriceX96, tick, liquidity, price, balanceBase, balanceQuote,
 *     liquidityUsd, usable }
 * where `liquidityUsd` values the pool's two token balances at its own price
 * in the quote token (a USD-stable quote makes it USD), and `usable` is false
 * when the pool holds no in-range liquidity or no price (such a pool's
 * sqrtPriceX96 is not a market).
 */
export async function readV3PoolPrice({ rpc, pool, base, blockTag = "latest", token0, token1, decimals0, decimals1, fee }) {
  const p = addr(pool, "pool"), b = addr(base, "base");
  const [t0Raw, t1Raw] = await Promise.all([
    token0 ? token0 : callAt(rpc, p, V3_SELECTORS.token0, blockTag),
    token1 ? token1 : callAt(rpc, p, V3_SELECTORS.token1, blockTag),
  ]);
  const t0 = token0 ? addr(token0, "token0") : addrOf(words(t0Raw, "token0")[0]);
  const t1 = token1 ? addr(token1, "token1") : addrOf(words(t1Raw, "token1")[0]);
  if (b !== t0 && b !== t1) throw fail(`pool ${p} does not hold token ${b}`, 400);
  const baseIsToken0 = b === t0;
  const quote = baseIsToken0 ? t1 : t0;
  const [slot0Raw, liqRaw, balBaseRaw, balQuoteRaw, dec0, dec1] = await Promise.all([
    callAt(rpc, p, V3_SELECTORS.slot0, blockTag),
    callAt(rpc, p, V3_SELECTORS.liquidity, blockTag),
    callAt(rpc, b, V3_SELECTORS.balanceOf + pad32(p), blockTag),
    callAt(rpc, quote, V3_SELECTORS.balanceOf + pad32(p), blockTag),
    Number.isInteger(decimals0) ? decimals0 : readDecimals(rpc, t0, blockTag),
    Number.isInteger(decimals1) ? decimals1 : readDecimals(rpc, t1, blockTag),
  ]);
  const s = words(slot0Raw, "slot0");
  if (s.length < 2) throw fail("the chain answered a short slot0");
  const sqrtPriceX96 = uintOf(s[0]);
  const tick = Number(intOf(s[1]));
  const liquidity = uintOf(words(liqRaw, "liquidity")[0]);
  const price = priceFromSqrtPriceX96(sqrtPriceX96, { decimals0: dec0, decimals1: dec1, baseIsToken0 });
  const baseDec = baseIsToken0 ? dec0 : dec1, quoteDec = baseIsToken0 ? dec1 : dec0;
  const balanceBase = unitsOf(uintOf(words(balBaseRaw, "balanceOf")[0]), baseDec);
  const balanceQuote = unitsOf(uintOf(words(balQuoteRaw, "balanceOf")[0]), quoteDec);
  const usable = liquidity > 0n && price != null && Number.isFinite(price) && price > 0;
  const liquidityUsd = usable ? Number((balanceQuote + balanceBase * price).toFixed(2)) : 0;
  return {
    pool: p, ...(fee != null ? { fee } : {}), token0: t0, token1: t1, decimals0: dec0, decimals1: dec1, baseIsToken0,
    sqrtPriceX96: sqrtPriceX96.toString(), tick, liquidity: liquidity.toString(),
    price: usable ? price : null, balanceBase, balanceQuote, liquidityUsd, usable,
  };
}

/**
 * Several pools for one base token, all at the same block; the deepest usable
 * pool (largest `liquidityUsd`) is `best`. `pools` items take the same
 * optional immutables as readV3PoolPrice. Resolves
 *   { block, blockTag, asOf, best, pools: [...] }
 * `best` is null when no listed pool is usable at that block.
 */
export async function readBestV3PoolPrice({ rpc, base, pools, head }) {
  if (!Array.isArray(pools) || !pools.length) throw fail("no pools to read", 400);
  const at = head || await readHeadBlock(rpc);
  const read = await Promise.all(pools.map((p) => readV3PoolPrice({ rpc, base, blockTag: at.blockTag, ...p })));
  const best = read.filter((r) => r.usable).sort((x, y) => y.liquidityUsd - x.liquidityUsd)[0] || null;
  return { block: at.number, blockTag: at.blockTag, asOf: at.asOf, best, pools: read };
}

export const __test = { pad32, words, scaledToNumber };
