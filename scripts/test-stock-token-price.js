// scripts/test-stock-token-price.js
// Offline suite for src/onchain-pool-price.js and src/tools/stock-token-kit.js.
// No network: the RPC is a stub answering from recorded eth_call results
// (scripts/fixtures/stock-pool-reads.json, read on Robinhood Chain).
//
// Pins:
//   * sqrtPriceX96 -> price with both decimals, in both token orders;
//   * every answer carries the token-price label and flags, and no link;
//   * thinLiquidity on a low-liquidity pool; no usable pool -> 503;
//   * an unknown symbol -> 400 naming the field, before any read;
//   * an RPC failure -> a 5xx (never a 2xx, so never charged);
//   * every eth_call is pinned to the block the answer names;
//   * the curated list: checksum-valid addresses, each checked against the
//     recorded chain answers (symbol, decimals, pool tokens, fee, factory,
//     the factory's getPool), and the tool is wallet-only.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { getAddress } from "viem";
import {
  priceFromSqrtPriceX96, readV3PoolPrice, findV3Pools, unitsOf, V3_SELECTORS,
} from "../src/onchain-pool-price.js";
import {
  STOCK_TOKENS, STOCK_TOKEN_TOOLS, STOCK_TOKEN_QUOTE, STOCK_TOKEN_V3_FACTORY, THIN_LIQUIDITY_USD,
  HOLDER_RESTRICTION, stockTokenLabel, stockTokenPrice, chainRpc, STOCK_TOKEN_KEYED_SHARE,
} from "../src/tools/stock-token-kit.js";
import { hardCapShareStatus, _resetHardCaps, HARD_CAP_SHARES } from "../src/upstream-hard-caps.js";
import { __test as dexTest } from "../src/tools/dex-kit.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";

let fail = 0, pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };
const near = (a, b, rel = 1e-9) => Math.abs(a - b) <= Math.abs(b) * rel;

const FIX = JSON.parse(readFileSync(new URL("./fixtures/stock-pool-reads.json", import.meta.url), "utf8"));
const key = (to, data) => `${String(to).toLowerCase()}|${String(data).toLowerCase()}`;
const HEAD_TAG = "0x" + Number.parseInt(FIX.head.number, 16).toString(16);

/** A stub RPC over the fixture; `override(to, data)` may replace an answer. */
function stubRpc({ override = null, seen = [] } = {}) {
  return async (method, params) => {
    seen.push({ method, params });
    if (method === "eth_getBlockByNumber") return FIX.head;
    if (method !== "eth_call") throw Object.assign(new Error(`unexpected ${method}`), { statusCode: 500 });
    const { to, data } = params[0];
    if (override) { const o = override(to.toLowerCase(), data.toLowerCase()); if (o !== undefined) return o; }
    const v = FIX.calls[key(to, data)];
    if (v === undefined) throw Object.assign(new Error(`no recorded answer for ${key(to, data)}`), { statusCode: 500 });
    return v;
  };
}
const pad = (a) => a.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const uintWord = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const decodeString = (hex) => { const d = hex.slice(2); const len = Number(BigInt("0x" + d.slice(64, 128))); return Buffer.from(d.slice(128, 128 + len * 2), "hex").toString("utf8"); };
const word0 = (hex) => BigInt("0x" + hex.slice(2, 66));
const addrWord = (hex) => "0x" + hex.slice(26, 66).toLowerCase();

function bigSqrt(n) {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}

// ---------------------------------------------------------------------------
// 1. sqrtPriceX96 -> price, both orders, both decimals
// ---------------------------------------------------------------------------
{
  // A token of 18 decimals worth 150 units of a 6-decimal quote.
  // Token is token1: token1_raw per token0_raw = 1e18 / (150 * 1e6).
  const spBase1 = bigSqrt(((10n ** 18n) << 192n) / (150n * 10n ** 6n));
  const p1 = priceFromSqrtPriceX96(spBase1, { decimals0: 6, decimals1: 18, baseIsToken0: false });
  ok(near(p1, 150, 1e-8), `token1 base (quote 6 dec token0, base 18 dec token1): 150 (got ${p1})`);
  // Token is token0: token1_raw per token0_raw = 150e6 / 1e18.
  const spBase0 = bigSqrt(((150n * 10n ** 6n) << 192n) / 10n ** 18n);
  const p0 = priceFromSqrtPriceX96(spBase0, { decimals0: 18, decimals1: 6, baseIsToken0: true });
  ok(near(p0, 150, 1e-8), `token0 base (base 18 dec token0, quote 6 dec token1): 150 (got ${p0})`);
  // The same pool read from the other side is the reciprocal.
  const inv = priceFromSqrtPriceX96(spBase1, { decimals0: 6, decimals1: 18, baseIsToken0: true });
  ok(near(inv, 1 / 150, 1e-8), `the quote priced in the base is the reciprocal (got ${inv})`);
  // Swapping the decimals changes the answer (the decimals are applied).
  const wrong = priceFromSqrtPriceX96(spBase1, { decimals0: 18, decimals1: 6, baseIsToken0: false });
  ok(!near(wrong, 150, 1e-3), "decimals are applied per side, not ignored");
  ok(priceFromSqrtPriceX96(0n, { decimals0: 6, decimals1: 18, baseIsToken0: false }) === null, "a zero sqrtPriceX96 has no price");
  ok(unitsOf(1234567n, 6) === 1.234567 && unitsOf(5n * 10n ** 17n, 18) === 0.5, "raw amounts convert to whole units");
  // Cross-check against dex-kit's independent math on the recorded NVDA pool
  // (USDG token0, NVDA token1): dex-kit gives NVDA per USDG.
  const nvdaPool = STOCK_TOKENS.find((t) => t.symbol === "NVDA").pools[0].pool;
  const sp = word0(FIX.calls[key(nvdaPool, V3_SELECTORS.slot0)]);
  const ours = priceFromSqrtPriceX96(sp, { decimals0: 6, decimals1: 18, baseIsToken0: false });
  const theirs = 1 / dexTest.priceFromSqrt(sp, 6, 18);
  ok(near(ours, theirs, 1e-6) && ours > 1, `recorded NVDA pool price agrees with dex-kit's math (${ours} vs ${theirs})`);
}

// ---------------------------------------------------------------------------
// 2. Every listed symbol answers with the label and flags, pinned to one block
// ---------------------------------------------------------------------------
for (const t of STOCK_TOKENS) {
  const seen = [];
  const a = await stockTokenPrice({ symbol: t.symbol.toLowerCase() }, { rpc: stubRpc({ seen }), bars: async () => null });
  const tag = `${t.symbol}:`;
  ok(a.symbol === t.symbol && a.token === t.token, `${tag} symbol and token`);
  ok(a.chain === "eip155:4663" && a.chainName === "Robinhood Chain" && a.venue === "uniswap-v3", `${tag} chain and venue`);
  ok(a.quoteAsset === "USDG" && a.quoteToken === STOCK_TOKEN_QUOTE.address, `${tag} quote asset`);
  ok(typeof a.price === "number" && a.price > 1 && a.price < 100000, `${tag} price in USDG (${a.price})`);
  ok(t.pools.some((p) => p.pool === a.pool), `${tag} pool is a listed one`);
  ok(a.source === "onchain" && a.isExchangePrice === false && a.consolidated === false, `${tag} source onchain, not an exchange price, not consolidated`);
  ok(a.tokenIssuer === "Robinhood Assets (Jersey) Limited", `${tag} token issuer`);
  ok(a.holderRestriction === HOLDER_RESTRICTION && HOLDER_RESTRICTION.startsWith("Issuer states ") && ["United States", "US persons", "Canada", "United Kingdom", "Switzerland", "Cuba", "Belarus", "Iran", "North Korea", "Russia", "Syria", "Ukraine", "South Sudan", "Sudan", "Myanmar", "Venezuela"].every((j) => HOLDER_RESTRICTION.includes(j)), `${tag} holder restriction names every jurisdiction the issuer lists`);
  ok(a.label === stockTokenLabel(t.symbol) && a.label.startsWith(`Price of the ${t.symbol} token on Robinhood Chain, from Uniswap v3 pool state at one block.`) && !/\bswaps?\b/i.test(a.label) && a.label.includes("not an exchange price or the consolidated tape") && a.label.endsWith("Information only, not investment advice."), `${tag} label sentence`);
  ok(typeof a.uiMultiplier === "number" && a.uiMultiplier >= 1 && a.shareEquivalentPrice != null && near(a.shareEquivalentPrice, a.price / a.uiMultiplier, 1e-8), `${tag} share-equivalent price = price / uiMultiplier`);
  ok(/^derived: /.test(a.shareEquivalentBasis) && /not a quote for the share$/.test(a.shareEquivalentBasis), `${tag} share-equivalent price labeled derived and not a quote for the share`);
  ok(a.oraclePaused === false, `${tag} oraclePaused read`);
  ok(typeof a.liquidityUsd === "number" && a.liquidityUsd > 0 && a.thinLiquidity === (a.liquidityUsd < THIN_LIQUIDITY_USD) && a.thinLiquidityFloorUsd === THIN_LIQUIDITY_USD, `${tag} liquidity and thin flag agree`);
  ok(a.pools.length === t.pools.length && a.pools.every((p) => p.liquidityUsd <= a.liquidityUsd || !p.inRangeLiquidity), `${tag} best pool is the deepest usable`);
  ok(a.block === Number.parseInt(FIX.head.number, 16) && a.asOf === new Date(Number.parseInt(FIX.head.timestamp, 16) * 1000).toISOString(), `${tag} block and asOf from the head block`);
  const calls = seen.filter((s) => s.method === "eth_call");
  ok(calls.length > 0 && calls.every((s) => s.params[1] === HEAD_TAG), `${tag} every eth_call pinned to the answer's block`);
  const text = JSON.stringify(a);
  ok(!/https?:|www\.|\b(buy|mint|purchase|trade now|recommended|safe|fair value)\b/i.test(text), `${tag} answer holds no link and no offer words`);
  ok(!/\b(stock price|real-time|tracks)\b/i.test(text), `${tag} answer never calls itself the stock's price`);
  ok(a.change24h === null && a.volume24h === null && a.high24h === null && a.low24h === null && typeof a.stats24hReason === "string" && a.stats24hReason.length > 0, `${tag} with no stored swap bars the 24-hour figures are null with the reason, never invented`);
}
{
  const nvda = await stockTokenPrice({ symbol: "NVDA" }, { rpc: stubRpc() });
  const spy = await stockTokenPrice({ symbol: "SPY" }, { rpc: stubRpc() });
  ok(nvda.thinLiquidity === false && spy.thinLiquidity === true, "recorded pools: NVDA is not thin, SPY is thin");
}

// ---------------------------------------------------------------------------
// 3. Low liquidity: tiny balances -> thinLiquidity true
// ---------------------------------------------------------------------------
{
  const t = STOCK_TOKENS.find((x) => x.symbol === "NVDA");
  const pools = new Set(t.pools.map((p) => p.pool.toLowerCase()));
  const tiny = (to, data) => {
    if (data.startsWith(V3_SELECTORS.balanceOf) && pools.has("0x" + data.slice(-40))) return uintWord(to === STOCK_TOKEN_QUOTE.address.toLowerCase() ? 500n * 10n ** 6n : 3n * 10n ** 18n);
    return undefined;
  };
  const a = await stockTokenPrice({ symbol: "NVDA" }, { rpc: stubRpc({ override: tiny }) });
  ok(a.thinLiquidity === true && a.liquidityUsd < THIN_LIQUIDITY_USD && a.liquidityUsd > 500, `a low-liquidity pool reads thin (liquidityUsd ${a.liquidityUsd})`);
  ok(typeof a.price === "number" && a.label === stockTokenLabel("NVDA"), "a thin answer still carries price and label");
}

// ---------------------------------------------------------------------------
// 4. No pool with in-range liquidity -> 503; a dead pool never wins
// ---------------------------------------------------------------------------
{
  const t = STOCK_TOKENS.find((x) => x.symbol === "NVDA");
  const pools = new Set(t.pools.map((p) => p.pool.toLowerCase()));
  let err = null;
  try { await stockTokenPrice({ symbol: "NVDA" }, { rpc: stubRpc({ override: (to, data) => (pools.has(to) && data === V3_SELECTORS.liquidity ? uintWord(0) : undefined) }) }); } catch (e) { err = e; }
  ok(err && err.statusCode === 503, `no in-range liquidity in any listed pool -> 503 (got ${err?.statusCode})`);
  // Only the deepest pool is dead: the answer moves to the next one.
  const deepest = t.pools[0].pool.toLowerCase();
  const a = await stockTokenPrice({ symbol: "NVDA" }, { rpc: stubRpc({ override: (to, data) => (to === deepest && data === V3_SELECTORS.liquidity ? uintWord(0) : undefined) }) });
  ok(a.pool.toLowerCase() !== deepest && a.pools.find((p) => p.pool.toLowerCase() === deepest).inRangeLiquidity === false, "a pool with no in-range liquidity is never the priced pool");
}

// ---------------------------------------------------------------------------
// 5. Unknown symbol -> 400 naming the field, before any read
// ---------------------------------------------------------------------------
for (const bad of ["XYZQ", "", "nvda; drop", { toString: 1 }, null, "A".repeat(500)]) {
  const seen = [];
  let err = null;
  try { await stockTokenPrice({ symbol: bad }, { rpc: stubRpc({ seen }) }); } catch (e) { err = e; }
  const label = typeof bad === "string" ? JSON.stringify(bad.slice(0, 12)) : String(typeof bad);
  ok(err && err.statusCode === 400 && /"symbol"/.test(err.message), `symbol ${label} -> 400 naming "symbol"`);
  ok(err && !/https?:|buy|swap|mint|purchase/i.test(err.message) && err.message.length < 400, `symbol ${label}: the refusal lists nothing purchase-related`);
  ok(seen.length === 0, `symbol ${label}: refused before any chain read`);
}
{
  let err = null;
  try { await STOCK_TOKEN_TOOLS[0].handler({ symbol: "NOPE" }); } catch (e) { err = e; }
  ok(err && err.statusCode === 400, "the catalog handler refuses an unknown symbol with 400");
}

// ---------------------------------------------------------------------------
// 6. RPC failure -> 5xx (a 2xx is the only charged answer)
// ---------------------------------------------------------------------------
for (const [name, rpc] of [
  ["head read unavailable (503)", async () => { throw Object.assign(new Error("Chain RPC did not respond"), { statusCode: 503 }); }],
  ["every lane refused (502)", async (m) => { if (m === "eth_getBlockByNumber") return FIX.head; throw Object.assign(new Error("RPC upstream unavailable for robinhood"), { statusCode: 502 }); }],
  ["empty eth_call answer", async (m) => (m === "eth_getBlockByNumber" ? FIX.head : "0x")],
  ["no head block", async (m) => (m === "eth_getBlockByNumber" ? null : "0x")],
  ["uiMultiplier read times out (transport, not a revert)", stubRpc({ override: (to, data) => { if (data === "0xa60bf13d") throw Object.assign(new Error("Chain RPC did not respond"), { statusCode: 503 }); return undefined; } })],
  ["slot0 fails mid-read", stubRpc({ override: (to, data) => { if (data === V3_SELECTORS.slot0) throw Object.assign(new Error("timeout"), { statusCode: 504 }); return undefined; } })],
]) {
  let err = null, out = null;
  try { out = await stockTokenPrice({ symbol: "TSLA" }, { rpc }); } catch (e) { err = e; }
  ok(!out && err && Number(err.statusCode) >= 500, `${name} -> ${err?.statusCode} (5xx, uncharged)`);
}
{
  // A revert on uiMultiplier is the contract's answer: no derived price, still a 200.
  const rv = stubRpc({ override: (to, data) => { if (data === "0xa60bf13d") throw Object.assign(new Error("Node error: execution reverted"), { statusCode: 502 }); return undefined; } });
  const a = await stockTokenPrice({ symbol: "AAPL" }, { rpc: rv });
  ok(a.uiMultiplier === null && a.shareEquivalentPrice === null && /^not derived/.test(a.shareEquivalentBasis) && typeof a.price === "number", "a reverted uiMultiplier gives no derived price, the pool price still answers");
}

// ---------------------------------------------------------------------------
// 7. Generic module: pool read without known immutables, factory lookup
// ---------------------------------------------------------------------------
{
  const t = STOCK_TOKENS.find((x) => x.symbol === "TSLA");
  const p = t.pools[1];
  const r = await readV3PoolPrice({ rpc: stubRpc(), pool: p.pool, base: t.token, blockTag: HEAD_TAG });
  ok(r.baseIsToken0 === p.baseIsToken0 && r.decimals0 === 18 && r.decimals1 === 6 && r.usable && r.price > 1, "readV3PoolPrice reads token0/token1/decimals when not given");
  const found = await findV3Pools({ rpc: stubRpc(), factory: STOCK_TOKEN_V3_FACTORY, tokenA: t.token, tokenB: STOCK_TOKEN_QUOTE.address, fees: t.pools.map((x) => x.fee), blockTag: HEAD_TAG });
  ok(found.length === t.pools.length && found.every((f, i) => f.pool === t.pools[i].pool.toLowerCase()), "findV3Pools resolves the listed pools through the factory");
  let err = null;
  try { await readV3PoolPrice({ rpc: stubRpc(), pool: p.pool, base: STOCK_TOKENS[0].token, blockTag: HEAD_TAG }); } catch (e) { err = e; }
  ok(err && err.statusCode === 400, "a base token the pool does not hold is refused");
}

// ---------------------------------------------------------------------------
// 8. The curated list against the recorded chain answers
// ---------------------------------------------------------------------------
const cs = (a) => { try { return getAddress(a) === a; } catch { return false; } };
ok(cs(STOCK_TOKEN_V3_FACTORY) && cs(STOCK_TOKEN_QUOTE.address), "factory and USDG addresses are checksum-valid");
ok(decodeString(FIX.calls[key(STOCK_TOKEN_QUOTE.address, V3_SELECTORS.symbol)]) === "USDG" && Number(word0(FIX.calls[key(STOCK_TOKEN_QUOTE.address, V3_SELECTORS.decimals)])) === STOCK_TOKEN_QUOTE.decimals, "USDG: symbol() and decimals() recorded");
ok(dexTest.V3_FACTORY.robinhood === STOCK_TOKEN_V3_FACTORY, "dex-kit lists the same verified factory for robinhood");
ok(new Set(STOCK_TOKENS.map((t) => t.symbol)).size === STOCK_TOKENS.length && STOCK_TOKENS.length >= 10, `${STOCK_TOKENS.length} distinct symbols listed`);
for (const t of STOCK_TOKENS) {
  ok(cs(t.token) && t.pools.every((p) => cs(p.pool)), `${t.symbol}: token and pool addresses checksum-valid`);
  ok(decodeString(FIX.calls[key(t.token, V3_SELECTORS.symbol)]) === t.symbol, `${t.symbol}: token symbol() is ${t.symbol}`);
  ok(Number(word0(FIX.calls[key(t.token, V3_SELECTORS.decimals)])) === 18, `${t.symbol}: token decimals() 18`);
  for (const p of t.pools) {
    const t0 = addrWord(FIX.calls[key(p.pool, V3_SELECTORS.token0)]), t1 = addrWord(FIX.calls[key(p.pool, V3_SELECTORS.token1)]);
    const base = t.token.toLowerCase(), q = STOCK_TOKEN_QUOTE.address.toLowerCase();
    ok(p.baseIsToken0 ? (t0 === base && t1 === q) : (t0 === q && t1 === base), `${t.symbol} ${p.fee}: pool tokens match the listed order`);
    ok(Number(word0(FIX.calls[key(p.pool, V3_SELECTORS.fee)])) === p.fee, `${t.symbol} ${p.fee}: pool fee()`);
    ok(addrWord(FIX.calls[key(p.pool, V3_SELECTORS.factory)]) === STOCK_TOKEN_V3_FACTORY.toLowerCase(), `${t.symbol} ${p.fee}: pool factory() is the listed factory`);
    const gp = FIX.calls[key(STOCK_TOKEN_V3_FACTORY, V3_SELECTORS.getPool + pad(t.token) + pad(STOCK_TOKEN_QUOTE.address) + pad(p.fee.toString(16)))];
    ok(gp && addrWord(gp) === p.pool.toLowerCase(), `${t.symbol} ${p.fee}: factory getPool answers this pool`);
  }
}

// ---------------------------------------------------------------------------
// 9. Catalog entry
// ---------------------------------------------------------------------------
{
  const def = STOCK_TOKEN_TOOLS[0];
  ok(def.slug === "stock-token-price" && def.route === "GET /api/stock-token-price", "slug and route");
  ok(WALLET_ONLY_SLUGS.has(def.slug) && !FREE_TIER_SLUGS.has(def.slug), "wallet-only, not on the free tier");
  ok(!/robinhood/i.test(def.slug) && !/robinhood/i.test(def.name), "the chain's name is not in the slug or tool name");
  ok(Array.isArray(def.upstreamHosts) && def.upstreamHosts.some((h) => h === "robinhood-rpc.publicnode.com"), "declares the host it reads through the shared RPC helper");
  const ex = def.discovery.output.example;
  ok(ex.label === stockTokenLabel("NVDA") && ex.isExchangePrice === false && ex.holderRestriction === HOLDER_RESTRICTION, "published example carries the label and flags");
  ok(def.discovery.inputSchema.properties.symbol.enum.includes(def.discovery.input.symbol), "published example symbol is listed");
  ok(!/\b(real-time|live stock|stock price|tracks|buy|safe|recommended)\b/i.test(def.description), "description makes none of the barred claims");
}

// ---------------------------------------------------------------------------
// 10. The tool's bounded share of the keyed lane's daily ceiling
// ---------------------------------------------------------------------------
{
  _resetHardCaps();
  const KEYED = { ALCHEMY_API_KEY: "test-key-not-real" };
  const viaLanes = (seen, lanes = []) => async (network, method, params, { urls }) => { lanes.push(urls); return stubRpc({ seen })(method, params); };
  const share = () => hardCapShareStatus()[STOCK_TOKEN_KEYED_SHARE];
  ok(STOCK_TOKEN_KEYED_SHARE === "stock-token-price" && HARD_CAP_SHARES.some((sh) => sh.name === "stock-token-price" && sh.of === "alchemy" && sh.env === "STOCK_TOKEN_PRICE_KEYED_DAILY_MAX"), "the tool has its own share of the keyed ceiling");
  ok(share().budget === Math.floor(300000 * 0.05), `the share defaults to a twentieth of the keyed ceiling (${share().budget})`);
  const total = HARD_CAP_SHARES.filter((sh) => sh.of === "alchemy").reduce((n, sh) => n + sh.fraction, 0);
  ok(total < 1, `the keyed ceiling's shares together stay under the whole ceiling (${total.toFixed(2)})`);
  const seen = [], lanes = [];
  const before = share().usedToday;
  const r = await stockTokenPrice({ symbol: "NVDA" }, { rpc: chainRpc(KEYED, { jsonRpc: viaLanes(seen, lanes) }), bars: async () => null });
  ok(r.symbol === "NVDA" && lanes.every((u) => u.length && u.every((x) => /alchemy\.com/.test(x))), "with a key, every read goes to the keyed lane");
  ok(seen.length > 0 && share().usedToday - before === seen.length, `each keyed read takes one unit of the share (${share().usedToday - before} units, ${seen.length} reads)`);
  // A read that never left this process gives its unit back.
  const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const atRefuse = share().usedToday;
  let refusedErr = null;
  try { await chainRpc(KEYED, { jsonRpc: async () => { throw refused; } })("eth_blockNumber", []); } catch (e) { refusedErr = e; }
  ok(refusedErr === refused && share().usedToday === atRefuse, "a read refused before it left the process keeps no unit");
  process.env.STOCK_TOKEN_PRICE_KEYED_DAILY_MAX = "0";
  try {
    const seen2 = [];
    let err = null;
    try { await stockTokenPrice({ symbol: "NVDA" }, { rpc: chainRpc(KEYED, { jsonRpc: viaLanes(seen2) }), bars: async () => null }); } catch (e) { err = e; }
    ok(err?.statusCode === 503 && err.shareSpent && Number.isInteger(err.retryAfter) && err.retryAfter >= 1 && err.retryAfter <= 86_400 && /00:00 UTC/.test(err.message) && seen2.length === 0, "a spent share is an uncharged 503 naming the next UTC day, before any read");
    const seen3 = [];
    const keyless = await stockTokenPrice({ symbol: "NVDA" }, { rpc: chainRpc({}, { jsonRpc: viaLanes(seen3) }), bars: async () => null });
    ok(keyless.symbol === "NVDA" && seen3.length > 0, "the public lane (no key) does not draw on the keyed share");
  } finally { delete process.env.STOCK_TOKEN_PRICE_KEYED_DAILY_MAX; }
  _resetHardCaps();

  // Every request the real reader sends to the keyed host takes a unit: a
  // lane that refuses each first attempt (the reader retries once on a single
  // lane) costs two requests and two units per read, a request that never
  // left gives its unit back, and a retry the spent share cannot cover is
  // never sent. The same holds for the wallet tools' reader.
  {
    const realFetch = globalThis.fetch;
    const prevKey = process.env.ALCHEMY_API_KEY;
    process.env.ALCHEMY_API_KEY = "test-key-not-real";
    let sent = 0, mode = "refuse-first";
    const tried = new Set();
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      const id = JSON.stringify(body);
      if (mode === "unreachable-first" && !tried.has(id)) { tried.add(id); throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); }
      if (/alchemy/.test(String(url))) sent++;
      if (mode === "refuse-first" && !tried.has(id)) { tried.add(id); return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 429, message: "Too Many Requests" } }), { status: 429, headers: { "content-type": "application/json" } }); }
      let result;
      if (body.method === "eth_getBlockByNumber") result = FIX.head;
      else if (body.method === "eth_call") result = FIX.calls[key(body.params[0].to, body.params[0].data)];
      else if (body.method === "eth_blockNumber") result = "0x1";
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "content-type": "application/json" } });
    };
    try {
      _resetHardCaps();
      const tool = STOCK_TOKEN_TOOLS.find((t) => t.slug === "stock-token-price");
      const u0 = share().usedToday;
      const r = await tool.handler({ symbol: "NVDA" });
      ok(r.symbol === "NVDA" && sent === 30 && share().usedToday - u0 === sent, `a lane refusing each first attempt: every request sent takes a unit (${sent} sent, ${share().usedToday - u0} units)`);
      mode = "unreachable-first"; tried.clear(); sent = 0;
      const u1 = share().usedToday;
      await chainRpc()("eth_blockNumber", []);
      ok(sent === 1 && share().usedToday - u1 === 1, `a first request that never left gives its unit back; the retry that answered keeps one (${sent} sent, ${share().usedToday - u1} units)`);
      mode = "refuse-first"; tried.clear(); sent = 0;
      process.env.STOCK_TOKEN_PRICE_KEYED_DAILY_MAX = String(share().usedToday + 1);
      let spent = null;
      try { await chainRpc()("eth_blockNumber", []); } catch (e) { spent = e; }
      ok(spent?.statusCode === 503 && spent.shareSpent && sent === 1, `a retry the share cannot cover is refused 503 and never sent (${spent?.statusCode}, ${sent} sent)`);
      delete process.env.STOCK_TOKEN_PRICE_KEYED_DAILY_MAX;
      const { countingRpc } = await import("../src/tools/wallet-evm-reads.js");
      const wshare = () => hardCapShareStatus()["wallet-positions"].usedToday;
      tried.clear(); sent = 0;
      const w0 = wshare();
      const wrpc = countingRpc("ethereum", { share: "wallet-positions" });
      await wrpc("eth_blockNumber", []);
      ok(sent >= 1 && wshare() - w0 === sent, `the wallet tools' reader takes a unit for each request it sends to the keyed host (${sent} sent, ${wshare() - w0} units)`);
    } finally {
      globalThis.fetch = realFetch;
      if (prevKey === undefined) delete process.env.ALCHEMY_API_KEY; else process.env.ALCHEMY_API_KEY = prevKey;
      delete process.env.STOCK_TOKEN_PRICE_KEYED_DAILY_MAX;
      _resetHardCaps();
    }
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
