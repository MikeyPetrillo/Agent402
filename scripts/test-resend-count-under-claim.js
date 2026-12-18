#!/usr/bin/env node
// The settle-first resend bound reads its count under the claim
// (src/idempotency.js startSettledFirstCredit). The replay-concurrency
// review's F3: a resend that read the credit before another resend's run,
// and took the claim after that run ended, ran on the stale count, one run
// past the bound. Driven through the real middleware with a store whose
// first read of the credit returns the copy from before the other run.
//
//   attack: the stored credit has used both resends; the stale read says
//   none. The resend is refused resend_limit_reached and does not run.
//   attack: the credit was spent (served) by the other run; the stale read
//   says live. The resend is told to wait (409) and does not run.
//   control: a credit with no resend used runs once, its count written 1.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";
import { randomBytes } from "node:crypto";
import { createIdempotency, settledFirstCreditKeyOf, settledFirstCreditBodyOf, unconfirmedSignatureOf } from "../src/idempotency.js";
import { createIdempotencyStore } from "../src/idempotency-store.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const CREDIT = "__a402SettledFirstCredit";
const base = createIdempotencyStore();
const stale = new Map(); // key -> the copy the first read returns
const store = {
  ...base,
  get: async (k) => { if (stale.has(k)) { const v = stale.get(k); stale.delete(k); return v; } return base.get(k); },
  set: (...a) => base.set(...a), claim: (k) => base.claim(k), release: (k) => base.release(k), renew: (...a) => base.renew?.(...a),
};
let runs = 0;
const app = express();
app.use(express.json());
app.use(createIdempotency({
  isCatalogRoute: (req) => req.path === "/api/thing",
  store,
  settledFirstCredit: () => null,
  onSettledFirstResend: async () => ({ serve: true }),
  settledFirstResendSpent: async () => ({ status: 402, body: { error: "resend_limit_reached", charged: true, refundOwed: true } }),
}));
app.post("/api/thing", (req, res) => { runs++; res.json({ ok: true }); });
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const B = `http://127.0.0.1:${server.address().port}`;

const FROM = `0x${"a1".repeat(20)}`;
const headerFor = () => Buffer.from(JSON.stringify({
  x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", amount: "1000", asset: `0x${"cc".repeat(20)}`, payTo: `0x${"dd".repeat(20)}` },
  payload: { signature: `0x${randomBytes(65).toString("hex")}`, authorization: { from: FROM, to: `0x${"dd".repeat(20)}`, value: "1000", validAfter: "0", validBefore: "9999999999", nonce: `0x${randomBytes(32).toString("hex")}` } },
})).toString("base64");
const body = { q: "same" };
const fakeReq = (cred) => ({ method: "POST", path: "/api/thing", originalUrl: "/api/thing", url: "/api/thing", body, headers: { "payment-signature": cred }, header: (n) => (n.toLowerCase() === "payment-signature" ? cred : undefined) });
const seed = async (cred, truth, staleCopy) => {
  const r = fakeReq(cred);
  const key = settledFirstCreditKeyOf(r, cred);
  const rec = { [CREDIT]: 1, sig: unconfirmedSignatureOf(r, cred), body: settledFirstCreditBodyOf(r), tx: `0x${"ef".repeat(32)}`, network: "eip155:8453", wire: null, note: null, receipt: null, at: Date.now(), ...truth };
  await base.set(key, rec, 500, { ttlMs: 60_000 });
  if (staleCopy) stale.set(key, { ...rec, ...staleCopy });
  return key;
};
const send = (cred) => fetch(`${B}/api/thing`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": cred }, body: JSON.stringify(body) });

try {
  {
    const cred = headerFor();
    await seed(cred, { resends: 2 }, { resends: 0 });
    const r0 = runs;
    const r = await send(cred);
    const j = await r.json().catch(() => ({}));
    ok(r.status === 402 && j.error === "resend_limit_reached" && runs === r0, `a resend whose first read is stale is held to the bound read under the claim (${r.status} ${j.error}, ran ${runs - r0})`);
  }
  {
    const cred = headerFor();
    const key = await seed(cred, { resends: 1 }, { resends: 0 });
    await base.set(key, { [CREDIT]: 1, spent: true, sig: "x", tx: `0x${"ef".repeat(32)}` }, 200, { ttlMs: 60_000 });
    const r0 = runs;
    const r = await send(cred);
    const j = await r.json().catch(() => ({}));
    ok(r.status === 409 && j.error === "idempotent_request_in_flight" && runs === r0, `a credit spent by another run since the first read does not run again (${r.status}, ran ${runs - r0})`);
  }
  {
    const cred = headerFor();
    const key = await seed(cred, { resends: 0 }, null);
    const r0 = runs;
    const r = await send(cred);
    await new Promise((res) => setTimeout(res, 30));
    const after = await base.get(key);
    ok(r.status === 200 && runs === r0 + 1 && after?.spent === true, `control: a credit with no resend used runs once and is spent (${r.status}, ran ${runs - r0})`);
  }
  // Two replicas, one store: the same Tempo credential sent to both at once runs once.
  {
    const cred = `Payment ${Buffer.from(JSON.stringify({ challenge: { id: "c1", method: "tempo", intent: "charge" }, payload: { type: "transaction", signature: "0x76aa" } })).toString("base64url")}`;
    const r0 = { ...fakeReq(null), headers: { authorization: cred }, header: () => undefined };
    let ran = 0;
    const replica = async () => {
      const a = express(); a.use(express.json());
      a.use(createIdempotency({ isCatalogRoute: () => true, store: base, settledFirstCredit: () => null, onSettledFirstResend: async () => ({ serve: true }), settledFirstResendSpent: async () => null }));
      a.post("/api/thing", async (_q, res) => { ran++; await new Promise((r) => setTimeout(r, 300)); res.json({ ok: true }); });
      const s = a.listen(0, "127.0.0.1"); await new Promise((r) => s.once("listening", r)); return s;
    };
    await base.set(settledFirstCreditKeyOf(r0, cred), { [CREDIT]: 1, sig: unconfirmedSignatureOf(r0, cred), body: settledFirstCreditBodyOf(r0), tx: `0x${"ef".repeat(32)}`, network: "tempo", wire: "mpp-tempo", at: Date.now(), resends: 0 }, 500, { ttlMs: 60_000 });
    const two = [await replica(), await replica()];
    const rs = await Promise.all(two.map((s) => fetch(`http://127.0.0.1:${s.address().port}/api/thing`, { method: "POST", headers: { "content-type": "application/json", authorization: cred }, body: JSON.stringify(body) })));
    for (const s of two) s.close();
    ok(ran === 1 && rs.map((r) => r.status).sort().join() === "200,409", `two replicas sent the same Tempo payment at once run it once (${rs.map((r) => r.status).join(", ")}, ran ${ran})`);
  }
} finally {
  server.close();
  base.stop?.();
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
