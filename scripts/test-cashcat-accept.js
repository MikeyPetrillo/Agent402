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
const POOLS = {
  direct: "0x00000000000000000000000000000000000000d1",
  cw: "0x00000000000000000000000000000000000000d2",
  wu: "0x00000000000000000000000000000000000000d3",
};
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
  };
  for (const [k, v] of Object.entries(over)) w[k] = typeof v === "object" && v && !Array.isArray(v) ? { ...w[k], ...v } : v;
  const keyOf = { [POOLS.direct]: "direct", [POOLS.cw]: "cw", [POOLS.wu]: "wu" };
  const lc = (a) => String(a).toLowerCase();
  let calls = 0;
  const call = async (to, data) => {
    calls++;
    if (w.fail) throw new Error("rpc down");
    const { functionName, args } = decodeFunctionData({ abi: ABI, data });
    const r = (v) => encodeFunctionResult({ abi: ABI, functionName, result: v });
    if (functionName === "getPool") {
      const [a, b, fee] = args.map((x) => (typeof x === "string" ? lc(x) : x));
      const pair = [a, b].sort().join("|");
      const want = (x, y) => [lc(x), lc(y)].sort().join("|");
      // One pool per pair, at the 3000 tier.
      if (fee !== 3000) return r("0x0000000000000000000000000000000000000000");
      if (pair === want(CC, Q.ROBINHOOD_USDG) && w.direct.exists) return r(POOLS.direct);
      if (pair === want(CC, Q.ROBINHOOD_WETH) && w.cw.exists) return r(POOLS.cw);
      if (pair === want(Q.ROBINHOOD_WETH, Q.ROBINHOOD_USDG) && w.wu.exists) return r(POOLS.wu);
      return r("0x0000000000000000000000000000000000000000");
    }
    if (functionName === "balanceOf") {
      const k = keyOf[lc(args[0])];
      return r(k && lc(w[k].counter) === lc(to) ? w[k].counterBal : 0n);
    }
    const k = keyOf[lc(to)];
    const P = w[k];
    if (functionName === "slot0") return r([BigInt(Math.floor(Math.sqrt(P.raw) * 2 ** 96)), Math.floor(Math.log(P.raw) / Math.log(1.0001)), 1, 100, 100, 0, true]);
    if (functionName === "liquidity") return r(P.liquidity);
    if (functionName === "token0") return r(P.token0);
    if (functionName === "observe") {
      const tick = BigInt(Math.floor(Math.log(P.twapRaw ?? P.raw) / Math.log(1.0001)));
      return r([[0n, tick * BigInt(args[0][0])], [0n, 0n]]);
    }
    throw new Error(`unexpected ${functionName}`);
  };
  return { call, calls: () => calls, w };
}
const quoteOf = async (over, s = settings) => {
  const W = world(over);
  const q = Q.createCashcatQuoter({ reader: Q.createPoolReader(W.call), settings: s, log: () => {} });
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
// 3. The accept.
const rails = { evmCaip2: ["eip155:8453", RH], svmCaip2: [], stellarCaip2: [], avmCaip2: [], walletAddress: TREASURY, uptoCaip2: [], gatewayKinds: null };
const plain = { slug: "uuid", price: "$0.01" };
{
  A.__resetCashcat();
  const off = acceptsForItem(plain, rails);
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
  ok(!acceptsForItem(plain, { ...rails, cashcatWithheld: true }).some(A.isCashcatOption), "a route with no room beside its listing gets none");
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

  // The paid request: the signed amount inside the band is matched as signed.
  const band = A.cashcatPriceBand({});
  const units = 250_000_000_000_000_000n;
  ok(A.cashcatAmountFor({ priceUsd: "$0.01", usdPerToken: 0.04, signed: units - units / 100n, band }) === units - units / 100n, "a payment signed 1% under the current amount (price moved up) is matched as signed");
  ok(A.cashcatAmountFor({ priceUsd: "$0.01", usdPerToken: 0.04, signed: units - units / 10n, band }) === units, "10% under: not matched (the current amount is asked; the buyer gets a fresh 402, not charged)");
  ok(A.cashcatAmountFor({ priceUsd: "$0.01", usdPerToken: 0.04, signed: units + units / 50n, band }) === units + units / 50n, "2% over is matched as signed");
  ok(A.cashcatAmountFor({ priceUsd: "$0.01", usdPerToken: 0.04, signed: units * 2n, band }) === units, "double the amount is never taken (the buyer is asked the current amount)");
  current = { usdPerToken: 0.04, path: "direct", at: Date.now() };
  const payReq = { headers: { "payment-signature": encodePaymentHeader({ x402Version: 2, accepted: { scheme: "exact", network: RH, asset: CC, amount: String(units - units / 100n), payTo: TREASURY }, payload: { permit2Authorization: { from: SPEND } } }) } };
  const pk = A.filterCashcatOptions(opts, payReq);
  ok((await pk[2].price({ adapter: { req: payReq } })).amount === String(units - units / 100n), "on the paid request the price function answers the signed amount inside the band");
  A.__resetCashcat();
}

// ---------------------------------------------------------------------------
// 4. The boot gate.
{
  const code = (missing = null) => async (a) => (missing && a.toLowerCase() === missing.toLowerCase() ? "0x" : "0x6080");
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
  const mkPub = ({ used = false, logs = null } = {}) => {
    const sent = [];
    return {
      sent,
      readContract: async ({ functionName }) => (functionName === "nonceBitmap" ? (used ? 1n << (NONCE & 255n) : 0n) : 0n),
      getTransactionCount: async () => 0,
      getGasPrice: async () => 1_000_000n,
      getBalance: async () => 10n ** 18n,
      estimateGas: async (tx) => { sent.push({ estimate: tx.to }); return 100_000n; },
      request: async ({ method, params }) => { if (method === "eth_sendRawTransaction") sent.push({ raw: params[0] }); return null; },
      getTransactionReceipt: async ({ hash }) => ({ status: "success", transactionHash: hash, logs: logs || [transferLog(payer, TREASURY, AMOUNT)] }),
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
  const relayer = (pub, call) => createOwnRelayerClient({ key: generatePrivateKey(), network: RH, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", payTo: TREASURY, rpcUrl: "http://127.0.0.1:1", leaseImpl: lease, log: () => {}, screen: async () => "clear", permit2Tokens: [CC], publicClient: pub, schemeFor: schemeCalling(call) });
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
// 7. Public surfaces with the switch off (FREE_MODE boot).
{
  const { bootServer } = await import("./lib/boot-server.js");
  const srv = await bootServer({ env: { FREE_MODE: "true", ROBINHOOD_CASHCAT_ACCEPT: "" } });
  try {
    for (const path of ["/llms.txt", "/llms-full.txt", "/.well-known/x402", "/api/rails", "/api/pricing", "/openapi.json"]) {
      const r = await fetch(`${srv.url}${path}`);
      const t = await r.text();
      ok(r.status === 200 && !/cashcat/i.test(t), `switch off: ${path} names no CASHCAT`);
    }
  } finally { await srv.stop(); }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
