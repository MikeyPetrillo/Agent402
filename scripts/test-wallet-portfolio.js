// scripts/test-wallet-portfolio.js
// Offline suite for wallet-positions and wallet-pnl (src/tools/wallet-portfolio-kit.js,
// wallet-positions.js, wallet-pnl.js, wallet-evm-reads.js, wallet-evm-list.js).
// No network: the RPC is a model chain that decodes each Multicall3 batch and
// answers every inner call from a small state table, and answers eth_getLogs
// from a list of logs.
//
// Pins:
//   * the committed list matches the recorded chain answers (symbol, decimals,
//     lending pool provider, position manager factory, chain id);
//   * lanes: the keyed lane only when the key is set, the chain's official
//     endpoint only without it, never a PublicNode host;
//   * positions: balances, USD values from the pool with the most in-range
//     liquidity, an unpriced row null with its reason, Aave account data, LP
//     count, closed count and in-range flags, every read pinned to the head
//     block, the read count inside its bound; an unread chain is listed with
//     its state, never as empty; no chain read -> 503; bad input -> 400 first;
//   * pnl: average-cost realized and unrealized figures, execution prices from
//     a USDC leg, transfers out at average cost, an unpriced lot -> null PnL,
//     more out than tracked -> partial; the log walk splits a refused range,
//     retries a throttled one once, and states the window it covered when its
//     budget runs out; the read count inside PNL_READS_MAX;
//   * both tools are wallet-only, metered and never free tier, and their copy
//     carries no advice wording.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { encodeFunctionResult, decodeFunctionData, getAddress } from "viem";
import { WALLET_CHAINS, WALLET_CHAIN_NAMES, MULTICALL3 } from "../src/tools/wallet-evm-list.js";
import { ABI, walletRpcLanes, multicall, countingRpc } from "../src/tools/wallet-evm-reads.js";
import { walletPositions, POSITIONS_READS_PER_CHAIN } from "../src/tools/wallet-positions.js";
import { walletPnl, ledger, groupByTx, walkLogs, pnlMaxDays, pnlDefaultDays, PNL_LOG_RANGES_MAX, PNL_LOG_READS_MAX, PNL_LOG_READS_UNKEYED, PNL_LOG_CONCURRENCY, PNL_READS_MAX_UNKEYED, PNL_READS_MAX, PNL_NATIVE_RECEIPTS_MAX, TRANSFER_TOPIC, V3_SWAP_TOPIC, WRAP_DEPOSIT_TOPIC, WRAP_WITHDRAWAL_TOPIC } from "../src/tools/wallet-pnl.js";
import { hardCapShareStatus, _resetHardCaps } from "../src/upstream-hard-caps.js";
import { WALLET_PORTFOLIO_TOOLS } from "../src/tools/wallet-portfolio-kit.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { METERED_SLUGS } from "../src/metered-slugs.js";

let fail = 0, pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };
const near = (a, b, eps = 0.011) => typeof a === "number" && Math.abs(a - b) <= eps;
async function rejects(fn, status, m) {
  try { await fn(); ok(false, `${m} (resolved)`); } catch (e) { ok(Number(e?.statusCode) === status, `${m} (got ${e?.statusCode}: ${e?.message})`); }
}

// ---- the committed list against the recorded chain answers ----------------
const FIX = JSON.parse(readFileSync(new URL("./fixtures/wallet-evm-list-reads.json", import.meta.url), "utf8"));
for (const name of WALLET_CHAIN_NAMES) {
  const c = WALLET_CHAINS[name], rec = FIX[name];
  ok(rec && rec.chainId === c.chainId, `${name}: recorded chain id ${rec?.chainId} is the list's ${c.chainId}`);
  ok(c.tokens[0].address === c.usdc.address, `${name}: the first listed token is the chain's USDC`);
  for (const t of c.tokens) {
    const r = rec.tokens[t.address];
    ok(r && r.symbol === t.chainSymbol && r.decimals === t.decimals, `${name} ${t.symbol}: symbol() ${r?.symbol} and decimals() ${r?.decimals} match the list`);
    ok(getAddress(t.address).toLowerCase() === t.address, `${name} ${t.symbol}: address is a valid lowercase address`);
  }
  ok(/^0x[0-9a-f]{40}$/.test(rec.aaveAddressesProvider || ""), `${name}: the Aave v3 pool answered ADDRESSES_PROVIDER()`);
  ok(rec.positionManagerFactory === c.v3Factory, `${name}: the position manager's factory() is the listed factory`);
  ok(/^0x[0-9a-f]{40}$/.test(rec.wrappedNativeUsdcPool500 || "") && !/^0x0{40}$/.test(rec.wrappedNativeUsdcPool500), `${name}: the factory knows a wrapped-native/USDC pool`);
  // Compound v3: the listed market answered baseToken() with the listed base token, a listed 6-decimal token.
  ok(rec.comet === c.compoundV3.comet && rec.cometBaseToken === c.compoundV3.baseToken && rec.cometDecimals === 6, `${name}: the Compound v3 market ${c.compoundV3.comet} answered baseToken() ${rec.cometBaseToken}`);
  ok(c.tokens.some((t) => t.address === c.compoundV3.baseToken && t.decimals === 6), `${name}: the Compound v3 base token is a listed 6-decimal token`);
}

// ---- lanes ------------------------------------------------------------------
const KEY = { ALCHEMY_API_KEY: "k123" };
for (const name of WALLET_CHAIN_NAMES) {
  const keyed = walletRpcLanes(name, KEY);
  ok(keyed.length === 1 && /\.g\.alchemy\.com\/v2\/k123$/.test(keyed[0]), `${name}: with the key set, the keyed lane only`);
  const withPn = walletRpcLanes(name, { ...KEY, [`EVM_RPC_${WALLET_CHAINS[name].chainId}`]: "https://base-rpc.publicnode.com" });
  ok(!withPn.some((u) => /publicnode\.com/.test(u)), `${name}: a PublicNode override is never read`);
  ok(!walletRpcLanes(name, {}).some((u) => /publicnode\.com|alchemy/.test(u)), `${name}: no key -> neither PublicNode nor a keyed lane`);
}
ok(JSON.stringify(walletRpcLanes("base", {})) === JSON.stringify(["https://mainnet.base.org"]), "base without the key reads its official endpoint");
ok(JSON.stringify(walletRpcLanes("arbitrum", {})) === JSON.stringify(["https://arb1.arbitrum.io/rpc"]), "arbitrum without the key reads its official endpoint");
ok(walletRpcLanes("ethereum", {}).length === 0 && walletRpcLanes("optimism", {}).length === 0 && walletRpcLanes("polygon", {}).length === 0, "ethereum, optimism, polygon have no keyless lane");
ok(countingRpc("ethereum", { env: {} }) === null, "a chain with no lane has no rpc");

// ---- the model chain ----------------------------------------------------------
const ALL_ABI = [...ABI.multicall, ...ABI.erc20, ...ABI.factory, ...ABI.pool, ...ABI.aave, ...ABI.npm.filter((f) => f.name !== "balanceOf"), ...ABI.comet.filter((f) => f.name !== "balanceOf")];
const isqrt = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
/** sqrtPriceX96 for `price` (quote per base, whole units) with base as token0 or token1. */
function sqrtFor(price, baseDec, quoteDec, baseIsToken0) {
  const scale = 10n ** 18n;
  const p = BigInt(Math.round(price * 1e6)) * scale / 1_000_000n; // price x 1e18
  // raw ratio token1/token0
  const num = baseIsToken0 ? p * 10n ** BigInt(quoteDec) : scale * 10n ** BigInt(baseDec);
  const den = baseIsToken0 ? scale * 10n ** BigInt(baseDec) : p * 10n ** BigInt(quoteDec);
  return isqrt((num << 192n) / den);
}
const ME = "0x1111111111111111111111111111111111111111";
const B = WALLET_CHAINS.base;
const WETH = "0x4200000000000000000000000000000000000006";
const CBBTC = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
const AERO = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
const POOL_A = "0x00000000000000000000000000000000000000a1"; // WETH/USDC 500, deep
const POOL_B = "0x00000000000000000000000000000000000000b2"; // WETH/USDC 100, thin, off price (read first)
const POOL_C = "0x00000000000000000000000000000000000000c3"; // cbBTC/USDC 500
const LP_POOL = "0x00000000000000000000000000000000000000d4";
const HEAD = 1_000_000;

/** state(blockNumber) -> { balances, native, pools: { addr: { sqrt, tick, liq } }, getPool, aave, lps } */
function modelChain({ state, logs = [], seen = [], logError = null, failChain = false, receipts = {} }) {
  return async (network, method, params) => {
    seen.push({ method, params });
    if (failChain) throw Object.assign(new Error("RPC upstream unavailable"), { statusCode: 502 });
    if (method === "eth_blockNumber") return "0x" + HEAD.toString(16);
    if (method === "eth_getLogs") {
      const f = params[0];
      const lo = Number.parseInt(f.fromBlock, 16), hi = Number.parseInt(f.toBlock, 16);
      if (logError) { const e = logError(lo, hi); if (e) throw e; }
      return logs.filter((l) => {
        const b = Number.parseInt(l.blockNumber, 16);
        if (b < lo || b > hi) return false;
        if (f.address && !f.address.includes(l.address)) return false;
        return f.topics.every((t, i) => t == null || t === l.topics[i]);
      });
    }
    if (method === "eth_getTransactionReceipt") return receipts[params[0]] ?? null;
    if (method !== "eth_call") throw new Error(`unexpected ${method}`);
    const [{ to, data }, tag] = params;
    if (to !== MULTICALL3) throw new Error("only multicall reads expected");
    const block = Number.parseInt(tag, 16);
    const s = state(block);
    const { args } = decodeFunctionData({ abi: ABI.multicall, data });
    const out = args[0].map(({ target, callData }) => {
      const t = target.toLowerCase();
      let fn, a;
      try { ({ functionName: fn, args: a } = decodeFunctionData({ abi: [...ALL_ABI, ...ABI.npm], data: callData })); } catch { return { success: false, returnData: "0x" }; }
      const enc = (abi, name, result) => ({ success: true, returnData: encodeFunctionResult({ abi, functionName: name, result }) });
      if (fn === "getCurrentBlockTimestamp") return enc(ABI.multicall, fn, BigInt(1_700_000_000 + block));
      if (fn === "getEthBalance") return enc(ABI.multicall, fn, s.native ?? 0n);
      if (fn === "balanceOf" && t === B.v3PositionManager) return enc(ABI.npm, fn, BigInt(s.lps?.length || 0));
      if (fn === "balanceOf" && t === B.compoundV3.comet) return s.comet === "fail" ? { success: false, returnData: "0x" } : enc(ABI.comet, fn, s.comet?.supply ?? 0n);
      if (fn === "borrowBalanceOf") return s.comet === "fail" ? { success: false, returnData: "0x" } : enc(ABI.comet, fn, s.comet?.borrow ?? 0n);
      if (fn === "collateralBalanceOf") return enc(ABI.comet, fn, s.comet?.collateral?.[a[1].toLowerCase()] ?? 0n);
      if (fn === "balanceOf") return s.balances?.[t] === "fail" ? { success: false, returnData: "0x" } : enc(ABI.erc20, fn, s.balances?.[t] ?? 0n);
      if (fn === "getPool") {
        const k = `${a[0].toLowerCase()}|${a[1].toLowerCase()}|${a[2]}`;
        const k2 = `${a[1].toLowerCase()}|${a[0].toLowerCase()}|${a[2]}`;
        return enc(ABI.factory, fn, s.getPool?.[k] || s.getPool?.[k2] || "0x0000000000000000000000000000000000000000");
      }
      if (fn === "slot0") { const p = s.pools?.[t]; return p ? enc(ABI.pool, fn, [p.sqrt, p.tick ?? 0, 0, 0, 0, 0, true]) : { success: false, returnData: "0x" }; }
      if (fn === "liquidity") { const p = s.pools?.[t]; return p ? enc(ABI.pool, fn, p.liq) : { success: false, returnData: "0x" }; }
      if (fn === "getUserAccountData") return s.aave ? enc(ABI.aave, fn, s.aave) : { success: false, returnData: "0x" };
      if (fn === "tokenOfOwnerByIndex") return enc(ABI.npm, fn, s.lps[Number(a[1])].id);
      if (fn === "positions") { const p = s.lps.find((x) => x.id === a[0]); return enc(ABI.npm, fn, [0n, "0x0000000000000000000000000000000000000000", p.t0, p.t1, p.fee, p.lo, p.hi, p.liq, 0n, 0n, 0n, 0n]); }
      return { success: false, returnData: "0x" };
    });
    return encodeFunctionResult({ abi: ABI.multicall, functionName: "aggregate3", result: out });
  };
}

const E18 = 10n ** 18n;
const basePrices = (wethPrice) => ({
  [POOL_A]: { sqrt: sqrtFor(wethPrice, 18, 6, true), liq: 10n ** 20n },
  [POOL_B]: { sqrt: sqrtFor(wethPrice * 0.5, 18, 6, true), liq: 10n ** 15n },
  [POOL_C]: { sqrt: sqrtFor(60_000, 8, 6, CBBTC < B.usdc.address), liq: 10n ** 12n },
  [LP_POOL]: { sqrt: 1n << 96n, tick: 100, liq: 1n },
});
const GETPOOL = {
  [`${WETH}|${B.usdc.address}|500`]: POOL_A, [`${WETH}|${B.usdc.address}|100`]: POOL_B,
  [`${CBBTC}|${B.usdc.address}|500`]: POOL_C,
  [`${AERO}|${WETH}|3000`]: LP_POOL,
};

// ---- multicall round trip --------------------------------------------------------
{
  const rpc = countingRpc("base", { env: KEY, jsonRpc: modelChain({ state: () => ({ balances: { [B.usdc.address]: 5n } }) }) });
  const r = await multicall(rpc, [
    { target: B.usdc.address, abi: ABI.erc20, fn: "balanceOf", args: [ME] },
    { target: "0x00000000000000000000000000000000000000ff", abi: ABI.pool, fn: "slot0", args: [] },
  ], "0x1");
  ok(r[0].ok && r[0].value === 5n && r[1].ok === false, "multicall decodes each result and marks a failed call");
  ok(rpc.counter.calls === 1, "a multicall is one read");
}

// ---- wallet-positions -------------------------------------------------------
{
  const seen = [];
  const state = () => ({
    native: 2n * E18,
    balances: { [B.usdc.address]: 1_500_000n, [WETH]: E18 / 2n, [CBBTC]: 100_000n, [AERO]: 10n * E18, "0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452": "fail" },
    pools: basePrices(2000), getPool: GETPOOL,
    aave: [12345_00000000n, 50_00000000n, 10_00000000n, 8250n, 8000n, 2n * E18 + E18 / 2n],
    comet: { supply: 2_000_000n, borrow: 500_000n, collateral: { [WETH]: E18, [AERO]: 3n * E18 } },
    lps: [
      { id: 7n, t0: AERO, t1: WETH, fee: 3000, lo: 0, hi: 200, liq: 5n },
      { id: 8n, t0: AERO, t1: WETH, fee: 3000, lo: 200, hi: 400, liq: 5n },
      { id: 9n, t0: AERO, t1: WETH, fee: 3000, lo: 0, hi: 200, liq: 0n },
      { id: 10n, t0: AERO, t1: WETH, fee: 3000, lo: 0, hi: 100, liq: 5n }, // tick 100 is the upper bound: outside
    ],
  });
  const jsonRpc = modelChain({ state, seen });
  const r = await walletPositions(ME, ["base", "ethereum"], { env: { ALCHEMY_API_KEY: "" }, jsonRpc });
  const base = r.chains.find((c) => c.network === "base");
  const eth = r.chains.find((c) => c.network === "ethereum");
  ok(eth.state === "no-lane" && /no RPC lane/.test(eth.reason), "a chain with no lane is listed with its state, not as empty");
  ok(r.complete === false && r.chainsRead === 1 && r.chainsRequested === 2, "the answer says one of two chains was read");
  ok(base.state === "ok" && base.block === HEAD, "base read at the head block");
  ok(base.native.amount === "2" && near(base.native.priceUsd, 2000, 0.01) && near(base.native.valueUsd, 4000), "native coin valued at the wrapped coin's pool price");
  ok(base.native.pricePool === POOL_A, "the pool with the most in-range liquidity prices it, not the off-price thin one");
  const row = (sym) => base.tokens.find((t) => t.symbol === sym);
  ok(row("USDC").amount === "1.5" && row("USDC").valueUsd === 1.5 && row("USDC").priceUsd === 1, "USDC is the quote unit");
  ok(near(row("WETH").valueUsd, 1000), "WETH valued from the pool");
  ok(near(row("cbBTC").priceUsd, 60_000, 1) && near(row("cbBTC").valueUsd, 60), "cbBTC valued from its own pool");
  ok(row("AERO").priceUsd === null && row("AERO").valueUsd === null && /no Uniswap v3 USDC pool/.test(row("AERO").priceReason), "a token with no pool is null with the reason");
  ok(base.unpricedRows === 1, "unpriced rows are counted");
  ok(JSON.stringify(base.tokensUnread) === JSON.stringify(["wstETH"]), "a balance read that failed is named, never read as zero");
  ok(base.aaveV3.collateralUsd === 12345 && base.aaveV3.debtUsd === 50 && base.aaveV3.availableBorrowsUsd === 10 && base.aaveV3.healthFactor === 2.5 && base.aaveV3.ltvBps === 8000, "Aave account data decoded in USD and bps");
  const cv = base.compoundV3;
  ok(cv.state === "ok" && cv.comet === B.compoundV3.comet && cv.baseToken === "USDC" && cv.hasPosition === true, "Compound v3 market read on the same multicall");
  ok(cv.supplied.amount === "2" && cv.supplied.valueUsd === 2 && cv.borrowed.amount === "0.5" && cv.borrowed.valueUsd === 0.5, "Compound v3 base supplied and borrowed, valued in USDC");
  const wethCol = cv.collateral.find((x) => x.symbol === "WETH"), aeroCol = cv.collateral.find((x) => x.symbol === "AERO");
  ok(wethCol && wethCol.amount === "1" && near(wethCol.valueUsd, 2000), "Compound v3 collateral valued from the same pool price as the wallet's WETH");
  ok(aeroCol && aeroCol.valueUsd === null && JSON.stringify(cv.unpricedCollateral) === JSON.stringify(["AERO"]) && near(cv.collateralUsd, 2000), "an unpriced collateral token is named and left out of the collateral sum");
  ok(cv.collateralChecked === B.tokens.length - 1, "every listed token but the base is checked as collateral");
  ok(near(r.totals.compoundSuppliedUsd, 2) && near(r.totals.compoundBorrowedUsd, 0.5) && near(r.totals.compoundCollateralUsd, 2000), "totals carry the Compound v3 sums");
  // Collateral the wallet does not also hold is still priced (its pool is read for the collateral alone).
  const r5 = await walletPositions(ME, ["base"], { env: {}, jsonRpc: modelChain({ state: () => ({ pools: basePrices(2000), getPool: GETPOOL, comet: { borrow: 1_000_000n, collateral: { [WETH]: E18 } } }) }) });
  const onlyCol = r5.chains[0].compoundV3;
  ok(r5.chains[0].tokens.length === 0 && near(onlyCol.collateral[0]?.valueUsd, 2000) && onlyCol.borrowed.valueUsd === 1, "collateral held only in the market is priced from its own pool read");
  const r4 = await walletPositions(ME, ["base"], { env: {}, jsonRpc: modelChain({ state: () => ({ ...state(), comet: "fail" }) }) });
  ok(r4.chains[0].compoundV3.state === "unread" && /did not answer/.test(r4.chains[0].compoundV3.reason) && r4.totals.compoundSuppliedUsd === 0, "a market that does not answer is unread with the reason, never read as an empty position");
  const u = base.uniswapV3;
  ok(u.positions === 4 && u.open === 3 && u.closed === 1 && u.inRange === 1 && u.outOfRange === 2, "LP count, closed, in range and out of range");
  ok(u.items.find((p) => p.tokenId === "7").inRange === true && u.items.find((p) => p.tokenId === "8").inRange === false && u.items.find((p) => p.tokenId === "9").inRange === null && u.items.find((p) => p.tokenId === "10").inRange === false, "in-range flag per position from the pool's tick");
  ok(u.valueUsd === null && u.complete === true, "LP value is null; the list is complete");
  ok(near(base.walletTokensUsd, 4000 + 1.5 + 1000 + 60), "chain total sums the priced rows only");
  const calls = seen.filter((s) => s.method === "eth_call");
  ok(calls.every((s) => s.params[1] === "0x" + HEAD.toString(16)), "every eth_call is pinned to the head block");
  ok(base.reads === seen.length && base.reads <= POSITIONS_READS_PER_CHAIN, `reads per chain ${base.reads} <= ${POSITIONS_READS_PER_CHAIN}`);
  ok(r.reads.rpcCalls === base.reads, "the answer states its read count");
  // no debt: health factor null with the reason
  const r2 = await walletPositions(ME, ["base"], { env: {}, jsonRpc: modelChain({ state: () => ({ aave: [0n, 0n, 0n, 0n, 0n, (1n << 256n) - 1n] }) }) });
  ok(r2.chains[0].aaveV3.healthFactor === null && r2.chains[0].aaveV3.healthFactorReason === "no debt" && r2.chains[0].tokens.length === 0, "no debt -> health factor null; an empty wallet has no rows");
  // a failing chain beside a good one
  const bad = modelChain({ state, failChain: true });
  const good = modelChain({ state });
  const r3 = await walletPositions(ME, ["base", "arbitrum"], { env: {}, jsonRpc: (n, m, p, o) => (n.name === "arbitrum" ? bad(n, m, p, o) : good(n, m, p, o)) });
  ok(r3.chains.find((c) => c.network === "arbitrum").state === "error" && r3.complete === false, "a chain whose read fails is listed as error");
  await rejects(() => walletPositions(ME, ["base"], { env: {}, jsonRpc: bad }), 503, "no chain read -> 503 (never charged)");
  await rejects(() => walletPositions(ME, ["ethereum"], { env: {} }), 503, "no lane anywhere -> 503");
}

// ---- tool input checks (before any read) ------------------------------------------
{
  const tool = (s) => WALLET_PORTFOLIO_TOOLS.find((t) => t.slug === s);
  await rejects(() => tool("wallet-positions").handler({ address: "0x12" }), 400, "wallet-positions: bad address -> 400");
  await rejects(() => tool("wallet-positions").handler({ address: ME, networks: ["dogechain"] }), 400, "wallet-positions: bad network -> 400");
  await rejects(() => tool("wallet-positions").handler({ address: ME, networks: [...WALLET_CHAIN_NAMES, "base"] }), 400, "wallet-positions: too many networks -> 400");
  await rejects(() => tool("wallet-pnl").handler({ address: ME, days: 31 }), 400, "wallet-pnl: days over the max -> 400");
  await rejects(() => tool("wallet-pnl").handler({ address: ME, days: 0 }), 400, "wallet-pnl: days 0 -> 400");
  await rejects(() => tool("wallet-pnl").handler({ address: ME, network: "solana" }), 400, "wallet-pnl: bad network -> 400");
}

// ---- the ledger (pure) ---------------------------------------------------------------
const pad = (a) => "0x" + a.slice(2).padStart(64, "0");
const usdc = B.usdc.address;
const tx = (id, block, deltas) => ({ tx: id, block, first: 0, deltas: new Map(deltas) });
{
  const closing = new Map([[WETH, { priceUsd: 2200 }], [CBBTC, { priceUsd: 60_000 }]]);
  const txs = [
    tx("0xa", 10, [[usdc, -3000n * 10n ** 6n], [WETH, E18]]),     // buy 1 WETH for 3000 USDC
    tx("0xb", 20, [[WETH, -E18], [usdc, 2500n * 10n ** 6n]]),      // sell 1 WETH for 2500 USDC
    tx("0xc", 30, [[WETH, -(E18 / 2n)]]),                          // transfer 0.5 out
  ];
  const { rows, trades } = ledger("base", txs, {
    opening: new Map([[WETH, 2n * E18]]), openingPrices: new Map([[WETH, { priceUsd: 1500 }]]),
    closingPrices: closing, balancesNow: new Map([[WETH, E18 + E18 / 2n]]), priceAt: () => null, swapTxs: new Set(["0xa"]),
  });
  const w = rows.find((r) => r.symbol === "WETH");
  // opening 2 @1500 (cost 3000); buy 1 @3000 -> qty 3 cost 6000 avg 2000;
  // sell 1 @2500 -> realized 500, qty 2 cost 4000; transfer 0.5 out at avg -> qty 1.5 cost 3000.
  ok(near(w.realizedUsd, 500), `realized = sold x (price - average cost): ${w.realizedUsd}`);
  ok(near(w.costBasisUsd, 3000) && near(w.averageCostUsd, 2000) && w.closingAmount === 1.5, "a transfer out leaves at average cost");
  ok(near(w.unrealizedUsd, 1.5 * 2200 - 3000), `unrealized = closing x head price - remaining cost: ${w.unrealizedUsd}`);
  ok(w.reconciled === true && w.pnlState === "ok", "tracked amount reconciles with the head balance");
  ok(w.acquiredAmount === 1 && w.disposedAmount === 1 && w.transferredOutAmount === 0.5, "trade and transfer amounts are kept apart");
  ok(trades.length === 2 && trades[0].priceBasis === "execution" && trades[0].venue === "uniswap-v3-pool" && trades[1].venue === null, "trades carry their price basis and venue");
  // an unpriced lot -> null PnL with the reason
  const r2 = ledger("base", [tx("0xd", 10, [[CBBTC, 100_000n]])], { opening: new Map(), openingPrices: new Map(), closingPrices: closing, balancesNow: new Map([[CBBTC, 100_000n]]), priceAt: () => null });
  const c = r2.rows[0];
  ok(c.pnlState === "incomplete" && c.realizedUsd === null && c.unrealizedUsd === null && /no price/.test(c.reason), "an unpriced lot -> null PnL with the reason");
  // a transfer in priced at its block
  const r3 = ledger("base", [tx("0xd", 10, [[CBBTC, 100_000n]])], { opening: new Map(), openingPrices: new Map(), closingPrices: closing, balancesNow: new Map([[CBBTC, 100_000n]]), priceAt: () => 50_000 });
  ok(near(r3.rows[0].unrealizedUsd, 10) && r3.rows[0].pnlState === "ok", "a transfer in is an acquisition at the pool price at its block");
  // more out than tracked -> partial, realized on the tracked part
  const r4 = ledger("base", [tx("0xe", 10, [[WETH, -2n * E18], [usdc, 4000n * 10n ** 6n]])], {
    opening: new Map([[WETH, E18]]), openingPrices: new Map([[WETH, { priceUsd: 1000 }]]), closingPrices: closing, balancesNow: new Map([[WETH, 0n]]), priceAt: () => null,
  });
  ok(r4.rows[0].pnlState === "partial" && near(r4.rows[0].realizedUsd, 1000) && r4.rows[0].untrackedOutAmount === 1, "more out than tracked -> partial; realized covers the tracked amount");
  // a trade with no USDC leg uses the pool price at its block
  const r5 = ledger("base", [tx("0xf", 10, [[WETH, -E18], [CBBTC, 5_000_000n]])], {
    opening: new Map([[WETH, E18]]), openingPrices: new Map([[WETH, { priceUsd: 1000 }]]), closingPrices: closing, balancesNow: new Map([[CBBTC, 5_000_000n]]),
    priceAt: (g, t) => (t === WETH ? 3000 : 60_000),
  });
  ok(near(r5.rows.find((r) => r.symbol === "WETH").realizedUsd, 2000) && r5.trades[0].priceBasis === "pool", "a trade with no USDC leg is priced from the pool at its block");
  // groupByTx: a self-transfer nets to nothing
  const g = groupByTx([{ block: 1, logIndex: 0, tx: "0x1", token: WETH, from: ME, to: ME, value: 5n }], ME);
  ok(g.length === 0, "a self-transfer nets to nothing");
}

// ---- the log walk ------------------------------------------------------------------
const tlog = (block, token, from, to, value, txh, i = 0) => ({ blockNumber: "0x" + block.toString(16), logIndex: "0x" + i.toString(16), transactionHash: txh, address: token, topics: [TRANSFER_TOPIC, pad(from), pad(to)], data: "0x" + value.toString(16) });
{
  const logs = [tlog(HEAD - 5, WETH, "0x2222222222222222222222222222222222222222", ME, E18, "0xaa")];
  // A lane that refuses ranges over 1,000 blocks: the walk splits.
  const refuse = (lo, hi) => (hi - lo + 1 > 1000 ? Object.assign(new Error("RPC upstream unavailable for base (provider refused: block range greater than 1000 max)"), { statusCode: 502 }) : null);
  const rpc = countingRpc("base", { env: KEY, jsonRpc: modelChain({ state: () => ({}), logs, logError: refuse }) });
  const w = await walkLogs(rpc, "base", ME, HEAD - 3999, HEAD, { maxReads: 30 });
  ok(w.transfers.length === 1 && w.coveredFrom === HEAD - 3999 && w.stopReason === null, `a refused range is split until it is read (ranges ${w.ranges})`);
  const rpc2 = countingRpc("base", { env: KEY, jsonRpc: modelChain({ state: () => ({}), logs, logError: refuse }) });
  const w2 = await walkLogs(rpc2, "base", ME, HEAD - 99_999, HEAD, { maxReads: 12 });
  ok(w2.coveredFrom > HEAD - 99_999 && w2.stopReason === "log read budget spent" && rpc2.counter.calls <= 12, `the budget ends the walk and the covered window says so (from ${w2.coveredFrom})`);
  // THE RANGE BOUND (src/evm-log-ranges.js): no range of the walk covers more
  // than 10,000 blocks, on a lane that would take any width.
  {
    const seenB = [];
    const rpcB = countingRpc("base", { env: KEY, jsonRpc: modelChain({ state: () => ({}), logs, seen: seenB }) });
    const wB = await walkLogs(rpcB, "base", ME, HEAD - 24_999, HEAD, { maxReads: 30 });
    const rangesB = [...new Set(seenB.filter((c) => c.method === "eth_getLogs").map((c) => `${Number.parseInt(c.params[0].fromBlock, 16)}-${Number.parseInt(c.params[0].toBlock, 16)}`))].map((s) => s.split("-").map(Number));
    ok(wB.ranges === 3 && rangesB.length === 3 && rangesB.every(([a, b]) => b - a + 1 <= 10_000) && rangesB[0][1] === HEAD && rangesB[2][0] === HEAD - 24_999 && rangesB.every(([, b], i) => i === 0 || b === rangesB[i - 1][0] - 1), `a 25,000-block window is three ranges of at most 10,000 blocks, newest first, no gap and no overlap (${JSON.stringify(rangesB)})`);
    ok(wB.coveredFrom === HEAD - 24_999 && wB.stopReason === null && wB.transfers.length === 1 && rpcB.counter.calls === 9, `...read whole in nine log reads (${rpcB.counter.calls})`);
    const seenC = [];
    const rpcC = countingRpc("base", { env: KEY, jsonRpc: modelChain({ state: () => ({}), logs, seen: seenC }) });
    const wC = await walkLogs(rpcC, "base", ME, HEAD - 24_999, HEAD, { maxReads: 6 });
    ok(wC.ranges === 2 && wC.stopReason === "log read budget spent" && wC.coveredFrom === HEAD - 19_999 && rpcC.counter.calls === 6 && seenC.every((c) => c.method !== "eth_getLogs" || Number.parseInt(c.params[0].toBlock, 16) - Number.parseInt(c.params[0].fromBlock, 16) + 1 <= 10_000), `a budget of six reads covers two ranges and says where the covered window starts (block ${wC.coveredFrom}, ${wC.stopReason})`);
  }
  // a throttled range is tried once more, then read
  let throttled = 0;
  const rpc3 = countingRpc("base", { env: KEY, jsonRpc: modelChain({ state: () => ({}), logs, logError: () => (throttled++ < 1 ? Object.assign(new Error("provider refused: over rate limit"), { statusCode: 502 }) : null) }) });
  const w3 = await walkLogs(rpc3, "base", ME, HEAD - 99, HEAD);
  ok(w3.ranges === 1 && w3.transfers.length === 1, "a throttled range is read on its one retry");
  const rpc4 = countingRpc("base", { env: KEY, jsonRpc: modelChain({ state: () => ({}), logs, logError: () => Object.assign(new Error("provider refused: over rate limit"), { statusCode: 502 }) }) });
  const w4 = await walkLogs(rpc4, "base", ME, HEAD - 99, HEAD);
  ok(w4.ranges === 0 && w4.stopReason === "a log read did not complete" && rpc4.counter.calls === 6, "a lane that keeps failing is tried twice, then the walk stops");
  // logs outside the list are ignored even if a lane returns them
  const stray = [tlog(HEAD - 1, "0x9999999999999999999999999999999999999999", ME, ME, 1n, "0xbb")];
  const rpc5 = countingRpc("base", { env: KEY, jsonRpc: async (n, m, p) => (m === "eth_getLogs" ? stray : "0x0") });
  ok((await walkLogs(rpc5, "base", ME, HEAD - 9, HEAD)).transfers.length === 0, "a log from an unlisted contract is not counted");
}

// ---- the whole requested window, on the keyed lane and on another ----------------------
{
  // 7 days of Base at 2 s is 302,400 blocks: 31 ranges of at most 10,000 blocks, 93 log reads.
  const OLD = HEAD - 300_000;
  const logs = [
    tlog(OLD, usdc, ME, "0x3333333333333333333333333333333333333333", 3000n * 10n ** 6n, "0xoldbuy", 1),
    tlog(OLD, WETH, "0x3333333333333333333333333333333333333333", ME, E18, "0xoldbuy", 2),
  ];
  const state = (block) => ({ balances: block >= OLD ? { [WETH]: 2n * E18 } : { [WETH]: E18 }, pools: basePrices(block >= HEAD ? 2500 : 2000), getPool: GETPOOL });
  const seen = [];
  let inFlight = 0, most = 0;
  const inner = modelChain({ state, logs, seen });
  const timed = async (n, m, p) => { if (m !== "eth_getLogs") return inner(n, m, p); inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 2)); try { return await inner(n, m, p); } finally { inFlight--; } };
  const r = await walletPnl(ME, "base", 7, { env: KEY, jsonRpc: timed });
  const logCalls = seen.filter((x) => x.method === "eth_getLogs");
  const spans = [...new Set(logCalls.map((x) => `${Number.parseInt(x.params[0].fromBlock, 16)}-${Number.parseInt(x.params[0].toBlock, 16)}`))].map((x) => x.split("-").map(Number)).sort((a, b) => b[1] - a[1]);
  ok(r.window.coversRequested === true && r.window.fromBlock === HEAD - 302_400 + 1 && r.window.logRangesRead === 31 && r.window.stopReason === undefined, `a 7-day Base window (302,400 blocks) is covered whole: ${r.window.logRangesRead} log ranges, from block ${r.window.fromBlock}`);
  ok(logCalls.length === 93 && spans.length === 31 && spans.every(([a, b]) => b - a + 1 <= 10_000) && spans[0][1] === HEAD && spans.at(-1)[0] === HEAD - 302_400 + 1 && spans.every(([, b], i) => i === 0 || b === spans[i - 1][0] - 1), "...in 93 log reads over 31 ranges of at most 10,000 blocks, from the head back, no gap and no overlap");
  ok(most > 3 && most <= 3 * PNL_LOG_CONCURRENCY, `at most ${PNL_LOG_CONCURRENCY} ranges (three reads each) are in flight at once (most ${most})`);
  ok(r.trades.length === 1 && r.tokens.find((t) => t.symbol === "WETH").acquiredAmount === 1 && r.reads.max === PNL_READS_MAX && r.reads.rpcCalls <= PNL_READS_MAX, "a trade 300,000 blocks back is in the answer (the old budget stopped 60,000 blocks back), inside the read bound");
  ok(PNL_LOG_READS_MAX === 3 * PNL_LOG_RANGES_MAX && PNL_READS_MAX === PNL_LOG_READS_MAX + 18, `the log budget is ${PNL_LOG_RANGES_MAX} ranges (${PNL_LOG_READS_MAX} reads)`);
  // The days a call may ask for are the days that budget covers at the chain's block time.
  const caps = Object.fromEntries(WALLET_CHAIN_NAMES.map((n) => [n, pnlMaxDays(n, KEY)]));
  ok(caps.base === 11 && caps.ethereum === 30 && caps.arbitrum === 1 && caps.optimism === 11 && caps.polygon === 11, `with the keyed lane: ${JSON.stringify(caps)} days`);
  ok(pnlDefaultDays("base", KEY) === 7 && pnlDefaultDays("arbitrum", KEY) === 1 && WALLET_CHAIN_NAMES.every((n) => pnlMaxDays(n, {}) === 30 && pnlDefaultDays(n, {}) === 7), "the default is 7 days, or the chain's maximum where that is smaller; a deployment without the keyed lane keeps 1-30 days on every chain");
  for (const n of WALLET_CHAIN_NAMES) {
    const blocks = Math.ceil((pnlMaxDays(n, KEY) * 86_400_000) / (n === "ethereum" ? 12_000 : (await import("../src/chain-block-time.js")).blockMs(n)));
    ok(Math.ceil(blocks / 10_000) <= PNL_LOG_RANGES_MAX || pnlMaxDays(n, KEY) === 1, `${n}: its maximum window (${pnlMaxDays(n, KEY)} days, ${blocks} blocks) fits the range budget, or is the one-day floor`);
  }
  const tool = WALLET_PORTFOLIO_TOOLS.find((t) => t.slug === "wallet-pnl");
  const hadKey = process.env.ALCHEMY_API_KEY;
  process.env.ALCHEMY_API_KEY = "k123";
  try {
    let err = null;
    try { tool.validateInput({ address: ME, network: "base", days: 12 }); } catch (e) { err = e; }
    ok(err?.statusCode === 400 && /at most 11 on base/.test(err.message) && /1 to 11 days/.test(err.message), `a window longer than the chain's maximum is a 400 at the input check, before payment (${err?.message})`);
    ok(tool.validateInput({ address: ME, network: "base", days: 11 }).days === 11 && tool.validateInput({ address: ME, network: "arbitrum" }).days === 1 && tool.validateInput({ address: ME }).days === 7, "the maximum itself is accepted, and a call without days gets the chain's default");
  } finally { if (hadKey === undefined) delete process.env.ALCHEMY_API_KEY; else process.env.ALCHEMY_API_KEY = hadKey; }
  const daysText = tool.discovery.inputSchema.properties.days.description;
  ok(/fewer on a network with fast blocks/.test(daysText) && new RegExp(`${PNL_LOG_RANGES_MAX} log ranges of 10,000 blocks`).test(daysText) && /refused with a 400 before payment/.test(daysText) && /fewer on a network with fast blocks/.test(tool.description), "the input schema and the listing say the window is held to the range budget on fast chains");

  // A lane that is not the keyed one keeps the walk it had: the whole window first, 18 log reads at most.
  const seenU = [];
  const noKey = { EVM_RPC_8453: "https://base.rpc.example" };
  const u = await walletPnl(ME, "base", 7, { env: noKey, jsonRpc: modelChain({ state, logs, seen: seenU }) });
  const uLogs = seenU.filter((x) => x.method === "eth_getLogs");
  ok(uLogs.length === 3 && uLogs.every((x) => Number.parseInt(x.params[0].toBlock, 16) - Number.parseInt(x.params[0].fromBlock, 16) + 1 === 302_400) && u.window.coversRequested === true && u.reads.max === PNL_READS_MAX_UNKEYED && PNL_LOG_READS_UNKEYED === 18, "without the keyed lane the 7-day window is asked for in one range, as before, under the 18-read budget");
}

// ---- wallet-pnl end to end on the model chain ----------------------------------------
{
  const BUY = HEAD - 500, SEND = HEAD - 200;
  const logs = [
    tlog(BUY, usdc, ME, "0x3333333333333333333333333333333333333333", 3000n * 10n ** 6n, "0xbuy", 1),
    tlog(BUY, WETH, "0x3333333333333333333333333333333333333333", ME, E18, "0xbuy", 2),
    { blockNumber: "0x" + BUY.toString(16), logIndex: "0x3", transactionHash: "0xbuy", address: "0x3333333333333333333333333333333333333333", topics: [V3_SWAP_TOPIC, pad("0x4444444444444444444444444444444444444444"), pad(ME)], data: "0x" },
    tlog(SEND, CBBTC, "0x5555555555555555555555555555555555555555", ME, 100_000n, "0xgift", 1),
  ];
  const seen = [];
  const state = (block) => ({
    balances: block >= SEND ? { [WETH]: 2n * E18, [CBBTC]: 100_000n } : block >= BUY ? { [WETH]: 2n * E18 } : { [WETH]: E18 },
    pools: basePrices(block >= HEAD ? 2500 : 2000), getPool: GETPOOL,
  });
  const r = await walletPnl(ME, "base", 1, { env: KEY, jsonRpc: modelChain({ state, logs, seen }) });
  const w = r.tokens.find((t) => t.symbol === "WETH"), c = r.tokens.find((t) => t.symbol === "cbBTC");
  ok(r.window.coversRequested === true && r.window.toBlock === HEAD && r.window.fromTime && r.window.toTime, "the window covers what was asked and names its times");
  ok(w.openingAmount === 1 && w.openingPriceUsd === 2000 && w.acquiredAmount === 1, "opening balance costed at the pool price at the block before the window");
  ok(near(w.unrealizedUsd, 2 * 2500 - (2000 + 3000)) && w.realizedUsd === 0 && w.reconciled === true, `WETH unrealized from average cost: ${w.unrealizedUsd}`);
  ok(c.transferredInAmount === 0.001 && near(c.unrealizedUsd, 0) && c.pnlState === "ok", "a transfer in priced at its own block");
  ok(r.trades.length === 1 && r.trades[0].venue === "uniswap-v3-pool" && r.trades[0].priceBasis === "execution", "the buy is a trade at its execution price, matched to its Swap event");
  ok(r.reads.rpcCalls === seen.length && seen.length <= PNL_READS_MAX, `reads ${seen.length} <= ${PNL_READS_MAX}`);
  const opening = seen.find((s) => s.method === "eth_call" && s.params[1] === "0x" + (r.window.fromBlock - 1).toString(16));
  ok(Boolean(opening), "the opening snapshot is read at the block before the covered window");
  ok(r.skipped.priceBlocksSkipped === 0 && r.skipped.openingRead === true, "nothing skipped in this window");
  // no log range read at all -> 503 (never charged)
  await rejects(() => walletPnl(ME, "base", 1, { env: KEY, jsonRpc: modelChain({ state, logs, logError: () => Object.assign(new Error("refused"), { statusCode: 400 }) }) }), 503, "no log range read -> 503");
  await rejects(() => walletPnl(ME, "ethereum", 1, { env: {} }), 503, "no lane -> 503");
}

// ---- native coin legs (model chain) ------------------------------------------------
{
  const OTHER = "0x6666666666666666666666666666666666666666";
  const wrapLog = (topic, wad) => ({ address: WETH, topics: [topic, pad(OTHER)], data: "0x" + wad.toString(16) });
  const BUYB = HEAD - 400, SELLB = HEAD - 100;
  const logs = [
    tlog(BUYB, CBBTC, OTHER, ME, 1_000_000n, "0xethbuy", 1),     // 0.01 cbBTC in, paid in ETH
    tlog(SELLB, CBBTC, ME, OTHER, 1_000_000n, "0xethsell", 1),   // 0.01 cbBTC out, settled in ETH
  ];
  const receipts = {
    "0xethbuy": { status: "0x1", from: ME, logs: [wrapLog(WRAP_DEPOSIT_TOPIC, 3n * E18 / 10n)] },       // 0.3 ETH wrapped
    "0xethsell": { status: "0x1", from: ME, logs: [wrapLog(WRAP_WITHDRAWAL_TOPIC, 35n * E18 / 100n)] }, // 0.35 ETH unwrapped
  };
  const state = (block) => ({
    balances: block >= SELLB ? { [CBBTC]: 1_000_000n } : block >= BUYB ? { [CBBTC]: 2_000_000n } : { [CBBTC]: 1_000_000n },
    pools: { ...basePrices(2000), [POOL_C]: { sqrt: sqrtFor(block < HEAD - 500 ? 50_000 : 60_000, 8, 6, CBBTC < B.usdc.address), liq: 10n ** 12n } },
    getPool: GETPOOL,
  });
  const seen = [];
  const r = await walletPnl(ME, "base", 1, { env: KEY, jsonRpc: modelChain({ state, logs, seen, receipts }) });
  const c = r.tokens.find((t) => t.symbol === "cbBTC");
  // opening 0.01 @50,000 (500); buy 0.01 for 0.3 ETH x 2000 = 600 (price 60,000) -> qty 0.02 cost 1100 avg 55,000;
  // sell 0.01 for 0.35 ETH x 2000 = 700 (price 70,000) -> realized 0.01 x (70,000 - 55,000) = 150; left 0.01 cost 550.
  ok(c.acquiredAmount === 0.01 && c.disposedAmount === 0.01 && c.transferredInAmount === 0 && c.transferredOutAmount === 0, "an ETH-paid buy and an ETH-settled sale are trades, not transfers");
  ok(near(c.realizedUsd, 150), `the ETH-out sale realizes against average cost: ${c.realizedUsd}`);
  ok(near(c.unrealizedUsd, 0.01 * 60_000 - 550), `unrealized after the native legs: ${c.unrealizedUsd}`);
  const buy = r.trades.find((t) => t.tx === "0xethbuy"), sell = r.trades.find((t) => t.tx === "0xethsell");
  ok(buy?.priceBasis === "native-leg" && buy.sold[0].symbol === "ETH" && buy.sold[0].amount === 0.3, "the ETH-in buy shows the coin it was paid in");
  ok(sell?.priceBasis === "native-leg" && sell.bought[0].symbol === "ETH" && sell.bought[0].amount === 0.35, "the ETH-out sale shows the coin it settled in");
  ok(r.skipped.nativeLegs.found === 2 && r.skipped.nativeLegs.skipped === 0, "both native legs found, none skipped");
  ok(seen.filter((x) => x.method === "eth_getTransactionReceipt").length === 2 && seen.length <= PNL_READS_MAX, "one receipt read per candidate, inside the read bound");
  // a receipt the wallet did not send is not a native leg
  const r2 = await walletPnl(ME, "base", 1, { env: KEY, jsonRpc: modelChain({ state, logs, receipts: { ...receipts, "0xethbuy": { ...receipts["0xethbuy"], from: OTHER } } }) });
  ok(r2.tokens[0].transferredInAmount === 0.01 && r2.skipped.nativeLegs.found === 1, "a transaction another address sent stays a transfer");
  // the receipt budget runs out: the oldest candidates stay transfers, and are counted
  const many = Array.from({ length: PNL_NATIVE_RECEIPTS_MAX + 2 }, (_, i) => tlog(HEAD - 900 + i * 10, CBBTC, OTHER, ME, 1000n, `0xm${i}`, 1));
  const manyReceipts = Object.fromEntries(many.map((l) => [l.transactionHash, { status: "0x1", from: ME, logs: [wrapLog(WRAP_DEPOSIT_TOPIC, E18 / 1000n)] }]));
  const seen3 = [];
  const r3 = await walletPnl(ME, "base", 1, { env: KEY, jsonRpc: modelChain({ state: () => ({ balances: { [CBBTC]: 8000n }, pools: basePrices(2000), getPool: GETPOOL }), logs: many, seen: seen3, receipts: manyReceipts }) });
  const read = seen3.filter((x) => x.method === "eth_getTransactionReceipt").map((x) => x.params[0]);
  ok(read.length === PNL_NATIVE_RECEIPTS_MAX && r3.skipped.nativeLegs.skipped === 2 && r3.skipped.nativeLegs.candidates === PNL_NATIVE_RECEIPTS_MAX + 2, `receipts stop at the budget (${read.length}) and the skipped count says so`);
  ok(!read.includes("0xm0") && !read.includes("0xm1"), "the newest candidates are the ones read");
  ok(r3.tokens[0].acquiredAmount > 0 && r3.tokens[0].transferredInAmount === 0.00002, "past the budget a candidate stays a transfer in");
  ok(seen3.length <= PNL_READS_MAX, `reads ${seen3.length} <= ${PNL_READS_MAX} with the receipt budget spent`);
}

// ---- bounded shares of the keyed ceiling -------------------------------------------
{
  _resetHardCaps();
  const env = { ...KEY };
  const before = hardCapShareStatus()["wallet-pnl"].usedToday;
  const seen = [];
  await walletPnl(ME, "base", 1, { env, jsonRpc: modelChain({ state: () => ({}), logs: [], seen }) });
  ok(hardCapShareStatus()["wallet-pnl"].usedToday - before === seen.length, "each keyed read takes one unit of the tool's share");
  ok(hardCapShareStatus()["wallet-positions"].budget === Math.floor(300000 * 0.1) && hardCapShareStatus()["wallet-pnl"].budget === Math.floor(300000 * 0.1), "each share defaults to a tenth of the keyed ceiling");
  process.env.WALLET_PNL_KEYED_DAILY_MAX = "0";
  process.env.WALLET_POSITIONS_KEYED_DAILY_MAX = "0";
  try {
    const seen2 = [];
    let err = null;
    try { await walletPnl(ME, "base", 1, { env, jsonRpc: modelChain({ state: () => ({}), seen: seen2 }) }); } catch (e) { err = e; }
    ok(err?.statusCode === 503 && err.shareSpent && Number.isInteger(err.retryAfter) && err.retryAfter >= 1 && err.retryAfter <= 86_400 && seen2.length === 0, "wallet-pnl: a spent share is a 503 naming the next UTC day, before any read");
    let err2 = null;
    const seen3 = [];
    try { await walletPositions(ME, ["base", "arbitrum"], { env, jsonRpc: modelChain({ state: () => ({}), seen: seen3 }) }); } catch (e) { err2 = e; }
    ok(err2?.statusCode === 503 && err2.shareSpent && seen3.length === 0, "wallet-positions: a spent share is a 503 for the whole call, not an unread chain");
    // no keyed lane: the share is not taken (the official endpoints are not the capped host)
    const seen4 = [];
    await walletPositions(ME, ["base"], { env: {}, jsonRpc: modelChain({ state: () => ({}), seen: seen4 }) });
    ok(seen4.length > 0, "keyless lanes do not draw on the keyed share");
  } finally {
    delete process.env.WALLET_PNL_KEYED_DAILY_MAX;
    delete process.env.WALLET_POSITIONS_KEYED_DAILY_MAX;
  }
}

// ---- catalog rules --------------------------------------------------------------------
for (const t of WALLET_PORTFOLIO_TOOLS) {
  ok(WALLET_ONLY_SLUGS.has(t.slug) && !FREE_TIER_SLUGS.has(t.slug), `${t.slug} is wallet-only, never free tier`);
  ok(METERED_SLUGS.has(t.slug), `${t.slug} is metered (CI holds no keyed lane)`);
  ok(Array.isArray(t.upstreamHosts) && t.upstreamHosts.every((h) => !/publicnode/.test(h)), `${t.slug} declares its keyless hosts, none PublicNode`);
  const copy = JSON.stringify([t.name, t.description, t.discovery.output.example.method]);
  ok(!/\b(safe|should (buy|sell)|recommend|advice|guarantee)/i.test(copy), `${t.slug} copy carries no advice wording`);
  ok(t.resale === "computed", `${t.slug} is marked computed for resale terms`);
}

// The published examples read protocol treasury contracts, never a person's
// wallet, and each tool declares the hosts its example reads.
{
  const kit = await import("../src/tools/wallet-portfolio-kit.js");
  const TREASURIES = new Set([kit.AAVE_COLLECTOR_BASE, kit.AAVE_COLLECTOR_ETHEREUM].map((a) => a.toLowerCase()));
  const HOST_OF = { base: ["mainnet.base.org", "base-mainnet.g.alchemy.com"], arbitrum: ["arb1.arbitrum.io", "arb-mainnet.g.alchemy.com"], ethereum: ["eth-mainnet.g.alchemy.com"] };
  for (const t of WALLET_PORTFOLIO_TOOLS) {
    const ex = t.discovery.input, out = t.discovery.output.example;
    ok(TREASURIES.has(String(ex.address).toLowerCase()) && String(out.address).toLowerCase() === String(ex.address).toLowerCase(), `${t.slug}: the example reads a protocol treasury contract (${ex.address})`);
    for (const n of ex.networks || [ex.network]) ok((HOST_OF[n] || []).some((h) => t.upstreamHosts.includes(h)), `${t.slug}: upstreamHosts names a host its example's ${n} read uses (${t.upstreamHosts.join(", ")})`);
  }
}

// Off every third-party marketplace: neither tool carries a resale clearance,
// so /ref and the AWS front door refuse them at boot whatever a setting lists,
// and neither is on the AWS listing.
{
  const { resaleClearanceRefusal, RESALE_NOT_CLEARED_REASON } = await import("../src/resale-terms.js");
  const { AWS_LISTING_SLUGS } = await import("../src/aws-listing.js");
  for (const t of WALLET_PORTFOLIO_TOOLS) {
    ok(t.resaleCleared !== true && resaleClearanceRefusal(t, { compute: false, env: {} }) === RESALE_NOT_CLEARED_REASON && !AWS_LISTING_SLUGS.includes(t.slug), `${t.slug} is refused for third-party resale and is not on the AWS listing`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
