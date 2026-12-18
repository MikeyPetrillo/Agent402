// The CASHCAT amount a Robinhood Chain (eip155:4663) accept asks for, from
// chain state only: Uniswap V3 pools on that chain, read through the chain's
// public RPC. No outside price feed.
//
// The price of one CASHCAT in USD comes from up to two paths:
//   - direct: the deepest CASHCAT/USDG pool;
//   - hop: the deepest CASHCAT/WETH pool times the deepest WETH/USDG pool.
// Each pool is read twice: its spot price (slot0) and its ten-minute
// time-weighted tick (observe). A pool whose spot and TWAP disagree by more
// than MAX_DRIFT is unusable for that read (a price being moved inside the
// window), and so is a pool with no in-range liquidity or whose counter-side
// balance is worth less than the floor. A path takes the LOWER of its two
// readings, and the quote takes the lower of the usable paths, so a quote is
// never more favorable to the payer than the pools show. Two usable paths
// that disagree by more than MAX_SPREAD give no quote.
//
// No quote (a failed read, a thin pool, a disagreement, a quote older than
// its bound) is never a refusal: the CASHCAT accept is left out of that 402
// and every other accept, USDG included, stays offered (src/cashcat-accept.js).
//
// Reads are made on demand and in the background: `kick()` starts a refresh
// when the quote is older than the refresh interval and none is running, and
// never makes the caller wait. A 402 reads the last quote synchronously.

import { minOf } from "./spread-safe.js";
import { readJsonCapped } from "./capped-body.js";
import { encodeFunctionData, decodeFunctionResult, parseAbi, getAddress, isAddressEqual, keccak256 } from "viem";
import { V3_FEE_TIERS, priceFromSqrtPriceX96, findV3Pools } from "./onchain-pool-price.js";

export const CASHCAT = Object.freeze({
  // Read on chain 2026-11-28: name "Cash Cat", symbol "CASHCAT", 18 decimals,
  // supply 1e9; no EIP-3009 and no EIP-2612, so it is paid through Permit2.
  address: "0x020bfC650A365f8BB26819deAAbF3E21291018b4",
  symbol: "CASHCAT",
  decimals: 18,
});
export const ROBINHOOD_USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const ROBINHOOD_WETH = "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73";
export const ROBINHOOD_V3_FACTORY = "0x1F7D7550B1b028f7571e69a784071F0205FD2EFa";
// The pool lookup, the fee tiers and the spot price math are the shared V3
// reader's (src/onchain-pool-price.js); the TWAP, the depth floor and the
// two-path agreement below are this quote's own rules.
export const V3_FEES = V3_FEE_TIERS;
const DECIMALS = Object.freeze({ [CASHCAT.address.toLowerCase()]: 18, [ROBINHOOD_USDG.toLowerCase()]: 6, [ROBINHOOD_WETH.toLowerCase()]: 18 });

const num = (v, d, { min = 0, max = Infinity } = {}) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : d;
};
/** The quote's bounds, env-tunable (documented in docs/config-reference). */
export function cashcatQuoteSettings(env = process.env) {
  return {
    // A quote older than this is not offered.
    maxAgeMs: num(env.ROBINHOOD_CASHCAT_QUOTE_MAX_AGE_SECONDS, 180, { min: 10, max: 900 }) * 1000,
    // A refresh is started at most this often (on demand).
    refreshMs: num(env.ROBINHOOD_CASHCAT_QUOTE_REFRESH_SECONDS, 60, { min: 5, max: 600 }) * 1000,
    // The counter-side balance a pool must hold, in USD.
    minPoolUsd: num(env.ROBINHOOD_CASHCAT_MIN_POOL_USD, 5000, { min: 0 }),
    // Spot against TWAP inside one pool, and path against path.
    maxDrift: num(env.ROBINHOOD_CASHCAT_MAX_DRIFT, 0.05, { min: 0.001, max: 0.5 }),
    maxSpread: num(env.ROBINHOOD_CASHCAT_MAX_SPREAD, 0.05, { min: 0.001, max: 0.5 }),
    twapSeconds: 600,
    // The pinned pools and the token's code are checked again this often.
    discoverMs: 3_600_000,
  };
}

// ---- pure math --------------------------------------------------------------

/** token1 per token0 in whole units at a tick. Pure. */
export function priceFromTick(tick, decimals0, decimals1) {
  return 1.0001 ** Number(tick) * 10 ** (Number(decimals0) - Number(decimals1));
}
/** The TWAP tick from observe([secondsAgo, 0]), rounded toward minus
 *  infinity as the V3 oracle library does. Pure. */
export function twapTick(tickCumulatives, seconds) {
  const d = BigInt(tickCumulatives[1]) - BigInt(tickCumulatives[0]);
  const s = BigInt(seconds);
  let t = d / s;
  if (d < 0n && d % s !== 0n) t -= 1n;
  return Number(t);
}
/** `base` per `quote` from a pool's price (token1 per token0) and which of the
 *  two the base token is. Pure. */
export function basePrice(price1per0, baseIsToken0) {
  if (!(price1per0 > 0) || !Number.isFinite(price1per0)) return null;
  return baseIsToken0 ? price1per0 : 1 / price1per0;
}
const rel = (a, b) => Math.abs(a - b) / Math.min(a, b);

/**
 * A USD amount (a "$0.0123" price string, or a number) in micro-dollars,
 * rounded UP to the next micro-dollar. Null when unreadable. Pure.
 */
export function usdMicrosOf(price) {
  const s = typeof price === "number" ? price.toFixed(9) : String(price ?? "").trim().replace(/^\$/, "");
  const m = /^(\d{1,12})(?:\.(\d{1,18}))?$/.exec(s);
  if (!m) return null;
  const frac = (m[2] || "").padEnd(18, "0");
  let micros = BigInt(m[1]) * 1_000_000n + BigInt(frac.slice(0, 6));
  if (/[1-9]/.test(frac.slice(6))) micros += 1n;
  return micros > 0n ? micros : null;
}

/**
 * CASHCAT base units (18 decimals) for a USD price at `usdPerToken`, rounded
 * UP: the payer never pays less than the price at the quote. The token price
 * is floored to 18 decimals first (a lower price asks more units). Null when
 * either is unreadable. Pure.
 */
export function cashcatUnitsFor(priceUsd, usdPerToken, decimals = CASHCAT.decimals) {
  const micros = usdMicrosOf(priceUsd);
  if (micros === null || !(usdPerToken > 0) || !Number.isFinite(usdPerToken)) return null;
  const pE18 = BigInt(Math.floor(usdPerToken * 1e18));
  if (pE18 <= 0n) return null;
  // units = micros / 1e6 USD / (pE18 / 1e18 USD per token) * 10^decimals
  const num = micros * 10n ** BigInt(12 + Number(decimals));
  const units = (num + pE18 - 1n) / pE18;
  return units > 0n ? units : null;
}

/**
 * The quote from pool readings. Each pool reading is
 * { spot, twap, liquidity, counterUsd } with spot and twap as `base` per
 * `quote` (CASHCAT per USD for direct, CASHCAT in WETH and WETH in USDG for the
 * hop). Returns { usdPerToken, path, paths } or { usdPerToken: null, why }. Pure.
 */
export function quoteFromReadings({ direct = null, cashcatWeth = null, wethUsdg = null } = {}, settings = cashcatQuoteSettings()) {
  const usable = (r, counterUsd = r?.counterUsd) => {
    if (!r) return "no pool";
    if (!(r.liquidity > 0n || Number(r.liquidity) > 0)) return "no in-range liquidity";
    if (!(r.spot > 0) || !(r.twap > 0)) return "unreadable price";
    if (!(Number(counterUsd) >= settings.minPoolUsd)) return "pool under the liquidity floor";
    if (rel(r.spot, r.twap) > settings.maxDrift) return "spot and TWAP disagree";
    return null;
  };
  const paths = {};
  const whyDirect = usable(direct);
  if (!whyDirect) paths.direct = Math.min(direct.spot, direct.twap);
  // The WETH pool's counter side is WETH: valued at the WETH/USDG reading.
  const wethUsd = wethUsdg && !usable(wethUsdg) ? Math.min(wethUsdg.spot, wethUsdg.twap) : null;
  const whyHop = !wethUsd ? (usable(wethUsdg) || "no WETH price") : usable(cashcatWeth, Number(cashcatWeth?.counterWeth) * wethUsd);
  if (!whyHop) paths.hop = Math.min(cashcatWeth.spot, cashcatWeth.twap) * wethUsd;
  const vals = Object.values(paths);
  if (!vals.length) return { usdPerToken: null, why: `direct: ${whyDirect}; hop: ${whyHop}` };
  if (vals.length === 2 && rel(paths.direct, paths.hop) > settings.maxSpread) return { usdPerToken: null, why: "the two price paths disagree" };
  const usdPerToken = minOf(vals);
  return { usdPerToken, path: usdPerToken === paths.direct ? "direct" : "hop", paths };
}

// ---- chain reads --------------------------------------------------------------

const ABI = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function observe(uint32[]) view returns (int56[],uint160[])",
  "function balanceOf(address) view returns (uint256)",
]);

/** One eth_call over JSON-RPC, bounded. */
export function jsonRpcCaller(rpcUrl, { timeoutMs = 4000, fetchImpl = globalThis.fetch } = {}) {
  return async (to, data) => {
    const r = await fetchImpl(rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await readJsonCapped(r);
    if (j?.error || typeof j?.result !== "string") throw new Error(`eth_call failed (${String(j?.error?.message || r.status).slice(0, 80)})`);
    return j.result;
  };
}

const ZERO = /^0x0{40}$/i;

// THE POOLS ARE PINNED. Each path reads one fixed pool (read from the factory
// on 2026-11-28, the deepest of its pair; the CASHCAT/WETH one is also the
// pool the token itself names as its liquidityPool()). A pool someone creates
// later at another fee tier, however deep, is never read: discover() only
// confirms that the factory still answers each pinned address for its pair
// and fee, so the address is the canonical pool and not a look-alike. A path
// whose pin the factory does not confirm is left out (no quote from it).
export const CASHCAT_POOLS = Object.freeze({
  direct: Object.freeze({ pool: "0x4B0c312fFbB068F6a0bEa128759E35d94B94D0E1", fee: 10000 }),
  cashcatWeth: Object.freeze({ pool: "0xA70fc67C9F69da90B63a0e4C05D229954574E313", fee: 10000 }),
  wethUsdg: Object.freeze({ pool: "0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca", fee: 100 }),
});
// THE TOKEN'S CODE IS PINNED. keccak256 of the CASHCAT runtime code read on
// 2026-11-28: not a proxy (no EIP-1967 slot), no owner, mint, pause, list or
// fee function (its only extra functions are views: launch limits that ended
// at its restrictionEndBlock, pool and metadata getters). Code that reads
// otherwise withdraws the quote at once, so the accept leaves every 402 and
// USDG stays (src/cashcat-accept.js). Read at boot and at every discovery.
export const CASHCAT_TOKEN_CODE_HASH = "0x725781ccca82a0bf9b1f8920b2fe58ea1e4facf46d0db9f50226d6409de890fe";
/** True when `code` (hex) is the pinned CASHCAT runtime code. Pure. */
export function cashcatCodeMatches(code, want = CASHCAT_TOKEN_CODE_HASH) {
  if (typeof code !== "string" || !/^0x[0-9a-fA-F]{2,}$/.test(code) || code.length % 2) return false;
  return keccak256(code).toLowerCase() === String(want).toLowerCase();
}

/**
 * The pool reader over `call(to, data) -> hex`. `discover()` confirms each
 * pinned pool with the factory (and, with `codeOf`, the token's pinned code);
 * `read(pools)` reads them. `pools` and `codeHash` are test seams.
 */
export function createPoolReader(call, { pools: pinned = CASHCAT_POOLS, codeOf = null, codeHash = CASHCAT_TOKEN_CODE_HASH } = {}) {
  const c = async (to, functionName, args = []) => decodeFunctionResult({ abi: ABI, functionName, data: await call(to, encodeFunctionData({ abi: ABI, functionName, args })) });
  // The shared reader's JSON-RPC shape over this reader's eth_call (always "latest").
  const rpc = async (method, params) => {
    if (method !== "eth_call") throw new Error(`unexpected ${method}`);
    return call(params[0].to, params[0].data);
  };
  const decOf = (a) => DECIMALS[String(a).toLowerCase()];

  // The pinned pool of a pair, when the factory answers that same address
  // for the pair and fee; otherwise null (that path gives no quote).
  async function confirmed(base, counter, pin) {
    if (!pin || !pin.pool) return null;
    const [got] = await findV3Pools({ rpc, factory: ROBINHOOD_V3_FACTORY, tokenA: base, tokenB: counter, fees: [pin.fee] });
    if (!got?.pool || ZERO.test(got.pool) || !isAddressEqual(got.pool, pin.pool)) return null;
    return { pool: getAddress(pin.pool), fee: pin.fee, base, counter };
  }
  async function discover() {
    // The token's code first: code other than the pinned code withdraws the
    // quote (the error carries withdraw: true), whatever the pools say.
    if (typeof codeOf === "function") {
      const code = await codeOf(CASHCAT.address);
      if (!cashcatCodeMatches(code, codeHash)) throw Object.assign(new Error("the CASHCAT token's code is not the pinned code"), { withdraw: true });
    }
    return {
      direct: await confirmed(CASHCAT.address, ROBINHOOD_USDG, pinned.direct),
      cashcatWeth: await confirmed(CASHCAT.address, ROBINHOOD_WETH, pinned.cashcatWeth),
      wethUsdg: await confirmed(ROBINHOOD_WETH, ROBINHOOD_USDG, pinned.wethUsdg),
    };
  }
  async function readPool(p, twapSeconds) {
    if (!p) return null;
    const [s0, liquidity, token0, obs, bal] = await Promise.all([
      c(p.pool, "slot0"), c(p.pool, "liquidity"), c(p.pool, "token0"), c(p.pool, "observe", [[twapSeconds, 0]]), c(p.counter, "balanceOf", [p.pool]),
    ]);
    const baseIs0 = String(token0).toLowerCase() === String(p.base).toLowerCase();
    const d0 = baseIs0 ? decOf(p.base) : decOf(p.counter);
    const d1 = baseIs0 ? decOf(p.counter) : decOf(p.base);
    const spot = priceFromSqrtPriceX96(s0[0], { decimals0: d0, decimals1: d1, baseIsToken0: baseIs0 });
    const twap = basePrice(priceFromTick(twapTick(obs[0], twapSeconds), d0, d1), baseIs0);
    const counterHuman = Number(bal) / 10 ** decOf(p.counter);
    return { spot, twap, liquidity, counterHuman };
  }
  async function read(pools, twapSeconds = 600) {
    const [direct, cashcatWeth, wethUsdg] = await Promise.all([
      readPool(pools.direct, twapSeconds).catch(() => null),
      readPool(pools.cashcatWeth, twapSeconds).catch(() => null),
      readPool(pools.wethUsdg, twapSeconds).catch(() => null),
    ]);
    return {
      direct: direct && { ...direct, counterUsd: direct.counterHuman },
      cashcatWeth: cashcatWeth && { ...cashcatWeth, counterWeth: cashcatWeth.counterHuman },
      wethUsdg: wethUsdg && { ...wethUsdg, counterUsd: wethUsdg.counterHuman },
    };
  }
  return { discover, read };
}

// ---- the quote state ----------------------------------------------------------

/**
 * The quote holder: `current()` is the last usable quote while it is no
 * older than maxAge, else null; `kick()` starts a refresh in the background
 * when one is due. `reader` is createPoolReader(...).
 */
export function createCashcatQuoter({ reader, settings = cashcatQuoteSettings(), now = () => Date.now(), log = console.warn } = {}) {
  let quote = null;       // { usdPerToken, path, at }
  let lastWhy = null;
  let pools = null;
  let poolsAt = 0;
  let running = null;
  let lastStart = -Infinity;

  async function refresh() {
    const t = now();
    if (!pools || t - poolsAt >= settings.discoverMs) {
      pools = await reader.discover();
      poolsAt = t;
    }
    const q = quoteFromReadings(await reader.read(pools, settings.twapSeconds), settings);
    if (q.usdPerToken) { quote = { usdPerToken: q.usdPerToken, path: q.path, at: t }; lastWhy = null; }
    else {
      // A read that gives no quote also withdraws the last one: a thin or
      // disagreeing pool is not priced from an older reading.
      if (q.why !== lastWhy) log(`[cashcat] no quote: ${q.why}; the CASHCAT accept is left out of 402s until a read gives one`);
      quote = null; lastWhy = q.why;
    }
    return quote;
  }
  function kick() {
    if (running || now() - lastStart < settings.refreshMs) return running;
    lastStart = now();
    running = refresh().catch((e) => {
      const why = `read failed (${String(e?.message || e).slice(0, 80)})`;
      if (why !== lastWhy) log(`[cashcat] no quote: ${why}`);
      lastWhy = why;
      // A changed token code withdraws the quote at once (no ageing out),
      // and the pools are confirmed again on the next refresh.
      if (e?.withdraw) { quote = null; pools = null; }
      // A failed read keeps the last quote only until it ages out.
      return null;
    }).finally(() => { running = null; });
    return running;
  }
  function current() {
    if (!quote) return null;
    return now() - quote.at <= settings.maxAgeMs ? quote : null;
  }
  return { kick, current, refresh, status: () => ({ quoted: !!current(), why: current() ? null : lastWhy }) };
}
