// Wallet portfolio kit: wallet-positions and wallet-pnl, an EVM wallet's
// holdings and its profit and loss computed here from our own chain reads
// (src/tools/wallet-positions.js, src/tools/wallet-pnl.js). No indexed data
// API and no price API is read: balances, protocol positions and prices are
// eth_call and eth_getLogs answers, through the keyed lane when one is set
// (src/tools/wallet-evm-reads.js LANES). Facts computed from chain state.
//
// Wallet-only (egress): both are in WALLET_ONLY_SLUGS (src/pow.js) and in
// METERED_SLUGS (src/metered-slugs.js), since a full answer needs the keyed
// lane that CI does not hold.
//
// Read counts per call (each is one call to the keyed host, counted against
// its daily ceiling by the fetch hook, src/upstream-hard-caps.js, and against
// the tool's own bounded share of it, HARD_CAP_SHARES "wallet-positions" and
// "wallet-pnl": a spent share answers a 503 that charges nothing, with
// Retry-After at the next UTC day):
//   wallet-positions  at most POSITIONS_READS_PER_CHAIN (7) per chain, five
//                     chains by default: at most 35;
//   wallet-pnl        at most PNL_READS_MAX (36).
import { underBudgetAll, PAYMENT_WINDOW_BUDGET_MS } from "../upstream-deadline.js";
import { markResaleComputed } from "../resale-terms.js";
import { WALLET_CHAINS, WALLET_CHAIN_NAMES } from "./wallet-evm-list.js";
import { walletPositions, POSITIONS_METHOD, POSITIONS_READS_PER_CHAIN, LP_READ_MAX } from "./wallet-positions.js";
import { walletPnl, PNL_METHOD, PNL_DEFAULT_DAYS, PNL_MAX_DAYS, PNL_READS_MAX } from "./wallet-pnl.js";
import { USDC_PRICE_BASIS } from "./wallet-evm-reads.js";

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function takeAddress(raw) {
  if (typeof raw !== "string" || !ADDR_RE.test(raw.trim())) throw bad(`"address" must be a 0x-prefixed 40-hex EVM address`);
  return raw.trim().toLowerCase();
}
function takeNetwork(raw, field = "network") {
  const n = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!Object.hasOwn(WALLET_CHAINS, n)) throw bad(`"${field}" must be one of ${WALLET_CHAIN_NAMES.join(", ")}`);
  return n;
}
function takeNetworks(raw) {
  if (raw === undefined || raw === null || raw === "") return [...WALLET_CHAIN_NAMES];
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!list || !list.length || list.length > WALLET_CHAIN_NAMES.length) throw bad(`"networks" must list 1-${WALLET_CHAIN_NAMES.length} of ${WALLET_CHAIN_NAMES.join(", ")}`);
  const out = [];
  for (const n of list) { const v = takeNetwork(typeof n === "string" ? n : "", "networks"); if (!out.includes(v)) out.push(v); }
  return out;
}
function takeDays(raw) {
  if (raw === undefined || raw === null || raw === "") return PNL_DEFAULT_DAYS;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,3}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > PNL_MAX_DAYS) throw bad(`"days" must be a whole number from 1 to ${PNL_MAX_DAYS}`);
  return n;
}

const NETWORK_LIST = WALLET_CHAIN_NAMES.join(", ");
const VITALIK = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

export const WALLET_PORTFOLIO_TOOLS = [
  {
    route: "POST /api/wallet-positions",
    name: "Wallet positions (tokens, Aave v3, Uniswap v3)",
    slug: "wallet-positions",
    category: "crypto",
    price: "$0.01",
    description:
      `An EVM wallet's positions on up to 5 chains (${NETWORK_LIST}), read from our own chain reads pinned to one block per chain: native coin and listed-token balances valued in USD from Uniswap v3 USDC pool state at that block (null with the reason when no pool is usable), Aave v3 collateral, debt, available borrows and health factor from the lending pool's own account data, and Uniswap v3 liquidity positions (count, pair, fee, range, liquidity, in-range flag). A chain that could not be read is listed with its state, never as empty. At most ${POSITIONS_READS_PER_CHAIN} reads per chain.`,
    tags: ["crypto", "wallet", "portfolio", "positions", "defi", "aave", "uniswap", "balances", "evm", "onchain", "base", "ethereum", "arbitrum"],
    upstreamHosts: ["mainnet.base.org", "arb1.arbitrum.io"],
    discovery: {
      bodyType: "json",
      input: { address: VITALIK, networks: ["base"] },
      inputSchema: {
        properties: {
          address: { type: "string", description: "0x-prefixed 40-hex EVM wallet address." },
          networks: { type: "array", items: { type: "string", enum: [...WALLET_CHAIN_NAMES] }, description: `1-${WALLET_CHAIN_NAMES.length} of ${NETWORK_LIST} (default: all).` },
        },
        required: ["address"],
      },
      output: {
        example: {
          address: VITALIK.toLowerCase(), networks: ["base"],
          chains: [{
            network: "base", chainId: 8453, state: "ok", block: 63823933, asOf: "2026-11-29T12:26:02.000Z",
            native: { symbol: "ETH", amount: "3.128908190364306792", raw: "3128908190364306792", priceUsd: 1628.821437, valueUsd: 5096.43, pricePool: "0x6c561b446416e1a00e8e93e221854d6ea4171372", priceFee: 3000 },
            tokens: [
              { symbol: "USDC", contract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6, amount: "81.816095", raw: "81816095", priceUsd: 1, valueUsd: 81.82 },
              { symbol: "WETH", contract: "0x4200000000000000000000000000000000000006", decimals: 18, amount: "0.280721826759751639", raw: "280721826759751639", priceUsd: 1628.821437, valueUsd: 457.25, pricePool: "0x6c561b446416e1a00e8e93e221854d6ea4171372", priceFee: 3000 },
              { symbol: "cbBTC", contract: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", decimals: 8, amount: "0.00000325", raw: "325", priceUsd: 58812.9601, valueUsd: 0.19, pricePool: "0xfbb6eed8e7aa03b138556eedaf5d271a5e1e43ef", priceFee: 500 },
              { symbol: "USDbC", contract: "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca", decimals: 6, amount: "4.390786", raw: "4390786", priceUsd: 1.00006421, valueUsd: 4.39, pricePool: "0x06959273e9a65433de71f5a452d529544e07ddd0", priceFee: 100 },
              { symbol: "DAI", contract: "0x50c5725949a6f0c72e6c4a641f24049a917db0cb", decimals: 18, amount: "4.234351889843575709", raw: "4234351889843575709", priceUsd: 0.9986982744, valueUsd: 4.23, pricePool: "0xc18f50d6a832f12f6dcaaeee8d0c87a65b96787e", priceFee: 100 },
              { symbol: "cbETH", contract: "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22", decimals: 18, amount: "0.000000000001507814", raw: "1507814", priceUsd: 1866.183802, valueUsd: 0, pricePool: "0xa8e4c55d6daf4d768aeba2378c1ad94c112ef48a", priceFee: 3000 },
              { symbol: "AERO", contract: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", decimals: 18, amount: "3.7826209242", raw: "3782620924200000000", priceUsd: 0.3719021642, valueUsd: 1.41, pricePool: "0xe5b5f522e98b5a2baae212d4da66b865b781db97", priceFee: 500 },
            ],
            tokensChecked: 9,
            aaveV3: { state: "ok", pool: "0xa238dd80c259a72e81d7e4664a9801593f98d1c5", hasPosition: false, collateralUsd: 0, debtUsd: 0, availableBorrowsUsd: 0, liquidationThresholdBps: 0, ltvBps: 0, healthFactor: null, healthFactorReason: "no debt", valueBasis: "Aave's own price oracle, in the market's USD base currency" },
            uniswapV3: {
              state: "ok", positionManager: "0x03a520b32c04bf3beef7beb72e919cf822ed34f1", positions: 2, open: 2, closed: 0, inRange: 2, outOfRange: 0,
              items: [
                { tokenId: "46052", token0: "0x2ef9f33ae8f8e7f7858ed24965b04ec8fc4e5841", token1: "0x4200000000000000000000000000000000000006", fee: 10000, tickLower: -39000, tickUpper: 887200, liquidity: "6402957437698173400", open: true, inRange: true, pool: "0xf3b058e81ac53c475cf6e9d12724e3493fd8ffe7", currentTick: -36031 },
                { tokenId: "1256577", token0: "0x07449b62ec61f12d6110c36db240436222b02530", token1: "0x4200000000000000000000000000000000000006", fee: 100, tickLower: -887272, tickUpper: 887272, liquidity: "9999511052899918679394", open: true, inRange: true, pool: "0x7a0640ca0c8b07789edaaefda82bf5790109aa44", currentTick: -220626 },
              ],
              returned: 2, matched: 2, complete: true, truncated: false,
              valueUsd: null, valueReason: "liquidity position values are not computed; count, range and liquidity only",
            },
            walletTokensUsd: 5645.72, unpricedRows: 0, reads: 7,
          }],
          totals: { walletTokensUsd: 5645.72, aaveCollateralUsd: 0, aaveDebtUsd: 0, uniswapV3Positions: 2, unpricedRows: 0, basis: "Sums over the chains read; unpriced rows and liquidity positions are not in the USD totals." },
          chainsRead: 1, chainsRequested: 1, complete: true,
          method: POSITIONS_METHOD,
          reads: { rpcCalls: 7, maxPerChain: POSITIONS_READS_PER_CHAIN },
          fetchedAt: "2026-11-29T12:26:02.870Z",
        },
      },
    },
    handler: async (i) => {
      const address = takeAddress(i?.address);
      const networks = takeNetworks(i?.networks);
      return walletPositions(address, networks);
    },
  },
  {
    route: "POST /api/wallet-pnl",
    name: "Wallet PnL (average cost, on-chain prices)",
    slug: "wallet-pnl",
    category: "crypto",
    price: "$0.02",
    description:
      `Realized and unrealized profit and loss of an EVM wallet on one chain (${NETWORK_LIST}) over the last 1-${PNL_MAX_DAYS} days, computed here from its ERC-20 Transfer logs and Uniswap v3 Swap events for a listed token set: trades priced from their own USDC amounts, from the native coin leg read off the transaction receipt (wrapped-coin Deposit or Withdrawal), or from Uniswap v3 pool state at their block, the opening balance costed at the window's first block, average-cost basis, per-token realized and unrealized USD, and a reconciliation against the balance at the head. Log ranges and historical price reads are bounded (at most ${PNL_READS_MAX} reads); the answer states the window it covered, what it skipped (native coin legs past the receipt budget, unlisted tokens, unpriced lots) and its method fields.`,
    tags: ["crypto", "wallet", "pnl", "profit", "cost-basis", "portfolio", "trades", "uniswap", "evm", "onchain", "base", "ethereum"],
    upstreamHosts: ["mainnet.base.org", "arb1.arbitrum.io"],
    discovery: {
      bodyType: "json",
      input: { address: VITALIK, network: "ethereum", days: 1 },
      inputSchema: {
        properties: {
          address: { type: "string", description: "0x-prefixed 40-hex EVM wallet address." },
          network: { type: "string", enum: [...WALLET_CHAIN_NAMES], description: `One of ${NETWORK_LIST} (default base).` },
          days: { type: "number", description: `Window length in days, 1-${PNL_MAX_DAYS} (default ${PNL_DEFAULT_DAYS}).` },
        },
        required: ["address"],
      },
      output: {
        example: {
          address: VITALIK.toLowerCase(), network: "ethereum", chainId: 1,
          window: { days: 1, requestedFromBlock: 26513698, fromBlock: 26513698, toBlock: 26520897, fromTime: "2026-11-28T12:21:59.000Z", toTime: "2026-11-29T12:25:23.000Z", coversRequested: true, logRangesRead: 4 },
          tokens: [
            { symbol: "USDT", contract: "0xdac17f958d2ee523a2206206994597c13d831ec7", openingAmount: 332.290488, openingPriceUsd: 0.9991959383, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 5, transferredOutAmount: 0, closingAmount: 337.290488, balanceNow: 337.290488, reconciled: true, priceNowUsd: 0.9992436765, averageCostUsd: 0.9991957522, costBasisUsd: 337.02, realizedUsd: 0, unrealizedUsd: 0.02, lots: 2, pnlState: "ok" },
            { symbol: "WETH", contract: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", openingAmount: 1.46892776603, openingPriceUsd: 1647.574591, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 1.46892776603, balanceNow: 1.46892776603, reconciled: true, priceNowUsd: 1628.424785, averageCostUsd: 1647.574591, costBasisUsd: 2420.17, realizedUsd: 0, unrealizedUsd: -28.13, lots: 1, pnlState: "ok" },
            { symbol: "cbBTC", contract: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", openingAmount: 0.00008032, openingPriceUsd: 59249.52174, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 0.00008032, balanceNow: 0.00008032, reconciled: true, priceNowUsd: 58934.16739, averageCostUsd: 59249.52174, costBasisUsd: 4.76, realizedUsd: 0, unrealizedUsd: -0.03, lots: 1, pnlState: "ok" },
            { symbol: "DAI", contract: "0x6b175474e89094c44da98b954eedeac495271d0f", openingAmount: 14.3720821622, openingPriceUsd: 1.000042473, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 14.3720821622, balanceNow: 14.3720821622, reconciled: true, priceNowUsd: 1.000036315, averageCostUsd: 1.000042473, costBasisUsd: 14.37, realizedUsd: 0, unrealizedUsd: 0, lots: 1, pnlState: "ok" },
            { symbol: "AAVE", contract: "0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9", openingAmount: 0.01015207, openingPriceUsd: 93.27203347, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 0.01015207, balanceNow: 0.01015207, reconciled: true, priceNowUsd: 90.77709219, averageCostUsd: 93.27203347, costBasisUsd: 0.95, realizedUsd: 0, unrealizedUsd: -0.03, lots: 1, pnlState: "ok" },
          ],
          totals: { realizedUsd: 0, unrealizedUsd: -28.17, tokensCounted: 5, tokensIncomplete: 0, basis: "Sums over the tokens whose every lot was priced; incomplete tokens are not in them." },
          trades: [], tradesTotal: 0, returned: 0, matched: 0, complete: true, truncated: false,
          transfersRead: 1,
          skipped: { nativeLegs: { candidates: 0, receiptsRead: 0, found: 0, skipped: 0 }, unlistedTokens: "only the 10 listed tokens are read", priceBlocksSkipped: 0, openingRead: true, eventCapReached: false },
          tokenList: ["USDC", "USDT", "WETH", "WBTC", "cbBTC", "DAI", "wstETH", "LINK", "UNI", "AAVE"],
          method: PNL_METHOD,
          reads: { rpcCalls: 20, max: PNL_READS_MAX },
          fetchedAt: "2026-11-29T12:25:24.000Z",
        },
      },
    },
    handler: async (i) => {
      const address = takeAddress(i?.address);
      const network = i?.network === undefined || i?.network === null || i?.network === "" ? "base" : takeNetwork(i.network);
      const days = takeDays(i?.days);
      return walletPnl(address, network, days);
    },
  },
];

// Both answers are computed here from chain reads (balances, positions, a
// cost-basis ledger), not a pass-through of a data source.
markResaleComputed(WALLET_PORTFOLIO_TOOLS, ["wallet-positions", "wallet-pnl"]);

// Every handler runs under one budget (src/upstream-deadline.js).
underBudgetAll(WALLET_PORTFOLIO_TOOLS, PAYMENT_WINDOW_BUDGET_MS);

export const __test = { takeAddress, takeNetwork, takeNetworks, takeDays, USDC_PRICE_BASIS, LP_READ_MAX };
