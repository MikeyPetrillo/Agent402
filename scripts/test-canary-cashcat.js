#!/usr/bin/env node
// The paid canary's CASHCAT leg (scripts/canary-cashcat-leg.js), offline: a
// stub service answers the 402, /.well-known/x402 and the paid call, and a
// stub Robinhood Chain answers every eth_call and transaction. The burner is
// a RANDOM key made here, holding nothing anywhere; nothing leaves this machine.
//
//   node scripts/test-canary-cashcat.js
//
// Pins: a skip (nothing signed, nothing sent) when the 402 offers no CASHCAT
// accept and when the burner is short of CASHCAT or ETH; ONE approve, of the
// bounded amount, to Permit2 only, sent only when the allowance is short and
// never again once it covers the payment; the payment is a Permit2 witness
// transfer signed under Permit2's domain on 4663 for the accept's amount to
// the treasury; an accept above the per-run cap is refused before anything is
// signed or approved; a failed payment is graded by the USDG leg's rules, and
// the canary maps the grades to the same railFail / noteRail calls.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { keccak256, toHex, pad, parseAbi, decodeFunctionData, encodeFunctionResult, encodeEventTopics, encodeAbiParameters, parseTransaction, recoverTransactionAddress, isAddressEqual, verifyTypedData, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  runCashcatLeg, cashcatPaidVerdict, approveAmountFor, balanceNeededFor, cashcatFundingLow, treasuryFor,
  CASHCAT_LEG_MAX_USD, CASHCAT_APPROVE_PAYMENTS,
} from "./canary-cashcat-leg.js";
import { legRefusalVerdict } from "./canary-refusal-classify.js";
import { CASHCAT_POOLS } from "../src/cashcat-quote.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const lc = (a) => String(a).toLowerCase();

const RH = "eip155:4663";
const CC = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001";
const TREASURY = "0x00000000000000000000000000000000000ab0de";
const ELSEWHERE = "0x00000000000000000000000000000000000e15e0";
// The direct CASHCAT/USDG pool the quote reads is pinned (CASHCAT_POOLS): the
// stub factory answers that address, read from the module, for that pair and fee.
const POOL_D = CASHCAT_POOLS.direct.pool;
const MAX_UINT = (1n << 256n) - 1n;
// $0.04 per CASHCAT in the stub pool; the route is $0.001, so 0.025 CASHCAT.
const PRICE = 0.04;
const AMOUNT = 25n * 10n ** 15n;
const ABI = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function observe(uint32[]) view returns (int56[],uint160[])",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

// ---- the stub chain -----------------------------------------------------------
function stubChain(burner, { cashcat = 10n ** 18n, eth = 10n ** 16n, allowance = 0n } = {}) {
  const st = { block: 100n, sends: [], receipts: new Map(), nonces: new Map(), cashcat, eth, allowance };
  const raw = PRICE * 1e6 / 1e18;
  const tick = BigInt(Math.floor(Math.log(raw) / Math.log(1.0001)));
  const call = ({ to, data }) => {
    let d;
    try { d = decodeFunctionData({ abi: ABI, data }); } catch { return "0x"; }
    const r = (v) => encodeFunctionResult({ abi: ABI, functionName: d.functionName, result: v });
    switch (d.functionName) {
      case "getPool": {
        const [a, b, fee] = d.args;
        return r(fee === CASHCAT_POOLS.direct.fee && [lc(a), lc(b)].sort().join() === [lc(CC), lc(USDG)].sort().join() ? POOL_D : "0x0000000000000000000000000000000000000000");
      }
      case "slot0": return r([BigInt(Math.floor(Math.sqrt(raw) * 2 ** 96)), Number(tick), 1, 100, 100, 0, true]);
      case "liquidity": return r(10n ** 18n);
      case "token0": return r(CC);
      case "observe": return r([[0n, tick * BigInt(d.args[0][0])], [0n, 0n]]);
      case "balanceOf":
        if (isAddressEqual(to, USDG) && isAddressEqual(d.args[0], POOL_D)) return r(50_000n * 10n ** 6n);
        if (isAddressEqual(to, CC) && isAddressEqual(d.args[0], burner)) return r(st.cashcat);
        return r(10n ** 24n);
      case "allowance": return r(isAddressEqual(to, CC) && isAddressEqual(d.args[0], burner) && isAddressEqual(d.args[1], PERMIT2) ? st.allowance : 0n);
      default: return "0x";
    }
  };
  const rc = (hash, from, to, logs, status = "0x1") => ({
    transactionHash: hash, blockHash: pad(toHex(st.block), { size: 32 }), blockNumber: toHex(st.block), transactionIndex: "0x0",
    from, to, status, gasUsed: "0xb000", cumulativeGasUsed: "0xb000", effectiveGasPrice: "0x3b9aca00",
    type: "0x2", contractAddress: null, logsBloom: "0x" + "00".repeat(256),
    logs: logs.map((l, i) => ({ ...l, blockNumber: toHex(st.block), blockHash: pad(toHex(st.block), { size: 32 }), transactionHash: hash, transactionIndex: "0x0", logIndex: toHex(i), removed: false })),
  });
  // The settlement the stub service makes: a Transfer of `amount` to `to`.
  st.settle = (owner, to, amount) => {
    st.block++;
    const hash = keccak256(toHex(`settle-${st.block}`));
    st.receipts.set(hash, rc(hash, owner, PROXY, [{ address: CC, topics: encodeEventTopics({ abi: ABI, eventName: "Transfer", args: { from: owner, to } }), data: encodeAbiParameters([{ type: "uint256" }], [amount]) }]));
    st.allowance = st.allowance >= amount ? st.allowance - amount : 0n;
    st.cashcat -= amount;
    return hash;
  };
  const handle = async (method, params) => {
    switch (method) {
      case "eth_chainId": return toHex(4663);
      case "eth_blockNumber": return toHex(st.block);
      case "eth_gasPrice": return "0x3b9aca00";
      case "eth_maxPriorityFeePerGas": return "0x0";
      case "eth_getBalance": return toHex(isAddressEqual(params[0], burner) ? st.eth : 0n);
      case "eth_getTransactionCount": return toHex(st.nonces.get(lc(params[0])) || 0);
      case "eth_estimateGas": return toHex(50_000);
      case "eth_call": return call(params[0]);
      case "eth_sendRawTransaction": {
        const tx = parseTransaction(params[0]);
        const hash = keccak256(params[0]);
        const from = await recoverTransactionAddress({ serializedTransaction: params[0] });
        st.nonces.set(lc(from), (st.nonces.get(lc(from)) || 0) + 1);
        let decoded = null;
        try { decoded = decodeFunctionData({ abi: ABI, data: tx.data }); } catch { /* not an approve */ }
        st.sends.push({ hash, to: tx.to, from, fn: decoded?.functionName, args: decoded?.args, value: tx.value ?? 0n });
        st.block++;
        if (decoded?.functionName === "approve" && isAddressEqual(tx.to, CC)) st.allowance = decoded.args[1];
        st.receipts.set(hash, rc(hash, from, tx.to, []));
        return hash;
      }
      case "eth_getTransactionReceipt": return st.receipts.get(params[0]) || null;
      case "eth_getBlockByNumber": return { number: toHex(st.block), hash: pad(toHex(st.block), { size: 32 }), timestamp: toHex(Math.floor(Date.now() / 1000)), baseFeePerGas: "0x1", transactions: [] };
      default: return null;
    }
  };
  const server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => { b += c; });
    req.on("end", async () => {
      let body;
      try { body = JSON.parse(b); } catch { res.writeHead(400).end(); return; }
      const one = async (m) => { try { return { jsonrpc: "2.0", id: m.id, result: await handle(m.method, m.params || []) }; } catch (e) { return { jsonrpc: "2.0", id: m.id, error: { code: -32603, message: e.message } }; } };
      const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  return { st, server };
}

// ---- the stub service ---------------------------------------------------------
const PERMIT2_TYPES = {
  PermitWitnessTransferFrom: [
    { name: "permitted", type: "TokenPermissions" }, { name: "spender", type: "address" }, { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" }, { name: "witness", type: "Witness" },
  ],
  TokenPermissions: [{ name: "token", type: "address" }, { name: "amount", type: "uint256" }],
  Witness: [{ name: "to", type: "address" }, { name: "validAfter", type: "uint256" }],
};
function stubService(chain, { offerCashcat = true, amount = AMOUNT, payTo = TREASURY, manifestPayTo = TREASURY, paid = "settle", reason = null, transferTo = TREASURY, pricing = null, word = null, routes = {}, redirectTo = null } = {}) {
  const st = { paid: [], verified: [], bare: 0, bareByPath: {}, paidPath: [], paidBody: [] };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      if (req.url === "/.well-known/x402") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ payment: { x402: { version: 2, payTo: manifestPayTo, payToByNetwork: { [RH]: manifestPayTo } } } }));
        return;
      }
      if (req.url === "/api/pricing" && pricing) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(pricing)); return; }
      if (req.url === "/api/gateway-status" && word) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ cashcatQuote: { status: word } })); return; }
      const path = String(req.url).split("?")[0];
      // Per-route overrides: whether this route's 402 carries CASHCAT, and its example input.
      const rt = routes[path] || {};
      const offerHere = rt.offerCashcat ?? offerCashcat;
      const resource = { url: `http://${req.headers.host}${path}`, description: "hash", mimeType: "application/json" };
      const accepts = [
        { scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: TREASURY, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
        { scheme: "exact", network: RH, amount: "1000", asset: USDG, payTo: TREASURY, maxTimeoutSeconds: 300, extra: { name: "Global Dollar", version: "1" } },
        ...(offerHere ? [{ scheme: "exact", network: RH, amount: String(rt.amount ?? amount), asset: CC, payTo, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2" } }] : []),
      ];
      const extensions = rt.input ? { bazaar: { info: { input: rt.input } } } : undefined;
      const sig = req.headers["payment-signature"];
      if (!sig) {
        st.bare++;
        st.bareByPath[path] = (st.bareByPath[path] || 0) + 1;
        res.writeHead(402, { "content-type": "application/json", "payment-required": b64({ x402Version: 2, error: "Payment required", resource, accepts, ...(extensions ? { extensions } : {}) }) });
        res.end("{}");
        return;
      }
      const p = JSON.parse(Buffer.from(sig, "base64").toString("utf8"));
      st.paid.push(p);
      st.paidPath.push(String(req.url));
      st.paidBody.push(raw);
      const a = p.payload?.permit2Authorization;
      let valid = false;
      try {
        valid = await verifyTypedData({
          address: a.from, domain: { name: "Permit2", chainId: 4663, verifyingContract: PERMIT2 }, types: PERMIT2_TYPES, primaryType: "PermitWitnessTransferFrom",
          message: { permitted: { token: a.permitted.token, amount: BigInt(a.permitted.amount) }, spender: a.spender, nonce: BigInt(a.nonce), deadline: BigInt(a.deadline), witness: { to: a.witness.to, validAfter: BigInt(a.witness.validAfter) } },
          signature: p.payload.signature,
        });
      } catch { valid = false; }
      st.verified.push({ valid, from: a?.from, amount: a?.permitted?.amount, token: a?.permitted?.token, spender: a?.spender, to: a?.witness?.to, accepted: p.accepted });
      if (paid === "402") {
        res.writeHead(402, { "content-type": "application/json", "payment-response": b64({ success: false, errorReason: reason, network: RH }), "payment-required": b64({ x402Version: 2, error: reason, resource, accepts }) });
        res.end("{}");
        return;
      }
      if (paid === "redirect") { res.writeHead(307, { location: redirectTo }); res.end(); return; }
      if (paid === "503") { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "upstream" })); return; }
      const tx = chain.st.settle(getAddress(a.from), transferTo, BigInt(a.permitted.amount));
      res.writeHead(200, { "content-type": "application/json", "payment-response": b64({ success: true, transaction: tx, network: RH, payer: a.from }) });
      res.end(JSON.stringify(path === "/api/hash" ? { hex: "ab".repeat(32) } : { findings: [] }));
    });
  });
  return { st, server };
}

const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
async function run({ chainOpts = {}, serviceOpts = {}, account = privateKeyToAccount(generatePrivateKey()), chain = null } = {}) {
  const ch = chain || stubChain(account.address, chainOpts);
  const svc = stubService(ch, serviceOpts);
  const [rpcPort, svcPort] = await Promise.all([ch.server.listening ? ch.server.address().port : listen(ch.server), listen(svc.server)]);
  const logs = [];
  let out;
  try {
    out = await runCashcatLeg({ target: `http://127.0.0.1:${svcPort}`, account, rpcUrl: `http://127.0.0.1:${rpcPort}`, log: (m) => logs.push(m), receiptWaitMs: 10_000 });
  } finally { svc.server.close(); }
  return { out, ch, svc, account, logs };
}
const closeChain = (ch) => ch.server.close();

// ---- pure rules -------------------------------------------------------------------
{
  const approve = approveAmountFor(AMOUNT);
  ok(approve === (AMOUNT * BigInt(CASHCAT_APPROVE_PAYMENTS) * 10_500n + 9_999n) / 10_000n, "the approve is the amount times the payment count plus the band headroom");
  ok(approve < MAX_UINT && approve < AMOUNT * 40n && approve > AMOUNT * 29n, "the approve is bounded: about a month of payments, never the unlimited maximum");
  ok(balanceNeededFor(AMOUNT) > AMOUNT, "a run needs more CASHCAT than the amount (the margin)");
  ok(treasuryFor({ payment: { x402: { payTo: TREASURY } } }) === TREASURY && treasuryFor({ payment: { x402: { payTo: TREASURY, payToByNetwork: { [RH]: ELSEWHERE } } } }) === ELSEWHERE && treasuryFor({}) === null, "the treasury is read per network, then the EVM payTo");
  ok(cashcatFundingLow({ measured: false }, { chainLowWater: 0.05 }).length === 0, "an unmeasured run (CASHCAT not offered) adds no low-water line");
  ok(cashcatFundingLow({ measured: true, cashcatUsd: 0.01, ethShort: false }, { chainLowWater: 0.05 }).length === 1, "a measured CASHCAT balance under the chain low-water mark joins the sweep");
  ok(cashcatFundingLow({ measured: true, cashcatUsd: 1, ethShort: true }, { chainLowWater: 0.05 }).length === 1, "an ETH balance under one approve's gas joins the sweep");
  ok(cashcatFundingLow({ measured: true, cashcatUsd: 1, ethShort: false }, { chainLowWater: 0.05 }).length === 0, "CONTROL: a funded burner adds nothing");
  // The USDG leg's rule (paid-canary.js): a 402 pages on legRefusalVerdict "page", WARNs otherwise; any other status WARNs.
  const usdgLeg = (status, reason) => (status === 402 ? (legRefusalVerdict(reason) === "page" ? "page" : "warn") : "warn");
  for (const [status, reason] of [[402, "insufficient_funds"], [402, "invalid_exact_evm_payload_signature"], [402, null], [402, "own_relayer_refused"], [402, { error: "insufficient balance" }], [503, null], [500, "x"], [404, null]]) {
    ok(cashcatPaidVerdict({ status, reason }) === usdgLeg(status, reason), `failure grade matches the USDG leg: HTTP ${status} ${JSON.stringify(reason)} -> ${usdgLeg(status, reason)}`);
  }
}

// ---- the leg signs only for our own service --------------------------------------
{
  let fetched = 0, err = null;
  const saved = process.env.ALLOW_EXTERNAL_PAID_TARGET; delete process.env.ALLOW_EXTERNAL_PAID_TARGET;
  try { await runCashcatLeg({ target: "https://seller.example", account: privateKeyToAccount(generatePrivateKey()), synthFetch: async () => { fetched++; throw new Error("no fetch expected"); }, rpcUrl: "http://127.0.0.1:1", log: () => {} }); } catch (e) { err = e; }
  if (saved !== undefined) process.env.ALLOW_EXTERNAL_PAID_TARGET = saved;
  ok(/not our service/.test(String(err?.message)) && fetched === 0, "a target that is not our service is refused before the leg reads or signs anything");
}

// ---- the canary maps the grades exactly as the USDG leg does ----------------------
{
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  const i = src.indexOf("runCashcatLeg({"), j = src.indexOf("// MPP dual-stack legs");
  const leg = i > 0 && j > i ? src.slice(i, j) : "";
  ok(i > src.indexOf("Optional Robinhood Chain leg") && i < j, "the CASHCAT leg runs after the USDG leg");
  ok(/runCashcatLeg\(\{ target: TARGET, account, synthFetch/.test(leg), "it pays from the same burner account as the USDG leg");
  ok(/out\.kind === "page"\) railFail\("robinhood-cashcat"/.test(leg), "a page grade is a railFail (exit 5, the rail issue)");
  ok(/noteRail\("robinhood-cashcat", false, out\.detail\)/.test(leg), "a warn grade is recorded to /status, no page");
  ok(/out\.kind === "skip"\) console\.log/.test(leg) && !/kind === "skip"\)[^\n]*noteRail/.test(leg), "a skip records nothing");
  ok(/cashcatFundingLow\(cashcatFunding, \{ chainLowWater \}\)/.test(src), "the funding the leg read joins the low-water sweep");
}

// ---- a paid call answered with a redirect: a failed leg, never followed ------------
{
  const elsewhere = { hits: 0, signed: 0 };
  const other = createServer((req, res) => { elsewhere.hits++; if (req.headers["payment-signature"]) elsewhere.signed++; res.writeHead(200, { "content-type": "application/json" }); res.end('{"hex":"' + "ab".repeat(32) + '"}'); });
  const otherPort = await listen(other);
  const { out, ch, svc } = await run({ serviceOpts: { paid: "redirect", redirectTo: `http://127.0.0.1:${otherPort}/api/hash` } });
  ok(out.kind === "page" && /redirect/.test(out.detail) && /not followed/.test(out.detail), `a paid call's 307 is a failed leg that pages (${out.kind}: ${out.detail})`);
  ok(svc.st.paid.length === 1 && elsewhere.hits === 0 && elsewhere.signed === 0, `...and the signed header never reaches the redirect's host (${elsewhere.hits} requests there)`);
  other.close();
  closeChain(ch);
}

// ---- skip: no CASHCAT accept ------------------------------------------------------
{
  const { out, ch, svc } = await run({ serviceOpts: { offerCashcat: false } });
  ok(out.kind === "skip" && /CASHCAT not offered/.test(out.detail), `no CASHCAT accept: skipped (${out.detail})`);
  ok(svc.st.paid.length === 0 && ch.st.sends.length === 0, "...nothing signed, nothing sent");
  ok(out.funding?.measured === false, "...and no funding figures for the sweep");
  closeChain(ch);
}

// ---- skip: balance short --------------------------------------------------------
{
  const { out, ch, svc } = await run({ chainOpts: { cashcat: AMOUNT } });
  ok(out.kind === "skip" && /burner needs CASHCAT\/ETH on Robinhood Chain/.test(out.detail) && /CASHCAT \(holds/.test(out.detail), `CASHCAT under the amount plus margin: skipped (${out.detail})`);
  ok(svc.st.paid.length === 0 && ch.st.sends.length === 0, "...nothing signed, nothing approved");
  ok(out.funding?.measured === true && out.funding.cashcatShort === true, "...and the short balance is handed to the sweep");
  closeChain(ch);
}
{
  const { out, ch, svc } = await run({ chainOpts: { eth: 1000n } });
  ok(out.kind === "skip" && /burner needs CASHCAT\/ETH on Robinhood Chain/.test(out.detail) && /ETH \(holds/.test(out.detail), `ETH under an approve's gas: skipped (${out.detail})`);
  ok(svc.st.paid.length === 0 && ch.st.sends.length === 0, "...nothing signed, nothing approved");
  closeChain(ch);
}

// ---- above the cap: refused before signing or approving ---------------------------
{
  const big = 10n ** 18n; // one CASHCAT, $0.04 at the stub price
  ok(Number(big) / 1e18 * PRICE > CASHCAT_LEG_MAX_USD, "CONTROL: the big accept is above the cap at the pool price");
  const { out, ch, svc } = await run({ serviceOpts: { amount: big }, chainOpts: { cashcat: 10n ** 20n } });
  ok(out.kind === "page" && /refused to sign/.test(out.detail), `an accept above the per-run cap is refused (${out.detail})`);
  ok(svc.st.paid.length === 0 && ch.st.sends.length === 0, "...nothing signed, nothing approved");
  closeChain(ch);
}

// ---- payee mismatch: never signed ---------------------------------------------------
{
  const { out, ch, svc } = await run({ serviceOpts: { payTo: ELSEWHERE } });
  ok(out.kind === "page" && /not the treasury/.test(out.detail), `an accept paying another address than /.well-known/x402's treasury pages (${out.detail})`);
  ok(svc.st.paid.length === 0 && ch.st.sends.length === 0, "...nothing signed, nothing approved");
  closeChain(ch);
}

// ---- allowance short: one bounded approve to Permit2, then the payment ------------
{
  const account = privateKeyToAccount(generatePrivateKey());
  const chain = stubChain(account.address, { allowance: 0n });
  const first = await run({ account, chain });
  ok(first.out.kind === "ok", `allowance short: the leg approves and pays (${first.out.detail})`);
  const approves = chain.st.sends.filter((s) => s.fn === "approve");
  ok(chain.st.sends.length === 1 && approves.length === 1, "exactly one transaction from the burner: the approve");
  ok(approves[0] && isAddressEqual(approves[0].to, CC) && isAddressEqual(approves[0].from, account.address), "...on the CASHCAT token, from the burner");
  ok(approves[0] && isAddressEqual(approves[0].args[0], PERMIT2), "...to the canonical Permit2 spender only");
  ok(approves[0] && approves[0].args[1] === approveAmountFor(AMOUNT) && approves[0].args[1] < MAX_UINT, "...for the bounded amount, never the unlimited maximum");
  ok(approves[0] && approves[0].value === 0n, "...and sends no ETH");
  ok(first.logs.some((l) => l.includes(approves[0]?.hash)), "the approve's tx hash is logged");
  ok(first.svc.st.paid.length === 1, "one paid call");
  const v = first.svc.st.verified[0];
  ok(v?.valid === true && isAddressEqual(v.from, account.address), "the payment is a valid signature under Permit2's domain on chain 4663 by the burner");
  ok(v && String(v.amount) === String(AMOUNT) && isAddressEqual(v.token, CC), "...for the accept's amount of CASHCAT");
  ok(v && isAddressEqual(v.spender, PROXY) && isAddressEqual(v.to, TREASURY), "...spent by the x402 Permit2 proxy to the treasury");
  ok(v && v.accepted?.network === RH && lc(v.accepted?.asset) === lc(CC), "...against the CASHCAT accept (not USDG, not Base)");
  ok(first.out.payTx && first.out.approveTx === approves[0].hash, "the outcome carries the approve and the payment transactions");

  // A second run: the allowance left covers the payment, so no approve.
  const second = await run({ account, chain });
  ok(second.out.kind === "ok", `second run pays (${second.out.detail})`);
  ok(chain.st.sends.length === 1, "...and sends no second approve: the allowance covers it");
  closeChain(chain);
}

// ---- allowance sufficient: no approve ---------------------------------------------
{
  const { out, ch, svc } = await run({ chainOpts: { allowance: 10n ** 18n } });
  ok(out.kind === "ok" && out.approveTx === null, `allowance sufficient: paid with no approve (${out.detail})`);
  ok(ch.st.sends.length === 0 && svc.st.paid.length === 1, "...no transaction from the burner, one paid call");
  closeChain(ch);
}

// ---- failures after the preconditions hold -----------------------------------------
{
  const funded = { allowance: 10n ** 18n };
  const a = await run({ chainOpts: funded, serviceOpts: { paid: "402", reason: "invalid_exact_evm_payload_signature" } });
  ok(a.out.kind === "page", `a 402 with a non-funding reason pages, as on the USDG leg (${a.out.detail})`);
  closeChain(a.ch);
  const b = await run({ chainOpts: funded, serviceOpts: { paid: "402", reason: "insufficient_funds" } });
  ok(b.out.kind === "warn", `a 402 with a funding-shaped reason warns, as on the USDG leg (${b.out.detail})`);
  closeChain(b.ch);
  const c = await run({ chainOpts: funded, serviceOpts: { paid: "503" } });
  ok(c.out.kind === "warn", `another status warns, as on the USDG leg (${c.out.detail})`);
  closeChain(c.ch);
  const d = await run({ chainOpts: funded, serviceOpts: { transferTo: ELSEWHERE } });
  ok(d.out.kind === "page" && /does not move exactly/.test(d.out.detail), `a 200 whose transfer did not reach the treasury pages (${d.out.detail})`);
  closeChain(d.ch);
}

// ---- the route: the cheapest flat route at or above the server's CASHCAT floor ----
{
  const { cashcatRoutesFrom, CASHCAT_LEG_ROUTE_MAX_USD } = await import("./canary-cashcat-leg.js");
  ok(CASHCAT_LEG_ROUTE_MAX_USD < CASHCAT_LEG_MAX_USD, "the largest route price the leg picks sits under the per-run cap (room for the band)");
  const row = (path, price, extra = {}) => ({ method: "POST", path, price, computePayable: true, modelBacked: false, ...extra });
  const pricingAt = (floor, endpoints) => ({ payment: { otherAssetsByNetwork: { robinhood: [{ symbol: "CASHCAT", asset: CC, minPriceUsd: floor }] } }, endpoints });
  const endpoints = [row("/api/hash", "$0.001"), row("/api/scan", "$0.01"), row("/api/scan-b", "$0.011"), row("/api/dear", "$0.05"),
    row("/api/model", "$0.01", { modelBacked: true }), row("/api/egress", "$0.01", { computePayable: false }), row("/api/quoted", "$0.01", { quoted: true }), row("/v1/chat", "$0.01")];
  const picked = cashcatRoutesFrom(pricingAt(0.01, endpoints));
  ok(JSON.stringify(picked.routes.map((r) => r.path)) === JSON.stringify(["/api/scan", "/api/scan-b"]), `at the floor: the cheapest pure-code flat routes at or above it and within the cap, cheapest first (${picked.routes.map((r) => r.path)})`);
  ok(cashcatRoutesFrom(pricingAt(0, endpoints)).routes[0].path === "/api/hash", "floor none: LEG_PATH first");
  ok(cashcatRoutesFrom({ endpoints }) === null, "no CASHCAT floor published (the accept is off): null");

  const input = { type: "http", method: "POST", bodyType: "json", body: { source: "contract A {}" } };
  // Under the floor, /api/hash is never asked: the leg pays the route at the floor.
  {
    const { out, ch, svc } = await run({ chainOpts: { allowance: 10n ** 18n }, serviceOpts: { pricing: pricingAt(0.01, endpoints), routes: { "/api/scan": { input } } } });
    ok(out.kind === "ok" && out.route === "/api/scan" && out.fallback === false, `the server's floor is over /api/hash: the leg pays the cheapest route at the floor (${out.kind} ${out.route}: ${out.detail})`);
    ok(!svc.st.bareByPath["/api/hash"] && svc.st.paidPath[0] === "/api/scan" && JSON.parse(svc.st.paidBody[0]).source === "contract A {}", ".../api/hash is never asked, and the paid call sends the 402's example body");
    ok(/for \/api\/scan/.test(out.detail), "the outcome names the route that paid");
    closeChain(ch);
  }
  // The fallback: the first route's 402 has no CASHCAT while cashcatQuote reads ok.
  const twoRoutes = [row("/api/hash", "$0.001"), row("/api/scan", "$0.002")];
  {
    const { out, ch, svc } = await run({ chainOpts: { allowance: 10n ** 18n }, serviceOpts: { pricing: pricingAt(0, twoRoutes), word: "ok", routes: { "/api/hash": { offerCashcat: false }, "/api/scan": { input } } } });
    ok(out.kind === "ok" && out.route === "/api/scan" && out.fallback === true, `/api/hash with no CASHCAT while the word reads ok: the second route is tried and paid (${out.kind} ${out.route})`);
    ok(svc.st.bareByPath["/api/hash"] === 1 && svc.st.bareByPath["/api/scan"] === 1 && svc.st.paid.length === 1, "...one unpaid request each, one payment");
    closeChain(ch);
  }
  for (const w of ["stale", "unknown", "paused", "off"]) {
    const { out, ch, svc } = await run({ chainOpts: { allowance: 10n ** 18n }, serviceOpts: { pricing: pricingAt(0, twoRoutes), word: w, routes: { "/api/hash": { offerCashcat: false }, "/api/scan": { input } } } });
    ok(out.kind === "skip" && !svc.st.bareByPath["/api/scan"] && svc.st.paid.length === 0, `the word reads ${w}: no second route, skipped, nothing signed (${out.detail})`);
    closeChain(ch);
  }
  // CASHCAT off everywhere: skipped, no fallback.
  {
    const { out, ch, svc } = await run({ serviceOpts: { pricing: { endpoints: twoRoutes }, word: "off", offerCashcat: false } });
    ok(out.kind === "skip" && /CASHCAT not offered/.test(out.detail) && !svc.st.bareByPath["/api/scan"] && svc.st.paid.length === 0 && ch.st.sends.length === 0, `CASHCAT off everywhere: skipped, only LEG_PATH asked, nothing signed (${out.detail})`);
    closeChain(ch);
  }
  // The cap holds on the fallback: an accept above it is refused before signing.
  {
    const { out, ch, svc } = await run({ chainOpts: { cashcat: 10n ** 20n, allowance: 10n ** 19n }, serviceOpts: { pricing: pricingAt(0, twoRoutes), word: "ok", routes: { "/api/hash": { offerCashcat: false }, "/api/scan": { input, amount: 10n ** 18n } } } });
    ok(out.kind === "page" && /refused to sign/.test(out.detail) && svc.st.paid.length === 0 && ch.st.sends.length === 0, `the fallback route's accept above the per-run cap is refused before signing (${out.detail})`);
    closeChain(ch);
  }
  // No route at or above the floor within the cap: skipped, nothing asked.
  {
    const { out, ch, svc } = await run({ serviceOpts: { pricing: pricingAt(0.05, [row("/api/hash", "$0.001"), row("/api/scan", "$0.01")]) } });
    ok(out.kind === "skip" && /per-run cap/.test(out.detail) && svc.st.bare === 0, `a floor over every route within the cap: skipped, no route asked (${out.detail})`);
    closeChain(ch);
  }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
