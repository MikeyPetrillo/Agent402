// wallet-positions: an EVM wallet's holdings on up to five chains, read from
// our own chain reads (src/tools/wallet-evm-reads.js), all pinned to one block
// per chain:
//   * the native coin and the committed token list's balances
//     (src/tools/wallet-evm-list.js), valued in USD from Uniswap v3 USDC pool
//     state at that block; a token with no usable pool is valued null with
//     the reason;
//   * Aave v3: the lending pool's getUserAccountData (collateral, debt and
//     available borrows in the market's base currency, USD with 8 decimals,
//     valued by Aave's own price oracle; the answer says so);
//   * Compound v3: the chain's USDC market (Comet): the base token supplied
//     and borrowed, and the wallet's collateral in each listed token, from
//     the market's own balance reads, valued from the same pool prices;
//   * Uniswap v3 liquidity positions: the position manager's count, and for
//     up to LP_READ_MAX of them the pair, fee, range, liquidity and whether the
//     pool's current tick is inside the range. Their USD value is not
//     computed (null, with the reason).
// At most seven reads per chain (POSITIONS_READS_PER_CHAIN), chains read
// side by side; a chain that cannot be read is listed with its state and
// reason, and never reads as empty.
import {
  ABI, call, multicall, headBlock, countingRpc, findUsdcPools, poolStateCalls, priceFromPoolState, POOL_STATE_CALLS,
  units, unitsString, usd, isoOfSeconds, USDC_PRICE_BASIS,
} from "./wallet-evm-reads.js";
import { MULTICALL3, WALLET_CHAINS } from "./wallet-evm-list.js";
import { partialFields } from "../partial-answer.js";

export const LP_READ_MAX = 10;
// This tool's bounded share of the keyed ceiling (src/upstream-hard-caps.js).
export const POSITIONS_SHARE = "wallet-positions";
export const POSITIONS_READS_PER_CHAIN = 7;
const MAX_UINT = (1n << 256n) - 1n;

export const POSITIONS_METHOD = Object.freeze({
  balances: "Native coin and the listed tokens' balanceOf, one batched read at the chain's latest block; tokens outside the list are not read (tokensChecked).",
  prices: USDC_PRICE_BASIS,
  aaveV3: "The Aave v3 pool's getUserAccountData at the same block: collateral, debt and available borrows in the market's base currency (USD, 8 decimals) as valued by Aave's own price oracle; collateral counts only assets enabled as collateral.",
  compoundV3: "The chain's Compound v3 USDC market at the same block: balanceOf (base supplied, interest included), borrowBalanceOf (base borrowed) and collateralBalanceOf for each listed token; amounts valued from the same USDC pool prices as the wallet's tokens, so a collateral token with no usable pool is left out of the USD sums and named.",
  uniswapV3: `The position manager's balanceOf and, for up to ${LP_READ_MAX} positions, positions(tokenId); inRange compares the pool's slot0 tick with the position's ticks. A position with zero liquidity is counted as closed. Position USD values are not computed.`,
});

function lpItem(id, p) {
  return {
    tokenId: String(id), token0: String(p[2]).toLowerCase(), token1: String(p[3]).toLowerCase(), fee: Number(p[4]),
    tickLower: Number(p[5]), tickUpper: Number(p[6]), liquidity: String(p[7]), open: BigInt(p[7]) > 0n, inRange: null,
  };
}

/** One chain's positions. `rpc` is a countingRpc. */
export async function chainPositions(rpc, chain, address) {
  const c = WALLET_CHAINS[chain];
  const head = await headBlock(rpc);
  const tag = head.tag;
  const comet = c.compoundV3.comet;
  const tokenOf = (addr) => c.tokens.find((t) => t.address === addr);
  const cometBase = tokenOf(c.compoundV3.baseToken);
  const cometCollateral = c.tokens.filter((t) => t.address !== c.compoundV3.baseToken);

  // Read 2: balances, Aave, the LP count and the block's timestamp.
  const a = await multicall(rpc, [
    call(MULTICALL3, ABI.multicall, "getCurrentBlockTimestamp"),
    call(MULTICALL3, ABI.multicall, "getEthBalance", [address]),
    ...c.tokens.map((t) => call(t.address, ABI.erc20, "balanceOf", [address])),
    call(c.aaveV3Pool, ABI.aave, "getUserAccountData", [address]),
    call(c.v3PositionManager, ABI.npm, "balanceOf", [address]),
    call(comet, ABI.comet, "balanceOf", [address]),
    call(comet, ABI.comet, "borrowBalanceOf", [address]),
    ...cometCollateral.map((t) => call(comet, ABI.comet, "collateralBalanceOf", [address, t.address])),
  ], tag);
  const asOf = a[0].ok ? isoOfSeconds(a[0].value) : null;
  const nativeRaw = a[1].ok ? BigInt(a[1].value) : null;
  const held = c.tokens.map((t, i) => ({ t, r: a[2 + i] })).filter(({ r }) => r.ok && BigInt(r.value) > 0n)
    .map(({ t, r }) => ({ t, raw: BigInt(r.value) }));
  const unreadTokens = c.tokens.filter((_, i) => !a[2 + i].ok).map((t) => t.symbol);
  const aaveRes = a[2 + c.tokens.length];
  const lpRes = a[3 + c.tokens.length];
  const lpCount = lpRes.ok ? Number(lpRes.value) : null;
  const cOff = 4 + c.tokens.length;
  const supplyRes = a[cOff], borrowRes = a[cOff + 1];
  const cometRead = supplyRes.ok && borrowRes.ok;
  const supplyRaw = supplyRes.ok ? BigInt(supplyRes.value) : 0n;
  const borrowRaw = borrowRes.ok ? BigInt(borrowRes.value) : 0n;
  const collateralHeld = cometCollateral.map((t, i) => ({ t, r: a[cOff + 2 + i] }))
    .filter(({ r }) => r.ok && BigInt(r.value) > 0n).map(({ t, r }) => ({ t, raw: BigInt(r.value) }));
  const lpRead = Math.min(lpCount || 0, LP_READ_MAX);

  // Reads 3 and 4: USDC pools of what is held (the wrapped native prices the coin)
  // and the first position ids.
  const priceTokens = [...new Set([
    ...held.map((h) => h.t.address),
    ...(nativeRaw > 0n ? [c.wrappedNative] : []),
    ...(supplyRaw > 0n || borrowRaw > 0n ? [cometBase.address] : []),
    ...collateralHeld.map((h) => h.t.address),
  ])].filter((t) => t !== c.usdc.address);
  const [poolsByToken, ids] = await Promise.all([
    priceTokens.length ? findUsdcPools(rpc, chain, priceTokens, tag) : new Map(),
    lpRead ? multicall(rpc, Array.from({ length: lpRead }, (_, i) => call(c.v3PositionManager, ABI.npm, "tokenOfOwnerByIndex", [address, BigInt(i)])), tag) : [],
  ]);

  // Read 5: pool state for prices, and the positions themselves.
  const priceList = priceTokens.map((t) => ({ t, pools: poolsByToken.get(t) || [] }));
  const stateCalls = priceList.flatMap(({ pools }) => poolStateCalls(chain, pools));
  const idList = ids.filter((r) => r.ok).map((r) => BigInt(r.value));
  const b = (stateCalls.length || idList.length)
    ? await multicall(rpc, [...stateCalls, ...idList.map((id) => call(c.v3PositionManager, ABI.npm, "positions", [id]))], tag)
    : [];
  const prices = new Map();
  let off = 0;
  for (const { t, pools } of priceList) {
    const dec = t === c.wrappedNative ? 18 : tokenOf(t).decimals;
    prices.set(t, priceFromPoolState(chain, t, dec, pools, b.slice(off, off + pools.length * POOL_STATE_CALLS)));
    off += pools.length * POOL_STATE_CALLS;
  }
  prices.set(c.usdc.address, { priceUsd: 1, basis: "quote unit" });
  const lps = idList.map((id, i) => (b[off + i]?.ok ? lpItem(id, b[off + i].value) : { tokenId: String(id), unread: true }));

  // Reads 6 and 7: the open positions' pools and their current ticks.
  const open = lps.filter((p) => p.open);
  if (open.length) {
    const keyOf = (p) => `${p.token0}|${p.token1}|${p.fee}`;
    const keys = [...new Set(open.map(keyOf))];
    const poolRes = await multicall(rpc, keys.map((k) => { const [t0, t1, fee] = k.split("|"); return call(c.v3Factory, ABI.factory, "getPool", [t0, t1, Number(fee)]); }), tag);
    const poolOf = new Map(keys.map((k, i) => [k, poolRes[i].ok ? String(poolRes[i].value).toLowerCase() : null]));
    const pools = [...new Set([...poolOf.values()].filter((p) => p && !/^0x0{40}$/.test(p)))];
    const ticks = pools.length ? await multicall(rpc, pools.map((p) => call(p, ABI.pool, "slot0")), tag) : [];
    const tickOf = new Map(pools.map((p, i) => [p, ticks[i].ok ? Number(ticks[i].value[1]) : null]));
    for (const p of open) {
      const pool = poolOf.get(keyOf(p));
      p.pool = pool || null;
      const tick = pool ? tickOf.get(pool) : null;
      p.currentTick = tick ?? null;
      p.inRange = tick == null ? null : tick >= p.tickLower && tick < p.tickUpper;
    }
  }

  const valued = (raw, decimals, price) => (price?.priceUsd == null ? null : usd(units(raw, decimals) * price.priceUsd));
  const native = nativeRaw == null ? null : (() => {
    const p = prices.get(c.wrappedNative);
    return {
      symbol: c.native, amount: unitsString(nativeRaw, 18), raw: nativeRaw.toString(),
      priceUsd: nativeRaw > 0n ? p?.priceUsd ?? null : null, valueUsd: nativeRaw > 0n ? valued(nativeRaw, 18, p) : 0,
      ...(nativeRaw > 0n && p?.pool ? { pricePool: p.pool, priceFee: p.fee } : {}),
      ...(nativeRaw > 0n && p?.reason ? { priceReason: p.reason } : {}),
    };
  })();
  const tokens = held.map(({ t, raw }) => {
    const p = prices.get(t.address);
    return {
      symbol: t.symbol, contract: t.address, decimals: t.decimals, amount: unitsString(raw, t.decimals), raw: raw.toString(),
      priceUsd: p?.priceUsd ?? null, valueUsd: valued(raw, t.decimals, p),
      ...(p?.pool ? { pricePool: p.pool, priceFee: p.fee } : {}),
      ...(p?.reason ? { priceReason: p.reason } : {}),
    };
  });

  let aaveV3;
  if (!aaveRes.ok) aaveV3 = { state: "unread", reason: "the lending pool did not answer getUserAccountData" };
  else {
    const [col, debt, avail, lt, ltv, hf] = aaveRes.value.map((v) => BigInt(v));
    const has = col > 0n || debt > 0n;
    aaveV3 = {
      state: "ok", pool: c.aaveV3Pool, hasPosition: has,
      collateralUsd: units(col, 8), debtUsd: units(debt, 8), availableBorrowsUsd: units(avail, 8),
      liquidationThresholdBps: Number(lt), ltvBps: Number(ltv),
      healthFactor: hf === MAX_UINT || debt === 0n ? null : units(hf, 18),
      ...(debt === 0n ? { healthFactorReason: "no debt" } : {}),
      valueBasis: "Aave's own price oracle, in the market's USD base currency",
    };
  }

  let compoundV3;
  if (!cometRead) compoundV3 = { state: "unread", reason: "the Compound v3 market did not answer balanceOf or borrowBalanceOf" };
  else {
    const baseRow = (raw) => {
      const p = prices.get(cometBase.address);
      return { amount: unitsString(raw, cometBase.decimals), raw: raw.toString(), valueUsd: raw > 0n ? valued(raw, cometBase.decimals, p) : 0 };
    };
    const collateral = collateralHeld.map(({ t, raw }) => {
      const p = prices.get(t.address);
      return {
        symbol: t.symbol, contract: t.address, amount: unitsString(raw, t.decimals), raw: raw.toString(),
        priceUsd: p?.priceUsd ?? null, valueUsd: valued(raw, t.decimals, p),
        ...(p?.reason ? { priceReason: p.reason } : {}),
      };
    });
    const unreadCollateral = cometCollateral.filter((_, i) => !a[cOff + 2 + i].ok).map((t) => t.symbol);
    compoundV3 = {
      state: "ok", comet, baseToken: cometBase.symbol,
      hasPosition: supplyRaw > 0n || borrowRaw > 0n || collateral.length > 0,
      supplied: baseRow(supplyRaw), borrowed: baseRow(borrowRaw),
      collateral, collateralUsd: usd(collateral.filter((x) => x.valueUsd != null).reduce((s2, x) => s2 + x.valueUsd, 0)),
      unpricedCollateral: collateral.filter((x) => x.valueUsd == null).map((x) => x.symbol),
      ...(unreadCollateral.length ? { collateralUnread: unreadCollateral } : {}),
      collateralChecked: cometCollateral.length,
      valueBasis: "the same Uniswap v3 USDC pool prices as the wallet's tokens, at the same block",
    };
  }

  const uniswapV3 = lpCount == null
    ? { state: "unread", reason: "the position manager did not answer balanceOf" }
    : {
      state: "ok", positionManager: c.v3PositionManager, positions: lpCount,
      open: lps.filter((p) => p.open).length, closed: lps.filter((p) => p.open === false).length,
      inRange: lps.filter((p) => p.inRange === true).length, outOfRange: lps.filter((p) => p.inRange === false).length,
      items: lps, ...partialFields(lpCount, lps.length),
      valueUsd: null, valueReason: "liquidity position values are not computed; count, range and liquidity only",
    };

  const tokensUsd = usd([native?.valueUsd, ...tokens.map((t) => t.valueUsd)].filter((v) => v != null).reduce((s, v) => s + v, 0));
  const unpriced = [native, ...tokens].filter((r) => r && r.valueUsd == null).length;
  return {
    network: chain, chainId: c.chainId, state: "ok", block: head.number, asOf,
    native, tokens, tokensChecked: c.tokens.length, ...(unreadTokens.length ? { tokensUnread: unreadTokens } : {}),
    aaveV3, compoundV3, uniswapV3, walletTokensUsd: tokensUsd, unpricedRows: unpriced,
    reads: rpc.counter.calls,
  };
}

/** The whole answer for `address` over `networks` (validated names). */
export async function walletPositions(address, networks, { env = process.env, jsonRpc } = {}) {
  const chains = await Promise.all(networks.map(async (chain) => {
    const rpc = countingRpc(chain, { env, share: POSITIONS_SHARE, ...(jsonRpc ? { jsonRpc } : {}) });
    if (!rpc) return { network: chain, chainId: WALLET_CHAINS[chain].chainId, state: "no-lane", reason: "no RPC lane for this chain on this deployment", reads: 0 };
    try { return await chainPositions(rpc, chain, address); }
    catch (e) {
      const status = Number(e?.statusCode) || 502;
      if (status === 400 || e?.shareSpent) throw e;
      return { network: chain, chainId: WALLET_CHAINS[chain].chainId, state: status === 503 || status === 504 ? "timeout" : "error", reason: "the chain read did not complete", reads: rpc.counter.calls };
    }
  }));
  const read = chains.filter((c) => c.state === "ok");
  if (!read.length) {
    const noLane = chains.every((c) => c.state === "no-lane");
    throw Object.assign(new Error(noLane
      ? `wallet-positions has no RPC lane on this deployment for ${networks.join(", ")}`
      : "wallet-positions could not read any requested chain"), { statusCode: 503 });
  }
  const sum = (f) => usd(read.reduce((s, c) => s + (f(c) || 0), 0));
  return {
    address, networks,
    chains,
    totals: {
      walletTokensUsd: sum((c) => c.walletTokensUsd),
      aaveCollateralUsd: sum((c) => (c.aaveV3.state === "ok" ? c.aaveV3.collateralUsd : 0)),
      aaveDebtUsd: sum((c) => (c.aaveV3.state === "ok" ? c.aaveV3.debtUsd : 0)),
      compoundSuppliedUsd: sum((c) => (c.compoundV3.state === "ok" ? c.compoundV3.supplied.valueUsd : 0)),
      compoundBorrowedUsd: sum((c) => (c.compoundV3.state === "ok" ? c.compoundV3.borrowed.valueUsd : 0)),
      compoundCollateralUsd: sum((c) => (c.compoundV3.state === "ok" ? c.compoundV3.collateralUsd : 0)),
      uniswapV3Positions: read.reduce((s, c) => s + (c.uniswapV3.positions || 0), 0),
      unpricedRows: read.reduce((s, c) => s + c.unpricedRows, 0),
      basis: "Sums over the chains read; unpriced rows (unpriced Compound collateral included) and liquidity positions are not in the USD totals.",
    },
    chainsRead: read.length, chainsRequested: networks.length, complete: read.length === networks.length,
    method: POSITIONS_METHOD,
    reads: { rpcCalls: chains.reduce((s, c) => s + (c.reads || 0), 0), maxPerChain: POSITIONS_READS_PER_CHAIN },
    fetchedAt: new Date().toISOString(),
  };
}
