#!/usr/bin/env node
// The CASHCAT accept on Robinhood Chain (src/cashcat-accept.js,
// src/cashcat-quote.js, the Permit2 path of src/robinhood-relayer.js and
// src/robinhood-cashcat-routing.js), offline:
//
//   node scripts/test-cashcat-accept.js
//
// 1. The amount math: micro-dollars rounded up, CASHCAT units rounded up at
//    18 decimals, TWAP ticks rounded toward minus infinity, a USDG pool and a
//    WETH-hop pool read through a stub RPC.
// 2. No quote, no accept: the switch off, a failed read, a pool under the
//    liquidity floor, spot against TWAP, two paths that disagree, a quote
//    past its age; the USDG accept is offered in every case.
// 3. The accept: last in the list, flat treasury routes only, priced from
//    the USDG accept's own price, the signed amount matched inside the band.
// 4. The boot gate refuses the switch while the Permit2 proxy (or Permit2,
//    or the token) has no code, and on a wrong Permit2 or decimals.
// 5. Our relayer submits exactly the proxy's settle() for the sale's token,
//    owner, nonce and amount to our treasury, and refuses every other shape
//    with nothing sent; success needs the token's Transfer to the treasury.
// 6. The books: a CASHCAT payment books the route's list USD price, never a
//    dollar figure read from its token amount; verify hints name no dollars.
// 7. With the switch off no public surface names CASHCAT (a FREE_MODE boot).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { encodeFunctionResult, parseAbi, decodeFunctionData, getAddress, encodeFunctionData } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { fileURLToPath } from "node:url";

const Q = await import("../src/cashcat-quote.js");
const A = await import("../src/cashcat-accept.js");
const { acceptsForItem } = await import("../src/payments.js");
const { createOwnRelayerClient, permit2TransferProven, RELAYER_PERMIT2_PROXY } = await import("../src/robinhood-relayer.js");
const { withCashcatRouting, guardCashcatFallbacks, CASHCAT_OWN_RELAYER_ONLY } = await import("../src/robinhood-cashcat-routing.js");
const { paidPriceUsd } = await import("../src/paid-price.js");
const { encodePaymentHeader } = await import("../src/payment-header.js");
const { needsOf } = await import("../src/verify-hint.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const RH = "eip155:4663";
const CC = Q.CASHCAT.address;
const TREASURY = "0x00000000000000000000000000000000000ab0de";
const SPEND = "0x0000000000000000000000000000000000005be1";
const settings = { ...Q.cashcatQuoteSettings({}), refreshMs: 0 };

// ---------------------------------------------------------------------------
// 1. Math.
{
  ok(Q.usdMicrosOf("$0.01") === 10_000n && Q.usdMicrosOf("$1") === 1_000_000n, "a price string reads in micro-dollars");
  ok(Q.usdMicrosOf("$0.0000001") === 1n && Q.usdMicrosOf("$0.0012341") === 1_235n, "a fraction of a micro-dollar rounds UP");
  ok(Q.usdMicrosOf("abc") === null && Q.usdMicrosOf("$0") === null, "an unreadable or zero price is no amount");
  // $0.01 at $0.04 per CASHCAT is exactly 0.25 CASHCAT.
  ok(Q.cashcatUnitsFor("$0.01", 0.04) === 250_000_000_000_000_000n, "the amount is price / token price in 18-decimal units");
  // $0.01 at $0.03: 0.3333... rounds UP in the last unit.
  const third = Q.cashcatUnitsFor("$0.01", 0.03);
  ok(third === 333_333_333_333_333_334n, "a repeating amount rounds UP in base units (the payer never pays under the price)");
  ok(Q.cashcatUnitsFor("$0.01", 0) === null && Q.cashcatUnitsFor("$0.01", NaN) === null, "no token price, no amount");
  ok(Q.twapTick([0n, -600n * 105763n - 1n], 600) === -105764 && Q.twapTick([0n, 600n * 5n], 600) === 5, "a TWAP tick rounds toward minus infinity, as the V3 oracle does");
  const p = Q.priceFromTick(-308090, 18, 6);
  ok(p > 0.0417 && p < 0.0418, "a CASHCAT/USDG tick reads as dollars per CASHCAT (18 and 6 decimals)");
  ok(Math.abs(Q.basePrice(4, false) - 0.25) < 1e-12 && Q.basePrice(4, true) === 4, "a pool's price is read from the base token's side");
}

// The stub chain: a factory and three pools whose prices and depths a case sets.
// The pinned pools (src/cashcat-quote.js CASHCAT_POOLS), at their pinned fees.
const POOLS = {
  direct: Q.CASHCAT_POOLS.direct.pool,
  cw: Q.CASHCAT_POOLS.cashcatWeth.pool,
  wu: Q.CASHCAT_POOLS.wethUsdg.pool,
};
const FEES = { direct: Q.CASHCAT_POOLS.direct.fee, cw: Q.CASHCAT_POOLS.cashcatWeth.fee, wu: Q.CASHCAT_POOLS.wethUsdg.fee };
// A pool someone made later at another fee tier, deeper than every pinned one.
const ROGUE = "0x00000000000000000000000000000000000000e9";
const ABI = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function observe(uint32[]) view returns (int56[],uint160[])",
  "function balanceOf(address) view returns (uint256)",
]);
function world(over = {}) {
  // Raw prices token1/token0: CASHCAT(18)/USDG(6), CASHCAT(18)/WETH(18), WETH(18)/USDG(6).
  const w = {
    direct: { token0: CC, raw: 0.042 * 1e6 / 1e18, twapRaw: null, liquidity: 10n ** 18n, counter: Q.ROBINHOOD_USDG, counterBal: 7_000n * 10n ** 6n, exists: true },
    cw: { token0: CC, raw: 0.0000255, twapRaw: null, liquidity: 10n ** 20n, counter: Q.ROBINHOOD_WETH, counterBal: 120n * 10n ** 18n, exists: true },
    wu: { token0: Q.ROBINHOOD_WETH, raw: 1646 * 1e6 / 1e18, twapRaw: null, liquidity: 10n ** 18n, counter: Q.ROBINHOOD_USDG, counterBal: 1_000_000n * 10n ** 6n, exists: true },
    fail: false,
    // rogue: a deeper CASHCAT/USDG pool at the 3000 tier, priced 10x.
    rogue: false,
    // moved: the factory answers another address for a pinned pair and fee.
    moved: null,
  };
  for (const [k, v] of Object.entries(over)) w[k] = typeof v === "object" && v && !Array.isArray(v) ? { ...w[k], ...v } : v;
  const lc = (a) => String(a).toLowerCase();
  const keyOf = { [lc(POOLS.direct)]: "direct", [lc(POOLS.cw)]: "cw", [lc(POOLS.wu)]: "wu", [ROGUE]: "rogue" };
  w.rogueState = { token0: CC, raw: 0.42 * 1e6 / 1e18, twapRaw: null, liquidity: 10n ** 22n, counter: Q.ROBINHOOD_USDG, counterBal: 900_000_000n * 10n ** 6n };
  let calls = 0;
  const read = [];
  const call = async (to, data) => {
    calls++;
    if (w.fail) throw new Error("rpc down");
    const { functionName, args } = decodeFunctionData({ abi: ABI, data });
    const r = (v) => encodeFunctionResult({ abi: ABI, functionName, result: v });
    if (functionName === "getPool") {
      const [a, b, fee] = args.map((x) => (typeof x === "string" ? lc(x) : x));
      const pair = [a, b].sort().join("|");
      const want = (x, y) => [lc(x), lc(y)].sort().join("|");
      // One pool per pair, at its pinned tier; the rogue at 3000.
      if (w.rogue && fee === 3000 && pair === want(CC, Q.ROBINHOOD_USDG)) return r(ROGUE);
      const pairOf = { direct: want(CC, Q.ROBINHOOD_USDG), cw: want(CC, Q.ROBINHOOD_WETH), wu: want(Q.ROBINHOOD_WETH, Q.ROBINHOOD_USDG) };
      if (w.moved && fee === FEES[w.moved] && pair === pairOf[w.moved]) return r(ROGUE);
      if (pair === want(CC, Q.ROBINHOOD_USDG) && fee === FEES.direct && w.direct.exists) return r(POOLS.direct);
      if (pair === want(CC, Q.ROBINHOOD_WETH) && fee === FEES.cw && w.cw.exists) return r(POOLS.cw);
      if (pair === want(Q.ROBINHOOD_WETH, Q.ROBINHOOD_USDG) && fee === FEES.wu && w.wu.exists) return r(POOLS.wu);
      return r("0x0000000000000000000000000000000000000000");
    }
    if (functionName === "balanceOf") {
      const k = keyOf[lc(args[0])];
      const P = k === "rogue" ? w.rogueState : w[k];
      return r(k && lc(P.counter) === lc(to) ? P.counterBal : 0n);
    }
    const k = keyOf[lc(to)];
    read.push(k);
    const P = k === "rogue" ? w.rogueState : w[k];
    if (functionName === "slot0") return r([BigInt(Math.floor(Math.sqrt(P.raw) * 2 ** 96)), Math.floor(Math.log(P.raw) / Math.log(1.0001)), 1, 100, 100, 0, true]);
    if (functionName === "liquidity") return r(P.liquidity);
    if (functionName === "token0") return r(P.token0);
    if (functionName === "observe") {
      const tick = BigInt(Math.floor(Math.log(P.twapRaw ?? P.raw) / Math.log(1.0001)));
      return r([[0n, tick * BigInt(args[0][0])], [0n, 0n]]);
    }
    throw new Error(`unexpected ${functionName}`);
  };
  return { call, calls: () => calls, w, read };
}
const quoteOf = async (over, s = settings) => {
  const W = world(over);
  const q = Q.createCashcatQuoter({ reader: Q.createPoolReader(W.call), settings: s, log: (process.env.CC_DEBUG ? console.log : () => {}) });
  await q.kick();
  return q.current();
};

// ---------------------------------------------------------------------------
// 1b. Pools through the stub RPC.
{
  const both = await quoteOf({});
  ok(both && both.usdPerToken > 0.0419 && both.usdPerToken < 0.04201, "a USDG pool and a WETH hop give a quote (the lower path)");
  ok(both?.path === "hop", "the lower of the two paths is taken (hop at 0.0000255 x 1646 = 0.04197 under 0.042)");
  const directOnly = await quoteOf({ cw: { exists: false } });
  ok(directOnly?.path === "direct" && Math.abs(directOnly.usdPerToken - 0.042) < 0.0001, "a USDG pool alone prices CASHCAT");
  const hopOnly = await quoteOf({ direct: { exists: false } });
  ok(hopOnly?.path === "hop" && Math.abs(hopOnly.usdPerToken - 0.0000255 * 1646) < 0.0001, "a WETH-hop pool alone prices CASHCAT through WETH/USDG");
  ok(Q.cashcatUnitsFor("$0.01", directOnly.usdPerToken) >= 238_000_000_000_000_000n, "the amount for $0.01 at about $0.042 is about 0.238 CASHCAT");
}

// ---------------------------------------------------------------------------
// 2. No quote.
{
  ok((await quoteOf({ fail: true })) === null, "a failed read gives no quote");
  ok((await quoteOf({ direct: { counterBal: 10n * 10n ** 6n }, cw: { exists: false } })) === null, "a USDG pool under the liquidity floor gives no quote");
  ok((await quoteOf({ direct: { exists: false }, cw: { counterBal: 1n * 10n ** 18n } })) === null, "a WETH pool whose WETH side is under the floor gives no quote");
  ok((await quoteOf({ direct: { liquidity: 0n }, cw: { exists: false } })) === null, "a pool with no in-range liquidity (an emptied pool with a stale price) gives no quote");
  ok((await quoteOf({ direct: { raw: 0.06 * 1e6 / 1e18, twapRaw: 0.042 * 1e6 / 1e18 }, cw: { exists: false } })) === null, "a spot price moved away from its TWAP gives no quote");
  ok((await quoteOf({ direct: { raw: 0.05 * 1e6 / 1e18 } })) === null, "two paths that disagree past the spread give no quote");
  ok((await quoteOf({ direct: { exists: false }, cw: { exists: false } })) === null, "no pool gives no quote");
  // Age bound: a quote past maxAge is withdrawn.
  let t = 1_000_000;
  const W = world({});
  const q = Q.createCashcatQuoter({ reader: Q.createPoolReader(W.call), settings: { ...settings, maxAgeMs: 60_000, refreshMs: 30_000 }, now: () => t, log: () => {} });
  await q.kick();
  ok(!!q.current(), "a fresh quote is current");
  t += 61_000;
  ok(q.current() === null, "a quote past its age is not current");
  W.w.fail = true;
  await q.kick();
  ok(q.current() === null, "a failed refresh never revives an expired quote");
  const before = W.calls();
  q.kick(); q.kick();
  ok(W.calls() - before <= 20, "refreshes are bounded by the refresh interval (one per kick window)");
}

// ---------------------------------------------------------------------------
// 2b. Hardening: pinned pools, pinned token code.
{
  // A deeper pool made at another fee tier is never read, so it cannot set the price.
  const W = world({ rogue: true });
  const q = Q.createCashcatQuoter({ reader: Q.createPoolReader(W.call), settings, log: () => {} });
  await q.kick();
  const cur = q.current();
  ok(cur && cur.usdPerToken < 0.043 && !W.read.includes("rogue"), "pinned pools: a deeper pool someone made at another fee tier is never read (the quote stays at the pinned pools' price)");
  // The factory answering another address for a pinned pair: that path is out.
  ok((await quoteOf({ moved: "direct", cw: { exists: false } })) === null, "pinned pools: a pair whose factory answer is not the pinned address gives no quote from it");
  const hopStill = await quoteOf({ moved: "direct" });
  ok(hopStill?.path === "hop", "pinned pools: the other pinned path still prices CASHCAT");
  ok(Object.isFrozen(Q.CASHCAT_POOLS) && Object.values(Q.CASHCAT_POOLS).every((p) => /^0x[0-9a-fA-F]{40}$/.test(p.pool) && Q.V3_FEES.includes(p.fee)), "the pins are frozen addresses at standard fee tiers");

  // The token's code: the pinned code passes, any other code withdraws the quote at once.
  const { readFileSync } = await import("node:fs");
  const realCode = readFileSync(new URL("./fixtures/cashcat-token-code.hex", import.meta.url), "utf8").trim();
  ok(Q.cashcatCodeMatches(realCode) && !Q.cashcatCodeMatches("0x6080") && !Q.cashcatCodeMatches("0x") && !Q.cashcatCodeMatches(null), "the token code check: the pinned code matches, anything else does not");
  let code = realCode, t = 5_000_000;
  const W2 = world({});
  const q2 = Q.createCashcatQuoter({ reader: Q.createPoolReader(W2.call, { codeOf: async () => code }), settings: { ...settings, refreshMs: 1000, discoverMs: 1000 }, now: () => t, log: () => {} });
  await q2.kick();
  ok(!!q2.current(), "the pinned token code: quoted");
  code = "0x6080604052";
  t += 2000;
  await q2.kick();
  ok(q2.current() === null, "changed token code: the quote is withdrawn at once, not left to age out");
  code = realCode; t += 2000;
  await q2.kick();
  ok(!!q2.current(), "the pinned code again: quoted again");
}

// ---------------------------------------------------------------------------
// 3. The accept.
const rails = { evmCaip2: ["eip155:8453", RH], svmCaip2: [], stellarCaip2: [], avmCaip2: [], walletAddress: TREASURY, uptoCaip2: [], gatewayKinds: null };
const plain = { slug: "uuid", price: "$0.01" };
{
  A.__resetCashcat();
  let eligibleOff;
  try { eligibleOff = A.cashcatRouteEligible(plain, { payTo: TREASURY }); } catch (e) { eligibleOff = `threw: ${e.message}`; }
  ok(eligibleOff === false, `switch off: no route is eligible for the CASHCAT accept (${eligibleOff})`);
  let off;
  try { off = acceptsForItem(plain, rails); } catch { off = []; }
  ok(off.length === 2 && !off.some(A.isCashcatOption), "switch off: the accepts are exactly what they were (no CASHCAT)");
  ok(A.robinhoodAssetText("USDG") === "USDG" && JSON.stringify(A.robinhoodAssetsNow()) === '["USDG"]', "switch off: the surfaces' asset text names USDG only");

  let current = { usdPerToken: 0.04, path: "direct", at: Date.now() };
  const quoter = { current: () => current, kick: () => null };
  A.setCashcatAccept({ quoter, treasury: TREASURY });
  const on = acceptsForItem(plain, rails);
  ok(on.length === 3 && A.isCashcatOption(on[2]) && on[2].network === RH && on[2].payTo === TREASURY, "on: the CASHCAT accept is LAST, on 4663, to the treasury");
  ok(on[1].network === RH && !A.isCashcatOption(on[1]), "the USDG accept on 4663 stays before it");
  ok(!acceptsForItem({ ...plain, identityBound: true }, rails).some(A.isCashcatOption), "an identity-bound route gets none");
  ok(!acceptsForItem({ ...plain, quote: () => 0.01 }, rails).some(A.isCashcatOption), "a per-request metered route gets none");
  ok(!acceptsForItem({ slug: "seller-payability", price: "$0.10", spendsOwnWallet: true }, rails).some(A.isCashcatOption), "a lasting-effect route gets none");
  ok(!acceptsForItem(plain, { ...rails, evmCaip2: ["eip155:8453"] }).some(A.isCashcatOption), "no Robinhood rail, no CASHCAT accept");
  ok(acceptsForItem(plain, { ...rails, cashcatWithheld: true }).some(A.isCashcatOption), "no listing-room flag withholds it (the rails' old cashcatWithheld is not read)");
  ok(acceptsForItem(plain, rails).filter(A.isCashcatOption).length === 1, "one CASHCAT accept per route");

  // The option filter: no quote, no option; a quote, the option priced.
  const req = { headers: {} };
  const opts = acceptsForItem(plain, rails);
  current = null;
  ok(A.filterCashcatOptions(opts, req).length === 2, "no current quote: the CASHCAT option is left out of the build (USDG stays)");
  current = { usdPerToken: 0.04, path: "direct", at: Date.now() };
  ok(A.filterCashcatOptions(opts, null).length === 2, "no request at hand: left out");
  const kept = A.filterCashcatOptions(opts, req);
  ok(kept.length === 3 && req.__cashcatQuote?.usdPerToken === 0.04, "a current quote: kept, and the quote is stashed on the request");
  const priced = await kept[2].price({ adapter: { req } });
  ok(priced.amount === "250000000000000000" && priced.asset === CC && priced.extra?.assetTransferMethod === "permit2", "the amount is the route's price over the quote, as a Permit2 accept");

  // The resource server's builder is wrapped once.
  class RS { async buildPaymentRequirementsFromOptions(o) { return o.map((x) => x.network); } }
  ok(A.installCashcatOptionFilter(RS) === true && A.installCashcatOptionFilter(RS) === false, "the filter installs once");
  current = null;
  const built = await new RS().buildPaymentRequirementsFromOptions(opts, { adapter: { req: { headers: {} } } });
  ok(built.length === 2, "through the wrapped builder: no quote, no CASHCAT requirement");

  // The paid request: the amount is OUR quote. The server keeps the prices
  // its 402s were built from; a payment is honored only at or above an amount
  // it quoted inside the window, and only while that quote is within the
  // adverse-move tolerance at the price read now.
  const band = A.cashcatPriceBand({});
  ok(band.moveBps === 500 && A.cashcatPriceBand({ ROBINHOOD_CASHCAT_PRICE_MOVE_BPS: "300" }).moveBps === 300, "the adverse-move tolerance defaults to 5% and is configurable");
  const units = 250_000_000_000_000_000n; // $0.01 at $0.04
  const at = (usd, signed, issued = [0.04]) => A.cashcatAmountFor({ priceUsd: "$0.01", usdPerToken: usd, signed, issued, band });
  ok(at(0.04, null) === units, "a 402 asks our own conversion");
  ok(at(0.04, units) === units, "the exact quote is honored");
  ok(at(0.04, (units * 98n) / 100n) === units, "98% of the quote is refused (the current amount is asked: nothing matches, uncharged)");
  ok(at(0.04, units - 1n) === units, "one base unit under the quote is refused");
  ok(at(0.04, units * 2n) === units * 2n, "an overpayment is accepted");
  ok(at(0.04 * 0.96, units) === units, "a 4% adverse move since the quote: the quote is honored");
  ok(at(0.04 * 0.94, units) !== units && at(0.04 * 0.94, units) > units, "a 6% adverse move since the quote: refused (a fresh, larger amount is asked)");
  ok(at(0.04 * 0.96, units, []) !== units, "a quote the server never issued is not honored: an amount under the current conversion needs a kept quote");
  ok(at(0.04, (units * 97n) / 100n, [0.04]) === units, "a buyer-made quote (3% under every amount the server quoted) is refused");
  // Through the price function: the kept prices, the window, and the echo.
  let clock = 1_800_000_000_000;
  current = { usdPerToken: 0.04, path: "direct", at: clock };
  A.setCashcatAccept({ quoter: { current: () => current, kick: () => null }, treasury: TREASURY, now: () => clock });
  const headerFor = (amount) => ({ headers: { "payment-signature": encodePaymentHeader({ x402Version: 2, accepted: { scheme: "exact", network: RH, asset: CC, amount: String(amount), payTo: TREASURY }, payload: { permit2Authorization: { from: SPEND } } }) } });
  const priceOn = async (req) => { const o = A.filterCashcatOptions(acceptsForItem(plain, rails), req); return (await o.find(A.isCashcatOption).price({ adapter: { req } })).amount; };
  const offered = await priceOn({ headers: {} });
  ok(offered === String(units) && A.cashcatIssuedPrices().includes(0.04), "the 402 names our own conversion and the server keeps the price it quoted");
  ok(await priceOn(headerFor(units)) === String(units), "the paid request at the quoted amount is honored");
  ok(await priceOn(headerFor((units * 98n) / 100n)) === String(units), "a paid request signed at 98% is asked our quote, not its own figure");
  current = { usdPerToken: 0.04 * 0.96, path: "direct", at: clock };
  clock += 60_000;
  ok(await priceOn(headerFor(units)) === String(units), "a minute later, after a 4% adverse move: the issued quote is honored");
  current = { usdPerToken: 0.04 * 0.94, path: "direct", at: clock };
  ok(await priceOn(headerFor(units)) !== String(units), "after a 6% adverse move: refused, a fresh amount asked");
  current = { usdPerToken: 0.04 * 0.96, path: "direct", at: clock };
  ok(!A.cashcatIssuedPrices().includes(0.04 * 0.94), "a paid request never adds the price it is judged by to the kept quotes");
  clock += (A.CASHCAT_QUOTE_TTL_SECONDS + 1) * 1000;
  ok(await priceOn(headerFor(units)) !== String(units), "past the window the quote has expired: refused, a fresh amount asked");
  A.__resetCashcat();
}

// ---------------------------------------------------------------------------
// 3b. The gas floor: a route priced under ROBINHOOD_CASHCAT_MIN_PRICE_USD
// carries no CASHCAT accept (USDG stays), and the relayer's floor in CASHCAT
// units follows the quote.
{
  const F = await import("../src/network-floors.js");
  const saved = process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD;
  delete process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD;
  let current = { usdPerToken: 0.04, path: "direct", at: Date.now() };
  A.setCashcatAccept({ quoter: { current: () => current, kick: () => null }, treasury: TREASURY });
  const floor = F.robinhoodCashcatMinPriceUsd({});
  ok(floor === F.ROBINHOOD_CASHCAT_MIN_PRICE_DEFAULT_USD && floor > 0 && floor !== F.robinhoodRelayerMinPriceUsd({ ROBINHOOD_RELAYER_MIN_PRICE_USD: "0" }), "the CASHCAT floor is its own setting, not the USDG minimum (which may be 0)");
  const at = `$${floor}`, under = `$${(floor / 2).toFixed(6)}`;
  ok(acceptsForItem({ slug: "uuid", price: at }, rails).some(A.isCashcatOption), "a route priced at the floor carries the CASHCAT accept");
  const cheap = acceptsForItem({ slug: "hash", price: under }, rails);
  ok(!cheap.some(A.isCashcatOption) && cheap.some((o) => o.network === RH), "a route priced under the floor carries no CASHCAT accept, and keeps its USDG accept on 4663");
  process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD = "0";
  ok(acceptsForItem({ slug: "hash", price: under }, rails).some(A.isCashcatOption), "floor 0: any price carries it");
  ok(A.cashcatSettleFloorUnits() === 0n, "floor 0: the relayer's floor is none");
  delete process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD;
  // A price read per request under the floor is never given a payable amount.
  const fn = A.cashcatOptionFor({ slug: "x", price: under }, { payTo: TREASURY, basePrice: async () => under });
  const req = { headers: {} };
  A.filterCashcatOptions([fn], req);
  ok(BigInt((await fn.price({ adapter: { req } })).amount) === (1n << 256n) - 1n, "a per-request price under the floor, read directly, gets an amount no wallet holds");
  // Through the wrapped builder, a route priced per request carries NO
  // CASHCAT accept on a 402 whose price is under the floor (never an
  // unpayable amount), exactly like a flat route under it; USDG unchanged.
  class PerReq { async buildPaymentRequirementsFromOptions(o, ctx) { return Promise.all(o.map(async (x) => ({ network: x.network, cashcat: A.isCashcatOption(x), price: typeof x.price === "function" ? await x.price(ctx) : x.price }))); } }
  A.installCashcatOptionFilter(PerReq);
  const savedRw = process.env.RETURNING_WALLET_PRICE;
  process.env.RETURNING_WALLET_PRICE = "on"; // the per-request EVM exact price (src/returning-wallet.js)
  const buildFor = async (item) => {
    const accepts = acceptsForItem(item, rails);
    const built = await new PerReq().buildPaymentRequirementsFromOptions(accepts, { adapter: { req: { headers: {} } } });
    return { accepts, built };
  };
  const lowUsd = `$${(floor / 5).toFixed(6).replace(/0+$/, "")}`, highUsd = `$${(floor * 2).toFixed(6).replace(/0+$/, "")}`;
  const low = await buildFor({ slug: "screenshot", price: lowUsd });
  ok(low.accepts.some(A.isCashcatOption) && typeof low.accepts.find(A.isCashcatOption).price === "function", "the per-request route's accept list holds the CASHCAT option (priced per request)");
  ok(!low.built.some((r) => r.cashcat) && !low.built.some((r) => r.network === RH && String(r.price?.amount ?? "") === ((1n << 256n) - 1n).toString()), "per-request price under the floor: the 402 carries no CASHCAT accept and no unpayable amount");
  const lowUsdg = low.built.find((r) => r.network === RH && !r.cashcat);
  ok(!!lowUsdg && low.built.length === low.accepts.length - 1, "...the USDG accept on 4663 and every other accept stay");
  const high = await buildFor({ slug: "screenshot", price: highUsd });
  const highCc = high.built.find((r) => r.cashcat);
  ok(!!highCc && highCc.price.amount === String(Q.cashcatUnitsFor(highUsd, 0.04)) && highCc.price.asset === CC, "per-request price above the floor with a quote: one CASHCAT accept with the real amount");
  ok(high.built.some((r) => r.network === RH && !r.cashcat) && high.built.length === high.accepts.length, "...beside its USDG accept, every accept kept");
  current = null;
  const noQuote = await buildFor({ slug: "screenshot", price: highUsd });
  ok(!noQuote.built.some((r) => r.cashcat) && noQuote.built.some((r) => r.network === RH), "per-request route with no quote: no CASHCAT accept, USDG stays");
  current = { usdPerToken: 0.04, path: "direct", at: Date.now() };
  if (savedRw === undefined) delete process.env.RETURNING_WALLET_PRICE; else process.env.RETURNING_WALLET_PRICE = savedRw;
  // A flat route is unchanged: at the floor one CASHCAT accept with its amount, under it none.
  const flatAt = await buildFor({ slug: "uuid", price: at });
  ok(flatAt.built.filter((r) => r.cashcat).length === 1 && flatAt.built.find((r) => r.cashcat).price.amount === String(Q.cashcatUnitsFor(at, 0.04)), "control: a flat route at the floor keeps its CASHCAT accept and amount");
  const flatUnder = await buildFor({ slug: "hash", price: under });
  ok(!flatUnder.built.some((r) => r.cashcat) && flatUnder.built.some((r) => r.network === RH), "control: a flat route under the floor has none, USDG stays");
  // A paid request that signed CASHCAT on the under-floor per-request route
  // matches no accept (a fresh 402, nothing settled), as before.
  process.env.RETURNING_WALLET_PRICE = "on";
  const paidReq = { headers: { "payment-signature": encodePaymentHeader({ x402Version: 2, accepted: { scheme: "exact", network: RH, asset: CC, amount: "1000000000000000000", payTo: TREASURY }, payload: { permit2Authorization: { from: SPEND } } }) } };
  const paidBuilt = await new PerReq().buildPaymentRequirementsFromOptions(acceptsForItem({ slug: "screenshot", price: lowUsd }, rails), { adapter: { req: paidReq } });
  ok(!paidBuilt.some((r) => r.cashcat), "a CASHCAT payment signed on the under-floor per-request route has no CASHCAT requirement to match");
  if (savedRw === undefined) delete process.env.RETURNING_WALLET_PRICE; else process.env.RETURNING_WALLET_PRICE = savedRw;
  const fnAt = A.cashcatOptionFor({ slug: "x", price: at }, { payTo: TREASURY, basePrice: async () => at });
  const req2 = { headers: {} };
  A.filterCashcatOptions([fnAt], req2);
  ok((await fnAt.price({ adapter: { req: req2 } })).amount === String(Q.cashcatUnitsFor(at, 0.04)), "control: a per-request price at the floor is priced");
  const units = Q.cashcatUnitsFor(floor, 0.04);
  ok(A.cashcatSettleFloorUnits() === (units * BigInt(10_000 - A.cashcatPriceBand({}).moveBps)) / 10_000n, "the relayer's floor is the floor at the current quote, less the adverse move a quote survives");
  current = null;
  ok(A.cashcatSettleFloorUnits() === null, "no current quote: the relayer's floor cannot be judged (null: nothing is submitted)");
  if (saved === undefined) delete process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD; else process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD = saved;
  A.__resetCashcat();
}

// ---------------------------------------------------------------------------
// 3c. The gas breaker: gas our relayer spends on CASHCAT settles that do not
// sell, per payer and for everyone, over a rolling window, shared across
// replicas. Past a bound the CASHCAT accept is left out (USDG stays); nobody
// is refused; the window moving past the spend restores it.
{
  const G = await import("../src/cashcat-gas-breaker.js");
  const body = {};
  const store = { load: async () => ({ ...body }), merge: async (patch, drop) => { Object.assign(body, patch); for (const k of drop) delete body[k]; return { ...body }; } };
  let t = 1_000_000_000_000;
  const logs = [];
  const b1 = G.createCashcatGasBreaker({ store, now: () => t, log: (m) => logs.push(m) });
  const b2 = G.createCashcatGasBreaker({ store, now: () => t, log: () => {} }); // another replica
  G.setCashcatGasBreaker(b1);
  A.setCashcatAccept({ quoter: { current: () => ({ usdPerToken: 0.04, path: "direct", at: Date.now() }), kick: () => null }, treasury: TREASURY });
  const X = privateKeyToAccount(generatePrivateKey()).address, Y = privateKeyToAccount(generatePrivateKey()).address;
  const reqFrom = (from) => ({ headers: { "payment-signature": encodePaymentHeader({ x402Version: 2, accepted: { scheme: "exact", network: RH, asset: CC, amount: "1", payTo: TREASURY }, payload: { permit2Authorization: { from } } }) } });
  const opts = acceptsForItem(plain, rails);
  const kept = (req) => A.filterCashcatOptions(opts, req);
  const hasCC = (o) => o.some(A.isCashcatOption);
  const hasUsdg = (o) => o.some((x) => x.network === RH && !A.isCashcatOption(x));
  const tx = (n) => `0x${n.toString(16).padStart(64, "0")}`;
  ok(hasCC(kept(reqFrom(X))) && hasCC(kept(reqFrom(Y))) && hasCC(kept({ headers: {} })), "control: nothing booked, every payer is offered CASHCAT");
  // One payer's failed settles just under its bound: still offered.
  await b1.noteFailedSettle({ payer: X, wei: G.CASHCAT_GAS_PAYER_MAX_WEI - 1n, transaction: tx(1) });
  ok(hasCC(kept(reqFrom(X))), "under the per-payer bound: still offered");
  await b1.noteFailedSettle({ payer: X, wei: 1n, transaction: tx(2) });
  const xOpts = kept(reqFrom(X));
  ok(!hasCC(xOpts) && hasUsdg(xOpts) && xOpts.length === opts.length - 1, "at the per-payer bound: CASHCAT is left out of that payer's 402, USDG and every other accept stay");
  ok(hasCC(kept(reqFrom(Y))) && hasCC(kept({ headers: {} })), "...and only that payer's: another payer and an unpaid request keep it");
  ok(logs.some((l) => /gas breaker/.test(l) && /payer/.test(l)), "the pause is logged with its reason");
  await b1.noteFailedSettle({ payer: X, wei: 5n, transaction: tx(2) });
  ok(Object.keys(body).length === 2, "a resent result (same transaction) is counted once");
  // Another replica reads the same pause.
  await b2.synced();
  ok(b2.pausedFor(X).paused === true && b2.pausedFor(Y).paused === false, "another replica reads the same per-payer pause from the shared store");
  ok(A.cashcatQuoteStatus({ env: { ROBINHOOD_CASHCAT_ACCEPT: "on" } }).status === "ok", "a per-payer pause leaves the status word ok");
  // The global bound: everyone.
  await b2.noteFailedSettle({ payer: Y, wei: G.CASHCAT_GAS_GLOBAL_MAX_WEI, transaction: tx(3) });
  await b1.synced();
  const all = kept({ headers: {} });
  ok(!hasCC(all) && hasUsdg(all) && !hasCC(kept(reqFrom(privateKeyToAccount(generatePrivateKey()).address))), "at the global bound (booked on another replica): CASHCAT is left out of every 402, USDG stays");
  const word = A.cashcatQuoteStatus({ env: { ROBINHOOD_CASHCAT_ACCEPT: "on" } });
  ok(JSON.stringify(word) === '{"status":"paused"}', `the status word reads paused, one word publicly (${JSON.stringify(word)})`);
  ok(/gas bound/.test(A.cashcatQuoteStatus({ env: { ROBINHOOD_CASHCAT_ACCEPT: "on" }, full: true }).why || ""), "the operator read carries the reason");
  // The window moves past the spend: restored.
  t += G.CASHCAT_GAS_WINDOW_MS + 1;
  ok(hasCC(kept(reqFrom(X))) && hasCC(kept({ headers: {} })), "past the window: CASHCAT is offered again to everyone");
  ok(A.cashcatQuoteStatus({ env: { ROBINHOOD_CASHCAT_ACCEPT: "on" } }).status === "ok", "...and the word reads ok");
  // No refusal path: the breaker only ever drops the one accept.
  const { readFileSync: rfs } = await import("node:fs");
  const src = rfs(new URL("../src/cashcat-gas-breaker.js", import.meta.url), "utf8");
  ok(!/statusCode|status\(4|throw /.test(src.replace(/\/\/.*$/gm, "")), "the breaker module has no refusal path (no status code, nothing thrown)");
  ok(await b1.noteFailedSettle({ payer: X, wei: 0n, transaction: tx(9) }) === false && await b1.noteFailedSettle({ payer: X, wei: 5n, transaction: "0x1" }) === false, "a zero figure or an unreadable transaction books nothing");
  G.setCashcatGasBreaker(null);
  A.__resetCashcat();
}

// ---------------------------------------------------------------------------
// 4. The boot gate.
{
  const { readFileSync: rfs } = await import("node:fs");
  const tokenCode = rfs(new URL("./fixtures/cashcat-token-code.hex", import.meta.url), "utf8").trim();
  const code = (missing = null, tokenAs = tokenCode) => async (a) => (missing && a.toLowerCase() === missing.toLowerCase() ? "0x" : a.toLowerCase() === CC.toLowerCase() ? tokenAs : "0x6080");
  const goodCall = async (to, data) => (data === "0x6afdd850" ? `0x${"0".repeat(24)}${A.PERMIT2_ADDRESS.slice(2).toLowerCase()}` : "0x12");
  const logs = [];
  const log = (m) => logs.push(m);
  const env = { ROBINHOOD_CASHCAT_ACCEPT: "on" };
  ok((await A.cashcatBootGate({ env: {}, robinhoodOffered: true, relayerReady: true, codeOf: code(), call: goodCall, log })).on === false, "switch unset: off");
  ok((await A.cashcatBootGate({ env: { ROBINHOOD_CASHCAT_ACCEPT: "true" }, robinhoodOffered: true, relayerReady: true, codeOf: code(), call: goodCall, log })).on === false, "only the word on turns it on");
  const noProxy = await A.cashcatBootGate({ env, robinhoodOffered: true, relayerReady: true, codeOf: code(A.X402_EXACT_PERMIT2_PROXY), call: goodCall, log });
  ok(noProxy.on === false && /x402 exact Permit2 proxy .*has no code/.test(noProxy.why) && logs.some((l) => /refused: the x402 exact Permit2 proxy/.test(l)), "the proxy with no code: refused at boot, logged with the reason");
  ok((await A.cashcatBootGate({ env, robinhoodOffered: true, relayerReady: true, codeOf: code(A.PERMIT2_ADDRESS), call: goodCall, log })).on === false, "Permit2 with no code: refused");
  ok((await A.cashcatBootGate({ env, robinhoodOffered: true, relayerReady: true, codeOf: code(CC), call: goodCall, log })).on === false, "the token with no code: refused");
  ok((await A.cashcatBootGate({ env, robinhoodOffered: true, relayerReady: true, codeOf: async () => { throw new Error("down"); }, call: goodCall, log })).on === false, "a code read that fails: refused");
  ok((await A.cashcatBootGate({ env, robinhoodOffered: true, relayerReady: true, codeOf: code(), call: async (to, d) => (d === "0x6afdd850" ? `0x${"0".repeat(64)}` : "0x12"), log })).on === false, "a proxy naming another Permit2: refused");
  ok((await A.cashcatBootGate({ env, robinhoodOffered: true, relayerReady: true, codeOf: code(), call: async (to, d) => (d === "0x6afdd850" ? goodCall(to, d) : "0x06"), log })).on === false, "a token that no longer answers 18 decimals: refused");
  ok((await A.cashcatBootGate({ env, robinhoodOffered: true, relayerReady: false, codeOf: code(), call: goodCall, log })).on === false, "no own relayer: refused");
  ok((await A.cashcatBootGate({ env, robinhoodOffered: false, relayerReady: true, codeOf: code(), call: goodCall, log })).on === false, "no Robinhood rail: refused");
  const swapped = await A.cashcatBootGate({ env, robinhoodOffered: true, relayerReady: true, codeOf: code(null, "0x6080604052"), call: goodCall, log });
  ok(swapped.on === false && /not the pinned code/.test(swapped.why), "a token whose code is not the pinned code (a proxy, owner powers, a redeploy): refused at boot");
  ok((await A.cashcatBootGate({ env, robinhoodOffered: true, relayerReady: true, codeOf: code(), call: goodCall, log })).on === true, "control: everything present turns it on");
}

// ---------------------------------------------------------------------------
// 5. The relayer's Permit2 path.
{
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const AMOUNT = 250_000_000_000_000_000n;
  const NONCE = 77n;
  const requirements = { scheme: "exact", network: RH, asset: CC, amount: String(AMOUNT), payTo: TREASURY, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2" } };
  const payload = { x402Version: 2, accepted: requirements, payload: { signature: "0x00", permit2Authorization: { from: payer, permitted: { token: CC, amount: String(AMOUNT) }, spender: RELAYER_PERMIT2_PROXY, nonce: String(NONCE), deadline: String(Math.floor(Date.now() / 1000) + 300), witness: { to: TREASURY, validAfter: "0" } } } };
  const PROXY_ABI = parseAbi(["function settle(((address token,uint256 amount) permitted,uint256 nonce,uint256 deadline) permit,address owner,(address to,uint256 validAfter) witness,bytes signature)", "function settleWithPermit((uint256 value,uint256 deadline,bytes32 r,bytes32 s,uint8 v) permit2612,((address token,uint256 amount) permitted,uint256 nonce,uint256 deadline) permit,address owner,(address to,uint256 validAfter) witness,bytes signature)"]);
  const goodArgs = () => [{ permitted: { token: CC, amount: AMOUNT }, nonce: NONCE, deadline: 1n << 40n }, payer, { to: TREASURY, validAfter: 0n }, "0x00"];
  const transferLog = (from, to, amount, token = CC) => ({ address: token, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", `0x${"0".repeat(24)}${from.slice(2).toLowerCase()}`, `0x${"0".repeat(24)}${to.slice(2).toLowerCase()}`], data: `0x${amount.toString(16).padStart(64, "0")}` });
  const mkPub = ({ used = false, logs = null, status = "success" } = {}) => {
    const sent = [];
    return {
      sent,
      readContract: async ({ functionName }) => (functionName === "nonceBitmap" ? (used ? 1n << (NONCE & 255n) : 0n) : 0n),
      getTransactionCount: async () => 0,
      getGasPrice: async () => 1_000_000n,
      getBalance: async () => 10n ** 18n,
      estimateGas: async (tx) => { sent.push({ estimate: tx.to }); return 100_000n; },
      request: async ({ method, params }) => { if (method === "eth_sendRawTransaction") sent.push({ raw: params[0] }); return null; },
      getTransactionReceipt: async ({ hash }) => ({ status, transactionHash: hash, gasUsed: 90_000n, effectiveGasPrice: 1_000_000n, logs: logs || [transferLog(payer, TREASURY, AMOUNT)] }),
      getCode: async () => "0x",
    };
  };
  const lease = async (_k, _o, fn) => ({ ran: true, result: await fn({ stillHeld: () => true }) });
  // A scheme that answers the way the package does: it calls writeContract
  // with the args given, then waits for the receipt.
  const schemeCalling = (call) => (signer) => ({
    settle: async () => {
      try {
        const tx = await signer.writeContract(call());
        const rc = await signer.waitForTransactionReceipt({ hash: tx });
        return rc.status === "success" ? { success: true, transaction: tx, network: RH, payer } : { success: false, transaction: tx, errorReason: "tx_failed", network: RH, payer };
      } catch (e) { return { success: false, transaction: "", errorReason: "unexpected_settle_error", errorMessage: e.message, network: RH, payer }; }
    },
    verify: async () => ({ isValid: true }),
  });
  const relayer = (pub, call, extra = {}) => createOwnRelayerClient({ key: generatePrivateKey(), network: RH, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", payTo: TREASURY, rpcUrl: "http://127.0.0.1:1", leaseImpl: lease, log: () => {}, screen: async () => "clear", permit2Tokens: [CC], publicClient: pub, schemeFor: schemeCalling(call), ...extra });
  const goodCall = () => ({ address: RELAYER_PERMIT2_PROXY, abi: PROXY_ABI, functionName: "settle", args: goodArgs() });
  const refusedNothingSent = async (label, call, { pubOpts = {}, req = requirements, pl = payload } = {}) => {
    const pub = mkPub(pubOpts);
    const r = await relayer(pub, call).settle(pl, req);
    ok(r.success !== true && !r.transaction && !pub.sent.some((s) => s.raw), `${label}: refused, nothing sent`);
    return r;
  };
  {
    const pub = mkPub();
    const r = await relayer(pub, goodCall).settle(payload, requirements);
    if (r.success !== true) console.error("control answer:", JSON.stringify(r));
    ok(r.success === true && pub.sent.some((s) => s.raw) && pub.sent.some((s) => s.estimate && getAddress(s.estimate) === getAddress(RELAYER_PERMIT2_PROXY)), "control: the exact proxy settle() for the sale is submitted to the proxy and succeeds");
  }
  await refusedNothingSent("a different token in the call", () => { const a = goodArgs(); a[0].permitted.token = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"; return { ...goodCall(), args: a }; });
  await refusedNothingSent("a different recipient in the witness", () => { const a = goodArgs(); a[2].to = SPEND; return { ...goodCall(), args: a }; });
  await refusedNothingSent("a different amount", () => { const a = goodArgs(); a[0].permitted.amount = AMOUNT + 1n; return { ...goodCall(), args: a }; });
  await refusedNothingSent("a different owner", () => { const a = goodArgs(); a[1] = SPEND; return { ...goodCall(), args: a }; });
  await refusedNothingSent("a different nonce", () => { const a = goodArgs(); a[0].nonce = NONCE + 1n; return { ...goodCall(), args: a }; });
  await refusedNothingSent("a different function (settleWithPermit)", () => ({ address: RELAYER_PERMIT2_PROXY, abi: PROXY_ABI, functionName: "settleWithPermit", args: [{ value: 1n, deadline: 1n, r: `0x${"1".repeat(64)}`, s: `0x${"1".repeat(64)}`, v: 27 }, ...goodArgs()] }));
  // The same argument layout under another name: only the function check refuses it.
  await refusedNothingSent("another proxy function with the settle layout", () => ({ address: RELAYER_PERMIT2_PROXY, abi: parseAbi(["function settleFor(((address token,uint256 amount) permitted,uint256 nonce,uint256 deadline) permit,address owner,(address to,uint256 validAfter) witness,bytes signature)"]), functionName: "settleFor", args: goodArgs() }));
  await refusedNothingSent("a different contract (the token's own transfer)", () => ({ address: CC, abi: parseAbi(["function transfer(address,uint256)"]), functionName: "transfer", args: [SPEND, AMOUNT] }));
  await refusedNothingSent("a Permit2 nonce already used", goodCall, { pubOpts: { used: true } });
  await refusedNothingSent("requirements to another payTo", goodCall, { req: { ...requirements, payTo: SPEND } });
  await refusedNothingSent("CASHCAT named without the Permit2 method", goodCall, { req: { ...requirements, extra: {} } });
  await refusedNothingSent("a payload naming another amount than the requirements", goodCall, { pl: { ...payload, payload: { ...payload.payload, permit2Authorization: { ...payload.payload.permit2Authorization, permitted: { token: CC, amount: "1" } } } } });
  await refusedNothingSent("an EIP-3009 payload for CASHCAT", goodCall, { pl: { ...payload, payload: { authorization: { from: payer, nonce: `0x${"0".repeat(64)}` }, signature: "0x00" } } });
  await refusedNothingSent("a zero amount", goodCall, { req: { ...requirements, amount: "0" } });
  {
    const pub = mkPub({ logs: [transferLog(payer, SPEND, AMOUNT)] });
    const r = await relayer(pub, goodCall).settle(payload, requirements);
    ok(r.success === false && r.errorReason === "own_relayer_transfer_unproven" && !!r.transaction, "a mined receipt without the token's Transfer to the treasury is not a success (named transaction, nothing served)");
  }
  ok(permit2TransferProven({ status: "success", logs: [transferLog(payer, TREASURY, AMOUNT)] }, { token: CC, owner: payer, amount: AMOUNT }, TREASURY), "the receipt rule: the token's Transfer of the amount from the owner to the treasury");
  ok(!permit2TransferProven({ status: "success", logs: [transferLog(payer, TREASURY, AMOUNT - 1n)] }, { token: CC, owner: payer, amount: AMOUNT }, TREASURY), "a short Transfer does not prove it");
  ok(!permit2TransferProven({ status: "success", logs: [transferLog(payer, TREASURY, AMOUNT, "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168")] }, { token: CC, owner: payer, amount: AMOUNT }, TREASURY), "another token's Transfer does not prove it");
  ok(!permit2TransferProven({ status: "reverted", logs: [transferLog(payer, TREASURY, AMOUNT)] }, { token: CC, owner: payer, amount: AMOUNT }, TREASURY), "a reverted receipt does not prove it");
  {
    // Without permit2Tokens (switch off) a CASHCAT requirement is not ours.
    const r = await createOwnRelayerClient({ key: generatePrivateKey(), network: RH, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", payTo: TREASURY, rpcUrl: "http://127.0.0.1:1", leaseImpl: lease, log: () => {}, screen: async () => "clear", publicClient: mkPub() }).settle(payload, requirements);
    ok(r.success !== true && r.errorReason === "own_relayer_refused", "switch off: the relayer refuses CASHCAT as not its token");
  }

  // The gas floor backstop: a CASHCAT settle under the floor (in CASHCAT
  // units at the current quote) is refused with nothing sent.
  for (const [label, min] of [["an amount under the floor", () => AMOUNT + 1n], ["a floor that cannot be judged (no quote)", () => null]]) {
    const pub = mkPub();
    const c = relayer(pub, goodCall, { permit2MinUnits: min });
    const r = await c.settle(payload, requirements);
    ok(r.success !== true && r.errorReason === "own_relayer_below_minimum" && r.nothingSent === true && !pub.sent.length && /under the own relayer's minimum/.test(r.errorMessage) && !/_USD/.test(r.errorMessage) && c.covers(requirements) === false, `${label}: refused, nothing read or sent (${r.errorReason})`);
  }
  {
    const pub = mkPub();
    const r = await relayer(pub, goodCall, { permit2MinUnits: () => AMOUNT }).settle(payload, requirements);
    ok(r.success === true, "control: an amount at the floor is settled");
  }
  // Gas spent on a settle that does not sell is reported to the breaker.
  {
    const lost = [];
    const r = await relayer(mkPub({ status: "reverted" }), goodCall, { onPermit2GasLost: (e) => lost.push(e) }).settle(payload, requirements);
    ok(r.success !== true && !!r.transaction && lost.length === 1 && lost[0].wei === 90_000n * 1_000_000n && lost[0].transaction === r.transaction && lost[0].payer === getAddress(payer), `a mined revert reports its gas (gasUsed x price), transaction and payer (${JSON.stringify(lost.map((x) => ({ ...x, wei: String(x.wei) })))})`);
    const lost2 = [];
    await relayer(mkPub({ logs: [transferLog(payer, SPEND, AMOUNT)] }), goodCall, { onPermit2GasLost: (e) => lost2.push(e) }).settle(payload, requirements);
    ok(lost2.length === 1, "a mined settle with no Transfer to the treasury reports its gas");
    const lost3 = [];
    const ok3 = await relayer(mkPub(), goodCall, { onPermit2GasLost: (e) => lost3.push(e) }).settle(payload, requirements);
    ok(ok3.success === true && lost3.length === 0, "control: a settle that sells reports nothing");
    const lost4 = [];
    await relayer(mkPub(), goodCall, { onPermit2GasLost: (e) => lost4.push(e), permit2MinUnits: () => AMOUNT + 1n }).settle(payload, requirements);
    ok(lost4.length === 0, "a refusal with nothing sent reports nothing");
  }

  // Routing: a CASHCAT requirement never reaches the listed facilitator.
  const asked = [];
  const facilitator = { verify: async () => { asked.push("verify"); return { isValid: true }; }, settle: async () => { asked.push("settle"); return { success: true, transaction: "0xf" }; } };
  const own = { verify: async () => ({ isValid: true, own: true }), settle: async () => ({ success: true, own: true }) };
  withCashcatRouting(facilitator, own);
  const v = await facilitator.verify(payload, requirements);
  const s = await facilitator.settle(payload, requirements);
  ok(v.own && s.own && asked.length === 0, "a CASHCAT payment is verified and settled by our relayer, never the listed facilitator");
  await facilitator.settle(payload, { ...requirements, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", extra: {} });
  ok(asked.includes("settle"), "a USDG payment still goes to the listed facilitator");
  const third = { settle: async () => { asked.push("third"); return { success: true }; } };
  const [g, o] = guardCashcatFallbacks([{ name: "x", client: third }, { name: "own", client: own, own: true }]);
  const gr = await g.client.settle(payload, requirements);
  ok(gr.success === false && gr.errorReason === CASHCAT_OWN_RELAYER_ONLY && gr.nothingSent === true && !asked.includes("third") && o.client === own, "a settle fallback other than our relayer never sees a CASHCAT payload");
}

// ---------------------------------------------------------------------------
// 6. The books.
{
  const header = encodePaymentHeader({ x402Version: 2, accepted: { scheme: "exact", network: RH, asset: CC, amount: "250000000000000000", payTo: TREASURY }, payload: { signature: "0x00", permit2Authorization: { from: SPEND, permitted: { token: CC, amount: "250000000000000000" }, nonce: "1", deadline: "1", spender: RELAYER_PERMIT2_PROXY, witness: { to: TREASURY, validAfter: "0" } } } });
  const usd = paidPriceUsd({ basePriceUsd: 0.01, caip2: RH, paymentHeader: header });
  ok(usd === 0.01, "a CASHCAT sale books the route's list USD price, never a figure read from its token amount");
  const n = needsOf({ network: RH, asset: CC, amount: "250000000000000000" });
  ok(n && n.amount === "250000000000000000" && !("usd" in n), "a verify hint for CASHCAT names the token amount and no dollars");
  ok("usd" in needsOf({ network: RH, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", amount: "10000" }), "control: a USDG hint keeps its dollars");
}

// ---------------------------------------------------------------------------
// 6b. The token columns of a sale (src/paid-price.js paidTokenOf).
{
  const { paidTokenOf } = await import("../src/paid-price.js");
  const cc = encodePaymentHeader({ x402Version: 2, accepted: { scheme: "exact", network: RH, asset: CC, amount: "250000000000000000", payTo: TREASURY }, payload: { permit2Authorization: { from: SPEND, permitted: { token: CC, amount: "250000000000000000" } } } });
  ok(JSON.stringify(paidTokenOf(cc)) === JSON.stringify({ asset: CC, amount: "250000000000000000" }), "a CASHCAT payment's token columns: the token and its signed base units");
  const usdg = encodePaymentHeader({ x402Version: 2, accepted: { scheme: "exact", network: RH, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", amount: "5000", payTo: TREASURY }, payload: { authorization: { from: SPEND, value: "5000" } } });
  ok(paidTokenOf(usdg)?.amount === "5000", "a USDG payment's columns carry its EIP-3009 value too");
  const upto = encodePaymentHeader({ x402Version: 2, accepted: { scheme: "upto", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "90000", payTo: TREASURY }, payload: { permit2Authorization: { from: SPEND } } });
  ok(paidTokenOf(upto) === null, "an upto payment with no settled amount stores none (never its ceiling)");
  ok(paidTokenOf(upto, Buffer.from(JSON.stringify({ success: true, amount: "41000" })).toString("base64"))?.amount === "41000", "an upto payment stores the amount its settle names");
  ok(paidTokenOf("not base64 json") === null && paidTokenOf(null) === null, "an unreadable header stores none");
  // The ledger file a build before the columns wrote: old rows read NULL, a new sale stores them.
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { childJson } = await import("./lib/child-json.js");
  const Database = (await import("better-sqlite3")).default;
  const dir = mkdtempSync(join(tmpdir(), "cashcat-sales-"));
  const file = join(dir, "sales.db");
  const f = new Database(file);
  f.exec("CREATE TABLE sales (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, slug TEXT NOT NULL, price_usd REAL NOT NULL, rail TEXT NOT NULL, network TEXT, payer TEXT, tx TEXT, internal INTEGER NOT NULL, wire TEXT)");
  f.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire) VALUES (?,?,?,?,?,?,?,?,?)").run(Date.now() - 1000, "hash", 0.001, "usdc", "base", null, "0xold", 0, "x402");
  f.close();
  const src = `
    import "./scripts/lib/offline-stores.js";
    const sl = await import("./src/sales-ledger.js");
    sl.recordSale({ slug: "uuid", priceUsd: 0.01, rail: "usdc", network: "robinhood", payer: "${SPEND}", tx: "0xnew", wire: "x402", asset: "${CC}", tokenAmount: "250000000000000000" });
    sl.recordSale({ slug: "uuid", priceUsd: 0.01, rail: "usdc", network: "robinhood", payer: "${SPEND}", tx: "0xbad", wire: "x402", asset: "x y", tokenAmount: "-1" });
    console.log(JSON.stringify({ ok: true, summary: sl.salesSummary({ detailed: false }).totals }));
    process.exit(0);`;
  const out = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: file, STATE_DATABASE_URL: "" }, cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" }));
  const d = new Database(file, { readonly: true });
  const rows = Object.fromEntries(d.prepare("SELECT tx, asset, token_amount, price_usd FROM sales").all().map((r) => [r.tx, r]));
  d.close();
  ok(out.ok && rows["0xold"] && rows["0xold"].asset === null && rows["0xold"].token_amount === null, "a ledger file from before the columns gains them; its old rows read NULL");
  ok(rows["0xnew"]?.asset === CC && rows["0xnew"]?.token_amount === "250000000000000000" && rows["0xnew"]?.price_usd === 0.01, "a new sale stores the token and base units beside its USD price");
  ok(rows["0xbad"] && rows["0xbad"].asset === null && rows["0xbad"].token_amount === null, "unreadable token fields store NULL");
  // No public reader selects the columns.
  const { readFileSync } = await import("node:fs");
  const ledgerSrc = readFileSync(new URL("../src/sales-ledger.js", import.meta.url), "utf8");
  const selects = ledgerSrc.match(/SELECT[^;`"]*\b(asset|token_amount)\b[^;`"]*FROM/g) || [];
  ok(selects.length === 0, `no reader of the ledger selects asset or token_amount (${selects.length})`);
}

// ---------------------------------------------------------------------------
// 6c. A CASHCAT transfer that landed after a 402 is owed at its USD price.
{
  const { lateSettleCandidate, createLateSettleBook } = await import("../src/late-settlements.js");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const TX = `0x${"7".repeat(64)}`;
  const requirements = { scheme: "exact", network: RH, asset: CC, amount: "250000000000000000", payTo: TREASURY, extra: { assetTransferMethod: "permit2" } };
  const ctx = { requirements, error: { transaction: TX }, paymentPayload: { resource: { url: "https://example.test/api/uuid" }, payload: { permit2Authorization: { from: SPEND, deadline: String(Math.floor(Date.now() / 1000) + 300) } } }, transportContext: { request: { adapter: { req: { __cashcatUsd: "$0.01" } } } } };
  const c = lateSettleCandidate(ctx);
  ok(c && c.tx === TX && c.usd === 0.01 && c.amount === "250000000000000000", "the late-settlement entry carries the USD price the request was sold at");
  const transferLog = { address: CC, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", `0x${"0".repeat(24)}${SPEND.slice(2)}`, `0x${"0".repeat(24)}${TREASURY.slice(2)}`], data: `0x${(250_000_000_000_000_000n).toString(16).padStart(64, "0")}` };
  let clock = Date.now();
  const fetchImpl = async (_u, o) => {
    const { method } = JSON.parse(o.body);
    const answer = (result) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) });
    if (method === "eth_getTransactionReceipt") return answer({ status: "0x1", logs: [transferLog] });
    if (method === "eth_call") return answer("0x12");
    if (method === "eth_blockNumber") return answer("0x10");
    return answer(null);
  };
  const owed = [];
  const book = createLateSettleBook({ file: join(mkdtempSync(join(tmpdir(), "cashcat-late-")), "late.json"), now: () => clock, log: () => {}, fetchImpl, rpcFor: () => "http://stub", recordOwed: async (r) => { owed.push(r); }, owedRecorded: async () => owed.length > 0 });
  ok((await book.book(c)) === true, "booked");
  clock += 60 * 60_000;
  await book.reconcile();
  ok(owed.length === 1 && owed[0].priceUsd === 0.01 && owed[0].tx === TX && /250000000000000000 base units/.test(owed[0].note), `the landed transfer is owed at $0.01, never 0.25 read from its token amount (${owed[0]?.priceUsd})`);
  const owed2 = [];
  const book2 = createLateSettleBook({ file: join(mkdtempSync(join(tmpdir(), "cashcat-late-")), "late.json"), now: () => clock, log: () => {}, fetchImpl, rpcFor: () => "http://stub", recordOwed: async (r) => { owed2.push(r); }, owedRecorded: async () => owed2.length > 0 });
  await book2.book({ ...c, usd: undefined });
  clock += 60 * 60_000;
  await book2.reconcile();
  ok(owed2.length === 0 && book2.list().length === 1, "with no USD price recorded it is never owed from the token amount: the entry stays for a person");
}

// ---------------------------------------------------------------------------
// 6d. Refunds: a CASHCAT row repaid in CASHCAT, the exact units it moved, or held.
{
  process.env.AGENT402_OPERATOR_TOKEN ||= "test-operator-token";
  const rr = await import("./refund-run.js");
  const TX = `0x${"8".repeat(64)}`;
  const row = { id: 7, slug: "uuid", network: RH, payer: SPEND, priceUsd: 0.01, evidence: TX, status: "owed", synthetic: 0, createdAt: Date.now() - 60_000, httpStatus: 402 };
  const transferLog = (token, units) => ({ address: token, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", `0x${"0".repeat(24)}${SPEND.slice(2)}`, `0x${"0".repeat(24)}${TREASURY.slice(2)}`], data: `0x${units.toString(16).padStart(64, "0")}` });
  const receiptOf = async () => ({ status: "0x1", logs: [transferLog(CC, 250_000_000_000_000_000n)] });
  const usdgFail = { verified: false, reason: "no USDG transfer" };
  const held = await rr.withCashcatProof(row, usdgFail, { payToSet: [TREASURY], receiptOf, env: {} });
  ok(held.verified === false && held.reason === rr.CASHCAT_HELD_REASON, "REFUND_CASHCAT off: a CASHCAT row is held with the reason, never repaid in USDG");
  const on = await rr.withCashcatProof(row, usdgFail, { payToSet: [TREASURY], receiptOf, env: { REFUND_CASHCAT: "on" } });
  ok(on.verified === true && on.cashcat === true && on.units === 250_000_000_000_000_000n, "REFUND_CASHCAT=on: proven by the CASHCAT transfer, the units it moved");
  ok((await rr.withCashcatProof(row, usdgFail, { payToSet: [TREASURY], receiptOf: async () => ({ status: "0x1", logs: [] }), env: { REFUND_CASHCAT: "on" } })) === usdgFail, "no CASHCAT transfer either: the USDG check's answer stands (held unverified)");
  const usdgOk = { verified: true };
  ok((await rr.withCashcatProof(row, usdgOk, { payToSet: [TREASURY], receiptOf, env: { REFUND_CASHCAT: "on" } })) === usdgOk, "a row the USDG check proves is untouched");
  ok((await rr.withCashcatProof({ ...row, network: "eip155:8453" }, usdgFail, { payToSet: [TREASURY], receiptOf, env: { REFUND_CASHCAT: "on" } })) === usdgFail, "another chain is never read for CASHCAT");
  // prepareEvm in CASHCAT: the token, the exact units, and the wallet's CASHCAT balance first.
  const mkClient = (held) => async () => ({
    account: { address: "0x00000000000000000000000000000000000000fe" },
    client: {
      readContract: async ({ functionName }) => (functionName === "decimals" ? 18 : held),
      estimateGas: async () => 60_000n, estimateFeesPerGas: async () => ({ maxFeePerGas: 1n }), getBalance: async () => 10n ** 18n,
    },
  });
  const prep = await rr.prepareEvm(row, { asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" }, { clientFor: mkClient(10n ** 21n), tokenUnits: on.units });
  const { decodeFunctionData: dfd } = await import("viem");
  const call = dfd({ abi: [{ type: "function", name: "transfer", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }], data: prep.data.slice(0, 138) });
  ok(getAddress(prep.token) === getAddress(CC) && prep.amount === 250_000_000_000_000_000n && call.args[1] === 250_000_000_000_000_000n && String(call.args[0]).toLowerCase() === SPEND.toLowerCase(), "the refund is a CASHCAT transfer of exactly the units the payment moved, to the payer");
  let short = null;
  try { await rr.prepareEvm(row, { asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" }, { clientFor: mkClient(1n), tokenUnits: on.units }); } catch (e) { short = e.message; }
  ok(/too little CASHCAT/.test(short || ""), "a refund wallet short of the CASHCAT refuses before the claim (nothing claimed or sent)");
  // Through the executor: verify, prepare, claim, send in CASHCAT, paid.
  const sent = [];
  const status = new Map([[7, "owed"]]);
  const r = await rr.executeRefunds([row], {
    verifyInbound: (x) => rr.withCashcatProof(x, usdgFail, { payToSet: [TREASURY], receiptOf, env: { REFUND_CASHCAT: "on" } }),
    prepare: (x, proof) => rr.prepareEvm(x, { asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" }, proof?.cashcat ? { tokenUnits: proof.units, clientFor: mkClient(10n ** 21n) } : { clientFor: mkClient(10n ** 21n) }),
    claim: async (id) => { if (status.get(id) !== "owed") return false; status.set(id, "sending"); return true; },
    release: async (id) => { status.set(id, "owed"); return true; },
    send: async (x, proof, p) => { sent.push(p); return `0x${"9".repeat(64)}`; },
    markPaid: async (id) => { status.set(id, "paid"); },
    pause: async () => {},
    log: { log: () => {}, warn: () => {}, error: () => {} },
  });
  ok(r.ok === 1 && sent.length === 1 && getAddress(sent[0].token) === getAddress(CC) && sent[0].amount === 250_000_000_000_000_000n && status.get(7) === "paid", "the run repays the CASHCAT row in CASHCAT and marks it paid");
}

// ---------------------------------------------------------------------------
// 6b. /terms says a CASHCAT payment is refunded in CASHCAT, only while the
// accept is on, and the refund runner does what it says.
{
  const { termsPage } = await import("../src/terms.js");
  const { readFileSync } = await import("node:fs");
  A.setCashcatAccept();
  const off = termsPage("https://agent402.tools");
  ok(!off.includes(A.CASHCAT_REFUND_TERMS) && !/CASHCAT/.test(off), "accept off: /terms names no CASHCAT refund");
  A.setCashcatAccept({ quoter: { quote: async () => null }, treasury: "0x000000000000000000000000000000000000dEaD" });
  const on = termsPage("https://agent402.tools");
  A.setCashcatAccept();
  const refunds = on.slice(on.indexOf('id="refunds"'));
  ok(refunds.includes(A.CASHCAT_REFUND_TERMS), "accept on: /terms Refunds says a CASHCAT payment is refunded in CASHCAT, in the units it moved");
  const runner = readFileSync(new URL("./refund-run.js", import.meta.url), "utf8");
  ok(/repaid IN CASHCAT, the exact base\s+\/\/\s+units that transaction moved/.test(runner) && /never repaid in USDG/.test(runner), "the refund runner repays CASHCAT in CASHCAT units and never in USDG, as the sentence says");
}

// 6e. /robinhood and /docs: one buyer sentence while the accept is on, the
// floor and the count read from code; nothing with it off.
{
  const { marketPage } = await import("../src/market-page.js");
  const { ledgerDocsPage } = await import("../src/ledger-docs.js");
  const F = await import("../src/network-floors.js");
  const { readFileSync } = await import("node:fs");
  const catalog = { "GET /api/uuid": { slug: "uuid", route: "GET /api/uuid", name: "UUID", price: "$0.02", category: "dev", description: "x", tags: [] }, "GET /api/hash": { slug: "hash", route: "GET /api/hash", name: "Hash", price: "$0.001", category: "dev", description: "y", tags: [] } };
  A.setCashcatAccept();
  A.setCashcatRouteCounter(null);
  ok(A.cashcatBuyerSentence(Object.values(catalog)) === "", "accept off: the buyer sentence is empty");
  const docsOff = ledgerDocsPage("https://agent402.tools", catalog);
  ok(!/cashcat/i.test(docsOff), "accept off: /docs names no CASHCAT");
  const rhOff = marketPage("robinhood", "https://agent402.tools", { snapshot: { sellers: [] }, cashcat: A.cashcatBuyerSentence(Object.values(catalog)) });
  ok(!/cashcat/i.test(rhOff), "accept off: /robinhood names no CASHCAT");
  A.setCashcatAccept({ quoter: { current: () => ({ usdPerToken: 0.04, path: "direct", at: Date.now() }), kick: () => null }, treasury: TREASURY });
  A.setCashcatRouteCounter((d) => d.slug === "uuid");
  const sentence = A.cashcatBuyerSentence(Object.values(catalog));
  const floor = F.robinhoodCashcatMinPriceUsd();
  ok(sentence.includes("CASHCAT beside USDG") && sentence.includes("1 tool takes it") && sentence.includes(`$${floor.toFixed(2)} or more a call`) && /approves Permit2 once/.test(sentence) && /converted at the chain's own pool prices, read from the route's 402/.test(sentence), `accept on: the sentence names CASHCAT, the derived count and floor, the one-time Permit2 approval and the 402's amount (${sentence})`);
  ok(!/relayer|gas|breaker|—/i.test(sentence), "the sentence names no relayer, gas or breaker, and has no em dash");
  const saved = process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD;
  process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD = "0.05";
  ok(A.cashcatBuyerSentence(Object.values(catalog)).includes("$0.05 or more a call"), "the floor in the sentence follows its setting");
  if (saved === undefined) delete process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD; else process.env.ROBINHOOD_CASHCAT_MIN_PRICE_USD = saved;
  A.setCashcatRouteCounter(null);
  ok(!/tools? takes? it/.test(A.cashcatBuyerSentence(Object.values(catalog))) && /flat-priced tools at/.test(A.cashcatBuyerSentence(Object.values(catalog))), "no paywall to count with: the sentence names no count");
  A.setCashcatRouteCounter((d) => d.slug === "uuid");
  const docsOn = ledgerDocsPage("https://agent402.tools", catalog);
  ok(docsOn.includes('id="cashcat"') && docsOn.includes("CASHCAT beside USDG"), "accept on: /docs carries the sentence");
  const rhOn = marketPage("robinhood", "https://agent402.tools", { snapshot: { sellers: [] }, cashcat: A.cashcatBuyerSentence(Object.values(catalog)) });
  ok(rhOn.includes('id="cashcat"') && rhOn.includes("CASHCAT beside USDG"), "accept on: /robinhood carries the sentence");
  // The callers: the chain page extras pass it for Robinhood Chain only, and the
  // paywall counts a route by its own live accepts at its list price on 4663.
  const { serverSource } = await import("./lib/server-source.js");
  const srv = serverSource();
  const extras = srv.slice(srv.indexOf("function chainPageExtras"), srv.indexOf("function chainPageExtras") + 1200);
  ok(/cashcat: caip2 === "eip155:4663" \? cashcatBuyerSentence\(Object\.values\(CATALOG\)\) : ""/.test(extras), "the chain page extras hand /robinhood the sentence, and no other chain");
  const pay = readFileSync(new URL("../src/payments.js", import.meta.url), "utf8");
  ok(/setCashcatRouteCounter\(\(def\) => acceptsFor\(def\)\.some\(isCashcatOption\) && !underCashcatFloor\(priceForNetwork\(def\.price, "eip155:4663"\)\)\)/.test(pay), "the count is the paywall's own accept builder, at the list price on Robinhood Chain");
  A.setCashcatRouteCounter(null);
  A.__resetCashcat();
}

// 7. Public surfaces with the switch off (FREE_MODE boot).
{
  const { bootServer } = await import("./lib/boot-server.js");
  const srv = await bootServer({ env: { FREE_MODE: "true", ROBINHOOD_CASHCAT_ACCEPT: "" } });
  try {
    for (const path of ["/llms.txt", "/llms-full.txt", "/.well-known/x402", "/api/rails", "/api/pricing", "/openapi.json", "/docs", "/robinhood"]) {
      const r = await fetch(`${srv.url}${path}`);
      const t = await r.text();
      ok(r.status === 200 && !/cashcat/i.test(t), `switch off: ${path} names no CASHCAT`);
    }
  } finally { await srv.stop(); }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
