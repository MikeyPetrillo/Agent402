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

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const [{ x402ResourceServer }, { ExactEvmScheme }, { UptoEvmScheme }, express, { paymentMiddlewareFromHTTPServer, x402HTTPResourceServer }, guard, B, S, RE, { createMemoryLimits }] = await Promise.all([
  import("@x402/core/server"), import("@x402/evm/exact/server"), import("@x402/evm/upto/server"), import("express").then((m) => m.default),
  import("@x402/express"), import("../src/x402-hook-guard.js"), import("../src/upto-gas-budget.js"), import("../src/upto-gas-sponsoring.js"),
  import("../src/response-events.js"), import("../src/shared-limits.js"),
]);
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

async function harness({ max, declared, store = createMemoryLimits(), verifyValid = () => true, scheme = "upto" }) {
  const calls = { verify: 0, settle: 0, handler: 0, settledBodies: [] };
  const fac = {
    async getSupported() { return { kinds: [{ x402Version: 2, scheme: "exact", network: BASE_NET }, { x402Version: 2, scheme: "upto", network: BASE_NET }], extensions: [KEY], signers: {} }; },
    async verify(p) { calls.verify++; return verifyValid() ? { isValid: true, payer: p?.payload?.authorization?.from } : { isValid: false, invalidReason: "invalid_signature" }; },
    async settle(p, r) { calls.settle++; calls.settledBodies.push(p); return { success: true, transaction: "0x" + "5e".repeat(32), network: r.network, payer: p?.payload?.authorization?.from }; },
  };
  const budget = B.createUptoGasBudget({ max: () => max, store, local: createMemoryLimits() });
  const server = new x402ResourceServer(fac).register(BASE_NET, new ExactEvmScheme()).register(BASE_NET, new UptoEvmScheme());
  // As src/payments.js registers them: the cheap check before verification,
  // the place after it, the booking after the settle-sent mark.
  server.onBeforeVerify(refusingHook(HOOK_NAMES.uptoGasBudget, B.uptoGasVerifyCheck({ budget, declared: () => (budget.open() ? declared() : []) }), B.UPTO_GAS_CHECK_REFUSAL));
  server.onAfterVerify(refusingHook(HOOK_NAMES.uptoGasPlace, B.uptoGasPlaceCheck({ budget, responseOnce: RE.responseOnce }), B.UPTO_GAS_CHECK_REFUSAL));
  server.onBeforeSettle(passingHook(HOOK_NAMES.uptoGasBook, B.uptoGasBookNote(budget)));
  const accepts = [{ scheme, network: BASE_NET, payTo: PAYTO, price: { amount: "1000", asset: USDC_BASE, extra: { name: "USD Coin", version: "2" } }, maxTimeoutSeconds: 300 }];
  const routes = { "GET /api/uuid": { accepts, description: "uuid" }, "GET /api/fail": { accepts, description: "fails" }, "GET /api/slow": { accepts, description: "slow" } };
  const http = new x402HTTPResourceServer(server, routes);
  await http.initialize();
  const app = express();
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
const settled = async (h, want) => { for (let i = 0; i < 100 && h.budget.state().held !== want; i++) await new Promise((r) => setTimeout(r, 10)); return h.budget.state().held === want; };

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

// src/payments.js wires the check before verification, the booking after the
// settle-sent mark, and the budget's word into the refresher.
{
  const src = readFileSync(new URL("../src/payments.js", import.meta.url), "utf8");
  const verifyAt = src.indexOf("server.onBeforeVerify(refusingHook(HOOK_NAMES.uptoGasBudget, uptoGasVerifyCheck(");
  const markAt = src.indexOf("registerSettleSentHook(releasingClaimsOnRefusal(server");
  const bookAt = src.indexOf("server.onBeforeSettle(passingHook(HOOK_NAMES.uptoGasBook, uptoGasBookNote(uptoGasBudget)));");
  const placeAt = src.indexOf("server.onAfterVerify(refusingHook(HOOK_NAMES.uptoGasPlace, uptoGasPlaceCheck({ budget: uptoGasBudget, responseOnce }), UPTO_GAS_CHECK_REFUSAL));");
  ok(verifyAt > 0 && /declared: uptoGasDeclaredNow \}\), UPTO_GAS_CHECK_REFUSAL\)\);/.test(src.slice(verifyAt, verifyAt + 200)), "payments.js refuses before verification with the cheap check, on the keys declared now, a throw refusing");
  ok(placeAt > verifyAt, "payments.js takes the place after verification, a throw refusing");
  ok(markAt > 0 && bookAt > markAt && bookAt < src.indexOf("registerPhaseTimingHooks(server);"), "payments.js books after the settle-sent mark (an aborted settle books nothing)");
  ok(/routeExtensions: uptoGasRouteExtensions, open: \(\) => uptoGasBudget\.open\(\)/.test(src) && /uptoGasDeclaredNow = \(\) => \(uptoGasBudget\.open\(\) \? uptoGasLive\(\) : \[\]\)/.test(src), "the declaration follows the budget's word");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
