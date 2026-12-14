#!/usr/bin/env node
// The facilitator first asked answers a settle with something that does not
// prove nothing was sent (an HTTP 500, a dropped connection, an HTML 502):
// the transfer may have landed. Booted in paid mode on the suite rig
// (scripts/lib/paid-wires-rig.js), with PAYMENT_SETTLE_FALLBACK=true (the
// production shape) and on Base, which has no outage read of its own.
//
// The attack (the replay-concurrency review's p4): such a failure was
// answered as a plain settlement_failed 402 and recorded nowhere, so a
// transfer that landed was a lost charge. Now each one is answered
// settlement_unconfirmed, the authorization is booked for the late
// settlement read ("booked as owed" when it lands), and the same payment
// sent again is answered from that 402 with no second settle call.
//
// Controls: a clear refusal (an HTTP 402, and a graceful success:false that
// is a verdict on the buyer's payment) still answers a plain 402 with no
// booking, and a healthy settle is served 200.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootPaidWires } from "./lib/paid-wires-rig.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dec = (h) => { try { return JSON.parse(Buffer.from(String(h), "base64").toString()); } catch { return null; } };

// Offline: the predicate alone.
{
  const { isPrimaryAmbiguousSettleFailure: amb } = await import("../src/payments.js");
  const BASE = "eip155:8453";
  const http = (s, extra = {}) => Object.assign(new Error(`Facilitator settle failed (${s}): x`), extra);
  ok(amb(http(500), { network: BASE }) && amb(http(502), { network: BASE }) && amb(http(503), { network: BASE }) && amb(http(408), { network: BASE }), "an HTTP 5xx or 408 is ambiguous");
  ok(amb(Object.assign(new TypeError("fetch failed"), { cause: new Error("other side closed") }), { network: BASE }) && amb(Object.assign(new Error("aborted"), { name: "TimeoutError" }), { network: BASE }), "a dropped connection or a time limit is ambiguous");
  ok(amb(Object.assign(new Error("bad answer"), { name: "FacilitatorResponseError" }), { network: BASE }), "an answer that is not a settle response is ambiguous");
  ok(!amb(http(402), { network: BASE }) && !amb(Object.assign(new Error("Facilitator settle failed (400): x"), { statusCode: 400, errorReason: "invalid_exact_evm_payload_signature" }), { network: BASE }), "control: an HTTP 402 and a 4xx verdict are clear refusals");
  ok(!amb(Object.assign(new Error("settle"), { statusCode: 500, errorReason: "insufficient_funds" }), { network: BASE, graceful: true }) && !amb(Object.assign(new Error("settle"), { statusCode: 500, errorReason: "insufficient_funds" }), { network: BASE }), "control: a success:false verdict on the buyer's payment is a clear refusal, whatever status carried it");
  ok(amb(Object.assign(new Error("settle"), { statusCode: 500, errorReason: "unexpected_settle_error" }), { network: BASE }), "a success:false that is no verdict on the payment, under a 500, stays ambiguous");
  {
    // @x402/core's SettleError: the facilitator's own success:false answer
    // (a graceful 200, or a 5xx whose body is a settle answer).
    const se = (status, errorReason) => Object.assign(new Error(errorReason), { name: "SettleError", statusCode: status, errorReason, transaction: "" });
    ok(!amb(se(500, "authorization_already_used"), { network: BASE }) && !amb(se(500, "unexpected_settle_error"), { network: BASE }) && !amb(se(503, "invalid_transaction_state"), { network: BASE }),
      "a settle answer that states the facilitator did not settle (a SettleError with a reason) keeps its own path, whatever status carried it");
    ok(amb(se(500, "timeout"), { network: BASE }) && amb(se(504, "settle_timed_out"), { network: BASE }), "a settle answer whose reason is a time limit leaves the outcome open");
    ok(amb(Object.assign(se(500, "unexpected_settle_error"), { cause: new Error("socket hang up") }), { network: BASE }), "one whose request also failed in transport stays ambiguous");
  }
  ok(!amb(Object.assign(http(500), { transaction: `0x${"ab".repeat(32)}` }), { network: BASE }), "control: a failure naming a transaction is left to the late-settlement hook that reads it");
  ok(!amb(new Error("something else"), { network: BASE }), "control: an error with no status and no transport cause is not read as ambiguous");
}

const rig = await bootPaidWires({ label: "primary-ambiguous", env: { PAYMENT_SETTLE_FALLBACK: "true", GATEWAY_SETTLE_FIRST: "off", REFUND_OWED_NOTICE_MINUTES: "0" } });
const moved = new Map();
let mode = "e500";
rig.st.settleAnswer = async ({ id, payer, network }) => {
  moved.set(id, (moved.get(id) || 0) + 1);
  if (mode === "reset") return { destroy: true };
  if (mode === "e502html") return { status: 502, text: "<html>bad gateway</html>" };
  if (mode === "e500") return { status: 500, body: { error: "internal server error" } };
  if (mode === "r402") return { status: 402, body: { error: "payment required" } };
  if (mode === "verdict") return { status: 200, body: { success: false, errorReason: "insufficient_funds", transaction: "", network, payer } };
  if (mode === "used") return { status: 200, body: { success: false, errorReason: "authorization_already_used", transaction: "", network, payer } };
  return null; // healthy: the rig settles it
};
try {
  let limit = 3;
  for (const m of ["e500", "reset", "e502html"]) {
    mode = m;
    const R = { method: "GET", path: `/api/demand-radar?limit=${limit++}` };
    const w = await rig.wallet("evm");
    const cred = await rig.credentialFor(w, R);
    const r = await rig.send(R, cred);
    let body = {}; try { body = JSON.parse(r.text); } catch { body = {}; }
    const receipt = dec(r.headers.get("payment-response"));
    ok(r.status === 402 && body.reason === "settlement-unconfirmed" && body.retry === "check-wallet" && /booked as owed/.test(r.text) && /Do not sign a new authorization/.test(r.text),
      `${m}: answered settlement_unconfirmed with the authorization booked (${r.status} ${body.reason} ${body.retry} ${Object.keys(body).join(",")})`);
    ok(receipt?.errorReason === "settlement_unconfirmed", `${m}: the receipt reads settlement_unconfirmed (${receipt?.errorReason})`);
    await sleep(300);
    const again = await rig.send(R, cred);
    const again2 = await rig.send(R, cred);
    ok(again.status === 402 && again2.status === 402 && again.headers.get("x-replayed-answer") === "1" && moved.get(w.id) === 1,
      `${m}: the same payment sent twice more is answered from that 402, with no second settle call (${again.status}/${again2.status}, settle calls ${moved.get(w.id)})`);
  }
  ok(/settle chain ended unconfirmed at primary[^\n]*the authorization goes to the late-settlement book/.test(rig.log()), "the server logs the authorization going to the late-settlement book");
  // Controls: clear refusals, and a healthy settle.
  for (const m of ["r402", "verdict", "used"]) {
    mode = m;
    const R = { method: "GET", path: `/api/demand-radar?limit=${limit++}` };
    const w = await rig.wallet("evm");
    const r = await rig.send(R, await rig.credentialFor(w, R));
    let body = {}; try { body = JSON.parse(r.text); } catch { body = {}; }
    const receipt = dec(r.headers.get("payment-response"));
    ok(r.status === 402 && body.reason !== "settlement-unconfirmed" && receipt?.errorReason !== "settlement_unconfirmed" && !/booked as owed/.test(r.text),
      `control ${m}: a clear refusal answers a plain 402, nothing booked (${r.status} ${body.reason || body.error} ${receipt?.errorReason})`);
  }
  mode = "healthy";
  {
    const R = { method: "GET", path: `/api/demand-radar?limit=${limit++}` };
    const w = await rig.wallet("evm");
    const r = await rig.send(R, await rig.credentialFor(w, R));
    ok(r.status === 200, `control: a settle that succeeds is served (${r.status})`);
  }
} finally {
  await rig.stop().catch(() => {});
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
