#!/usr/bin/env node
// A rejected payment is answered in the buyer's language (src/verify-hint.js):
// balance short vs stale authorization, on the 402, with a retry verb. Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { unclassifiedPaymentHint } from "../src/payment-reject.js";
import { encodeFunctionResult, decodeFunctionData } from "viem";
import { hintFor, balanceBucket, noteVerifyFailure, hintForCredential, credentialKeyOf, credentialKeyFromHeader, verifyHintMiddleware, usdcBalanceOnBase, _testResetForTest, _inflightForTest, _queuedForTest, _limitsForTest, decodeBalanceMulticall, baseRpcUrls } from "../src/verify-hint.js";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL: ${m}`); } };
const PAYER = "0xc59e74ed6386b2a12d892fff2509a6965a0498dc";
const REVERT = "[CDP (Base)] invalid_payload: contract call failed: unable to call contract: execution reverted";

// hintFor
const empty = hintFor({ reason: REVERT, balanceUsd: 0, priceUsd: 0.005, network: "eip155:8453", payer: PAYER });
ok(empty.retry === "fund-wallet" && /holds \$0\.0000 USDC on Base and this call costs \$0\.0050/.test(empty.hint) && /sign a NEW authorization/.test(empty.hint), "execution reverted + empty wallet -> fund-wallet, with the balance and the price");
// SUPERSEDED, not deleted (2026-09-19). This used to assert that a balance
// under the price is "fund-wallet" like an empty one. Measured on 30 days of
// production: 6,473 of 6,582 Base verify failures were this exact state - 20
// wallets holding USDC, just less than the price - each retrying the same
// doomed authorization 300-plus times, while a truly EMPTY wallet accounted
// for 10 attempts. "Fund the wallet" is a dead end for a buyer who can already
// afford something; naming what the balance covers is a route they can take
// now. An empty wallet still gets fund-wallet, which the case above pins.
const short = hintFor({ reason: REVERT, balanceUsd: 0.002, priceUsd: 0.005, payer: PAYER });
ok(short.retry === "lower-price-route" && short.wantsAffordable === true && /holds \$0\.0020/.test(short.hint), "a FUNDED wallet under the price is pointed at what it can afford, not told to top up");
ok(/\/api\/pricing/.test(short.hint) && /\/api\/find/.test(short.hint), "and the hint names the two surfaces that answer 'what can I afford'");
const stale = hintFor({ reason: REVERT, balanceUsd: 12.5, priceUsd: 0.005, payer: PAYER });
{
  // What sending a charged payment again gets, the balance read: told to look before paying twice.
  const used = "invalid_payload: contract call failed: execution reverted: FiatTokenV2: authorization is used or canceled";
  const again = [5, 0.001, null].map((balanceUsd) => hintFor({ reason: used, balanceUsd, priceUsd: 0.02, network: "eip155:8453", payer: "0x" + "ab".repeat(20) }).hint);
  for (const [reason, network] of [["Transaction simulation failed: AlreadyProcessed", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"], ["transaction already in ledger", "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8="]]) again.push(hintFor({ reason, balanceUsd: null, priceUsd: 0.02, network, payer: null }).hint);
  ok(again.every((h) => /sent before, that attempt may have been charged/.test(h) && !/othing was charged/.test(h)), `a used authorization is told an earlier attempt may have been charged, whatever the balance (${again.length})`);
}
ok(stale.retry === "fresh-authorization" && /nonce was already spent or its validity window has passed/.test(stale.hint) && /Never re-send/.test(stale.hint), "execution reverted with a funded wallet -> the authorization is stale: sign a fresh one");
ok(hintFor({ reason: REVERT, balanceUsd: null, priceUsd: 0.005 }).retry === "fresh-authorization", "unreadable balance never claims the wallet is empty");
ok(hintFor({ reason: "unsupported network eip155:1" , network: "eip155:1" }).retry === "other-network", "an unsupported network points at accepts");
ok(hintFor({ reason: "authorization expired (validBefore)" }).retry === "fresh-authorization", "expired -> fresh authorization");
ok(balanceBucket(null) === "unknown" && balanceBucket(0, 0.005) === "zero" && balanceBucket(0.001, 0.005) === "under-price" && balanceBucket(1, 0.005) === "covers-price", "balance buckets for telemetry carry no number");

// noteVerifyFailure + hintForCredential (stubbed balance read, controllable clock)
const SIG = "0x" + "11".repeat(65);
const cred = (nonce, from = PAYER) => ({ x402Version: 2, scheme: "exact", network: "eip155:8453", payload: { signature: SIG, authorization: { from, to: "0x000000000000000000000000000000000000dEaD", value: "5000", validAfter: "0", validBefore: "9999999999", nonce } } });
const toHeader = (c) => Buffer.from(JSON.stringify(c)).toString("base64");
const C1 = cred("0x" + "aa".repeat(32));
const K1 = credentialKeyOf(C1);
_testResetForTest();
let t = 1_000_000; const now = () => t;
const noted = await noteVerifyFailure({ paymentPayload: C1, network: "eip155:8453", reason: REVERT, priceUsd: 0.005, now, balanceReader: async () => 0 });
ok(noted.bucket === "zero" && noted.retry === "fund-wallet" && noted.key === K1 && hintForCredential(K1, { now })?.retry === "fund-wallet", "the hook stores the hint under the failed CREDENTIAL's key and reports the bucket");
ok(credentialKeyFromHeader(toHeader(C1)) === K1, "the raw payment header hashes to the same credential key the hook stored under");
ok(credentialKeyOf(cred("0x" + "aa".repeat(32), PAYER.toUpperCase().replace("0X", "0x"))) === K1, "credential key is case-insensitive on the address");
ok(credentialKeyOf(cred("0x" + "bb".repeat(32))) !== K1 && hintForCredential(credentialKeyOf(cred("0x" + "bb".repeat(32))), { now }) === null, "a FRESH authorization from the same wallet is a new key with no inherited hint");
const forged = { ...C1, payload: { ...C1.payload, signature: "0x" + "99".repeat(65) } };
ok(credentialKeyOf(forged) !== K1 && hintForCredential(credentialKeyOf(forged), { now }) === null, "a header naming the same payer with a different signature never sees that payer's hint (no balance oracle by address)");
t += 5 * 60_000 + 1;
ok(hintForCredential(K1, { now }) === null, "a hint expires after five minutes");
ok((await noteVerifyFailure({ payer: "not-an-address", network: "eip155:8453", reason: REVERT, priceUsd: 0.005, now })) === null, "a non-EVM payer gets no balance read and no hint");
let reads = 0;
const C2 = cred("0x" + "cc".repeat(32));
await noteVerifyFailure({ paymentPayload: C2, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", reason: REVERT, priceUsd: 0.005, now, balanceReader: async () => { reads++; return 1; } });
ok(reads === 0 && hintForCredential(credentialKeyOf(C2), { now })?.retry === "fresh-authorization", "a non-Base network never reads the Base balance; the hint still says to sign fresh");
// A Circle Gateway batched payment is paid from the signer's Gateway deposit:
// a balance refusal from Gateway never reads the wallet's Base balance, and
// the hint says to deposit, not to fund the wallet.
{
  const batched = { x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", amount: "5000", extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x77777777dcc4d5a8b6e418fd04d8997ef11000ee" } }, payload: cred("0x" + "dd".repeat(32)).payload };
  let gwReads = 0;
  const g = await noteVerifyFailure({ paymentPayload: batched, network: "eip155:8453", reason: "insufficient_balance", priceUsd: 0.005, now, balanceReader: async () => { gwReads++; return 12; } });
  ok(gwReads === 0 && g.balanceUsd === null, "a batched payment on Base reads no wallet balance (the deposit is what paid)");
  {
    // `needs` names the wallet's asset on the network: a batched payment is
    // paid from the deposit, so its refusal carries none; the same refusal of
    // a plain payment does (the control).
    const reqs = { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "5000", payTo: "0x" + "ee".repeat(20) };
    const gN = await noteVerifyFailure({ paymentPayload: batched, network: "eip155:8453", reason: "insufficient_balance", priceUsd: 0.005, requirements: reqs, now, balanceReader: async () => 0 });
    const plain = await noteVerifyFailure({ paymentPayload: cred("0x" + "de".repeat(32)), network: "eip155:8453", reason: "insufficient_balance", priceUsd: 0.005, requirements: reqs, now, balanceReader: async () => 0 });
    ok(gN.reasonClass === "insufficient-funds" && !("needs" in gN), `a short Gateway deposit carries no needs (${JSON.stringify(gN.needs)})`);
    ok(plain.reasonClass === "insufficient-funds" && plain.needs?.asset === reqs.asset && plain.needs?.amount === reqs.amount, `control: a plain payment's short balance carries needs (${JSON.stringify(plain.needs)})`);
    // Algorand: "asset missing from <address>" is the paying wallet's missing
    // opt-in only when the address is not the payee, read from the accept's payTo.
    const ALGO_NET = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
    const PAYTO = "B".repeat(58), BUYER = "A".repeat(58);
    const algoReqs = { network: ALGO_NET, asset: "31566704", amount: "5000", payTo: PAYTO };
    const optIn = await noteVerifyFailure({ paymentPayload: cred("0x" + "ad".repeat(32)), network: ALGO_NET, reason: `simulation_failed: asset 31566704 missing from ${BUYER}`, priceUsd: 0.005, requirements: algoReqs, now, balanceReader: async () => null });
    ok(optIn.reasonClass === "no-token-account" && optIn.needs?.network === ALGO_NET, `an Algorand wallet not opted in is classified from the accept's payTo (${optIn.reasonClass})`);
    const payee = await noteVerifyFailure({ paymentPayload: cred("0x" + "ae".repeat(32)), network: ALGO_NET, reason: `simulation_failed: asset 31566704 missing from ${PAYTO}`, priceUsd: 0.005, requirements: algoReqs, now, balanceReader: async () => null });
    ok(payee.reasonClass !== "no-token-account", `control: the payee's own missing opt-in is not the buyer's (${payee.reasonClass})`);
  }
  ok(g.reasonClass === "insufficient-funds" && g.retry === "fund-gateway-deposit" && /Circle Gateway balance holds less than this call costs \(\$0\.0050\) on Base\./.test(g.hint) && /Deposit USDC into Circle Gateway/.test(g.hint) && /NEW authorization/.test(g.hint), `a short Gateway balance says to deposit, with its own retry verb and the price (${g.hint})`);
  {
    // The middleware reads the wall clock: note the failure under it.
    await noteVerifyFailure({ paymentPayload: batched, network: "eip155:8453", reason: "insufficient_balance", priceUsd: 0.005, now: () => Date.now(), balanceReader: async () => { gwReads++; return 12; } });
    const mwG = verifyHintMiddleware();
    const resG = { statusCode: 402, headersSent: false, headers: {}, out: null, setHeader(k, v) { this.headers[k] = v; }, json(b) { this.out = b; return this; } };
    mwG({ headers: { "payment-signature": toHeader(batched) } }, resG, () => {});
    resG.json({ x402Version: 2, accepts: [] });
    ok(resG.out.retry === "fund-gateway-deposit" && resG.out.reason === "insufficient-funds" && resG.headers["Retry-After"] === "60", `the 402 to the retried batched credential carries the deposit verb and a slowing Retry-After (${resG.out.retry}, ${resG.headers["Retry-After"]})`);
  }
  ok(hintFor({ reason: "insufficient_balance", balanceUsd: null, priceUsd: 0.005, network: "eip155:8453", payer: PAYER }).hint.includes("Fund the wallet") && !hintFor({ reason: "insufficient_balance", balanceUsd: null, priceUsd: 0.005, network: "eip155:8453", payer: PAYER }).hint.includes("Gateway"), "control: the same word on a plain payment still says to fund the wallet");
  const other = await noteVerifyFailure({ paymentPayload: { ...batched, payload: cred("0x" + "ee".repeat(32)).payload }, network: "eip155:8453", reason: "invalid_signature", priceUsd: 0.005, now, balanceReader: async () => { gwReads++; return 12; } });
  ok(gwReads === 0 && other.retry === "fresh-authorization" && !/Gateway/.test(other.hint), "another refusal of a batched payment reads no balance and keeps its own words");
}

// usdcBalanceOnBase: one multicall eth_call, cache, unreadable -> null
const AGG3 = [{ type: "function", name: "aggregate3", stateMutability: "payable",
  inputs: [{ name: "calls", type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "allowFailure", type: "bool" }, { name: "callData", type: "bytes" }] }],
  outputs: [{ name: "returnData", type: "tuple[]", components: [{ name: "success", type: "bool" }, { name: "returnData", type: "bytes" }] }] }];
const MC3 = "0xca11bde05977b3631167028862be2a173976ca11";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
// A stub Base RPC answering aggregate3 the way Multicall3 does: balanceOf per
// inner call, from a balance table keyed by address (default zero).
const rpcAnswer = (body, table = {}) => {
  const { args } = decodeFunctionData({ abi: AGG3, data: body.params[0].data });
  const result = encodeFunctionResult({ abi: AGG3, functionName: "aggregate3", result: args[0].map((c) => {
    const who = "0x" + c.callData.slice(-40).toLowerCase();
    return { success: c.target.toLowerCase() === USDC, returnData: "0x" + BigInt(table[who] ?? 0).toString(16).padStart(64, "0") };
  }) });
  return { jsonrpc: "2.0", id: body.id, result };
};
_testResetForTest();
let calls = [];
const fetchOk = async (url, init) => { const b = JSON.parse(init.body); calls.push(b); return { json: async () => rpcAnswer(b, { [PAYER]: 1_250_000 }) }; };
const b1 = await usdcBalanceOnBase(PAYER, { fetchImpl: fetchOk, now, rpcUrls: ["https://rpc.test"] });
const b2 = await usdcBalanceOnBase(PAYER, { fetchImpl: fetchOk, now, rpcUrls: ["https://rpc.test"] });
const inner = calls[0] && decodeFunctionData({ abi: AGG3, data: calls[0].params[0].data }).args[0];
ok(b1 === 1.25 && b2 === 1.25 && calls.length === 1 && calls[0].method === "eth_call" && calls[0].params[0].to.toLowerCase() === MC3
  && inner.length === 1 && inner[0].target.toLowerCase() === USDC && inner[0].callData === "0x70a08231" + PAYER.slice(2).padStart(64, "0"),
  "balanceOf(payer) on Base USDC through Multicall3, decoded at 6 decimals, cached for a minute");
ok((await usdcBalanceOnBase(PAYER, { fetchImpl: async () => { throw new Error("rpc down"); }, now: () => t + 120_000, rpcUrls: ["https://rpc.test"] })) === null, "an RPC failure reads as unknown, never zero");
ok(decodeBalanceMulticall(encodeFunctionResult({ abi: AGG3, functionName: "aggregate3", result: [{ success: false, returnData: "0x" }] }), 1)[0] === null, "a failed inner call reads as unknown, never zero");
{
  const urls = baseRpcUrls({ ALCHEMY_API_KEY: "k" });
  ok(urls[0] === "https://mainnet.base.org" && /alchemy/.test(urls[2]) && urls.length === 3, "RPC order: two public endpoints first, Alchemy last (a forged header must not buy a metered read first)");
  ok(baseRpcUrls({ ALCHEMY_API_KEY: "k", AGENT402_BASE_RPC: "http://127.0.0.1:1/rpc" }).join() === "http://127.0.0.1:1/rpc", "an explicit AGENT402_BASE_RPC is used alone, so a stubbed boot never reaches a public node");
  ok(baseRpcUrls({}).length === 2 && baseRpcUrls({})[0] === "https://mainnet.base.org", "with no configuration the read still has a public fallback");
}
// Fallback: the first RPC answers a JSON-RPC rate-limit error, the second answers.
{
  _testResetForTest();
  const seen = [];
  const f = async (url, init) => { seen.push(url); const b = JSON.parse(init.body);
    return { json: async () => (url === "https://a.test" ? { jsonrpc: "2.0", id: 1, error: { code: -32016, message: "over rate limit" } } : rpcAnswer(b, { [PAYER]: 2_000_000 })) }; };
  const v = await usdcBalanceOnBase(PAYER, { fetchImpl: f, now: () => Date.now(), rpcUrls: ["https://a.test", "https://b.test"] });
  ok(v === 2 && seen.join() === "https://a.test,https://b.test", "a rate-limited RPC falls through to the next one inside the same read");
}

// middleware: merge on a 402 that carries the SAME credential only
_testResetForTest();
await noteVerifyFailure({ paymentPayload: C1, network: "eip155:8453", reason: REVERT, priceUsd: 0.005, now: () => Date.now(), balanceReader: async () => 0 });
const mw = verifyHintMiddleware();
const H1 = toHeader(C1);
const mkRes = (status) => { const r = { statusCode: status, headersSent: false, headers: {}, out: null, setHeader(k, v) { this.headers[k] = v; }, json(b) { this.out = b; return this; } }; return r; };
const r1 = mkRes(402); mw({ headers: { "payment-signature": H1 } }, r1, () => {}); r1.json({ x402Version: 2, error: REVERT, accepts: [{ network: "eip155:8453" }] });
ok(r1.out.error === REVERT && r1.out.accepts.length === 1 && r1.out.retry === "fund-wallet" && /holds \$0\.0000/.test(r1.out.hint) && r1.out.payerUsdcOnBase === 0 && r1.headers["Retry-After"] === "60", "a 402 to the retried credential carries error + accepts untouched plus hint, retry, the payer's own balance and Retry-After");
const r2 = mkRes(402); let passed = false; mw({ headers: {} }, r2, () => { passed = true; }); r2.json({ x402Version: 2, accepts: [] });
ok(passed && r2.out.hint === undefined && r2.headers["Retry-After"] === undefined, "a bare 402 (no payment header) is untouched");
const r3 = mkRes(200); mw({ headers: { "payment-signature": H1 } }, r3, () => {}); r3.json({ ok: true });
ok(r3.out.hint === undefined && Object.keys(r3.out).join() === "ok", "a 200 to a paying request is untouched");
const r6 = mkRes(402); mw({ headers: { "payment-signature": toHeader(forged) } }, r6, () => {}); r6.json({ x402Version: 2 });
ok(r6.out.hint === undefined && r6.out.payerUsdcOnBase === undefined, "a forged header naming the same payer gets NO hint and NO balance (the hint is bound to the credential, not the address)");
const r7 = mkRes(402); mw({ headers: { "x-payment": "bm90LWEtcGF5bWVudA" } }, r7, () => {}); r7.json({ x402Version: 2 });
ok(r7.out.hint === undefined, "an undecodable payment header is untouched");
_testResetForTest();
const r5 = mkRes(402); mw({ headers: { "payment-signature": H1 } }, r5, () => {}); r5.json({ x402Version: 2 });
ok(r5.out.hint === undefined, "no remembered failure for this credential -> no hint (never a guess)");

// --- a SETTLEMENT refused on our billing quota names the rail, not the wallet -
// The vendor writes the settle receipt as a PAYMENT-RESPONSE header and then
// `res.status(402).json({})`; before 2026-09-28 that `{}` was all the buyer got.
{
  _testResetForTest();
  const mkSettled = (receipt) => {
    const r = mkRes(402);
    r.getHeader = (k) => (/^payment-response$/i.test(k) && receipt ? Buffer.from(JSON.stringify(receipt)).toString("base64") : undefined);
    return r;
  };
  const ALGO = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
  const req = { headers: { "payment-signature": H1 } };
  const q = mkSettled({ success: false, errorReason: "subcent_quota_exceeded", errorMessage: "subcent_quota_exceeded", network: ALGO, transaction: "" });
  mw(req, q, () => {}); q.json({ altPayment: { protocol: "proof-of-work" } });
  ok(q.out.reason === "facilitator-quota" && q.out.retry === "other-network" && q.out.network === ALGO, `a quota-refused settlement answers reason facilitator-quota, retry other-network, and the network (got ${JSON.stringify({ reason: q.out.reason, retry: q.out.retry })})`);
  ok(/temporarily unavailable/i.test(q.out.error) && /Algorand facilitator/.test(q.out.hint) && /not because of your wallet/.test(q.out.hint) && /Nothing was charged/.test(q.out.hint) && /another network/.test(q.out.hint), `the words name the rail as unavailable, clear the wallet, say nothing was charged and point to the other networks (got: ${q.out.hint})`);
  ok(q.out.altPayment?.protocol === "proof-of-work" && q.headers["Retry-After"] === undefined, "the rest of the body survives, and no Retry-After invites a retry on the same rail");
  ok(req.__paymentRejectReason === "facilitator-quota", "the paywall rollup records the class");
  const g = mkSettled({ success: false, errorReason: "free_tier_exhausted", network: "eip155:43114" });
  mw({ headers: { "payment-signature": H1 } }, g, () => {}); g.json({});
  ok(g.out.reason === "facilitator-quota" && g.out.network === "eip155:43114", "an EVM facilitator's free_tier_exhausted gets the same answer, naming its network id");
  // Control: a buyer-side settle failure is NOT relabelled as ours.
  const f = mkSettled({ success: false, errorReason: "insufficient_funds", network: ALGO });
  mw({ headers: { "payment-signature": H1 } }, f, () => {}); f.json({});
  ok(f.out.reason !== "facilitator-quota" && f.out.retry !== "other-network", "a genuine settle failure (insufficient_funds) is never answered as a facilitator quota");
  const t = mkSettled({ success: false, errorReason: "transaction_failed", errorMessage: "rpc quota exceeded", network: "eip155:43114" });
  mw({ headers: { "payment-signature": H1 } }, t, () => {}); t.json({});
  ok(t.out.reason !== "facilitator-quota", "nor is a payment verdict (transaction_failed) whose message happens to mention a quota");
  _testResetForTest();
}

// BURST (reproduces 2026-09-28: ~30 distinct zero-balance wallets in one
// minute, half read "unknown" because the fifth concurrent read was refused).
// 42 distinct wallets at once now all read, in ONE RPC request.
{
  _testResetForTest();
  const addr = (i) => "0x" + String(i).padStart(40, "0");
  let requests = 0, concurrent = 0, peak = 0;
  const f = async (url, init) => { requests++; concurrent++; peak = Math.max(peak, concurrent);
    await new Promise((r) => setTimeout(r, 30)); concurrent--; const b = JSON.parse(init.body); return { json: async () => rpcAnswer(b) }; };
  const got = await Promise.all(Array.from({ length: 42 }, (_, i) => usdcBalanceOnBase(addr(i + 1), { fetchImpl: f, now: () => Date.now(), rpcUrls: ["https://rpc.test"] })));
  ok(got.every((v) => v === 0), `a burst of 42 distinct zero-balance wallets reads every balance as zero (unknown: ${got.filter((v) => v == null).length})`);
  ok(requests === 1, `and costs one RPC request, not 42 (made ${requests})`);
  ok(_inflightForTest() === 0 && _queuedForTest() === 0, "queue and in-flight count drain after the burst");
  // Past one batch: 250 wallets -> ceil(250/100) requests, never more than the in-flight bound at once.
  _testResetForTest(); requests = 0; peak = 0;
  const many = await Promise.all(Array.from({ length: 250 }, (_, i) => usdcBalanceOnBase(addr(1000 + i), { fetchImpl: f, now: () => Date.now(), rpcUrls: ["https://rpc.test"] })));
  ok(many.every((v) => v === 0) && requests === 3 && peak <= _limitsForTest.MAX_BATCHES_INFLIGHT, `250 wallets read in ${requests} requests with at most ${peak} in flight (bound ${_limitsForTest.MAX_BATCHES_INFLIGHT})`);
}
// BOUNDS that stop this being an amplifier: a stalled RPC never holds a
// caller past the wait, and a flood past the queue cap answers unknown at once.
{
  _testResetForTest();
  const addr = (i) => "0x" + String(i).padStart(40, "0");
  let release; const gate = new Promise((r) => { release = r; });
  let requests = 0;
  const stall = async (url, init) => { requests++; await gate; return { json: async () => rpcAnswer(JSON.parse(init.body)) }; };
  const start = Date.now();
  const flood = Array.from({ length: 500 }, (_, i) => usdcBalanceOnBase(addr(5000 + i), { fetchImpl: stall, now: () => Date.now(), rpcUrls: ["https://rpc.test"] }));
  const extraStart = Date.now();
  const extra = await usdcBalanceOnBase(addr(9999), { fetchImpl: stall, now: () => Date.now(), rpcUrls: ["https://rpc.test"] });
  // "At once" is read against the wait a queued wallet serves (WAIT_MS, while
  // the RPC stalls): unknown inside half of it was never queued.
  ok(extra === null && Date.now() - extraStart < _limitsForTest.WAIT_MS / 2, `past the queue cap a new wallet reads unknown at once (never an unbounded queue; ${Date.now() - extraStart} ms of a ${_limitsForTest.WAIT_MS} ms wait)`);
  const r = await Promise.all(flood);
  const took = Date.now() - start;
  ok(r.every((v) => v === null) && took < _limitsForTest.WAIT_MS + 400, `a stalled RPC holds no caller past the wait (${took} ms, bound ${_limitsForTest.WAIT_MS})`);
  ok(requests <= _limitsForTest.MAX_BATCHES_INFLIGHT, `a stalled RPC gets at most ${_limitsForTest.MAX_BATCHES_INFLIGHT} requests however many wallets ask (made ${requests})`);
  release();
  await new Promise((r) => setTimeout(r, 50));
  _testResetForTest();
}

// --- an UNCLASSIFIED refusal is no longer silent to the buyer -------------
// It used to be telemetry only: a developer whose client failed in a way we had
// no name for got an unadorned 402 from the one system that could see exactly
// what they sent. It is also as likely to be our defect as theirs.
{
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const paymentHeader = b64({
    x402Version: 2, scheme: "exact", network: "eip155:8453",
    accepted: { amount: "1000", asset: "0xAAAA" },
    payload: { authorization: { from: "0xF00D", to: "0xBEEF", value: "1000", nonce: "0xdead" }, signature: "0xSIGNATURE" },
  });
  const paymentRequiredHeader = b64({
    x402Version: 2,
    accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0xAAAA", payTo: "0xBEEF", maxTimeoutSeconds: 300, extra: { name: "USD Coin" } }],
  });
  const h = unclassifiedPaymentHint({ paymentHeader, paymentRequiredHeader });
  ok(h && h.reason === "unclassified", "a decodable payment that matches nothing produces a buyer-facing hint");
  ok(/top level: accepted, network, payload, scheme, x402Version/.test(h.detail), "it names the top-level field NAMES the client sent");
  ok(/authorization: from, nonce, to, value/.test(h.detail), "and the authorization field names, sorted");
  ok(/amount, asset, maxTimeoutSeconds, network, payTo, scheme/.test(h.detail), "and what one accepts entry actually carries, so the two can be compared");

  // The rule that makes this safe to print: a payment header is a credential.
  for (const secret of ["0xSIGNATURE", "0xdead", "0xF00D", "0xAAAA", "1000"]) {
    ok(!h.detail.includes(secret), `no VALUE is echoed (${secret})`);
  }
  ok(/the fault may be ours/.test(h.detail), "it invites a report, because an unclassified refusal is as likely to be our defect");

  ok(unclassifiedPaymentHint({ paymentHeader: "not-base64", paymentRequiredHeader }) === null, "an undecodable header is left to the malformed-header class");
  ok(unclassifiedPaymentHint({ paymentHeader, paymentRequiredHeader: null }) === null, "with no advertised requirements there is nothing to compare against, so it stays quiet");
}

// --- a beforeVerify hook's refusal, relayed (12-15) --------------------------
// A hook of ours that refuses a payment before any facilitator is asked
// ({ abort, reason, message }) reaches the buyer only as the PAYMENT-REQUIRED
// `error`: the vendor drops the message. A listed reason is answered with its
// own words and retry verb, not "matched no requirement"; an unlisted one, and
// a 402 whose header names no error, answer exactly as before.
{
  const { beforeVerifyAbortOf, BEFORE_VERIFY_ABORTS } = await import("../src/verify-hint.js");
  const { SVM_FEE_PAYER_NOT_OFFERED, SVM_FEE_PAYER_NOT_OFFERED_MESSAGE } = await import("../src/svm-facilitator-split.js");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const SOLN = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const accept = { scheme: "exact", network: SOLN, amount: "1000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "DdeMfXrDae49VAkvVZHUhWh7FDuirAuFCuuJruqXv5G2", maxTimeoutSeconds: 300, extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } };
  // The payment echoes the offer exactly: the classifier finds nothing wrong with it.
  const payment = b64({ x402Version: 2, accepted: accept, payload: { transaction: "AQID" } });
  const offer = (error) => b64({ x402Version: 2, ...(error ? { error } : {}), accepts: [accept] });
  ok(Object.keys(BEFORE_VERIFY_ABORTS).join() === SVM_FEE_PAYER_NOT_OFFERED, "the relayed reasons are a named list (the split's fee-payer refusal)");
  ok(beforeVerifyAbortOf(offer(SVM_FEE_PAYER_NOT_OFFERED))?.detail === SVM_FEE_PAYER_NOT_OFFERED_MESSAGE, "beforeVerifyAbortOf reads a listed reason from the header's error");
  ok(beforeVerifyAbortOf(offer("No matching payment requirements")) === null && beforeVerifyAbortOf(offer("insufficient_funds")) === null && beforeVerifyAbortOf(offer(null)) === null && beforeVerifyAbortOf("%%") === null && beforeVerifyAbortOf(null) === null, "...and nothing else (an unlisted reason, no error, an unreadable header)");
  const answer = (prHeader, body) => {
    _testResetForTest();
    const mwA = verifyHintMiddleware();
    const res = { statusCode: 402, headersSent: false, headers: {}, out: null, setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return String(k).toLowerCase() === "payment-required" ? prHeader : undefined; }, json(b) { this.out = b; return this; } };
    const req = { headers: { "payment-signature": payment } };
    mwA(req, res, () => {});
    res.json(body);
    return { out: res.out, headers: res.headers, req };
  };
  const relayed = answer(offer(SVM_FEE_PAYER_NOT_OFFERED), { error: SVM_FEE_PAYER_NOT_OFFERED });
  ok(relayed.out.reason === SVM_FEE_PAYER_NOT_OFFERED && relayed.out.hint === SVM_FEE_PAYER_NOT_OFFERED_MESSAGE && relayed.out.retry === "rebuild-payment" && relayed.headers["Retry-After"] === "5", `a listed abort is relayed: its reason, its sentence, its retry verb (${JSON.stringify({ reason: relayed.out.reason, retry: relayed.out.retry })})`);
  ok(relayed.req.__paymentRejectReason === SVM_FEE_PAYER_NOT_OFFERED, "...and the refusal record reads the same reason");
  ok(!/matched no requirement/.test(String(relayed.out.hint)), "...never the unclassified 'matched no requirement' sentence");
  const unlisted = answer(offer("some_other_hook_reason"), { error: "some_other_hook_reason" });
  ok(unlisted.out.reason === "unclassified" && /matched no requirement/.test(unlisted.out.hint), `control: an unlisted reason answers exactly as before (unclassified) (${unlisted.out.reason})`);
  const none = answer(offer(null), {});
  ok(none.out.reason === "unclassified", "control: a header with no error answers exactly as before");
  // A classifier verdict still wins: a payment whose echo differs is named for that, whatever the error.
  const diff = b64({ x402Version: 2, accepted: { ...accept, amount: "999" }, payload: { transaction: "AQID" } });
  _testResetForTest();
  const mwD = verifyHintMiddleware();
  const resD = { statusCode: 402, headersSent: false, headers: {}, out: null, setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return String(k).toLowerCase() === "payment-required" ? offer(SVM_FEE_PAYER_NOT_OFFERED) : undefined; }, json(b) { this.out = b; return this; } };
  mwD({ headers: { "payment-signature": diff } }, resD, () => {});
  resD.json({});
  ok(resD.out.reason === "requirements-mismatch", `control: a requirements mismatch is still named first (${resD.out.reason})`);
}

// --- a verify with no verdict: not checked, nothing charged, same payment ---
// Our request timing out or failing to connect, the facilitator answering an
// HTTP error, or an on-chain check of ours that could not finish proves
// nothing about the payment. Each is answered with the same-payment retry,
// never "sign a fresh authorization" and never "pay on a network listed", and
// a 5xx body that happens to say "network" is not read as wrong-network advice.
{
  const NOT_CHECKED = [
    ["our time limit (core client)", "Facilitator verify request timed out after 15000ms", /did not complete/],
    ["our time limit (Circle client)", "Circle facilitator verify failed (0): timeout", /did not complete/],
    ["DNS", "fetch failed [ENOTFOUND syscall=getaddrinfo]", /did not complete/],
    ["connection reset", "fetch failed [ECONNRESET syscall=read]", /did not complete/],
    ["aborted", "This operation was aborted", /did not complete/],
    ["facilitator 5xx with 'network' in its body", 'Facilitator verify failed (502): {"error":"upstream network unreachable"}', /answered HTTP 502/],
    ["facilitator 503 (Circle)", "circle_http_503: Circle facilitator answered HTTP 503", /answered HTTP 503/],
    ["facilitator 429", "Facilitator verify failed (429): rate limited", /answered HTTP 429/],
    ["our credentials refused", "Facilitator verify failed (401): unauthorized", /refused this server's own credentials \(HTTP 401\)/],
    ["contract signature unverifiable", "contract_signature_unverifiable", /could not finish its own on-chain check/],
    ["contract-wallet check failed", "contract_wallet_check_failed", /could not finish its own on-chain check/],
  ];
  for (const [label, reason, says] of NOT_CHECKED) {
    for (const network of ["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "stellar:pubnet"]) {
      const h = hintFor({ reason, balanceUsd: null, priceUsd: 0.005, network, payer: PAYER, detail: "insufficient balance on the network" });
      ok(h.reason === "not-checked" && h.retry === "same-payment" && h.retryAfterSeconds === 5 && says.test(h.hint) && /not checked/.test(h.hint) && /Nothing was charged/.test(h.hint) && /same payment again/.test(h.hint)
        && !/[Ss]ign a fresh authorization|sign a NEW|Pay on a network listed|[Ff]und the wallet/.test(h.hint), `${label} on ${network.split(":")[0]}: not-checked, same-payment, no new-signature or other-network advice (${h.reason}/${h.retry}: ${String(h.hint).slice(0, 90)})`);
    }
  }
  // Controls beside them: a definite verdict keeps its own advice.
  ok(hintFor({ reason: "unsupported network eip155:1", network: "eip155:1" }).retry === "other-network", "control: an unsupported network still points at accepts");
  ok(hintFor({ reason: "invalid_network" }).retry === "other-network", "control: invalid_network still points at accepts");
  ok(hintFor({ reason: 'Facilitator verify failed (400): {"error":"bad network"}' }).retry !== "other-network", "a 400 body that only mentions a network is not wrong-network advice");
  for (const reason of ['Facilitator verify failed (400): {"error":"request timeout while waiting for receipt; nonce used"}', "Facilitator verify failed (422): fetch failed upstream; invalid signature", "gateway_http_409: aborted, authorization already used"]) {
    ok(hintFor({ reason, network: "eip155:8453", payer: PAYER }).reason !== "not-checked", `a definite 4xx is never not-checked on transport words in its body (${reason.slice(0, 60)})`);
  }
  ok(hintFor({ reason: REVERT, balanceUsd: 0, priceUsd: 0.005, network: "eip155:8453", payer: PAYER }).retry === "fund-wallet", "control: a revert with an empty wallet still says fund-wallet");
  ok(hintFor({ reason: "invalid_exact_evm_payload_signature" }).retry === "fresh-authorization", "control: a signature verdict still says sign a fresh authorization");
  // Through the hook and the 402: no Base balance read for a not-checked
  // failure, and the retried header gets the class, the verb and Retry-After 5.
  _testResetForTest();
  let reads = 0;
  const C = cred("0x" + "5c".repeat(32));
  const n = await noteVerifyFailure({ paymentPayload: C, network: "eip155:8453", reason: "fetch failed [ETIMEDOUT]", priceUsd: 0.005, now: () => Date.now(), balanceReader: async () => { reads++; return 0; } });
  ok(reads === 0 && n.reasonClass === "not-checked" && n.bucket === "unknown", `a not-checked failure reads no balance (reads ${reads}, ${n.reasonClass})`);
  const mw = verifyHintMiddleware();
  const res = { statusCode: 402, headersSent: false, headers: {}, out: null, setHeader(k, v) { this.headers[k] = v; }, json(b) { this.out = b; return this; } };
  mw({ headers: { "payment-signature": toHeader(C) } }, res, () => {});
  res.json({ x402Version: 2, accepts: [] });
  ok(res.out.reason === "not-checked" && res.out.retry === "same-payment" && res.headers["Retry-After"] === "5" && /not checked/.test(res.out.hint) && !("payerUsdcOnBase" in res.out), `the 402 to the same header says not-checked, same-payment, Retry-After 5 (${JSON.stringify({ reason: res.out.reason, retry: res.out.retry, ra: res.headers["Retry-After"] })})`);
}

// --- the published reason table cannot drift from the classifier ----------
// /x402-test teaches developers this vocabulary. A class the classifier can
// emit and the table does not document is a developer reading a page that does
// not describe the server answering them.
{
  const { readFileSync } = await import("node:fs");
  const { REJECTION_REASONS } = await import("../src/payment-reject.js");
  const src = readFileSync(new URL("../src/payment-reject.js", import.meta.url), "utf8");
  const emitted = new Set([...src.matchAll(/reason:\s*"([a-z-]+)"/g)].map((m) => m[1]));
  const documented = new Set(REJECTION_REASONS.map((r) => r.reason));
  const undocumented = [...emitted].filter((r) => !documented.has(r));
  ok(undocumented.length === 0, `every reason the classifier emits is documented${undocumented.length ? ` - missing: ${undocumented.join(", ")}` : ""}`);
  const phantom = [...documented].filter((r) => !emitted.has(r));
  ok(phantom.length === 0, `and the table documents nothing the classifier cannot emit${phantom.length ? ` - phantom: ${phantom.join(", ")}` : ""}`);
  ok(REJECTION_REASONS.every((r) => typeof r.means === "string" && r.means.length > 30), "each documented reason explains itself in a sentence, not a restated slug");
  // The two funding classes are documented as the hints word them: the
  // retry verb each hint carries, the rails a no-account refusal comes from
  // (read from the hints themselves), and what `needs` carries (needsOf).
  const { needsOf } = await import("../src/verify-hint.js");
  const { RAILS } = await import("../src/rails.js");
  const { ALGORAND_MAINNET_CAIP2 } = await import("../src/avm-network.js");
  const SOL = RAILS.find((r) => /^solana:/.test(r.caip2)).caip2;
  const noAccount = [
    hintFor({ reason: "transaction_simulation_failed", detail: "InstructionError:[2 InvalidAccountData]", network: SOL, priceUsd: 0.01 }),
    hintFor({ reason: "simulation_failed", detail: "HostError: Error(Contract, #13) trustline entry is missing", network: "stellar:pubnet", priceUsd: 0.01 }),
    hintFor({ reason: "simulation_failed", detail: `asset 31566704 missing from ${"A".repeat(58)}`, payTo: "B".repeat(58), network: ALGORAND_MAINNET_CAIP2, priceUsd: 0.01 }),
  ];
  const short = hintFor({ reason: "invalid_exact_evm_insufficient_balance", network: "eip155:137", priceUsd: 0.01 });
  const needsKeys = Object.keys(needsOf({ network: "eip155:137", asset: "0x" + "ab".repeat(20), amount: "10000" }) || {});
  const means = Object.fromEntries(REJECTION_REASONS.map((r) => [r.reason, r.means]));
  ok(noAccount.every((h) => h.reason === "no-token-account" && h.retry === noAccount[0].retry) && short.reason === "insufficient-funds", "control: each rail's no-account hint and the short-balance hint carry their class");
  const railsNamed = noAccount.map((h) => RAILS.find((r) => h.hint.includes(` on ${r.name}`))?.name);
  const m = String(means["no-token-account"] || "");
  ok(railsNamed.every(Boolean) && railsNamed.every((r) => m.includes(r)) && m.includes(`retry is ${noAccount[0].retry}`) && m.includes("`needs`") && ["network", "asset", "amount"].every((k) => needsKeys.includes(k) && m.includes(k)) && /Retry-After/.test(m), `no-token-account means: the rails (${railsNamed.join(", ")}), retry ${noAccount[0].retry}, needs and Retry-After`);
  const s = String(means["insufficient-funds"] || "");
  ok(s.includes("`needs`") && ["network", "asset", "amount"].every((k) => s.includes(k)) && /Fund the wallet/.test(short.hint) && /Fund the wallet/.test(s), "insufficient-funds means: what needs carries and the same remedy as the hint");
}

// Every hint that names where the payment was refused names a chain a buyer
// can read (the rail's name, or the full CAIP-2 id of a network we do not
// list, bounded), and every hint opens with a capital whether or not the
// credential names its payer.
{
  const { chainNameOf } = await import("../src/verify-hint.js");
  const { RAILS } = await import("../src/rails.js");
  const { ALGORAND_MAINNET_CAIP2, ALGORAND_MAINNET_LEGACY_CAIP2 } = await import("../src/avm-network.js");
  const name = (caip2) => RAILS.find((r) => r.caip2 === caip2)?.name;
  const SOL = RAILS.find((r) => /^solana:/.test(r.caip2)).caip2;
  const REV = "invalid_payload: contract call failed: unable to call contract: execution reverted";
  const LONG = "eip155:" + "9".repeat(120);
  const cases = [
    ["Gateway deposit short", { reason: "insufficient_balance", gateway: true, network: "eip155:8453" }, name("eip155:8453")],
    ["EVM balance code, no read", { reason: "invalid_exact_evm_insufficient_balance", network: "eip155:137" }, name("eip155:137")],
    ["Stellar balance short", { reason: "invalid_exact_stellar_payload_simulation_failed", detail: "HostError: Error(Contract, #10) balance is not sufficient", network: "stellar:pubnet" }, name("stellar:pubnet")],
    ["Stellar no trustline", { reason: "invalid_exact_stellar_payload_simulation_failed", detail: "HostError: Error(Contract, #13) trustline entry is missing", network: "stellar:pubnet" }, name("stellar:pubnet")],
    ["Algorand underflow", { reason: "simulation_failed", detail: "underflow on subtracting 10000 from sender amount 12", network: ALGORAND_MAINNET_CAIP2 }, name(ALGORAND_MAINNET_CAIP2)],
    ["Algorand underflow, legacy id", { reason: "simulation_failed", detail: "underflow on subtracting 10000 from sender amount 12", network: ALGORAND_MAINNET_LEGACY_CAIP2 }, name(ALGORAND_MAINNET_CAIP2)],
    ["Algorand not opted in", { reason: "simulation_failed", detail: `asset 31566704 missing from ${"A".repeat(58)}`, payTo: "B".repeat(58), network: ALGORAND_MAINNET_CAIP2 }, name(ALGORAND_MAINNET_CAIP2)],
    ["Solana short", { reason: "transaction_simulation_failed: InstructionError:[2 map[Custom:1]]", network: SOL }, name(SOL)],
    ["Solana no token account", { reason: "transaction_simulation_failed", detail: "InstructionError:[2 InvalidAccountData]", network: SOL }, name(SOL)],
    ["Base balance read short", { reason: REV, balanceUsd: 0.001, network: "eip155:8453" }, name("eip155:8453")],
    ["Base balance read empty", { reason: REV, balanceUsd: 0, network: "eip155:8453" }, name("eip155:8453")],
    ["Base balance read covers", { reason: REV, balanceUsd: 5, network: "eip155:8453" }, name("eip155:8453")],
    ["EVM revert, no read", { reason: REV, network: "eip155:137" }, name("eip155:137")],
    ["unlisted network, no read", { reason: REV, network: "eip155:84532" }, "eip155:84532"],
    ["unlisted network, long id", { reason: "invalid_exact_evm_insufficient_balance", network: LONG }, LONG.slice(0, 80)],
  ];
  ok(cases.every(([, , chain]) => typeof chain === "string" && chain.length > 0), "every case's chain name reads from RAILS or the network id");
  ok(chainNameOf(LONG).length === 80 && chainNameOf("") === "" && chainNameOf(null) === "", "chainNameOf bounds an unlisted id to 80 characters and names nothing for no network");
  for (const [label, args, chain] of cases) {
    for (const payer of [null, PAYER]) {
      const h = hintFor({ priceUsd: 0.005, balanceUsd: null, ...args, payer, svmPayer: null });
      const hint = String(h.hint || "");
      const opens = /^[A-Z0-9]/.test(hint);
      ok(hint.includes(` on ${chain}`) && opens && !/ on (eip155|stellar|algorand|solana)[.: ]/.test(hint.replace(chain, "")), `${label}${payer ? "" : ", no payer"}: names ${chain.slice(0, 24)} and opens with a capital (${hint.slice(0, 90)})`);
      if (!payer) ok(!/your wallet/.test(hint) && (/^The /.test(hint)), `${label}, no payer: the subject is the paying wallet, never "your wallet"`);
    }
  }
}

// --- a refusal the facilitator named is never recorded "unclassified" ------
// An upto payment carries permit2Authorization, and its codes had no class, so
// each was recorded "unclassified" and answered with words about EIP-3009.
{
  _testResetForTest();
  const { refusalReasonOf } = await import("../src/payment-refusals.js");
  const { REJECTION_REASONS } = await import("../src/payment-reject.js");
  const upto = (n) => ({ x402Version: 2, accepted: { scheme: "upto", network: "eip155:8453" }, payload: { signature: "0x" + String(n).padStart(130, "0"), permit2Authorization: { from: PAYER, nonce: String(n), deadline: "9999999999" } } });
  let n = 0;
  const refuse = async (reason, balance = null) => {
    const p = upto(++n);
    let asked = null;
    await noteVerifyFailure({ paymentPayload: p, network: "eip155:8453", reason, priceUsd: 0.02, balanceReader: async (a) => { asked = a; return balance; } });
    const req = { headers: { "payment-signature": toHeader(p) } };
    const res = mkRes(402);
    mw(req, res, () => {}); res.json({});
    return { ...res.out, recorded: refusalReasonOf(req, res, "x402"), asked };
  };
  for (const [reason, want, retry, words] of [
    ["permit2_deadline_expired", "authorization-expired", "fresh-authorization", /validity window has passed/],
    ["permit2_not_yet_valid", "permit2_not_yet_valid", "fresh-authorization", /not valid yet/],
    ["permit2_invalid_nonce", "permit2_invalid_nonce", "fresh-authorization", /nonce was already used/],
    ["invalid_permit2_signature", "invalid_permit2_signature", "fresh-authorization", /Permit2 signature does not verify/],
    ["invalid_permit2_signature: signature mismatch", "invalid_permit2_signature", "fresh-authorization", /Permit2 signature does not verify/],
    ["[primary (base)] permit2_deadline_expired: deadline", "authorization-expired", "fresh-authorization", /validity window has passed/],
    ["invalid_permit2_recipient_mismatch", "wrong-recipient", "rebuild-payment", /other than the payTo/],
    ["invalid_permit2_spender", "invalid_permit2_spender", "rebuild-payment", /spender/],
    ["permit2_invalid_signature", "permit2_invalid_signature", "fresh-authorization", /Permit2 signature does not verify/],
    ["permit2_invalid_spender", "permit2_invalid_spender", "rebuild-payment", /spender/],
    ["permit2_allowance_required", "permit2_allowance_required", "fresh-authorization", /Approve the Permit2 contract for at least this amount, then sign/],
    ["permit2_simulation_failed", "transfer-reverted", "fresh-authorization", /not approved the Permit2 contract/],
    ["duplicate_settlement", "duplicate_settlement", "fresh-authorization", /already submitted for settlement/],
    ["permit2_amount_mismatch", "permit2_amount_mismatch", "match-quoted-amount", /exactly that amount/],
    ["permit2_token_mismatch", "permit2_token_mismatch", "rebuild-payment", /not the asset/],
    ["upto_facilitator_mismatch", "upto_facilitator_mismatch", "rebuild-payment", /extra\.facilitatorAddress/],
    ["some_new_facilitator_code", "some_new_facilitator_code", "fresh-authorization", /refused before settlement/],
  ]) {
    // What a payment already taken gets when it is sent again never says nothing was charged.
    const RESENT = new Set(["authorization-expired", "permit2_invalid_nonce", "duplicate_settlement", "permit2_allowance_required", "transfer-reverted", "some_new_facilitator_code"]);
    const r = await refuse(reason);
    ok(r.recorded === want && r.reason === want && r.retry === retry && words.test(r.hint) && (RESENT.has(want) ? /sent before, that attempt may have been charged/.test(r.hint) && !/othing was charged/.test(r.hint) : /othing was charged/.test(r.hint)), `upto ${reason} -> ${want}, ${retry} (${r.recorded}/${r.retry}: ${String(r.hint).slice(0, 80)})`);
  }
  // The chain refused the simulated transfer: the Permit2 approval is named as a cause, and the balance is read for the Permit2 payer.
  const covered = await refuse(REVERT, 5);
  ok(covered.recorded === "transfer-reverted" && /has not approved the Permit2 contract/.test(covered.hint) && covered.asked === PAYER.toLowerCase(), `a reverted upto transfer is transfer-reverted and names the approval (${covered.recorded}, ${covered.hint})`);
  const short = await refuse(REVERT, 0.001);
  ok(short.recorded === "insufficient-funds" && short.payerUsdcOnBase === 0.001, `a reverted upto transfer from a wallet read short of the price is insufficient-funds (${short.recorded})`);
  ok(REJECTION_REASONS.some((x) => x.reason === "transfer-reverted"), "transfer-reverted is in the published list");
  // Controls: prose names nothing, and a code inside prose is not a verdict.
  for (const prose of ["verify rejected", "the facilitator said permit2_deadline_expired maybe", "Invalid Thing"]) {
    const r = await refuse(prose);
    ok(r.recorded === "unclassified" && r.reason === undefined, `prose stays unclassified: "${prose}" (${r.recorded})`);
  }
  const plain = hintFor({ reason: REVERT, balanceUsd: 5, priceUsd: 0.005, network: "eip155:8453", payer: PAYER });
  ok(plain.reason === "transfer-reverted" && !/Permit2/.test(plain.hint), "an EIP-3009 payment's reverted transfer says nothing of Permit2");
  _testResetForTest();
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
