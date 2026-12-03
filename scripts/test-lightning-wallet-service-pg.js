#!/usr/bin/env node
// The main server with its Lightning wallet in a separate service, booted
// paid on a real Postgres:
//
//   STATE_DATABASE_URL=postgres://...?sslmode=disable node scripts/test-lightning-wallet-service-pg.js
//
// The wallet service (services/lightning-wallet/app.js) runs here on port 0
// over the in-memory test wallet; the server reaches it only through
// LIGHTNING_WALLET_URL and LIGHTNING_WALLET_SECRET, holds no seed, and never
// loads a wallet SDK. Covers:
//   - an own tool's 402 carries a lightning challenge minted by the service,
//     and its preimage pays for the call;
//   - region hold: a paid proof presented from a blocked region is answered
//     451 held (charged, never repaid without a person's decision), its invoice is listed
//     on the operator's held list, its refund claim and status read say held,
//     the refund run's plan leaves it out, and the same proof presented later
//     from a served region pays for nothing;
//   - the wallet service unreachable: only the Lightning option leaves the
//     402 (every other challenge and accept is unchanged, the answer is a 402,
//     never an error), the `lightning` word reads unavailable, and the next
//     402 does not wait on the wallet.
import "./lib/own-stats.js";
import { waitUntil } from "./lib/wait-until.js";
import { requireTestPg } from "./lib/test-pg.js";
import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { Challenge, Credential } from "mppx";

requireTestPg({ label: "test-lightning-wallet-service-pg" });
const { bootPaidServer } = await import("./lib/paid-boot.js");
const { createFakeLightningWallet, fakePreimageFor } = await import("../src/lightning-wallet.js");
const { createWalletService } = await import("../services/lightning-wallet/app.js");
const { planRefunds, LIGHTNING_HELD_HOLD } = await import("./refund-run.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const lightningChallenge = (www) => {
  for (const p of String(www || "").split(/,\s*(?=Payment\s)/)) { try { const c = Challenge.deserialize(p.trim()); if (c.method === "lightning") return c; } catch { /* another */ } }
  return null;
};
const otherChallenges = (www) => String(www || "").split(/,\s*(?=Payment\s)/).filter((p) => !/method="lightning"/.test(p)).map((p) => p.replace(/id="[^"]*"/, "").replace(/expires="[^"]*"/, "").replace(/request="[^"]*"/, "")).join("|");
const acceptsOf = (r) => { try { return JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString()).accepts.map((a) => `${a.scheme}:${a.network}:${a.amount}`).join(","); } catch { return ""; } };

const SEED = randomBytes(6).toString("hex");
const SECRET = randomBytes(32).toString("hex");
const TOKEN = randomBytes(16).toString("hex");
const CDN = randomBytes(16).toString("hex");
const wallet = createFakeLightningWallet({ seed: SEED, network: "regtest" });
const svc = createServer(createWalletService({ secret: SECRET, network: "regtest", walletOf: async () => wallet, log: () => {} }));
await new Promise((r) => svc.listen(0, "127.0.0.1", r));
const WALLET_URL = `http://127.0.0.1:${svc.address().port}`;
const preimageFor = (hash) => { for (let n = 1; n < 500; n++) { const p = fakePreimageFor(SEED, n); if (createHash("sha256").update(Buffer.from(p, "hex")).digest("hex") === hash) return p; } return null; };
const pay = (ch) => Credential.serialize(Credential.from({ challenge: ch, payload: { preimage: preimageFor(ch.request.methodDetails.paymentHash) } }));
const OWN_TOOL = "/api/bestsellers";

const srv = await bootPaidServer({ label: "ln-svc", env: {
  STATE_DATABASE_URL: process.env.STATE_DATABASE_URL, STATE_DB_SCHEMA: process.env.STATE_DB_SCHEMA,
  MPP_SECRET_KEY: randomBytes(16).toString("hex"), AGENT402_OPERATOR_TOKEN: TOKEN,
  MPP_LIGHTNING: "on", LIGHTNING_NETWORK: "regtest", LIGHTNING_WALLET_URL: WALLET_URL, LIGHTNING_WALLET_SECRET: SECRET,
  LIGHTNING_WALLET_MNEMONIC: "", LIGHTNING_TEST_RATE_USD: String(20_000 + Math.floor(Math.random() * 180_000)),
  CDN_PROXY: "on", CDN_ORIGIN_SECRET: CDN, CF_IP_RANGES_EXTRA: "127.0.0.1/32,::1/128",
} });
const cdn = (country) => ({ "X-Origin-Auth": CDN, "CF-Connecting-IP": "203.0.113.9", "CF-IPCountry": country });
try {
  ok(/lightning mpp: on \(regtest\)/.test(srv.log()) && !srv.log().includes(SECRET), "the boot line reads on, and never prints the signing secret");
  // ---- Up: minted by the service, paid by the preimage.
  let r = await fetch(`${srv.url}${OWN_TOOL}`, { headers: cdn("US") });
  await waitUntil(async () => { if (lightningChallenge(r.headers.get("www-authenticate"))) return true; await new Promise((z) => setTimeout(z, 250)); r = await fetch(`${srv.url}${OWN_TOOL}`, { headers: cdn("US") }); return false; }, { stepMs: 0 });
  const ch = lightningChallenge(r.headers.get("www-authenticate"));
  ok(r.status === 402 && ch && ch.request.methodDetails.network === "regtest", "up: an own tool's 402 carries a lightning challenge minted by the wallet service");
  const upOthers = otherChallenges(r.headers.get("www-authenticate"));
  const upAccepts = acceptsOf(r);
  const gsUp = await (await fetch(`${srv.url}/api/gateway-status`)).json();
  ok(gsUp.lightning?.status === "ok", `up: the lightning word reads ok (${gsUp.lightning?.status})`);
  const paid = await fetch(`${srv.url}${OWN_TOOL}`, { headers: { ...cdn("US"), Authorization: pay(ch) } });
  await paid.text();
  ok(paid.status === 200, `up: the preimage pays for the call (${paid.status})`);

  // ---- Region hold.
  const r2 = await fetch(`${srv.url}${OWN_TOOL}`, { headers: cdn("US") });
  const ch2 = lightningChallenge(r2.headers.get("www-authenticate"));
  const hash2 = ch2?.request.methodDetails.paymentHash;
  const blocked = await fetch(`${srv.url}${OWN_TOOL}`, { headers: { ...cdn("CU"), Authorization: pay(ch2) } });
  const bb = await blocked.json();
  ok(blocked.status === 451 && bb.held === true && bb.charged === true && bb.paymentHash === hash2 && /not repaid without a person's decision/.test(bb.error), "hold: a paid proof from a blocked region is answered 451, held, charged, not repaid without a person's decision");
  ok(!JSON.stringify(bb).includes(preimageFor(hash2)), "hold: the answer never echoes the preimage");
  const list = await (await fetch(`${srv.url}/__operator/lightning/held.json`, { headers: { "X-Operator-Token": TOKEN } })).json();
  const row = (list.held || []).find((x) => x.paymentHash === hash2);
  ok(row && row.reason === "region" && row.country === "CU" && row.sats === Number(ch2.request.amount), "hold: the operator's held list names it (reason, country, sats)");
  ok((await fetch(`${srv.url}/__operator/lightning/held.json`)).status === 404, "hold: the held list answers 404 without the token");
  const st = await (await fetch(`${srv.url}/api/lightning/refund-claim?paymentHash=${hash2}`)).json();
  ok(st.refund === "held" && st.held === true, "hold: the refund status read says held");
  const claim = await fetch(`${srv.url}/api/lightning/refund-claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preimage: preimageFor(hash2), invoice: "lnbcrt1x" }) });
  ok(claim.status === 409 && (await claim.json()).refund === "held", "hold: a refund claim on a held payment is refused 409 held");
  const later = await fetch(`${srv.url}${OWN_TOOL}`, { headers: { ...cdn("US"), Authorization: pay(ch2) } });
  const lb = await later.text();
  ok(later.status === 402 && /held/.test(lb), "hold: the same proof later from a served region pays for nothing");
  const owed = await (await fetch(`${srv.url}/__operator/refunds.json?status=all`, { headers: { "X-Operator-Token": TOKEN } })).json();
  ok(!(owed.refunds || owed.rows || []).some((x) => String(x.evidence).toLowerCase() === hash2), "hold: nothing is booked owed in the refund ledger for it");
  const plan = planRefunds([{ id: 1, evidence: hash2, network: "lightning", payer: null, priceUsd: 0.01, slug: "bestsellers", status: "owed", createdAt: Date.now() - 3_600_000 }], { senders: { lightning: true }, lightningClaimed: new Set([hash2]), lightningHeld: new Set([hash2]) });
  ok(plan.send.length === 0 && (plan.held[LIGHTNING_HELD_HOLD] || []).length === 1, "hold: a held payment is never in the refund run's plan, even with a claim on file");

  // ---- Down: only the Lightning option leaves the 402.
  svc.closeAllConnections?.();
  await new Promise((z) => svc.close(z));
  const t0 = Date.now();
  const d1 = await fetch(`${srv.url}${OWN_TOOL}`, { headers: cdn("US") });
  await d1.text();
  const d2 = await fetch(`${srv.url}${OWN_TOOL}`, { headers: cdn("US") });
  await d2.text();
  ok(d1.status === 402 && d2.status === 402 && !lightningChallenge(d2.headers.get("www-authenticate")), "down: the 402 is still a 402, with no lightning challenge");
  ok(otherChallenges(d2.headers.get("www-authenticate")) === upOthers && acceptsOf(d2) === upAccepts && upAccepts.length > 0, "down: every other challenge and x402 accept is the same as when the wallet was up");
  const t1 = Date.now();
  await (await fetch(`${srv.url}${OWN_TOOL}`, { headers: cdn("US") })).text();
  ok(Date.now() - t1 < 1_000 && t1 - t0 < 5_000, `down: a 402 does not wait on the wallet (${Date.now() - t1} ms)`);
  const gsDown = await (await fetch(`${srv.url}/api/gateway-status`)).json();
  ok(gsDown.lightning?.status === "unavailable", `down: the lightning word reads unavailable (${gsDown.lightning?.status})`);
  ok(!srv.log().includes(SECRET) && !srv.log().includes(preimageFor(hash2)), "no log line carries the signing secret or a preimage");
} finally { await srv.stop(); try { svc.close(); } catch { /* closed */ } }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
