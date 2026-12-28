// A paying call meets no request limit on the hosted connector; an unpaid one
// still does, and a payment that is refused buys nothing.
//
// The real /mcp handler on a port-0 server, with the three paywall replays
// stubbed (the credits gate, the x402 route, the MPP gate): each answers as
// its route does, so what this pins is the connector's own counting.
//
//  - a call a paywall takes is never answered 429, however many are sent: a
//    signed-in account paying from credits, an x402 payment in `_meta`, an MPP
//    credential in `_meta`; and it spends none of the caller's unpaid count;
//  - an unpaid caller is still refused at the request count (control);
//  - a payment-shaped call that reaches no paywall (a discovery tool, an
//    unknown tool, junk that does not decode) is counted as unpaid;
//  - a payment the paywall refuses (402, 401, the refused-credential 429) is
//    counted on the refused-payment count, and past it the next call that
//    carries a payment is refused 429 before any paywall is asked, so a flood
//    of refused payments is bounded; the caller's unpaid count is untouched;
//  - a refused sign-in call (the balance, the user's own cap) is counted the
//    same way, per account, and the refusal keeps the gate's own words;
//  - a call the gates accepted is never counted, whatever its handler then
//    answers (a 404, the tool's own 429, a 5xx); the same answers to a call
//    the gates did not accept are (a used authorization, an input refused
//    before the payment was read); a 5xx, a settlement that failed after the
//    payment verified and a replay that never answered are not;
//  - a batch counts its unpaid messages and leaves its paying ones off;
//  - under load: with the unpaid in-flight ceiling full an unpaid request is
//    503 and a paying call is served; a caller's calls that carry a payment
//    no gate has taken yet are held to the room in its refused-payment count
//    (503, nothing counted), and calls whose payment was taken hold none.
//
//   node scripts/test-mcp-paying-calls.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
const CAP = 4; // unpaid requests a minute
const REFUSED_CAP = 6; // refused payments a minute
process.env.AGENT402_MCP_REQ_PER_MIN = String(CAP);
process.env.AGENT402_MCP_REQ_PER_HOUR = "1000";
process.env.AGENT402_MCP_PAID_REQ_PER_MIN = String(REFUSED_CAP);
process.env.AGENT402_MCP_PAID_REQ_PER_HOUR = "1000";
process.env.AGENT402_MCP_MAX_PER_MIN = "2";
const CEILING = 2; // unpaid requests in flight
process.env.AGENT402_MCP_MAX_CONCURRENT = String(CEILING);
process.env.AGENT402_MCP_MAX_PER_HOUR = "1000";
delete process.env.RATE_LIMIT_REPLICAS;

import express from "express";
import { waitUntil } from "./lib/wait-until.js";
import { Credential } from "mppx";

const { mountMcp, paymentRefused } = await import("../src/mcp-http.js");
const { MCP_CREDENTIAL_META } = await import("../src/mcp-mpp.js");
const { acceptLoopbackCall } = await import("../src/mcp-loopback.js");
const { X402_PAYMENT_META } = await import("../src/mcp-x402.js");
const { encodePaymentResponseHeader } = await import("@x402/core/http");

let pass = 0, fail = 0;
// Calls held open until the suite lets them go.
let waiting = [];
const held = () => new Promise((resolve) => { waiting.push(resolve); });
const letGo = () => { for (const go of waiting.splice(0)) go(); };
const until = async (cond) => { await waitUntil(cond); return cond(); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const def = (slug, extra = {}) => ({
  route: `POST /api/${slug}`, slug, name: slug, category: "test", price: "$0.001", description: `${slug} test tool`, tags: [slug],
  discovery: { inputSchema: { properties: { q: { type: "string" } } }, input: { q: "x" }, output: { example: { answer: "x" } } }, handler: async (i) => { if (i.q === "slow") await held(); return { answer: i.q ?? "x" }; }, ...extra,
});
const CATALOG = Object.fromEntries([def("free-echo"), def("paid-echo")].map((d) => [d.route, d]));
const GRANTS = Object.fromEntries(["a", "b", "c", "d"].map((k) => [`Bearer ${k}`, { id: `g-${k}`, keyId: `key-${k}`, capUsd: 1 }]));

// ---- the paywalls, stubbed: each reads how the call says it should end ----
const headersOf = (h = {}) => ({ get: (n) => h[String(n).toLowerCase()] ?? null });
const answer = (status, json, h) => ({ status, headers: headersOf(h), contentType: "application/json", json, text: undefined, bytes: undefined });
const RECEIPT = encodePaymentResponseHeader({ success: true, transaction: "0x" + "ab".repeat(32), network: "eip155:8453", payer: "0x00000000000000000000000000000000000000a1" });
const FAILED_SETTLE = encodePaymentResponseHeader({ success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:8453" });
// Replays that carried a way to pay (an unpaid ask for the offer is not one).
const asked = { credits: 0, x402: 0, mpp: 0 };
// The route's gates accepted this replay's payment (the server says so at its
// dispatch point, src/mcp-loopback.js noteLoopbackAccepted).
const ACCEPTED = new Set(["served", "handler-404", "handler-409", "handler-429", "handler-500"]);
const routeAnswer = (how, callId = null) => {
  if (ACCEPTED.has(how)) acceptLoopbackCall(callId);
  if (how === "handler-404") return answer(404, { error: "no such record" });
  if (how === "handler-429") return answer(429, { error: "this tool runs 2 at once" });
  if (how === "handler-500") return answer(500, { error: "upstream failed" });
  if (how === "handler-409") return answer(409, { error: "that run key is taken" });
  if (how === "charged-409") return answer(409, { error: "idempotent_request_in_flight", charged: true });
  if (how === "used") return answer(409, { error: "Payment authorization already used.", reason: "consumed" });
  if (how === "served") return answer(200, { answer: "paid" }, { "payment-response": RECEIPT });
  if (how === "refused") return answer(402, { error: "Payment required", hint: "the payment did not verify" });
  if (how === "unauthorized") return answer(401, { error: "invalid credential" });
  if (how === "gate-429") return answer(429, { error: "Too many refused payment credentials from this address; send a payment that verifies, or slow down.", retryAfterSeconds: 60 });
  if (how === "bad-input") return answer(400, { error: "q is required" });
  if (how === "route-failed") return answer(502, { error: "upstream unavailable" });
  if (how === "settle-failed") return answer(402, { error: "settlement_failed" }, { "payment-response": FAILED_SETTLE });
  if (how === "daily-cap") return answer(402, { error: "This connection's daily spending cap is reached: $1 of $1 spent today. It resets at 00:00 UTC; raise the cap on your balance page to keep going now.", reason: "daily_cap", capUsd: 1, spentTodayUsd: 1 });
  if (how === "hang") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
  throw new Error(`no such outcome ${how}`);
};
const slowly = async (how, callId) => {
  // "slow": the gates took the payment, the run is long. "slow-unproven": still at the gates.
  if (how === "slow") { acceptLoopbackCall(callId); await held(); return routeAnswer("served", callId); }
  if (how === "slow-unproven") { await held(); return routeAnswer("refused", callId); }
  return routeAnswer(how, callId);
};
const creditsLoopback = async ({ params, callId }) => { asked.credits++; return slowly(params?.q || "served", callId); };
const x402Loopback = async ({ params, paymentSignature, callId }) => { if (paymentSignature) asked.x402++; return paymentSignature ? slowly(params?.q || "served", callId) : answer(402, { error: "Payment required" }); };
const mppLoopback = async ({ params, credentialHeader, callId }) => { if (credentialHeader) asked.mpp++; return credentialHeader ? routeAnswer(params?.q || "served", callId) : answer(402, { error: "Payment required" }); };

const ACCEPT = { scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
const X402 = { [X402_PAYMENT_META]: { x402Version: 2, resource: { url: "https://agent402.example/api/paid-echo", description: "x", mimeType: "application/json" }, accepted: ACCEPT, payload: { signature: "0x" + "11".repeat(65), authorization: { from: "0x00000000000000000000000000000000000000a1", to: ACCEPT.payTo, value: "1000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "01".repeat(32) } } } };
const MPP = { [MCP_CREDENTIAL_META]: Credential.serialize({ challenge: { id: "c1", realm: "agent402.example", method: "tempo", intent: "charge", request: { amount: "1000", currency: "0x20c0000000000000000000000000000000000000", recipient: "0x000000000000000000000000000000000000dEaD" } }, payload: { signature: "0x" + "22".repeat(65), type: "transaction" } }) };

async function boot() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "1mb" }));
  app.use("/mcp", (req, _res, next) => { req.mcpCreditsGrant = GRANTS[req.headers.authorization] || null; next(); });
  mountMcp(app, CATALOG, { baseUrl: "https://agent402.example", isComputePayable: (d) => d.slug === "free-echo", creditsLoopback, x402Loopback, mppLoopback });
  return new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
}

let id = 0;
const post = (port, ip, body, auth) => fetch(`http://127.0.0.1:${port}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": ip, ...(Array.isArray(body) ? { "mcp-protocol-version": "2025-03-26" } : {}), ...(auth ? { authorization: auth } : {}) },
  body: JSON.stringify(body),
}).then(async (r) => { const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* not JSON */ } return { status: r.status, text: t, json: j, retryAfter: r.headers.get("retry-after") }; });
const callMsg = (name, args, meta) => ({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
const paidCall = (how, meta) => callMsg("catalog.call", { slug: "paid-echo", params: { q: how } }, meta);
const listMsg = () => ({ jsonrpc: "2.0", id: ++id, method: "tools/list", params: {} });
const limited = (r) => r.status === 429;
const servedPaid = (r) => r.status === 200 && r.json?.result && r.json.result.isError !== true && /paid/.test(r.text);
/** How many unpaid requests the address still has this minute (spends them). */
const unpaidLeft = async (port, ip, auth) => { let n = 0; for (let i = 0; i < CAP + 2; i++) { if ((await post(port, ip, listMsg(), auth)).status === 200) n++; } return n; };

// ---- the outcome reader ----
ok(!paymentRefused(routeAnswer("served")) && !paymentRefused(routeAnswer("route-failed")) && !paymentRefused(routeAnswer("handler-500")), "an answer under 400 and a 5xx are not refused payments, accepted or not");
ok(["handler-404", "handler-429", "bad-input", "used", "refused"].every((h) => !paymentRefused(routeAnswer(h), true)), "no answer to a call the gates accepted is a refused payment");
ok(["refused", "unauthorized", "gate-429", "daily-cap", "used", "bad-input", "handler-404", "handler-429"].every((h) => paymentRefused(routeAnswer(h), false)), "a 4xx to a call the gates did not accept is: the paywall's 402 and 401, the refused-credential 429, a cap's 402, a used authorization, a refused input");
ok(!paymentRefused(answer(409, { error: "resend_pending", charged: true })), "a body that says the payment was charged is not");
ok(!paymentRefused(routeAnswer("settle-failed")) && !paymentRefused(answer(402, { error: "settlement_failed" })) && !paymentRefused(answer(402, { error: "settlement_pending", reason: "settlement_pending", retry: "same-payment" })), "a settle that failed after the payment verified, and one still open, are not");
ok(paymentRefused(null) === false && paymentRefused({ status: 402, get headers() { throw new Error("x"); } }) === true, "no answer is not a refusal; an unreadable 402 is");

const server = await boot();
const port = server.address().port;
const RUN = REFUSED_CAP * 5; // well past both counts
try {
  // ---- a paying caller is never limited: three ways to pay ----
  for (const [what, ip, meta, auth, wire] of [
    ["a signed-in account paying from credits", "203.0.113.1", null, "Bearer a", "credits"],
    ["an x402 payment in _meta", "203.0.113.2", X402, null, "x402"],
    ["an MPP credential in _meta", "203.0.113.3", MPP, null, "mpp"],
  ]) {
    const before = asked[wire];
    const out = [];
    for (let i = 0; i < RUN; i++) out.push(await post(port, ip, paidCall("served", meta), auth));
    ok(out.every(servedPaid) && !out.some(limited) && asked[wire] - before === RUN, `${what}: ${RUN} paid calls in a row (unpaid limit ${CAP}, refused-payment limit ${REFUSED_CAP} a minute) are each served, none 429 (${out.filter(servedPaid).length} served)`);
    const left = await unpaidLeft(port, ip, auth);
    ok(left === CAP, `...and they spent none of that caller's ${CAP} unpaid requests (${left} left)`);
    ok(limited(await post(port, ip, listMsg(), auth)), "...whose unpaid requests are still limited (control)");
    ok(servedPaid(await post(port, ip, paidCall("served", meta), auth)), "...and a paid call is served from a caller whose unpaid count is spent");
  }

  // ---- a 409 for a payment an earlier call carried: its outcome is not known here ----
  for (const [what, ip, meta, auth, where] of [
    ["credits", "203.0.113.41", null, "Bearer a", "your balance at https://agent402.example/credits/account"],
    ["x402", "203.0.113.42", X402, null, "the paying wallet"],
    ["MPP", "203.0.113.43", MPP, null, "the paying wallet"],
  ]) {
    const textOf = async (how) => (await post(port, ip, paidCall(how, meta), auth)).json?.result?.content?.[0]?.text || "";
    const used = await textOf("used"), own = await textOf("handler-409"), took = await textOf("charged-409");
    ok(!/not charged|nothing was charged/i.test(used) && used.includes(`HTTP 409 - whether a payment was taken is not known here, because an earlier call may have used it. Check ${where} before paying for this call again: `), `${what}: a reused payment's 409 says neither charged nor not charged (${used.slice(0, 260)})`);
    ok(/HTTP 409 - not charged/.test(own), `${what}: control: a 409 of the tool itself, after its payment was accepted, is still not charged (${own.slice(0, 90)})`);
    ok(/HTTP 409: \{/.test(took), `${what}: a 409 whose body says the payment was charged gets no line over it (${took.slice(0, 90)})`);
  }

  // ---- payment-shaped calls that reach no paywall are unpaid calls ----
  for (const [what, ip, msg] of [
    ["an x402 payment on a discovery tool", "203.0.113.10", () => callMsg("catalog.search", { query: "echo" }, X402)],
    ["an x402 payment on an unknown tool", "203.0.113.11", () => callMsg("no.such.tool", {}, X402)],
    ["an x402 payment on an unknown slug", "203.0.113.12", () => callMsg("catalog.call", { slug: "nope", params: {} }, X402)],
    ["an MPP credential that does not decode", "203.0.113.13", () => paidCall("served", { [MCP_CREDENTIAL_META]: "x" })],
    ["an x402 payment that is not a PaymentPayload", "203.0.113.14", () => paidCall("served", { [X402_PAYMENT_META]: { x402Version: 2, junk: true } })],
    ["an MPP credential on a free tool", "203.0.113.15", () => callMsg("catalog.call", { slug: "free-echo", params: { q: "hi" } }, MPP)],
  ]) {
    const out = [];
    for (let i = 0; i < CAP + 3; i++) out.push(await post(port, ip, msg()));
    ok(out.slice(0, CAP).every((r) => r.status === 200) && out.slice(CAP).every(limited), `${what}: ${CAP} answered, then 429 like an unpaid call (${out.map((r) => r.status).join(",")})`);
  }

  // ---- a refused payment is counted, and a flood of them is bounded ----
  for (const [what, ip, meta, auth, wire, how] of [
    ["an x402 payment the paywall refuses", "203.0.113.20", X402, null, "x402", "refused"],
    ["an MPP credential the gate refuses", "203.0.113.21", MPP, null, "mpp", "unauthorized"],
    ["a payment the refused-credential gate answers 429", "203.0.113.22", X402, null, "x402", "gate-429"],
    ["a signed-in call the balance does not cover", "203.0.113.23", null, "Bearer b", "credits", "refused"],
    ["a payment whose authorization was used before (a replay)", "203.0.113.24", X402, null, "x402", "used"],
    ["a payment on an input the route refuses before reading it", "203.0.113.25", X402, null, "x402", "bad-input"],
  ]) {
    const before = asked[wire];
    const out = [];
    for (let i = 0; i < REFUSED_CAP + 6; i++) out.push(await post(port, ip, paidCall(how, meta), auth));
    const head = out.slice(0, REFUSED_CAP), tail = out.slice(REFUSED_CAP);
    ok(head.every((r) => r.status === 200 && r.json?.result?.isError === true) && tail.every(limited), `${what}: ${REFUSED_CAP} are answered as refused, then every one is 429 (${out.map((r) => r.status).join(",")})`);
    ok(asked[wire] - before === REFUSED_CAP, `...and past the count no paywall is asked: ${asked[wire] - before} replays for ${out.length} calls`);
    ok(tail.every((r) => Number(r.retryAfter) >= 1 && /whose payment was refused/.test(r.text) && r.json?.jsonrpc === "2.0"), "...the 429 says why, with Retry-After, in the JSON-RPC envelope");
    ok(limited(await post(port, ip, paidCall("served", meta), auth)), "...a payment-carrying call from that caller waits for the count to reset");
    ok((await unpaidLeft(port, ip, auth)) === CAP, "...and its unpaid requests were never spent by them");
  }

  // ---- the user's own cap: its words, and counted as unpaid ----
  {
    const r = await post(port, "203.0.113.30", paidCall("daily-cap"), "Bearer c");
    ok(r.status === 200 && r.json?.result?.isError === true && /daily spending cap is reached/.test(r.text) && /raise the cap on your balance page/.test(r.text) && /credits\/account/.test(r.text), `a call past the cap the user set says it is their cap and where to change it (${r.text.slice(0, 200)})`);
    const out = [];
    for (let i = 0; i < REFUSED_CAP + 2; i++) out.push(await post(port, "203.0.113.30", paidCall("daily-cap"), "Bearer c"));
    ok(out.slice(0, REFUSED_CAP - 1).every((x) => x.status === 200) && out.slice(REFUSED_CAP - 1).every(limited), `calls past the cap are unpaid calls: ${REFUSED_CAP} are answered, then 429 (${out.map((x) => x.status).join(",")})`);
    // Per account: another account behind the same address is not held by it.
    ok(servedPaid(await post(port, "203.0.113.30", paidCall("served"), "Bearer d")), "another account behind that address still pays and is served");
  }

  // ---- not counted: a call the gates accepted, a 5xx, a failed settle, no answer ----
  const NOT_COUNTED = ["handler-404", "handler-429", "handler-500", "route-failed", "settle-failed", "hang"];
  for (const how of NOT_COUNTED) {
    const ip = `203.0.113.${40 + NOT_COUNTED.indexOf(how)}`;
    const out = [];
    for (let i = 0; i < REFUSED_CAP + 4; i++) out.push(await post(port, ip, paidCall(how, X402)));
    const then = await post(port, ip, paidCall("served", X402));
    ok(!out.some(limited) && servedPaid(then), `a payment-carrying call the route answers "${how}" is not counted as a refused payment: ${out.length} in a row, none 429, and the next paid call is served`);
  }

  // ---- a batch: unpaid messages counted, paying ones left off ----
  {
    const ip = "203.0.113.50";
    const mixed = await post(port, ip, [listMsg(), paidCall("served", X402), paidCall("served", X402), paidCall("served", X402), paidCall("served", X402), paidCall("served", X402)]);
    ok(mixed.status === 200 && Array.isArray(mixed.json) && mixed.json.length === 6, `a batch of 1 unpaid and 5 paying messages is served under an unpaid limit of ${CAP} (${mixed.status})`);
    ok((await unpaidLeft(port, ip)) === CAP - 1, "...and spent one unpaid request");
    const refusedBatch = await post(port, "203.0.113.51", Array.from({ length: REFUSED_CAP }, () => paidCall("refused", X402)));
    ok(refusedBatch.status === 200, `a batch of ${REFUSED_CAP} refused payments is answered once (${refusedBatch.status})`);
    ok(limited(await post(port, "203.0.113.51", paidCall("served", X402))), "...and each one was counted: the next payment-carrying call is 429");
  }

  // ---- a request no handler runs for is counted too ----
  {
    const ip = "203.0.113.60";
    const out = [];
    // A batch on a revision that removed batching is refused whole, before any handler.
    for (let i = 0; i < REFUSED_CAP; i++) out.push((await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": ip, "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify([paidCall("served", X402)]) })).status);
    const next = await post(port, ip, paidCall("served", X402));
    ok(out.every((s) => s === 400) && limited(next), `a payment-carrying request refused before any handler ran (${out.join(",")}) is counted as unpaid: the next is 429`);
  }

  // ---- under load: the unpaid ceiling does not hold a paying call ----
  {
    const before = waiting.length;
    const slowFree = Array.from({ length: CEILING }, (_, i) => post(port, `203.0.113.${70 + i}`, callMsg("catalog.call", { slug: "free-echo", params: { q: "slow" } })));
    await until(() => waiting.length === before + CEILING);
    const unpaid = await post(port, "203.0.113.79", listMsg());
    ok(unpaid.status === 503 && /at capacity/.test(unpaid.text), `with ${CEILING} unpaid requests in flight (the ceiling) an unpaid request is 503 (${unpaid.status})`);
    for (const [what, meta, auth] of [["an x402 payment", X402, null], ["a signed-in account", null, "Bearer d"]]) {
      ok(servedPaid(await post(port, "203.0.113.78", paidCall("served", meta), auth)), `...and a call paid by ${what} is served`);
    }
    letGo();
    ok((await Promise.all(slowFree)).every((r) => r.status === 200), "the held unpaid calls end served");
  }

  // ---- under load: unproven payments in flight are bounded per caller ----
  {
    const ip = "203.0.113.80";
    const inFlight = Array.from({ length: REFUSED_CAP }, () => post(port, ip, paidCall("slow-unproven", X402)));
    await until(() => waiting.length === REFUSED_CAP);
    const next = await post(port, ip, paidCall("served", X402));
    ok(next.status === 503 && Number(next.retryAfter) >= 1 && /Nothing was refused or charged/.test(next.text), `${REFUSED_CAP} calls whose payment no gate has taken are in flight: the caller's next one is 503 with Retry-After, not counted (${next.status})`);
    ok(servedPaid(await post(port, "203.0.113.81", paidCall("served", X402))), "...and another caller's paid call is served meanwhile");
    letGo();
    ok((await Promise.all(inFlight)).every((r) => r.status === 200 && r.json?.result?.isError === true) && limited(await post(port, ip, paidCall("served", X402))), "once they end refused they are counted: the caller is at its refused-payment limit");
    // Calls whose payment the gates took hold none of that room, however long they run.
    const payer = "203.0.113.82";
    const longRuns = Array.from({ length: REFUSED_CAP * 2 }, () => post(port, payer, paidCall("slow", X402)));
    await until(() => waiting.length === REFUSED_CAP * 2);
    ok(waiting.length === REFUSED_CAP * 2 && servedPaid(await post(port, payer, paidCall("served", X402))), `${REFUSED_CAP * 2} paid runs in flight from one caller (${waiting.length} running), and its next paid call is served`);
    letGo();
    ok((await Promise.all(longRuns)).every(servedPaid), "...and every long run ends served");
  }
} catch (e) {
  fail++; console.error(`FAIL - the suite threw: ${e?.stack || e}`);
} finally { server.close(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
