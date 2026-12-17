// Stock token kit: the price of a tokenized-stock token on Robinhood Chain
// (eip155:4663), from our own reads of its Uniswap v3 USDG pools.
//
// What it is: the pool's spot price at one block, read with eth_call through
// the chain's permitted public lane (src/evm-rpcs.js), plus the token
// contract's own uiMultiplier() and oraclePaused() values. What it is not: an
// exchange price, the consolidated tape, a close, or an oracle value. No
// oracle feed and no third-party price API is read here, and an answer never
// links to a mint, a swap or a buy.
//
// The token list below is curated, not fetched: each token and pool address
// was read on chain (symbol(), decimals(), pool token0/token1/fee/factory, and
// the factory's getPool answer for the pair and fee), and the offline suite
// (scripts/test-stock-token-price.js) checks every entry against the recorded
// answers in scripts/fixtures/stock-pool-reads.json.
//
// 24-hour change, volume, high and low, and stock-token-history's daily bars,
// come from the stored swap bars of the background reader
// (src/stock-swap-reader.js): at this chain's block rate a day of Swap events
// is far more getLogs ranges than one call should make, and the public lane
// serves no historical eth_call, so no call walks logs itself. A field the
// stored coverage cannot answer is null with its reason, never estimated.

import { notChargedHere } from "../not-charged.js";
import { underBudgetAll, PAYMENT_WINDOW_BUDGET_MS } from "../upstream-deadline.js";
import { publicJsonRpc } from "./chain-kit.js";
import { keyedOnlyRpcLanesFor } from "../evm-rpcs.js";
import { hardCapNameForHost, takeHardCapShare, shareReadSends } from "../upstream-hard-caps.js";
import { shareSpentError } from "./wallet-evm-reads.js";
import { readHeadBlock, readBestV3PoolPrice } from "../onchain-pool-price.js";
import { readStockSwapBody, historyFromBody, stats24hFromBody, stockSwapReaderState, startStockSwapReader } from "../stock-swap-reader.js";
import { partialFields, clampFields } from "../partial-answer.js";

export const STOCK_TOKEN_CHAIN = "eip155:4663";
export const STOCK_TOKEN_CHAIN_NAME = "Robinhood Chain";
export const STOCK_TOKEN_ISSUER = "Robinhood Assets (Jersey) Limited";
// The Uniswap v3 factory on the chain (every listed pool's factory() answer).
export const STOCK_TOKEN_V3_FACTORY = "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA";
// USDG on the chain (symbol() USDG, decimals() 6): every listed pool's quote.
export const STOCK_TOKEN_QUOTE = Object.freeze({ symbol: "USDG", address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", decimals: 6 });
// Every listed stock token answers decimals() 18.
const BASE_DECIMALS = 18;
// A pool whose balances are worth less than this (in USDG) is flagged thin.
export const THIN_LIQUIDITY_USD = 100_000;

// The issuer's own statements (docs.robinhood.com/chain/stock-tokens and its
// restricted-jurisdictions page, docs.robinhood.com/rhj/restricted-jurisdictions,
// read 2026-11-28), restated as what the issuer says, not as our finding.
export const HOLDER_RESTRICTION = "Issuer states this token may not be offered, sold or delivered in the United States or to US persons; that offers and sales are restricted in other jurisdictions, including Canada, the United Kingdom and Switzerland; and that its prohibited investors currently include investors in Cuba, Belarus, Iran, North Korea, Russia, Syria, Ukraine, South Sudan, Sudan, Myanmar and Venezuela.";
const LABEL_TAIL = "A token price, not an exchange price or the consolidated tape; it trades around the clock and can differ from the share price. Information only, not investment advice.";
/** stock-token-price's label: the pool's state at one block (slot0), not its swaps. */
export const stockTokenLabel = (symbol) =>
  `Price of the ${symbol} token on ${STOCK_TOKEN_CHAIN_NAME}, from Uniswap v3 pool state at one block. ${LABEL_TAIL}`;
/** stock-token-history's label: bars built from the pools' swaps. */
export const stockTokenHistoryLabel = (symbol) =>
  `Prices of the ${symbol} token on ${STOCK_TOKEN_CHAIN_NAME}, built from on-chain Uniswap v3 pool swaps. ${LABEL_TAIL}`;

// symbol -> token and its USDG pools (fee tier, pool, which side the token is).
// Pools holding under about a thousand USDG at listing were left out.
export const STOCK_TOKENS = Object.freeze([
  { symbol: "NVDA", token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", pools: [{ fee: 500, pool: "0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3", baseIsToken0: false }, { fee: 3000, pool: "0xB944cec30Bd4175855215D767ADC81F39e5f7E2B", baseIsToken0: false }, { fee: 10000, pool: "0xc277560DF3689A401bA7deDd7626168b234Ceb5e", baseIsToken0: false }] },
  { symbol: "TSLA", token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d", pools: [{ fee: 500, pool: "0xc4f0172D6ac8DD294Dd1137D047d5E1893760236", baseIsToken0: true }, { fee: 3000, pool: "0xf4ACdAEEB7022862A763C9B1B885e11191c889E3", baseIsToken0: true }, { fee: 10000, pool: "0xB349FB08C2712f3A70Bad40a4d006b68d67e888b", baseIsToken0: true }] },
  { symbol: "AAPL", token: "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9", pools: [{ fee: 500, pool: "0xAae0d815EE56e4092a5E5C2911E676Fea50B2d6D", baseIsToken0: false }, { fee: 3000, pool: "0x783C9bbB765047CFdD2b84b92b2Ca9F11D34b7Ed", baseIsToken0: false }] },
  { symbol: "SPY", token: "0x117cc2133c37B721F49dE2A7a74833232B3B4C0C", pools: [{ fee: 500, pool: "0xa7Bb1AC63BBaB0C44316E6c8C455213441689167", baseIsToken0: true }, { fee: 3000, pool: "0xA43b424Bc609495AED4BCD88d654934b510B0aD9", baseIsToken0: true }] },
  { symbol: "QQQ", token: "0xD5f3879160bc7c32ebb4dC785F8a4F505888de68", pools: [{ fee: 500, pool: "0xD60A5d14dB690B7Afad71F76B108071D7175597d", baseIsToken0: false }, { fee: 3000, pool: "0xEbD78dcfc8a6b3A696f1E191aD1ff321f9579f79", baseIsToken0: false }, { fee: 10000, pool: "0x171D5761E63799B49C4F11ebE33dE2Addf13e51b", baseIsToken0: false }] },
  { symbol: "AMZN", token: "0x12f190a9F9d7D37a250758b26824B97CE941bF54", pools: [{ fee: 3000, pool: "0x8AC92DA74AB5F3b1d024Dc1943Ad7e15Dc4179Ef", baseIsToken0: true }] },
  { symbol: "GOOGL", token: "0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3", pools: [{ fee: 500, pool: "0x34D0dC122CF9A8Eb296fC5e0D3A233625D7d19b7", baseIsToken0: true }, { fee: 3000, pool: "0x553e9a453425CD9B90919F317061FbC3794CC57a", baseIsToken0: true }] },
  { symbol: "META", token: "0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35", pools: [{ fee: 500, pool: "0xBFEB2e8aDC8AD18878cB4c625e24030B9671E44D", baseIsToken0: false }, { fee: 3000, pool: "0x107a7Cb40d8665360ba10E59471Af06150A50922", baseIsToken0: false }] },
  { symbol: "MSFT", token: "0xe93237C50D904957Cf27E7B1133b510C669c2e74", pools: [{ fee: 3000, pool: "0xeb60bCD1D920ad6E102690CCFC6fB488899E1510", baseIsToken0: false }] },
  { symbol: "AMD", token: "0x86923f96303D656E4aa86D9d42D1e57ad2023fdC", pools: [{ fee: 3000, pool: "0x48D284A2A4d3DC1b3Da08231Fe44317e7e7Aa51f", baseIsToken0: false }, { fee: 10000, pool: "0xD6aF1dcB75cdAE4F2efc403A58eF023A51edC686", baseIsToken0: false }] },
  { symbol: "COIN", token: "0x6330D8C3178a418788dF01a47479c0ce7CCF450b", pools: [{ fee: 500, pool: "0x3a6eC0aa6C702323414d449B5F60f4B742A82dED", baseIsToken0: false }] },
  { symbol: "PLTR", token: "0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A", pools: [{ fee: 500, pool: "0x703Cf594874608f226E5528fA8A4194E7b61Bd40", baseIsToken0: false }, { fee: 3000, pool: "0x851680416A4f4E1c463d45171d61ACDdBc8554c0", baseIsToken0: false }] },
  { symbol: "NFLX", token: "0xE0444EF8BF4eD74f74FD73686e2ddF4C1c5591E8", pools: [{ fee: 3000, pool: "0x59895C0302F41aEaa129D2fa2442CEc01E7eF45E", baseIsToken0: false }, { fee: 10000, pool: "0xeA75eA625d83aE276b9ae8B0A3dC205916EE65cF", baseIsToken0: false }] },
  { symbol: "MSTR", token: "0xec262a75e413fAfD0dF80480274532C79D42da09", pools: [{ fee: 10000, pool: "0x17578C0e0D15da44f31677263114F71aE76653EA", baseIsToken0: false }] },
].map((t) => Object.freeze({ ...t, pools: Object.freeze(t.pools.map((p) => Object.freeze(p))) })));

// Every listed pool as the swap reader walks it.
export const STOCK_TOKEN_READER_POOLS = Object.freeze(STOCK_TOKENS.flatMap((t) => t.pools.map((p) => Object.freeze({ pool: p.pool, baseIsToken0: p.baseIsToken0, baseDecimals: BASE_DECIMALS, quoteDecimals: STOCK_TOKEN_QUOTE.decimals }))));
/** Start the background swap reader for the listed pools (its switch decides). */
export function startStockTokenHistory(opts = {}) { return startStockSwapReader({ pools: STOCK_TOKEN_READER_POOLS, ...opts }); }

export const HISTORY_DEFAULT_DAYS = 30;
export const HISTORY_MAX_DAYS = 90;
export const HISTORY_BARS_BASIS = "Daily bars built from on-chain swaps in UTC days; a day with no swaps has no bar.";
export const HISTORY_POOL_RULE = "the listed pool with the most USDG swap volume over the returned days";
export const STATS_24H_BASIS = "From our stored swap bars for the answer's pool: the window starts at the UTC hour 24 hours before the answer's hour (24 to 25 hours); change compares the pool price now with the last swap price before the window. Null fields carry the reason in stats24hReason.";

const BY_SYMBOL = new Map(STOCK_TOKENS.map((t) => [t.symbol, t]));
export const STOCK_TOKEN_SYMBOLS = Object.freeze(STOCK_TOKENS.map((t) => t.symbol).sort());

// The token contract's own values (selectors: keccak256 of the signature).
const SEL_UI_MULTIPLIER = "0xa60bf13d"; // uiMultiplier() -> uint256, 18 decimals
const SEL_ORACLE_PAUSED = "0x7706ba52"; // oraclePaused() -> bool

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function pickSymbol(raw) {
  const listed = STOCK_TOKEN_SYMBOLS.join(", ");
  if (typeof raw !== "string" || !raw.trim()) throw bad(`"symbol" is required: one of ${listed}`);
  const s = raw.trim().toUpperCase();
  const t = /^[A-Z.]{1,10}$/.test(s) ? BY_SYMBOL.get(s) : null;
  if (!t) throw bad(`"symbol" must be one of ${listed}`);
  return t;
}

/** The keyed share of the tool's reads (src/upstream-hard-caps.js HARD_CAP_SHARES). */
export const STOCK_TOKEN_KEYED_SHARE = "stock-token-price";

/** The chain's RPC as `rpc(method, params)`: the keyed lane when one is set,
 *  never the public lane then; the public lane only with no key
 *  (src/rpc-terms.js STOCK_TOKEN_RPC_BASIS). Every read whose lane reaches a
 *  capped host takes one unit of the tool's share of that ceiling first (and
 *  one more for each further request it sends: a retry), and gives a unit
 *  back for each request that never left this process; a spent share is the
 *  uncharged 503 naming the next UTC day (shareSpentError). */
export function chainRpc(env = process.env, { jsonRpc = publicJsonRpc } = {}) {
  const network = { name: "robinhood", subdomain: "robinhood-mainnet" };
  const urls = keyedOnlyRpcLanesFor(STOCK_TOKEN_CHAIN, env);
  let capName = null;
  for (const u of urls) {
    try { capName = hardCapNameForHost(new URL(u).host); } catch { capName = null; }
    if (capName) break;
  }
  return async (method, params) => {
    const takenAt = Date.now();
    if (capName && !takeHardCapShare(STOCK_TOKEN_KEYED_SHARE, capName, takenAt)) throw shareSpentError(takenAt);
    // A retry or a further request for the same read takes its own unit.
    const sends = capName ? shareReadSends(STOCK_TOKEN_KEYED_SHARE, capName, takenAt, () => shareSpentError(takenAt)) : null;
    try { return await jsonRpc(network, method, params, { urls, ...(sends ? { sendHooks: sends } : {}) }); }
    catch (e) {
      if (sends) sends.failed(e);
      throw e;
    }
  };
}

const word = (hex) => {
  const d = String(hex ?? "").replace(/^0x/, "");
  return /^[0-9a-fA-F]{64}/.test(d) ? BigInt("0x" + d.slice(0, 64)) : null;
};

/** The token's uiMultiplier (as a Number) and oraclePaused, or nulls with a reason. */
async function readTokenFlags(rpc, token, blockTag) {
  const one = (sel) => rpc("eth_call", [{ to: token, data: sel }, blockTag]).then(word, (e) => {
    // A revert is the contract's answer (no such value); a transport failure
    // is the upstream's, and fails the call like any other read.
    if (Number(e?.statusCode) === 502 && /revert/i.test(String(e?.message))) return null;
    throw e;
  });
  const [m, p] = await Promise.all([one(SEL_UI_MULTIPLIER), one(SEL_ORACLE_PAUSED)]);
  const uiMultiplier = m != null && m > 0n ? Number((Number(m) / 1e18).toPrecision(18)) : null;
  return { uiMultiplier, oraclePaused: p == null ? null : p !== 0n };
}
/** The input checks of stock-token-price, run before payment and before any source is read. */
function readStockTokenPriceInput(input) {
  const t = pickSymbol(input?.symbol);
  return { t };
}

/** The answer for one symbol. `rpc` is injectable for the offline suite. */
export async function stockTokenPrice(input, { rpc = chainRpc(), bars = readStockSwapBody, nowMs = Date.now } = {}) {
  const { t } = readStockTokenPriceInput(input);
  const q = STOCK_TOKEN_QUOTE;
  const stored = Promise.resolve().then(() => bars()).catch(() => null);
  const head = await readHeadBlock(rpc);
  const pools = t.pools.map((p) => ({
    pool: p.pool, fee: p.fee,
    token0: p.baseIsToken0 ? t.token : q.address,
    token1: p.baseIsToken0 ? q.address : t.token,
    decimals0: p.baseIsToken0 ? BASE_DECIMALS : q.decimals,
    decimals1: p.baseIsToken0 ? q.decimals : BASE_DECIMALS,
  }));
  const [read, flags] = await Promise.all([
    readBestV3PoolPrice({ rpc, base: t.token, pools, head }),
    readTokenFlags(rpc, t.token, head.blockTag),
  ]);
  const best = read.best;
  if (!best) {
    throw bad(`No listed ${t.symbol} pool holds in-range liquidity at block ${read.block}, so no pool price can be read. Retry later.`, 503);
  }
  // Answer the listed (checksummed) spelling of each pool address.
  const listed = (a) => t.pools.find((p) => p.pool.toLowerCase() === a)?.pool || a;
  const shareEquivalentPrice = flags.uiMultiplier ? Number((best.price / flags.uiMultiplier).toPrecision(10)) : null;
  const s24 = stats24hFromBody(await stored, best.pool, { asOfTs: Math.floor(Date.parse(read.asOf) / 1000), price: best.price, nowTs: Math.floor(nowMs() / 1000) });
  return {
    symbol: t.symbol,
    token: t.token,
    chain: STOCK_TOKEN_CHAIN,
    chainName: STOCK_TOKEN_CHAIN_NAME,
    venue: "uniswap-v3",
    pool: listed(best.pool),
    feeTier: best.fee,
    quoteAsset: q.symbol,
    quoteToken: q.address,
    price: best.price,
    priceUnit: `${q.symbol} per ${t.symbol} token`,
    uiMultiplier: flags.uiMultiplier,
    shareEquivalentPrice,
    shareEquivalentBasis: shareEquivalentPrice == null
      ? "not derived: the token contract answered no uiMultiplier"
      : "derived: price divided by uiMultiplier, the token contract's shares-per-token value; not a quote for the share",
    oraclePaused: flags.oraclePaused,
    liquidityUsd: best.liquidityUsd,
    liquidityBasis: `the pool's ${q.symbol} balance plus its token balance valued at the pool price, in ${q.symbol}; it includes positions outside the current price, so it is not the depth available at this price`,
    thinLiquidity: best.liquidityUsd < THIN_LIQUIDITY_USD,
    thinLiquidityFloorUsd: THIN_LIQUIDITY_USD,
    pools: read.pools.map((p) => ({ pool: listed(p.pool), feeTier: p.fee, price: p.price, liquidityUsd: p.liquidityUsd, inRangeLiquidity: p.usable })),
    change24h: s24.change24h,
    change24hPct: s24.change24hPct,
    volume24h: s24.volume24h,
    volume24hUnit: q.symbol,
    high24h: s24.high24h,
    low24h: s24.low24h,
    swaps24h: s24.swaps24h,
    window24hStart: s24.windowStart,
    stats24hBasis: STATS_24H_BASIS,
    stats24hReason: s24.reason,
    block: read.block,
    asOf: read.asOf,
    source: "onchain",
    isExchangePrice: false,
    consolidated: false,
    tokenIssuer: STOCK_TOKEN_ISSUER,
    holderRestriction: HOLDER_RESTRICTION,
    label: stockTokenLabel(t.symbol),
  };
}


/** Days asked: an integer from 1; above the maximum it is clamped and said so. */
function pickDays(raw) {
  if (raw == null || raw === "") return { days: HISTORY_DEFAULT_DAYS, clamp: {} };
  const s = String(raw).trim();
  if (!/^\d{1,6}$/.test(s) || Number(s) < 1) throw bad(`"days" must be a whole number from 1 to ${HISTORY_MAX_DAYS}`);
  const n = Number(s);
  return { days: Math.min(n, HISTORY_MAX_DAYS), clamp: clampFields(n, HISTORY_MAX_DAYS, "days") };
}
const iso = (ts) => (ts == null ? null : new Date(ts * 1000).toISOString());
/** The input checks of stock-token-history, run before payment and before any source is read. */
function readStockTokenHistoryInput(input) {
  const t = pickSymbol(input?.symbol);
  const { days, clamp } = pickDays(input?.days);
  return { t, days, clamp };
}

/** Daily bars for one symbol from the stored swap bars. Injectable for the offline suite. */
export async function stockTokenHistory(input, { bars = readStockSwapBody, readerOn = () => stockSwapReaderState().on, readerReason = () => stockSwapReaderState().reason, nowMs = Date.now } = {}) {
  const { t, days, clamp } = readStockTokenHistoryInput(input);
  const q = STOCK_TOKEN_QUOTE;
  const body = await Promise.resolve().then(() => bars()).catch(() => null);
  const h = historyFromBody(body, t.pools, { days, nowTs: Math.floor(nowMs() / 1000) });
  if (!h.coveredDays && readerOn()) {
    throw bad(`The ${t.symbol} swap bars for the last ${days} UTC days are still being built from the chain on this server, so there is nothing to answer yet. Retry in a few minutes.`, 503);
  }
  // Nothing covered and no reader to build it: never a charged answer with
  // empty bars. An uncharged 503 that says why.
  if (!h.coveredDays) {
    const why = String(readerReason?.() || "").replace(/[^\x20-\x7e]/g, "").slice(0, 120);
    throw Object.assign(bad(`No ${t.symbol} swap bars are stored on this server and its swap reader does not run here${why ? ` (${why})` : ""}, so there is nothing to answer.${notChargedHere()}`, 503), { attribution: "ours", reason: "history_reader_off" });
  }
  const short = h.coveredDays < days;
  return {
    symbol: t.symbol,
    token: t.token,
    chain: STOCK_TOKEN_CHAIN,
    chainName: STOCK_TOKEN_CHAIN_NAME,
    venue: "uniswap-v3",
    pool: h.pool ? h.pool.pool : null,
    feeTier: h.pool ? h.pool.fee : null,
    poolRule: HISTORY_POOL_RULE,
    quoteAsset: q.symbol,
    quoteToken: q.address,
    priceUnit: `${q.symbol} per ${t.symbol} token`,
    interval: "1d",
    timezone: "UTC",
    days,
    ...clamp,
    bars: h.bars,
    barsBasis: HISTORY_BARS_BASIS,
    pools: h.pools,
    coverageStart: iso(h.coverageStart),
    coverageEnd: iso(h.coverageEnd),
    coverageStartBlock: h.coverageStartBlock,
    coverageEndBlock: h.coverageEndBlock,
    coveredDays: h.coveredDays,
    ...partialFields(days, h.coveredDays),
    partial: short,
    partialReason: !short ? null
      : h.coverageStart == null ? "the swap reader has stored no coverage on this server, so no day is covered"
        : "the stored swap coverage starts after the first asked day: days before coverageStart are not covered, which is not the same as no swaps",
    source: "onchain-swaps",
    isExchangePrice: false,
    consolidated: false,
    tokenIssuer: STOCK_TOKEN_ISSUER,
    holderRestriction: HOLDER_RESTRICTION,
    label: stockTokenHistoryLabel(t.symbol),
  };
}

export const STOCK_TOKEN_TOOLS = [
  {
    route: "GET /api/stock-token-price",
    name: "Tokenized stock token pool price",
    slug: "stock-token-price",
    category: "crypto",
    price: "$0.002",
    description:
      `Price of a listed tokenized-stock token on ${STOCK_TOKEN_CHAIN_NAME} (${STOCK_TOKEN_CHAIN}), read from our own eth_call reads of its Uniswap v3 USDG pools at one block: the deepest pool's price in USDG, a derived share-equivalent price (price divided by the token's uiMultiplier), the token's oraclePaused flag, the pool's balances valued at its price, and a thin-liquidity flag. 24-hour change, USDG volume, high and low come from our stored swap bars when they span the window; otherwise each is null and stats24hReason says why. A token price, not an exchange price or the consolidated tape; it trades around the clock and can differ from the share price. Information only, not investment advice. ?symbol=NVDA`,
    tags: ["crypto", "onchain", "tokenized-stocks", "stock-token", "uniswap", "dex", "pool", "price", "evm", "usdg"],
    upstreamHosts: ["robinhood-rpc.publicnode.com"],
    discovery: {
      input: { symbol: "NVDA" },
      inputSchema: {
        properties: {
          symbol: { type: "string", enum: [...STOCK_TOKEN_SYMBOLS], description: "The token's symbol, one of the listed tokens." },
        },
        required: ["symbol"],
      },
      output: {
        example: {
          symbol: "NVDA",
          token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
          chain: STOCK_TOKEN_CHAIN,
          chainName: STOCK_TOKEN_CHAIN_NAME,
          venue: "uniswap-v3",
          pool: "0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3",
          feeTier: 500,
          quoteAsset: "USDG",
          quoteToken: STOCK_TOKEN_QUOTE.address,
          price: 148.2953993,
          priceUnit: "USDG per NVDA token",
          uiMultiplier: 1.0007751591646306,
          shareEquivalentPrice: 148.1805358,
          shareEquivalentBasis: "derived: price divided by uiMultiplier, the token contract's shares-per-token value; not a quote for the share",
          oraclePaused: false,
          liquidityUsd: 1841818.77,
          liquidityBasis: "the pool's USDG balance plus its token balance valued at the pool price, in USDG; it includes positions outside the current price, so it is not the depth available at this price",
          thinLiquidity: false,
          thinLiquidityFloorUsd: THIN_LIQUIDITY_USD,
          pools: [
            { pool: "0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3", feeTier: 500, price: 148.2953993, liquidityUsd: 1841818.77, inRangeLiquidity: true },
            { pool: "0xB944cec30Bd4175855215D767ADC81F39e5f7E2B", feeTier: 3000, price: 147.9617801, liquidityUsd: 205558.32, inRangeLiquidity: true },
            { pool: "0xc277560DF3689A401bA7deDd7626168b234Ceb5e", feeTier: 10000, price: 148.1627908, liquidityUsd: 121926.33, inRangeLiquidity: true },
          ],
          change24h: null,
          change24hPct: null,
          volume24h: null,
          volume24hUnit: "USDG",
          high24h: null,
          low24h: null,
          swaps24h: null,
          window24hStart: null,
          stats24hBasis: STATS_24H_BASIS,
          stats24hReason: "the stored swap coverage starts inside the last 24 hours",
          block: 125260074,
          asOf: "2026-11-28T20:04:40.000Z",
          source: "onchain",
          isExchangePrice: false,
          consolidated: false,
          tokenIssuer: STOCK_TOKEN_ISSUER,
          holderRestriction: HOLDER_RESTRICTION,
          label: stockTokenLabel("NVDA"),
        },
      },
    },
    validateInput: readStockTokenPriceInput,
    handler: (i) => stockTokenPrice(i),
  },
  {
    route: "GET /api/stock-token-history",
    name: "Tokenized stock token daily bars",
    slug: "stock-token-history",
    category: "crypto",
    price: "$0.002",
    description:
      `Daily UTC open, high, low, close and volume for a listed tokenized-stock token on ${STOCK_TOKEN_CHAIN_NAME} (${STOCK_TOKEN_CHAIN}), built from our own reads of its Uniswap v3 USDG pools' Swap events by a background reader. Bars are for ${HISTORY_POOL_RULE}, in USDG per token, with USDG and token volume, swap count and first and last block. ${HISTORY_BARS_BASIS} coverageStart says how far back the stored bars go; when coverage is shorter than the days asked, partial is true with the reason. A token price, not an exchange price or the consolidated tape. Information only, not investment advice. ?symbol=NVDA&days=7`,
    tags: ["crypto", "onchain", "tokenized-stocks", "stock-token", "uniswap", "dex", "ohlc", "history", "candles", "usdg"],
    discovery: {
      input: { symbol: "NVDA", days: 7 },
      inputSchema: {
        properties: {
          symbol: { type: "string", enum: [...STOCK_TOKEN_SYMBOLS], description: "The token's symbol, one of the listed tokens." },
          days: { type: "integer", minimum: 1, maximum: HISTORY_MAX_DAYS, default: HISTORY_DEFAULT_DAYS, description: `UTC days back from today, today included (default ${HISTORY_DEFAULT_DAYS}, at most ${HISTORY_MAX_DAYS}).` },
        },
        required: ["symbol"],
      },
      // The answer this handler gives for a stored body (scripts/test-stock-token-history.js
      // rebuilds it and compares the whole object). The keyless lane serves no
      // historical logs, so the bars' prices and volumes are illustrative; the
      // last close is the 500 pool's recorded spot price at coverageEndBlock
      // (scripts/fixtures/stock-pool-reads.json), and every block number sits in
      // its UTC day at the chain's recorded block rate.
      output: {
        example: {
          symbol: "NVDA",
          token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
          chain: STOCK_TOKEN_CHAIN,
          chainName: STOCK_TOKEN_CHAIN_NAME,
          venue: "uniswap-v3",
          pool: "0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3",
          feeTier: 500,
          poolRule: HISTORY_POOL_RULE,
          quoteAsset: "USDG",
          quoteToken: STOCK_TOKEN_QUOTE.address,
          priceUnit: "USDG per NVDA token",
          interval: "1d",
          timezone: "UTC",
          days: 7,
          bars: [
            { date: "2026-11-27", open: 147.41, high: 148.9, low: 146.88, close: 148.12, volumeQuote: 18250.4, volumeBase: 123.31, swaps: 41, firstBlock: 123893756, lastBlock: 124632623, complete: true },
            { date: "2026-11-28", open: 148.12, high: 148.61, low: 147.7, close: 148.3342866, volumeQuote: 9120.75, volumeBase: 61.5, swaps: 19, firstBlock: 124643183, lastBlock: 125258543, complete: false },
          ],
          barsBasis: HISTORY_BARS_BASIS,
          pools: [
            { pool: "0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3", feeTier: 500, volumeQuote: 27371.15, swaps: 60 },
            { pool: "0xB944cec30Bd4175855215D767ADC81F39e5f7E2B", feeTier: 3000, volumeQuote: 4102.2, swaps: 12 },
            { pool: "0xc277560DF3689A401bA7deDd7626168b234Ceb5e", feeTier: 10000, volumeQuote: 0, swaps: 0 },
          ],
          coverageStart: "2026-11-27T00:00:00.000Z",
          coverageEnd: "2026-11-28T20:02:35.000Z",
          coverageStartBlock: 123892118,
          coverageEndBlock: 125258948,
          coveredDays: 2,
          returned: 2,
          matched: 7,
          complete: false,
          truncated: true,
          partial: true,
          partialReason: "the stored swap coverage starts after the first asked day: days before coverageStart are not covered, which is not the same as no swaps",
          source: "onchain-swaps",
          isExchangePrice: false,
          consolidated: false,
          tokenIssuer: STOCK_TOKEN_ISSUER,
          holderRestriction: HOLDER_RESTRICTION,
          label: stockTokenHistoryLabel("NVDA"),
        },
      },
    },
    validateInput: readStockTokenHistoryInput,
    handler: (i) => stockTokenHistory(i),
  },
];

underBudgetAll(STOCK_TOKEN_TOOLS, PAYMENT_WINDOW_BUDGET_MS);
