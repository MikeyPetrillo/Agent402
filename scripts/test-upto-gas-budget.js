#!/usr/bin/env node
// The cap on sponsored Permit2 approvals and the settle-only rule
// (src/upto-gas-budget.js), driven through the real @x402/core resource
// server and @x402/express middleware with a stub facilitator, wired as
// src/payments.js wires it:
//   - a payment that asks for sponsorship while this server does not declare
//     the key (X402_UPTO_GAS_SPONSORING off) is refused before verification:
//     no handler run, no verify, no settle, nothing charged;
//   - a payment asks only when its extension carries the signed approval: a
//     copied route declaration asks for nothing; only the upto scheme is
//     admitted;
//   - declared, a verified one is admitted after verification (the only
//     gate) on approvals booked plus places held by runs in flight (an
//     unverified one holds nothing); a place admitted is never refused at the
//     settle, its success books it under the request's own payer and network,
//     and a run that ends unsettled gives it back at once; a payment that
//     finds its places held waits for one, handed on in turn, so runs that
//     end uncharged keep nobody else out;
//   - at X402_UPTO_GAS_SPONSOR_DAILY_MAX the next is refused, the 402s stop
//     declaring the key, and a restart reads the same window;
//   - a payment that asks for nothing is served exactly as before.
//
//   node scripts/test-upto-gas-budget.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const [{ x402ResourceServer }, { ExactEvmScheme }, { UptoEvmScheme }, express, { paymentMiddlewareFromHTTPServer, x402HTTPResourceServer }, guard, B, S, RE, { createMemoryLimits }] = await Promise.all([
  import("@x402/core/server"), import("@x402/evm/exact/server"), import("@x402/evm/upto/server"), import("express").then((m) => m.default),
  import("@x402/express"), import("../src/x402-hook-guard.js"), import("../src/upto-gas-budget.js"), import("../src/upto-gas-sponsoring.js"),
  import("../src/response-events.js"), import("../src/shared-limits.js"),
]);
const VH = await import("../src/verify-hint.js");
const { refusingHook, passingHook, HOOK_NAMES } = guard;
const KEY = "eip2612GasSponsoring";

// ---- settings and payload reading ----
ok(B.uptoGasSponsorDailyMax({}) === B.UPTO_GAS_SPONSOR_DEFAULTS.dailyMax && B.uptoGasSponsorDailyMax({ X402_UPTO_GAS_SPONSOR_DAILY_MAX: "7" }) === 7 && B.uptoGasSponsorDailyMax({ X402_UPTO_GAS_SPONSOR_DAILY_MAX: "0" }) === 0 && B.uptoGasSponsorDailyMax({ X402_UPTO_GAS_SPONSOR_DAILY_MAX: "-1" }) === B.UPTO_GAS_SPONSOR_DEFAULTS.dailyMax && B.uptoGasSponsorDailyMax({ X402_UPTO_GAS_SPONSOR_DAILY_MAX: "2.5" }) === B.UPTO_GAS_SPONSOR_DEFAULTS.dailyMax, "the daily cap: a whole number (0 sponsors nothing); anything else reads the default");
const SIGNED_2612 = { from: "0x" + "ab".repeat(20), asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3", amount: "1", nonce: "0", deadline: "9999999999", signature: "0x" + "22".repeat(65), version: "1" };
ok(B.sponsoredApprovalOf({ extensions: { [KEY]: { info: SIGNED_2612 } } }) === KEY && B.sponsoredApprovalOf({ extensions: { erc20ApprovalGasSponsoring: { info: { from: SIGNED_2612.from, signedTransaction: "0x02f8" } } } }) === "erc20ApprovalGasSponsoring", "a payload asks for sponsorship when its extension carries the signed approval");
// The route's own declaration copied onto a payment (an x402 client echoes
// the 402's extensions) carries no signed field: it asks for nothing.
const copied = S.gasSponsoringDeclarations([KEY, "erc20ApprovalGasSponsoring"]);
ok(B.sponsoredApprovalOf({ extensions: copied }) === null && B.sponsoredApprovalOf({ extensions: { [KEY]: { info: {} } } }) === null && B.sponsoredApprovalOf({ extensions: { [KEY]: { info: { description: "x", version: "1", nonce: null } } } }) === null && B.sponsoredApprovalOf({ extensions: { erc20ApprovalGasSponsoring: { info: { from: SIGNED_2612.from } } } }) === null, "a copied declaration, an empty info or signed fields that are all null or absent ask for nothing");
// Any signed field given (not null) asks, whatever its type or how few are
// given: the facilitator reads these fields by truthiness and coerces an
// array, so a field this server cannot read never reads as "asks for nothing".
{
  const asks = (k, info) => B.sponsoredApprovalOf({ extensions: { [k]: { info } } }) === k;
  const odd = [["0"], [], {}, 0, 1, true, ""];
  ok(odd.every((v) => asks(KEY, { ...SIGNED_2612, nonce: v })) && odd.every((v) => asks(KEY, { signature: v })) && asks(KEY, { ...SIGNED_2612, signature: "" }), "eip2612GasSponsoring: a signed field of any type (an array, an object, a number, an empty string), or one field alone, asks");
  ok(odd.every((v) => asks("erc20ApprovalGasSponsoring", { signedTransaction: v })), "erc20ApprovalGasSponsoring: a signedTransaction of any type asks");
  const bad = (k, info) => B.sponsoredApprovalMalformed({ extensions: { [k]: { info } } });
  ok([["0"], [], {}, 0, 1, true].every((v) => bad(KEY, { ...SIGNED_2612, nonce: v }) && bad(KEY, { ...SIGNED_2612, amount: v }) && bad("erc20ApprovalGasSponsoring", { signedTransaction: v })), "a signed field that is not a string is malformed, on either key");
  ok(!bad(KEY, SIGNED_2612) && !bad(KEY, { ...SIGNED_2612, nonce: null }) && !bad("erc20ApprovalGasSponsoring", { from: SIGNED_2612.from, signedTransaction: "0x02f8" }) && !bad(KEY, { description: "x", version: 1 }), "control: string signed fields, a null one and a non-signed field are not malformed");
  // The verify check refuses a malformed approval before verification, on
  // either key and whether or not the key is declared; the string control
  // with the key declared passes.
  const budget = B.createUptoGasBudget({ max: () => 5, store: createMemoryLimits(), local: createMemoryLimits() });
  const reqs = { scheme: "upto" };
  for (const declared of [[], [KEY, "erc20ApprovalGasSponsoring"]]) {
    const check = B.uptoGasVerifyCheck({ budget, declared: () => declared });
    const r1 = await check({ paymentPayload: { extensions: { [KEY]: { info: { ...SIGNED_2612, nonce: ["0"] } } } }, requirements: reqs });
    const r2 = await check({ paymentPayload: { extensions: { erc20ApprovalGasSponsoring: { info: { signedTransaction: ["0x02f8"] } } } }, requirements: reqs });
    ok(r1?.abort && r1.reason === B.UPTO_GAS_MALFORMED && r2?.abort && r2.reason === B.UPTO_GAS_MALFORMED && /Nothing was charged/.test(r1.message), `an array-typed signed field is refused before verification, uncharged (declared: ${declared.length ? "both keys" : "none"}; ${r1?.reason}, ${r2?.reason})`);
  }
  const ctrl = await B.uptoGasVerifyCheck({ budget, declared: () => [KEY] })({ paymentPayload: { extensions: { [KEY]: { info: SIGNED_2612 } } }, requirements: reqs });
  const undeclared = await B.uptoGasVerifyCheck({ budget, declared: () => [] })({ paymentPayload: { extensions: { [KEY]: { info: { nonce: ["0"].join("") } } } }, requirements: reqs });
  ok(ctrl === undefined && undeclared?.reason === B.UPTO_GAS_NOT_OFFERED, `control: a string approval with the key declared passes; one string field alone with the key off is not offered (${undeclared?.reason})`);
  const place = await B.uptoGasPlaceCheck({ budget, responseOnce: () => {} })({ result: { isValid: true, payer: SIGNED_2612.from }, paymentPayload: { extensions: { [KEY]: { info: { ...SIGNED_2612, deadline: 9999999999 } } } }, requirements: reqs });
  ok(place?.reason === B.UPTO_GAS_MALFORMED && budget.state().held === 0, "the place check refuses a malformed approval too, and holds no place");
}
// The per-wallet share is a setting read like the day cap.
ok(B.uptoGasSponsorPerPayerDaily({}) === B.UPTO_GAS_SPONSOR_DEFAULTS.perPayerDaily && B.uptoGasSponsorPerPayerDaily({ X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY: "3" }) === 3 && B.uptoGasSponsorPerPayerDaily({ X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY: "0" }) === 0 && B.uptoGasSponsorPerPayerDaily({ X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY: "x" }) === B.UPTO_GAS_SPONSOR_DEFAULTS.perPayerDaily, "the per-wallet share: a whole number from X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY (0 sponsors no wallet); anything else reads the default");
{
  const prev = process.env.X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY;
  process.env.X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY = "1";
  try {
    const b = B.createUptoGasBudget({ max: () => 50, store: createMemoryLimits(), local: createMemoryLimits() });
    const p1 = b.place({ payer: "0xpp", net: "n1" });
    ok((await b.admit(p1)).ok && await b.book(p1), "with the per-wallet share set to 1, a wallet's first sponsored approval is admitted");
    const p2 = await b.admit(b.place({ payer: "0xpp", net: "n2" }));
    const other = await b.admit(b.place({ payer: "0xqq", net: "n3" }));
    ok(!p2.ok && p2.reason === B.UPTO_GAS_USED_TODAY && other.ok, `the same wallet's second is refused for its share; another wallet is admitted (${p2.reason}, ${other.ok})`);
  } finally { if (prev === undefined) delete process.env.X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY; else process.env.X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY = prev; }
}
// A sponsored permit for an amount other than its payment's permitted amount
// (agent402-mcp 0.23.2 sent the largest uint256) is refused before
// verification, uncharged; a permit equal to the amount, and a payment with
// no sponsoring, are judged as before.
{
  const budget = B.createUptoGasBudget({ max: () => 5, store: createMemoryLimits(), local: createMemoryLimits() });
  const check = B.uptoGasVerifyCheck({ budget, declared: () => [KEY] });
  const reqs = { scheme: "upto" };
  const MAX = (2n ** 256n - 1n).toString();
  const withPermit = (amount, permitted = "250000") => ({ payload: { permit2Authorization: { permitted: { token: SIGNED_2612.asset, amount: permitted } } }, extensions: { [KEY]: { info: { ...SIGNED_2612, amount } } } });
  const unlimited = await check({ paymentPayload: withPermit(MAX), requirements: reqs });
  const other = await check({ paymentPayload: withPermit("1"), requirements: reqs });
  ok(unlimited?.abort && unlimited.reason === B.UPTO_GAS_PERMIT_AMOUNT && other?.reason === B.UPTO_GAS_PERMIT_AMOUNT, `a permit for the largest uint256, or any other amount than the payment's, is refused before verification (${unlimited?.reason}, ${other?.reason})`);
  const words = String(unlimited?.message || "");
  ok(/Nothing was charged/.test(words) && words.includes("the payment contract takes a permit only for the payment's own amount") && words.includes("agent402-mcp 0.23.3 signs the permit for the payment's own amount: update with npx -y agent402-mcp@latest") && !/unlimited|no limit/.test(words), "its words: uncharged, the permit must be for the payment's own amount, and 0.23.3 signs it so");
  const equal = await check({ paymentPayload: withPermit("250000"), requirements: reqs });
  const none = await check({ paymentPayload: { payload: { permit2Authorization: { permitted: { amount: "250000" } } } }, requirements: reqs });
  const unread = await check({ paymentPayload: { extensions: { [KEY]: { info: { ...SIGNED_2612, amount: MAX } } } }, requirements: reqs });
  ok(equal === undefined && none === undefined && unread === undefined, `control: a permit equal to the amount, a payment with no sponsoring, and one whose permitted amount does not read pass this check (${equal?.reason}, ${none?.reason}, ${unread?.reason})`);
  const place = await B.uptoGasPlaceCheck({ budget, responseOnce: () => {} })({ result: { isValid: true, payer: SIGNED_2612.from }, paymentPayload: withPermit(MAX), requirements: reqs });
  ok(place?.reason === B.UPTO_GAS_PERMIT_AMOUNT && budget.state().held === 0, "the place check refuses it too, and holds no place");
}
// Every field of a sponsored permit is held to the payment it rides with
// (the settlement-accounting review's 06-permit-shapes: only a mismatched
// string amount was caught; an omitted or null amount, another spender,
// another owner and a past deadline passed). Each is refused before
// verification, uncharged; the shape the agent402-mcp client sends passes.
{
  const budget = B.createUptoGasBudget({ max: () => 5, store: createMemoryLimits(), local: createMemoryLimits() });
  const check = B.uptoGasVerifyCheck({ budget, declared: () => [KEY] });
  const reqs = { scheme: "upto", network: "eip155:8453" };
  const PAYER = SIGNED_2612.from;
  const pay = (info, auth = {}) => ({ payload: { permit2Authorization: { from: PAYER, permitted: { token: SIGNED_2612.asset, amount: "250000" }, ...auth } }, extensions: { [KEY]: { info } } });
  const client = { ...SIGNED_2612, amount: "250000" };
  const omit = (k) => { const o = { ...client }; delete o[k]; return o; };
  const cases = {
    "amount omitted": [omit("amount"), B.UPTO_GAS_PERMIT_AMOUNT],
    "amount null": [{ ...client, amount: null }, B.UPTO_GAS_PERMIT_AMOUNT],
    "amount empty": [{ ...client, amount: "" }, B.UPTO_GAS_PERMIT_AMOUNT],
    "amount max uint": [{ ...client, amount: (2n ** 256n - 1n).toString() }, B.UPTO_GAS_PERMIT_AMOUNT],
    "amount max uint in hex": [{ ...client, amount: `0x${"f".repeat(64)}` }, B.UPTO_GAS_PERMIT_AMOUNT],
    "spender not Permit2": [{ ...client, spender: `0x${"be".repeat(20)}` }, B.UPTO_GAS_PERMIT_MISMATCH],
    "owner another wallet": [{ ...client, from: `0x${"b2".repeat(20)}` }, B.UPTO_GAS_PERMIT_MISMATCH],
    "token another asset": [{ ...client, asset: `0x${"c3".repeat(20)}` }, B.UPTO_GAS_PERMIT_MISMATCH],
    "deadline past": [{ ...client, deadline: "1" }, B.UPTO_GAS_PERMIT_MISMATCH],
    "deadline unreadable": [{ ...client, deadline: "soon" }, B.UPTO_GAS_PERMIT_MISMATCH],
    "nonce unreadable": [{ ...client, nonce: "-1" }, B.UPTO_GAS_PERMIT_MISMATCH],
    "chain another network": [{ ...client, chainId: "1" }, B.UPTO_GAS_PERMIT_MISMATCH],
  };
  for (const [name, [info, want]] of Object.entries(cases)) {
    const r = await check({ paymentPayload: pay(info), requirements: reqs });
    ok(r?.abort === true && r.reason === want && /Nothing was charged/.test(String(r.message || "")), `a sponsored permit with its ${name} is refused before verification, uncharged (${r?.reason})`);
  }
  const ownerOff = await check({ paymentPayload: pay(client, { from: `0x${"b2".repeat(20)}` }), requirements: reqs });
  ok(ownerOff?.reason === B.UPTO_GAS_PERMIT_MISMATCH, "a permit whose owner is not the Permit2 authorization's signer is refused");
  ok(await check({ paymentPayload: pay(client), requirements: reqs }) === undefined, "control: the permit the agent402-mcp client signs (every field matching) passes");
  ok(await check({ paymentPayload: pay({ ...client, amount: "0x3d090", chainId: "8453" }), requirements: reqs }) === undefined, "control: the same amount in hex, and the payment's own chain id, pass");
  const place = await B.uptoGasPlaceCheck({ budget, responseOnce: () => {} })({ result: { isValid: true, payer: `0x${"b2".repeat(20)}` }, paymentPayload: pay(client), requirements: reqs });
  ok(place?.reason === B.UPTO_GAS_PERMIT_MISMATCH && budget.state().held === 0, "the place check refuses a permit whose owner is not the verified payer, and holds no place");
}
// A handoff counts each network's places in flight once, outside the sort:
// at 500 places held and 512 waiting, a freed place is handed on in bounded
// CPU time (the sort that rescanned every place per comparison took several
// milliseconds per handoff).
{
  const u = B.createUptoGasBudget({ max: () => 500, local: createMemoryLimits(), store: createMemoryLimits(), perPayerDaily: 1000, perNetworkDaily: 100000, reserve: 0, waitMs: 120_000, maxWaiting: 512 });
  const held = Array.from({ length: 500 }, (_, i) => u.place({ payer: `0xh${i}`, net: `h${i % 50}` }));
  for (const pl of held) await u.admit(pl);
  const waiters = Array.from({ length: 512 }, (_, i) => u.place({ payer: `0xw${i}`, net: `w${i % 64}` }));
  const verdicts = waiters.map((pl) => u.admit(pl));
  await waitUntil(() => u.state().waiting === 512, { deadlineMs: 10_000 });
  ok(u.state().held === 500 && u.state().waiting === 512, `500 places held, 512 waiting (${u.state().held}, ${u.state().waiting})`);
  const times = [];
  for (let i = 0; i < 40; i++) {
    const c0 = process.cpuUsage();
    u.end(held[i]);
    const c = process.cpuUsage(c0);
    times.push((c.user + c.system) / 1000);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  ok(u.state().held === 500 && u.state().waiting === 472, `each freed place went to a waiter (${u.state().held} held, ${u.state().waiting} waiting)`);
  ok(median < 3, `a handoff at 500 places and 512 waiters takes bounded CPU time (median ${median.toFixed(2)} ms)`);
  for (const pl of waiters) u.end(pl);
  for (const pl of held) u.end(pl);
  await Promise.all(verdicts);
}
ok(B.sponsoredApprovalOf({ extensions: { bazaar: {} } }) === null && B.sponsoredApprovalOf({}) === null && B.sponsoredApprovalOf(null) === null, "control: no sponsoring key asks for nothing");
ok(B.sponsoredApprovalId({ payload: { a: 1 } }, "0xAA") === B.sponsoredApprovalId({ payload: { a: 1 } }, "0xaa") && B.sponsoredApprovalId({ payload: { a: 1 } }, "0xaa") !== B.sponsoredApprovalId({ payload: { a: 1 } }, "0xbb"), "a place is keyed to the verified payer");

// ---- the real resource server and middleware, a stub facilitator ----
const BASE_NET = "eip155:8453";
const PAYTO = "0x000000000000000000000000000000000000dEaD";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const requirementsFor = (scheme = "upto") => ({ scheme, network: BASE_NET, asset: USDC_BASE, amount: "1000", payTo: PAYTO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } });
const payloadFor = ({ sponsored = false, copied = false, from = "0x" + "ab".repeat(20) } = {}) => ({
  x402Version: 2, accepted: requirementsFor(), resource: { url: "http://x/api/uuid" },
  payload: { signature: "0x" + "11".repeat(65), authorization: { from, to: PAYTO, value: "1000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + randomUUID().replace(/-/g, "").padEnd(64, "0") } },
  ...(sponsored ? { extensions: { [KEY]: { info: { from, asset: USDC_BASE, spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3", amount: "1", nonce: "0", deadline: "9999999999", signature: "0x" + "22".repeat(65), version: "1" } } } } : copied ? { extensions: S.gasSponsoringDeclarations([KEY]) } : {}),
});

async function harness({ max, declared, store = createMemoryLimits(), verifyValid = () => true, scheme = "upto", settleOk = () => true, settleFailure = "transaction_failed", mayHaveLanded = () => false, perPayerDaily, perNetworkDaily = 1000, reserve = 0, recover = null, settleMs = 0, waitMs }) {
  const calls = { verify: 0, settle: 0, handler: 0, settledBodies: [] };
  const fac = {
    async getSupported() { return { kinds: [{ x402Version: 2, scheme: "exact", network: BASE_NET }, { x402Version: 2, scheme: "upto", network: BASE_NET }], extensions: [KEY], signers: {} }; },
    async verify(p) { calls.verify++; return verifyValid() ? { isValid: true, payer: p?.payload?.authorization?.from } : { isValid: false, invalidReason: "invalid_signature" }; },
    async settle(p, r) { calls.settle++; calls.settledBodies.push(p); if (settleMs) await new Promise((res) => setTimeout(res, settleMs)); return settleOk() ? { success: true, transaction: "0x" + "5e".repeat(32), network: r.network, payer: p?.payload?.authorization?.from } : { success: false, errorReason: settleFailure, transaction: "", network: r.network }; },
  };
  const budget = B.createUptoGasBudget({ max: () => max, store, local: createMemoryLimits(), ...(perPayerDaily ? { perPayerDaily } : {}), ...(perNetworkDaily !== null ? { perNetworkDaily } : {}), ...(reserve !== null ? { reserve } : {}), ...(waitMs ? { waitMs } : {}) });
  const server = new x402ResourceServer(fac).register(BASE_NET, new ExactEvmScheme()).register(BASE_NET, new UptoEvmScheme());
  // As src/payments.js registers them: the cheap check before verification,
  // admission after it, the booking once the settle succeeded, the place
  // given back on a cancel or an unrecovered settle failure.
  server.onBeforeVerify(refusingHook(HOOK_NAMES.uptoGasBudget, B.uptoGasVerifyCheck({ budget, declared: () => (budget.open() ? declared() : []), remember: VH.rememberHint }), B.UPTO_GAS_CHECK_REFUSAL));
  server.onAfterVerify(refusingHook(HOOK_NAMES.uptoGasPlace, B.uptoGasPlaceCheck({ budget, responseOnce: RE.responseOnce, remember: VH.rememberHint }), B.UPTO_GAS_CHECK_REFUSAL));
  server.onVerifiedPaymentCanceled(passingHook(HOOK_NAMES.uptoGasEnd, B.uptoGasRunCanceled(budget)));
  server.onAfterSettle(passingHook(HOOK_NAMES.uptoGasBook, B.uptoGasBookNote(budget)));
  // A settle recovered by an onSettleFailure hook (as payments.js's fallback
  // chain and chain reads do): the core returns it with no afterSettle, so
  // `recover(ctx, result)` is what the recovering path calls.
  if (recover) server.onSettleFailure(async (ctx) => {
    const result = { success: true, transaction: "0x" + "7a".repeat(32), network: ctx.requirements.network, payer: ctx.paymentPayload?.payload?.authorization?.from };
    calls.recovered = (calls.recovered || 0) + 1;
    await recover(ctx, result);
    return { recovered: true, result };
  });
  // After every recovering hook, as payments.js registers it.
  server.onSettleFailure(passingHook(HOOK_NAMES.uptoGasEnd, B.uptoGasSettleFailed({ budget, mayHaveLanded })));
  const accepts = [{ scheme, network: BASE_NET, payTo: PAYTO, price: { amount: "1000", asset: USDC_BASE, extra: { name: "USD Coin", version: "2" } }, maxTimeoutSeconds: 300 }];
  const routes = { "GET /api/uuid": { accepts, description: "uuid" }, "GET /api/fail": { accepts, description: "fails" }, "GET /api/slow": { accepts, description: "slow" }, "GET /api/slow-fail": { accepts, description: "slow 422" } };
  const http = new x402HTTPResourceServer(server, routes);
  await http.initialize();
  const app = express();
  app.set("trust proxy", 1); // as production: req.ip is the edge-appended client address
  app.use(VH.verifyHintMiddleware());
  app.use(paymentMiddlewareFromHTTPServer(http, undefined, undefined, false));
  app.get("/api/uuid", (_req, res) => { calls.handler++; res.json({ uuid: randomUUID() }); });
  app.get("/api/fail", (_req, res) => { calls.handler++; res.status(500).json({ error: "upstream" }); });
  app.get("/api/slow-fail", (req, res) => { calls.handler++; setTimeout(() => res.status(422).json({ error: "no page read" }), Number(req.query.ms || 400)); });
  app.get("/api/slow", (_req, res) => { calls.handler++; calls.heldWhileRunning = budget.state().held; setTimeout(() => { if (!res.headersSent) res.json({ ok: true }); }, 400); });
  const listener = await new Promise((r) => { const l = app.listen(0, "127.0.0.1", () => r(l)); });
  const base = `http://127.0.0.1:${listener.address().port}`;
  const unpaid = await fetch(`${base}/api/uuid`);
  const accepted = JSON.parse(Buffer.from(unpaid.headers.get("payment-required"), "base64").toString()).accepts[0];
  const pay = async (path, opts = {}) => {
    const p = { ...payloadFor(opts), accepted, resource: { url: `${base}${path}` } };
    if (opts.abortMs) {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), opts.abortMs);
      try { await fetch(`${base}${path}`, { signal: ac.signal, headers: { "payment-signature": Buffer.from(JSON.stringify(p)).toString("base64") } }); } catch { /* the buyer left */ }
      return { status: 0, text: "" };
    }
    const r = await fetch(`${base}${path}`, { headers: { "payment-signature": Buffer.from(JSON.stringify(p)).toString("base64"), ...(opts.ip ? { "x-forwarded-for": opts.ip } : {}) } });
    const text = await r.text();
    const pr = r.headers.get("payment-required");
    return { status: r.status, text: `${text} ${pr ? Buffer.from(pr, "base64").toString() : ""}` };
  };
  return { calls, budget, pay, close: () => listener.close() };
}
const settled = (h, want) => waitUntil(() => h.budget.state().held === want, { deadlineMs: 5_000 });

// Off: no key declared. A wallet that asks for sponsorship gets nothing; a
// payment that asks for nothing is served as before.
{
  const h = await harness({ max: 5, declared: () => [] });
  try {
    const r = await h.pay("/api/uuid", { sponsored: true });
    ok(r.status === 402 && r.text.includes(B.UPTO_GAS_NOT_OFFERED) && h.calls.verify === 0 && h.calls.handler === 0 && h.calls.settle === 0, `off: a payment asking for sponsorship is refused before verification, uncharged (${r.status}; verify ${h.calls.verify}, handler ${h.calls.handler}, settle ${h.calls.settle})`);
    const c = await h.pay("/api/uuid");
    ok(c.status === 200 && h.calls.verify === 1 && h.calls.handler === 1 && h.calls.settle === 1 && h.budget.state().booked === 0, `control: a payment that asks for nothing is verified, served and settled as before, and books nothing (${c.status})`);
  } finally { h.close(); }
}

// On, cap 2: two sponsored payments settle and are booked; the third is
// refused before verification; the declaration closes.
{
  const store = createMemoryLimits();
  const h = await harness({ max: 2, declared: () => [KEY], store });
  try {
    const a = await h.pay("/api/uuid", { sponsored: true });
    const b = await h.pay("/api/uuid", { sponsored: true });
    ok(a.status === 200 && b.status === 200 && h.calls.settle === 2 && h.budget.state().booked === 2 && h.calls.settledBodies.every((p) => p.extensions?.[KEY]), `on: sponsored payments are admitted, settled with their extension, and booked once each (${a.status}, ${b.status}; booked ${h.budget.state().booked})`);
    ok(!h.budget.open(), "at the cap the budget reads closed (the 402s stop declaring)");
    const c = await h.pay("/api/uuid", { sponsored: true });
    ok(c.status === 402 && c.text.includes(B.UPTO_GAS_NOT_OFFERED) && h.calls.verify === 2 && h.calls.handler === 2 && h.calls.settle === 2, `past the cap a sponsored payment is refused before verification, uncharged (${c.status})`);
    const plain = await h.pay("/api/uuid");
    ok(plain.status === 200 && h.calls.settle === 3 && h.budget.state().booked === 2, "control: past the cap a payment that asks for nothing is served and settled, booking nothing");
    // A restart reads the same window: the cap holds.
    const again = B.createUptoGasBudget({ max: () => 2, store, local: createMemoryLimits() });
    const n = await again.readBooked();
    ok(n === 2 && !again.open() && !(await again.admit(again.place({ payer: "0xx", net: "n" }))).ok, `a restart reads the same 24 h window and holds the cap (${n})`);
  } finally { h.close(); }
}

// A run that does not settle gives its place back: a handler error (no
// settle), a refused verification.
{
  let valid = true;
  const h = await harness({ max: 1, declared: () => [KEY], verifyValid: () => valid });
  try {
    const f = await h.pay("/api/fail", { sponsored: true });
    ok(h.budget.state().held === 0 && h.budget.state().released === 1, `the uncharged run frees its place by the time its answer arrives, with no wait (${JSON.stringify(h.budget.state())})`);
    ok(f.status === 500 && h.calls.settle === 0 && await settled(h, 0) && h.budget.state().booked === 0 && h.budget.open(), `a handler error settles nothing and gives the place back (${f.status}; ${JSON.stringify(h.budget.state())})`);
    valid = false;
    const v = await h.pay("/api/uuid", { sponsored: true });
    ok(v.status === 402 && h.calls.settle === 0 && await settled(h, 0) && h.budget.state().booked === 0 && h.budget.state().admitted === 1, `a refused verification never takes a place (${v.status}; ${JSON.stringify(h.budget.state())})`);
    valid = true;
    const s = await h.pay("/api/uuid", { sponsored: true });
    ok(s.status === 200 && h.calls.settle === 1 && h.budget.state().booked === 1, "the place is there for the next payment, which settles and is booked");
  } finally { h.close(); }
}

// A copied declaration asks for nothing: served and settled, no place; a
// sponsored payment on the exact scheme is refused before verification; an
// unverified flood never holds a place; a buyer gone gives the place back at once.
{
  const h = await harness({ max: 1, declared: () => [KEY] });
  try {
    const c = await h.pay("/api/uuid", { copied: true });
    ok(c.status === 200 && h.calls.settle === 1 && h.budget.state().admitted === 0 && h.budget.state().booked === 0, `a payment carrying the copied declaration is served as any other, books nothing (${c.status}; ${JSON.stringify(h.budget.state())})`);
  } finally { h.close(); }
  const x = await harness({ max: 1, declared: () => [KEY], scheme: "exact" });
  try {
    const r = await x.pay("/api/uuid", { sponsored: true });
    ok(r.status === 402 && r.text.includes(B.UPTO_GAS_NOT_OFFERED) && x.calls.verify === 0 && x.budget.state().admitted === 0, `a sponsored payment on the exact scheme is refused before verification (${r.status})`);
    const plain = await x.pay("/api/uuid");
    ok(plain.status === 200 && x.calls.settle === 1, "control: an exact payment that asks for nothing is served");
  } finally { x.close(); }
  let valid = false;
  const f = await harness({ max: 2, declared: () => [KEY], verifyValid: () => valid });
  try {
    for (let i = 0; i < 6; i++) await f.pay("/api/uuid", { sponsored: true, from: "0x" + String(i).repeat(40) });
    ok(f.calls.verify === 6 && f.budget.state().admitted === 0 && f.budget.state().held === 0 && f.budget.open(), `six unverified sponsored payments hold no place (${JSON.stringify(f.budget.state())})`);
    valid = true;
    await f.pay("/api/slow", { sponsored: true, abortMs: 150 });
    const heldAfterLeaving = f.budget.state().held;
    const gone = await settled(f, 0);
    await waitUntil(() => f.budget.state().booked === 1, { deadlineMs: 5_000 });
    ok(f.calls.heldWhileRunning === 1 && heldAfterLeaving === 1 && gone && f.budget.state().booked === 1, `a verified payment holds its place while its handler runs; a buyer gone mid-run keeps it until the run ends, since its settle may still come, and that settle books it (${f.calls.heldWhileRunning}, ${heldAfterLeaving}; ${JSON.stringify(f.budget.state())})`);
    const s = await f.pay("/api/uuid", { sponsored: true });
    ok(s.status === 200 && f.budget.state().booked === 2, "control: the next verified sponsored payment settles and is booked");
  } finally { f.close(); }
}

// A place is booked only when its settle succeeded with a transaction: a
// settle that fails books nothing and gives the place back.
{
  let good = false;
  const h = await harness({ max: 1, declared: () => [KEY], settleOk: () => good });
  try {
    const f = await h.pay("/api/uuid", { sponsored: true });
    ok(f.status === 402 && h.calls.settle === 1 && await settled(h, 0) && h.budget.state().booked === 0 && h.budget.open(), `a failed settle books nothing and gives the place back (${f.status}; ${JSON.stringify(h.budget.state())})`);
    good = true;
    const s = await h.pay("/api/uuid", { sponsored: true });
    ok(s.status === 200 && h.budget.state().booked === 1, "control: the next sponsored payment settles and is booked");
  } finally { h.close(); }
  const lone = B.createUptoGasBudget({ max: () => 3, local: createMemoryLimits(), store: createMemoryLimits() });
  await B.uptoGasBookNote(lone)({ result: { success: true, transaction: "" }, paymentPayload: {} });
  ok(lone.state().booked === 0, "a success with no transaction books nothing");
}

// A settle recovered by an onSettleFailure hook skips afterSettle: every
// recovering path in payments.js calls settledByRecovery, which books the
// sponsored approval as afterSettle would have.
{
  const { settledByRecovery } = await import("../src/payments.js");
  const r = await harness({ max: 10, declared: () => [KEY], settleOk: () => false, recover: (ctx, result) => settledByRecovery(ctx, result) });
  try {
    const a = await r.pay("/api/uuid", { sponsored: true, from: "0x" + "7b".repeat(20) });
    await waitUntil(() => r.budget.state().booked === 1, { deadlineMs: 3_000 });
    ok(a.status === 200 && r.calls.recovered === 1 && r.budget.state().booked === 1 && r.budget.state().held === 0, `a recovered sponsored settle is booked once (${a.status}; ${JSON.stringify(r.budget.state())})`);
    const plain = await r.pay("/api/uuid", { from: "0x" + "7c".repeat(20) });
    ok(plain.status === 200 && r.budget.state().booked === 1, "control: a recovered settle of a payment that asked for nothing books nothing");
  } finally { r.close(); }
  // Control: the same recovery that calls nothing leaves the place unbooked
  // (the afterSettle hook never ran), which is why each path calls it.
  const n = await harness({ max: 10, declared: () => [KEY], settleOk: () => false, recover: () => undefined });
  try {
    const a = await n.pay("/api/uuid", { sponsored: true, from: "0x" + "7d".repeat(20) });
    await settled(n, 0);
    ok(a.status === 200 && n.budget.state().booked === 0, `control: without the call a recovered settle books nothing (${JSON.stringify(n.budget.state())})`);
  } finally { n.close(); }
  // Every recovering return in payments.js is preceded by settledByRecovery.
  const src = readFileSync(new URL("../src/payments.js", import.meta.url), "utf8");
  const returns = [...src.matchAll(/return \{ recovered: true, result(?:: r\.result)? \};/g)];
  const unbooked = returns.filter((m) => !/settledByRecovery\(ctx, (?:r\.result|result)\);[^]{0,600}$/.test(src.slice(Math.max(0, m.index - 600), m.index)));
  ok(returns.length >= 4 && unbooked.length === 0, `every recovered settle in payments.js calls settledByRecovery (${returns.length} paths; missing ${unbooked.length})`);
  ok([...src.matchAll(/releaseCoverOnSettled\(ctx, (?:r\.)?result\);/g)].length === 1, "no recovered path calls the cover release alone (its one call is inside settledByRecovery)");
}

// One place in flight per payer (never per network); a day share for each.
{
  const h = await harness({ max: 10, declared: () => [KEY], perNetworkDaily: 10 });
  try {
    const A = "0x" + "a1".repeat(20), Bw = "0x" + "b2".repeat(20);
    const slow = h.pay("/api/slow", { sponsored: true, from: A });
    await waitUntil(() => h.budget.state().held === 1, { deadlineMs: 5_000 });
    const same = await h.pay("/api/uuid", { sponsored: true, from: A });
    const other = await h.pay("/api/uuid", { sponsored: true, from: Bw });
    ok(same.text.includes("one runs at a time") && same.text.includes("approve Permit2"), "the in-flight refusal's body says why and how to pay with no sponsorship");
    ok(same.status === 402 && same.text.includes(B.UPTO_GAS_ONE_AT_A_TIME), `while one sponsored run is in flight, the same payer is refused, uncharged (${same.status})`);
    ok(other.status === 200, `another wallet on the same client network is sponsored meanwhile: one wallet's run never holds its neighbors' place (${other.status})`);
    const plain = await h.pay("/api/uuid", { from: Bw });
    ok(plain.status === 200, "control: a payment from that network that asks for no sponsorship is served meanwhile");
    await slow;
    await settled(h, 0);
    const after = await h.pay("/api/uuid", { sponsored: true, from: A });
    ok(after.status === 200 && h.budget.state().booked === 3, `once the run ends the same payer is admitted and booked (${after.status}; ${JSON.stringify(h.budget.state())})`);
  } finally { h.close(); }
  const d = await harness({ max: 10, declared: () => [KEY], perPayerDaily: 1, perNetworkDaily: 10 });
  try {
    const A = "0x" + "c3".repeat(20), Bw = "0x" + "d4".repeat(20);
    const a1 = await d.pay("/api/uuid", { sponsored: true, from: A });
    const a2 = await d.pay("/api/uuid", { sponsored: true, from: A });
    const b1 = await d.pay("/api/uuid", { sponsored: true, from: Bw });
    ok(a1.status === 200 && a2.status === 402 && a2.text.includes(B.UPTO_GAS_USED_TODAY) && b1.status === 200, `a payer past its day share is refused; another payer is admitted (${a1.status}, ${a2.status}, ${b1.status})`);
    const a3 = await d.pay("/api/uuid", { from: A });
    ok(a3.status === 200, "control: that payer paying with no sponsorship (its approval in place) is served");
    ok(a2.text.includes("takes its own sponsored approval when its Permit2 allowance is short") && a2.text.includes("move up to that payment's amount") && a2.text.includes("approve Permit2") && a2.text.includes("exact scheme") && !/unlimited|no limit/.test(a2.text), "the day-share refusal says each call takes its own sponsored approval for that payment's amount, and how to approve once or pay with exact");
    ok(Object.values(B.UPTO_GAS_MESSAGES).every((t) => !/unlimited|no limit|every later/.test(t)), "no refusal says a sponsored approval is unlimited or serves later calls");
  } finally { d.close(); }
  // A sponsored permit covers one payment (the payment contract takes a
  // permit only for that payment's amount, mcp/test-upto-permit.js), so a
  // wallet that has not approved Permit2 itself asks on every call: under the
  // default per-payer share each call is admitted and booked. Once the wallet
  // approves Permit2 itself, its calls carry no extension and take no place.
  const m = await harness({ max: 10, declared: () => [KEY] });
  try {
    const W = "0x" + "9e".repeat(20);
    const first = await m.pay("/api/uuid", { sponsored: true, from: W });
    const second = await m.pay("/api/uuid", { sponsored: true, from: W });
    const third = await m.pay("/api/uuid", { sponsored: true, from: W });
    ok(first.status === 200 && second.status === 200 && third.status === 200 && m.budget.state().booked === 3 && m.calls.settledBodies.every((b) => b.extensions?.[KEY]), `a wallet that has not approved Permit2 is sponsored on its first, second and third calls, each booked (${first.status}, ${second.status}, ${third.status}; ${JSON.stringify(m.budget.state())})`);
    const own = await m.pay("/api/uuid", { from: W });
    ok(own.status === 200 && m.budget.state().booked === 3 && !m.calls.settledBodies.at(-1)?.extensions, `control: after it approves Permit2 itself its call carries no extension and takes no place (${own.status})`);
  } finally { m.close(); }
  const n = await harness({ max: 10, declared: () => [KEY], perNetworkDaily: 2 });
  try {
    const r = [];
    for (const w of ["e5", "f6", "a7"]) r.push(await n.pay("/api/uuid", { sponsored: true, from: "0x" + w.repeat(20) }));
    ok(r[0].status === 200 && r[1].status === 200 && r[2].status === 402 && r[2].text.includes(B.UPTO_GAS_USED_TODAY), `a client network past its day share is refused (${r.map((x) => x.status)})`);
  } finally { n.close(); }
  // The defaults: 500 a day, 20 a payer; a network's share is a twenty-fifth
  // of the cap (20 of 500, at least 1), and a fifth of the pool (100) waits
  // for networks with no approval today.
  ok(B.UPTO_GAS_SPONSOR_DEFAULTS.dailyMax === 500 && B.UPTO_GAS_SPONSOR_DEFAULTS.perPayerDaily === 20 && B.uptoGasNetworkDaily(B.UPTO_GAS_SPONSOR_DEFAULTS.dailyMax) === 20 && B.uptoGasReserve(B.UPTO_GAS_SPONSOR_DEFAULTS.dailyMax) === 100, "the default caps: 500 a day, 20 a payer, 20 a network, 100 kept in reserve");
  ok(B.uptoGasNetworkDaily(50) === 2 && B.uptoGasNetworkDaily(10) === 1 && B.uptoGasReserve(50) === 10 && B.uptoGasReserve(1) === 1, "the network share and the reserve derive from the cap");
  {
    const v = B.createUptoGasBudget({ max: () => 50, local: createMemoryLimits(), store: createMemoryLimits() });
    let booked = 0, usedToday = 0;
    // five networks, five wallets each, two sponsored payments a wallet
    for (let net = 0; net < 5; net++) for (let w = 0; w < 5; w++) for (let k = 0; k < 2; k++) {
      const pl = v.place({ payer: `0x${net}${w}`, net: `n${net}` });
      const a = await v.admit(pl);
      if (a.ok) { await v.book(pl); booked++; } else if (a.reason === B.UPTO_GAS_USED_TODAY) usedToday++;
    }
    ok(booked === 10 && usedToday === 40 && v.open(), `five networks book ten of the fifty, the rest refused as their share (${booked} booked, ${usedToday} refused); the pool stays open`);
    // many networks: each books its share until only the reserve is left, which new networks take
    let more = 0;
    for (let net = 5; net < 40; net++) for (let k = 0; k < 2; k++) { const pl = v.place({ payer: `0xm${net}${k}`, net: `n${net}` }); const a = await v.admit(pl); if (a.ok) { await v.book(pl); more++; } }
    const st = v.state();
    ok(st.booked === 50 && !v.open(), `networks with an approval today stop at the reserve; new networks take it (${st.booked} booked)`);
    const fresh = B.createUptoGasBudget({ max: () => 50, local: createMemoryLimits(), store: createMemoryLimits() });
    for (let i = 0; i < 40; i++) { const pl = fresh.place({ payer: `0xx${i}`, net: `x${Math.floor(i / 2)}` }); await fresh.admit(pl); await fresh.book(pl); }
    const again = await fresh.admit(fresh.place({ payer: "0xnew1", net: "x0" }));
    const newNet = await fresh.admit(fresh.place({ payer: "0xnew2", net: "y0" }));
    ok(again.reason === B.UPTO_GAS_USED_TODAY && newNet.ok, `with forty booked, a network that booked today is refused and a new network is admitted from the reserve (${again.reason}, ${newNet.ok})`);
  }
  // The budget alone: networks and payers are kept apart.
  const u = B.createUptoGasBudget({ max: () => 10, local: createMemoryLimits(), store: createMemoryLimits(), perNetworkDaily: 5, reserve: 0 });
  const p1 = u.place({ payer: "0xAA", net: "n1" });
  const u1 = await u.admit(p1);
  const u2 = await u.admit(u.place({ payer: "0xaa", net: "n2" }));
  const u3 = await u.admit(u.place({ payer: "0xbb", net: "n1" }));
  const u4 = await u.admit(u.place({ payer: "0xcc", net: "n2" }));
  ok(u1.ok && u2.reason === B.UPTO_GAS_ONE_AT_A_TIME && u3.ok && u4.ok, "one place in flight per payer (case folded on EVM); another payer on the same network is admitted inside the network's share");
  // A run that ends uncharged frees its place at once: the payer is admitted again.
  u.end(p1);
  ok((await u.admit(u.place({ payer: "0xaa", net: "n1" }))).ok, "a place given back lets the same payer in at once");
  // A place with no verified payer or no client network is refused at admission, never later.
  const noNet = await u.admit(u.place({ payer: "0xdd", net: null }));
  const noPayer = await u.admit(u.place({ payer: null, net: "n3" }));
  ok(noNet.reason === B.UPTO_GAS_CHECK_FAILED && noPayer.reason === B.UPTO_GAS_CHECK_FAILED && u.state().refusedUnplaced === 2, "a place with no client network or no payer is refused at admission");
  {
    const lone = B.createUptoGasBudget({ max: () => 10, local: createMemoryLimits(), store: createMemoryLimits() });
    const refused = await B.uptoGasPlaceCheck({ budget: lone, responseOnce: RE.responseOnce })({ result: { isValid: true, payer: SIGNED_2612.from }, paymentPayload: { extensions: { [KEY]: { info: SIGNED_2612 } } }, requirements: { scheme: "upto" } });
    ok(refused?.abort && refused.reason === B.UPTO_GAS_CHECK_FAILED && lone.state().held === 0, "a sponsored payment with no request to follow is refused at admission, holding nothing");
  }
  const nets = new Set(["2001:db8:1:1::1", "2001:db8:1:2::9", "2001:db8:2::1"].map((ip) => B.clientNetworkOf({ ip })));
  ok(nets.size === 2 && B.clientNetworkOf({ ip: "203.0.113.5" }) === B.clientNetworkOf({ ip: "203.0.113.77" }) && B.clientNetworkOf({ ip: "203.0.113.5" }) !== B.clientNetworkOf({ ip: "203.0.114.5" }), "the client network folds IPv6 to /48 and IPv4 to /24");
}

// A spent pool never stops a wallet from paying: the 402 still offers upto,
// says how to approve Permit2, and a wallet with its allowance is served.
{
  const h = await harness({ max: 1, declared: () => [KEY] });
  try {
    const a = await h.pay("/api/uuid", { sponsored: true, from: "0x" + "11".repeat(20) });
    const r = await h.pay("/api/uuid", { sponsored: true, from: "0x" + "22".repeat(20) });
    ok(a.status === 200 && r.status === 402 && /"scheme":"upto"/.test(r.text), `a spent pool answers a 402 that still lists the upto accept (${a.status}, ${r.status})`);
    ok(r.text.includes("approve Permit2") && r.text.includes("rebuild-payment"), `and its body says how to pay without sponsorship (${r.text.slice(0, 160)})`);
    const p = await h.pay("/api/uuid", { from: "0x" + "22".repeat(20) });
    ok(p.status === 200 && h.calls.settle === 2, `a wallet that pays upto with its own allowance is served while the pool is spent (${p.status})`);
  } finally { h.close(); }
  ok(B.APPROVE_PERMIT2_HOW.includes("0x000000000022D473030F116dDEE9F6B43aC78BA3") && /approve/.test(B.APPROVE_PERMIT2_HOW), "the approval words name Permit2's address and the approve step");
}

// Runs in flight hold their places, and a payment that finds them held waits
// for one, handed on in turn: runs that end uncharged (slow 422s, nothing
// settled) keep no waiting wallet out, on their network or off it.
{
  // (a) two wallets on one /24 run uncharged 422s back to back; other wallets
  // on that /24 are sponsored meanwhile, up to the network's BOOKED share.
  const h = await harness({ max: 50, declared: () => [KEY], perNetworkDaily: 2, reserve: 10 });
  try {
    let stop = false;
    const loop = async (from, ip) => { const out = []; while (!stop) out.push(await h.pay("/api/slow-fail?ms=300", { sponsored: true, from, ip })); return out; };
    const l1 = loop("0x" + "a1".repeat(20), "198.51.100.10"), l2 = loop("0x" + "a2".repeat(20), "198.51.100.11");
    await waitUntil(() => h.budget.state().held === 2, { deadlineMs: 5_000 });
    const v = [];
    for (let i = 0; i < 3; i++) v.push(await h.pay("/api/uuid", { sponsored: true, from: "0x" + (0xb0 + i).toString(16).repeat(20), ip: `198.51.100.${50 + i}` }));
    stop = true;
    const runs = [...(await l1), ...(await l2)];
    ok(runs.length >= 2 && runs.every((r) => r.status === 422 || r.text.includes(B.UPTO_GAS_USED_TODAY)) && h.budget.state().booked === 2, `uncharged runs settle and book nothing (${runs.length} runs; booked ${h.budget.state().booked})`);
    ok(v[0].status === 200 && v[1].status === 200 && h.budget.state().waited >= 2, `two other wallets on the same /24 wait and are sponsored in turn while two wallets there hold uncharged runs back to back (${v[0].status}, ${v[1].status}; waited ${h.budget.state().waited})`);
    ok(v[2].status === 402 && v[2].text.includes(B.UPTO_GAS_USED_TODAY), `control: the /24's booked share still holds the third (${v[2].status})`);
  } finally { h.close(); }
  // (b) many wallets on many /48s each hold one slow uncharged run at once:
  // the pool stays open and a fresh wallet on a fresh /48 is sponsored.
  const p = await harness({ max: 6, declared: () => [KEY], perNetworkDaily: 2, reserve: 1 });
  try {
    const held = [];
    for (let i = 0; i < 10; i++) held.push(p.pay("/api/slow-fail?ms=900", { sponsored: true, from: "0x" + (0x10 + i).toString(16).repeat(20), ip: `2001:db8:${(0x100 + i).toString(16)}::1` }));
    await waitUntil(() => p.budget.state().held === 6 && p.budget.state().waiting === 4, { deadlineMs: 5_000 });
    const openDuring = p.budget.open();
    const probe = await p.pay("/api/uuid", { sponsored: true, from: "0x" + "fe".repeat(20), ip: "2001:db8:ffff::1" });
    const done = await Promise.all(held);
    ok(openDuring && probe.status === 200, `ten uncharged runs fill the pool's six places and four wait; a fresh wallet waits too and is sponsored once a run ends (${openDuring}, ${probe.status})`);
    ok(done.every((r) => r.status === 422) && p.budget.state().booked === 1 && p.calls.settle === 1, `the ten runs settled nothing and booked nothing (${p.budget.state().booked} booked, ${p.calls.settle} settles)`);
  } finally { p.close(); }
}

// Admission counts runs in flight, and a place admitted is never refused at
// the settle: a burst of concurrent sponsored payments never passes the
// pool, every run the handler served is settled, and a payment that finds no
// place left runs nothing. Controls: the admitted ones are booked, and a
// payment that asks for nothing is served.
{
  const h = await harness({ max: 3, declared: () => [KEY], settleMs: 150 });
  try {
    const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => h.pay("/api/uuid", { sponsored: true, from: "0x" + (0x40 + i).toString(16).repeat(20) })));
    const paid = burst.filter((r) => r.status === 200).length;
    const refused = burst.filter((r) => r.status === 402 && r.text.includes(B.UPTO_GAS_SPENT.replace(/_/g, "-")));
    ok(h.calls.handler === 3 && paid === 3 && refused.length === 5, `eight concurrent sponsored payments: three admitted and served, five refused before the handler (${h.calls.handler} handler runs, ${paid} paid, ${refused.length} refused)`);
    ok(h.calls.settle === 3 && h.calls.settledBodies.every((b) => b.extensions?.[KEY]) && h.budget.state().booked === 3, `every served run is settled and booked; the pool is never passed (${h.calls.settle} settles, ${h.budget.state().booked} booked)`);
    ok(refused.every((r) => r.text.includes("approve Permit2") && r.text.includes("rebuild-payment")), "a refusal says how to approve Permit2");
    ok(typeof B.uptoGasSettleTake === "undefined", "there is no settle-time take: nothing aborts an admitted run's settle for the budget");
    const plain = await h.pay("/api/uuid", { from: "0x" + "4f".repeat(20) });
    ok(plain.status === 200 && h.calls.settle === 4 && h.budget.state().booked === 3, `control: a payment that asks for nothing is served with the pool spent (${plain.status})`);
  } finally { h.close(); }
  // The budget alone: in-flight places count at admission; a waiter takes a freed place.
  const u = B.createUptoGasBudget({ max: () => 2, local: createMemoryLimits(), store: createMemoryLimits(), perNetworkDaily: 2, reserve: 0, waitMs: 200 });
  const places = Array.from({ length: 4 }, (_, i) => u.place({ payer: `0xr${i}`, net: "n1" }));
  const verdicts = places.map((pl) => u.admit(pl));
  await waitUntil(() => u.state().held === 2 && u.state().waiting === 2, { deadlineMs: 2_000 });
  ok(u.state().held === 2 && u.state().waiting === 2, `two places held, the next two wait (${JSON.stringify(u.state())})`);
  u.end(places[0]);
  ok(places[2].state === "running" && u.state().held === 2, "a place given back goes to the first waiter at once");
  await u.book(places[1]);
  await u.book(places[2]);
  const rest = await Promise.all(verdicts);
  ok(rest[3].ok === false && rest[3].reason === B.UPTO_GAS_USED_TODAY && u.state().booked === 2, `once the network's share is booked the last waiter is refused (${rest[3].reason})`);
  const late = B.createUptoGasBudget({ max: () => 5, local: createMemoryLimits(), store: createMemoryLimits(), perNetworkDaily: 1, reserve: 0, waitMs: 60 });
  const holder = late.place({ payer: "0xh", net: "n9" });
  await late.admit(holder);
  const w = await late.admit(late.place({ payer: "0xw", net: "n9" }));
  ok(!w.ok && w.reason === B.UPTO_GAS_FULL_NOW && /held by calls in flight/.test(B.UPTO_GAS_MESSAGES.fullNow), `a wait that finds no freed place ends in a busy refusal, uncharged (${w.reason})`);
}

// One provider block (an IPv6 /32, an IPv4 /16) holds at most a tenth of the
// pool with runs in flight, however many /48s or /24s and wallets inside it
// it uses: 50 throwaway wallets on 30 /48s (or 30 /24s) each holding an
// uncharged run longer than the wait no longer keep a fresh wallet from
// another block out; it is admitted at once, inside the wait. Control: a
// caller from the block those runs hold is the one kept waiting, refused
// sponsorship only (uncharged), and a payment that asks for nothing is served.
{
  const WAIT = 700;
  for (const [label, attackerIp, freshIp, sameBlockIp] of [
    ["IPv6", (i, j) => `2001:db8:${(0x100 + i).toString(16)}::${j + 1}`, "2001:db9:1::1", "2001:db8:ffff::1"],
    ["IPv4", (i, j) => `198.18.${i}.${j + 1}`, "203.0.113.9", "198.18.200.1"],
  ]) {
    const h = await harness({ max: 50, declared: () => [KEY], perNetworkDaily: 2, reserve: 10, waitMs: WAIT });
    try {
      // As the proof that found it: 40 wallets on 20 networks (two each), then
      // 10 on 10 fresh networks (the reserve's places), which without the
      // block's bound hold all 50 places at once.
      const runs = [];
      let n = 0;
      const run = (i, j) => runs.push(h.pay(`/api/slow-fail?ms=${WAIT * 4}`, { sponsored: true, from: "0x" + (0x1000 + n++).toString(16).padStart(40, "0"), ip: attackerIp(i, j) }));
      for (let i = 0; i < 20; i++) for (let j = 0; j < 2; j++) run(i, j);
      await waitUntil(() => h.budget.state().held + h.budget.state().waiting + h.budget.state().refusedFull >= 40, { deadlineMs: 5_000 });
      for (let i = 20; i < 30; i++) run(i, 0);
      await waitUntil(() => h.budget.state().held + h.budget.state().waiting + h.budget.state().refusedFull >= 50, { deadlineMs: 5_000 });
      const held = h.budget.state().held;
      ok(held === B.uptoGasBlockHeld(50) && held === 5, `${label}: 50 wallets on 30 networks of one block hold ${held} places, the block's bound (${JSON.stringify(h.budget.state())})`);
      const t0 = Date.now();
      const fresh = await h.pay("/api/uuid", { sponsored: true, from: "0x" + "fe".repeat(20), ip: freshIp });
      const took = Date.now() - t0;
      ok(fresh.status === 200 && took < WAIT, `${label}: a fresh wallet from another block is sponsored at once while those runs hold (${fresh.status} in ${took} ms, wait ${WAIT} ms)`);
      const same = await h.pay("/api/uuid", { sponsored: true, from: "0x" + "fd".repeat(20), ip: sameBlockIp });
      ok(same.status === 402 && same.text.includes(B.UPTO_GAS_FULL_NOW.replace(/_/g, "-")) && same.text.includes("approve Permit2"), `${label}: control: a wallet from the held block waits and is refused sponsorship only, uncharged (${same.status})`);
      const plain = await h.pay("/api/uuid", { from: "0x" + "fc".repeat(20), ip: sameBlockIp });
      ok(plain.status === 200, `${label}: control: a payment from that block that asks for nothing is served (${plain.status})`);
      const done = await Promise.all(runs);
      ok(done.every((r) => r.status === 422 || r.status === 402), `${label}: the 50 runs end uncharged (${done.filter((r) => r.status === 422).length} ran, the rest refused sponsorship)`);
      ok(h.budget.state().booked === 1 && h.budget.state().held === 0, `${label}: only the fresh wallet's approval is booked (${h.budget.state().booked})`);
    } finally { h.close(); }
  }
  // The budget alone: a freed place goes first to the waiter whose block holds the fewest.
  const u = B.createUptoGasBudget({ max: () => 10, local: createMemoryLimits(), store: createMemoryLimits(), perNetworkDaily: 2, perBlockHeld: 2, reserve: 0, waitMs: 500 });
  const a1 = u.place({ payer: "0xa1", net: "a/48-1", block: "a/32" }), a2 = u.place({ payer: "0xa2", net: "a/48-2", block: "a/32" });
  ok((await u.admit(a1)).ok && (await u.admit(a2)).ok, "two runs from one block are admitted");
  const a3 = u.place({ payer: "0xa3", net: "a/48-3", block: "a/32" });
  const v3 = u.admit(a3);
  await waitUntil(() => a3.state === "waiting", { deadlineMs: 2_000 });
  ok(a3.state === "waiting" && u.state().held === 2, "a third from the same block, on a network of its own, waits");
  const b1 = u.place({ payer: "0xb1", net: "b/48-1", block: "b/32" });
  ok((await u.admit(b1)).ok && u.state().held === 3, "a run from another block is admitted at once");
  u.end(a1);
  ok((await v3).ok && a3.state === "running", "a place the block gives back goes to its waiter");
  ok(u.place({ payer: "0xc", net: "n" }).block === "n", "a place with no block given is its own network's block");
  const { providerBlockKey, wideNetworkKey } = await import("../src/rate-limit.js");
  ok(providerBlockKey("2001:db8:1234:5678::9") === "2001:db8::/32" && providerBlockKey("198.51.100.7") === "198.51.0.0/16" && providerBlockKey("::ffff:198.51.100.7") === "198.51.0.0/16" && wideNetworkKey("2001:db8:1234:5678::9") === "2001:db8:1234::/48",
    "providerBlockKey: an IPv6 address by its /32, an IPv4 address by its /16 (mapped included), wider than the network key");
}

// A sponsored settle the facilitator answered settlement_pending names no
// transaction, is booked by the facilitator's own record and reconciled later
// (src/circle-pending.js), and may read landed there: its approval's gas is
// booked at the failure, as payments.js judges it (settleMayStillLand).
// Control: a failure that names nothing and is not pending gives its place back.
{
  const LS = await import("../src/late-settlements.js");
  for (const [reason, want] of [["settlement_pending", 1], ["transaction_failed", 0]]) {
    const h = await harness({ max: 5, declared: () => [KEY], settleOk: () => false, settleFailure: reason, mayHaveLanded: LS.settleMayStillLand });
    try {
      const r = await h.pay("/api/uuid", { sponsored: true, from: "0x" + "5a".repeat(20), ip: "192.0.2.10" });
      await waitUntil(() => h.budget.state().held === 0, { deadlineMs: 3_000 });
      ok(r.status === 402 && h.calls.settle === 1 && h.budget.state().booked === want && h.budget.state().held === 0,
        `a sponsored settle that failed ${reason}: ${want ? "booked, since it may still land" : "given back"} (${r.status}; ${JSON.stringify({ booked: h.budget.state().booked, released: h.budget.state().released })})`);
    } finally { h.close(); }
  }
  ok(LS.settleMayStillLand({ error: { errorReason: "settlement_pending", transaction: "" }, requirements: { network: "eip155:5042", scheme: "upto" } }) === true
    && LS.settleMayStillLand({ error: { errorReason: "invalid_signature", transaction: "" }, requirements: { network: "eip155:5042", scheme: "upto" } }) === false
    && LS.settleMayStillLand({ error: { errorReason: "transaction_failed", transaction: "0x" + "ab".repeat(32) }, requirements: { network: "eip155:8453", scheme: "upto" } }) === true,
    "settleMayStillLand: a pending answer or a named transaction may land; a refusal naming nothing does not");
}

// Zero sponsors nothing, and a place is never booked twice.
{
  const z = B.createUptoGasBudget({ max: () => 0, local: createMemoryLimits(), store: createMemoryLimits() });
  ok(!z.open() && (await z.admit(z.place({ payer: "0xa", net: "n" }))).reason === B.UPTO_GAS_SPENT, "a cap of 0 sponsors nothing");
  const one = B.createUptoGasBudget({ max: () => 3, local: createMemoryLimits(), store: createMemoryLimits() });
  const p1 = one.place({ payer: "0xp1", net: "n" });
  await one.admit(p1);
  ok(!(await one.admit(p1)).ok && one.state().held === 1, "the same place admitted twice holds one place");
  ok(await one.book(p1) && !(await one.book(p1)) && one.state().booked === 1, "a place is booked once");
  const p2 = one.place({ payer: "0xp2", net: "n" });
  await one.admit(p2);
  one.end(p2);
  ok(one.state().held === 0, "a run that ended gives its place back at once");
  ok(await one.book(p2) && !(await one.book(p2)) && one.state().booked === 2, "and a settle recovered for it later is booked, once");
  // A shared store that cannot answer: this process's copy keeps the count.
  const broken = { windowRead: async () => ({ ok: false }), windowAdd: async () => { throw new Error("down"); } };
  const local = createMemoryLimits();
  const two = B.createUptoGasBudget({ max: () => 1, store: broken, local });
  const q1 = two.place({ payer: "0xq1", net: "n" });
  await two.admit(q1);
  await two.book(q1);
  const three = B.createUptoGasBudget({ max: () => 1, store: broken, local });
  ok((await three.readBooked()) === 1 && !(await three.admit(three.place({ payer: "0xq2", net: "m" }))).ok, "a shared store that cannot answer: the process's own window holds the cap");
  // A settle failure that may still land books the place; one that cannot gives it back.
  const f = B.createUptoGasBudget({ max: () => 5, local: createMemoryLimits(), store: createMemoryLimits() });
  const reqA = {}, reqB = {};
  reqA.__uptoGasPlace = f.place({ payer: "0xfa", net: "n" }); reqB.__uptoGasPlace = f.place({ payer: "0xfb", net: "n2" });
  await f.admit(reqA.__uptoGasPlace); await f.admit(reqB.__uptoGasPlace);
  const ctxOf = (req, landed) => ({ landed, transportContext: { request: { adapter: { req } } } });
  const hook = B.uptoGasSettleFailed({ budget: f, mayHaveLanded: (ctx) => ctx.landed });
  await hook(ctxOf(reqA, true)); await hook(ctxOf(reqB, false));
  ok(f.state().booked === 1 && f.state().held === 0 && f.state().released === 1, `an unrecovered failure that may land is booked; one that cannot is given back (${JSON.stringify(f.state())})`);
}

// The 402s stop declaring the key while the day is spent, and declare it
// again when the budget has room.
{
  let open = true;
  const ext = { [KEY]: { info: { description: "x", version: "1" } } };
  const decl = S.gasSponsoringDeclarations([KEY]);
  const ref = S.createGasSponsoringRefresher({ bootKeys: [KEY], uptoCaip2: [BASE_NET], declarations: decl, routeExtensions: [ext], readSupported: async () => [], log: () => {}, open: () => open });
  open = false; ref.sync();
  ok(!(KEY in ext) && ref.declared().length === 0 && ref.live().join() === KEY, "a spent day withdraws the key from every declaring route (the settler still lists it)");
  open = true; ref.sync();
  ok(ext[KEY]?.info?.version === decl[KEY].info.version && ref.declared().join() === KEY, "room again: the key is declared again");
}

// src/payments.js wires the check before verification, the booking after a
// successful settle, and the budget's word into the refresher.
{
  const src = readFileSync(new URL("../src/payments.js", import.meta.url), "utf8");
  const verifyAt = src.indexOf("server.onBeforeVerify(refusingHook(HOOK_NAMES.uptoGasBudget, uptoGasVerifyCheck(");
  const bookAt = src.indexOf("server.onAfterSettle(passingHook(HOOK_NAMES.uptoGasBook, uptoGasBookNote(uptoGasBudget)));");
  const placeAt = src.indexOf("server.onAfterVerify(refusingHook(HOOK_NAMES.uptoGasPlace, uptoGasPlaceCheck({ budget: uptoGasBudget, responseOnce, remember: uptoGasRemember }), UPTO_GAS_CHECK_REFUSAL));");
  ok(verifyAt > 0 && /declared: uptoGasDeclaredNow, remember: uptoGasRemember \}\), UPTO_GAS_CHECK_REFUSAL\)\);/.test(src.slice(verifyAt, verifyAt + 200)), "payments.js refuses before verification with the cheap check, on the keys declared now, a throw refusing");
  ok(placeAt > verifyAt, "payments.js judges the payment after verification, a throw refusing");
  const cancelAt = src.indexOf("server.onVerifiedPaymentCanceled(passingHook(HOOK_NAMES.uptoGasEnd, uptoGasRunCanceled(uptoGasBudget)));");
  const lateAt = src.indexOf("registerLateSettleHook(server, lateSettleBook);");
  const failAt = src.indexOf("server.onSettleFailure(passingHook(HOOK_NAMES.uptoGasEnd, uptoGasSettleFailed({ budget: uptoGasBudget, mayHaveLanded: settleMayStillLand })));");
  ok(cancelAt > placeAt && !/onBeforeSettle\([^\n]*uptoGas/.test(src), "payments.js gives a canceled run's place back and registers no settle-time budget hook");
  ok(lateAt > 0 && failAt > lateAt, "payments.js reads an unrecovered settle failure after every recovering hook (after the late-settlement hook), with settleMayStillLand");
  const placeCheck = readFileSync(new URL("../src/upto-gas-budget.js", import.meta.url), "utf8");
  ok(/budget\.place\(\{ payer: ctx\.result\.payer \|\| null, net: clientNetworkOf\(req\), block: clientBlockOf\(req\) \}\)/.test(placeCheck) && !/req\.ip\b[^\n]*budget\.place/.test(placeCheck),
    "admission keys a place on the limiter key's network and provider block, never on the raw address");
  ok(bookAt > 0 && !src.includes("onBeforeSettle(passingHook(HOOK_NAMES.uptoGasBook"), "payments.js books after a settle, never when the settle is only asked for");
  ok(/routeExtensions: uptoGasRouteExtensions, open: \(\) => uptoGasBudget\.open\(\)/.test(src) && /uptoGasDeclaredNow = \(\) => \(uptoGasBudget\.open\(\) \? uptoGasLive\(\) : \[\]\)/.test(src), "the declaration follows the budget's word");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
