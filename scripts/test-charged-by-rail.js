#!/usr/bin/env node
// A thrown refusal's `charged` field follows the rail the call was paid on
// (devil S2, solar-history and the other kits that throw `charged: false`):
//
//   node scripts/test-charged-by-rail.js
//
// - The route's error writer (src/tool-error-fields.js toolErrorFields) says
//   `charged: false` only for a run whose payment is settled after it (x402
//   exact, a Tempo pull, credits, a card); for a payment final before the run
//   (a claimed Tempo push transfer, a Lightning proof, a payment settled
//   first) it says `charged: true` and `refundOwed: true`, from the request's
//   own scope, so no answer depends on a later rewrite to be true.
// - Lightning, booted (every wire: MPP lightning, x402 lnbtc, L402): the
//   solar-history 422 for a place outside its sources says charged and owed,
//   and the payment hash is booked owed (the refund claim reads it).
// - Tempo push, through the real gate, claim hold and refund ledger: the same
//   422 says charged and owed, and one owed row is booked on the transfer.
// - CONTROL: with no paid-before-run scope (x402 exact, where the 422 cancels
//   settlement) the field stays false.
import "./lib/offline-stores.js";
import express from "express";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { Challenge, Credential } from "mppx";
import { bootPaidServer } from "./lib/paid-boot.js";
import { waitUntil } from "./lib/wait-until.js";

process.env.REFUND_DB_DIR = mkdtempSync(join(tmpdir(), "a402-charged-by-rail-"));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const { toolErrorFields } = await import("../src/tool-error-fields.js");
const { setPaidBeforeRunAmbient, scopePaidBeforeRun, markFinalBeforeHandler } = await import("../src/settle-first.js");
const solarError = () => Object.assign(new Error("No satellite record this tool reads covers this place."), { statusCode: 422, sourceRefusal: "out_of_record", charged: false, fix: "Ask for another place." });

// ---- The writer, per rail, from the request's scope.
{
  let scope = null;
  setPaidBeforeRunAmbient(() => scopePaidBeforeRun(scope));
  scope = {};
  const x402 = toolErrorFields(solarError());
  ok(x402.charged === false && !("refundOwed" in x402), `x402 exact (settled after the run): charged false (${JSON.stringify(x402)})`);
  scope = { finalBeforeHandler: false };
  ok(toolErrorFields(solarError()).charged === false, "a scope not marked final: charged false");
  // A claimed Tempo push transfer and a Lightning proof both mark the scope
  // final before the handler (server.js, after the claim hold and the
  // Lightning gate).
  for (const rail of ["Tempo push", "Lightning"]) {
    scope = {};
    markFinalBeforeHandler(scope);
    const f = toolErrorFields(solarError());
    ok(f.charged === true && f.refundOwed === true && f.reason === "out_of_record", `${rail} (final before the run): charged true, refund owed (${JSON.stringify(f)})`);
  }
  scope = { settledFirstResend: true };
  ok(toolErrorFields(solarError()).charged === true, "a resend of a payment settled first: charged true");
  // An error that makes no charge claim gets none added.
  scope = { finalBeforeHandler: true };
  ok(!("charged" in toolErrorFields(Object.assign(new Error("x"), { statusCode: 400 }))), "an error with no charged field gets none");
  setPaidBeforeRunAmbient(null);
  ok(toolErrorFields(solarError()).charged === false, "no reader registered (a worker, a step outside a request): charged false");
}

// ---- Lightning, booted: every wire.
const HONOLULU = "/api/solar-history?lat=21.3&lon=-157.85&start=2025-06-01&end=2025-06-30";
{
  const X = await import("../src/x402-lnbtc.js");
  const { fakePreimageFor } = await import("../src/lightning-wallet.js");
  const { decodeBolt11 } = await import("../src/bolt11.js");
  const SEED = randomBytes(6).toString("hex");
  const preimageFor = (hash) => { for (let n = 1; n < 500; n++) { const p = fakePreimageFor(SEED, n); if (createHash("sha256").update(Buffer.from(p, "hex")).digest("hex") === hash) return p; } return null; };
  const env = { MPP_SECRET_KEY: randomBytes(16).toString("hex"), MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${SEED}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_MINT_MAX_PER_IP_MIN: "200", LIGHTNING_TEST_RATE_USD: String(20_000 + Math.floor(Math.random() * 180_000)) };
  const srv = await bootPaidServer({ label: "charged-by-rail", env });
  const pr = (res) => JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64").toString("utf8"));
  try {
    for (const wire of ["mpp", "lnbtc", "l402"]) {
      const q = await fetch(`${srv.url}${HONOLULU}`);
      const h = q.headers.get("www-authenticate") || "";
      const ch = Challenge.deserializeList(h).find((c) => c.method === "lightning");
      const accept = pr(q).accepts.find((x) => x.network === X.LNBTC_MAINNET);
      const mac = /^L402 macaroon="([^"]+)"/.exec(h)?.[1];
      await q.text();
      const inv = decodeBolt11(accept.extra.invoice);
      const pre = preimageFor(inv.paymentHash);
      const headers = wire === "mpp" ? { Authorization: Credential.serialize(Credential.from({ challenge: ch, payload: { preimage: pre } })) }
        : wire === "lnbtc" ? { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify({ x402Version: 2, accepted: accept, payload: { preimage: pre } })).toString("base64") }
          : { Authorization: `L402 ${mac}:${pre}` };
      const r = await fetch(`${srv.url}${HONOLULU}`, { headers });
      const b = await r.json();
      ok(r.status === 422 && b.reason === "source_not_cleared" && b.charged === true && b.refundOwed === true && !/nothing was charged/i.test(b.error), `${wire}: the solar-history 422 says charged and owed (${r.status} charged=${b.charged})`);
      const booked = await waitUntil(async () => (await (await fetch(`${srv.url}/api/lightning/refund-claim?paymentHash=${inv.paymentHash}`)).json()).refund === "owed", { stepMs: 100, deadlineMs: 10_000 });
      ok(booked, `${wire}: the payment hash is booked owed`);
    }
  } finally { await srv.stop(); }
}

// ---- Tempo push, through the real gate, claim hold and refund ledger.
{
  const TREASURY = "0x000000000000000000000000000000000000dEaD";
  const CUR = "0x2000000000000000000000000000000000000000";
  const SENDER = "0x5555555555555555555555555555555555555555";
  const SECRET = "charged-by-rail-secret";
  process.env.TEMPO_API_KEY = "test-tempo-key";
  process.env.TEMPO_RECIPIENT_ADDRESS = TREASURY;
  process.env.TEMPO_CURRENCY = CUR;
  const { createTempoGate } = await import("../src/mpp-tempo.js");
  const { createTempoPushDebts } = await import("../src/tempo-push-debts.js");
  const { createReplayGuard } = await import("../src/replay-guard.js");
  const { requestTimingMiddleware, currentRequestScope } = await import("../src/request-timing.js");
  const { runAsRouteCall } = await import("../src/not-charged.js");
  const { WEATHER_ENERGY_TOOLS } = await import("../src/tools/weather-energy-kit.js");
  const solar = WEATHER_ENERGY_TOOLS.find((t) => t.slug === "solar-history");
  const ledger = await import("../src/refund-ledger.js");
  setPaidBeforeRunAmbient(() => scopePaidBeforeRun(currentRequestScope()));
  const debts = createTempoPushDebts({
    recordOwed: ledger.recordRefundOwed, voidOnClaim: ledger.voidOwedOnClaim, voidForServe: ledger.voidOwedForServe, reopenHeld: ledger.reopenHeldClaim, renoteVoid: ledger.renoteVoidRefund, renoteOwed: ledger.renoteOwedRefund, promoteToHangup: ledger.promoteOwedToHangup, restateHandlerFailure: ledger.restateOwedAsHandlerFailure, refundByEvidence: ledger.refundByEvidence,
    recordChargedFailure: () => {}, slugOf: () => "solar-history",
  });
  const app = express();
  app.use(requestTimingMiddleware(() => "k"));
  // server.js's finish path for a claimed push: an answer of 400 or more books its debt.
  app.use((req, res, next) => {
    res.on("finish", () => {
      if (req.tempoSettled && res.statusCode >= 400 && !req.tempoPushRefunded) {
        const made = ledger.recordRefundOwed({ slug: "solar-history", network: "tempo", payer: SENDER, priceUsd: 0.005, tx: req.mppTempoPushHash, httpStatus: res.statusCode, synthetic: false, wire: "mpp-tempo" });
        if (!made) debts.handlerFailed(req.mppTempoPushHash, res.statusCode);
      }
    });
    next();
  });
  app.use(createTempoGate({
    secretKey: SECRET, realm: "test.local", priceFor: () => ({ priceUsd: 0.005 }), replayGuard: createReplayGuard(),
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => ({ ok: true, receipt: { method: "tempo", status: "success", reference: "0xr", timestamp: new Date().toISOString() } }),
    pushSender: async () => SENDER,
    onPushNotClaimed: (req, info) => debts.notClaimed(req, info), onPushInputRefused: (req, info) => debts.inputRefused(req, info),
    pushClaimAllowed: () => true, pushRowOf: (hash) => ledger.refundByEvidence(hash) || null, pushSaleOf: () => null,
  }));
  // server.js's claim hold: a claimed push is final before the handler.
  app.use(async (req, res, next) => {
    if (!req.tempoSettled || !req.mppTempoPushHash) return next();
    if (await debts.claimForServe(req)) { markFinalBeforeHandler(currentRequestScope()); return next(); }
    req.tempoPushRefunded = true;
    return res.status(402).json({ details: { reason: "refunded" } });
  });
  // The route binder's 4xx answer, reduced: the real handler, the real writer.
  app.get("/api/solar-history", async (req, res) => {
    try { res.json(await runAsRouteCall(() => solar.handler({ lat: 21.3, lon: -157.85, start: "2025-06-01", end: "2025-06-30" }))); }
    catch (err) { res.status(err.statusCode || 502).json({ error: err.message, tool: "solar-history", ...toolErrorFields(err) }); }
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const hash = `0x${randomBytes(32).toString("hex")}`;
    const challenge = Challenge.from({ realm: "test.local", method: "tempo", intent: "charge", expires: new Date(Date.now() + 60_000), request: { amount: "5000", currency: CUR, decimals: 6, recipient: TREASURY, methodDetails: { chainId: 4217 } }, secretKey: SECRET });
    const cred = Credential.serialize({ challenge, payload: { hash, type: "hash" }, source: "did:pkh:eip155:4217:0x1111111111111111111111111111111111111111" });
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/solar-history`, { headers: { Authorization: cred } });
    const b = await r.json();
    ok(r.status === 422 && b.reason === "source_not_cleared" && b.charged === true && b.refundOwed === true && b.transferClaimed === true, `Tempo push: the solar-history 422 says charged and owed (${r.status} ${JSON.stringify({ charged: b.charged, refundOwed: b.refundOwed })})`);
    const rows = ledger.listRefunds({ status: "all", limit: 100 }).filter((x) => x.evidence === hash);
    ok(rows.length === 1 && rows[0].status === "owed" && rows[0].httpStatus === 422, `Tempo push: one owed row on the transfer (${JSON.stringify(rows.map((x) => [x.status, x.httpStatus]))})`);
    // CONTROL: the same route and writer for a request the gate did not
    // claim (x402 exact passes it on and settles after the run): false.
    const plain = await fetch(`http://127.0.0.1:${server.address().port}/api/solar-history`);
    const pb = await plain.json();
    ok(plain.status === 422 && pb.charged === false && !("refundOwed" in pb), `control: a run not paid before it says charged false (${plain.status} ${pb.charged})`);
  } finally { server.close(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
