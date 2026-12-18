#!/usr/bin/env node
// The MPP `lightning` charge method and the Lightning rail under it, offline:
//
//   node scripts/test-mpp-lightning.js
//
// An express app with the rail's minter, appender and gate in front of a
// priced handler, the in-memory test wallet (real signed BOLT11 invoices) and
// the in-memory invoice store, a rate the suite draws at random. Covers:
//   - the challenge: method, currency sat, whole-sat amount, invoice and hash,
//     expiry no later than the invoice, our HMAC;
//   - replay: one preimage sent twice at once gives exactly one 200;
//   - an expired invoice presented with its proof: spent, booked owed, 402
//     payment-expired saying so;
//   - amount: a proof quoted under this route's price is refused and NOT spent;
//   - a proof for another challenge's invoice is refused;
//   - a failure after the charge (the handler answers 500) is booked owed;
//   - the withhold list: identity-bound, outside-seller, long-running, /ref,
//     under the floor: no Lightning challenge, and a proof is refused unspent;
//   - never limit buyers: past the mint budget or with no rate, only the
//     Lightning challenge is left out (the 402 is otherwise the same);
//   - the preimage is never in any log line, header or body we write.
import "./lib/offline-stores.js";
import express from "express";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { Challenge, Credential } from "mppx";

process.env.MPP_LIGHTNING = "on";
process.env.LIGHTNING_NETWORK = "regtest";
process.env.MPP_SECRET_KEY = randomBytes(16).toString("hex");
process.env.LIGHTNING_WALLET_MNEMONIC = `test-fake:${randomBytes(4).toString("hex")}`;
process.env.LIGHTNING_MEMORY_STORE = "on";
process.env.LIGHTNING_MINT_MAX_PER_IP_MIN = "1000";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// Every line written to the console is kept, to prove no preimage reaches one.
const logged = [];
for (const k of ["log", "warn", "error", "info"]) { const orig = console[k]; console[k] = (...a) => { logged.push(a.map(String).join(" ")); if (k !== "log" || /^(ok -|FAIL|\n?\d+ passed)/.test(String(a[0]))) orig(...a); }; }

const { createFakeLightningWallet } = await import("../src/lightning-wallet.js");
const { createLightningInvoiceStore } = await import("../src/lightning-invoices.js");
const { createLightningRail, lightningOfferRefusal, createMintBudget } = await import("../src/lightning-rail.js");
const { createMppLightningSurface, createMppLightningGate } = await import("../src/mpp-lightning.js");
const { createBtcUsdRate, usdToSats } = await import("../src/btc-usd-rate.js");

const RATE = randomInt(20_000, 200_000) + randomInt(0, 100) / 100;
let clock = Date.now();
const now = () => clock;
const rateHolder = createBtcUsdRate({ sources: [{ name: "fixture", read: async () => ({ usd: RATE, at: now() }) }], now });
await rateHolder.refresh();

const ROUTES = {
  "GET /api/tool": { priceUsd: 0.01, slug: "tool" },
  "GET /api/dear": { priceUsd: 0.05, slug: "dear" },
  "GET /api/fails": { priceUsd: 0.01, slug: "fails" },
  "GET /api/me": { priceUsd: 0.01, slug: "me", identityBound: true },
  "GET /api/seller": { priceUsd: 0.01, slug: "seller", paysThirdParty: true },
  "GET /api/long": { priceUsd: 0.01, slug: "long", longRunning: true },
  "GET /api/cheap": { priceUsd: 0.001, slug: "cheap" },
  "GET /ref/tool": { priceUsd: 0.01, slug: "tool" },
};
function build({ budget = null, rate = rateHolder, withWallet = true } = {}) {
  const wallet = createFakeLightningWallet({ seed: "suite", network: "regtest", now });
  const store = createLightningInvoiceStore({ memory: true });
  const owed = [];
  const failures = [];
  const realm = "test.local";
  const surface = createMppLightningSurface({ realm, secretKey: process.env.MPP_SECRET_KEY, network: "regtest" });
  const rail = createLightningRail({
    priceFor: (m, p) => ROUTES[`${m} ${p}`] || null, store, walletOf: async () => (withWallet ? wallet : null), rate, network: "regtest",
    surfaces: [surface], countryOf: (req) => (req.headers["x-test-country"] || null), recordOwed: (row) => { owed.push(row); return true; }, recordChargedFailure: (slug, st) => failures.push([slug, st]), now,
  });
  if (budget) rail.__budget = budget;
  const app = express();
  let runs = 0;
  app.use(rail.appender("mpp"));
  app.use(createMppLightningGate({ rail, realm, secretKey: process.env.MPP_SECRET_KEY }));
  app.use(rail.minter());
  app.use((req, res, next) => {
    if (req.lightningSettled === true) return next();
    // The paywall: an evm-style challenge is already there, as the shim leaves it.
    res.setHeader("WWW-Authenticate", 'Payment id="x", realm="test.local", method="evm", intent="charge", request="e30"');
    return res.status(402).json({ error: "payment required" });
  });
  app.get("/api/fails", (req, res) => { runs++; res.status(500).json({ error: "The upstream failed. Nothing was charged.", charged: false }); });
  app.get(/.*/, (req, res) => { runs++; res.json({ ok: true, path: req.path }); });
  return { app, wallet, store, owed, failures, rail, runs: () => runs };
}
async function listen(app) {
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
function lightningChallenge(www) {
  const parts = String(www || "").split(/,\s*(?=Payment\s)/);
  for (const p of parts) { try { const c = Challenge.deserialize(p.trim()); if (c.method === "lightning") return c; } catch { /* another */ } }
  return null;
}
const credentialFor = (challenge, preimage) => Credential.serialize(Credential.from({ challenge, payload: { preimage } }));

const t = build();
const srv = await listen(t.app);
const seen = []; // every preimage the suite handled
try {
  // ---- the challenge.
  const r1 = await fetch(`${srv.base}/api/tool`);
  const www = r1.headers.get("www-authenticate");
  const ch = lightningChallenge(www);
  ok(r1.status === 402 && ch, "an unpaid priced call gets a 402 carrying a lightning challenge");
  ok(/method="evm"/.test(www) && www.indexOf('method="evm"') < www.indexOf('method="lightning"'), "the lightning challenge is appended after the other MPP challenges");
  ok(ch.intent === "charge" && ch.request.currency === "sat" && String(ch.request.amount) === String(usdToSats(0.01, RATE)), `amount is whole sats at the rate (${ch.request.amount})`);
  ok(Challenge.verify(ch, { secretKey: process.env.MPP_SECRET_KEY }), "the challenge id is our HMAC");
  const row = await t.store.get(ch.request.methodDetails.paymentHash);
  ok(row && row.challengeId === ch.id && row.sats === Number(ch.request.amount) && row.invoice === ch.request.methodDetails.invoice, "the invoice is on record with its challenge id, sats and invoice");
  ok(Date.parse(ch.expires) <= row.expiresAt && row.expiresAt - now() <= 900_000, "the challenge expires no later than its invoice, within 15 minutes");
  ok(ch.request.methodDetails.network === "regtest", "the network is named");
  {
    // recipient (optional in draft-lightning-charge-00, method-native): the
    // invoice's own payee node key, never another value.
    const { decodeBolt11 } = await import("../src/bolt11.js");
    const { payeeOf, lightningChallengeFor, readLightningCredential } = await import("../src/mpp-lightning.js");
    const decoded = decodeBolt11(ch.request.methodDetails.invoice);
    const walletKey = typeof t.wallet.payeeKey === "function" ? await t.wallet.payeeKey() : null;
    ok(/^0[23][0-9a-f]{64}$/.test(String(ch.request.recipient)) && ch.request.recipient === decoded?.payee, `recipient is the invoice's payee node key, as decoded from the invoice (${String(ch.request.recipient).slice(0, 10)}...)`);
    ok(!walletKey || walletKey === ch.request.recipient, "and it is the key the wallet signs its invoices with");
    const offer = { sats: 21, invoice: "lnbcrt1x", paymentHash: "a".repeat(64), expiresAt: Date.now() + 60_000 };
    for (const payee of [undefined, "", "zz", "04" + "a".repeat(128), "02" + "A".repeat(64)]) {
      const { header } = lightningChallengeFor({ ...offer, payee }, { realm: "test.local", secretKey: process.env.MPP_SECRET_KEY, network: "regtest" });
      ok(payeeOf({ payee }) === null && !("recipient" in Challenge.deserialize(header).request), `no recipient without a readable payee key (${JSON.stringify(payee)})`);
    }
    // The credential path never requires it: a challenge without recipient still reads.
    const bare = Challenge.from({ realm: "test.local", method: "lightning", intent: "charge", request: { amount: "21", currency: "sat", methodDetails: { invoice: "lnbcrt1x", paymentHash: "b".repeat(64), network: "regtest" } }, expires: new Date(Date.now() + 60_000).toISOString(), secretKey: process.env.MPP_SECRET_KEY });
    const cred = Credential.serialize(Credential.from({ challenge: bare, payload: { preimage: "c".repeat(64) } }));
    const read = readLightningCredential(cred, { secretKey: process.env.MPP_SECRET_KEY, realm: "test.local" });
    ok(read.ok === true && read.paymentHash === "b".repeat(64), "control: a credential whose challenge names no recipient still reads");
  }

  // ---- pay it and spend the proof; two sends at once.
  const pre = t.wallet.__markPaid(row.walletId);
  seen.push(pre);
  const cred = credentialFor(ch, pre);
  const [a, b] = await Promise.all([fetch(`${srv.base}/api/tool`, { headers: { Authorization: cred } }), fetch(`${srv.base}/api/tool`, { headers: { Authorization: cred } })]);
  const statuses = [a.status, b.status].sort();
  ok(statuses[0] === 200 && statuses[1] === 402, `one preimage sent twice at once: exactly one 200 (${statuses})`);
  const winner = a.status === 200 ? a : b;
  const loser = a.status === 200 ? b : a;
  const rcpt = winner.headers.get("payment-receipt");
  ok(rcpt && Buffer.from(rcpt, "base64url").toString().includes(row.paymentHash), "the 200 carries a Payment-Receipt naming the payment hash");
  const lb = await loser.json();
  ok(/already paid/.test(lb.detail || "") && lb.type.endsWith("invalid-challenge"), "the second send is told the invoice already paid for a request");
  ok(t.runs() === 1, "the handler ran once");
  const third = await fetch(`${srv.base}/api/tool`, { headers: { Authorization: cred } });
  ok(third.status === 402, "a later replay of the spent proof is refused");
  ok((await t.store.get(row.paymentHash)).surface === "mpp", "the spent row names its surface");
  await new Promise((r) => setTimeout(r, 30));
  ok((await t.store.get(row.paymentHash)).outcome === "served", "the served invoice row is the sale's record (outcome served)");
  // The sale record keeps the request's country (for the records), from the CDN header only.
  const cch = lightningChallenge((await fetch(`${srv.base}/api/tool`)).headers.get("www-authenticate"));
  const crow = await t.store.get(cch.request.methodDetails.paymentHash);
  const cpre = t.wallet.__markPaid(crow.walletId);
  seen.push(cpre);
  const cres = await fetch(`${srv.base}/api/tool`, { headers: { Authorization: credentialFor(cch, cpre), "x-test-country": "US" } });
  await cres.text();
  const sold = await t.store.get(crow.paymentHash);
  ok(cres.status === 200 && sold.country === "US" && sold.sats === crow.sats && sold.usdQuote === 0.01 && sold.rateUsd === RATE && sold.consumedAt, "a Lightning sale's record carries the IP country, the sats, the USD quote and the rate");
  const bad = lightningChallenge((await fetch(`${srv.base}/api/tool`)).headers.get("www-authenticate"));
  const brow = await t.store.get(bad.request.methodDetails.paymentHash);
  const bpre = t.wallet.__markPaid(brow.walletId);
  seen.push(bpre);
  await (await fetch(`${srv.base}/api/tool`, { headers: { Authorization: credentialFor(bad, bpre), "x-test-country": "us; drop" } })).text();
  ok((await t.store.get(brow.paymentHash)).country === null, "a country value that is not two capital letters is not stored");

  // ---- a proof for another challenge's invoice.
  const rA = lightningChallenge((await fetch(`${srv.base}/api/tool`)).headers.get("www-authenticate"));
  const rB = lightningChallenge((await fetch(`${srv.base}/api/tool`)).headers.get("www-authenticate"));
  const preA = t.wallet.__markPaid((await t.store.get(rA.request.methodDetails.paymentHash)).walletId);
  seen.push(preA);
  const cross = await fetch(`${srv.base}/api/tool`, { headers: { Authorization: credentialFor(rB, preA) } });
  ok(cross.status === 402 && /does not hash/.test((await cross.json()).detail), "a preimage presented under another challenge is refused");
  ok(!(await t.store.get(rA.request.methodDetails.paymentHash)).consumedAt, "and the paid invoice is not spent by it");
  // A forged challenge naming the paid invoice is refused by the HMAC.
  const forged = { ...rB, request: { ...rB.request, methodDetails: { ...rB.request.methodDetails, paymentHash: rA.request.methodDetails.paymentHash, invoice: rA.request.methodDetails.invoice } } };
  const fr = await fetch(`${srv.base}/api/tool`, { headers: { Authorization: credentialFor(forged, preA) } });
  ok(fr.status === 402 && /not issued by this server/.test((await fr.json()).detail), "a challenge rewritten to name another invoice fails our HMAC");
  const goodA = await fetch(`${srv.base}/api/tool`, { headers: { Authorization: credentialFor(rA, preA) } });
  ok(goodA.status === 200, "control: the same preimage under its own challenge is served");

  // ---- amount: a cheaper route's invoice presented on a dearer route.
  const cheapCh = lightningChallenge((await fetch(`${srv.base}/api/tool`)).headers.get("www-authenticate"));
  const cheapPre = t.wallet.__markPaid((await t.store.get(cheapCh.request.methodDetails.paymentHash)).walletId);
  seen.push(cheapPre);
  const short = await fetch(`${srv.base}/api/dear`, { headers: { Authorization: credentialFor(cheapCh, cheapPre) } });
  const sb = await short.json();
  ok(short.status === 402 && sb.type.endsWith("payment-insufficient") && sb.details?.spent === false, "an invoice quoted under the route's price is refused and not spent");
  ok(!(await t.store.get(cheapCh.request.methodDetails.paymentHash)).consumedAt, "the short invoice stays unspent (usable on a route at its price)");
  ok((await fetch(`${srv.base}/api/tool`, { headers: { Authorization: credentialFor(cheapCh, cheapPre) } })).status === 200, "control: the same proof pays a route at its quoted price");

  // ---- a failure after the charge is owed.
  const fch = lightningChallenge((await fetch(`${srv.base}/api/fails`)).headers.get("www-authenticate"));
  const frow = await t.store.get(fch.request.methodDetails.paymentHash);
  const fpre = t.wallet.__markPaid(frow.walletId);
  seen.push(fpre);
  const fres = await fetch(`${srv.base}/api/fails`, { headers: { Authorization: credentialFor(fch, fpre) } });
  const fbody = await fres.json();
  ok(fbody.charged === true && fbody.refundOwed === true && !/not charged|nothing was charged/i.test(JSON.stringify(fbody)) && fbody.paymentHash === frow.paymentHash && /refund-claim/.test(fbody.refundClaim), "the failure answer says the payment was taken and is owed, and drops the handler's not-charged sentence");
  await new Promise((r) => setTimeout(r, 50));
  const debt = t.owed.find((o) => o.tx === frow.paymentHash);
  ok(fres.status === 500 && debt && debt.network === "lightning" && debt.wire === "mpp-lightning" && debt.httpStatus === 500 && debt.priceUsd === 0.01 && /sats=\d+/.test(debt.note), "a 500 after the charge is booked owed (network lightning, the USD quote, the sats in the note)");
  ok(!fres.headers.get("payment-receipt"), "a failed answer carries no receipt");
  ok(t.failures.some(([s, st]) => s === "fails" && st === 500), "and counted as a charged failure");
  ok((await t.store.get(frow.paymentHash)).outcome === "owed:500", "the invoice row records the outcome");

  // ---- an expired invoice presented with its proof.
  const ech = lightningChallenge((await fetch(`${srv.base}/api/tool`)).headers.get("www-authenticate"));
  const erow = await t.store.get(ech.request.methodDetails.paymentHash);
  const epre = t.wallet.__markPaid(erow.walletId);
  seen.push(epre);
  clock = erow.expiresAt + 61_000;
  await rateHolder.refresh();
  // The challenge itself is past its expiry too; mppx refuses nothing here: the rail decides.
  const eres = await fetch(`${srv.base}/api/tool`, { headers: { Authorization: credentialFor(ech, epre) } });
  const eb = await eres.json();
  ok(eres.status === 402 && eb.type.endsWith("payment-expired") && eb.details?.charged === true && eb.details?.owed === true, "an expired invoice's proof: 402 payment-expired, charged and owed");
  ok(t.owed.some((o) => o.tx === erow.paymentHash && /expired/.test(o.note)), "the expired-but-paid invoice is booked owed");
  ok((await t.store.get(erow.paymentHash)).consumedAt, "and spent, so it is booked once");
  const eAgain = await fetch(`${srv.base}/api/tool`, { headers: { Authorization: credentialFor(ech, epre) } });
  ok(eAgain.status === 402 && t.owed.filter((o) => o.tx === erow.paymentHash).length === 1, "sending it again books nothing more");
  clock = Date.now();
  await rateHolder.refresh();

  // ---- withhold list.
  for (const p of ["/api/me", "/api/seller", "/api/long", "/api/cheap", "/ref/tool"]) {
    const r = await fetch(`${srv.base}${p}`);
    ok(r.status === 402 && !lightningChallenge(r.headers.get("www-authenticate")) && /method="evm"/.test(r.headers.get("www-authenticate")), `${p}: no lightning challenge, the rest of the 402 unchanged`);
  }
  const wch = lightningChallenge((await fetch(`${srv.base}/api/tool`)).headers.get("www-authenticate"));
  const wpre = t.wallet.__markPaid((await t.store.get(wch.request.methodDetails.paymentHash)).walletId);
  seen.push(wpre);
  const wres = await fetch(`${srv.base}/api/me`, { headers: { Authorization: credentialFor(wch, wpre) } });
  const wb = await wres.json();
  ok(wres.status === 402 && wb.details?.spent === false && /identity-bound/.test(wb.detail), "a proof on an identity-bound route is refused before it is spent");
  ok(lightningOfferRefusal({ priceUsd: 0.01, verifiedSenderRequired: true }) && lightningOfferRefusal({ priceUsd: 0.004 }) && !lightningOfferRefusal({ priceUsd: 0.005 }), "spends-before-settlement and under-floor routes are withheld; the floor itself is offered");
  ok(/outlives/.test(lightningOfferRefusal({ priceUsd: 0.01, lastingEffect: true }) || ""), "a route whose effect outlives the answer (route-execute, memory writes, attest) is withheld");

  // ---- never limit buyers: the budget and the rate only drop Lightning.
  const bud = createMintBudget({ perIpPerMin: 2, perMin: 100, now });
  ok(await bud.take("a") && await bud.take("a") && !(await bud.take("a")) && await bud.take("b"), "the mint budget is per address");
  // Shared across replicas: two processes' budgets on one store count together
  // (the memory backend stands in for Redis, the same interface), and a store
  // that does not answer leaves each process its own windows.
  {
    const { createMemoryLimits } = await import("../src/shared-limits.js");
    const store = createMemoryLimits();
    const r1 = createMintBudget({ perIpPerMin: 3, perMin: 4, now, shared: store });
    const r2 = createMintBudget({ perIpPerMin: 3, perMin: 4, now, shared: store });
    const ipRun = [await r1.take("x"), await r2.take("x"), await r1.take("x"), await r2.take("x")];
    ok(JSON.stringify(ipRun) === "[true,true,true,false]", `one address's invoices are counted across both replicas (${ipRun})`);
    const glob = [await r2.take("y"), await r1.take("z")];
    ok(JSON.stringify(glob) === "[true,false]", `the global budget is the service's, not each replica's (${glob})`);
    const conc = createMintBudget({ perIpPerMin: 5, perMin: 5, now, shared: createMemoryLimits() });
    const conc2 = createMintBudget({ perIpPerMin: 5, perMin: 5, now, shared: undefined });
    const many = await Promise.all(Array.from({ length: 8 }, (_, i) => conc.take(`c${i}`)));
    ok(many.filter(Boolean).length === 5, `eight mints at once on one shared budget of five grant five (${many.filter(Boolean).length})`);
    const down = { windowAdd: async () => { throw new Error("down"); }, windowRemove: async () => ({ ok: true }) };
    const d = createMintBudget({ perIpPerMin: 1, perMin: 10, now, shared: down });
    ok(await d.take("q") && !(await d.take("q")) && d.counts().sharedUnread === 1 && (await conc2.take("q")), "a store that does not answer leaves the process's own windows deciding");
  }
  const noRate = createBtcUsdRate({ sources: [{ name: "down", read: async () => { throw new Error("down"); } }], now });
  await noRate.refresh();
  const t2 = build({ rate: noRate });
  const s2 = await listen(t2.app);
  const nr = await fetch(`${s2.base}/api/tool`);
  ok(nr.status === 402 && !lightningChallenge(nr.headers.get("www-authenticate")) && /method="evm"/.test(nr.headers.get("www-authenticate")), "no fresh rate: the 402 goes out without the lightning challenge, everything else unchanged");
  t2.wallet.__setDown(true);
  await s2.close();
  const t3 = build();
  t3.wallet.__setDown(true);
  const s3 = await listen(t3.app);
  const wd = await fetch(`${s3.base}/api/tool`);
  ok(wd.status === 402 && !lightningChallenge(wd.headers.get("www-authenticate")), "wallet down: the 402 goes out without the lightning challenge");
  await s3.close();

  // ---- the preimage never reaches a log line.
  const leaked = logged.filter((l) => seen.some((p) => p && l.includes(p)));
  ok(seen.length >= 6 && leaked.length === 0, `no preimage in any of ${logged.length} log lines`);
  const allOwedNotes = t.owed.map((o) => JSON.stringify(o)).join("\n");
  ok(!seen.some((p) => allOwedNotes.includes(p)), "no preimage in any owed row");
} finally {
  await srv.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
