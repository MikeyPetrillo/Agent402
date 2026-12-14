#!/usr/bin/env node
// The paid canary's payment-channel leg (scripts/canary-batch-leg.js), against
// a stub server on port 0 with a throwaway key and the installed
// @x402/evm batch-settlement client, wrapped in the canary's capped-signing
// guard exactly as scripts/paid-canary.js wraps it.
//
//   1. Offered and settled: OK, one signed deposit of exactly the smallest
//      the scheme allows (the server's announced minDeposit, as the
//      @x402/evm server announces it; the call's amount when none is
//      announced) from a fresh channel per run. The stub's accept carries the
//      extra fields the @x402/evm server adds in facilitator-managed mode.
//   2. Not offered: a skip (the caller reads the cap report).
//   3. An accept paying another address, or whose smallest deposit is over
//      the leg's cap: a page with nothing sent.
//   4. Offered and refused: a page; a funding-shaped refusal WARNs; a 500 pages.
//   5. paid-canary.js wires the leg, its cap-report read, and /status has the
//      leg's row.
//
//   node scripts/test-canary-batch-leg.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { BatchSettlementEvmScheme } from "@x402/evm/batch-settlement/client";
import { runBatchLeg, batchAcceptOf, smallestDeposit, minimumDeposit, freshChannelSalt, BATCH_CAIP2, BATCH_SCHEME, BATCH_LEG_MAX_USD } from "./canary-batch-leg.js";
import { guardCappedSigning, channelDepositRefusal } from "./lib/buyer-guard.js";
import { disableVendorSpendControls } from "../src/x402-spend-controls.js";
import { BATCH_LEG_KEY } from "./lib/canary-cap-drop.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const TREASURY = "0x00000000000000000000000000000000000a11ce";
const OTHER = "0x00000000000000000000000000000000000b0b00";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

let mode = "ok";
let amount = "1000";
let payTo = TREASURY;
// The server's announced minimum deposit: null leaves it out of the accept.
let minDeposit = "10000";
const AUTHORIZER = "0x00000000000000000000000000000000000c0ffe";
const channelExtra = () => ({ name: "USD Coin", version: "2", receiverAuthorizer: AUTHORIZER, withdrawDelay: 900, voucherManager: "facilitator", ...(minDeposit === null ? {} : { minDeposit }) });
const seen = [];
const srv = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    if (req.url === "/.well-known/x402") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ payment: { x402: { payTo: TREASURY } } })); return; }
    if (req.url !== "/api/hash") { res.writeHead(404); res.end(); return; }
    const sig = req.headers["payment-signature"];
    const accepts = [{ scheme: "exact", network: BATCH_CAIP2, asset: USDC, amount, payTo: TREASURY, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
    if (mode !== "not-offered") accepts.push({ scheme: BATCH_SCHEME, network: BATCH_CAIP2, asset: USDC, amount, payTo, maxTimeoutSeconds: 60, extra: channelExtra() });
    const required = { x402Version: 2, error: "Payment required", resource: { url: `http://127.0.0.1/api/hash`, description: "hash", mimeType: "application/json" }, accepts };
    if (!sig) { res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": b64(required) }); res.end("{}"); return; }
    let payload = null;
    try { payload = JSON.parse(Buffer.from(String(sig), "base64").toString("utf8")); } catch { payload = null; }
    seen.push(payload);
    if (mode === "refused") { res.writeHead(402, { "content-type": "application/json", "PAYMENT-RESPONSE": b64({ success: false, errorReason: "invalid_signature", network: BATCH_CAIP2 }) }); res.end("{}"); return; }
    if (mode === "funding") { res.writeHead(402, { "content-type": "application/json", "PAYMENT-RESPONSE": b64({ success: false, errorReason: "insufficient_funds", network: BATCH_CAIP2 }) }); res.end("{}"); return; }
    if (mode === "error") { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); return; }
    res.writeHead(200, { "content-type": "application/json", "PAYMENT-RESPONSE": b64({ success: true, network: BATCH_CAIP2, transaction: "0xabc", payer: payload?.payload?.channelConfig?.payer }) });
    res.end(JSON.stringify({ hex: "00" }));
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const target = `http://127.0.0.1:${srv.address().port}`;

const account = privateKeyToAccount(generatePrivateKey());
const salts = [];
const makeClient = () => {
  const c = disableVendorSpendControls(new x402Client());
  const salt = freshChannelSalt();
  salts.push(salt);
  c.register(BATCH_CAIP2, new BatchSettlementEvmScheme(account, { salt, depositStrategy: smallestDeposit }));
  guardCappedSigning(c, { maxUsd: 0.05, networks: [BATCH_CAIP2], schemes: [BATCH_SCHEME], log: () => {} });
  return c;
};
const run = () => runBatchLeg({ target, synthFetch: fetch, makeClient, HTTPClient: x402HTTPClient });

// ---- 1. offered and settled -------------------------------------------------
{
  const out = await run();
  ok(out.kind === "ok", `offered and settled: OK (${out.kind}: ${out.detail})`);
  const p = seen.at(-1);
  ok(p?.accepted?.scheme === BATCH_SCHEME || p?.payload?.type === "deposit", "the signed payment is the channel's");
  ok(p?.payload?.type === "deposit" && p?.payload?.deposit?.amount === "10000", `the deposit is exactly the server's announced minimum, the smallest the scheme allows (${p?.payload?.deposit?.amount})`);
  ok(p?.payload?.voucher && String(p.payload.voucher.maxClaimableAmount ?? p.payload.voucher.maxClaimable ?? "1000") === "1000", "the voucher claims the call's amount");
  ok(out.tx === "0xabc", "the settle receipt's transaction is named");
  await run();
  ok(salts.length === 2 && salts[0] !== salts[1], "each run opens a channel of its own (a fresh salt)");
  ok(batchAcceptOf({ accepts: [{ scheme: BATCH_SCHEME, network: BATCH_CAIP2 }] }) && !batchAcceptOf({ accepts: [{ scheme: BATCH_SCHEME, network: "eip155:137" }] }), "only the Base channel accept is the leg's");
  minDeposit = null;
  const plain = await run();
  ok(plain.kind === "ok" && seen.at(-1)?.payload?.deposit?.amount === "1000", `no announced minimum: the deposit is the call's own amount (${seen.at(-1)?.payload?.deposit?.amount})`);
  minDeposit = "10000";
  ok(minimumDeposit({ amount: "1000", extra: { minDeposit: "500" } }) === 1000n && minimumDeposit({ amount: "1000", extra: { minDeposit: "x" } }) === 1000n
    && minimumDeposit({ amount: "1000", extra: { minDeposit: "7000" } }, "1200") === 7000n && minimumDeposit({ amount: "1000" }, "1200") === 1200n,
  "an announced minimum under the amount or not a whole number is read as none, the client's own way; a larger top-up wins");
}

// ---- 1b. the capped-signing guard's channel rule ------------------------------
{
  const acc = { amount: "1000", extra: { minDeposit: "10000" } };
  const pl = (deposit, claim = "1000") => ({ deposit: { amount: deposit }, voucher: { maxClaimableAmount: claim } });
  const lim = { atomic: 1000n, cap: 50000n };
  ok(channelDepositRefusal(pl("10000"), acc, lim) === null && channelDepositRefusal(pl("1000"), acc, lim) === null, "the guard signs a deposit from the call's amount up to the announced minimum");
  ok(/outside/.test(channelDepositRefusal(pl("10001"), acc, lim) || "") && /outside/.test(channelDepositRefusal(pl("999"), acc, lim) || ""), "a deposit over the announced minimum, or under the call's amount, is refused");
  ok(/outside/.test(channelDepositRefusal(pl("10000"), acc, { atomic: 1000n, cap: 5000n }) || ""), "a deposit over the cap is refused");
  ok(/outside/.test(channelDepositRefusal(pl("2000"), { amount: "1000" }, lim) || ""), "with no announced minimum the deposit is exactly the call's amount");
  ok(/voucher claims/.test(channelDepositRefusal(pl("10000", "1001"), acc, lim) || ""), "a voucher claiming more than the call is refused");
}

// ---- 1c. the leg checks its own target ----------------------------------------
{
  const before = seen.length;
  let refused = null;
  let fetched = 0;
  const countingFetch = (...a) => { fetched++; return fetch(...a); };
  try { await runBatchLeg({ target: "https://seller.example", synthFetch: countingFetch, makeClient, HTTPClient: x402HTTPClient, env: {} }); } catch (e) { refused = e; }
  ok(refused && /not our service/.test(refused.message) && fetched === 0 && seen.length === before, "a target that is not our service (nor loopback) is refused before anything is read or signed");
}

// ---- 2. not offered ---------------------------------------------------------
{
  mode = "not-offered";
  const before = seen.length;
  const out = await run();
  ok(out.kind === "skip" && /not offered/.test(out.detail), "not offered: a skip for the caller to read against the cap report");
  ok(seen.length === before, "and nothing is signed or sent");
}

// ---- 3. wrong payee, over the cap -------------------------------------------
{
  mode = "ok"; payTo = OTHER;
  let before = seen.length;
  let out = await run();
  ok(out.kind === "page" && /not the treasury/.test(out.detail) && seen.length === before, "an accept paying another address: a page, nothing sent");
  payTo = TREASURY; amount = String(Math.round(BATCH_LEG_MAX_USD * 1e6) + 1); minDeposit = null;
  before = seen.length;
  out = await run();
  ok(out.kind === "page" && /over the leg's cap/.test(out.detail) && seen.length === before, "an accept over the leg's cap: a page, nothing sent");
  amount = "1000"; minDeposit = String(Math.round(BATCH_LEG_MAX_USD * 1e6) + 1);
  before = seen.length;
  out = await run();
  ok(out.kind === "page" && /over the leg's cap/.test(out.detail) && seen.length === before, "a cheap call whose announced minimum deposit is over the leg's cap: a page, nothing sent");
  minDeposit = "10000";
}

// ---- 4. offered and refused --------------------------------------------------
{
  mode = "refused";
  let out = await run();
  ok(out.kind === "page" && /did not settle/.test(out.detail), "offered and refused: a page (the accept is offered, payment failed)");
  mode = "funding";
  out = await run();
  ok(out.kind === "warn" && /funding/.test(out.detail), "a funding-shaped refusal: WARN, like every other leg");
  mode = "error";
  out = await run();
  ok(out.kind === "page" && /HTTP 500/.test(out.detail), "a 500 with the accept offered: a page");
  mode = "ok";
}
srv.close();

// ---- 5. the wiring -----------------------------------------------------------
{
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  ok(/runBatchLeg\(\{ target: TARGET, synthFetch, makeClient, HTTPClient: x402HTTPClient \}\)/.test(src), "paid-canary runs the leg");
  ok(/new BatchSettlementEvmScheme\(account, \{ salt: freshChannelSalt\(\), depositStrategy: smallestDeposit \}\)/.test(src), "with a fresh channel and the smallest deposit");
  ok(/guardCappedSigning\(batchClient, \{ \.\.\.capOpts, networks: \[BATCH_CAIP2\], schemes: \[BATCH_SCHEME\] \}\)/.test(src), "under the canary's capped-signing guard");
  ok(/missingOptionOutcome\(await capDropInfo\(\), BATCH_OPTION\)/.test(src), "a channel accept missing from the 402 reads the cap report");
  ok(/else if \(out\.kind === "page"\) railFail\(BATCH_LEG_KEY, out\.detail\)/.test(src), "a page fails the run");
  const status = readFileSync(new URL("../src/status.js", import.meta.url), "utf8");
  ok(status.includes(`key: "rail_${BATCH_LEG_KEY}"`) && /batchOfferedNetworks\(\)\.includes\("eip155:8453"\)/.test(status), "/status has the leg's row, shown while the channel is offered on Base");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
