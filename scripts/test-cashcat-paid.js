#!/usr/bin/env node
// CASHCAT on Robinhood Chain, end to end on a paid boot (stub facilitators,
// a stub 4663 chain, nothing leaves this machine):
//
//   node scripts/test-cashcat-paid.js
//
// With ROBINHOOD_CASHCAT_ACCEPT=on and our relayer key (a random key made
// here), the boot gate reads the stub chain and turns the accept on. Then:
//   - the 402 of a flat route carries the CASHCAT Permit2 accept LAST, priced
//     from the stub pools; /api/pricing, /openapi.json, /api/rails,
//     /llms.txt and /.well-known/x402 name CASHCAT;
//   - a buyer (a RANDOM key made in this test, holding nothing anywhere) signs
//     a real x402 Permit2 payload with the installed @x402/evm client; the
//     paid call is verified and settled by our relayer only (the listed
//     facilitator is never asked), whose one transaction is the proxy's
//     settle() with exactly the calldata the payload names; the answer is
//     200 and the sale books the route's USD price with the token and its
//     base units;
//   - when the relayer's receipt read runs out, the buyer gets a 402 and the
//     transaction is booked in the late-settlement book with the USD price
//     the request was sold at.
// With the switch on but no relayer key, boot refuses it and no surface
// names CASHCAT.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { keccak256, toHex, pad, parseAbi, decodeFunctionData, encodeFunctionResult, encodeFunctionData, encodeEventTopics, encodeAbiParameters, parseTransaction, getAddress, isAddressEqual } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ExactEvmScheme as ExactEvmClient } from "@x402/evm/exact/client";
import { bootServer } from "./lib/boot-server.js";
import { generateKeyPairSync } from "node:crypto";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lc = (a) => String(a).toLowerCase();

const RH = "eip155:4663";
const CC = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const WETH = "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73";
const FACTORY = "0x1F7D7550B1b028f7571e69a784071F0205FD2EFa";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001";
const TREASURY = "0x00000000000000000000000000000000000ab0de";
// The pinned CASHCAT/USDG pool (src/cashcat-quote.js CASHCAT_POOLS) and the
// token's pinned runtime code, read from the fixture.
const POOL_D = "0x4B0c312fFbB068F6a0bEa128759E35d94B94D0E1";
const TOKEN_CODE = readFileSync(new URL("./fixtures/cashcat-token-code.hex", import.meta.url), "utf8").trim();
const ABI = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function observe(uint32[]) view returns (int56[],uint160[])",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function PERMIT2() view returns (address)",
  "function nonceBitmap(address,uint256) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function settle(((address token,uint256 amount) permitted,uint256 nonce,uint256 deadline) permit,address owner,(address to,uint256 validAfter) witness,bytes signature)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

// ---- the stub chain ----------------------------------------------------------
function stubChain() {
  const st = { block: 100n, sends: [], receipts: new Map(), noReceipt: false, nonces: new Map() };
  const raw = 0.04 * 1e6 / 1e18; // $0.04 per CASHCAT, CASHCAT token0 (18), USDG token1 (6)
  const tick = BigInt(Math.floor(Math.log(raw) / Math.log(1.0001)));
  const call = ({ to, data }) => {
    let d;
    try { d = decodeFunctionData({ abi: ABI, data }); } catch { return "0x"; }
    const r = (v) => encodeFunctionResult({ abi: ABI, functionName: d.functionName, result: v });
    switch (d.functionName) {
      case "getPool": {
        const [a, b, fee] = d.args;
        return r(fee === 10000 && [lc(a), lc(b)].sort().join() === [lc(CC), lc(USDG)].sort().join() ? POOL_D : "0x0000000000000000000000000000000000000000");
      }
      case "slot0": return r([BigInt(Math.floor(Math.sqrt(raw) * 2 ** 96)), Number(tick), 1, 100, 100, 0, true]);
      case "liquidity": return r(10n ** 18n);
      case "token0": return r(CC);
      case "observe": return r([[0n, tick * BigInt(d.args[0][0])], [0n, 0n]]);
      case "balanceOf": return r(isAddressEqual(to, USDG) && isAddressEqual(d.args[0], POOL_D) ? 50_000n * 10n ** 6n : 10n ** 24n);
      case "decimals": return r(isAddressEqual(to, CC) ? 18 : 6);
      case "PERMIT2": return r(PERMIT2);
      case "nonceBitmap": return r(0n);
      case "allowance": return r((1n << 255n));
      case "settle": return "0x"; // the simulation succeeds
      default: return "0x";
    }
  };
  const receiptOf = (hash, from, to, logs) => ({
    transactionHash: hash, blockHash: pad(toHex(st.block), { size: 32 }), blockNumber: toHex(st.block), transactionIndex: "0x0",
    from, to, status: "0x1", gasUsed: "0x15f90", cumulativeGasUsed: "0x15f90", effectiveGasPrice: "0x3b9aca00",
    type: "0x2", contractAddress: null, logsBloom: "0x" + "00".repeat(256),
    logs: logs.map((l, i) => ({ ...l, blockNumber: toHex(st.block), blockHash: pad(toHex(st.block), { size: 32 }), transactionHash: hash, transactionIndex: "0x0", logIndex: toHex(i), removed: false })),
  });
  const handle = async (method, params) => {
    switch (method) {
      case "eth_chainId": return toHex(4663);
      case "eth_blockNumber": return toHex(st.block);
      case "eth_gasPrice": return "0x3b9aca00";
      case "eth_maxPriorityFeePerGas": return "0x0";
      case "eth_getBalance": return toHex(10n ** 18n);
      case "eth_getTransactionCount": return toHex(st.nonces.get(lc(params[0])) || 0);
      case "eth_estimateGas": return toHex(120_000);
      case "eth_getCode": return isAddressEqual(params[0], CC) ? TOKEN_CODE : [PERMIT2, PROXY, USDG].some((a) => isAddressEqual(params[0], a)) ? "0x6080" : "0x";
      case "eth_call": return call(params[0]);
      case "eth_sendRawTransaction": {
        const tx = parseTransaction(params[0]);
        const hash = keccak256(params[0]);
        const from = await import("viem").then((v) => v.recoverTransactionAddress({ serializedTransaction: params[0] }));
        st.nonces.set(lc(from), (st.nonces.get(lc(from)) || 0) + 1);
        st.sends.push({ hash, to: tx.to, data: tx.data, from });
        if (st.noReceipt) return hash;
        st.block++;
        const { args } = decodeFunctionData({ abi: ABI, data: tx.data });
        const [permit, owner, witness] = args;
        st.receipts.set(hash, receiptOf(hash, from, tx.to, [{ address: permit.permitted.token, topics: encodeEventTopics({ abi: ABI, eventName: "Transfer", args: { from: owner, to: witness.to } }), data: encodeAbiParameters([{ type: "uint256" }], [permit.permitted.amount]) }]));
        return hash;
      }
      case "eth_getTransactionReceipt": return st.receipts.get(params[0]) || null;
      case "eth_getBlockByNumber": return { number: params[0], timestamp: toHex(Math.floor(Date.now() / 1000)), baseFeePerGas: "0x1" };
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

const json = (res, s, o) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
const stub = (h) => createServer((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { let body = {}; try { body = JSON.parse(b || "{}"); } catch { /* empty */ } h(req, res, body); }); });

async function boot({ withKey = true, env = {} } = {}) {
  const chain = stubChain();
  const asked = { verify: 0, settle: 0, cashcat: 0 };
  const servers = [
    chain.server,
    stub((q, r) => (q.url === "/supported" ? json(r, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }) : q.url === "/rpc" ? json(r, 200, { jsonrpc: "2.0", id: 1, result: "0x0" }) : json(r, 404, {}))),
    stub((q, r, b) => {
      if (q.url === "/supported") return json(r, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: RH }], extensions: [], signers: {} });
      if (lc(b?.paymentRequirements?.asset || "") === lc(CC)) asked.cashcat++;
      if (q.url === "/verify") { asked.verify++; return json(r, 200, { isValid: true, payer: b?.paymentPayload?.payload?.authorization?.from }); }
      if (q.url === "/settle") { asked.settle++; return json(r, 200, { success: false, errorReason: "unexpected", transaction: "", network: RH }); }
      return json(r, 404, {});
    }),
  ];
  await Promise.all(servers.map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const [RPCP, BASE_FAC, RH1] = servers.map((s) => s.address().port);
  const tmp = mkdtempSync(join(tmpdir(), "a402-cashcat-"));
  const lifted = ["STATE_DATABASE_URL", "REDIS_URL", "SOLVADOR_KEY", "ROBINHOOD_RELAYER_KEY", "ROBINHOOD_MIN_PRICE_USD", "ROBINHOOD_RELAYER_MIN_PRICE_USD", "ROBINHOOD_CASHCAT_MIN_PRICE_USD", "NETWORK_PRICE_FLOORS", "NETWORK_PRICE_PREMIUMS"].filter((k) => k in process.env).map((k) => [k, process.env[k]]);
  for (const [k] of lifted) delete process.env[k];
  let srv;
  try {
    srv = await bootServer({ stores: false, timeoutMs: 90_000, env: { FREE_MODE: "",
      WALLET_ADDRESS: TREASURY, NETWORK: "base", FACILITATOR_URL: `http://127.0.0.1:${BASE_FAC}`, AGENT402_BASE_RPC: `http://127.0.0.1:${BASE_FAC}/rpc`,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", PAYAI_FACILITATOR_URL: `http://127.0.0.1:${BASE_FAC}`, MPP_SECRET_KEY: "", PAYMENT_NETWORKS: "base,robinhood",
      ROBINHOOD_FACILITATOR_URL: `http://127.0.0.1:${RH1}`, EVM_RPC_4663: `http://127.0.0.1:${RPCP}`, ...(withKey ? { ROBINHOOD_RELAYER_KEY: generatePrivateKey() } : {}),
      ROBINHOOD_CASHCAT_ACCEPT: "on", ROBINHOOD_RELAYER_MIN_PRICE_USD: "0",
      // The CASHCAT gas floor between the two routes this suite reads (the
      // control below checks it against their own 402s).
      ROBINHOOD_CASHCAT_MIN_PRICE_USD: CASHCAT_FLOOR,
      // Signed receipts on, with a key made here (a CASHCAT receipt names its token).
      RECEIPT_SIGNING_KEY: Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"), RECEIPT_SIGNING_KEY_ID: "t1",
      PAYMENT_SETTLE_FALLBACK: "true", SALES_LEDGER_DB: join(tmp, "sales.db"), REFUND_DB_DIR: tmp, FACILITATOR_GAS_CHECK: "off", INFLIGHT_COVER: "off",
      LATE_SETTLE_FILE: join(tmp, "late.json"),
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", ...env } });
  } finally { for (const [k, v] of lifted) process.env[k] = v; }
  const stop = async () => { try { await srv?.stop(); } catch { /* gone */ } for (const s of servers) s.close(); };
  return { srv, chain, asked, tmp, stop };
}

const PATH = "/api/demand-radar?limit=1";
// A route priced under the floor: its 402 keeps USDG and carries no CASHCAT.
const CHEAP_PATH = "/api/hash";
const CASHCAT_FLOOR = "0.004";
const decode402 = (res) => JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64").toString());
async function cashcatAccept(url) {
  let found = { offer: null, accept: null };
  await waitUntil(async () => {
    const r = await fetch(`${url}${PATH}`);
    if (r.status === 402) {
      const offer = decode402(r);
      const a = offer.accepts.find((x) => x.network === RH && lc(x.asset) === lc(CC));
      if (a) { found = { offer, accept: a }; return true; }
    }
    return false;
  }, { stepMs: 250 });
  return found;
}
async function signedHeader(offer, accept) {
  const buyer = privateKeyToAccount(generatePrivateKey());
  const client = new ExactEvmClient(buyer);
  const created = await client.createPaymentPayload(2, accept);
  const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: offer.resource, accepted: accept, payload: created.payload })).toString("base64");
  return { buyer, created, header };
}

// ---------------------------------------------------------------------------
{
  const B = await boot();
  try {
    ok(!!B.srv, "paid boot with the switch and a relayer key");
    const { offer, accept } = await cashcatAccept(B.srv.url);
    ok(!!accept, "the 402 carries a CASHCAT accept once the quote is read, inside the 60 s deadline");
    if (accept) {
      ok(offer.accepts[offer.accepts.length - 1] === accept || lc(offer.accepts.at(-1).asset) === lc(CC), "it is the LAST accept");
      ok(offer.accepts.some((a) => a.network === RH && lc(a.asset) === lc(USDG)), "USDG on 4663 is still offered");
      ok(accept.extra?.assetTransferMethod === "permit2" && lc(accept.payTo) === lc(TREASURY), "a Permit2 accept to the treasury");
      // The challenge budget charges the CASHCAT accept CASHCAT_ACCEPT_JSON_BYTES
      // (src/payments.js): the accept as served must fit inside it.
      const { CASHCAT_ACCEPT_JSON_BYTES } = await import("../src/cashcat-accept.js");
      ok(Buffer.byteLength(JSON.stringify(accept)) + 1 <= CASHCAT_ACCEPT_JSON_BYTES, `the served CASHCAT accept fits the bytes the challenge budget charges it (${Buffer.byteLength(JSON.stringify(accept))} + 1 of ${CASHCAT_ACCEPT_JSON_BYTES})`);
      // $0.04 per CASHCAT: the amount is the route's 4663 price / 0.04, rounded up.
      const usdg = offer.accepts.find((a) => a.network === RH && lc(a.asset) === lc(USDG));
      const usd = Number(usdg.amount) / 1e6;
      const want = BigInt(Math.ceil((usd / 0.04) * 1e6)) * 10n ** 12n;
      const got = BigInt(accept.amount);
      ok(got >= want * 9999n / 10000n && got <= want * 10001n / 10000n, `the amount is the USDG price over the pool price (${got} for $${usd})`);
    }
    // The gas floor, end to end: the cheap route keeps USDG, carries no CASHCAT.
    {
      const r = await fetch(`${B.srv.url}${CHEAP_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) });
      const cheap = r.status === 402 ? decode402(r) : { accepts: [] };
      const usdgOf = (o) => Number(o?.accepts?.find((a) => a.network === RH && lc(a.asset) === lc(USDG))?.amount) / 1e6;
      ok(usdgOf(cheap) < Number(CASHCAT_FLOOR) && usdgOf(offer) >= Number(CASHCAT_FLOOR), `control: the cheap route is under the floor and the paid route at or over it (${usdgOf(cheap)} / ${usdgOf(offer)} against ${CASHCAT_FLOOR})`);
      ok(r.status === 402 && usdgOf(cheap) > 0 && !cheap.accepts.some((a) => lc(a.asset) === lc(CC)), "a route under the CASHCAT gas floor: USDG on 4663 offered, no CASHCAT accept");
      const other = (await (await fetch(`${B.srv.url}/api/pricing`)).json())?.payment?.otherAssetsByNetwork?.robinhood?.[0];
      ok(other?.minPriceUsd === Number(CASHCAT_FLOOR), `/api/pricing names the CASHCAT floor beside the token (${other?.minPriceUsd})`);
    }
    const gs = await (await fetch(`${B.srv.url}/api/gateway-status`)).json();
    ok(gs?.cashcatQuote?.status === "ok" && Object.keys(gs.cashcatQuote).length === 1, `switch on with a quote: cashcatQuote reads ok, one word publicly (${JSON.stringify(gs?.cashcatQuote)})`);
    for (const [path, test] of [["/api/pricing", (t) => /"otherAssetsByNetwork"/.test(t) && /CASHCAT/.test(t)], ["/openapi.json", (t) => /CASHCAT/.test(t) && /Permit2/.test(t)], ["/api/rails", (t) => /"alsoAccepts":\["CASHCAT"\]/.test(t)], ["/llms.txt", (t) => /USDG or CASHCAT/.test(t)], ["/.well-known/x402", (t) => /CASHCAT/.test(t)]]) {
      const t = await (await fetch(`${B.srv.url}${path}`)).text();
      ok(test(t), `switch on: ${path} names CASHCAT`);
    }

    // The paid call, signed by a random key with the installed x402 client.
    if (accept) {
      const { buyer, created, header } = await signedHeader(offer, accept);
      const p2 = created.payload.permit2Authorization;
      ok(p2 && isAddressEqual(p2.spender, PROXY) && isAddressEqual(p2.witness.to, TREASURY) && p2.permitted.amount === accept.amount, "the client signed a Permit2 witness transfer to the proxy for the treasury");
      const r = await fetch(`${B.srv.url}${PATH}`, { headers: { "payment-signature": header } });
      ok(r.status === 200, `the paid call is served (${r.status})`);
      // The signed receipt names the network and the token that moved.
      const jws = r.headers.get("agent402-receipt") || "";
      let rec = null;
      try { rec = JSON.parse(Buffer.from(jws.split(".")[1], "base64url").toString("utf8")); } catch { rec = null; }
      ok(rec && rec.network === RH && lc(rec.asset) === lc(CC) && rec.rail === "x402" && Number(rec.priceUsd) > 0, `the signed receipt names CASHCAT and the network, at the USD price (${JSON.stringify(rec && { network: rec.network, asset: rec.asset, priceUsd: rec.priceUsd })})`);
      // The same payment sent again is answered from the kept answer: nothing more is sent on chain.
      const again = await fetch(`${B.srv.url}${PATH}`, { headers: { "payment-signature": header } });
      await again.text();
      ok(B.chain.st.sends.length === 1, `the same CASHCAT payment sent again sends nothing more on chain (${again.status}, ${B.chain.st.sends.length} sends)`);
      ok(B.asked.cashcat === 0, "the listed facilitator never saw the CASHCAT payment (verify or settle)");
      const sends = B.chain.st.sends;
      ok(sends.length === 1 && isAddressEqual(sends[0].to, PROXY), "our relayer sent exactly one transaction, to the Permit2 proxy");
      const expected = encodeFunctionData({ abi: ABI, functionName: "settle", args: [{ permitted: { token: getAddress(CC), amount: BigInt(p2.permitted.amount) }, nonce: BigInt(p2.nonce), deadline: BigInt(p2.deadline) }, getAddress(buyer.address), { to: getAddress(TREASURY), validAfter: BigInt(p2.witness.validAfter) }, created.payload.signature] });
      ok(sends[0] && sends[0].data === expected, "its calldata is exactly settle(permit, owner, witness, signature) from the signed payload");
      await sleep(1500);
      const db = new Database(join(B.tmp, "sales.db"), { readonly: true });
      const row = db.prepare("SELECT price_usd, asset, token_amount, network FROM sales ORDER BY id DESC LIMIT 1").get();
      db.close();
      const usdgAmount = Number(offer.accepts.find((a) => a.network === RH && lc(a.asset) === lc(USDG)).amount) / 1e6;
      ok(row && lc(row.asset) === lc(CC) && row.token_amount === accept.amount, "the sale records the token and its base units");
      ok(row && Math.abs(row.price_usd - usdgAmount) < 1e-9, `the sale books the route's USD price on that chain ($${row?.price_usd}), never a figure from the token amount`);
    }

    // A payment signed under the 402's own amount (98% of it) is never served:
    // the amount is our quote, not the figure the buyer echoes. Nothing is sent.
    if (accept) {
      const before = B.chain.st.sends.length;
      const fresh = await cashcatAccept(B.srv.url);
      const low = { ...fresh.accept, amount: String((BigInt(fresh.accept.amount) * 98n) / 100n) };
      const { header } = await signedHeader(fresh.offer, low);
      const r = await fetch(`${B.srv.url}${PATH}`, { headers: { "payment-signature": header } });
      const body = await r.text();
      ok(r.status === 402, `a CASHCAT payment signed at 98% of the quote answers 402, not served (${r.status} ${body.slice(0, 120)})`);
      ok(B.chain.st.sends.length === before, "nothing is sent on chain for the under-quote payment (uncharged)");
    }

    // The receipt read runs out: 402, and the transaction is booked with its USD price.
    if (accept) {
      B.chain.st.noReceipt = true;
      const again = await cashcatAccept(B.srv.url);
      const { header } = await signedHeader(again.offer, again.accept);
      const r = await fetch(`${B.srv.url}${PATH}`, { headers: { "payment-signature": header } });
      ok(r.status === 402, `a settlement whose receipt never came answers 402 (${r.status})`);
      await sleep(1000);
      const file = join(B.tmp, "late.json");
      const book = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
      const pending = Object.values(book?.pending || book?.value?.pending || {});
      const e = pending.find((x) => lc(x.asset) === lc(CC));
      ok(!!e && e.tx === B.chain.st.sends.at(-1).hash && Number(e.usd) > 0, "the transaction is booked in the late-settlement book with the USD price it was sold at");
    }
  } finally { await B.stop(); }
}

{
  const B = await boot({ withKey: false });
  try {
    ok(!!B.srv, "paid boot with the switch but no relayer key");
    ok(/ROBINHOOD_CASHCAT_ACCEPT=on refused/.test(B.srv.log()), "boot logs the refusal with its reason");
    const r = await fetch(`${B.srv.url}${PATH}`);
    const offer = r.status === 402 ? decode402(r) : { accepts: [] };
    ok(r.status === 402 && !offer.accepts.some((a) => lc(a.asset) === lc(CC)), "no CASHCAT accept");
    const gs = await (await fetch(`${B.srv.url}/api/gateway-status`)).json();
    ok(gs?.cashcatQuote?.status === "refused" && !("why" in gs.cashcatQuote), `switch on but refused at boot: cashcatQuote reads refused, no reason publicly (${JSON.stringify(gs?.cashcatQuote)})`);
    for (const path of ["/api/pricing", "/openapi.json", "/api/rails", "/llms.txt", "/.well-known/x402"]) {
      const t = await (await fetch(`${B.srv.url}${path}`)).text();
      ok(!/cashcat/i.test(t), `refused: ${path} names no CASHCAT`);
    }
  } finally { await B.stop(); }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
