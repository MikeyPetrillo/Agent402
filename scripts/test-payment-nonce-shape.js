#!/usr/bin/env node
// Each rail's signed nonce in its one shape (src/payment-nonce-shape.js),
// checked before verify, and the replay identity read in one canonical form.
//
// The attack (the replay-concurrency review's F2, p1 "noncePad"): the same
// EIP-3009 authorization with a space after its nonce got its own replay key
// and, against a facilitator that accepted it, ran and settled beside the
// original. Now a nonce that is not 32-byte hex is refused 402 before the
// facilitator is asked, and nothing runs. Controls: the original is served,
// a Permit2 decimal nonce passes the check, and a payment on another rail
// carries no nonce to read.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { paymentNonceShapeRefusal, canonicalEip3009Nonce, isPermit2Nonce } from "../src/payment-nonce-shape.js";
import { paymentReplayKey } from "../src/replay-guard.js";
import { paymentNonceIdentityOf } from "../src/payer.js";
import { EventEmitter } from "node:events";
import { createIdempotency, unconfirmedKeyOf, settledFirstCreditKeyOf, unconfirmedSignatureOf } from "../src/idempotency.js";
import { bootPaidWires } from "./lib/paid-wires-rig.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const N = `0x${"Ab".repeat(32)}`;
const auth = (nonce) => ({ payload: { signature: "0x11", authorization: { from: `0x${"a1".repeat(20)}`, nonce } } });
ok(paymentNonceShapeRefusal(auth(N)) === null && canonicalEip3009Nonce(N) === N.toLowerCase(), "a 32-byte hex nonce passes and reads in lower case");
for (const bad of [`${N} `, ` ${N}`, N.slice(0, 64), `${N}00`, N.slice(2), `0X${N.slice(2)}`, "", 7, null, { toString: () => N }]) {
  ok(paymentNonceShapeRefusal(auth(bad)) === "authorization.nonce", `a nonce ${JSON.stringify(typeof bad === "object" && bad ? "[object]" : bad)?.slice(0, 24)} is refused`);
}
ok(paymentNonceShapeRefusal({ payload: { permit2Authorization: { nonce: "123456789" } } }) === null && isPermit2Nonce("0") && !isPermit2Nonce("0x10") && !isPermit2Nonce("1 ") && !isPermit2Nonce((2n ** 256n).toString()), "a Permit2 nonce is a uint256 in decimal");
ok(paymentNonceShapeRefusal({ payload: { transaction: "AAAA" } }) === null && paymentNonceShapeRefusal({}) === null, "control: a signed-transaction payment carries no nonce to read");
// One identity per nonce, whatever case it is written in.
const reqOf = (nonce) => {
  const cred = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { signature: "0x11", authorization: { from: `0x${"a1".repeat(20)}`, nonce } } })).toString("base64");
  return { header: (n) => (n.toLowerCase() === "payment-signature" ? cred : undefined), headers: { "payment-signature": cred } };
};
ok(paymentReplayKey(reqOf(N)) === paymentReplayKey(reqOf(N.toLowerCase())) && paymentNonceIdentityOf(reqOf(N))?.nonce === N.toLowerCase(), "the replay key and the nonce identity read one spelling of a nonce");

// A Permit2 nonce is a number: every decimal spelling of it is one payment,
// to the replay guard and to the identity a re-sent payment is answered by.
{
  const p2Req = (nonce) => {
    const cred = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "upto", network: "eip155:8453" }, payload: { signature: "0x11", permit2Authorization: { from: `0x${"a1".repeat(20)}`, nonce } } })).toString("base64");
    return { header: (n) => (n.toLowerCase() === "payment-signature" ? cred : undefined), headers: { "payment-signature": cred } };
  };
  const idOf = (nonce) => { const n = paymentNonceIdentityOf(p2Req(nonce)); return `${n?.network} ${n?.from} ${n?.nonce}`; };
  ok(idOf("7") === idOf("007") && idOf("0") === idOf("000") && paymentNonceIdentityOf(p2Req("007"))?.nonce === "7", "a Permit2 nonce with leading zeros is the same identity as the number");
  ok(paymentReplayKey(p2Req("7")).split(":")[1] === paymentReplayKey(p2Req("007")).split(":")[1], "as it is to the replay guard");
  for (const [name, keyOf] of [["unconfirmed answer", unconfirmedKeyOf], ["settled-first credit", settledFirstCreditKeyOf]]) {
    const k = (nonce, o) => { const r = p2Req(nonce); r.method = "POST"; r.path = r.originalUrl = "/v1/chat/completions"; return keyOf(r, r.headers["payment-signature"], o); };
    ok(k("7") === k("007") && k("0x7") === k("7"), `one payment's ${name} is kept under one key, however its nonce is written`);
    ok(k("007", { asSent: true }) !== k("007") && k("7", { asSent: true }) === k("7"), "its older key is named only for a nonce that was not in that form");
  }
  // A record kept under the older key is still found by the payment sent again.
  {
    const rows = new Map();
    const store = { get: async (k) => rows.get(k) ?? null, set: async (k, v) => { rows.set(k, v); }, claim: async () => true, release: async () => {}, renew: async () => {} };
    const r = p2Req("007"); r.method = "POST"; r.path = r.originalUrl = "/v1/chat/completions"; r.body = {};
    const cred = r.headers["payment-signature"];
    rows.set(unconfirmedKeyOf(r, cred, { asSent: true }), { __a402Unconfirmed: 1, sig: unconfirmedSignatureOf(r, cred), body: { error: "kept" } });
    const res = Object.assign(new EventEmitter(), { statusCode: 200, setHeader() {}, getHeader() {}, status(c) { res.statusCode = c; return res; }, type() { return res; }, send(b) { res.out = b; }, json(b) { res.out = JSON.stringify(b); } });
    let ran = false;
    await createIdempotency({ store, isCatalogRoute: () => true })(r, res, () => { ran = true; });
    ok(!ran && res.statusCode === 402 && /kept/.test(res.out || ""), `an answer stored under the older spelling is read until it expires (${res.statusCode})`);
  }
  ok(idOf("7") !== idOf("70") && isPermit2Nonce("007"), "control: another number is another identity, and the zeros are not refused");
}

const rig = await bootPaidWires({ label: "nonce-shape", env: { GATEWAY_SETTLE_FIRST: "off" } });
try {
  const R = { method: "GET", path: "/api/demand-radar?limit=3" };
  const w = await rig.wallet("evm");
  const cred = await rig.credentialFor(w, R);
  const raw = JSON.parse(Buffer.from(cred["payment-signature"], "base64").toString());
  const padded = { "payment-signature": Buffer.from(JSON.stringify({ ...raw, payload: { ...raw.payload, authorization: { ...raw.payload.authorization, nonce: `${raw.payload.authorization.nonce} ` } } })).toString("base64") };
  const v0 = rig.st.verifies, s0 = rig.st.settleAttempts;
  const bad = await rig.send(R, padded);
  ok(bad.status === 402 && /invalid_payment_nonce|not in its signed form/.test(bad.text) && rig.st.verifies === v0, `the attack: a padded nonce is refused 402 before verify (${bad.status}, verifies ${rig.st.verifies - v0}) ${bad.text.slice(0, 300)} ${bad.headers.get("payment-response")}`);
  const good = await rig.send(R, cred);
  ok(good.status === 200, `control: the same authorization as signed is served (${good.status})`);
  const again = await rig.send(R, padded);
  ok(again.status === 402 && rig.st.verifies - v0 === 1, `the padded copy after the original still runs nothing (${again.status}, verifies ${rig.st.verifies - v0}, settle calls ${rig.st.settleAttempts - s0})`);
} finally {
  await rig.stop().catch(() => {});
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
