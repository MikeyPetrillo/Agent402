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
//   wallet-pnl        at most PNL_READS_MAX (162: 48 log ranges of three
//                     reads, plus 18 others), which covers the whole window
//                     `days` may ask for on the chain (pnlMaxDays).
import { underBudgetAll, PAYMENT_WINDOW_BUDGET_MS } from "../upstream-deadline.js";
import { markResaleComputed } from "../resale-terms.js";
import { WALLET_CHAINS, WALLET_CHAIN_NAMES } from "./wallet-evm-list.js";
import { walletPositions, POSITIONS_METHOD, POSITIONS_READS_PER_CHAIN, LP_READ_MAX } from "./wallet-positions.js";
import { walletPnl, pnlMaxDays, pnlDefaultDays, PNL_METHOD, PNL_DEFAULT_DAYS, PNL_MAX_DAYS, PNL_READS_MAX, PNL_LOG_RANGES_MAX } from "./wallet-pnl.js";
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
/** `days` for `network`: 1 to the chain's maximum (pnlMaxDays: PNL_MAX_DAYS,
 *  fewer on a chain whose blocks are fast enough that the log budget covers
 *  fewer days), default PNL_DEFAULT_DAYS or that maximum when it is smaller. */
function takeDays(raw, network) {
  const max = pnlMaxDays(network);
  if (raw === undefined || raw === null || raw === "") return pnlDefaultDays(network);
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,3}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > PNL_MAX_DAYS) throw bad(`"days" must be a whole number from 1 to ${PNL_MAX_DAYS}`);
  if (n > max) throw bad(`"days" is at most ${max} on ${network}: one call reads at most ${PNL_LOG_RANGES_MAX} log ranges of 10,000 blocks, which is ${max} day(s) of ${network} blocks at its block time now. Ask for 1 to ${max} days.`);
  return n;
}
/** "base 11, ethereum 30, ..." at the block times in force when it is read. */
const maxDaysList = () => WALLET_CHAIN_NAMES.map((n) => `${n} ${pnlMaxDays(n)}`).join(", ");

const NETWORK_LIST = WALLET_CHAIN_NAMES.join(", ");
// The published examples read protocol treasuries, never a person's wallet:
// Aave's fee collector contracts on Base and Ethereum (the answers below are
// captured reads of these addresses).
export const AAVE_COLLECTOR_BASE = "0xBA9424d650A4F5c80a0dA641254d1AcCE2A37057";
export const AAVE_COLLECTOR_ETHEREUM = "0x464C71f6c2F760DdA6093dCB91C24c39e5d6e18c";
/** The input checks of wallet-pnl, run before payment and before any source is read. */
function readWalletPnlInput(i) {
  const address = takeAddress(i?.address);
  const network = i?.network === undefined || i?.network === null || i?.network === "" ? "base" : takeNetwork(i.network);
  const days = takeDays(i?.days, network);
  return { address, network, days };
}
/** The input checks of wallet-positions, run before payment and before any source is read. */
function readWalletPositionsInput(i) {
  const address = takeAddress(i?.address);
  const networks = takeNetworks(i?.networks);
  return { address, networks };
}

export const WALLET_PORTFOLIO_TOOLS = [
  {
    route: "POST /api/wallet-positions",
    name: "Wallet positions (tokens, Aave v3, Compound v3, Uniswap v3)",
    slug: "wallet-positions",
    category: "crypto",
    price: "$0.004",
    description:
      `An EVM wallet's positions on up to 5 chains (${NETWORK_LIST}), read from our own chain reads pinned to one block per chain: native coin and listed-token balances valued in USD from Uniswap v3 USDC pool state at that block (null with the reason when no pool is usable), Aave v3 collateral, debt, available borrows and health factor from the lending pool's own account data, Compound v3 USDC market supply, borrow and per-token collateral from the market's own balance reads (valued from the same pool prices), and Uniswap v3 liquidity positions (count, pair, fee, range, liquidity, in-range flag). A chain that could not be read is listed with its state, never as empty. At most ${POSITIONS_READS_PER_CHAIN} reads per chain.`,
    tags: ["crypto", "wallet", "portfolio", "positions", "defi", "aave", "compound", "uniswap", "balances", "evm", "onchain", "base", "ethereum", "arbitrum"],
    upstreamHosts: ["mainnet.base.org", "arb1.arbitrum.io"],
    discovery: {
      bodyType: "json",
      input: { address: AAVE_COLLECTOR_BASE, networks: ["base"] },
      inputSchema: {
        properties: {
          address: { type: "string", description: "0x-prefixed 40-hex EVM wallet address." },
          networks: { type: "array", items: { type: "string", enum: [...WALLET_CHAIN_NAMES] }, description: `1-${WALLET_CHAIN_NAMES.length} of ${NETWORK_LIST} (default: all).` },
        },
        required: ["address"],
      },
      output: {
        example: {
          address: AAVE_COLLECTOR_BASE.toLowerCase(),
          networks: ["base"],
          chains: [
            {
              network: "base",
              chainId: 8453,
              state: "ok",
              block: 63850824,
              asOf: "2026-11-29T13:55:40.000Z",
              native: { symbol: "ETH", amount: "121.382782053014705395", raw: "121382782053014705395", priceUsd: 1651.415954, valueUsd: 200453.46, pricePool: "0x6c561b446416e1a00e8e93e221854d6ea4171372", priceFee: 3000 },
              tokens: [
                { symbol: "USDC", contract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6, amount: "57.088192", raw: "57088192", priceUsd: 1, valueUsd: 57.09 },
                { symbol: "WETH", contract: "0x4200000000000000000000000000000000000006", decimals: 18, amount: "0.000000551084358507", raw: "551084358507", priceUsd: 1651.415954, valueUsd: 0, pricePool: "0x6c561b446416e1a00e8e93e221854d6ea4171372", priceFee: 3000 },
                { symbol: "cbBTC", contract: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", decimals: 8, amount: "0.00002831", raw: "2831", priceUsd: 59610.15892, valueUsd: 1.69, pricePool: "0xfbb6eed8e7aa03b138556eedaf5d271a5e1e43ef", priceFee: 500 },
                { symbol: "USDbC", contract: "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca", decimals: 6, amount: "18.347622", raw: "18347622", priceUsd: 1.000062224, valueUsd: 18.35, pricePool: "0x06959273e9a65433de71f5a452d529544e07ddd0", priceFee: 100 },
                { symbol: "DAI", contract: "0x50c5725949a6f0c72e6c4a641f24049a917db0cb", decimals: 18, amount: "0.15493852174189475", raw: "154938521741894750", priceUsd: 0.998638668, valueUsd: 0.15, pricePool: "0xc18f50d6a832f12f6dcaaeee8d0c87a65b96787e", priceFee: 100 },
                { symbol: "EURC", contract: "0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42", decimals: 6, amount: "225.564841", raw: "225564841", priceUsd: 1.092643754, valueUsd: 246.46, pricePool: "0x7279c08a36333e12c3fc81747963264c100d66fb", priceFee: 500 },
                { symbol: "cbETH", contract: "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22", decimals: 18, amount: "0.058436688083898054", raw: "58436688083898054", priceUsd: 1887.53514, valueUsd: 110.3, pricePool: "0xa8e4c55d6daf4d768aeba2378c1ad94c112ef48a", priceFee: 3000 },
                { symbol: "wstETH", contract: "0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452", decimals: 18, amount: "0.162843927342213699", raw: "162843927342213699", priceUsd: 2068.330256, valueUsd: 336.82, pricePool: "0x45837e65e4c44ca260ab40e6dc30ff1b466a00ca", priceFee: 500 },
                { symbol: "AERO", contract: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", decimals: 18, amount: "12.967561957339302173", raw: "12967561957339302173", priceUsd: 0.3774879066, valueUsd: 4.9, pricePool: "0xe5b5f522e98b5a2baae212d4da66b865b781db97", priceFee: 500 },
              ],
              tokensChecked: 9,
              aaveV3: { state: "ok", pool: "0xa238dd80c259a72e81d7e4664a9801593f98d1c5", hasPosition: true, collateralUsd: 540796.356276, debtUsd: 0, availableBorrowsUsd: 218157.250122, liquidationThresholdBps: 8059, ltvBps: 4034, healthFactor: null, healthFactorReason: "no debt", valueBasis: "Aave's own price oracle, in the market's USD base currency" },
              compoundV3: { state: "ok", comet: "0xb125e6687d4313864e53df431d5425969c15eb2f", baseToken: "USDC", hasPosition: false, supplied: { amount: "0", raw: "0", valueUsd: 0 }, borrowed: { amount: "0", raw: "0", valueUsd: 0 }, collateral: [], collateralUsd: 0, unpricedCollateral: [], collateralChecked: 8, valueBasis: "the same Uniswap v3 USDC pool prices as the wallet's tokens, at the same block" },
              uniswapV3: { state: "ok", positionManager: "0x03a520b32c04bf3beef7beb72e919cf822ed34f1", positions: 0, open: 0, closed: 0, inRange: 0, outOfRange: 0, items: [], returned: 0, matched: 0, complete: true, truncated: false, valueUsd: null, valueReason: "liquidity position values are not computed; count, range and liquidity only" },
              walletTokensUsd: 201229.22,
              unpricedRows: 0,
              reads: 4,
            },
          ],
          totals: { walletTokensUsd: 201229.22, aaveCollateralUsd: 540796.36, aaveDebtUsd: 0, compoundSuppliedUsd: 0, compoundBorrowedUsd: 0, compoundCollateralUsd: 0, uniswapV3Positions: 0, unpricedRows: 0, basis: "Sums over the chains read; unpriced rows (unpriced Compound collateral included) and liquidity positions are not in the USD totals." },
          chainsRead: 1,
          chainsRequested: 1,
          complete: true,
          method: POSITIONS_METHOD,
          reads: { rpcCalls: 4, maxPerChain: POSITIONS_READS_PER_CHAIN },
          fetchedAt: "2026-11-29T13:55:40.730Z",
        },
      },
    },
    validateInput: readWalletPositionsInput,
    handler: async (i) => {
      const { address, networks } = readWalletPositionsInput(i);
      return walletPositions(address, networks);
    },
  },
  {
    route: "POST /api/wallet-pnl",
    name: "Wallet PnL (average cost, on-chain prices)",
    slug: "wallet-pnl",
    category: "crypto",
    price: "$0.009",
    description:
      `Realized and unrealized profit and loss of an EVM wallet on one chain (${NETWORK_LIST}) over the last 1-${PNL_MAX_DAYS} days, computed here from its ERC-20 Transfer logs and Uniswap v3 Swap events for a listed token set: trades priced from their own USDC amounts, from the native coin leg read off the transaction receipt (wrapped-coin Deposit or Withdrawal), or from Uniswap v3 pool state at their block, the opening balance costed at the window's first block, average-cost basis, per-token realized and unrealized USD, and a reconciliation against the balance at the head. Log ranges and historical price reads are bounded (at most ${PNL_READS_MAX} reads, ${PNL_LOG_RANGES_MAX} log ranges of 10,000 blocks: the days a call may ask for are fewer on a network with fast blocks, see the days input, and a longer window is refused before payment); the answer states the window it covered, what it skipped (native coin legs past the receipt budget, unlisted tokens, unpriced lots) and its method fields.`,
    tags: ["crypto", "wallet", "pnl", "profit", "cost-basis", "portfolio", "trades", "uniswap", "evm", "onchain", "base", "ethereum"],
    // The example reads Ethereum, which only the keyed lane serves here.
    upstreamHosts: ["mainnet.base.org", "arb1.arbitrum.io", "eth-mainnet.g.alchemy.com"],
    discovery: {
      bodyType: "json",
      input: { address: AAVE_COLLECTOR_ETHEREUM, network: "ethereum", days: 1 },
      inputSchema: {
        properties: {
          address: { type: "string", description: "0x-prefixed 40-hex EVM wallet address." },
          network: { type: "string", enum: [...WALLET_CHAIN_NAMES], description: `One of ${NETWORK_LIST} (default base).` },
          days: { type: "number", description: `Window length in whole days, from 1 to the network's maximum (default ${PNL_DEFAULT_DAYS}, or the maximum where it is smaller). The maximum is ${PNL_MAX_DAYS} days, fewer on a network with fast blocks: one call reads at most ${PNL_LOG_RANGES_MAX} log ranges of 10,000 blocks, so the maximum is the days that many blocks cover at the network's block time (now: ${maxDaysList()}). A longer window is refused with a 400 before payment.` },
        },
        required: ["address"],
      },
      output: {
        example: {
          address: AAVE_COLLECTOR_ETHEREUM.toLowerCase(),
          network: "ethereum",
          chainId: 1,
          window: { days: 1, requestedFromBlock: 26514160, fromBlock: 26514160, toBlock: 26521359, fromTime: "2026-11-28T13:54:23.000Z", toTime: "2026-11-29T13:57:59.000Z", coversRequested: true, logRangesRead: 1 },
          tokens: [
            { symbol: "USDT", contract: "0xdac17f958d2ee523a2206206994597c13d831ec7", openingAmount: 1, openingPriceUsd: 0.9991925957, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 1, balanceNow: 1, reconciled: true, priceNowUsd: 0.9992329935, averageCostUsd: 0.9991925957, costBasisUsd: 1, realizedUsd: 0, unrealizedUsd: 0, lots: 1, pnlState: "ok" },
            { symbol: "WETH", contract: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", openingAmount: 0.0191484560532, openingPriceUsd: 1638.97474, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 0.0191484560532, balanceNow: 0.0191484560532, reconciled: true, priceNowUsd: 1653.096437, averageCostUsd: 1638.97474, costBasisUsd: 31.38, realizedUsd: 0, unrealizedUsd: 0.27, lots: 1, pnlState: "ok" },
            { symbol: "WBTC", contract: "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", openingAmount: 0.00033045, openingPriceUsd: 59157.71126, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 0.00033045, balanceNow: 0.00033045, reconciled: true, priceNowUsd: 59632.22708, averageCostUsd: 59157.71126, costBasisUsd: 19.55, realizedUsd: 0, unrealizedUsd: 0.16, lots: 1, pnlState: "ok" },
            { symbol: "cbBTC", contract: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", openingAmount: 0.00019639, openingPriceUsd: 59134.31281, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 0.00019639, balanceNow: 0.00019639, reconciled: true, priceNowUsd: 59571.32698, averageCostUsd: 59134.31281, costBasisUsd: 11.61, realizedUsd: 0, unrealizedUsd: 0.09, lots: 1, pnlState: "ok" },
            { symbol: "DAI", contract: "0x6b175474e89094c44da98b954eedeac495271d0f", openingAmount: 1.06026024796, openingPriceUsd: 1.000044419, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 1.06026024796, balanceNow: 1.06026024796, reconciled: true, priceNowUsd: 1.00002496, averageCostUsd: 1.000044419, costBasisUsd: 1.06, realizedUsd: 0, unrealizedUsd: 0, lots: 1, pnlState: "ok" },
            { symbol: "wstETH", contract: "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0", openingAmount: 2e-18, openingPriceUsd: 2051.76925, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 2e-18, balanceNow: 2e-18, reconciled: true, priceNowUsd: 2067.346023, averageCostUsd: 2051.76925, costBasisUsd: 0, realizedUsd: 0, unrealizedUsd: 0, lots: 1, pnlState: "ok" },
            { symbol: "LINK", contract: "0x514910771af9ca656af840dff83e8264ecf986ca", openingAmount: 5.71277358285, openingPriceUsd: 9.119130794, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 5.71277358285, balanceNow: 5.71277358285, reconciled: true, priceNowUsd: 9.256836915, averageCostUsd: 9.119130794, costBasisUsd: 52.1, realizedUsd: 0, unrealizedUsd: 0.79, lots: 1, pnlState: "ok" },
            { symbol: "UNI", contract: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984", openingAmount: 65.2412758136, openingPriceUsd: 4.64890478, acquiredAmount: 0, disposedAmount: 0, transferredInAmount: 0, transferredOutAmount: 0, closingAmount: 65.2412758136, balanceNow: 65.2412758136, reconciled: true, priceNowUsd: 4.693598989, averageCostUsd: 4.64890478, costBasisUsd: 303.3, realizedUsd: 0, unrealizedUsd: 2.92, lots: 1, pnlState: "ok" },
          ],
          totals: { realizedUsd: 0, unrealizedUsd: 4.23, tokensCounted: 8, tokensIncomplete: 0, basis: "Sums over the tokens whose every lot was priced; incomplete tokens are not in them." },
          trades: [],
          tradesTotal: 0,
          returned: 0,
          matched: 0,
          complete: true,
          truncated: false,
          transfersRead: 0,
          skipped: {
            nativeLegs: { candidates: 0, receiptsRead: 0, found: 0, skipped: 0 },
            unlistedTokens: "only the 10 listed tokens are read",
            priceBlocksSkipped: 0,
            openingRead: true,
            eventCapReached: false,
            lane: "no keyed lane on this deployment: wide log ranges and historical reads may be refused",
          },
          tokenList: ["USDC", "USDT", "WETH", "WBTC", "cbBTC", "DAI", "wstETH", "LINK", "UNI", "AAVE"],
          method: PNL_METHOD,
          reads: { rpcCalls: 7, max: PNL_READS_MAX },
          fetchedAt: "2026-11-29T13:58:11.027Z",
        },
      },
    },
    validateInput: readWalletPnlInput,
    handler: async (i) => {
      const { address, network, days } = readWalletPnlInput(i);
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
