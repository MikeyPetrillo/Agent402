#!/usr/bin/env node
// The Lightning rail's parts, offline:
//
//   node scripts/test-lightning-units.js
//
// - BOLT11: the specification's own vectors decode (amount, payment hash,
//   description hash, the payee recovered from the signature); a flipped
//   character, a mixed case, a sub-millisatoshi amount, a wrong `n` field and
//   a second payment hash are refused; our encoder round-trips.
// - The BTC/USD rate: median of fresh sources, two sources apart refused, a
//   stale read withheld (no rate), a large move held for a second read,
//   whole sats rounded up (never zero). Rates are drawn at random.
// - The switch: off with any setting missing (names only); the test wallet
//   refused in production; lnbtc mainnet only.
// - The wallet adapter over a stub SDK; an error is reduced to its class (no
//   seed or key text survives).
// - Refunds: a claim is matched by the preimage's hash and needs the buyer's offerProof; the operator send
//   pays the claimed invoice once (idempotent per row) and marks the row paid,
//   and a failed send puts it back to owed.
// - The read-back of minted, never-spent, expired invoices books a paid one
//   owed once and closes the rest.
import "./lib/offline-stores.js";
import { waitUntil } from "./lib/wait-until.js";
import { randomBytes, randomInt, createHash } from "node:crypto";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const B = await import("../src/bolt11.js");
const R = await import("../src/btc-usd-rate.js");
const C = await import("../src/lightning-config.js");
const W = await import("../src/lightning-wallet.js");
const S = await import("../src/lightning-invoices.js");
const F = await import("../src/lightning-refunds.js");
const L = await import("../src/lightning-rail.js");

// ---- BOLT11.
{
  const spec = "lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql";
  const d = B.decodeBolt11(spec);
  ok(d && d.network === "mainnet" && d.amountMsat === null && d.paymentHash === "0001020304050607080900010203040506070809000102030405060708090102" && d.description === "Please consider supporting this project" && d.payee === "03e7156ae33b0a208d0744199163177e909e80176e55d97a2f221ede0f934dd9ad", "BOLT11 spec vector: fields and the payee recovered from the signature");
  const lnbtc = "lnbc250n1pj48ugqpp54y3u9s8ylemsv8l3ewyzzu0klhujvuvmkl6llchq23vy8rzjsf0qsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygshp5p4nz8am4uqj4q8a87z3sk4x6yk4dv2mvel34epw68qqkwy0xcqvqxqzfvcqpjr4rx6ls6j5rpwknuea64evlk7yfx56wmqcer5eerekdsn9tlv6v4ex9mlz5dtm9qapl3svwlqcf7837dmjkru9z9w4h2rvm0md52w2sqxrwu5f";
  const e = B.decodeBolt11(lnbtc);
  ok(e && e.amountMsat === 25000n && e.expirySeconds === 300 && e.descriptionHash === "0d6623f775e025501fa7f0a30b54da25aad62b6ccfe35c85da38016711e6c018" && e.payee === "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "lnbtc scheme vector: 25000 msat, expiry 300, description hash, payee");
  ok(B.decodeBolt11(spec.slice(0, 40) + (spec[40] === "q" ? "p" : "q") + spec.slice(41)) === null, "a flipped character fails the checksum");
  ok(B.decodeBolt11(spec.slice(0, 10).toUpperCase() + spec.slice(10)) === null, "a mixed-case invoice is refused");
  ok(B.paymentHashOfPreimage("0001020304050607080900010203040506070809000102030405060708090102") === "a923c2c0e4fe77061ff1cb882171f6fdf926719bb7f5ffe2e05458438c52825e" && B.paymentHashOfPreimage("ABCD") === null && B.paymentHashOfPreimage("00".repeat(31)) === null, "a preimage hashes only when it is 64 lowercase hex");
  const key = randomBytes(32), hash = randomBytes(32).toString("hex");
  const inv = B.encodeBolt11({ network: "regtest", amountMsat: 1234000n, paymentHash: hash, description: "x", expirySeconds: 600, privateKey: key });
  const di = B.decodeBolt11(inv);
  ok(di && di.network === "regtest" && di.amountMsat === 1234000n && di.paymentHash === hash && di.expirySeconds === 600, "our encoder round-trips (regtest, amount, hash, expiry)");
  const withN = B.encodeBolt11({ network: "mainnet", amountMsat: 1000n, paymentHash: hash, description: "x", privateKey: key, includePayee: true });
  ok(B.decodeBolt11(withN)?.payeeFromN === true, "an invoice naming its payee (n) decodes when the signature matches it");
  const other = randomBytes(32);
  const { publicKeyOf } = await import("../src/secp256k1-recover.js");
  const lying = B.encodeBolt11({ network: "mainnet", amountMsat: 1000n, paymentHash: hash, description: "x", privateKey: key, extraFields: [["n", (() => { const b = Buffer.from(publicKeyOf(other), "hex"); let acc = 0, bits = 0; const out = []; for (const x of b) { acc = ((acc << 8) | x) & 0xffff; bits += 8; while (bits >= 5) { bits -= 5; out.push((acc >>> bits) & 31); } } if (bits) out.push((acc << (5 - bits)) & 31); return out; })()]] });
  ok(B.decodeBolt11(lying) === null, "an `n` field naming another key than the signer's is refused");
  const twoHashes = B.encodeBolt11({ network: "mainnet", amountMsat: 1000n, paymentHash: hash, description: "x", privateKey: key, extraFields: [["p", Array.from({ length: 52 }, () => 0)]] });
  ok(B.decodeBolt11(twoHashes) === null, "an invoice with two payment hashes is refused");
  ok(B.decodeBolt11(B.encodeBolt11({ network: "mainnet", amountMsat: 1n, paymentHash: hash, description: "x", privateKey: key })).amountMsat === 1n, "a one-millisatoshi amount (pico units) round-trips");
  ok(B.decodeBolt11("lnbc15p1" + "q".repeat(120)) === null, "a sub-millisatoshi amount is refused");
}

// ---- The rate.
{
  const base = randomInt(20_000, 200_000);
  let t = Date.now();
  const src = (usd, ageMs = 0, fails = false) => ({ name: `s${usd}`, read: async () => { if (fails) throw new Error("down"); return { usd, at: t - ageMs }; } });
  const two = R.createBtcUsdRate({ sources: [src(base), src(base * 1.01)], now: () => t });
  await two.refresh();
  ok(Math.abs(two.current().usd - base * 1.005) < 1e-6 && two.current().sources === 2 && two.word() === "fresh", "two fresh sources: their median");
  const apart = R.createBtcUsdRate({ sources: [src(base), src(base * 1.05)], now: () => t, log: () => {} });
  await apart.refresh();
  ok(apart.current() === null && apart.word() === "stale" && /disagree/.test(apart.lastError()), "two sources further apart than the spread: no rate");
  const old = R.createBtcUsdRate({ sources: [src(base, 16 * 60_000)], now: () => t });
  await old.refresh();
  ok(old.current() === null, "a source read older than the freshness window is not used");
  const one = R.createBtcUsdRate({ sources: [src(base), src(0, 0, true)], now: () => t });
  await one.refresh();
  ok(one.current()?.usd === base && one.current().sources === 1, "one source down: the other fresh source alone");
  let px = base;
  const mover = R.createBtcUsdRate({ sources: [{ name: "m", read: async () => ({ usd: px, at: t }) }], now: () => t });
  await mover.refresh();
  px = base * 1.4;
  await mover.refresh();
  ok(mover.current().usd === base, "a large move is held for a second read");
  await mover.refresh();
  ok(mover.current().usd === px, "and taken when the second read confirms it");
  t += 16 * 60_000;
  ok(mover.current() === null && mover.word() === "stale", "with no refresh the rate goes stale and Lightning is withheld");
  ok(R.usdToSats(0.01, base) === Math.ceil(0.01 / base * 1e8) && R.usdToSats(1e-9, base) === 1 && R.usdToSats(0, base) === null, "sats are rounded up, at least one, never for zero");
  const insane = R.createBtcUsdRate({ sources: [src(5)], now: () => t });
  await insane.refresh();
  ok(insane.current() === null, "a rate outside the sane band is not used");
}

// ---- The aggregator read counts against the shared CoinGecko budget.
{
  const saved = { key: process.env.COINGECKO_API_KEY, max: process.env.COINGECKO_DAILY_MAX, fetch: globalThis.fetch };
  process.env.COINGECKO_API_KEY = "suite-placeholder";
  process.env.COINGECKO_DAILY_MAX = "2";
  const base = randomInt(20_000, 200_000);
  let upstream = 0;
  globalThis.fetch = async (url) => {
    if (!/coingecko\.com/.test(String(url))) throw new Error(`unexpected read ${url}`);
    upstream++;
    return new Response(JSON.stringify({ bitcoin: { usd: base, last_updated_at: Math.floor(Date.now() / 1000) } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const { cgTakeCounts } = await import("../src/tools/coingecko-rate.js");
    const aggregator = R.DEFAULT_RATE_SOURCES.find((x) => x.name === "aggregator");
    const before = cgTakeCounts();
    const first = await aggregator.read();
    const after = cgTakeCounts();
    ok(first.usd === base && upstream === 1 && after.local + after.shared + after.fallback === before.local + before.shared + before.fallback + 1, "the aggregator read takes one token of the shared CoinGecko budget");
    await aggregator.read();
    let refused = null;
    try { await aggregator.read(); } catch (e) { refused = e; }
    ok(refused && /budget spent \(day\)/.test(refused.message) && upstream === 2, `past COINGECKO_DAILY_MAX the read is refused before any upstream call (${refused?.message}; ${upstream} reads)`);
    const oracle = { name: "oracle", read: async () => ({ usd: base, at: Date.now() }) };
    const holder = R.createBtcUsdRate({ sources: [aggregator, oracle], log: () => {} });
    await holder.refresh();
    ok(holder.current()?.usd === base && holder.current().sources === 1 && upstream === 2, "a spent budget is a source that did not answer: the rate comes from the other source");
    const alone = R.createBtcUsdRate({ sources: [aggregator], log: () => {} });
    await alone.refresh();
    ok(alone.current() === null && alone.word() === "stale" && /no source answered/.test(alone.lastError()), "with no other source the rate stays stale, as on an upstream error");
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.key === undefined) delete process.env.COINGECKO_API_KEY; else process.env.COINGECKO_API_KEY = saved.key;
    if (saved.max === undefined) delete process.env.COINGECKO_DAILY_MAX; else process.env.COINGECKO_DAILY_MAX = saved.max;
  }
}

// ---- The switch.
{
  const WALLET_SECRET = "k".repeat(40);
  const full = { MPP_LIGHTNING: "on", LIGHTNING_WALLET_URL: "http://lightning-wallet.railway.internal:8080", LIGHTNING_WALLET_SECRET: WALLET_SECRET, LIGHTNING_NETWORK: "mainnet", MPP_SECRET_KEY: "s", STATE_DATABASE_URL: "postgres://x" };
  ok(C.mppLightningEnabled(full), "every setting present: on");
  for (const k of Object.keys(full)) {
    const e = { ...full }; delete e[k];
    ok(!C.mppLightningEnabled(e) && C.mppLightningMissing(e).some((m) => m.includes(k)), `${k} missing: off, and named`);
  }
  ok(!C.mppLightningEnabled({ ...full, LIGHTNING_WALLET_SECRET: "short" }), "a signing secret under 32 characters: off");
  ok(!C.mppLightningEnabled({ ...full, LIGHTNING_WALLET_URL: "http://u:p@lightning-wallet.railway.internal:8080" }) && !C.mppLightningEnabled({ ...full, LIGHTNING_WALLET_URL: "file:///tmp/x" }), "a wallet address with credentials, or not http(s): off");
  const seedOnly = { ...full, LIGHTNING_WALLET_URL: "", LIGHTNING_WALLET_SECRET: "", LIGHTNING_WALLET_MNEMONIC: "word ".repeat(12).trim() };
  ok(!C.mppLightningEnabled(seedOnly), "a seed on this server is not a wallet: off (the seed belongs in the wallet service)");
  const strayLines = C.lightningBootLines({ ...full, LIGHTNING_WALLET_MNEMONIC: "word ".repeat(12).trim() }).join("\n");
  ok(/LIGHTNING_WALLET_MNEMONIC is set on this server and is never read here/.test(strayLines) && !strayLines.includes("word word"), "a seed set on this server is named in a boot line (never its value)");
  ok(!C.mppLightningEnabled({ ...full, LIGHTNING_NETWORK: "testnet4" }), "an unknown network: off");
  ok(!C.mppLightningEnabled({ ...full, MPP_LIGHTNING: "true" }), "only `on` switches it on");
  ok(!C.mppLightningEnabled({ ...full, LIGHTNING_WALLET_MNEMONIC: "test-fake:x", NODE_ENV: "production" }), "the test wallet is refused in production");
  ok(!C.mppLightningEnabled({ ...full, STATE_DATABASE_URL: "", LIGHTNING_MEMORY_STORE: "on" }), "the memory store is the test wallet's only");
  ok(C.x402LnbtcEnabled({ ...full, X402_LNBTC: "on" }) && !C.x402LnbtcEnabled({ ...full, X402_LNBTC: "on", LIGHTNING_NETWORK: "regtest" }), "x402 lnbtc: mainnet only");
  ok(!C.x402LnbtcEnabled(full) && !C.l402Enabled(full), "lnbtc and L402 are off without their own switches");
  const lines = C.lightningBootLines({ ...full, MPP_LIGHTNING: "" }).join("\n");
  ok(!lines.includes(WALLET_SECRET) && !lines.includes("postgres://"), "boot lines carry names, never a value");
  ok(C.lightningInvoiceExpirySeconds({ LIGHTNING_INVOICE_EXPIRY_SECONDS: "99999" }) === 900 && C.lightningInvoiceExpirySeconds({}) === 600 && C.lightningMinPriceUsd({}) === 0.005, "expiry clamped (default 600, at most 900); floor $0.005");
}

// ---- The wallet adapter (it lives in the wallet service, services/lightning-wallet).
{
  const A = await import("../services/lightning-wallet/spark-adapter.js");
  const calls = [];
  const sdk = {
    createLightningInvoice: async (a) => { calls.push(["create", a]); return { id: "rr1", invoice: { encodedInvoice: "lnbcrt1x", paymentHash: "AB".repeat(32), createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() } }; },
    getLightningReceiveRequest: async (id) => ({ id, status: id === "paid" ? "TRANSFER_COMPLETED" : "INVOICE_CREATED", invoice: { expiresAt: new Date(Date.now() - 1000).toISOString() } }),
    payLightningInvoice: async (a) => { calls.push(["pay", a]); return { id: "s1", status: "TRANSFER_COMPLETED", paymentPreimage: "AA".repeat(32) }; },
    getBalance: async () => ({ satsBalance: { available: 1500n, owned: 1500n, incoming: 20n } }),
  };
  const w = A.adaptSparkWallet(sdk, { network: "mainnet" });
  const inv = await w.createInvoice({ amountSats: 21, memo: "m", expirySeconds: 600 });
  ok(inv.id === "rr1" && inv.paymentHash === "ab".repeat(32) && calls[0][1].amountSats === 21 && calls[0][1].expirySeconds === 600, "create: amount and expiry passed, the hash lowercased");
  await w.createInvoice({ amountSats: 21, descriptionHash: "cd".repeat(32) });
  ok(calls[1][1].descriptionHash === "cd".repeat(32) && !("memo" in calls[1][1]), "create with a description hash sends no memo (they are exclusive)");
  ok(await w.invoiceStatus("paid") === "paid" && await w.invoiceStatus("other") === "expired", "status: paid, and an unpaid past its expiry reads expired");
  const sent = await w.payInvoice({ invoice: "lnbc1", maxFeeSats: 5, idempotencyKey: "refund:1" });
  ok(sent.status === "paid" && sent.preimage === "aa".repeat(32) && calls[2][1].transferId === A.uuidOf("refund:1") && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(calls[2][1].transferId), "pay: one transfer id per idempotency key (a UUID)");
  const b = await w.balanceSats();
  ok(b.available === 1500 && b.incoming === 20, "balance: available and incoming sats");
  const secret = "abandon ".repeat(11) + "about";
  ok(W.walletErrorClass(Object.assign(new Error(`bad seed ${secret}`), { name: "ValidationError" })) === "ValidationError" && !W.walletErrorClass(new Error(secret)).includes("abandon"), "an error is reduced to its class name, never its text");
}

// ---- A Lightning send whose outcome the SDK cannot establish (SDK 0.17.0
// throws SparkSendOutcomeUnknownError where 0.16.0 reported FAILED) reads
// pending, never failed, so a refund row whose send may have landed is never
// released as owed again (a second send would pay the buyer twice).
{
  const A = await import("../services/lightning-wallet/spark-adapter.js");
  class SparkSendOutcomeUnknownError extends Error { constructor(transferId) { super(`Send outcome unknown for transfer ${transferId}`); this.name = this.constructor.name; this.transferId = transferId; } }
  const sdkThat = (pay) => ({ payLightningInvoice: pay });
  const unknown = A.adaptSparkWallet(sdkThat(async (a) => { throw new SparkSendOutcomeUnknownError(a.transferId); }), { network: "regtest" });
  const u = await unknown.payInvoice({ invoice: "lnbcrt1", maxFeeSats: 5, idempotencyKey: "refund:3:ab" });
  ok(u.status === "pending" && u.id === A.uuidOf("refund:3:ab"), `an unknown send outcome reads pending under its transfer id (${JSON.stringify(u)})`);
  const failed = A.adaptSparkWallet(sdkThat(async () => ({ id: "s2", status: "LIGHTNING_PAYMENT_FAILED" })), { network: "regtest" });
  ok((await failed.payInvoice({ invoice: "lnbcrt1", idempotencyKey: "k" })).status === "failed", "CONTROL: a send the SDK reports failed still reads failed");
  const other = A.adaptSparkWallet(sdkThat(async () => { throw Object.assign(new Error("refused"), { name: "SparkLightningSendRefusedError" }); }), { network: "regtest" });
  let thrown = null;
  try { await other.payInvoice({ invoice: "lnbcrt1", idempotencyKey: "k" }); } catch (e) { thrown = e; }
  ok(thrown?.name === "SparkLightningSendRefusedError", "CONTROL: any other SDK error is thrown as before");
  // Through the refund send: the row stays sending and is never released.
  const store = S.createLightningInvoiceStore({ memory: true });
  const key = randomBytes(32);
  const paymentHash = randomBytes(32).toString("hex");
  const refundInvoice = B.encodeBolt11({ network: "regtest", amountMsat: 30_000n, paymentHash: randomBytes(32).toString("hex"), description: "r", expirySeconds: 2 * 86400, privateKey: key });
  await store.record({ paymentHash, network: "regtest", invoice: "lnbcrt300n1x", sats: 30, usdQuote: 0.01, rateUsd: 40000, rateAt: Date.now(), slug: "t", walletId: "w1", createdAt: Date.now(), expiresAt: Date.now() + 600_000 });
  ok(await store.setRefundInvoice(paymentHash, refundInvoice) && (await store.get(paymentHash))?.refundInvoice === refundInvoice, "control: the refund invoice is on file");
  const rows = [{ id: 11, evidence: paymentHash, network: "lightning", status: "owed" }];
  let released = 0, paid = 0;
  const ledger = {
    listRefunds: ({ status }) => rows.filter((r) => r.status === status),
    claimRefundForSend: async (id) => { const r = rows.find((x) => x.id === id && x.status === "owed"); if (!r) return false; r.status = "sending"; return true; },
    markRefundPaid: async () => { paid++; return true; },
    releaseStuckSend: async (id) => { released++; rows.find((x) => x.id === id).status = "owed"; return true; },
  };
  const sent = await F.sendLightningRefund({ id: 11 }, { store, wallet: unknown, ...ledger });
  ok(sent.status === 202 && sent.body.refund === "sending" && rows[0].status === "sending" && released === 0 && paid === 0, `a refund whose send outcome is unknown stays sending and is never released as owed (${sent.status} ${rows[0].status})`);
  rows[0].status = "owed";
  const ctl = await F.sendLightningRefund({ id: 11 }, { store, wallet: failed, ...ledger });
  ok(ctl.status === 502 && rows[0].status === "owed" && released === 1, "CONTROL: a send the SDK reports failed releases the row as owed, as before");
}

// ---- Refunds.
{
  const store = S.createLightningInvoiceStore({ memory: true });
  const wallet = W.createFakeLightningWallet({ seed: "refunds", network: "regtest" });
  const offer = await wallet.createInvoice({ amountSats: 50, memo: "t", expirySeconds: 600 });
  const pre = wallet.__markPaid(offer.id);
  await store.record({ paymentHash: offer.paymentHash, network: "regtest", challengeId: "challenge-1", invoice: offer.invoice, sats: 50, usdQuote: 0.02, rateUsd: 40000, rateAt: Date.now(), slug: "t", walletId: offer.id, createdAt: Date.now(), expiresAt: Date.now() + 600_000 });
  const rows = [{ id: 7, evidence: offer.paymentHash, network: "lightning", status: "owed", priceUsd: 0.02 }];
  const refundByEvidence = (h) => rows.find((r) => r.evidence === h) || null;
  const key = randomBytes(32);
  const rinv = B.encodeBolt11({ network: "regtest", amountMsat: 50_000n, paymentHash: randomBytes(32).toString("hex"), description: "r", expirySeconds: 2 * 86400, privateKey: key });
  const shortLived = B.encodeBolt11({ network: "regtest", amountMsat: 50_000n, paymentHash: randomBytes(32).toString("hex"), description: "r", expirySeconds: 3600, privateKey: key });
  const mainnet = B.encodeBolt11({ network: "mainnet", amountMsat: 50_000n, paymentHash: randomBytes(32).toString("hex"), description: "r", expirySeconds: 2 * 86400, privateKey: key });
  const deps = { store, refundByEvidence, network: "regtest", secret: randomBytes(16).toString("hex") };
  {
    const bare = await wallet.createInvoice({ amountSats: 50, memo: "t", expirySeconds: 600 });
    await store.record({ paymentHash: bare.paymentHash, network: "regtest", invoice: bare.invoice, sats: 50, usdQuote: 0.02, rateUsd: 40000, rateAt: Date.now(), slug: "t", walletId: bare.id, createdAt: Date.now(), expiresAt: Date.now() + 600_000 });
    const barePre = wallet.__markPaid(bare.id);
    const got = [];
    for (const offerProof of [undefined, null, "", "null", {}, [], "challenge-1"]) got.push((await F.judgeRefundClaim({ preimage: barePre, offerProof, invoice: rinv }, { ...deps, refundByEvidence: () => ({ status: "owed" }) })).status);
    ok(got.every((x) => x === 403), `a row with no challenge id is not claimable by its preimage (${got})`);
    const noKey = { paymentHash: bare.paymentHash, challengeId: "x" };
    ok(!F.offerProofMatches("x", noKey, "") && !F.offerProofMatches(F.lightningRefundToken(bare.paymentHash, ""), noKey, ""), "with no server secret nothing matches");
  }
  ok((await F.judgeRefundClaim({ preimage: pre, offerProof: "challenge-1", invoice: shortLived }, deps)).status === 400, "a refund invoice that expires within a day is refused (refunds are sent by hand)");
  ok((await F.judgeRefundClaim({ preimage: pre, offerProof: "challenge-1", invoice: mainnet }, deps)).status === 400, "a refund invoice for another network is refused");
  ok((await F.judgeRefundClaim({ preimage: pre, offerProof: "challenge-1", invoice: offer.invoice }, deps)).status === 400, "the paid invoice itself is not a refund invoice");
  const j = await F.judgeRefundClaim({ preimage: pre, offerProof: "challenge-1", invoice: rinv }, deps);
  ok(j.status === 200 && (await store.get(offer.paymentHash)).refundInvoice === rinv, "a claim by the preimage and the challenge id stores the refund invoice");
  {
    const L = await import("../src/l402.js");
    const row = await store.get(offer.paymentHash), k = L.l402RootKey(deps.secret);
    const mac = (paymentHash, rootKey) => L.mintL402Macaroon({ paymentHash, expiresAt: Date.now() - 86_400_000, rootKey });
    ok(F.offerProofMatches(mac(offer.paymentHash, k), row, deps.secret) && !F.offerProofMatches(mac(offer.paymentHash, randomBytes(32)), row, deps.secret) && !F.offerProofMatches(mac(randomBytes(32).toString("hex"), k), row, deps.secret), "an L402 macaroon past its expiry still claims its own payment; a forged one or another payment's does not");
  }
  const state = { claimed: 0, paid: null, released: null };
  const ledger = {
    listRefunds: () => rows.filter((r) => r.status === "owed"),
    claimRefundForSend: async (id) => { const r = rows.find((x) => x.id === id && x.status === "owed"); if (!r) return false; r.status = "sending"; state.claimed++; return true; },
    markRefundPaid: async (id, tx) => { const r = rows.find((x) => x.id === id); r.status = "paid"; state.paid = tx; return true; },
    releaseStuckSend: async (id) => { const r = rows.find((x) => x.id === id); r.status = "owed"; state.released = id; return true; },
  };
  const poor = await F.sendLightningRefund({ id: 7 }, { store, wallet: W.createFakeLightningWallet({ seed: "empty", network: "regtest" }), ...ledger });
  ok(poor.status === 502 && rows[0].status === "owed" && state.released === 7, "a failed send puts the row back to owed");
  const dry = await F.sendLightningRefund({ id: 7, dryRun: true }, { store, wallet, ...ledger });
  ok(dry.status === 200 && dry.body.dryRun && wallet.__sent.length === 0, "the dry run sends nothing");
  const s1 = await F.sendLightningRefund({ id: 7 }, { store, wallet, ...ledger });
  ok(s1.status === 200 && rows[0].status === "paid" && /^[0-9a-f]{64}$/.test(state.paid) && wallet.__sent.length === 1 && wallet.__sent[0].sats === 50, "the send pays the claimed invoice the sats paid, and the row is marked paid with the send's proof");
  const s2 = await F.sendLightningRefund({ id: 7 }, { store, wallet, ...ledger });
  ok(s2.status === 404 && wallet.__sent.length === 1, "a paid row is never sent again");
}

// ---- Held: a proof the region block refused (src/lightning-hold.js).
{
  const store = S.createLightningInvoiceStore({ memory: true });
  const wallet = W.createFakeLightningWallet({ seed: "held", network: "regtest" });
  let t = Date.now();
  const mint = async () => { const o = await wallet.createInvoice({ amountSats: 40, memo: "h", expirySeconds: 600 }); await store.record({ paymentHash: o.paymentHash, network: "regtest", invoice: o.invoice, sats: 40, usdQuote: 0.02, rateUsd: 50000, rateAt: t, slug: "s", walletId: o.id, createdAt: t, expiresAt: t + 600_000 }); return o; };
  const o = await mint();
  const pre = wallet.__markPaid(o.id);
  const owed = [];
  const rail = L.createLightningRail({ priceFor: () => ({ priceUsd: 0.01, slug: "s" }), store, walletOf: async () => wallet, rate: null, network: "regtest", surfaces: [], recordOwed: (r) => { owed.push(r); return true; }, now: () => t, log: () => {} });
  // The region block reads the proof on each surface and holds its invoice.
  const { lightningProofOf } = await import("../src/lightning-hold.js");
  const mppAuth = `Payment ${Buffer.from(JSON.stringify({ challenge: { method: "lightning" }, payload: { preimage: pre } })).toString("base64url")}`;
  ok(lightningProofOf({ headers: { authorization: mppAuth } })?.paymentHash === o.paymentHash && lightningProofOf({ headers: { authorization: `L402 ${"A".repeat(20)}:${pre}` } })?.surface === "l402" && lightningProofOf({ headers: { "payment-signature": Buffer.from(JSON.stringify({ accepted: { network: "lnbtc:000000000019d6689c085ae165831e93" }, payload: { preimage: pre } })).toString("base64") } })?.surface === "lnbtc", "the proof is read on every surface (MPP, L402, x402 lnbtc), as its payment hash");
  ok(lightningProofOf({ headers: { authorization: "Bearer x" } }) === null && lightningProofOf({ headers: { authorization: `Payment ${Buffer.from(JSON.stringify({ challenge: { method: "tempo" }, payload: { preimage: pre } })).toString("base64url")}` } }) === null, "anything else is not a Lightning proof");
  const geo = await import("../src/sanctioned-regions.js");
  const mw = geo.sanctionedRegionsMiddleware({ env: { SANCTIONS_GEO_BLOCK: "on" }, trustedOf: () => true, log: () => {}, lightningHold: (a) => rail.holdProof(a) });
  const call = (headers) => new Promise((resolve) => {
    const res = { statusCode: 200, headers: {}, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k] = v; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
    mw({ path: "/api/tool", method: "GET", headers, ip: "203.0.113.9" }, res, () => resolve({ status: "next" }));
  });
  const blocked = await call({ "cf-ipcountry": "CU", authorization: mppAuth });
  ok(blocked.status === 451 && blocked.body.held === true && blocked.body.charged === true && !JSON.stringify(blocked.body).includes(pre), "a paid proof from a blocked region: 451, held, charged, the preimage never echoed");
  const row = await store.get(o.paymentHash);
  ok(row.heldAt && row.outcome === "held:region" && row.country === "CU" && row.consumedAt, "the invoice row is held (outcome, country, time) and spent for nothing");
  const unknown = await call({ "cf-ipcountry": "CU", authorization: `L402 ${"A".repeat(20)}:${randomBytes(32).toString("hex")}` });
  ok(unknown.status === 451 && unknown.body.held === undefined && unknown.body.invoiceSpent === false && !("charged" in unknown.body), "a proof of no invoice of ours holds nothing, and says nothing was spent (no charged claim)");
  const served = await call({ "cf-ipcountry": "US", authorization: mppAuth });
  ok(served.status === "next", "CONTROL: the same request from a served region passes the block");
  ok((await store.held()).map((r) => r.paymentHash).includes(o.paymentHash), "the held list names it");
  // Held is never owed and never refunded.
  ok((await rail.admit({ method: "GET", path: "/api/tool", headers: {} }, { send() {}, once() {}, getHeader() {} }, { surface: "mpp", preimage: pre })).problem?.details?.reason === "held", "a held invoice pays for no request afterwards");
  t += 3_600_000;
  const back = await rail.reconcileOnce();
  ok(owed.length === 0 && back.owed === 0, "the read-back of unspent invoices never books a held invoice owed");
  const rows = [{ id: 9, evidence: o.paymentHash, network: "lightning", status: "owed", priceUsd: 0.02 }];
  const rinv = B.encodeBolt11({ network: "regtest", amountMsat: 40_000n, paymentHash: randomBytes(32).toString("hex"), description: "r", expirySeconds: 2 * 86400, privateKey: randomBytes(32) });
  const claim = await F.judgeRefundClaim({ preimage: pre, invoice: rinv }, { store, refundByEvidence: (h) => rows.find((r) => r.evidence === h) || null, network: "regtest", now: t });
  ok(claim.status === 409 && claim.body.refund === "held", "a refund claim on a held payment is refused, even with a debt on the books");
  const sent = await F.sendLightningRefund({ id: 9 }, { store, wallet, listRefunds: () => rows, claimRefundForSend: async () => true, markRefundPaid: async () => true, releaseStuckSend: async () => true, now: t });
  ok(sent.status === 409 && wallet.__sent.length === 0, "the operator's send refuses a held payment and sends nothing");
  const RR = await import("./refund-run.js");
  const plan = RR.planRefunds([{ ...rows[0], payer: null, slug: "s", createdAt: t - 3_600_000 }], { senders: { lightning: true }, lightningClaimed: new Set([o.paymentHash]), lightningHeld: new Set([o.paymentHash]), now: t });
  ok(plan.send.length === 0 && (plan.held[RR.LIGHTNING_HELD_HOLD] || []).length === 1, "the refund run's plan leaves a held payment out, even with a claim on file");
  const control = RR.planRefunds([{ ...rows[0], payer: null, slug: "s", createdAt: t - 3_600_000 }], { senders: { lightning: true }, lightningClaimed: new Set([o.paymentHash]), lightningHeld: new Set(), now: t });
  ok(control.send.length === 1, "CONTROL: the same row, claimed and not held, is planned");

  // The region block's RECORD reads the same hold the 451 does: a held
  // invoice is money kept for a request from a blocked region, a reportable
  // geo-payment (the hour's aggregate row, reason held-invoice, rail
  // lightning, with a report deadline); a proof whose invoice was not held
  // stays an unproven refusal (CONTROL), and a country blocked by choice is
  // counted only.
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.SANCTIONS_EVENTS_FILE = join(mkdtempSync(join(tmpdir(), "ln-geo-events-")), "events.jsonl");
  const E = await import("../src/sanctions-events.js");
  const recorded = [];
  const holds = [];
  // The operator's list here re-adds a country by choice (SY) beside the defaults.
  const mwRec = geo.sanctionedRegionsMiddleware({ env: { SANCTIONS_GEO_BLOCK: "on", SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SY" }, trustedOf: () => true, log: () => {}, lightningHold: (a) => { holds.push(a.paymentHash); return rail.holdProof(a); },
    // server.js's mapping of an aggregate onto the events store.
    record: async ({ req, country, region, lightning = false, aggregate = false, kind = null, reason = null }) => { const row = aggregate ? await E.recordSanctionsAggregate({ kind, reason, rail: lightning ? "lightning" : "x402", route: `${req.method} ${req.path}`, country, region }) : null; recorded.push({ kind, reason, lightning, aggregate, row }); } });
  const callRec = (headers) => new Promise((resolve) => {
    const res = { statusCode: 200, headers: {}, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k] = v; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
    mwRec({ path: "/api/tool", method: "GET", headers, ip: "203.0.113.10" }, res, () => resolve({ status: "next" }));
  });
  const until = async (n) => { await waitUntil(() => recorded.length >= n, { deadlineMs: 5_000 }); };
  const o2 = await mint();
  const pre2 = wallet.__markPaid(o2.id);
  const auth2 = `Payment ${Buffer.from(JSON.stringify({ challenge: { method: "lightning" }, payload: { preimage: pre2 } })).toString("base64url")}`;
  const heldAns = await callRec({ "cf-ipcountry": "IR", authorization: auth2 });
  await until(1);
  const heldRec = recorded[0];
  ok(heldAns.status === 451 && heldAns.body.held === true && holds.filter((h) => h === o2.paymentHash).length === 1, `a held proof: one hold, shared by the 451 and the record (${holds.length} hold calls)`);
  ok(heldRec?.aggregate === true && heldRec.kind === "geo-payment" && heldRec.reason === "held-invoice" && heldRec.lightning === true, `a held invoice is recorded as a reportable geo-payment, reason held-invoice (${JSON.stringify({ kind: heldRec?.kind, reason: heldRec?.reason })})`);
  ok(heldRec?.row?.report === "rejected" && heldRec.row.rail === "lightning" && heldRec.row.country === "IR" && heldRec.row.address === null && Date.parse(heldRec.row.dueBy) > Date.now() && heldRec.row.byReason?.["held-invoice"] === 1, `...a row with a report and a deadline, rail lightning, no address (${JSON.stringify({ report: heldRec?.row?.report, dueBy: heldRec?.row?.dueBy, rail: heldRec?.row?.rail })})`);
  const notHeld = await callRec({ "cf-ipcountry": "IR", authorization: `L402 ${"A".repeat(20)}:${randomBytes(32).toString("hex")}` });
  await until(2);
  const notRec = recorded[1];
  ok(notHeld.status === 451 && notHeld.body.invoiceSpent === false && notRec?.kind === "unproven-refusal" && notRec.reason === "before-verify" && notRec.row?.report === null && notRec.row?.dueBy === null, `CONTROL: a proof whose invoice was not held stays an unproven refusal with no report (${JSON.stringify({ kind: notRec?.kind, report: notRec?.row?.report })})`);
  const o3 = await mint();
  const pre3 = wallet.__markPaid(o3.id);
  const before = recorded.length;
  const auth3 = `Payment ${Buffer.from(JSON.stringify({ challenge: { method: "lightning" }, payload: { preimage: pre3 } })).toString("base64url")}`;
  // With the default country set Syria is served: the proof goes on to its gate, nothing held or recorded.
  {
    const holdsBefore = holds.length;
    const mwDefault = geo.sanctionedRegionsMiddleware({ env: { SANCTIONS_GEO_BLOCK: "on" }, trustedOf: () => true, log: () => {}, lightningHold: (a) => { holds.push(a.paymentHash); return rail.holdProof(a); }, record: async () => { recorded.push({ kind: "default-set" }); } });
    const served = await new Promise((resolve) => {
      const res = { statusCode: 200, headers: {}, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k] = v; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
      mwDefault({ path: "/api/tool", method: "GET", headers: { "cf-ipcountry": "SY", authorization: auth3 }, ip: "203.0.113.10" }, res, () => resolve({ status: "next" }));
    });
    await new Promise((r) => setTimeout(r, 50));
    ok(served.status === "next" && holds.length === holdsBefore && recorded.length === before, "by default a Lightning proof from Syria is served: no hold, no record");
  }
  const sy = await callRec({ "cf-ipcountry": "SY", authorization: auth3 });
  await new Promise((r) => setTimeout(r, 50));
  ok(sy.status === 451 && sy.body.held === true && recorded.length === before, "a held invoice from a country the operator blocked by choice is held and counted only, never a reportable row");
  const { serverSource } = await import("./lib/server-source.js");
  const srv = serverSource();
  ok(/if \(aggregate\) return recordSanctionsAggregate\(\{ kind, reason, rail: lightning \? "lightning"/.test(srv), "server.js records the region block's aggregate under rail lightning for a Lightning proof");
}

// ---- The refund run's Lightning family.
{
  const RR = await import("./refund-run.js");
  const h1 = randomBytes(32).toString("hex"), h2 = randomBytes(32).toString("hex");
  const rows = [
    { id: 1, status: "owed", network: "lightning", evidence: h1, payer: null, priceUsd: 0.02, slug: "t", httpStatus: 500 },
    { id: 2, status: "owed", network: "lightning", evidence: h2, payer: null, priceUsd: 0.02, slug: "t", httpStatus: 500 },
  ];
  ok(RR.familyOf("lightning") === "lightning" && RR.normalizeNetwork("lightning") === "lightning", "the refund run knows the Lightning family");
  const plan = RR.planRefunds(rows, { senders: { lightning: true }, lightningClaimed: new Set([h1]), minRefundUsd: 0.001 });
  ok(plan.send.map((r) => r.id).join() === "1" && (plan.held[RR.LIGHTNING_UNCLAIMED_HOLD] || []).map((r) => r.id).join() === "2", "a claimed Lightning debt is planned with no payer; an unclaimed one is held by name");
  const capped = RR.planRefunds(rows, { senders: { lightning: true }, lightningClaimed: new Set([h1, h2]), maxPerPayerUsd: 0.02, minRefundUsd: 0.001 });
  ok(capped.send.length === 2, "the per-payer cap is per payment hash (no payer is shared between buyers)");
  const answers = [];
  const f = (status, body) => async (url, init) => { answers.push([url, JSON.parse(init.body)]); return new Response(JSON.stringify(body), { status }); };
  ok(await RR.sendLightningThroughServer(rows[0], { fetchImpl: f(200, { paid: true, proof: "ab".repeat(32) }) }) === "ab".repeat(32) && answers[0][1].claimed === true && answers[0][1].id === 1, "the run's send asks the server to send a row it already claimed, and returns the send's proof");
  let e1 = null;
  try { await RR.sendLightningThroughServer(rows[0], { fetchImpl: f(502, { nothingSent: true, error: "failed" }) }); } catch (e) { e1 = e; }
  ok(e1 && RR.isPreBroadcastFailure(e1), "a send the server reports as nothing sent is released back to owed");
  let e2 = null;
  try { await RR.sendLightningThroughServer(rows[0], { fetchImpl: f(502, { error: "outcome not known" }) }); } catch (e) { e2 = e; }
  ok(e2 && !RR.isPreBroadcastFailure(e2), "a send whose outcome is not known stays sending for a person");
}

// ---- The paid canary's Lightning leg.
{
  const { runLightningLeg } = await import("./canary-lightning-leg.js");
  const { lightningChallengeFor } = await import("../src/mpp-lightning.js");
  const { receiptHeader } = await import("../src/mpp-receipt.js");
  const server = W.createFakeLightningWallet({ seed: "canary-srv", network: "regtest" });
  const rate = randomInt(20_000, 200_000);
  const mk = async (sats) => { const o = await server.createInvoice({ amountSats: sats, memo: "c", expirySeconds: 600 }); const c = lightningChallengeFor({ ...o, sats: o.amountSats, expiresAt: Date.now() + 600_000 }, { realm: "x", secretKey: "k", network: "regtest" }); return { o, c }; };
  const payer = { payInvoice: async ({ invoice }) => { const d = B.decodeBolt11(invoice); return { status: "paid", preimage: server.__preimageOf(d.paymentHash) }; } };
  const site = (c, { answer = 200, receiptFor = null } = {}) => async (url, init = {}) => {
    if (!init.headers?.Authorization) return new Response("{}", { status: 402, headers: { "www-authenticate": `Payment id="e", realm="x", method="evm", intent="charge", request="e30", ${c.header}` } });
    const h = receiptFor ? receiptHeader({ method: "lightning", status: "success", timestamp: new Date().toISOString(), reference: receiptFor }) : null;
    return new Response("{}", { status: answer, headers: h ? { "payment-receipt": h } : {} });
  };
  // Amounts drawn from the suite's own rate, so a priced leg stays under its cap at any rate drawn.
  const UNDER_CAP = Math.max(1, Math.floor(0.02 / rate * 1e8));
  const a = await mk(UNDER_CAP);
  const good = await runLightningLeg({ target: "http://t", fetchImpl: site(a.c, { receiptFor: a.o.paymentHash }), walletOf: async () => payer, rateUsd: async () => rate });
  ok(good.kind === "ok", `the leg pays, is served, and reads the receipt (${good.detail})`);
  const b = await mk(UNDER_CAP);
  ok((await runLightningLeg({ target: "http://t", fetchImpl: site(b.c, { answer: 402 }), walletOf: async () => payer, rateUsd: async () => rate })).kind === "page", "a paid proof answered 402 pages (the payment was final)");
  const c = await mk(Math.ceil(0.5 / rate * 1e8));
  ok((await runLightningLeg({ target: "http://t", fetchImpl: site(c.c), walletOf: async () => payer, rateUsd: async () => rate })).kind === "page", "a challenge above the leg's cap pages and pays nothing");
  ok((await runLightningLeg({ target: "http://t", fetchImpl: async () => new Response("{}", { status: 402, headers: { "www-authenticate": 'Payment id="e", realm="x", method="evm", intent="charge", request="e30"' } }), walletOf: async () => payer, rateUsd: async () => rate, readOpts: { waits: [0, 1, 1], sleep: async () => {} } })).kind === "skip", "no lightning challenge: the leg skips");
  {
    // A 402 sent while the invoice mint was slow (or the per-address mint
    // window was full) carries no Lightning offer; the leg reads the 402 again
    // after a wait and pays the one that carries it.
    const d = await mk(UNDER_CAP);
    let reads = 0; const waited = [];
    const paySite = site(d.c, { receiptFor: d.o.paymentHash });
    const flaky = async (url, init = {}) => {
      if (!init.headers?.Authorization && ++reads < 3) return new Response("{}", { status: 402, headers: { "www-authenticate": 'Payment id="e", realm="x", method="evm", intent="charge", request="e30"' } });
      return paySite(url, init);
    };
    const r = await runLightningLeg({ target: "http://t", fetchImpl: flaky, walletOf: async () => payer, rateUsd: async () => rate, readOpts: { waits: [0, 5, 7, 9], sleep: async (ms) => { waited.push(ms); } } });
    ok(r.kind === "ok" && reads === 3 && waited.join(",") === "5,7", `a 402 with no Lightning offer is read again after a wait, and the leg pays the one that carries it (${r.kind}, ${reads} reads, waited ${waited.join(",")})`);
    const { LIGHTNING_LEG_READ_WAITS_MS } = await import("./canary-lightning-leg.js");
    ok(LIGHTNING_LEG_READ_WAITS_MS[0] === 0 && LIGHTNING_LEG_READ_WAITS_MS.length >= 3 && LIGHTNING_LEG_READ_WAITS_MS.reduce((x, y) => x + y, 0) >= 60_000, "the leg reads the 402 at least three times over at least a minute before it skips");
  }
}

// ---- The paid canary's x402 lnbtc and L402 legs (same wallet, same child).
// Each stub site answers with the server's own pieces: the lnbtc accept
// (lnbtcAcceptFor) and its settle checks (checkLnbtcPayment), and the L402
// challenge (createL402Surface) and its macaroon check (verifyL402Macaroon).
{
  const { runLnbtcLeg, runL402Leg, lnbtcAcceptOf, l402ChallengeOf, macaroonPaymentHash } = await import("./canary-lightning-leg.js");
  const X = await import("../src/x402-lnbtc.js");
  const LQ = await import("../src/l402.js");
  const server = W.createFakeLightningWallet({ seed: "canary-wires", network: "mainnet" });
  const rate = randomInt(20_000, 200_000);
  const UNDER_CAP = Math.max(1, Math.floor(0.02 / rate * 1e8));
  const payer = { paid: [], payInvoice: async ({ invoice }) => { const d = B.decodeBolt11(invoice); payer.paid.push(d.paymentHash); return { status: "paid", preimage: server.__preimageOf(d.paymentHash) }; } };
  const url = "http://t/api/x402-trending";
  const requestHash = X.httpRequestHash({ method: "GET", url });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  // An lnbtc site: its 402 offers the accept; a proof passes the scheme's checks.
  const lnSite = async (sats, { answer = 200, response = true, tamper = null } = {}) => {
    const o = await server.createInvoice({ amountSats: sats, descriptionHash: requestHash, expirySeconds: 600 });
    const payee = B.decodeBolt11(o.invoice).payee;
    const accept = X.lnbtcAcceptFor({ sats, payee, expirySeconds: 600, invoice: o.invoice, paymentHash: o.paymentHash }, requestHash);
    if (tamper) tamper(accept);
    const pr = { x402Version: 2, resource: { url }, accepts: [{ scheme: "exact", network: "eip155:8453" }, accept] };
    const seen = { checks: [] };
    const fetchImpl = async (_u, init = {}) => {
      const sig = init.headers?.["PAYMENT-SIGNATURE"];
      if (!sig) return new Response("{}", { status: 402, headers: { "payment-required": b64(pr) } });
      const payload = JSON.parse(Buffer.from(sig, "base64").toString("utf8"));
      const c = X.checkLnbtcPayment(payload, X.lnbtcAcceptFor({ sats, payee, expirySeconds: 600, invoice: o.invoice, paymentHash: o.paymentHash }, requestHash));
      seen.checks.push(c);
      if (!c.ok) return new Response("{}", { status: 402 });
      return new Response("{}", { status: answer, headers: response ? { "payment-response": b64({ success: true, transaction: c.paymentHash, network: X.LNBTC_MAINNET }) } : {} });
    };
    return { o, fetchImpl, seen };
  };
  const a = await lnSite(UNDER_CAP);
  const good = await runLnbtcLeg({ target: "http://t", fetchImpl: a.fetchImpl, walletOf: async () => payer, rateUsd: async () => rate });
  ok(good.kind === "ok" && good.paymentHash === a.o.paymentHash && a.seen.checks.length === 1 && a.seen.checks[0].ok, `lnbtc: the leg pays the accept's invoice, its proof passes the scheme's own checks, and the PAYMENT-RESPONSE names the payment hash (${good.detail})`);
  const b = await lnSite(UNDER_CAP, { answer: 402 });
  ok((await runLnbtcLeg({ target: "http://t", fetchImpl: b.fetchImpl, walletOf: async () => payer, rateUsd: async () => rate })).kind === "page", "lnbtc: a paid proof answered 402 pages (the payment was final)");
  const nr = await lnSite(UNDER_CAP, { response: false });
  ok((await runLnbtcLeg({ target: "http://t", fetchImpl: nr.fetchImpl, walletOf: async () => payer, rateUsd: async () => rate })).kind === "page", "lnbtc: a 200 with no PAYMENT-RESPONSE naming the hash pages");
  let before = payer.paid.length;
  const c = await lnSite(Math.ceil(0.5 / rate * 1e8));
  ok((await runLnbtcLeg({ target: "http://t", fetchImpl: c.fetchImpl, walletOf: async () => payer, rateUsd: async () => rate })).kind === "page" && payer.paid.length === before, "lnbtc: an accept above the leg's cap pages and pays nothing");
  const t1 = await lnSite(UNDER_CAP, { tamper: (acc) => { acc.amount = String(BigInt(acc.amount) + 1000n); } });
  const t2 = await lnSite(UNDER_CAP, { tamper: (acc) => { acc.extra.requestHash = "ab".repeat(32); } });
  const t3 = await lnSite(UNDER_CAP, { tamper: (acc) => { acc.payTo = "02" + "11".repeat(32); } });
  before = payer.paid.length;
  const tampered = await Promise.all([t1, t2, t3].map((t) => runLnbtcLeg({ target: "http://t", fetchImpl: t.fetchImpl, walletOf: async () => payer, rateUsd: async () => rate })));
  ok(tampered.every((r) => r.kind === "page") && payer.paid.length === before, `lnbtc: an invoice that is not for the accept's amount, request hash or payee pages and pays nothing (${tampered.map((r) => r.kind)})`);
  ok((await runLnbtcLeg({ target: "http://t", fetchImpl: async () => new Response("{}", { status: 402, headers: { "payment-required": b64({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453" }] }) } }), walletOf: async () => payer, rateUsd: async () => rate, readOpts: { waits: [0], sleep: async () => {} } })).kind === "skip", "lnbtc: no lnbtc accept on the 402: the leg skips");
  ok(lnbtcAcceptOf("not base64 json") === null && lnbtcAcceptOf(null) === null, "lnbtc: an unreadable PAYMENT-REQUIRED offers nothing");

  // L402: the surface's own challenge; the proof passes the macaroon check.
  const rootKey = randomBytes(32);
  const surface = LQ.createL402Surface({ rootKey: () => rootKey });
  const l402Site = async (sats, { answer = 200, macaroonFor = null } = {}) => {
    const o = await server.createInvoice({ amountSats: sats, memo: "c", expirySeconds: 600 });
    const offer = { paymentHash: macaroonFor || o.paymentHash, invoice: o.invoice, expiresAt: Date.now() + 600_000 };
    surface.bind({}, offer);
    const seen = { verified: [] };
    const fetchImpl = async (_u, init = {}) => {
      const auth = init.headers?.Authorization;
      if (!auth) return new Response("{}", { status: 402, headers: { "www-authenticate": `${offer.__l402Header}, Payment id="e", realm="x", method="evm", intent="charge", request="e30"` } });
      const r = LQ.readL402Authorization(auth);
      const v = r ? LQ.verifyL402Macaroon(r.macaroon, { rootKey }) : { ok: false };
      const fine = v.ok && createHash("sha256").update(Buffer.from(r.preimage, "hex")).digest("hex") === v.paymentHash;
      seen.verified.push(fine);
      return new Response("{}", { status: fine ? answer : 402 });
    };
    return { o, fetchImpl, seen, offer };
  };
  const l = await l402Site(UNDER_CAP);
  ok(l402ChallengeOf(`${l.offer.__l402Header}, Payment id="e"`)?.invoice === l.o.invoice && macaroonPaymentHash(l402ChallengeOf(l.offer.__l402Header).macaroon) === l.o.paymentHash, "L402: the challenge is read first in the header, and its macaroon names the payment hash");
  const lg = await runL402Leg({ target: "http://t", fetchImpl: l.fetchImpl, walletOf: async () => payer, rateUsd: async () => rate });
  ok(lg.kind === "ok" && lg.paymentHash === l.o.paymentHash && l.seen.verified.join() === "true", `L402: the leg pays, its macaroon and preimage pass the server's check, and it is served (${lg.detail})`);
  const l2 = await l402Site(UNDER_CAP, { answer: 500 });
  ok((await runL402Leg({ target: "http://t", fetchImpl: l2.fetchImpl, walletOf: async () => payer, rateUsd: async () => rate })).kind === "page", "L402: a paid proof answered 500 pages");
  before = payer.paid.length;
  const l3 = await l402Site(UNDER_CAP, { macaroonFor: "cd".repeat(32) });
  const l4 = await l402Site(Math.ceil(0.5 / rate * 1e8));
  ok((await runL402Leg({ target: "http://t", fetchImpl: l3.fetchImpl, walletOf: async () => payer, rateUsd: async () => rate })).kind === "page" && (await runL402Leg({ target: "http://t", fetchImpl: l4.fetchImpl, walletOf: async () => payer, rateUsd: async () => rate })).kind === "page" && payer.paid.length === before, "L402: a macaroon naming another payment hash, or an invoice above the cap, pages and pays nothing");
  ok((await runL402Leg({ target: "http://t", fetchImpl: async () => new Response("{}", { status: 402, headers: { "www-authenticate": 'Payment id="e", realm="x", method="evm", intent="charge", request="e30"' } }), walletOf: async () => payer, rateUsd: async () => rate, readOpts: { waits: [0], sleep: async () => {} } })).kind === "skip", "L402: no L402 challenge: the leg skips");
  const noWallet = await l402Site(UNDER_CAP);
  ok((await runL402Leg({ target: "http://t", fetchImpl: noWallet.fetchImpl, walletOf: async () => null, rateUsd: async () => rate })).kind === "skip" && (await runLnbtcLeg({ target: "http://t", fetchImpl: (await lnSite(UNDER_CAP)).fetchImpl, walletOf: async () => null, rateUsd: async () => rate })).kind === "skip", "no canary wallet: both legs skip");
}

// ---- The Lightning leg runs in a workflow job of its own; the canary reads its result.
// The leg's job holds the leg's own seed and network, the target and the
// sealed heartbeat tokens (.github/workflows/paid-canary.yml, checked in
// scripts/test-canary-coverage.js); the buy job, which holds every other
// canary key, only reads the result line the leg's job handed over.
{
  const LR = await import("./canary-lightning-result.js");
  const { createServer } = await import("node:http");
  const { createHmac } = await import("node:crypto");
  const { spawnSync, spawn } = await import("node:child_process");
  const { writeFileSync, mkdtempSync, readFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { load } = await import("js-yaml");
  const { lightningChallengeFor } = await import("../src/mpp-lightning.js");
  const dir = mkdtempSync(join(tmpdir(), "ln-step-"));
  const CHILD = fileURLToPath(new URL("./canary-lightning-child.js", import.meta.url));
  const RESULT = fileURLToPath(new URL("./canary-lightning-result.js", import.meta.url));
  const runChild = (env) => new Promise((resolve) => {
    const c = spawn(process.execPath, [CHILD], { env: { LIGHTNING_LEG_READ_WAITS: "0", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", () => {});
    c.on("close", (code) => resolve({ code, out }));
  });

  // The tokens job: POW_SECRET in, one marker per minute of the leg out,
  // sealed under the leg's seed; the job output (and so the run's log) never
  // carries the secret or a usable token. The leg's job opens the seal.
  const pow = `pow-${randomBytes(6).toString("hex")}`;
  const legSeed = `leg seed ${randomBytes(6).toString("hex")}`;
  const ghOut = join(dir, "gh-output.txt");
  const tok = spawnSync(process.execPath, [RESULT, "seal", ghOut], { env: { PATH: process.env.PATH, POW_SECRET: pow, LIGHTNING_CANARY_MNEMONIC: legSeed }, encoding: "utf8" });
  const outText = existsSync(ghOut) ? readFileSync(ghOut, "utf8") : "";
  const sealed = (outText.match(/^sealed=(.*)$/m) || [])[1] || "";
  const plain = LR.heartbeatTokensFor(pow);
  ok(tok.status === 0 && /^[A-Za-z0-9_-]{40,}$/.test(sealed) && !outText.includes(pow) && !outText.includes(legSeed) && !Object.values(plain).some((t) => outText.includes(t)) && !Object.values(plain).some((t) => tok.stdout.includes(t)),
    "the tokens job hands over one sealed value: never the secret, the seed or a usable token, in its output or its log");
  const hb = join(dir, "hb.json");
  const un = spawnSync(process.execPath, [RESULT, "unseal", hb], { env: { PATH: process.env.PATH, LIGHTNING_CANARY_MNEMONIC: `  ${legSeed.replace(/ /g, "  ")} `, LIGHTNING_HEARTBEAT_SEALED: sealed }, encoding: "utf8" });
  const tokens = existsSync(hb) ? JSON.parse(readFileSync(hb, "utf8")) : {};
  ok(un.status === 0 && Object.keys(tokens).length >= 3 && Object.entries(plain).every(([m, t]) => tokens[m] === t) && !readFileSync(hb, "utf8").includes(pow),
    `the leg's job opens the seal with its own seed: a heartbeat marker for each minute the leg may run, never the secret (${Object.keys(tokens).length})`);
  ok(Object.keys(LR.unsealHeartbeatTokens(sealed, "another seed")).length === 0 && Object.keys(LR.unsealHeartbeatTokens(sealed.slice(0, -2) + (sealed.endsWith("AA") ? "BB" : "AA"), legSeed)).length === 0 && Object.keys(LR.unsealHeartbeatTokens("", legSeed)).length === 0,
    "a seal opened with another seed, altered, or empty yields no tokens (the leg then runs without them)");
  const noSeed = join(dir, "gh-output-noseed.txt");
  spawnSync(process.execPath, [RESULT, "seal", noSeed], { env: { PATH: process.env.PATH, POW_SECRET: pow }, encoding: "utf8" });
  ok(readFileSync(noSeed, "utf8") === "sealed=\n", "with no Lightning seed nothing is sealed (the leg skips anyway)");

  // A target whose 402 carries a lightning challenge, recording the heartbeat token it is sent.
  const W2 = W.createFakeLightningWallet({ seed: "child-srv", network: "regtest" });
  const inv = await W2.createInvoice({ amountSats: 50, memo: "c", expirySeconds: 600 });
  const chal = lightningChallengeFor({ ...inv, sats: inv.amountSats, expiresAt: Date.now() + 600_000 }, { realm: "x", secretKey: "k", network: "regtest" });
  const seen = [];
  const builds = [];
  const srv = createServer((req, res) => { (req.url === "/health" ? builds : seen).push(req.headers["x-heartbeat-token"] || null); res.writeHead(402, { "www-authenticate": `Payment id="e", realm="x", method="evm", intent="charge", request="e30", ${chal.header}` }); res.end("{}"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${srv.address().port}`;
  const out1 = join(dir, "r1.txt");
  const base = { PATH: process.env.PATH, HOME: process.env.HOME || "", LIGHTNING_LEG_TARGET: target, LIGHTNING_LEG_HEARTBEAT_FILE: hb, LIGHTNING_LEG_RESULT_FILE: out1 };
  const r1 = await runChild(base);
  const skipped = LR.readLightningLegResult(out1);
  ok(r1.code === 0 && skipped.kind === "skip" && /no canary Lightning wallet/.test(skipped.detail), `no seed: the leg's step writes a skip with the same reason, and the canary reads it (${skipped.kind}: ${skipped.detail})`);
  const minute = Math.floor(Date.now() / 60_000);
  const want = [minute, minute - 1].map((m) => createHmac("sha256", pow).update(`heartbeat:${m}`).digest("base64url").slice(0, 32));
  ok(seen.length === 3 && seen.every((t) => want.includes(t)), `each leg's call (MPP, x402 lnbtc, L402) carries the heartbeat marker the tokens job made, so its sale is booked as our own (${seen.length} calls)`);
  ok(builds.length === 1 && builds.every((t) => want.includes(t)), `the leg's one read of the server's build, for its deploy hold, carries the marker too (${builds.length} read)`);
  ok(skipped.legs?.lnbtc?.kind === "skip" && skipped.legs?.l402?.kind === "skip" && /no x402 lnbtc accept/.test(skipped.legs.lnbtc.detail) && /no L402 challenge/.test(skipped.legs.l402.detail), `the result line carries the x402 lnbtc and L402 legs beside the MPP one (${JSON.stringify(skipped.legs)})`);
  srv.close();

  // The environment report: the step's process sees only what it was given.
  const seed = `decoy-seed-${randomBytes(6).toString("hex")}`;
  const out2 = join(dir, "r2.txt");
  await runChild({ ...base, LIGHTNING_CANARY_MNEMONIC: seed, LIGHTNING_LEG_RESULT_FILE: out2, LIGHTNING_LEG_REPORT_ENV: "1" });
  const rep = LR.readLightningLegResult(out2);
  ok(Array.isArray(rep.argv) && rep.argv.length === 1 && !rep.argv.some((a) => a.includes(seed)) && !readFileSync(out2, "utf8").includes(seed), "the seed is never on the leg's argv or in its result line");

  // The canary's reading of the result: the same shapes the leg returns, and
  // a missing or empty result is an error the canary records as errored.
  ok(LR.readLightningLegResult(undefined).kind === "skip", "with no result file named (a run outside the workflow) the leg is a skip");
  const throwsWith = (file, re) => { try { LR.readLightningLegResult(file); return false; } catch (e) { return re.test(e.message); } };
  ok(throwsWith(join(dir, "missing.txt"), /without a result/), "a named result file that is missing throws (no result), as the child's missing result did");
  writeFileSync(join(dir, "empty.txt"), "some log line\n");
  ok(throwsWith(join(dir, "empty.txt"), /without a result/), "a result file with no result line throws");
  LR.writeLightningLegResult(join(dir, "err.txt"), { error: "the wallet SDK package is not installed" });
  ok(throwsWith(join(dir, "err.txt"), /wallet SDK package is not installed/), "the leg's own error is thrown with its message");
  LR.writeLightningLegResult(join(dir, "ok.txt"), { kind: "ok", detail: "paid 50 sats", paymentHash: "ab" });
  const okRead = LR.readLightningLegResult(join(dir, "ok.txt"));
  ok(okRead.kind === "ok" && okRead.paymentHash === "ab", "an ok result is read back whole");

  // The step's own shell: a leg stopped at its deadline is read as a warn, a
  // leg that ends with no result as errored (driven where coreutils timeout exists).
  const wf = load(readFileSync(new URL("../.github/workflows/paid-canary.yml", import.meta.url), "utf8"));
  const legJob = wf.jobs["lightning-leg"] || {};
  const legStep = (legJob.steps || []).find((st) => /canary-lightning-child\.js/.test(st.run || ""));
  const handStep = (legJob.steps || []).find((st) => st.id === "result");
  const resStep = (wf.jobs.canary.steps || []).find((st) => "LIGHTNING_LEG_RESULT" in (st.env || {}));
  const REPO = fileURLToPath(new URL("..", import.meta.url));
  const secs = LR.LIGHTNING_LEG_TIMEOUT_MS / 1000;
  ok(Number(legJob["timeout-minutes"]) > 0 && Number(legJob["timeout-minutes"]) * 60_000 <= LR.LIGHTNING_TOKENS_HORIZON_MS && Object.keys(tokens).length >= LR.LIGHTNING_TOKENS_HORIZON_MS / 60_000,
    `the sealed tokens, made before the leg's job starts, cover that whole job (${legJob["timeout-minutes"]} min of ${LR.LIGHTNING_TOKENS_HORIZON_MS / 60_000}; ${Object.keys(tokens).length} tokens)`);
  ok(legStep && legStep.run.includes(`timeout -s KILL ${secs} `) && legStep.run.includes(`within ${secs}s`), `the step stops the leg at the deadline its heartbeat tokens cover (${secs}s)`);
  const hasTimeout = spawnSync("bash", ["-c", "command -v timeout"], { encoding: "utf8" }).status === 0;
  if (legStep && handStep && resStep && hasTimeout) {
    const hang = join(dir, "hang.mjs"), bad = join(dir, "bad.mjs");
    writeFileSync(hang, "setInterval(() => {}, 1000);\n");
    writeFileSync(bad, "process.exit(2);\n");
    const drive = (script) => {
      const run = legStep.run.replace(`timeout -s KILL ${secs}`, "timeout -s KILL 1").replace("node scripts/canary-lightning-child.js", "\"$LEG_NODE\" \"$LEG_SCRIPT\"");
      // The node binary and the stand-in script reach the shell as variables,
      // never spliced into the command text.
      const r = spawnSync("bash", ["-e", "-c", run], { cwd: REPO, env: { PATH: process.env.PATH, RUNNER_TEMP: dir, CANARY_CONFIGURED: "true", LEG_NODE: process.execPath, LEG_SCRIPT: script }, encoding: "utf8" });
      return r.status;
    };
    // The hand-over: the leg's job puts its last result line in a job output,
    // and the buy job writes that output to the file the canary reads.
    const handOver = () => {
      const out = join(dir, "hand-output.txt");
      writeFileSync(out, "");
      const r = spawnSync("bash", ["-e", "-c", handStep.run], { env: { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: out }, encoding: "utf8" });
      const value = (readFileSync(out, "utf8").match(/^result=(.*)$/m) || [])[1];
      const buyTemp = mkdtempSync(join(tmpdir(), "ln-buy-"));
      const w = spawnSync("bash", ["-e", "-c", resStep.run], { env: { PATH: process.env.PATH, RUNNER_TEMP: buyTemp, LIGHTNING_LEG_RESULT: value || "" }, encoding: "utf8" });
      return { status: r.status === 0 && w.status === 0, value, file: join(buyTemp, "lightning-leg-result.txt") };
    };
    const readOrNull = (file) => { try { return LR.readLightningLegResult(file); } catch { return null; } };
    const t0 = oursMs();
    const stopped = drive(hang) === 0 ? readOrNull(join(dir, "lightning-leg-result.txt")) : null;
    ok(stopped?.kind === "warn" && /did not finish/.test(stopped.detail) && oursMs() - t0 < 10_000, `a leg past its deadline is stopped and read as a warn, and the step still ends green (${JSON.stringify(stopped)})`);
    const warnHand = handOver();
    ok(warnHand.status && readOrNull(warnHand.file)?.kind === "warn", "the warn reaches the buy job through the job output, whole");
    ok(drive(bad) === 0 && throwsWith(join(dir, "lightning-leg-result.txt"), /without a result/), "a leg that ends with no result leaves none, and the canary reads it as errored");
    const noneHand = handOver();
    ok(noneHand.status && noneHand.value === "" && throwsWith(noneHand.file, /without a result/), "no result line: the job output is empty, the buy job writes no file, and the canary records the leg as errored");
    LR.writeLightningLegResult(join(dir, "lightning-leg-result.txt"), { kind: "ok", detail: "paid 50 sats", paymentHash: "ab" });
    writeFileSync(join(dir, "lightning-leg-result.txt"), "a log line\nLIGHTNING_LEG_RESULT {\"kind\":\"warn\",\"detail\":\"an earlier line\"}\n" + readFileSync(join(dir, "lightning-leg-result.txt"), "utf8"), { flag: "w" });
    const okHand = handOver();
    ok(okHand.status && readOrNull(okHand.file)?.paymentHash === "ab", "the last result line reaches the canary through the hand-over, whole, as the canary reads a file");
  } else ok(!process.env.CI && !!legStep && !!handStep && !!resStep, `the leg's steps are found and the runner has coreutils timeout (skipped only off CI: step ${!!legStep}, timeout ${hasTimeout})`);

  // The paid canary never runs the leg itself: it reads the result and
  // neither starts a process nor loads the wallet SDK or the leg's module.
  const pc = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  const code = pc.replace(/^\s*\/\/.*$/gm, "");
  const imports = [...code.matchAll(/\bimport\s*(?:[^"'()]*?from\s*)?["']([^"']+)["']|\bimport\(\s*["'`]([^"'`]+)["'`]\s*\)/g)].map((m) => m[1] || m[2]);
  ok(/readLightningLegResult\(process\.env\.LIGHTNING_LEG_RESULT_FILE\)/.test(code) && imports.includes("./canary-lightning-result.js"), "paid-canary.js reads the Lightning leg's result from the file its step wrote");
  ok(!imports.some((i) => /child_process|canary-lightning-leg|canary-lightning-child|spark-adapter|lightning-wallet|@buildonspark/.test(i)), `paid-canary.js imports no process launcher, no wallet SDK and not the leg itself (${imports.filter((i) => /lightning/.test(i)).join(",")})`);
  ok(!/\b(spawn|spawnSync|fork|exec|execSync|execFile|execFileSync)\s*\(|\b(runLightningLeg|canaryLightningWallet|canaryRateUsd)\s*\(|spark-adapter|lightning-wallet\//.test(code), "paid-canary.js starts no process and never calls the leg or its wallet");
  const lr = readFileSync(new URL("./canary-lightning-result.js", import.meta.url), "utf8");
  const lrImports = [...lr.matchAll(/^\s*import\s[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
  ok(lrImports.length > 0 && lrImports.every((i) => i.startsWith("node:")) && !/import\(/.test(lr), `the result reader (and the tokens job's sealing) loads node built-ins only (${lrImports.join(",")})`);
}

// ---- The read-back of unspent invoices.
{
  const store = S.createLightningInvoiceStore({ memory: true });
  const wallet = W.createFakeLightningWallet({ seed: "sweep", network: "regtest" });
  let t = Date.now();
  const mk = async () => { const o = await wallet.createInvoice({ amountSats: 10, memo: "", expirySeconds: 600 }); await store.record({ paymentHash: o.paymentHash, network: "regtest", invoice: o.invoice, sats: 10, usdQuote: 0.005, rateUsd: 50000, rateAt: t, slug: "s", walletId: o.id, createdAt: t, expiresAt: t + 600_000 }); return o; };
  const paidOne = await mk(); await mk();
  wallet.__markPaid(paidOne.id);
  const owed = [];
  const rail = L.createLightningRail({ priceFor: () => null, store, walletOf: async () => wallet, rate: null, network: "regtest", surfaces: [], recordOwed: (r) => { owed.push(r); return true; }, now: () => t });
  const early = await rail.reconcileOnce();
  ok(early.read === 0 && owed.length === 0, "nothing is read back before an invoice has expired and its grace passed");
  t += 600_000 + 11 * 60_000;
  const r1 = await rail.reconcileOnce();
  ok(r1.owed === 1 && r1.closed === 0 + (r1.read - 1) && owed.length === 1 && owed[0].tx === paidOne.paymentHash && /never spent/.test(owed[0].note), "a paid invoice never spent on a request is booked owed");
  const r2 = await rail.reconcileOnce();
  ok(r2.read === 0 && owed.length === 1, "and only once");
}
// The read-back is bounded per pass: a backlog of expired invoices is read a
// page at a time, a few wallet calls at once, and never past its wall-time budget.
{
  const store = S.createLightningInvoiceStore({ memory: true });
  let t = 1_800_000_000_000;
  let inFlight = 0, peak = 0, calls = 0, delay = 0;
  const wallet = { invoiceStatus: async () => { calls++; inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, delay)); inFlight--; return "expired"; } };
  for (let i = 0; i < 120; i++) await store.record({ paymentHash: createHash("sha256").update(`bk${i}`).digest("hex"), network: "regtest", invoice: "lnbcrt1", sats: 10, usdQuote: 0.005, rateUsd: 50000, rateAt: t, slug: "s", walletId: `w${i}`, createdAt: t, expiresAt: t + 600_000 });
  t += 600_000 + 11 * 60_000;
  const rail = L.createLightningRail({ priceFor: () => null, store, walletOf: async () => wallet, rate: null, network: "regtest", surfaces: [], recordOwed: () => true, now: () => t, log: () => {} });
  delay = 5;
  const p1 = await rail.reconcileOnce();
  ok(p1.read === 50 && calls === 50 && p1.closed === 50 && peak <= 4 && peak > 1, `one pass reads one page of 50, at most four wallet calls at once (${JSON.stringify(p1)}, peak ${peak})`);
  const p2 = await rail.reconcileOnce();
  ok(p2.read === 50 && calls === 100, "the next pass takes the next page");
  delay = 40; calls = 0;
  const p3 = await rail.reconcileOnce({ deadlineMs: 100 });
  ok(p3.read < 20 && p3.read === calls && p3.deferred === 20 - p3.read && p3.read > 0, `a pass past its wall-time budget starts no more reads; the rest wait (${JSON.stringify(p3)})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
