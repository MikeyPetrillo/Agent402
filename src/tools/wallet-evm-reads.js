// Chain reads shared by wallet-positions and wallet-pnl
// (src/tools/wallet-portfolio-kit.js): the lanes a chain is read through,
// Multicall3 batching (many contract reads in ONE eth_call), and USDC prices
// from Uniswap v3 pool state at one block (src/onchain-pool-price.js decodes
// sqrtPriceX96).
//
// LANES. These tools sell answers computed from chain reads, so with
// ALCHEMY_API_KEY set they read the keyed lane only (and an operator's own
// EVM_RPC_<chainId> override), never a PublicNode host (src/rpc-terms.js
// STOCK_TOKEN_RPC_BASIS). With no key (self-hosters, CI) a chain is read
// through its own official public endpoint where it has one whose terms allow
// it (Base, Arbitrum One); a chain with neither is answered as unread with
// the reason, never through a guessed endpoint.
//
// Every read goes through chain-kit's publicJsonRpc (its per-read cap, the
// handler budget, redaction of the key). `countingRpc` counts the calls one
// answer made, so the answer states its own read count (`reads`).
import { encodeFunctionData, decodeFunctionResult, parseAbi } from "viem";
import { publicJsonRpc } from "./chain-kit.js";
import { priceFromSqrtPriceX96 } from "../onchain-pool-price.js";
import { MULTICALL3, WALLET_CHAINS, PRICE_FEE_TIERS } from "./wallet-evm-list.js";
import { hardCapNameForHost, takeHardCapShare, shareReadSends } from "../upstream-hard-caps.js";
import { notChargedHere } from "../not-charged.js";

const ALCHEMY_SUBDOMAIN = Object.freeze({
  base: "base-mainnet", ethereum: "eth-mainnet", arbitrum: "arb-mainnet", optimism: "opt-mainnet", polygon: "polygon-mainnet",
});
// The chain's own public endpoint, read only on a server with no keyed lane.
// OP Mainnet's public endpoint is personal and non-commercial use only
// (src/rpc-terms.js NON_COMMERCIAL_RPC_HOSTS); Ethereum and Polygon have no
// official public endpoint here.
export const WALLET_OFFICIAL_RPCS = Object.freeze({
  base: Object.freeze(["https://mainnet.base.org"]),
  arbitrum: Object.freeze(["https://arb1.arbitrum.io/rpc"]),
});

const isPublicNode = (u) => { try { return /(^|\.)publicnode\.com$/i.test(new URL(u).hostname); } catch { return true; } };

/** The lanes a chain is read through, in order (see LANES above). */
export function walletRpcLanes(chain, env = process.env) {
  const c = WALLET_CHAINS[chain];
  if (!c) return [];
  const key = String(env.ALCHEMY_API_KEY || "").trim();
  const override = String(env[`EVM_RPC_${c.chainId}`] || "").trim();
  const list = key
    ? [override, `https://${ALCHEMY_SUBDOMAIN[chain]}.g.alchemy.com/v2/${key}`]
    : [override, ...(WALLET_OFFICIAL_RPCS[chain] || [])];
  return list.filter((u, i, a) => u && a.indexOf(u) === i && !isPublicNode(u));
}

/** Does this chain's lane list hold the keyed lane (archive reads, wide log
 *  ranges)? The official public endpoints serve neither. */
export const hasKeyedLane = (env = process.env) => Boolean(String(env.ALCHEMY_API_KEY || "").trim());

/** Seconds until the next 00:00 UTC (at least 1). */
export function secondsToNextUtcDay(now = Date.now()) {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}

/** The tool's daily share of keyed reads is spent: a 503 that charges
 *  nothing, retried at the next UTC day. */
export function shareSpentError(now = Date.now()) {
  const e = new Error(`This tool's daily share of its chain data reads is used up - retry after 00:00 UTC.${notChargedHere()}`);
  e.statusCode = 503;
  e.retryAfter = secondsToNextUtcDay(now);
  e.shareSpent = true;
  return e;
}

/** The capped upstream a lane list reaches (the keyed host's ceiling), or null. */
function capOfLanes(urls) {
  for (const u of urls) {
    try { const n = hardCapNameForHost(new URL(u).host); if (n) return n; } catch { /* not a URL */ }
  }
  return null;
}

/** `rpc(method, params)` for one chain with a call counter, or null when the
 *  chain has no lane on this deployment. `jsonRpc` is injectable. `share`
 *  names the tool's bounded share of the keyed ceiling
 *  (src/upstream-hard-caps.js HARD_CAP_SHARES): one unit is taken before
 *  each read whose lanes reach the keyed host (one more for each further
 *  request it sends there: a retry), and one given back for each request
 *  that never left this process; a spent share throws shareSpentError. */
export function countingRpc(chain, { env = process.env, jsonRpc = publicJsonRpc, share = null } = {}) {
  const urls = walletRpcLanes(chain, env);
  if (!urls.length) return null;
  const c = WALLET_CHAINS[chain];
  const network = { name: chain, subdomain: ALCHEMY_SUBDOMAIN[chain], chainId: c.chainId };
  const counter = { calls: 0 };
  const capName = share ? capOfLanes(urls) : null;
  const rpc = async (method, params) => {
    const takenAt = Date.now();
    if (capName && !takeHardCapShare(share, capName, takenAt)) throw shareSpentError(takenAt);
    counter.calls++;
    // A retry or a further request to the keyed host takes its own unit.
    const sends = capName ? shareReadSends(share, capName, takenAt, () => shareSpentError(takenAt)) : null;
    try { return await jsonRpc(network, method, params, { urls, ...(sends ? { sendHooks: sends } : {}) }); }
    catch (e) {
      if (sends) sends.failed(e);
      throw e;
    }
  };
  rpc.counter = counter;
  return rpc;
}

export const ABI = Object.freeze({
  multicall: parseAbi([
    "struct Call3 { address target; bool allowFailure; bytes callData; }",
    "struct Result { bool success; bytes returnData; }",
    "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
    "function getEthBalance(address addr) view returns (uint256 balance)",
    "function getCurrentBlockTimestamp() view returns (uint256 timestamp)",
  ]),
  erc20: parseAbi(["function balanceOf(address owner) view returns (uint256)"]),
  factory: parseAbi(["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)"]),
  pool: parseAbi([
    "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
    "function liquidity() view returns (uint128)",
  ]),
  aave: parseAbi(["function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)"]),
  comet: parseAbi([
    "function balanceOf(address account) view returns (uint256)",
    "function borrowBalanceOf(address account) view returns (uint256)",
    "function collateralBalanceOf(address account, address asset) view returns (uint128)",
  ]),
  npm: parseAbi([
    "function balanceOf(address owner) view returns (uint256)",
    "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
    "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  ]),
});

/** One contract read inside a multicall: { target, abi, fn, args }. */
export const call = (target, abi, fn, args = []) => ({ target, abi, fn, args });

function bad(message, statusCode = 502) {
  return Object.assign(new Error(message), { statusCode });
}

/**
 * Run `calls` in ONE eth_call to Multicall3 at `blockTag`. Each call may fail
 * on its own (allowFailure); resolves one `{ ok, value }` per call in order,
 * `value` the decoded result (an array for several outputs, else the one
 * value). A call that failed or answered undecodable data is `{ ok: false }`.
 */
export async function multicall(rpc, calls, blockTag) {
  if (!calls.length) return [];
  const data = encodeFunctionData({
    abi: ABI.multicall, functionName: "aggregate3",
    args: [calls.map((c) => ({ target: c.target, allowFailure: true, callData: encodeFunctionData({ abi: c.abi, functionName: c.fn, args: c.args }) }))],
  });
  const raw = await rpc("eth_call", [{ to: MULTICALL3, data }, blockTag]);
  let results;
  try { results = decodeFunctionResult({ abi: ABI.multicall, functionName: "aggregate3", data: raw }); }
  catch { throw bad("the chain answered an unreadable batch read"); }
  if (!Array.isArray(results) || results.length !== calls.length) throw bad("the chain answered a batch read of the wrong length");
  return results.map((r, i) => {
    if (!r?.success || !r.returnData || r.returnData === "0x") return { ok: false };
    try { return { ok: true, value: decodeFunctionResult({ abi: calls[i].abi, functionName: calls[i].fn, data: r.returnData }) }; }
    catch { return { ok: false }; }
  });
}

/** eth_blockNumber as { number, tag }. */
export async function headBlock(rpc) {
  const hex = await rpc("eth_blockNumber", []);
  const number = Number.parseInt(hex, 16);
  if (!Number.isSafeInteger(number) || number <= 0) throw bad("the chain answered no block number");
  return { number, tag: toTag(number) };
}
export const toTag = (n) => "0x" + Number(n).toString(16);
export const isoOfSeconds = (s) => (s == null ? null : new Date(Number(s) * 1000).toISOString());

/** A raw amount to a Number in whole units (12 significant digits). */
export function units(raw, decimals) {
  const v = BigInt(raw);
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(decimals + 1, "0");
  const n = Number(`${s.slice(0, s.length - decimals)}.${s.slice(s.length - decimals) || "0"}`);
  return Number(((neg ? -1 : 1) * n).toPrecision(12));
}
/** A raw amount as an exact decimal string. */
export function unitsString(raw, decimals) {
  const v = BigInt(raw);
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}
export const usd = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);

/**
 * The USDC pools for `tokens` (lowercase addresses, never the chain's USDC):
 * factory.getPool for every fee tier, in one batch. Resolves Map token ->
 * [{ fee, pool }] (an empty list when no tier has a pool).
 */
export async function findUsdcPools(rpc, chain, tokens, blockTag) {
  const c = WALLET_CHAINS[chain];
  const list = tokens.filter((t) => t !== c.usdc.address);
  const calls = list.flatMap((t) => PRICE_FEE_TIERS.map((fee) => call(c.v3Factory, ABI.factory, "getPool", [t, c.usdc.address, fee])));
  const res = await multicall(rpc, calls, blockTag);
  const out = new Map(list.map((t) => [t, []]));
  list.forEach((t, i) => PRICE_FEE_TIERS.forEach((fee, j) => {
    const r = res[i * PRICE_FEE_TIERS.length + j];
    const pool = r.ok ? String(r.value).toLowerCase() : null;
    if (pool && !/^0x0{40}$/.test(pool)) out.get(t).push({ fee, pool });
  }));
  return out;
}

/** The reads that price one token from its pools at a block: slot0 and
 *  in-range liquidity, per pool (POOL_STATE_CALLS each). The pools of one
 *  pair share liquidity's unit, so it ranks them across fee tiers. */
export const POOL_STATE_CALLS = 2;
export function poolStateCalls(chain, pools) {
  return pools.flatMap(({ pool }) => [call(pool, ABI.pool, "slot0"), call(pool, ABI.pool, "liquidity")]);
}

/**
 * The token's USDC price from its pools' state (POOL_STATE_CALLS results
 * per pool, in poolStateCalls order): the pool with the most in-range
 * liquidity that has a price. Resolves { priceUsd, pool, fee } or
 * { priceUsd: null, reason }.
 */
export function priceFromPoolState(chain, token, decimals, pools, results) {
  const c = WALLET_CHAINS[chain];
  if (!pools.length) return { priceUsd: null, reason: "no Uniswap v3 USDC pool in the read fee tiers" };
  let best = null;
  pools.forEach((p, i) => {
    const [s0, liq] = results.slice(i * POOL_STATE_CALLS, (i + 1) * POOL_STATE_CALLS);
    if (!s0?.ok || !liq?.ok) return;
    const sqrt = BigInt(s0.value[0]);
    if (BigInt(liq.value) === 0n || sqrt === 0n) return;
    const baseIsToken0 = token < c.usdc.address;
    const price = priceFromSqrtPriceX96(sqrt, {
      decimals0: baseIsToken0 ? decimals : c.usdc.decimals, decimals1: baseIsToken0 ? c.usdc.decimals : decimals, baseIsToken0,
    });
    if (price == null || !Number.isFinite(price) || price <= 0) return;
    const depth = BigInt(liq.value);
    if (!best || depth > best.depth) best = { priceUsd: price, pool: p.pool, fee: p.fee, depth };
  });
  if (!best) return { priceUsd: null, reason: "no USDC pool with in-range liquidity at this block" };
  return { priceUsd: best.priceUsd, pool: best.pool, fee: best.fee };
}

export const USDC_PRICE_BASIS = "USDC is the quote unit and is counted as 1 USD; every other price is the token's Uniswap v3 spot price in USDC at the answer's block (the one of its USDC pools with the most in-range liquidity), not an exchange or oracle price.";
