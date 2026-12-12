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
//   - declared, a verified one takes a place in the day after verification
//     (an unverified one never holds a place), keyed to its verified payer,
//     booked when its settle is asked for, given back at once when the
//     request ends without one (a handler error, a buyer gone);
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

async function harness({ max, declared, store = createMemoryLimits(), verifyValid = () => true, scheme = "upto", settleOk = () => true, perPayerDaily, perNetworkDaily = 1000, reserve = 0, recover = null }) {
  const calls = { verify: 0, settle: 0, handler: 0, settledBodies: [] };
  const fac = {
    async getSupported() { return { kinds: [{ x402Version: 2, scheme: "exact", network: BASE_NET }, { x402Version: 2, scheme: "upto", network: BASE_NET }], extensions: [KEY], signers: {} }; },
    async verify(p) { calls.verify++; return verifyValid() ? { isValid: true, payer: p?.payload?.authorization?.from } : { isValid: false, invalidReason: "invalid_signature" }; },
    async settle(p, r) { calls.settle++; calls.settledBodies.push(p); return settleOk() ? { success: true, transaction: "0x" + "5e".repeat(32), network: r.network, payer: p?.payload?.authorization?.from } : { success: false, errorReason: "transaction_failed", transaction: "", network: r.network }; },
  };
  const budget = B.createUptoGasBudget({ max: () => max, store, local: createMemoryLimits(), ...(perPayerDaily ? { perPayerDaily } : {}), ...(perNetworkDaily !== null ? { perNetworkDaily } : {}), ...(reserve !== null ? { reserve } : {}) });
  const server = new x402ResourceServer(fac).register(BASE_NET, new ExactEvmScheme()).register(BASE_NET, new UptoEvmScheme());
  // As src/payments.js registers them: the cheap check before verification,
  // the place after it, the booking once the settle succeeded.
  server.onBeforeVerify(refusingHook(HOOK_NAMES.uptoGasBudget, B.uptoGasVerifyCheck({ budget, declared: () => (budget.open() ? declared() : []), remember: VH.rememberHint }), B.UPTO_GAS_CHECK_REFUSAL));
  server.onAfterVerify(refusingHook(HOOK_NAMES.uptoGasPlace, B.uptoGasPlaceCheck({ budget, responseOnce: RE.responseOnce, remember: VH.rememberHint }), B.UPTO_GAS_CHECK_REFUSAL));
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
  const accepts = [{ scheme, network: BASE_NET, payTo: PAYTO, price: { amount: "1000", asset: USDC_BASE, extra: { name: "USD Coin", version: "2" } }, maxTimeoutSeconds: 300 }];
  const routes = { "GET /api/uuid": { accepts, description: "uuid" }, "GET /api/fail": { accepts, description: "fails" }, "GET /api/slow": { accepts, description: "slow" } };
  const http = new x402HTTPResourceServer(server, routes);
  await http.initialize();
  const app = express();
  app.use(VH.verifyHintMiddleware());
  app.use(paymentMiddlewareFromHTTPServer(http, undefined, undefined, false));
  app.get("/api/uuid", (_req, res) => { calls.handler++; res.json({ uuid: randomUUID() }); });
  app.get("/api/fail", (_req, res) => { calls.handler++; res.status(500).json({ error: "upstream" }); });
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
    const r = await fetch(`${base}${path}`, { headers: { "payment-signature": Buffer.from(JSON.stringify(p)).toString("base64") } });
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
    ok(n === 2 && !again.open() && !(await again.admit("x")).ok, `a restart reads the same 24 h window and holds the cap (${n})`);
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
    const gone = await settled(f, 0);
    ok(f.calls.heldWhileRunning === 1 && gone && f.budget.open(), `a verified payment holds its place while its handler runs and gives it back at once when its buyer leaves (${f.calls.heldWhileRunning}; ${JSON.stringify(f.budget.state())})`);
    const s = await f.pay("/api/uuid", { sponsored: true });
    ok(s.status === 200 && f.budget.state().booked === 1, "control: the next verified sponsored payment settles and is booked");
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
    ok(a2.text.includes("unlimited Permit2 allowance") && a2.text.includes("approve Permit2") && a2.text.includes("exact scheme"), "the day-share refusal says one sponsored approval sets an unlimited allowance, and how to approve once or pay with exact");
  } finally { d.close(); }
  // A wallet whose sponsored permit set an unlimited allowance: its later
  // calls carry no sponsoring extension (agent402-mcp reads the allowance and
  // signs no permit, mcp/test-upto-permit.js) and are admitted with no place.
  const m = await harness({ max: 10, declared: () => [KEY] });
  try {
    const W = "0x" + "9e".repeat(20);
    const first = await m.pay("/api/uuid", { sponsored: true, from: W });
    const second = await m.pay("/api/uuid", { from: W });
    const third = await m.pay("/api/uuid", { from: W });
    const lastBody = m.calls.settledBodies.at(-1);
    ok(first.status === 200 && second.status === 200 && third.status === 200 && m.budget.state().booked === 1 && m.budget.state().admitted === 1 && !lastBody?.extensions, `after one sponsored approval the wallet's second and third calls carry no extension, are served and take no place (${first.status}, ${second.status}, ${third.status}; ${JSON.stringify(m.budget.state())})`);
  } finally { m.close(); }
  const n = await harness({ max: 10, declared: () => [KEY], perNetworkDaily: 2 });
  try {
    const r = [];
    for (const w of ["e5", "f6", "a7"]) r.push(await n.pay("/api/uuid", { sponsored: true, from: "0x" + w.repeat(20) }));
    ok(r[0].status === 200 && r[1].status === 200 && r[2].status === 402 && r[2].text.includes(B.UPTO_GAS_USED_TODAY), `a client network past its day share is refused (${r.map((x) => x.status)})`);
  } finally { n.close(); }
  // The defaults: a network's share is a twenty-fifth of the cap (2 of 50,
  // at least 1), and a fifth of the pool waits for networks with no approval today.
  ok(B.uptoGasNetworkDaily(50) === 2 && B.uptoGasNetworkDaily(10) === 1 && B.uptoGasReserve(50) === 10 && B.uptoGasReserve(1) === 1, "the network share and the reserve derive from the cap");
  {
    const v = B.createUptoGasBudget({ max: () => 50, local: createMemoryLimits(), store: createMemoryLimits() });
    let booked = 0, usedToday = 0;
    // five networks, five wallets each, two sponsored payments a wallet
    for (let net = 0; net < 5; net++) for (let w = 0; w < 5; w++) for (let k = 0; k < 2; k++) {
      const id = `f${net}-${w}-${k}`;
      const a = await v.admit(id, { payer: `0x${net}${w}`, net: `n${net}` });
      if (a.ok) { await v.book(id); booked++; } else if (a.reason === B.UPTO_GAS_USED_TODAY) usedToday++;
    }
    ok(booked === 10 && usedToday === 40 && v.open(), `five networks book ten of the fifty, the rest refused as their share (${booked} booked, ${usedToday} refused); the pool stays open`);
    // many networks: each books its share until only the reserve is left, which new networks take
    let more = 0;
    for (let net = 5; net < 40; net++) for (let k = 0; k < 2; k++) { const id = `m${net}-${k}`; const a = await v.admit(id, { payer: `0xm${net}${k}`, net: `n${net}` }); if (a.ok) { await v.book(id); more++; } }
    const st = v.state();
    ok(st.booked === 50 && !v.open(), `networks with an approval today stop at the reserve; new networks take it (${st.booked} booked)`);
    const fresh = B.createUptoGasBudget({ max: () => 50, local: createMemoryLimits(), store: createMemoryLimits() });
    for (let i = 0; i < 40; i++) { await fresh.admit(`x${i}`, { payer: `0xx${i}`, net: `x${Math.floor(i / 2)}` }); await fresh.book(`x${i}`); }
    const again = await fresh.admit("x-again", { payer: "0xnew1", net: "x0" });
    const newNet = await fresh.admit("y0", { payer: "0xnew2", net: "y0" });
    ok(again.reason === B.UPTO_GAS_USED_TODAY && newNet.ok, `with forty booked, a network that booked today is refused and a new network is admitted from the reserve (${again.reason}, ${newNet.ok})`);
  }
  // The budget alone: networks and payers are kept apart.
  const u = B.createUptoGasBudget({ max: () => 10, local: createMemoryLimits(), store: createMemoryLimits(), perNetworkDaily: 5, reserve: 0 });
  const u1 = await u.admit("i1", { payer: "0xAA", net: "n1" });
  const u2 = await u.admit("i2", { payer: "0xaa", net: "n2" });
  const u3 = await u.admit("i3", { payer: "0xbb", net: "n1" });
  const u4 = await u.admit("i4", { payer: "0xcc", net: "n2" });
  ok(u1.ok && u2.reason === B.UPTO_GAS_ONE_AT_A_TIME && u3.ok && u4.ok, "one place in flight per payer (case folded on EVM), none per network: another payer on the same network is admitted");
  // A run that ends uncharged frees its place at once: the payer is admitted again.
  u.release("i1");
  ok((await u.admit("i5", { payer: "0xaa", net: "n1" })).ok, "a released place lets the same payer in at once");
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

// Zero sponsors nothing, and a place is never booked twice.
{
  const z = B.createUptoGasBudget({ max: () => 0, local: createMemoryLimits(), store: createMemoryLimits() });
  ok(!z.open() && (await z.admit("a")).reason === B.UPTO_GAS_SPENT, "a cap of 0 sponsors nothing");
  const one = B.createUptoGasBudget({ max: () => 3, local: createMemoryLimits(), store: createMemoryLimits() });
  await one.admit("p1");
  await one.admit("p1");
  ok(one.state().held === 1, "the same payment admitted twice holds one place");
  ok(await one.book("p1") && !(await one.book("p1")) && one.state().booked === 1, "a place is booked once");
  await one.admit("p2");
  one.release("p2");
  ok(one.state().held === 0, "a request whose buyer left gives its place back at once");
  ok(await one.book("p2") && !(await one.book("p2")) && one.state().booked === 2, "and a settle asked for it anyway is booked, once");
  // A shared store that cannot answer: this process's copy keeps the count.
  const broken = { windowRead: async () => ({ ok: false }), windowAdd: async () => { throw new Error("down"); } };
  const local = createMemoryLimits();
  const two = B.createUptoGasBudget({ max: () => 1, store: broken, local });
  await two.admit("q1");
  await two.book("q1");
  const three = B.createUptoGasBudget({ max: () => 1, store: broken, local });
  ok((await three.readBooked()) === 1 && !(await three.admit("q2")).ok, "a shared store that cannot answer: the process's own window holds the cap");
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
  ok(placeAt > verifyAt, "payments.js takes the place after verification, a throw refusing");
  ok(bookAt > 0 && !src.includes("onBeforeSettle(passingHook(HOOK_NAMES.uptoGasBook"), "payments.js books after a settle, never when the settle is only asked for");
  ok(/routeExtensions: uptoGasRouteExtensions, open: \(\) => uptoGasBudget\.open\(\)/.test(src) && /uptoGasDeclaredNow = \(\) => \(uptoGasBudget\.open\(\) \? uptoGasLive\(\) : \[\]\)/.test(src), "the declaration follows the budget's word");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
