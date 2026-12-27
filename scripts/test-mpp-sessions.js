#!/usr/bin/env node
// MPP session payments (src/mpp-sessions.js), offline: the real gate and the
// real mppx tempo/session server method, paid by a stock mppx session client,
// over a fake Tempo chain that keeps the channel escrow's rules
// (scripts/lib/fake-tempo-escrow.js).
//
// What it holds: open, call, close and settle; a call charged only on a final
// 200; a credential sent twice buys once; two calls at once on one channel;
// forged and altered vouchers and challenges; caps that drop only the session
// offer; a payer's own close answered before the grace ends, and one that was
// not; a restart in the middle of a session; a hold's lease (a call still
// running past the stale age is never given back, a hold whose owner stopped
// is, once, and a call that ends after a sweep took its hold is neither
// served free nor credited twice); a voucher accepted whose
// acknowledgement was lost (the acceptance record and its sweep, across a
// restart and two replicas, against forged and replayed records); the
// statement; the switch.
//
// The store is the per-process one unless MPP_SESSION_SUITE_STORE names
// "pg" or "redis" (scripts/test-mpp-sessions-pg.js and -redis.js run it so).
import "./lib/offline-stores.js";
import assert from "node:assert/strict";
import { Challenge, Credential } from "mppx";
import { Session } from "mppx/tempo";
import { tempo as tempoClient } from "mppx/client";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { sessionEnv, clientOn, makeBuyer, makeApp, createFakeTempo, TREASURY, SECRET } from "./lib/mpp-session-rig.js";
import { waitUntil } from "./lib/wait-until.js";
import { randomUUID } from "node:crypto";
import { oursMs } from "./lib/ours-clock.js";
import { pushAll } from "./lib/spread-safe.js";

const SUITE_STORE = String(process.env.MPP_SESSION_SUITE_STORE || "memory");
const { env, operatorKey } = sessionEnv(SUITE_STORE === "memory" ? { MPP_SESSION_STORE: "memory" } : {});
const savedEnv = { ...process.env };
Object.assign(process.env, env);
const sessions = await import("../src/mpp-sessions.js");
const blockedWallets = await import("../src/wallet-blocklist-extra.js");
const { createSessionStore } = await import("../src/mpp-session-store.js");

let passed = 0;
const failures = [];
// Each check starts from a clean hold list. A durable store is shared by
// every check of a run, and in Postgres the holds are one collection with no
// key space per check (Redis takes a fresh prefix, memory a fresh store), so
// a hold one check left (a failure mid-call) would read as the next check's.
let holdsStore = null;
async function cleanHolds() {
  if (SUITE_STORE !== "pg") return;
  holdsStore ??= createSessionStore({ mode: "pg" });
  for (const h of await holdsStore.holds.list()) await holdsStore.holds.remove(h.id);
  assert.deepEqual(await holdsStore.holds.list(), [], "a check starts from a clean hold list");
  // And from no acceptance records: one check's record (a check that failed
  // before its sweep) is never another check's sweep count.
  for (const a of await holdsStore.accepts.list()) await holdsStore.accepts.remove(a.id);
  assert.deepEqual(await holdsStore.accepts.list(), [], "a check starts from no acceptance records");
}
async function test(name, fn) {
  try { await cleanHolds(); await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failures.push(name); console.log(`FAIL ${name}\n     ${String(e?.stack || e).split("\n").slice(0, 6).join("\n     ")}`); }
}
const operator = privateKeyToAccount(operatorKey);
const U = (usd) => BigInt(Math.round(usd * 1e6));

// A fresh chain, engine and app per scenario; the store survives only where a
// scenario says so.
let seq = 0;
async function scene({ envOver = {}, app: appOpts = {}, store = null, chain = null, now = null } = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("MPP_SESSION_") && k !== "MPP_SESSION_STORE" && k !== "MPP_SESSION_SUITE_STORE") delete process.env[k];
  Object.assign(process.env, envOver);
  sessions.__resetMppSessionsForTests();
  const c = chain || createFakeTempo(now ? { now } : {});
  sessions.__setMppSessionClientForTests(clientOn(c));
  // A durable store is shared by every scenario of a run: each takes its own
  // key space through a fresh payer and channel, and its own open list.
  const st = store || createSessionStore(SUITE_STORE === "redis" ? { mode: "redis", prefix: `a402-mpps-suite-${process.pid}-${++seq}:` } : SUITE_STORE === "pg" ? { mode: "pg" } : { mode: "memory" });
  if (SUITE_STORE === "pg" && !store) for (const o of await st.open.list()) await st.open.remove(o.channelId);
  sessions.__setMppSessionStoreForTests(st);
  const charged = [], refused = [], reqs = [];
  const app = await makeApp(sessions, { onCharged: (req, call) => { charged.push(call); reqs.push(req); }, onCreditRefused: (req, row, how) => refused.push({ row, how }), ...appOpts });
  return { chain: c, store: st, app, charged, refused, reqs, buyer: makeBuyer(c) };
}
const channelOf = async (s, id) => s.store.get(String(id).toLowerCase());

await test(`the store (${SUITE_STORE}): parallel updates from two instances lose nothing; a thrown refusal changes nothing; claims are first-come`, async () => {
  const mk = () => createSessionStore(SUITE_STORE === "redis" ? { mode: "redis", prefix: `a402-mpps-suite-${process.pid}-store:` } : { mode: SUITE_STORE });
  const a = mk(), b = SUITE_STORE === "memory" ? a : mk();
  const key = `suite-counter-${process.pid}-${Date.now()}`;
  const bump = (st) => st.update(key, (cur) => ({ op: "set", value: { n: (cur?.n || 0n) + 1n }, result: (cur?.n || 0n) + 1n }));
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => bump(i % 2 ? a : b)));
  assert.equal((await a.get(key)).n, 40n, "bigints round-trip and no update is lost");
  assert.equal(new Set(results.map(String)).size, 40, "every update saw a different value");
  await assert.rejects(a.update(key, () => { throw new Error("refused"); }), /refused/);
  assert.equal((await b.get(key)).n, 40n);
  assert.equal(await a.update(key, (cur) => ({ op: "noop", result: cur.n })), 40n);
  const claim = `suite-claim-${process.pid}-${Date.now()}`;
  const won = await Promise.all([a, b, a, b].map((st, i) => st.tryClaim(claim, Date.now() + 60_000, `o${i}`)));
  assert.equal(won.filter(Boolean).length, 1);
  await b.releaseClaim(claim, "nobody");
  assert.equal(await a.tryClaim(claim, Date.now() + 60_000, "late"), false, "a stranger cannot release a claim");
  await a.releaseClaim(claim, `o${won.indexOf(true)}`);
  assert.equal(await b.tryClaim(claim, Date.now() + 60_000, "next"), true);
  assert.equal(await a.tryClaim(`${claim}-x`, Date.now() - 1, "o"), false, "an expired claim is refused");
  await a.open.add("0xaa", { at: 1 }); await b.open.add("0xaa", { at: 2 }); await a.open.add("0xbb", {});
  const listed = (await b.open.list()).filter((o) => ["0xaa", "0xbb"].includes(o.channelId));
  assert.deepEqual(listed.map((o) => o.channelId).sort(), ["0xaa", "0xbb"]);
  assert.equal(listed.find((o) => o.channelId === "0xaa").at, 1, "the first add stands");
  await a.open.remove("0xaa"); await a.open.remove("0xbb"); await a.delete(key); await a.delete(claim);
  assert.equal(await b.get(key), null);
  await assert.rejects(a.get("k".repeat(201)), /1-200 characters/);
  // A list row changed atomically from two instances (a hold's lease renewed,
  // reclaimed or kept): no change is lost, a missing row is seen as null.
  const row = `suite-hold-${process.pid}-${Date.now()}`;
  await a.holds.add(row, { n: 0 });
  const bumps = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).holds.update(row, (cur) => ({ op: "set", value: { ...cur, n: cur.n + 1 }, result: cur.n + 1 }))));
  assert.equal((await b.holds.get(row)).n, 30, "no row update is lost");
  assert.equal(new Set(bumps).size, 30, "every row update saw a different note");
  const takers = await Promise.all([a, b, a, b].map((st) => st.holds.update(row, (cur) => (cur && !cur.reclaimed ? { op: "set", value: { ...cur, reclaimed: 1 }, result: "mine" } : { op: "noop", result: "taken" }))));
  assert.equal(takers.filter((t) => t === "mine").length, 1, "one taker marks a row");
  assert.equal(await a.holds.update(row, (cur) => (cur ? { op: "delete", result: "deleted" } : { op: "noop", result: "none" })), "deleted");
  assert.equal(await b.holds.update(row, (cur) => ({ op: "noop", result: cur })), null, "a removed row reads null");
  // A hold removed while its lease is being renewed stays removed. The renewal's
  // write is held open in the database, so the removal is sent in the middle of it.
  if (SUITE_STORE === "pg") {
    const { stateQuery, stateDbSchema } = await import("../src/state-db.js");
    const T = `${stateDbSchema()}.records`, fn = `${stateDbSchema()}.suite_slow_write`;
    await stateQuery(`CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN IF NEW.body ? 'slow' THEN PERFORM pg_sleep(0.4); END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await stateQuery(`CREATE TRIGGER suite_slow_write BEFORE INSERT ON ${T} FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      const id = `suite-race-${process.pid}-${Date.now()}`;
      await a.holds.add(id, { n: 0 });
      const renewal = a.holds.update(id, (cur) => ({ op: "set", value: { ...cur, slow: 1 } }));
      await new Promise((r) => setTimeout(r, 150));
      await b.holds.remove(id);
      await renewal;
      assert.equal(await b.holds.get(id), null, "a renewal in flight never brings back a removed hold");
    } finally {
      await stateQuery(`DROP TRIGGER suite_slow_write ON ${T}`);
      await stateQuery(`DROP FUNCTION ${fn}()`);
    }
  }
});

await test("the switch: no operator key, nothing mounts and nothing is offered", async () => {
  const key = process.env.TEMPO_SESSION_OPERATOR_KEY;
  delete process.env.TEMPO_SESSION_OPERATOR_KEY;
  sessions.__resetMppSessionsForTests();
  try {
    assert.equal(sessions.mppSessionsConfigured(), false);
    assert.equal(sessions.mppSessionsRefusal(), "off");
    assert.equal(sessions.mppSessionsOffered(), false);
    assert.equal(sessions.mppSessionStatus(), null);
    assert.equal(sessions.mppSessionOfferPublic(), null);
    const app = await makeApp(sessions);
    assert.deepEqual(app.mounted, { appender: false, gate: false });
    const r = await fetch(`${app.base}/api/ok`);
    assert.equal(r.status, 402);
    assert.equal(r.headers.get("www-authenticate"), 'Payment id="other", realm="localhost", method="other", intent="charge", request="e30"');
    await app.close();
  } finally { process.env.TEMPO_SESSION_OPERATOR_KEY = key; sessions.__resetMppSessionsForTests(); }
});

await test("the switch: a malformed key, the treasury as operator, no secret and no store are each refused with a reason", async () => {
  const e = { ...process.env };
  assert.match(sessions.mppSessionsRefusal({ ...e, TEMPO_SESSION_OPERATOR_KEY: "0x1234" }), /not a 0x-prefixed 32-byte hex key/);
  assert.match(sessions.mppSessionsRefusal({ ...e, TEMPO_RECIPIENT_ADDRESS: operator.address }), /must be a separate key/);
  assert.match(sessions.mppSessionsRefusal({ ...e, MPP_SECRET_KEY: "" }), /MPP_SECRET_KEY/);
  const bare = { ...e }; delete bare.MPP_SESSION_STORE; delete bare.REDIS_URL; delete bare.STATE_DATABASE_URL;
  assert.match(sessions.mppSessionsRefusal(bare), /no durable store/);
  sessions.__resetMppSessionsForTests();
  assert.equal(sessions.mppSessionsRefusal(), null);
});

await test("the challenge carries the request mppx's own hook resolves", async () => {
  const s = await scene();
  const r = await fetch(`${s.app.base}/api/ok`);
  assert.equal(r.status, 402);
  const list = Challenge.deserializeList(r.headers.get("www-authenticate"));
  assert.equal(list[0].method, "other", "the session offer comes after the offers already there");
  const ch = list.find((c) => c.intent === "session");
  assert.ok(ch, "a session challenge is offered");
  assert.equal(Challenge.verify(ch, { secretKey: SECRET }), true);
  assert.deepEqual(ch.request, {
    amount: "10000", currency: "0x20C000000000000000000000b9537d11c60E8b50", recipient: TREASURY, unitType: "request", suggestedDeposit: "1000000",
    methodDetails: { escrowContract: sessions.SESSION_ESCROW, chainId: 4217, operator: operator.address, sessionProtocol: "v2" },
  });
  // Drift guard: the hand-built request equals what the method's request hook answers.
  const { tempo } = await import("mppx/server");
  const { Store } = await import("mppx");
  const [m] = tempo.session({ account: operator, recipient: TREASURY, operator: operator.address, currencies: [ch.request.currency], decimals: 6, chainId: 4217, unitType: "request", store: Store.memory(), getClient: async () => clientOn(s.chain)(operator) });
  const hand = sessions.sessionChallengeRequest({ priceUsd: 0.01, currency: ch.request.currency });
  const hooked = await m.request({ request: { amount: hand.amount, unitType: "request", currency: hand.currency, decimals: 6, recipient: TREASURY, chainId: 4217, operator: operator.address, suggestedDeposit: hand.suggestedDeposit } });
  const clean = (o) => JSON.parse(JSON.stringify(o));
  assert.deepEqual(clean(hand), clean(hooked));
  assert.equal(list.filter((c) => c.intent === "session").length, 1);
  // One mint serves the 402s of the next seconds (a Map read each), then a fresh one.
  const again = s.buyer.sessionChallengeOf(await fetch(`${s.app.base}/api/ok`));
  assert.equal(again.id, ch.id, "the same challenge is reused inside the window");
  assert.notEqual(s.buyer.sessionChallengeOf(await fetch(`${s.app.base}/api/cheap`)).id, ch.id, "another price has its own");
  const t0 = Date.now();
  const m1 = sessions.mintSessionChallenge({ priceUsd: 0.5, description: "d", realm: "localhost", secretKey: SECRET, now: t0 });
  assert.equal(sessions.mintSessionChallenge({ priceUsd: 0.5, description: "d", realm: "localhost", secretKey: SECRET, now: t0 + 19_000 }), m1);
  const m2 = sessions.mintSessionChallenge({ priceUsd: 0.5, description: "d", realm: "localhost", secretKey: SECRET, now: t0 + 21_000 });
  assert.notEqual(m2, m1);
  assert.ok(Date.parse(Challenge.deserializeList(m2)[0].expires) - (t0 + 21_000) >= 299_000, "a reused challenge has nearly its whole life left");
  for (let i = 0; i < 300; i++) sessions.mintSessionChallenge({ priceUsd: 0.5, description: "d", realm: "localhost", secretKey: SECRET, now: t0 + 21_000 });
  const N = 100_000; let t = oursMs();
  for (let i = 0; i < N; i++) sessions.mintSessionChallenge({ priceUsd: 0.5, description: "d", realm: "localhost", secretKey: SECRET, now: t0 + 21_000 });
  const us = (oursMs() - t) * 1e3 / N;
  assert.ok(us < 10, `a reused challenge costs ${us.toFixed(2)} us`);
  // A 402 whose headers are nearly full keeps its other offers and leaves the session one out.
  const big = await fetch(`${s.app.base}/api/big`);
  assert.equal(big.status, 402);
  assert.equal(big.headers.get("payment-required").length, 13_700);
  assert.deepEqual(Challenge.deserializeList(big.headers.get("www-authenticate")).map((c) => c.method), ["other"]);
  assert.ok(r.headers.get("www-authenticate").length < 900, `one session challenge adds ${r.headers.get("www-authenticate").length - 80} bytes`);
  await s.app.close();
});

await test("open, then many calls on vouchers: one chain transaction, every call counted", async () => {
  const s = await scene();
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(a.res.status, 200);
  assert.equal(a.payload.action, "open");
  const receipt = a.res.headers.get("payment-receipt");
  assert.ok(receipt, "a 200 carries Payment-Receipt");
  const id = a.payload.channelId;
  for (let i = 0; i < 4; i++) {
    const r = await s.buyer.pay(`${s.app.base}/api/ok`);
    assert.equal(r.res.status, 200);
    assert.equal(r.payload.action, "voucher");
    assert.equal(r.payload.channelId, id);
  }
  const post = await s.buyer.pay(`${s.app.base}/api/echo`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ a: 1 }) });
  assert.equal(post.res.status, 200);
  assert.deepEqual(await post.res.json(), { echo: { a: 1 } });
  const ch = await channelOf(s, id);
  assert.equal(ch.spent, U(0.06));
  assert.equal(ch.units, 6);
  assert.equal(ch.payee.toLowerCase(), TREASURY);
  assert.equal(ch.operator.toLowerCase(), operator.address.toLowerCase());
  assert.deepEqual(s.chain.sent().map((t) => t.fn), ["open"], "calls after the open move nothing on chain");
  assert.equal(s.chain.paidTo(TREASURY), 0n);
  assert.equal(s.charged.length, 6);
  assert.equal(new Set(s.charged.map((c) => c.callId)).size, 6);
  assert.ok(s.charged.every((c) => c.payer === s.buyer.account.address.toLowerCase() && c.priceUsd === 0.01));
  assert.deepEqual((await s.store.open.list()).map((o) => o.channelId), [id.toLowerCase()]);
  await s.app.close();
});

await test("a call is charged only on a final 200: a 500 gives the hold back and carries no receipt", async () => {
  const s = await scene();
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const f = await s.buyer.pay(`${s.app.base}/api/fail`);
  assert.equal(f.res.status, 500);
  assert.equal(f.res.headers.get("payment-receipt"), null);
  // The hold goes back once the final answer is sent: wait for that outcome
  // under a deadline, never a fixed pause (a slow store outlasts one).
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  const ch = await channelOf(s, id);
  assert.equal(ch.spent, U(0.01), "only the 200 is counted");
  assert.equal(ch.highestVoucherAmount, U(0.02), "the voucher stays accepted; what it authorizes above spend is never collected");
  assert.equal(s.charged.length, 1);
  assert.equal(s.refused.length, 0);
  assert.deepEqual(s.app.served, ["/api/ok", "/api/fail"]);
  // Settlement collects spend, not the accepted voucher.
  assert.equal(await sessions.settleMppSessionChannel(id), "settled");
  assert.equal(s.chain.paidTo(TREASURY), U(0.01));
  await s.app.close();
});

await test("a call is kept only on a final 200: a 302 or a 304 gives the hold back, carries no receipt and is no sale; a 200 is kept (control)", async () => {
  // The sale booking (server.js) books a final 200 only, so a session hold
  // kept on any other success would be a charge no book reads.
  const verdicts = [];
  const probe = (req, res) => res.once("finish", () => setImmediate(() => verdicts.push({ path: req.path, session: !!sessions.mppSessionCallOf(req), kept: sessions.mppSessionCallKept(req, res), status: res.statusCode })));
  const s = await scene({ app: { probe } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(a.res.status, 200);
  assert.ok(a.res.headers.get("payment-receipt"), "control: the 200 carries its receipt");
  const id = a.payload.channelId;
  const r = await s.buyer.pay(`${s.app.base}/api/redirect`, { redirect: "manual" });
  assert.equal(r.res.status, 302);
  assert.equal(r.res.headers.get("payment-receipt"), null, "a 302 carries no receipt");
  const n = await s.buyer.pay(`${s.app.base}/api/notmod`);
  assert.equal(n.res.status, 304);
  assert.equal(n.res.headers.get("payment-receipt"), null, "a 304 carries no receipt");
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  await waitUntil(() => ["/api/ok", "/api/redirect", "/api/notmod"].every((p) => verdicts.some((v) => v.session && v.path === p)), { deadlineMs: 15_000 });
  const by = (p) => verdicts.find((v) => v.session && v.path === p);
  assert.equal(by("/api/ok")?.kept, true, "control: a 200 is kept, one sale");
  assert.equal(by("/api/redirect")?.kept, false, "a 302 is not kept: no sale");
  assert.equal(by("/api/notmod")?.kept, false, "a 304 is not kept: no sale");
  assert.deepEqual(s.app.served, ["/api/ok", "/api/redirect", "/api/notmod"], "every route ran");
  const ch = await channelOf(s, id);
  assert.equal(ch.spent, U(0.01), "only the 200 is counted");
  assert.equal(s.charged.length, 1, "one call charged: the 200");
  assert.equal(s.refused.length, 0);
  assert.equal(await sessions.settleMppSessionChannel(id), "settled");
  assert.equal(s.chain.paidTo(TREASURY), U(0.01), "settlement collects the 200 only");
  await s.app.close();
});

await test("a stored answer served again (an idempotent replay) is not charged again", async () => {
  const s = await scene();
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const r = await s.buyer.pay(`${s.app.base}/api/stored`);
  assert.equal(r.res.status, 200);
  assert.equal(r.res.headers.get("payment-receipt"), null);
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  assert.equal((await channelOf(s, a.payload.channelId)).spent, U(0.01), "the replay's hold went back");
  assert.equal(s.charged.length, 1);
  assert.deepEqual(await s.store.holds.list(), []);
  await s.app.close();
});

await test("the route's own input refusal comes before any hold", async () => {
  const s = await scene({ app: { preValidate: (req) => (req.query.bad ? { status: 400, body: { error: "bad input" } } : null) } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const { credential } = await s.buyer.credentialFor(`${s.app.base}/api/ok?bad=1`);
  const r = await s.buyer.send(`${s.app.base}/api/ok?bad=1`, credential);
  assert.equal(r.status, 400);
  const ch = await channelOf(s, id);
  assert.equal(ch.spent, U(0.01));
  assert.equal(ch.highestVoucherAmount, U(0.01), "the voucher was not even accepted");
  await s.app.close();
});

await test("a credential sent twice buys once", async () => {
  const s = await scene();
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const b = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(b.res.status, 200);
  const again = await s.buyer.send(`${s.app.base}/api/ok`, b.credential);
  assert.notEqual(again.status, 200);
  assert.ok(again.status >= 400 && again.status < 500);
  assert.match(String((await again.json()).detail), /does not add new funds/);
  const ch = await channelOf(s, b.payload.channelId);
  assert.equal(ch.spent, U(0.02));
  assert.equal(s.app.served.length, 2, "the replay ran nothing");
  // The opening credential replayed: its transaction is spent on chain.
  const s2 = await scene();
  const o = await s2.buyer.pay(`${s2.app.base}/api/ok`);
  const reopen = await s2.buyer.send(`${s2.app.base}/api/ok`, o.credential);
  assert.notEqual(reopen.status, 200);
  assert.equal((await channelOf(s2, o.payload.channelId)).spent, U(0.01));
  assert.equal(s2.app.served.length, 1);
  await s.app.close(); await s2.app.close();
});

await test("two calls at once on one channel: distinct vouchers both land, one voucher buys once", async () => {
  const s = await scene();
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const c1 = await s.buyer.credentialFor(`${s.app.base}/api/slow`);
  const c2 = await s.buyer.credentialFor(`${s.app.base}/api/slow`);
  assert.notEqual(Credential.deserialize(c1.credential).payload.cumulativeAmount, Credential.deserialize(c2.credential).payload.cumulativeAmount);
  const both = await Promise.all([s.buyer.send(`${s.app.base}/api/slow`, c2.credential), s.buyer.send(`${s.app.base}/api/slow`, c1.credential)]);
  // The higher voucher covers both calls whichever lands first; the lower one,
  // landing second, adds no new funds and is refused uncharged.
  const oks = both.filter((r) => r.status === 200).length;
  assert.ok(oks >= 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01) + U(0.01) * BigInt(oks));
  const c3 = await s.buyer.credentialFor(`${s.app.base}/api/slow`);
  const same = await Promise.all([1, 2, 3, 4].map(() => s.buyer.send(`${s.app.base}/api/slow`, c3.credential)));
  assert.equal(same.filter((r) => r.status === 200).length, 1, "one voucher, one call");
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  const ch = await channelOf(s, id);
  assert.equal(ch.spent, U(0.01) * BigInt(2 + oks));
  assert.equal(ch.spent, U(0.01) * BigInt(s.charged.length));
  assert.equal(s.app.served.length, s.charged.length, "every run was charged and every charge ran");
  await s.app.close();
});

await test("forged and altered credentials are refused before anything runs", async () => {
  const s = await scene();
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const base = await s.buyer.credentialFor(`${s.app.base}/api/ok`);
  const good = Credential.deserialize(base.credential);
  const reserialize = (c) => Credential.serialize(c);
  const cases = {
    "a voucher raised after signing": { ...good, payload: { ...good.payload, cumulativeAmount: "900000" } },
    "a voucher signed by a stranger": await (async () => {
      const stranger = privateKeyToAccount(generatePrivateKey());
      const signature = await Session.Precompile.Voucher.signVoucher(clientOn(s.chain)(stranger), stranger, { channelId: id, cumulativeAmount: BigInt(good.payload.cumulativeAmount) }, sessions.SESSION_ESCROW, 4217);
      return { ...good, payload: { ...good.payload, signature } };
    })(),
    "a challenge with a lowered price": { ...good, challenge: { ...good.challenge, request: { ...good.challenge.request, amount: "1" } } },
    "a challenge naming another recipient": { ...good, challenge: { ...good.challenge, request: { ...good.challenge.request, recipient: s.buyer.account.address } } },
    "a challenge minted with another secret": { ...good, challenge: { ...good.challenge, id: "A".repeat(good.challenge.id.length) } },
    "a payer named in the descriptor that is not the channel's": { ...good, payload: { ...good.payload, descriptor: { ...good.payload.descriptor, payer: TREASURY } } },
  };
  for (const [name, forged] of Object.entries(cases)) {
    const r = await s.buyer.send(`${s.app.base}/api/ok`, reserialize(forged));
    assert.ok(r.status >= 400 && r.status < 500, `${name}: refused (${r.status})`);
  }
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  assert.equal(s.app.served.length, 1);
  // The untouched credential still pays.
  assert.equal((await s.buyer.send(`${s.app.base}/api/ok`, base.credential)).status, 200);
  await s.app.close();
});

await test("a challenge buys its own price or more, never a dearer route, and an ineligible route never", async () => {
  const s = await scene();
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const cheap = await s.buyer.credentialFor(`${s.app.base}/api/cheap`);
  const dear = await s.buyer.send(`${s.app.base}/api/dear`, cheap.credential);
  assert.equal(dear.status, 402);
  assert.match((await dear.json()).type, /payment-insufficient/);
  const unpaid = await fetch(`${s.app.base}/api/identity`);
  assert.equal(s.buyer.sessionChallengeOf(unpaid), null, "no session offer on a route that is not eligible");
  const c = await s.buyer.credentialFor(`${s.app.base}/api/ok`);
  const r = await s.buyer.send(`${s.app.base}/api/identity`, c.credential);
  assert.equal(r.status, 402);
  assert.equal(s.buyer.sessionChallengeOf(r), null);
  assert.equal(s.app.served.includes("/api/identity"), false);
  assert.equal(s.app.served.includes("/api/dear"), false);
  // An expired challenge.
  const realNow = Date.now;
  const late = await s.buyer.credentialFor(`${s.app.base}/api/ok`);
  Date.now = () => realNow() + 301_000;
  try { assert.ok((await s.buyer.send(`${s.app.base}/api/ok`, late.credential)).status >= 400); } finally { Date.now = realNow; }
  await s.app.close();
});

await test("a channel over its unsettled cap settles in line; when settlement cannot land only the session offer is dropped", async () => {
  const s = await scene({ envOver: { MPP_SESSION_CHANNEL_MAX_UNSETTLED_USD: "0.03" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  for (let i = 0; i < 2; i++) assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 200);
  await new Promise((r) => setTimeout(r, 100)); // the early settle a half-full channel starts
  // The fourth call would put 0.04 unsettled: the gate settles first.
  assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 200);
  assert.ok(s.chain.paidTo(TREASURY) >= U(0.02), "spend was collected to make room");
  for (let i = 0; i < 3; i++) await s.buyer.pay(`${s.app.base}/api/ok`);
  await new Promise((r) => setTimeout(r, 100));
  // Now the chain refuses every settle.
  s.chain.failSends((fn) => (fn === "settle" ? Object.assign(new Error("execution reverted: paused"), { code: 3 }) : null));
  let dropped = null;
  for (let i = 0; i < 6 && !dropped; i++) {
    const p = await s.buyer.pay(`${s.app.base}/api/ok`);
    if (p.res.status !== 200) dropped = p;
  }
  assert.ok(dropped, "the cap trips once settlement cannot make room");
  assert.equal(dropped.res.status, 402);
  const offers = Challenge.deserializeList(dropped.res.headers.get("www-authenticate"));
  assert.deepEqual(offers.map((c) => c.method), ["other"], "the other offer stays, the session offer is left out");
  assert.match((await dropped.res.json()).detail, /Nothing was charged/);
  const ch = await channelOf(s, id);
  assert.ok(ch.spent - ch.settledOnChain <= U(0.03), "unsettled spend never passes the cap");
  assert.equal(ch.spent, U(0.01) * BigInt(s.charged.length));
  // An unpaid request still gets the session offer (the cap was this channel's).
  assert.ok(s.buyer.sessionChallengeOf(await fetch(`${s.app.base}/api/ok`)));
  await s.app.close();
});

await test("parallel calls on one channel never hold more unsettled spend than the channel cap", async () => {
  const s = await scene({ envOver: { MPP_SESSION_CHANNEL_MAX_UNSETTLED_USD: "0.03", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  s.chain.failSends((fn) => (fn === "settle" ? Object.assign(new Error("execution reverted: paused"), { code: 3 }) : null));
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(a.res.status, 200);
  const id = a.payload.channelId;
  // Eight vouchers made before any lands, each raising the total by one call.
  const creds = [];
  for (let i = 0; i < 8; i++) creds.push((await s.buyer.credentialFor(`${s.app.base}/api/slow`)).credential);
  // A slow chain read widens the window between the gate's first read and the hold.
  s.chain.setDelay(50);
  const outs = await Promise.all(creds.map((c) => s.buyer.send(`${s.app.base}/api/slow`, c)));
  s.chain.setDelay(0);
  const ch = await channelOf(s, id);
  assert.ok(ch.spent - ch.settledOnChain <= U(0.03), `unsettled spend stays at the cap (${ch.spent - ch.settledOnChain})`);
  await waitUntil(() => s.charged.length === s.app.served.length);
  assert.equal(ch.spent, U(0.01) * BigInt(s.charged.length), "every unit of spend is a charged call");
  // A 402 is a cap set-aside, or a voucher a higher one already covered.
  const over = [];
  for (const r of outs) if (r.status === 402 && /unsettled limit/.test((await r.clone().json().catch(() => ({}))).detail || "")) over.push(r);
  assert.ok(over.length >= 1, "a call over the cap is set aside");
  for (const r of over) {
    const offers = Challenge.deserializeList(r.headers.get("www-authenticate") || "");
    assert.ok(!offers.some((c) => c.intent === "session"), "the set-aside call's 402 carries no session offer");
    assert.ok(offers.some((c) => c.method === "other"), "and keeps the other rails' offers");
  }
  await s.app.close();
});

await test("parallel calls across one payer's channels never hold more than the payer cap", async () => {
  const s = await scene({ envOver: { MPP_SESSION_PAYER_MAX_UNSETTLED_USD: "0.03", MPP_SESSION_CHANNEL_MAX_UNSETTLED_USD: "1", MPP_SESSION_PAYER_MAX_CHANNELS: "4", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  s.chain.failSends((fn) => (fn === "settle" ? Object.assign(new Error("execution reverted: paused"), { code: 3 }) : null));
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(a.res.status, 200);
  // The same wallet's second channel, from a client with no memory of the first.
  const second = tempoClient.session({ account: s.buyer.account, getClient: async () => clientOn(s.chain)(s.buyer.account), maxDeposit: "1" });
  const twinCred = async (url) => second.createCredential({ challenge: s.buyer.sessionChallengeOf(await fetch(url)), context: {} });
  const b = await s.buyer.send(`${s.app.base}/api/ok`, await twinCred(`${s.app.base}/api/ok`));
  assert.equal(b.status, 200, "the second channel opens with one call");
  const ids = [...new Set(s.charged.map((c) => c.channelId))];
  assert.equal(ids.length, 2);
  const creds = [];
  for (let i = 0; i < 4; i++) creds.push((await s.buyer.credentialFor(`${s.app.base}/api/slow`)).credential, await twinCred(`${s.app.base}/api/slow`));
  s.chain.setDelay(50);
  const outs = await Promise.all(creds.map((c) => s.buyer.send(`${s.app.base}/api/slow`, c)));
  s.chain.setDelay(0);
  let total = 0n;
  for (const id of ids) { const ch = await channelOf(s, id); total += ch.spent - ch.settledOnChain; }
  assert.ok(total <= U(0.03), `the payer's unsettled spend stays at its cap (${total})`);
  assert.ok(outs.some((r) => r.status === 402 && !Challenge.deserializeList(r.headers.get("www-authenticate") || "").some((c) => c.intent === "session")), "a call over the payer cap gets the route's 402 without the session offer");
  await waitUntil(() => s.charged.length === s.app.served.length);
  await s.app.close();
});

await test("per-payer and total caps drop only the session offer; a route above the channel cap is never offered", async () => {
  const s = await scene({ envOver: { MPP_SESSION_PAYER_MAX_CHANNELS: "1", MPP_SESSION_CHANNEL_MAX_UNSETTLED_USD: "0.04" } });
  assert.equal(s.buyer.sessionChallengeOf(await fetch(`${s.app.base}/api/dear`)), null, "0.05 is above a 0.04 channel");
  await s.buyer.pay(`${s.app.base}/api/ok`);
  // The same wallet, a second client with no memory of the first channel.
  const twin = makeBuyer(s.chain);
  Object.defineProperty(twin, "account", { value: s.buyer.account });
  const second = tempoClient.session({ account: s.buyer.account, getClient: async () => clientOn(s.chain)(s.buyer.account), maxDeposit: "1" });
  const first = await fetch(`${s.app.base}/api/ok`);
  const cred = await second.createCredential({ challenge: twin.sessionChallengeOf(first), context: {} });
  assert.equal(Credential.deserialize(cred).payload.action, "open");
  const r = await twin.send(`${s.app.base}/api/ok`, cred);
  assert.equal(r.status, 402);
  assert.equal(twin.sessionChallengeOf(r), null);
  assert.equal(s.chain.sent().filter((t) => t.fn === "open").length, 1, "the second channel was never opened");
  await s.app.close();
  // Total cap: reached, so no unpaid 402 offers a session.
  const g = await scene({ envOver: { MPP_SESSION_GLOBAL_MAX_UNSETTLED_USD: "0.02", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  await g.buyer.pay(`${g.app.base}/api/ok`);
  assert.equal((await g.buyer.pay(`${g.app.base}/api/ok`)).res.status, 200);
  const third = await fetch(`${g.app.base}/api/ok`);
  assert.equal(third.status, 402);
  assert.equal(g.buyer.sessionChallengeOf(third), null, "the total cap withholds the offer");
  assert.equal(Challenge.deserializeList(third.headers.get("www-authenticate")).length, 1);
  assert.equal(sessions.mppSessionsOffered(), false);
  await g.app.close();
});

await test("an Idempotency-Key replayed on a session call is refused before any hold: one charge, whatever arrives", async () => {
  const s = await scene();
  const H = { headers: { "Idempotency-Key": "k-session-1" } };
  const a = await s.buyer.pay(`${s.app.base}/api/ok`, H);
  assert.equal(a.res.status, 200);
  const id = a.payload.channelId;
  const spent1 = (await channelOf(s, id)).spent;
  const again = await s.buyer.pay(`${s.app.base}/api/ok`, H);
  assert.equal(again.res.status, 409, "the replay is refused");
  assert.match(JSON.stringify(await again.res.json()), /already served/);
  assert.equal((await channelOf(s, id)).spent, spent1, "nothing more was held");
  assert.equal(s.charged.length, 1, "one charge");
  // Another key, or the same key with another body or route, is a new call.
  assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`, { headers: { "Idempotency-Key": "k-session-2" } })).res.status, 200);
  assert.equal(s.charged.length, 2);
  // Two at once under one key: one runs and is charged, the other is refused.
  const both = await Promise.all([0, 1].map(() => s.buyer.pay(`${s.app.base}/api/slow`, { headers: { "Idempotency-Key": "k-race" } })));
  assert.deepEqual(both.map((x) => x.res.status).sort(), [200, 409]);
  assert.equal(s.charged.length, 3, "the race charged once");
  // A call that did not end 200 frees its key: the retry runs.
  const f = await s.buyer.pay(`${s.app.base}/api/fail`, { headers: { "Idempotency-Key": "k-fail" } });
  assert.equal(f.res.status, 500);
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  const f2 = await s.buyer.pay(`${s.app.base}/api/fail`, { headers: { "Idempotency-Key": "k-fail" } });
  assert.equal(f2.res.status, 500, "a failed call's key is free for the retry, and the retry is not charged either");
  assert.equal(s.charged.length, 3);
  await s.app.close();
});

await test("the total cap is the service's: another replica's holds in the shared tally withhold this one's", async () => {
  const { createMemoryLimits } = await import("../src/shared-limits.js");
  const shared = createMemoryLimits();
  const s = await scene({ envOver: { MPP_SESSION_GLOBAL_MAX_UNSETTLED_USD: "0.03", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { shared } });
  assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 200);
  assert.equal((await shared.counterGet("mpp-session", "unsettled")).value, Number(U(0.01)), "a kept hold is in the shared tally");
  // Another replica holds 0.02 more: this process's own figure is still 0.01.
  await shared.counterAdd("mpp-session", "unsettled", Number(U(0.02)), 60_000);
  const over = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(over.res.status, 402, "over the shared total, the session credential is set aside");
  assert.equal((await shared.counterGet("mpp-session", "unsettled")).value, Number(U(0.03)), "a refused reservation is taken back");
  // A failed call gives its reservation back.
  await shared.counterAdd("mpp-session", "unsettled", -Number(U(0.02)), 60_000);
  const f = await s.buyer.pay(`${s.app.base}/api/fail`);
  assert.equal(f.res.status, 500);
  await waitUntil(async () => (await shared.counterGet("mpp-session", "unsettled")).value === Number(U(0.01)), { deadlineMs: 15_000 });
  assert.equal((await shared.counterGet("mpp-session", "unsettled")).value, Number(U(0.01)), "the failed call's reservation is back");
  // The sweep sets the tally to what the channels say.
  await shared.counterAdd("mpp-session", "unsettled", 999, 60_000);
  await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal((await shared.counterGet("mpp-session", "unsettled")).value, Number(U(0.01)), "the sweep's reading replaces the tally");
  await s.app.close();
});

await test("the books' guard: only a call whose hold is kept is a sale (mppSessionCallKept, read where the server books a sale)", async () => {
  const verdicts = [];
  // Read the guard after the gate's own finish listener, as the server's sale
  // booking does (it runs on the answer's finish, after the route).
  const probe = (req, res) => res.once("finish", () => setImmediate(() => verdicts.push({ path: req.path, session: !!sessions.mppSessionCallOf(req), kept: sessions.mppSessionCallKept(req, res), status: res.statusCode })));
  const s = await scene({ app: { probe } });
  assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 200);
  assert.equal((await s.buyer.pay(`${s.app.base}/api/fail`)).res.status, 500);
  assert.equal((await s.buyer.pay(`${s.app.base}/api/stored`)).res.status, 200);
  await waitUntil(() => ["/api/ok", "/api/fail", "/api/stored"].every((p) => verdicts.some((v) => v.session && v.path === p)), { deadlineMs: 15_000 });
  const paid = verdicts.filter((v) => v.session);
  const by = (p) => paid.find((v) => v.path === p);
  assert.equal(by("/api/ok")?.kept, true, "a 200 served to the buyer is kept: one sale");
  assert.equal(by("/api/fail")?.kept, false, "a 500 is not kept: no sale");
  assert.equal(by("/api/stored")?.kept, false, "an answer served again from the idempotency store is not kept: no second sale");
  const unpaid = verdicts.filter((v) => !v.session);
  assert.ok(unpaid.length >= 3 && unpaid.every((v) => v.kept === false), "a request with no session call is never read as a kept session call");
  const { serverSource } = await import("./lib/server-source.js");
  const server = serverSource();
  assert.match(server, /if \(mppSessionCallOf\(req\) && !mppSessionCallKept\(req, res\)\) return;/, "the server's sale booking returns for an unkept session call");
  await s.app.close();
});

await test("the sweep settles on its schedule and collects exactly what was spent", async () => {
  const s = await scene({ envOver: { MPP_SESSION_SETTLE_MIN_USD: "0.02" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  let pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.ran, true);
  assert.equal(s.chain.paidTo(TREASURY), 0n, "under the settle minimum nothing is sent");
  await s.buyer.pay(`${s.app.base}/api/ok`);
  await s.buyer.pay(`${s.app.base}/api/fail`);
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.open, 1);
  assert.equal(s.chain.paidTo(TREASURY), U(0.02));
  assert.equal(s.chain.channel(id).settled, U(0.02));
  assert.equal(pass.unsettledUsd, 0);
  assert.equal(s.chain.sent().filter((t) => t.fn === "settle").every((t) => t.from === operator.address.toLowerCase()), true, "the operator settles, never the treasury");
  assert.equal(sessions.mppSessionStatus().status, "ok");
  // The settlement is on the record the daily reconcile reads, with what it paid.
  const recorded = (await sessions.mppSessionSettlements(0)).filter((r) => r.channel === id.toLowerCase());
  assert.equal(recorded.length, 1);
  assert.match(recorded[0].tx, /^0x[0-9a-f]{64}$/);
  assert.equal(BigInt(recorded[0].deltaAtomic), U(0.02));
  assert.equal(recorded[0].decimals, 6);
  await s.app.close();
});

await test("a payer's own close request is answered inside the grace: spend captured, the rest returned", async () => {
  let t = Math.floor(Date.now() / 1000);
  const s = await scene({ now: () => t, envOver: { MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const ch = await channelOf(s, id);
  await Session.Precompile.Chain.requestCloseOnChain(clientOn(s.chain)(s.buyer.account), ch.descriptor, sessions.SESSION_ESCROW, { account: s.buyer.account });
  assert.notEqual(s.chain.channel(id).closeRequestedAt, 0);
  t += 300;
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.closed, 1);
  assert.equal(s.chain.paidTo(TREASURY), U(0.02), "the unsettled remainder was captured");
  assert.equal(s.chain.refundedTo(s.buyer.account.address), U(1) - U(0.02));
  assert.deepEqual(await s.store.open.list(), []);
  assert.equal((await sessions.mppSessionStatement(id)).status, "closed");
  // A voucher on the closed channel buys nothing.
  const late = await s.buyer.pay(`${s.app.base}/api/ok`);
  if (late.payload?.channelId === id) assert.notEqual(late.res.status, 200);
  await s.app.close();
});

await test("a deposit withdrawn before its spend was captured is reported, never silent", async () => {
  let t = Math.floor(Date.now() / 1000);
  const s = await scene({ now: () => t, envOver: { MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const ch = await channelOf(s, id);
  const payerClient = clientOn(s.chain)(s.buyer.account);
  await Session.Precompile.Chain.requestCloseOnChain(payerClient, ch.descriptor, sessions.SESSION_ESCROW, { account: s.buyer.account });
  t += 901;
  await Session.Precompile.Chain.withdrawOnChain(payerClient, ch.descriptor, sessions.SESSION_ESCROW, { account: s.buyer.account });
  const lost = [];
  const pass = await sessions.runMppSessionSweep({ log: () => {}, onUnrecovered: (channelId, usd) => lost.push({ channelId, usd }) });
  assert.equal(pass.unrecovered, 1);
  assert.deepEqual(lost, [{ channelId: id.toLowerCase(), usd: 0.01 }]);
  assert.equal(sessions.mppSessionStatus().status, "attention");
  assert.ok(sessions.mppSessionStatus({ full: true }).reasons.includes("unrecovered"));
  assert.deepEqual(await s.store.open.list(), []);
  await s.app.close();
});

await test("the buyer's close credential settles the final amount and returns the rest", async () => {
  const s = await scene();
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const ch = await channelOf(s, id);
  const first = await fetch(`${s.app.base}/api/ok`);
  const closeCred = await s.buyer.method.createCredential({ challenge: s.buyer.sessionChallengeOf(first), context: { action: "close", channelId: id, descriptor: ch.descriptor, cumulativeAmountRaw: ch.spent.toString() } });
  const r = await fetch(`${s.app.base}/api/ok`, { method: "POST", headers: { Authorization: closeCred } });
  assert.equal(r.status, 204);
  assert.ok(r.headers.get("payment-receipt"));
  assert.equal(s.chain.paidTo(TREASURY), U(0.02));
  assert.equal(s.chain.refundedTo(s.buyer.account.address), U(1) - U(0.02));
  assert.equal(s.chain.channel(id).deposit, 0n);
  assert.deepEqual(await s.store.open.list(), []);
  assert.equal(s.app.served.length, 2, "a close runs no route");
  const recorded = (await sessions.mppSessionSettlements(0)).filter((r) => r.channel === id.toLowerCase());
  assert.equal(recorded.length, 1, "the buyer's close is on the settlement record too");
  assert.equal(BigInt(recorded[0].deltaAtomic), U(0.02));
  await s.app.close();
});

await test("a restart in the middle of a session: the next voucher lands on the same channel and totals", async () => {
  const s = await scene({ envOver: { MPP_SESSION_SETTLE_MIN_USD: "0.01" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const pending = await s.buyer.credentialFor(`${s.app.base}/api/ok`);
  await s.app.close();
  // A new process: no engine, no caches; the same store and chain.
  const again = await scene({ store: SUITE_STORE === "memory" ? s.store : createSessionStore(SUITE_STORE === "redis" ? { mode: "redis", prefix: `a402-mpps-suite-${process.pid}-${seq - 0}:` } : { mode: "pg" }), chain: s.chain, envOver: { MPP_SESSION_SETTLE_MIN_USD: "0.01" } });
  const r = await s.buyer.send(`${again.app.base}/api/ok`, pending.credential);
  assert.equal(r.status, 200, "a voucher signed before the restart is honored after it");
  const replay = await s.buyer.send(`${again.app.base}/api/ok`, pending.credential);
  assert.notEqual(replay.status, 200, "and still buys once");
  const ch = await again.store.get(id.toLowerCase());
  assert.equal(ch.spent, U(0.03));
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.supervised, 1, "the channel is still supervised after the restart");
  assert.equal(s.chain.paidTo(TREASURY), U(0.03));
  await again.app.close();
});

// A session call to /api/slow whose client leaves before the answer. The
// buyer leaves once the route is running (its hold is written before the
// route runs), and the helper returns once the server has seen the close
// (and, with the recorder at the close, the route has ended its answer):
// waits on the events, never fixed pauses, so a loaded host (a slow store
// read before the route) neither aborts before the hold nor returns before
// the close is decided.
async function hangUpOn(s) {
  const c = await s.buyer.credentialFor(`${s.app.base}/api/slow`);
  const ac = new AbortController();
  const routeRuns = s.app.served.length, closes = s.app.earlyCloses.length, ends = s.app.slowEnds.length;
  const p = s.buyer.send(`${s.app.base}/api/slow`, c.credential, { signal: ac.signal }).catch(() => null);
  await waitUntil(() => s.app.served.length > routeRuns, { deadlineMs: 15_000 });
  ac.abort();
  await p;
  // The server saw the close. Where the recorder decides at the close, also
  // until the route has ended its answer (the call's lease is renewed until
  // then); where it decides at the answer's end, the route is left running:
  // those checks act while it runs.
  await waitUntil(() => s.app.earlyCloses.length > closes && (s.app.hangupAt === "end" || s.app.slowEnds.length > ends), { deadlineMs: 15_000 });
}

await test("a forgiven hang-up the channel cannot take back is booked owed once, and no sweep books it again", async () => {
  const refusals = [];
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 1500, hangupAt: "end", hangup: () => ({ forgiven: true, spent: true, row: { priceUsd: 0.01, network: "tempo" }, onCreditRefused: (row, how) => refusals.push({ tx: row.tx, how }) }) } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  await hangUpOn(s);
  const [h] = await s.store.holds.list();
  // The abandoned call's spend settles before its recorder decides.
  assert.equal(await sessions.settleMppSessionChannel(id), "settled");
  await waitUntil(() => s.app.hangups.length === 1, { deadlineMs: 15_000 });
  assert.equal(await s.app.hangups[0].decision.outcome, "declined");
  assert.deepEqual(refusals, [{ tx: `mpp-session-credit:${h.id}`, how: "declined" }], "owed once, under the evidence every refusal is booked under");
  assert.ok((await s.store.get(id)).a402GiveBacks[h.id].booked > 0);
  const owed = [];
  await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused: (row) => owed.push(row), now: Date.now() + 26 * 3_600_000 });
  assert.deepEqual(owed, []);
  assert.equal(refusals.length, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  await s.app.close();
});

await test("a buyer gone before the first byte: credited on a forgiven ticket, owed otherwise, decided once", async () => {
  let verdict = { forgiven: true, spent: true, row: { priceUsd: 0.01, network: "tempo" } };
  const credited = [], refusals = [];
  const s = await scene({ app: { slowMs: 400, hangup: () => ({ ...verdict, onCredited: () => credited.push(1), onCreditRefused: (row, how) => refusals.push(how) }) } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await hangUpOn(s);
  assert.equal(s.app.hangups.length, 1);
  const first = s.app.hangups[0];
  assert.equal(first.decision.credited, true);
  assert.equal(await first.decision.outcome, "credited");
  assert.equal((await channelOf(s, id)).spent, U(0.01), "the forgiven hold went back to the channel");
  assert.equal(first.again(), first.decision, "one decision per request");
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  assert.deepEqual(await s.store.holds.list(), [], "a decided hold is off the list");
  assert.equal(s.charged.length, 1, "the abandoned call is not a kept charge");
  assert.equal(sessions.mppSessionCallKept(first.req, { statusCode: 200 }), false);
  // No ticket (or a lasting effect, or a connector that only stopped waiting): the charge stands, owed.
  for (const keep of [{ forgiven: false, spent: false }, { forgiven: true, spent: false }, { forgiven: true, spent: true, lastingEffect: true }, { forgiven: true, spent: true, reason: "connector stopped waiting" }]) {
    verdict = { ...keep, row: { priceUsd: 0.01, network: "tempo" } };
    const before = (await channelOf(s, id)).spent;
    await hangUpOn(s);
    const h = s.app.hangups.at(-1);
    assert.equal(h.decision.credited, undefined);
    assert.equal(h.decision.deferred, true, "owed only once the hold is taken atomically");
    const d = await h.decision.decided;
    assert.equal(d.credited, undefined);
    assert.equal(d.row.wire, "mpp-session");
    assert.match(d.row.tx, /^mpp-session-hangup:[0-9a-f-]{36}$/);
    assert.equal(h.again(), d, "asked again once decided: the final answer");
    assert.equal((await channelOf(s, id)).spent, before + U(0.01), `${JSON.stringify(keep)}: the charge stands`);
    assert.deepEqual(await s.store.holds.list(), []);
  }
  assert.equal(new Set(s.app.hangups.slice(1).map((h) => h.again().row.tx)).size, 4, "each owed row has its own evidence");
  assert.deepEqual(credited, [1]);
  assert.deepEqual(refusals, []);
  assert.equal(sessions.mppSessionHungUp({}, { forgiven: true, spent: true }), null, "a request that is not a session call has no decision");
  // A call that ended 200 and delivered is never re-decided as a hang-up.
  assert.equal(sessions.mppSessionHungUp(s.reqs[0], { forgiven: true, spent: true }), null);
  assert.equal((await channelOf(s, id)).spent, U(0.05));
  await s.app.close();
});

await test("a wallet this server blocked cannot open or use a session; nothing is held", async () => {
  const s = await scene({});
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(a.res.status, 200, "CONTROL: before the block the session serves");
  const id = a.payload.channelId;
  blockedWallets.addBlockedWallet(s.buyer.account.address);
  try {
    const b = await s.buyer.pay(`${s.app.base}/api/ok`);
    assert.equal(b.res.status, 403, "a voucher from a blocked wallet is refused");
    assert.equal(s.charged.length, 1, "and is not charged");
    assert.equal((await channelOf(s, id)).spent, U(0.01), "nothing more is held on the channel");
    // The control call's keep lands just after its 200 (an atomic store step):
    // wait for it, then no hold is left.
    await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 5_000 });
    assert.deepEqual(await s.store.holds.list(), []);
  } finally { blockedWallets.__resetRuntimeBlockedWallets(); }
  await s.app.close();
});

await test("a buyer who leaves mid-answer after a 200's headers is charged once, never given back", async () => {
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 1500, hangup: () => null } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const c = await s.buyer.credentialFor(`${s.app.base}/api/partial`);
  const ac = new AbortController();
  const r = await s.buyer.send(`${s.app.base}/api/partial`, c.credential, { signal: ac.signal });
  assert.equal(r.status, 200, "the headers of a 200 went out");
  const reader = r.body.getReader();
  await reader.read(); // the first bytes reached the buyer
  ac.abort();
  await reader.cancel().catch(() => {});
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 5_000 });
  assert.equal(s.charged.length, 2, "the cut-off 200 is one kept charge");
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  // Past the stale age, a sweep finds nothing to give back.
  await new Promise((r2) => setTimeout(r2, 1_200));
  sessions.__resetMppSessionsForTests();
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 0, "no hold is left for the sweep");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "and nothing is credited back");
  await s.app.close();
});

await test("a hold whose process stopped mid-call is given back by the sweep, once", async () => {
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 400, hangup: () => null } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  // The keep is one atomic store step after the answer ends (it must find no
  // sweep's mark on the hold), so it lands just after the buyer reads the 200.
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  assert.deepEqual(await s.store.holds.list(), [], "a kept call leaves no hold");
  await hangUpOn(s); // nobody decides it: the process is gone as far as the hold knows
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  const listed = await s.store.holds.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].amount, "10000");
  let pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 0, "a young hold is left alone (its call may still be running)");
  // Its lease ran until the route ended the answer undecided; past that lease:
  await new Promise((r) => setTimeout(r, 1100));
  // A restart: no engine, no memory of the call.
  sessions.__resetMppSessionsForTests();
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  assert.deepEqual(await s.store.holds.list(), []);
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.01), "given back once");
  // Two holders of the same hold (another replica's sweep, a request that
  // ended late): the channel takes the credit once, whoever asks.
  await s.buyer.pay(`${s.app.base}/api/ok`);
  await hangUpOn(s);
  const [h] = await s.store.holds.list();
  const asAnother = () => sessions.creditMppSessionCall({ channelId: h.channel, callId: h.id, amountAtomic: BigInt(h.amount) });
  assert.deepEqual(await Promise.all([asAnother(), asAnother(), asAnother()]), ["credited", "credited", "credited"]);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "three askers, one credit");
  await new Promise((r) => setTimeout(r, 1100));
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "and the sweep's own ask changes nothing more");
  await s.app.close();
});

await test("a hold the channel cannot take back is handed on to be booked as owed", async () => {
  // Spend that settled on chain before the credit arrives cannot go back.
  const s2 = await scene();
  const o = await s2.buyer.pay(`${s2.app.base}/api/ok`);
  const id2 = o.payload.channelId;
  const call = { channelId: id2.toLowerCase(), callId: "late", amountAtomic: U(0.01) };
  assert.equal(await sessions.settleMppSessionChannel(id2), "settled");
  const recorded = (await sessions.mppSessionSettlements(0)).filter((r) => r.channel === id2.toLowerCase());
  assert.equal(recorded.length, 1, "an in-line settlement is on the settlement record");
  assert.equal(BigInt(recorded[0].deltaAtomic), U(0.01));
  assert.equal(await sessions.creditMppSessionCall(call), "declined", "spend already settled cannot be credited");
  assert.equal((await channelOf(s2, id2)).spent, U(0.01));
  await s2.app.close();
});

await test("a stale hold whose decline is already booked or served is listed off and booked no more; one nobody decided is booked once no answer can still come", async () => {
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const o = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = o.payload.channelId.toLowerCase();
  assert.equal(await sessions.settleMppSessionChannel(id), "settled");
  const hold = (callId) => s.store.holds.add(callId, { channel: id, amount: String(U(0.01)), at: Date.now() - 5_000, owner: "a-process-gone", leaseUntil: 0 });
  const declined = async (mark) => {
    const call = { channelId: id, callId: `${mark}-${randomUUID()}`, amountAtomic: U(0.01) };
    assert.equal(await sessions.creditMppSessionCall(call), "declined");
    assert.equal(await sessions.__markMppSessionDeclineForTests(call, mark), "claimed");
    assert.equal(await sessions.__markMppSessionDeclineForTests(call, mark === "booked" ? "served" : "booked"), mark, "the other mark cannot follow");
    await hold(call.callId);
    return call;
  };
  await declined("booked");
  await declined("served");
  const fresh = `fresh-${randomUUID()}`;
  await hold(fresh);
  const owed = [];
  const onCreditRefused = (row, how) => owed.push({ tx: row.tx, how });
  let pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused });
  assert.equal(pass.holdsReturned, 2, "the booked and the served one are listed off");
  assert.deepEqual(owed, [], "neither is booked again");
  assert.deepEqual((await s.store.holds.list()).map((h) => h.id), [fresh], "the undecided one waits: its call may still answer 200");
  // Past the age any call may still answer: booked, once.
  const later = Date.now() + 26 * 3_600_000;
  pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused, now: later });
  assert.deepEqual(owed, [{ tx: `mpp-session-credit:${fresh}`, how: "declined" }]);
  assert.deepEqual(await s.store.holds.list(), []);
  pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused, now: later });
  assert.equal(owed.length, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  await s.app.close();
});

// The lost acknowledgement. A store that lands an update and then loses the
// answer to it (a connection reset after the commit), a store that cannot be
// read at the moment of the refusal, and a process that stops between the
// acceptance and the hold. `faults` arms each once.
function faultyStore(st) {
  const faults = { loseAck: false, failAcceptRead: false, hangHold: false, failAcceptRemove: false, failReturnedMark: false, holdGate: null };
  const store = {
    ...st,
    async update(key, fn, opts) {
      const out = await st.update(key, fn, opts);
      if (opts && faults.loseAck) { faults.loseAck = false; throw new Error("connection reset after commit"); }
      return out;
    },
    accepts: {
      ...st.accepts,
      async get(id) { if (faults.failAcceptRead) { faults.failAcceptRead = false; throw new Error("store unreachable"); } return st.accepts.get(id); },
      // Armed with true (every record) or a Set of call ids (those only).
      async remove(id) { if (faults.failAcceptRemove === true || faults.failAcceptRemove?.has?.(id)) throw new Error("store unreachable"); return st.accepts.remove(id); },
      // The write that marks a record's give-back decided does not land.
      async update(id, fn) {
        return st.accepts.update(id, (cur) => {
          const change = fn(cur);
          if ((faults.failReturnedMark === true || faults.failReturnedMark?.has?.(id)) && change?.op === "set" && change.value?.returned && !cur?.returned) throw new Error("store unreachable");
          return change;
        });
      },
    },
    holds: {
      ...st.holds,
      async add(id, meta) {
        if (faults.hangHold) { faults.hangHold = false; return new Promise(() => {}); }
        // A process that stalls between the acceptance and the hold, then goes on.
        if (faults.holdGate) { const gate = faults.holdGate; faults.holdGate = null; await gate; }
        return st.holds.add(id, meta);
      },
    },
  };
  return { store, faults };
}
const freshStore = (prefix = `a402-mpps-suite-${process.pid}-${++seq}:`) => createSessionStore(SUITE_STORE === "redis" ? { mode: "redis", prefix } : SUITE_STORE === "pg" ? { mode: "pg" } : { mode: "memory" });
const acceptsOf = async (st, id) => (await st.accepts.list()).filter((a) => a.channel === String(id).toLowerCase());

// A store whose hold updates can be made to fail while a call runs (the
// serving process stops vouching for its call while the call goes on): while
// `faults.failRenew` is armed every hold update throws, so no lease renews.
// While `faults.failHoldRemove` is armed a hold cannot be removed (a sweep
// that credited stops before its hold leaves the list).
function renewFaultStore(st) {
  const faults = { failRenew: false, failHoldRemove: false };
  const store = {
    ...st,
    holds: {
      ...st.holds,
      async update(id, fn) {
        if (faults.failRenew) throw new Error("store unreachable");
        return st.holds.update(id, fn);
      },
      async remove(id) {
        if (faults.failHoldRemove) throw new Error("store unreachable");
        return st.holds.remove(id);
      },
    },
  };
  return { store, faults };
}

await test("a hold whose call is still running past the stale age is not given back, and is kept on its 200", async () => {
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 2600 } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const slow = s.buyer.pay(`${s.app.base}/api/slow`);
  // The hold is written before the route runs: read it once it is there.
  await waitUntil(async () => (await s.store.holds.list()).length === 1, { deadlineMs: 15_000 });
  const [h] = await s.store.holds.list();
  assert.ok(h && typeof h.owner === "string" && h.owner.length > 0, "the hold names its owner");
  assert.ok(Number(h.leaseUntil) > Date.now(), "and carries a running lease");
  // Past the stale age (the hold's own age, read from the store): the call is
  // still running and has renewed its lease. The call runs 2.6 s and renews
  // every third of its 1 s lease, so both hold well before it ends.
  await waitUntil(async () => { const [r] = await s.store.holds.list(); return Boolean(r) && Date.now() - Number(r.at) > 1000 && Number(r.leaseUntil) > Number(h.leaseUntil); }, { deadlineMs: 1_500 });
  const [renewed] = await s.store.holds.list();
  assert.ok(Date.now() - Number(renewed.at) > 1000, "the hold is older than the stale age");
  assert.ok(Number(renewed.leaseUntil) > Number(h.leaseUntil), "the running call renewed its lease");
  let pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 0, "a running call's hold is not given back on its age");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "its price is still held");
  // Another replica's sweep (another owner, another process) leaves it too.
  sessions.__resetMppSessionsForTests();
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 0);
  const done = await slow;
  assert.equal(done.res.status, 200);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await channelOf(s, id)).spent, U(0.02), "the 200 is kept: charged once, collected");
  assert.deepEqual(await s.store.holds.list(), [], "and its hold is off the list");
  assert.equal(s.charged.length, 2);
  await new Promise((r) => setTimeout(r, 1100));
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "nothing is given back after");
  await s.app.close();
});

await test("a hold whose owner stopped renewing (lease lapsed) is given back once; a call that ends after that sweep is not served free nor credited twice", async () => {
  const f = renewFaultStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 2600 } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  // The first call's keep (its record marked, then its hold off the list)
  // lands after its answer ends: wait for it before the fault is armed.
  await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  // A 200 that ends after the sweep took its hold.
  f.faults.failRenew = true;
  const slow = s.buyer.pay(`${s.app.base}/api/slow`);
  await new Promise((r) => setTimeout(r, 1500));
  f.faults.failRenew = false;
  let pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 1, "the lapsed hold is taken by the sweep");
  assert.equal((await channelOf(s, id)).spent, U(0.01), "and given back");
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 0, "once");
  assert.equal((await slow).res.status, 200);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await channelOf(s, id)).spent, U(0.02), "the 200 served after the sweep is charged again: not served free");
  assert.deepEqual(await s.store.holds.list(), []);
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal((await channelOf(s, id)).spent, U(0.02), "and nothing moves after");
  // A failure that ends after the sweep took its hold: credited once.
  sessions.__resetMppSessionsForTests(); // past the store fault's hold on the offer
  f.faults.failRenew = true;
  const failing = s.buyer.pay(`${s.app.base}/api/slowfail`);
  await new Promise((r) => setTimeout(r, 1500));
  f.faults.failRenew = false;
  assert.equal((await channelOf(s, id)).spent, U(0.03));
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 1);
  assert.equal((await failing).res.status, 500);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await channelOf(s, id)).spent, U(0.02), "the sweep and the request's own credit give it back once");
  assert.deepEqual(s.refused, []);
  // An owner gone for good (a restart, no request left): given back once.
  // Its renewals fail until its route has ended the answer (the lease of a
  // call whose buyer left runs until then).
  sessions.__resetMppSessionsForTests();
  f.faults.failRenew = true;
  await hangUpOn(s);
  await new Promise((r) => setTimeout(r, 2300));
  f.faults.failRenew = false;
  assert.equal((await channelOf(s, id)).spent, U(0.03));
  await new Promise((r) => setTimeout(r, 1100));
  sessions.__resetMppSessionsForTests();
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "given back once");
  await s.app.close();
});

await test("a 200 that ends while a sweep's reclaimed mark is still on its hold is charged again, not kept as it stood", async () => {
  const f = renewFaultStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 4500 } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  f.faults.failRenew = true;
  const slow = s.buyer.pay(`${s.app.base}/api/slow`);
  await new Promise((r) => setTimeout(r, 1500));
  f.faults.failRenew = false;
  // The sweep credits, then cannot take the hold off the list: its mark stays.
  f.faults.failHoldRemove = true;
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  f.faults.failHoldRemove = false;
  assert.equal(pass.holdsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01), "the sweep gave the price back");
  const [marked] = await f.store.holds.list();
  assert.ok(marked && marked.reclaimed, "the hold is still listed, marked reclaimed");
  assert.equal((await slow).res.status, 200, "the call was still running and ends 200");
  // The re-collection runs after the response ends, and the hold leaves the
  // list only after the charge lands (src/mpp-sessions.js decideOnEnd: the
  // recharge, then dropHold): wait for each step under a deadline.
  await waitUntil(async () => (await channelOf(s, id)).spent === U(0.02), { deadlineMs: 15_000 });
  assert.equal((await channelOf(s, id)).spent, U(0.02), "the 200 that found the mark is charged again: not served free");
  await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  assert.deepEqual(await f.store.holds.list(), [], "and the hold leaves the list");
  await new Promise((r) => setTimeout(r, 1100));
  sessions.__resetMppSessionsForTests();
  await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal((await channelOf(s, id)).spent, U(0.02), "nothing moves after");
  await s.app.close();
});

// A store whose hold steps can be refused by kind while `faults` names it:
// `blockRenew` refuses a lease renewal (the serving process stops vouching
// for its call while the call goes on, but every other step lands, so a
// sweep can take the hold and the request's own take still runs), and
// `failTake` refuses the step that takes a hold off the list for a keep (a
// store that answers nothing else wrong). Each step is told apart by what it
// does to a hold that is listed.
function stepFaultStore(st) {
  const faults = { blockRenew: false, failTake: false, failChannel: false };
  const kind = (fn) => { try { const r = fn({ channel: "probe", amount: "1", at: 0, leaseUntil: 0 }); return r?.op === "delete" ? "take" : r?.op === "set" && r.value && !r.value.reclaimed && Number(r.value.leaseUntil) > 0 ? "renew" : "other"; } catch { return "other"; } };
  const store = {
    ...st,
    // While armed, no write to a channel's record lands (a credit included).
    async update(key, fn, opts) { if (faults.failChannel) throw new Error("store unreachable"); return st.update(key, fn, opts); },
    holds: {
      ...st.holds,
      async update(id, fn) {
        const k = kind(fn);
        if ((faults.blockRenew && k === "renew") || (faults.failTake && k === "take")) throw new Error("store unreachable");
        return st.holds.update(id, fn);
      },
    },
  };
  return { store, faults };
}
const OWED_VERDICT = { forgiven: false, spent: false, row: { priceUsd: 0.01, network: "tempo" } };

await test("a hung-up call whose hold a sweep took but could not credit: the recorder that decides the decline books it, once", async () => {
  // "taken": the recorder's keep finds the hold taken; "reclaimed": a renewal saw it taken first.
  for (const branch of ["taken", "reclaimed"]) {
    const f = stepFaultStore(freshStore());
    const owed = [];
    const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 4000, hangupAt: "end", hangup: () => ({ ...OWED_VERDICT, onCreditRefused: (row, how) => owed.push({ tx: row.tx, how }) }) } });
    const a = await s.buyer.pay(`${s.app.base}/api/ok`);
    const id = a.payload.channelId.toLowerCase();
    await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
    f.faults.blockRenew = true;
    await hangUpOn(s);
    const [h] = await f.store.holds.list();
    assert.ok(h, `${branch}: the hung-up call's hold is listed`);
    // Its spend settles on chain: the channel can no longer take it back.
    assert.equal(await sessions.settleMppSessionChannel(id), "settled");
    await new Promise((r) => setTimeout(r, 1100));
    // The sweep takes the lapsed hold; its credit does not land.
    const sweepOwed = [];
    f.faults.failChannel = true;
    let pass;
    try { pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused: (row, how) => sweepOwed.push({ tx: row.tx, how }) }); } finally { f.faults.failChannel = false; }
    assert.equal(pass.holdsReturned, 0, `${branch}: the sweep's credit did not land`);
    assert.equal((await f.store.holds.list())[0]?.reclaimed > 0, true, `${branch}: the hold is marked taken`);
    if (branch === "reclaimed") { f.faults.blockRenew = false; await new Promise((r) => setTimeout(r, 700)); }
    await waitUntil(() => s.app.hangups.length === 1, { deadlineMs: 15_000 });
    const first = s.app.hangups[0].decision;
    assert.equal(Boolean(first.deferred), branch === "taken", `${branch}: decided on that branch`);
    const d = first.decided ? await first.decided : first;
    assert.equal(d.row, undefined, `${branch}: no hang-up owed row`);
    assert.equal(await d.outcome, "declined", `${branch}: the recorder decides the decline`);
    f.faults.blockRenew = false;
    assert.deepEqual(owed, [{ tx: `mpp-session-credit:${h.id}`, how: "declined" }], `${branch}: booked once by the ask that decided it`);
    // The sweep's next pass reads the decision back and books nothing more.
    await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
    pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused: (row, how) => sweepOwed.push({ tx: row.tx, how }), now: Date.now() + 120_000 });
    assert.deepEqual(sweepOwed, [], `${branch}: no second owed row`);
    assert.equal((await channelOf(s, id)).spent, U(0.02), `${branch}: nothing credited`);
    await s.app.close();
  }
});

await test("a sweep that declines a lapsed hold first: the call that then ends 200 is charged once and owed nothing; one that ends 500 is owed once", async () => {
  for (const route of ["slow", "slowfail"]) {
    const f = stepFaultStore(freshStore());
    const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 3000 } });
    const a = await s.buyer.pay(`${s.app.base}/api/ok`);
    const id = a.payload.channelId.toLowerCase();
    await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
    const unrecovered = sessions.mppSessionStatus({ full: true }).unrecovered;
    // The serving process stops renewing while the route runs on.
    f.faults.blockRenew = true;
    const running = s.buyer.pay(`${s.app.base}/api/${route}`);
    await waitUntil(async () => (await f.store.holds.list()).length === 1, { deadlineMs: 15_000 });
    const [h] = await f.store.holds.list();
    // Its spend settles on chain: the channel can no longer take it back.
    assert.equal(await sessions.settleMppSessionChannel(id), "settled");
    await new Promise((r) => setTimeout(r, 1100));
    const owed = [];
    const onCreditRefused = (row, how) => owed.push({ tx: row.tx, how });
    let pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused });
    assert.equal(pass.holdsReturned, 0, `${route}: declined, and left listed while its call may answer`);
    assert.deepEqual(owed, [], `${route}: not booked by the sweep`);
    const done = await running;
    f.faults.blockRenew = false;
    assert.equal(done.res.status, route === "slow" ? 200 : 500);
    await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
    const entry = (await f.store.get(id)).a402GiveBacks[h.id];
    if (route === "slow") {
      assert.ok(entry.served > 0 && !(entry.booked > 0), "the 200 marks the decline served");
      assert.deepEqual(s.refused, [], "the served call is owed nothing");
      assert.equal(sessions.mppSessionStatus({ full: true }).unrecovered, unrecovered, "and is not counted unrecovered");
    } else {
      assert.ok(entry.booked > 0 && !(entry.served > 0));
      assert.deepEqual(s.refused.map((r) => [r.row.tx, r.how]), [[`mpp-session-credit:${h.id}`, "declined"]], "the 500 is owed once");
    }
    assert.equal((await channelOf(s, id)).spent, U(0.02), `${route}: the channel kept the price`);
    // No later pass books it either.
    pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused, now: Date.now() + 26 * 3_600_000 });
    assert.deepEqual(owed, []);
    assert.equal(s.refused.length, route === "slow" ? 0 : 1);
    await s.app.close();
  }
});

await test("a buyer gone before the first byte whose route outlives the stale age: the recorder at the answer's end decides once, the sweep gives nothing back", async () => {
  let verdict = OWED_VERDICT;
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 2600, hangupAt: "end", hangup: () => verdict } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  await hangUpOn(s);
  assert.equal(s.app.hangups.length, 0, "the route is still running: nobody has decided yet");
  await new Promise((r) => setTimeout(r, 1200));
  // Past the stale age, the route still running: the lease still runs.
  let pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 0, "the hold of a call still running is not given back after its buyer left");
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  await waitUntil(() => s.app.hangups.length === 1, { deadlineMs: 15_000 });
  const d = await s.app.hangups[0].decision.decided;
  assert.ok(d.row, "not forgiven: booked as owed");
  assert.equal(d.credited, undefined);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "the charge stands: owed, never also credited");
  assert.deepEqual(await s.store.holds.list(), []);
  pass = await sessions.runMppSessionSweep({ log: () => {}, now: Date.now() + 120_000 });
  assert.equal(pass.holdsReturned + pass.acceptsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "one outcome: nothing is given back after");
  // CONTROL: a forgiven hang-up decided at the answer's end is credited once.
  verdict = { forgiven: true, spent: true, row: { priceUsd: 0.01, network: "tempo" } };
  await hangUpOn(s);
  await waitUntil(() => s.app.hangups.length === 2, { deadlineMs: 15_000 });
  const f = s.app.hangups[1].decision;
  assert.equal(f.credited, true);
  assert.equal(await f.outcome, "credited");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "the forgiven hold went back");
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  pass = await sessions.runMppSessionSweep({ log: () => {}, now: Date.now() + 120_000 });
  assert.equal(pass.holdsReturned + pass.acceptsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "credited once");
  await s.app.close();
});

await test("a sweep that took a hung-up call's hold before its recorder fired: the recorder answers credited and nothing is owed", async () => {
  const f = stepFaultStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 2600, hangupAt: "end", hangup: () => OWED_VERDICT } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  // The serving process stops renewing while the route runs on.
  f.faults.blockRenew = true;
  await hangUpOn(s);
  await new Promise((r) => setTimeout(r, 1000));
  let pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsReturned, 1, "the lapsed hold is taken and given back by the sweep");
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  // The route ends; the recorder fires after the sweep.
  await waitUntil(() => s.app.hangups.length === 1, { deadlineMs: 15_000 });
  f.faults.blockRenew = false;
  const first = s.app.hangups[0].decision;
  const d = first.decided ? await first.decided : first;
  assert.equal(d.row, undefined, "no owed row for a hold the sweep already gave back");
  assert.equal(first.deferred, true);
  assert.equal(d.credited, true);
  assert.equal(await d.outcome, "credited");
  assert.equal(s.app.hangups[0].again(), d, "one decision");
  assert.equal((await channelOf(s, id)).spent, U(0.01), "credited once: not twice, not owed as well");
  assert.deepEqual(await f.store.holds.list(), []);
  pass = await sessions.runMppSessionSweep({ log: () => {}, now: Date.now() + 120_000 });
  assert.equal(pass.holdsReturned + pass.acceptsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  assert.deepEqual(s.refused, []);
  await s.app.close();
});

await test("a 200 whose keep never took its hold off the list (marked kept) is never given back by the sweep", async () => {
  const f = stepFaultStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  // CONTROL: a normal keep leaves no hold and no record; the sweep moves nothing.
  await waitUntil(async () => (await f.store.holds.list()).length === 0 && (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  let pass = await sessions.runMppSessionSweep({ log: () => {}, now: Date.now() + 120_000 });
  assert.equal(pass.holdsReturned + pass.acceptsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  // The take fails round after round (a store outage): the record says kept,
  // the hold stays listed.
  f.faults.failTake = true;
  const b = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(b.res.status, 200);
  await waitUntil(async () => (await acceptsOf(f.store, id)).some((r) => r.kept), { deadlineMs: 15_000 });
  assert.equal((await f.store.holds.list()).length, 1);
  // A sweep that finds the hold past its lease (the keep gave up, its lease stopped).
  try { pass = await sessions.runMppSessionSweep({ log: () => {}, now: Date.now() + 120_000 }); } finally { f.faults.failTake = false; }
  assert.equal(pass.holdsReturned, 0, "a kept call's hold is not given back");
  assert.equal(pass.holdsKept, 1, "only listed off");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "the served 200 stays charged");
  assert.deepEqual(await f.store.holds.list(), []);
  // The request's own keep, still asking, finds the hold gone and settles to the same charge.
  await new Promise((r) => setTimeout(r, 4000));
  await waitUntil(async () => (await channelOf(s, id)).spent === U(0.02), { deadlineMs: 15_000 });
  pass = await sessions.runMppSessionSweep({ log: () => {}, now: Date.now() + 120_000 });
  assert.equal(pass.holdsReturned + pass.acceptsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "charged once, never given back");
  assert.deepEqual(s.refused, []);
  await s.app.close();
});

await test("a hang-up whose kept mark reports failure on every try is counted unrecovered and named; the status word reads attention", async () => {
  const st = freshStore();
  const faults = { loseMarkAck: false };
  // The mark lands, then its answer is lost: the worst case, nothing refunds it.
  const store = { ...st, accepts: { ...st.accepts, async update(id, fn) { const out = await st.accepts.update(id, fn); if (faults.loseMarkAck) throw new Error("connection reset after commit"); return out; } } };
  const logs = [];
  const s = await scene({ store, app: { slowMs: 400, hangupAt: "end", hangup: () => ({ ...OWED_VERDICT, log: (m) => logs.push(m) }) } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await store.holds.list()).length === 0, { deadlineMs: 15_000 });
  // CONTROL: a normal owed hang-up counts nothing.
  await hangUpOn(s);
  await waitUntil(() => s.app.hangups.length === 1, { deadlineMs: 15_000 });
  assert.ok((await s.app.hangups[0].decision.decided).row);
  assert.equal(sessions.mppSessionStatus({ full: true }).unrecovered, 0);
  assert.ok(!sessions.mppSessionStatus({ full: true }).reasons.includes("unrecovered"));
  sessions.__setMppSessionKeepRoundsForTests({ rounds: 2, pauseMs: 50 });
  faults.loseMarkAck = true;
  try {
    await hangUpOn(s);
    await waitUntil(() => s.app.hangups.length === 2, { deadlineMs: 15_000 });
    const d = await s.app.hangups[1].decision.decided;
    assert.equal(d.row, undefined, "not booked blindly");
    const w = sessions.mppSessionStatus({ full: true });
    assert.equal(w.unrecovered, 1, "counted unrecovered");
    assert.ok(w.reasons.includes("unrecovered"));
    assert.equal(sessions.mppSessionStatus().status, "attention", "the status word pages");
    const callId = s.app.hangups[1].req && sessions.mppSessionCallOf(s.app.hangups[1].req).callId;
    const line = logs.find((m) => m.includes("UNRECOVERED"));
    assert.ok(line && line.includes(callId) && line.includes(id), "the log names the call and its channel");
    assert.ok(!line.toLowerCase().includes(String(s.buyer.account.address).toLowerCase()), "and no payer address");
  } finally { faults.loseMarkAck = false; sessions.__setMppSessionKeepRoundsForTests(null); }
  await s.app.close();
});

await test("a voucher accepted whose acknowledgement was lost: 503, nothing runs, given back at once", async () => {
  const f = faultyStore(freshStore());
  const s = await scene({ store: f.store });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  assert.equal(a.res.status, 200);
  // The record is removed after the response ends: wait for it under a deadline.
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  assert.deepEqual(await acceptsOf(f.store, id), [], "a kept call leaves no acceptance record");
  f.faults.loseAck = true;
  const lost = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(lost.res.status, 503);
  assert.equal(s.app.served.length, 1, "nothing ran on the lost acknowledgement");
  assert.equal((await channelOf(s, id)).spent, U(0.01), "the accepted voucher's price went back to the channel");
  assert.deepEqual(await acceptsOf(f.store, id), [], "and its record is off the books");
  assert.deepEqual(s.refused, []);
  // The buyer's next voucher (cumulative above the lost one) pays and runs,
  // once the offer is back (a store fault withholds it for a short while).
  assert.equal(s.buyer.sessionChallengeOf(await fetch(`${s.app.base}/api/ok`)), null, "the offer is withheld right after a store fault");
  sessions.__resetMppSessionsForTests();
  const next = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(next.res.status, 200);
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  assert.equal(s.charged.length, 2);
  await s.app.close();
});

await test("a lost acknowledgement the gate cannot read back is given back by the sweep, once", async () => {
  const f = faultyStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  // The kept call's record leaves after its response ends: wait for it.
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  f.faults.loseAck = true;
  f.faults.failAcceptRead = true;
  const lost = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(lost.res.status, 503);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "held while the record could not be read");
  const recs = await acceptsOf(f.store, id);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].amount, "10000", "the record holds what spent rose by");
  assert.deepEqual(await f.store.holds.list().then((l) => l.filter((h) => h.channel === id.toLowerCase())), [], "no hold was ever listed");
  let pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 0, "a young record is left alone");
  await new Promise((r) => setTimeout(r, 1100));
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.01), "given back once");
  await s.app.close();
});

await test("a restart between the acceptance and the hold: the sweep of the next process gives it back", async () => {
  const f = faultyStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { hangup: () => null } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  f.faults.hangHold = true; // the process stops here, as far as the call knows
  const c = await s.buyer.credentialFor(`${s.app.base}/api/ok`);
  await s.buyer.send(`${s.app.base}/api/ok`, c.credential, { signal: AbortSignal.timeout(400) }).catch(() => null);
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  assert.equal((await acceptsOf(f.store, id)).length, 1);
  await new Promise((r) => setTimeout(r, 1100));
  sessions.__resetMppSessionsForTests(); // the next process: no memory of the call
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  assert.equal(s.app.served.length, 1, "nothing ran for the call that stopped");
  await s.app.close();
});

await test("a give-back whose record could not be removed is never credited again, even once the channel's credit marker has expired", async () => {
  const f = faultyStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  f.faults.loseAck = true;
  f.faults.failAcceptRead = true;
  assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 503);
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  await new Promise((r) => setTimeout(r, 1100));
  // The give-back lands; its record cannot leave the books.
  f.faults.failAcceptRemove = true;
  let pass;
  try { pass = await sessions.runMppSessionSweep({ log: () => {} }); } finally { f.faults.failAcceptRemove = false; }
  assert.equal(pass.acceptsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01), "given back");
  const [left] = await acceptsOf(f.store, id);
  assert.ok(left && left.returned === "credited", "the record carries its decided give-back");
  // The channel's credit marker expires (a day on): only the record can say it was given back.
  await f.store.update(id.toLowerCase(), (cur) => ({ op: "set", value: { ...cur, idempotencyMarkers: {} }, result: true }));
  sessions.__resetMppSessionsForTests();
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 0, "not reported again");
  assert.equal((await channelOf(s, id)).spent, U(0.01), "given back once");
  assert.deepEqual(await acceptsOf(f.store, id), [], "and the record leaves");
  assert.equal(await sessions.reconcileMppSessionAcceptance(left.id), "missing");
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  // CONTROL: a record never given back is still given back on its age.
  f.faults.loseAck = true;
  f.faults.failAcceptRead = true;
  assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 503);
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  await new Promise((r) => setTimeout(r, 1100));
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  await s.app.close();
});

await test("a give-back whose decided mark and removal both fail: the next pass finds the channel's decision, credits nothing more and books no second owed row", async () => {
  // Both outcomes: one the channel takes back (credited), one it cannot (declined: owed).
  for (const outcome of ["credited", "declined"]) {
    const f = faultyStore(freshStore());
    const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
    const a = await s.buyer.pay(`${s.app.base}/api/ok`);
    const id = a.payload.channelId.toLowerCase();
    await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
    f.faults.loseAck = true;
    f.faults.failAcceptRead = true;
    assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 503);
    assert.equal((await channelOf(s, id)).spent, U(0.02));
    // Declined: the lost voucher's spend settles on chain first, so the channel cannot take it back.
    if (outcome === "declined") assert.equal(await sessions.settleMppSessionChannel(id), "settled");
    await new Promise((r) => setTimeout(r, 1100));
    const owed = [];
    const onCreditRefused = (row, how) => owed.push({ tx: row.tx, how });
    f.faults.failReturnedMark = true;
    f.faults.failAcceptRemove = true;
    let pass;
    try { pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused }); } finally { f.faults.failReturnedMark = false; f.faults.failAcceptRemove = false; }
    assert.equal(pass.acceptsReturned, 1, `${outcome}: given back once`);
    const want = outcome === "credited" ? U(0.01) : U(0.02);
    assert.equal((await channelOf(s, id)).spent, want);
    const [left] = await acceptsOf(f.store, id);
    assert.ok(left && !left.returned && left.returning, `${outcome}: the record is left claimed, its decision unmarked`);
    assert.equal(owed.length, outcome === "declined" ? 1 : 0, `${outcome}: owed once at most`);
    // A day on: the channel's own credit marker has expired.
    await f.store.update(id, (cur) => ({ op: "set", value: { ...cur, idempotencyMarkers: {} }, result: true }));
    sessions.__resetMppSessionsForTests();
    for (let i = 0; i < 2; i++) {
      pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused });
      assert.equal(pass.acceptsReturned, 0, `${outcome}: not given back again`);
    }
    assert.equal(await sessions.reconcileMppSessionAcceptance(left.id, { onCreditRefused }), "missing", `${outcome}: the record left the books`);
    assert.equal((await channelOf(s, id)).spent, want, `${outcome}: one credit, whatever the marker`);
    assert.deepEqual(await acceptsOf(f.store, id), []);
    assert.equal(owed.length, outcome === "declined" ? 1 : 0, `${outcome}: no second owed row`);
    assert.equal(new Set(owed.map((o) => o.tx)).size, owed.length);
    await s.app.close();
  }
});

await test("a decision whose removal never landed outlives any number of newer give-backs; only settled ones age out, and none is credited twice", async () => {
  const f = faultyStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  f.faults.loseAck = true;
  f.faults.failAcceptRead = true;
  assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 503);
  await new Promise((r) => setTimeout(r, 1100));
  // Decided, and its mark and removal both fail: unsettled.
  f.faults.failReturnedMark = true;
  f.faults.failAcceptRemove = true;
  let pass;
  try { pass = await sessions.runMppSessionSweep({ log: () => {} }); } finally { f.faults.failReturnedMark = false; f.faults.failAcceptRemove = false; }
  assert.equal(pass.acceptsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  const [left] = await acceptsOf(f.store, id);
  const book = async () => (await f.store.get(id)).a402GiveBacks || {};
  assert.ok((await book())[left.id] && !((await book())[left.id].settledAt > 0), "its decision is on the channel, unsettled");
  // Far past the cap a payer could once fill: 2100 newer give-backs, settled
  // long ago, and 2100 settled just now, on the channel's own record.
  const old = Date.now() - 3 * 86_400_000;
  await f.store.update(id, (cur) => {
    const g = { ...(cur.a402GiveBacks || {}) };
    for (let i = 0; i < 2100; i++) g[`aged-${i}`] = { outcome: "credited", at: old + i, settledAt: old + i };
    for (let i = 0; i < 2100; i++) g[`fresh-${i}`] = { outcome: "credited", at: Date.now(), settledAt: Date.now() };
    return { op: "set", value: { ...cur, a402GiveBacks: g }, result: true };
  });
  // The channel's credit markers expire before the unsettled one is asked again.
  await f.store.update(id, (cur) => ({ op: "set", value: { ...cur, idempotencyMarkers: {} }, result: true }));
  // The unsettled one's mark and removal keep failing from here.
  f.faults.failReturnedMark = new Set([left.id]);
  f.faults.failAcceptRemove = new Set([left.id]);
  // A newer give-back writes the record (and prunes it): a lost voucher given
  // back, in the same pass that asks for the unsettled one again.
  sessions.__resetMppSessionsForTests(); // past the store fault's hold on the offer
  f.faults.loseAck = true;
  f.faults.failAcceptRead = true;
  assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 503);
  await new Promise((r) => setTimeout(r, 1100));
  sessions.__resetMppSessionsForTests();
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 1, "the newer one is given back; the unsettled one is not given back again");
  assert.equal((await channelOf(s, id)).spent, U(0.01), "one credit each, whatever the count or the markers");
  const g = await book();
  assert.ok(g[left.id], "the unsettled decision stays, past 4200 newer ones");
  assert.equal(Object.keys(g).filter((k) => k.startsWith("aged-")).length, 0, "settled entries past their keep age leave");
  assert.equal(Object.keys(g).filter((k) => k.startsWith("fresh-")).length, 2100, "settled entries inside it stay");
  const newer = Object.keys(g).filter((k) => k !== left.id && !k.startsWith("aged-") && !k.startsWith("fresh-"));
  assert.equal(newer.length, 1);
  assert.ok(g[newer[0]].settledAt > 0, "a give-back whose record and hold left is settled");
  assert.ok(!((g[left.id].settledAt) > 0), "still unsettled: its record is still on the books");
  // Passes after the prune ask for it again: its decision is still read.
  for (let i = 0; i < 2; i++) {
    pass = await sessions.runMppSessionSweep({ log: () => {} });
    assert.equal(pass.acceptsReturned, 0, "not given back again");
  }
  assert.equal((await channelOf(s, id)).spent, U(0.01), "one credit each, whatever the count");
  assert.equal((await acceptsOf(f.store, id)).length, 1);
  // The store recovers: the record leaves and the decision settles.
  f.faults.failReturnedMark = false;
  f.faults.failAcceptRemove = false;
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  assert.deepEqual(await acceptsOf(f.store, id), []);
  assert.ok((await book())[left.id].settledAt > 0, "and once its record left, it settles");
  await s.app.close();
});

await test("a call never asks for its own credit past a decision's keep age, and a sweep never credits a hold whose record left with no recorded decision", async () => {
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  const before = sessions.mppSessionStatus({ full: true }).unrecovered;
  // A request object older than a day: left to the sweep.
  const ancient = { channelId: id, callId: `ancient-${randomUUID()}`, amountAtomic: U(0.01), startedAt: Date.now() - 2 * 86_400_000 };
  assert.equal(await sessions.creditMppSessionCall(ancient), "unknown");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "nothing credited");
  // CONTROL: a young one is credited.
  const young = { channelId: id, callId: `young-${randomUUID()}`, amountAtomic: U(0.01), startedAt: Date.now() };
  assert.equal(await sessions.creditMppSessionCall(young), "credited");
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  // Holds with no acceptance record, for calls accepted two days ago.
  const twoDays = Date.now() - 2 * 86_400_000;
  const known = `known-${randomUUID()}`, unknown = `unknown-${randomUUID()}`;
  await s.store.update(id, (cur) => ({ op: "set", value: { ...cur, a402GiveBacks: { ...(cur.a402GiveBacks || {}), [known]: { outcome: "credited", at: twoDays } } }, result: true }));
  for (const h of [known, unknown]) await s.store.holds.add(h, { channel: id, amount: String(U(0.01)), at: Date.now() - 5_000, acceptedAt: twoDays, owner: "gone", leaseUntil: 0 });
  const owed = [];
  const pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused: (row) => owed.push(row) });
  assert.equal(pass.holdsReturned, 0, "neither is credited");
  assert.deepEqual(await s.store.holds.list(), [], "both are listed off");
  assert.deepEqual(owed, []);
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  assert.equal(sessions.mppSessionStatus({ full: true }).unrecovered, before + 2, "the old request and the hold with no recorded decision are named");
  await s.app.close();
});

await test("a record a late hold marked running is the hold's to decide: a give-back leaves it alone until the mark is older than a hold can be young", async () => {
  const f = faultyStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  f.faults.loseAck = true;
  f.faults.failAcceptRead = true;
  assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 503);
  const [rec] = await acceptsOf(f.store, id);
  await f.store.accepts.update(rec.id, (cur) => ({ op: "set", value: { ...cur, running: Date.now() }, result: true }));
  assert.equal(await sessions.reconcileMppSessionAcceptance(rec.id), "running");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "nothing given back");
  // CONTROL: once the mark is older than the stale age, it is given back.
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(await sessions.reconcileMppSessionAcceptance(rec.id), "credited");
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  await s.app.close();
});

await test("a hold written after half the stale age marks its record running before its call runs; a quicker one does not need to", async () => {
  const f = faultyStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 1500 } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  let release;
  f.faults.holdGate = new Promise((r) => { release = r; });
  const slow = s.buyer.pay(`${s.app.base}/api/slow`);
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 1, { deadlineMs: 15_000 });
  await new Promise((r) => setTimeout(r, 600));
  release();
  await waitUntil(() => s.app.served.length === 2, { deadlineMs: 15_000 });
  const [rec] = await acceptsOf(f.store, id);
  assert.ok(rec && rec.running > 0, "marked running before the route ran");
  assert.equal((await slow).res.status, 200);
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  assert.equal((await channelOf(s, id)).spent, U(0.02), "charged once");
  // CONTROL: an unstalled call runs without the mark.
  const quick = s.buyer.pay(`${s.app.base}/api/slow`);
  await waitUntil(() => s.app.served.length === 3, { deadlineMs: 15_000 });
  const [q] = await acceptsOf(f.store, id);
  assert.ok(q && !(q.running > 0));
  assert.equal((await quick).res.status, 200);
  await s.app.close();
});

await test("a process that stalls past the stale age between the acceptance and its hold: the sweep gives it back, and the stalled call runs nothing and charges nothing", async () => {
  const f = faultyStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
  let release;
  f.faults.holdGate = new Promise((r) => { release = r; });
  const late = s.buyer.pay(`${s.app.base}/api/ok`);
  await waitUntil(async () => (await acceptsOf(f.store, id)).length === 1, { deadlineMs: 15_000 });
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  await new Promise((r) => setTimeout(r, 1100));
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 1, "no hold names it: the sweep gives it back");
  assert.equal((await channelOf(s, id)).spent, U(0.01));
  release();
  const done = await late;
  assert.equal(done.res.status, 503, "the stalled call finds its acceptance given back");
  assert.equal(s.app.served.length, 1, "and runs nothing");
  assert.deepEqual(await f.store.holds.list(), [], "its late hold leaves the books");
  assert.equal((await channelOf(s, id)).spent, U(0.01), "charged nothing");
  assert.deepEqual(await acceptsOf(f.store, id), []);
  // CONTROL: the buyer's next call pays and runs.
  sessions.__resetMppSessionsForTests();
  const next = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(next.res.status, 200);
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  await s.app.close();
});

await test("two replicas: both sweeps reach one stale record, the channel takes it back once; a running call is not touched", async () => {
  const replica = await import("../src/mpp-sessions.js?replica=b");
  const prefix = `a402-mpps-suite-${process.pid}-${++seq}:`;
  const f = faultyStore(freshStore(prefix));
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 1200 } });
  replica.__resetMppSessionsForTests();
  replica.__setMppSessionClientForTests(clientOn(s.chain));
  // The other replica's own connection to the same backend (one process's map in memory).
  replica.__setMppSessionStoreForTests(SUITE_STORE === "memory" ? f.store : freshStore(prefix));
  try {
    const a = await s.buyer.pay(`${s.app.base}/api/ok`);
    const id = a.payload.channelId;
    await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
    f.faults.loseAck = true;
    f.faults.failAcceptRead = true;
    assert.equal((await s.buyer.pay(`${s.app.base}/api/ok`)).res.status, 503);
    sessions.__resetMppSessionsForTests(); // past the store fault's hold on the offer
    await new Promise((r) => setTimeout(r, 1100));
    // A call in flight on this replica: its record has a young hold.
    const slow = s.buyer.pay(`${s.app.base}/api/slow`);
    await new Promise((r) => setTimeout(r, 300));
    const [p1, p2] = await Promise.all([sessions.runMppSessionSweep({ log: () => {} }), replica.runMppSessionSweep({ log: () => {} })]);
    assert.equal(p1.acceptsReturned + p2.acceptsReturned, 1, "both reach it; one reports the give-back");
    assert.equal((await slow).res.status, 200, "the running call ends 200");
    // The running call's record leaves after its response ends: wait for it.
    await waitUntil(async () => (await acceptsOf(f.store, id)).length === 0, { deadlineMs: 15_000 });
    assert.equal((await channelOf(s, id)).spent, U(0.02), "the lost one given back once, the running one kept");
    assert.deepEqual(await acceptsOf(f.store, id), []);
  } finally { replica.__resetMppSessionsForTests(); replica.__setMppSessionStoreForTests(null); }
  await s.app.close();
});

await test("red team: forged, altered and replayed acceptance records, and concurrent askers, credit nothing more", async () => {
  const f = faultyStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  const old = Date.now() - 5_000;
  // Forged: rows written straight into the store, with no MAC, a MAC under
  // another secret, an altered amount, and a dearer amount than a session carries.
  await f.store.accepts.add("forged-nomac", { channel: id, amount: "10000", at: old });
  const { createHmac } = await import("node:crypto");
  const macUnder = (secret, rid, amount) => createHmac("sha256", secret).update(`a402-mpp-session-accept\n${rid}\n${id}\n${amount}\n${old}`).digest("hex");
  await f.store.accepts.add("forged-othersecret", { channel: id, amount: "10000", at: old, mac: macUnder("not-the-secret", "forged-othersecret", "10000") });
  await f.store.accepts.add("forged-altered", { channel: id, amount: "20000", at: old, mac: macUnder(SECRET, "forged-altered", "10000") });
  let pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.acceptsReturned, 0);
  assert.equal((await channelOf(s, id)).spent, U(0.02), "no forged record was credited");
  assert.deepEqual(await acceptsOf(f.store, id), [], "and each was dropped");
  // Replayed: a credential sent again after a lost acknowledgement is refused
  // by the channel (it adds nothing), so no second record is written.
  f.faults.loseAck = true;
  f.faults.failAcceptRead = true;
  const c = await s.buyer.credentialFor(`${s.app.base}/api/ok`);
  assert.equal((await s.buyer.send(`${s.app.base}/api/ok`, c.credential)).status, 503);
  const replay = await s.buyer.send(`${s.app.base}/api/ok`, c.credential);
  assert.notEqual(replay.status, 200, "the accepted voucher does not buy again");
  const recs = await acceptsOf(f.store, id);
  assert.equal(recs.length, 1, "one record for one acceptance");
  // Concurrent: the gate's own ask, two sweeps and three direct asks at once.
  await new Promise((r) => setTimeout(r, 1100));
  const outs = await Promise.all([
    sessions.reconcileMppSessionAcceptance(recs[0].id), sessions.reconcileMppSessionAcceptance(recs[0].id), sessions.reconcileMppSessionAcceptance(recs[0].id),
    sessions.runMppSessionSweep({ log: () => {} }), sessions.runMppSessionSweep({ log: () => {} }),
  ]);
  assert.ok(outs.slice(0, 3).every((o) => ["credited", "missing", "returned"].includes(o)), JSON.stringify(outs.slice(0, 3)));
  // One asker reports the give-back: the outcome is written once on the record.
  assert.equal(outs.slice(0, 3).filter((o) => o === "credited").length + outs[3].acceptsReturned + outs[4].acceptsReturned, 1, "one give-back reported");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "six askers, one credit");
  // The same record put back (a replayed row): its credit key is spent, so nothing moves.
  await f.store.accepts.add(recs[0].id, { channel: recs[0].channel, amount: recs[0].amount, at: recs[0].at, mac: recs[0].mac });
  pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal((await channelOf(s, id)).spent, U(0.02), "a replayed record credits nothing more");
  assert.deepEqual(await acceptsOf(f.store, id), []);
  assert.equal(s.app.served.length, 2);
  await s.app.close();
});

await test("the statement gives totals only", async () => {
  const s = await scene();
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const st = await sessions.mppSessionStatement(a.payload.channelId);
  assert.deepEqual(Object.keys(st).sort(), ["authorized", "calls", "channelId", "currency", "deposit", "lastSettlementAt", "network", "openedAt", "settledOnChain", "spent", "status", "unsettled"].sort());
  assert.equal(st.status, "open");
  assert.equal(st.spent, "0.020000");
  assert.equal(st.deposit, "1.000000");
  assert.equal(st.calls, 2);
  assert.equal(st.currency, "USDC.e");
  assert.equal(JSON.stringify(st).includes(s.buyer.account.address.toLowerCase().slice(2)), false, "no payer on a statement");
  assert.equal(await sessions.mppSessionStatement("0x" + "0".repeat(64)), null);
  assert.equal(await sessions.mppSessionStatement("payer:x"), null);
  assert.equal(await sessions.mppSessionStatement(`payer:${s.buyer.account.address.toLowerCase()}`), null);
  await s.app.close();
});

await test("a chain that cannot be read charges nothing and says so", async () => {
  const s = await scene();
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const c = await s.buyer.credentialFor(`${s.app.base}/api/ok`);
  s.chain.failReads(true);
  const r = await s.buyer.send(`${s.app.base}/api/ok`, c.credential);
  s.chain.failReads(false);
  assert.ok([402, 503].includes(r.status), `refused (${r.status})`);
  assert.equal(s.app.served.length, 1);
  assert.equal((await s.buyer.send(`${s.app.base}/api/ok`, c.credential)).status, 200, "the same credential pays once the chain answers");
  await s.app.close();
});

await test("settle-failing fires on three failed settlements and clears: a clean sweep pass, or an hour with no new failure", async () => {
  const s = await scene({ envOver: { MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  const reasons = (now) => sessions.mppSessionStatus({ full: true, ...(now ? { now } : {}) }).reasons;
  const failThrice = async () => {
    s.chain.failReads(true);
    for (let i = 0; i < 3; i++) assert.equal(await sessions.settleMppSessionChannel(id, { log: () => {} }), "failed");
    s.chain.failReads(false);
  };
  await failThrice();
  assert.ok(reasons().includes("settle-failing"), "three failures in a row read attention");
  assert.ok(reasons(Date.now() + 30 * 60_000).includes("settle-failing"), "still held inside the hour");
  assert.ok(!reasons(Date.now() + 3600_000 + 1000).includes("settle-failing"), "lapses an hour after the last failure");
  // A sweep pass that ends with no failed channel clears it (the sweep settles
  // and closes without going through settleMppSessionChannel).
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.ran, true);
  assert.equal(pass.failed, 0);
  assert.ok(!reasons().includes("settle-failing"), "a clean sweep pass clears it");
  assert.equal(sessions.mppSessionStatus({ full: true }).settleFailures, 0);
  // A pass with a failed channel does not.
  await failThrice();
  s.chain.failReads(true);
  await sessions.runMppSessionSweep({ log: () => {} });
  s.chain.failReads(false);
  assert.ok(reasons().includes("settle-failing"), "a pass that could not read the chain leaves it");
  await s.app.close();
});

// A second client on the buyer's own wallet, with no memory of its channels:
// each one opens a channel of its own.
const twinOf = (s) => {
  const twin = makeBuyer(s.chain);
  Object.defineProperty(twin, "account", { value: s.buyer.account });
  const client = tempoClient.session({ account: s.buyer.account, getClient: async () => clientOn(s.chain)(s.buyer.account), maxDeposit: "1" });
  const cred = async (url) => client.createCredential({ challenge: twin.sessionChallengeOf(await fetch(url)), context: {} });
  return { twin, cred };
};

await test("parallel opens from one wallet never hold more channels than the wallet's channel cap; refused opens never reach the chain", async () => {
  const s = await scene({ envOver: { MPP_SESSION_PAYER_MAX_CHANNELS: "2", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const twins = Array.from({ length: 6 }, () => twinOf(s));
  const creds = await Promise.all(twins.map((t) => t.cred(`${s.app.base}/api/ok`)));
  for (const c of creds) assert.equal(Credential.deserialize(c).payload.action, "open");
  s.chain.setDelay(50);
  const outs = await Promise.all(creds.map((c, i) => twins[i].twin.send(`${s.app.base}/api/ok`, c)));
  s.chain.setDelay(0);
  const ok = outs.filter((r) => r.status === 200);
  assert.equal(ok.length, 2, `two of six parallel opens are served (${outs.map((r) => r.status)})`);
  assert.equal(s.chain.sent().filter((t) => t.fn === "open").length, 2, "only the opens under the cap were broadcast");
  for (const r of outs.filter((x) => x.status !== 200)) {
    assert.equal(r.status, 402);
    const offers = Challenge.deserializeList(r.headers.get("www-authenticate") || "");
    assert.ok(!offers.some((c) => c.intent === "session") && offers.some((c) => c.method === "other"), "a refused open loses only the session offer");
  }
  const rec = await s.store.get(`payer:${s.buyer.account.address.toLowerCase()}`);
  assert.equal(rec.channels.length, 2, "the wallet's list holds the two channels");
  assert.deepEqual(Object.keys(rec.pending || {}), [], "no slot is left behind");
  await waitUntil(() => s.charged.length === s.app.served.length);
  assert.equal(s.charged.length, 2);
  // Control: a listed channel keeps paying, and a slot frees on close.
  const again = await twins[outs.indexOf(ok[0])].twin.send(`${s.app.base}/api/ok`, await twins[outs.indexOf(ok[0])].cred(`${s.app.base}/api/ok`));
  assert.equal(again.status, 200, "a voucher on a channel the wallet holds is served at the cap");
  await s.app.close();
});

await test("a wallet with more than 64 channels is still held to its unsettled cap: no channel leaves the sum", async () => {
  const s = await scene({ envOver: { MPP_SESSION_PAYER_MAX_CHANNELS: "100", MPP_SESSION_PAYER_MAX_UNSETTLED_USD: "0.02", MPP_SESSION_CHANNEL_MAX_UNSETTLED_USD: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  s.chain.failSends((fn) => (fn === "settle" ? Object.assign(new Error("execution reverted: paused"), { code: 3 }) : null));
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(a.res.status, 200);
  const first = a.payload.channelId.toLowerCase();
  const pk = `payer:${s.buyer.account.address.toLowerCase()}`;
  // 63 more channels the wallet holds, all settled: the list is 64 long and
  // its oldest entry is the one with unsettled spend.
  const base = await channelOf(s, first);
  const ids = [first];
  for (let i = 0; i < 63; i++) {
    const id = `0x${(BigInt(first) ^ BigInt(i + 1) << 8n).toString(16).padStart(64, "0")}`;
    await s.store.put(id, { ...base, channelId: id, spent: base.settledOnChain });
    ids.push(id);
  }
  await s.store.put(pk, { channels: ids });
  // A new channel: 0.01 here and 0.01 on the first is the cap exactly.
  const { twin, cred } = twinOf(s);
  const b = await twin.send(`${s.app.base}/api/ok`, await cred(`${s.app.base}/api/ok`));
  assert.equal(b.status, 200, "control: a call that reaches the cap exactly is served");
  sessions.__resetMppSessionsForTests();
  const c = await twin.send(`${s.app.base}/api/ok`, await cred(`${s.app.base}/api/ok`));
  assert.equal(c.status, 402, "a call past the cap is refused");
  assert.equal(twin.sessionChallengeOf(c), null);
  const rec = await s.store.get(pk);
  assert.ok(rec.channels.includes(first), "the oldest channel stays on the wallet's list");
  assert.equal(rec.channels.length, 65);
  await waitUntil(() => s.charged.length === s.app.served.length);
  assert.equal(s.charged.length, 2);
  await s.app.close();
});

await test("a kept call whose acceptance record cannot be removed is never given back by the sweep", async () => {
  const st = freshStore();
  const faults = { failAcceptRemove: false };
  const store = { ...st, accepts: { ...st.accepts, async remove(id) { if (faults.failAcceptRemove) throw new Error("store unreachable"); return st.accepts.remove(id); } } };
  const s = await scene({ store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId;
  await waitUntil(async () => (await acceptsOf(store, id)).length === 0, { deadlineMs: 15_000 });
  faults.failAcceptRemove = true;
  const b = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(b.res.status, 200);
  await waitUntil(async () => (await store.holds.list()).every((h) => h.channel !== id.toLowerCase()), { deadlineMs: 15_000 });
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  assert.equal(s.charged.length, 2);
  const pass = await sessions.runMppSessionSweep({ log: () => {}, now: Date.now() + 5_000 });
  assert.equal(pass.acceptsReturned, 0, "a kept call's record is not returned");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "the served call stays charged");
  faults.failAcceptRemove = false;
  await sessions.runMppSessionSweep({ log: () => {}, now: Date.now() + 5_000 });
  assert.equal((await channelOf(s, id)).spent, U(0.02), "and stays charged once its leftover record leaves");
  assert.deepEqual(await acceptsOf(store, id), [], "the leftover record leaves the books");
  assert.deepEqual(s.refused, []);
  await s.app.close();
});

// The operator's low word reads the one token its fees are paid in. Its
// settle and close name no fee token and are not TIP-20 transfers, so the
// chain charges its fee-manager preference, else PathUSD; the suite's session
// currency (USDC.e), which anyone can send to the operator, never counts.
await test("the operator's low word reads its fee token, never the session currency", async () => {
  const PATH = "0x20c0000000000000000000000000000000000000", USDC = "0x20c000000000000000000000b9537d11c60e8b50", FEE_MANAGER = "0xfeec000000000000000000000000000000000000";
  const fake = createFakeTempo();
  const bal = { [PATH]: 0n, [USDC]: U(100) };
  let pref = 0n;
  const word = (v) => `0x${BigInt(v).toString(16).padStart(64, "0")}`;
  const chain = { ...fake, transport: () => {
    const inner = fake.transport();
    return (opts) => {
      const t = inner(opts);
      return { ...t, request: async (args) => {
        if (args.method === "eth_call") {
          const to = String(args.params?.[0]?.to || "").toLowerCase();
          if (to === FEE_MANAGER) return word(pref);
          if (to in bal) return word(bal[to]);
        }
        return t.request(args);
      } };
    };
  } };
  const s = await scene({ chain });
  await sessions.runMppSessionSweep({ log: () => {} });
  assert.deepEqual(sessions.mppSessionStatus({ full: true }).reasons, ["operator-low"], "no PathUSD beside $100 of USDC.e: operator-low");
  bal[PATH] = U(5);
  await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(sessions.mppSessionStatus().status, "ok", "CONTROL: PathUSD over the line reads ok");
  pref = BigInt(USDC);
  bal[PATH] = 0n;
  await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(sessions.mppSessionStatus().status, "ok", "CONTROL: an operator that prefers USDC.e pays in it, so its USDC.e is what counts");
  bal[USDC] = 0n; bal[PATH] = U(5);
  await sessions.runMppSessionSweep({ log: () => {} });
  assert.deepEqual(sessions.mppSessionStatus({ full: true }).reasons, ["operator-low"], "...and with that preference, PathUSD alone does not keep it quiet");
  await s.app.close();
});

// ---------------------------------------------------------------------------
// One outcome per credit attempt, one helper that decides the hold
// (decideHold), the channel's credit-marker room, and a sweep that answers
// close requests before its books and walks them on a time budget.
// ---------------------------------------------------------------------------
// The marker room (src/mpp-sessions.js): a content call is accepted only
// while its channel's live credit markers plus its holds in flight are under
// ACCEPT_MARKER_LIMIT (CREDIT_MARKER_CAP there), and a credit is refused past
// CREDIT_MARKER_MAX (the cap plus the recharge slack).
const ACCEPT_MARKER_LIMIT = 1024, CREDIT_MARKER_MAX = 1024 + 64;
// A channel holding `n` live credit markers, as `n` give-backs in a day leave it.
async function fillMarkers(st, id, n) {
  const exp = Date.now() + 86_400_000;
  await st.update(String(id).toLowerCase(), (cur) => {
    const m = {};
    for (let i = 0; i < n; i++) m[`credit:filler-${i}`] = { amount: 1n, expiresAt: exp, outcome: "credited" };
    return { op: "set", value: { ...cur, idempotencyMarkers: m }, result: true };
  });
}
// A kept 200 gives its room back after its hold leaves: keepHold takes the
// hold, then removes the record, then the channel's entry, all after the
// answer. A check of the room waits for that last step, not for the hold
// list alone: until every entry left is one a hold still accounts for.
async function keepsReleased(s, id) {
  const done = await waitUntil(async () => {
    const holds = new Set((await s.store.holds.list()).map((h) => h.id));
    return Object.keys((await channelOf(s, id))?.a402Held || {}).every((k) => holds.has(k));
  }, { deadlineMs: 15_000 });
  assert.ok(done, "every kept call gave its room back");
}
// A store that counts the channel writes a credit makes and can refuse the
// first write that newly sets a decline mark (`faults.failMark`: "booking"
// or "booked"), as a store write may fail.
function markFaultStore(st) {
  const faults = { failMark: null, creditSteps: 0 };
  const store = {
    ...st,
    async update(key, fn, opts) {
      return st.update(key, (cur) => {
        const change = fn(cur);
        const before = cur?.a402GiveBacks || {};
        const after = change?.op === "set" ? change.value?.a402GiveBacks || {} : {};
        const mark = faults.failMark;
        if (mark && Object.entries(after).some(([k, v]) => v?.[mark] && !before[k]?.[mark])) { faults.failMark = null; throw new Error("store write failed"); }
        if (change?.result === "capacity" || (change?.op === "set" && Object.keys(change.value?.idempotencyMarkers || {}).length > Object.keys(cur?.idempotencyMarkers || {}).length)) faults.creditSteps++;
        return change;
      }, opts);
    },
  };
  return { store, faults };
}

await test("a channel with no room to give a call back refuses the next call before anything is held; the offer and the status word are untouched", async () => {
  const s = await scene();
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(a.res.status, 200);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  await keepsReleased(s, id);
  // CONTROL: one marker under the room, a call is accepted and served.
  await fillMarkers(s.store, id, ACCEPT_MARKER_LIMIT - 1);
  const c = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(c.res.status, 200, "under the room: served");
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  await keepsReleased(s, id);
  await fillMarkers(s.store, id, ACCEPT_MARKER_LIMIT);
  const runs = s.app.served.length;
  const r = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(r.payload?.channelId?.toLowerCase(), id, "the voucher is on the full channel");
  assert.equal(r.res.status, 402, "answered as an over-limit session: the route's own 402");
  assert.equal(s.app.served.length, runs, "nothing ran");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "nothing was accepted or held");
  assert.deepEqual(await s.store.holds.list(), []);
  assert.deepEqual(await acceptsOf(s.store, id), []);
  assert.equal(sessions.mppSessionsOffered(), true, "the session offer stays up for every other buyer");
  assert.equal(sessions.mppSessionStatus().status, "ok", "the status word does not move");
  await s.app.close();
});

await test("a give-back the channel has no marker room for is the capacity outcome: asked once, never a store fault, booked owed once", async () => {
  // At the gate: a call that ends 500 while its channel filled up.
  const f = markFaultStore(freshStore());
  const s = await scene({ store: f.store, app: { slowMs: 1500 } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  const p = s.buyer.pay(`${s.app.base}/api/slowfail`);
  await waitUntil(async () => (await f.store.holds.list()).length === 1, { deadlineMs: 15_000 });
  const [h] = await f.store.holds.list();
  await fillMarkers(f.store, id, CREDIT_MARKER_MAX);
  f.faults.creditSteps = 0;
  assert.equal((await p).res.status, 500);
  await waitUntil(() => s.refused.length === 1, { deadlineMs: 15_000 });
  await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  assert.deepEqual(s.refused.map((x) => [x.row.tx, x.how]), [[`mpp-session-credit:${h.id}`, "capacity"]], "not served: owed once");
  assert.equal(f.faults.creditSteps, 1, "one credit attempt, no retries");
  assert.equal((await channelOf(s, id)).a402GiveBacks[h.id].outcome, "capacity", "the refusal is written on the channel");
  assert.equal((await channelOf(s, id)).spent, U(0.02), "the channel kept the price; the row gives it back");
  assert.equal(sessions.mppSessionsOffered(), true, "no offer pause");
  assert.equal(sessions.mppSessionStatus().status, "ok", "no store fault");
  // Asked again under the same key: the recorded refusal, nothing more.
  assert.equal(await sessions.creditMppSessionCall({ channelId: id, callId: h.id, amountAtomic: U(0.01) }), "capacity");
  await s.app.close();
  // In the sweep: a stale hold of a stopped process on a full channel.
  const s2 = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const b = await s2.buyer.pay(`${s2.app.base}/api/ok`);
  const id2 = b.payload.channelId.toLowerCase();
  await waitUntil(async () => (await s2.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  await fillMarkers(s2.store, id2, CREDIT_MARKER_MAX);
  const stale = `stale-${randomUUID()}`;
  await s2.store.holds.add(stale, { channel: id2, amount: String(U(0.01)), at: Date.now() - 5_000, owner: "a-process-gone", leaseUntil: 0 });
  const owed = [];
  const onCreditRefused = (row, how) => owed.push({ tx: row.tx, how });
  const t0 = Date.now();
  let pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused });
  assert.ok(Date.now() - t0 < 2_000, "no retries and no back-off on a full channel");
  assert.equal(pass.holdsLeft, 1, "its call may still answer 200: it waits");
  assert.deepEqual(owed, []);
  assert.equal(sessions.mppSessionStatus().status, "ok");
  const later = Date.now() + 26 * 3_600_000;
  pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused, now: later });
  assert.deepEqual(owed, [{ tx: `mpp-session-credit:${stale}`, how: "capacity" }], "booked once no answer can still come");
  assert.deepEqual(await s2.store.holds.list(), []);
  await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused, now: later });
  assert.equal(owed.length, 1);
  assert.equal((await channelOf(s2, id2)).spent, U(0.01), "never credited");
  await s2.app.close();
});

await test("a forgiven hang-up whose credit the store did not answer books nothing and leaves its hold: the sweep gives it back once, and nothing is owed", async () => {
  const f = stepFaultStore(freshStore());
  const refusals = [], credited = [];
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 1500, hangupAt: "end", hangup: () => ({ forgiven: true, spent: true, row: { priceUsd: 0.01, network: "tempo" }, onCredited: () => credited.push(1), onCreditRefused: (row, how) => refusals.push({ tx: row.tx, how }) }) } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  await hangUpOn(s);
  f.faults.failChannel = true;
  await waitUntil(() => s.app.hangups.length === 1, { deadlineMs: 15_000 });
  assert.equal(await s.app.hangups[0].decision.outcome, "unknown");
  f.faults.failChannel = false;
  assert.deepEqual(refusals, [], "an unknown outcome books nothing");
  assert.equal((await f.store.holds.list()).length, 1, "the hold is left to the sweep");
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  await new Promise((r) => setTimeout(r, 1100));
  const owed = [];
  let pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused: (row, how) => owed.push({ tx: row.tx, how }) });
  assert.equal(pass.holdsReturned, 1);
  assert.equal((await channelOf(s, id)).spent, U(0.01), "given back once");
  pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused: (row, how) => owed.push({ tx: row.tx, how }), now: Date.now() + 26 * 3_600_000 });
  assert.equal((await channelOf(s, id)).spent, U(0.01), "and only once");
  assert.deepEqual(owed, []);
  assert.deepEqual(refusals, [], "owed nothing: it was given back");
  assert.deepEqual(await f.store.holds.list(), []);
  await s.app.close();
});

await test("a refusal whose booking mark does not land keeps its hold until a later ask books it: owed once, under one evidence", async () => {
  for (const which of ["booking", "booked"]) {
    const f = markFaultStore(freshStore());
    const refusals = [];
    const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 1500, hangupAt: "end", hangup: () => ({ forgiven: true, spent: true, row: { priceUsd: 0.01, network: "tempo" }, onCreditRefused: (row, how) => refusals.push({ tx: row.tx, how }) }) } });
    const a = await s.buyer.pay(`${s.app.base}/api/ok`);
    const id = a.payload.channelId.toLowerCase();
    await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
    await hangUpOn(s);
    const [h] = await f.store.holds.list();
    // The abandoned call's spend settles before its recorder decides.
    assert.equal(await sessions.settleMppSessionChannel(id), "settled");
    f.faults.failMark = which;
    await waitUntil(() => s.app.hangups.length === 1, { deadlineMs: 15_000 });
    assert.equal(await s.app.hangups[0].decision.outcome, "declined");
    assert.equal(f.faults.failMark, null, `${which}: the one fault fired`);
    assert.deepEqual((await f.store.holds.list()).map((x) => x.id), [h.id], `${which}: the hold stays listed`);
    assert.equal(refusals.length, which === "booking" ? 0 : 1, `${which}: booked only past its claim`);
    const owed = [];
    for (const skewH of [2, 26, 50]) await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused: (row, how) => owed.push({ tx: row.tx, how }), now: Date.now() + skewH * 3_600_000 });
    const all = [...refusals, ...owed];
    assert.ok(all.length >= 1, `${which}: booked`);
    assert.deepEqual([...new Set(all.map((x) => x.tx))], [`mpp-session-credit:${h.id}`], `${which}: one evidence, so one ledger row`);
    assert.deepEqual(await f.store.holds.list(), [], `${which}: decided`);
    assert.ok((await channelOf(s, id)).a402GiveBacks[h.id].booked > 0);
    const n = all.length;
    await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused: (row, how) => owed.push({ tx: row.tx, how }), now: Date.now() + 80 * 3_600_000 });
    assert.equal(refusals.length + owed.length, n, `${which}: never booked again once marked`);
    await s.app.close();
  }
});

await test("a sweep answers close requests before its books, and walks the books a page at a time on a time budget, resuming where it stopped", async () => {
  let t = Math.floor(Date.now() / 1000);
  const base = freshStore();
  const events = [];
  const failRemove = new Set();
  const store = {
    ...base,
    open: { ...base.open, async list(o) { events.push("supervise"); return base.open.list(o); } },
    accepts: { ...base.accepts, async get(id) { events.push(`hold:${id}`); await new Promise((r) => setTimeout(r, 40)); return base.accepts.get(id); } },
    // Decided holds stay listed (their removal never lands), so every pass
    // walks the same list and a walk that does not resume is seen.
    holds: { ...base.holds, async remove(id) { if (failRemove.has(id)) throw new Error("store unreachable"); return base.holds.remove(id); } },
  };
  const s = await scene({ store, now: () => t, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await base.holds.list()).length === 0, { deadlineMs: 15_000 });
  // Twelve holds whose calls were kept (served): each costs the walk one record read.
  const ids = Array.from({ length: 12 }, (_, i) => `kept-${String(i).padStart(2, "0")}-${randomUUID()}`).sort();
  for (const h of ids) {
    await base.accepts.add(h, { channel: id, amount: String(U(0.01)), at: Date.now() - 5_000, kept: Date.now() });
    await base.holds.add(h, { channel: id, amount: String(U(0.01)), at: Date.now() - 5_000, owner: "a-process-gone", leaseUntil: 0 });
    failRemove.add(h);
  }
  // The payer asks to close: the escrow's grace starts now.
  await Session.Precompile.Chain.requestCloseOnChain(clientOn(s.chain)(s.buyer.account), (await channelOf(s, id)).descriptor, sessions.SESSION_ESCROW, { account: s.buyer.account });
  sessions.__setMppSessionSweepBudgetForTests(150);
  sessions.__setMppSessionSweepPageForTests(5);
  t += 60;
  events.length = 0;
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(events[0], "supervise", "close supervision runs before the books");
  assert.equal(pass.closed, 1, "the close is answered in this pass");
  assert.equal(pass.booksComplete, false, "the books stopped at the budget");
  const seen = () => events.filter((e) => e.startsWith("hold:")).map((e) => e.slice(5));
  const first = seen();
  assert.ok(first.length >= 1 && first.length < ids.length, `a part of the walk (${first.length})`);
  // The walk resumes where it stopped, in id order, until it has seen every hold once.
  const order = [...first];
  for (let i = 0; i < 20 && order.length < ids.length; i++) {
    events.length = 0;
    await sessions.runMppSessionSweep({ log: () => {} });
    pushAll(order, seen());
  }
  assert.deepEqual(order.slice(0, ids.length), ids, "every hold reached once, in order, across passes");
  sessions.__setMppSessionSweepBudgetForTests(null);
  sessions.__setMppSessionSweepPageForTests(null);
  for (const h of ids) { failRemove.delete(h); await base.holds.remove(h); await base.accepts.remove(h); }
  await s.app.close();
});

await test("a stale acceptance record whose hold lies past any one page of the hold list is never given back while that call runs", async () => {
  const { createHmac } = await import("node:crypto");
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  const old = Date.now() - 5_000;
  const record = (rid) => s.store.accepts.add(rid, { channel: id, amount: "10000", at: old, mac: createHmac("sha256", SECRET).update(`a402-mpp-session-accept\n${rid}\n${id}\n10000\n${old}`).digest("hex") });
  // Six calls still running (their leases live), listed past the first page.
  const running = Array.from({ length: 6 }, (_, i) => `running-${i}-${randomUUID()}`);
  for (const rid of running) {
    await record(rid);
    await s.store.holds.add(rid, { channel: id, amount: "10000", at: old, owner: "a-live-process", leaseUntil: Date.now() + 3_600_000 });
  }
  // CONTROL: one record no hold accounts for is given back.
  const lost = `lost-${randomUUID()}`;
  await record(lost);
  sessions.__setMppSessionSweepPageForTests(2);
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  sessions.__setMppSessionSweepPageForTests(null);
  assert.equal(pass.acceptsReturned, 1, "only the record no hold accounts for");
  assert.equal((await channelOf(s, id)).spent, U(0.01), "given back once: the lost one");
  assert.deepEqual((await s.store.accepts.list()).map((r) => r.id).sort(), [...running].sort(), "every running call's record stays");
  for (const rid of running) { await s.store.holds.remove(rid); await s.store.accepts.remove(rid); }
  await s.app.close();
});

await test("holds in flight count against the channel's give-back room in the acceptance's own step: concurrent calls past it are refused, and every one accepted is given back", async () => {
  const s = await scene({ app: { slowMs: 1500 } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  await keepsReleased(s, id);
  assert.deepEqual(Object.keys((await channelOf(s, id)).a402Held || {}), [], "a kept 200 gave its room back");
  await fillMarkers(s.store, id, ACCEPT_MARKER_LIMIT - 4);
  // Ten vouchers in order, each sent once the one before was decided at the gate.
  const challenge = s.buyer.sessionChallengeOf(await fetch(`${s.app.base}/api/slowfail`));
  const sent = [];
  for (let i = 0; i < 10; i++) {
    const credential = await s.buyer.method.createCredential({ challenge, context: {} });
    const runs = s.app.served.length;
    let done = false;
    const p = s.buyer.send(`${s.app.base}/api/slowfail`, credential).then(async (r) => { await r.arrayBuffer(); done = true; return r.status; });
    sent.push(p);
    await waitUntil(() => s.app.served.length > runs || done, { deadlineMs: 15_000 });
  }
  const statuses = await Promise.all(sent);
  assert.equal(statuses.filter((x) => x === 500).length, 4, `exactly the room's four ran (${statuses})`);
  assert.equal(statuses.filter((x) => x === 402).length, 6, "the rest were refused before acceptance");
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  const ch = await channelOf(s, id);
  assert.deepEqual(s.refused, [], "no give-back read capacity: nothing owed");
  assert.equal(Object.values(ch.a402GiveBacks || {}).filter((g) => g.outcome === "credited").length, 4, "all four given back");
  assert.equal(ch.spent, U(0.01), "only the kept call stays charged");
  assert.deepEqual(Object.keys(ch.a402Held || {}), [], "every hold's room was traded for its marker");
  assert.equal(sessions.mppSessionStatus().status, "ok");
  await s.app.close();
});

await test("a hold-in-flight entry a stopped process left is recounted by the sweep, so the channel is never held short of room; a running call's entry stays", async () => {
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  await keepsReleased(s, id);
  await fillMarkers(s.store, id, ACCEPT_MARKER_LIMIT - 2);
  const ghost = `ghost-${randomUUID()}`, live = `live-${randomUUID()}`;
  const old = Date.now() - 5_000;
  await s.store.update(id, (cur) => ({ op: "set", value: { ...cur, a402Held: { [ghost]: old, [live]: old } }, result: true }));
  await s.store.holds.add(live, { channel: id, amount: "10000", at: old, owner: "a-live-process", leaseUntil: Date.now() + 3_600_000 });
  const before = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(before.res.status, 402, "no room while the stopped call's entry stands");
  await sessions.runMppSessionSweep({ log: () => {} });
  assert.deepEqual(Object.keys((await channelOf(s, id)).a402Held || {}), [live], "the ended call's entry left; the running call's stayed");
  const after = await s.buyer.pay(`${s.app.base}/api/ok`);
  assert.equal(after.res.status, 200, "room again");
  await waitUntil(async () => (await s.store.holds.list()).length === 1, { deadlineMs: 15_000 });
  await keepsReleased(s, id);
  assert.deepEqual(Object.keys((await channelOf(s, id)).a402Held || {}), [live], "the kept call gave its room back; the running call's entry stays");
  await s.store.holds.remove(live);
  await s.app.close();
});

await test("the sweep supervises every open channel, the open list read in full a page at a time", async () => {
  const s = await scene();
  for (let i = 0; i < 5; i++) { const b = makeBuyer(s.chain); const r = await b.pay(`${s.app.base}/api/ok`); assert.equal(r.res.status, 200); }
  await s.buyer.pay(`${s.app.base}/api/ok`);
  sessions.__setMppSessionSweepPageForTests(2);
  const pass = await sessions.runMppSessionSweep({ log: () => {} });
  sessions.__setMppSessionSweepPageForTests(null);
  assert.equal(pass.supervised, 6, "past the first page");
  await s.app.close();
});

await test("a 200 whose credit the store did not answer after a sweep took its hold: the hold stays, marked served, and the sweep decides it as served", async () => {
  const f = stepFaultStore(freshStore());
  const s = await scene({ store: f.store, envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" }, app: { slowMs: 4000 } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await f.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  f.faults.blockRenew = true;
  const slow = s.buyer.pay(`${s.app.base}/api/slow`);
  await waitUntil(async () => (await f.store.holds.list()).length === 1, { deadlineMs: 15_000 });
  const [h] = await f.store.holds.list();
  await new Promise((r) => setTimeout(r, 1600));
  f.faults.failChannel = true;
  let pass = await sessions.runMppSessionSweep({ log: () => {} });
  assert.equal(pass.holdsLeft, 1, "the sweep's credit went unanswered: left");
  f.faults.blockRenew = false;
  assert.equal((await slow).res.status, 200, "the call was still running and ends 200");
  await waitUntil(async () => Boolean((await f.store.holds.get(h.id))?.served), { deadlineMs: 20_000 });
  assert.deepEqual((await f.store.holds.list()).map((x) => x.id), [h.id], "unknown is never final: the hold stays");
  f.faults.failChannel = false;
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  pass = await sessions.runMppSessionSweep({ log: () => {}, onCreditRefused: () => assert.fail("a served call is never owed") });
  const ch = await channelOf(s, id);
  assert.equal(ch.a402GiveBacks[h.id].outcome, "credited", "decided as the 200 would: credited...");
  assert.equal(ch.spent, U(0.02), "...then charged again: the served call is charged once");
  assert.deepEqual(await f.store.holds.list(), []);
  await sessions.runMppSessionSweep({ log: () => {}, now: Date.now() + 26 * 3_600_000, onCreditRefused: () => assert.fail("never owed") });
  assert.equal((await channelOf(s, id)).spent, U(0.02));
  assert.deepEqual(s.refused, []);
  await s.app.close();
});

await test("a give-back the sweep decides from the channel's entry alone settles that entry, so it can age out", async () => {
  const s = await scene({ envOver: { MPP_SESSION_HOLD_STALE_SECONDS: "1", MPP_SESSION_SETTLE_MIN_USD: "5" } });
  const a = await s.buyer.pay(`${s.app.base}/api/ok`);
  await s.buyer.pay(`${s.app.base}/api/ok`);
  const id = a.payload.channelId.toLowerCase();
  await waitUntil(async () => (await s.store.holds.list()).length === 0, { deadlineMs: 15_000 });
  const callId = `decided-${randomUUID()}`;
  assert.equal(await sessions.creditMppSessionCall({ channelId: id, callId, amountAtomic: U(0.01) }), "credited");
  assert.ok(!((await channelOf(s, id)).a402GiveBacks[callId].settledAt > 0));
  const twoDays = Date.now() - 2 * 86_400_000;
  await s.store.holds.add(callId, { channel: id, amount: String(U(0.01)), at: twoDays, acceptedAt: twoDays, owner: "a-process-gone", leaseUntil: 0 });
  await sessions.runMppSessionSweep({ log: () => {} });
  assert.deepEqual(await s.store.holds.list(), []);
  assert.ok((await channelOf(s, id)).a402GiveBacks[callId].settledAt > 0, "settled");
  assert.equal((await channelOf(s, id)).spent, U(0.01), "credited once");
  await s.app.close();
});

await test(`the store (${SUITE_STORE}): a list is read in id order a page at a time, each page bounded by the page`, async () => {
  const st = freshStore();
  const ids = Array.from({ length: 7 }, () => `pg-${randomUUID()}`);
  for (const id of ids) await st.holds.add(id, { at: 1 });
  const read = [];
  let after = "";
  for (;;) { const page = await st.holds.list({ limit: 3, after }); assert.ok(page.length <= 3); for (const r of page) read.push(r.id); if (page.length < 3) break; after = page[page.length - 1].id; }
  const mine = read.filter((x) => ids.includes(x));
  assert.deepEqual(mine, [...ids].sort(), "every id once, in order");
  await st.holds.remove(ids[3]);
  assert.ok(!(await st.holds.list()).some((r) => r.id === ids[3]), "a removed id leaves the pages");
  if (SUITE_STORE === "redis") {
    const { getSharedRedisClient } = await import("../src/shared-limit.js");
    const real = await getSharedRedisClient();
    const calls = [];
    const spy = new Proxy(real, { get(t, p) { const v = Reflect.get(t, p, t); if (typeof v !== "function") return v; return (...args) => { calls.push(String(p)); return v.apply(t, args); }; } });
    const prefix = `a402-mpps-suite-${process.pid}-page-${++seq}:`;
    const spied = createSessionStore({ mode: "redis", prefix, getClient: async () => spy });
    for (const id of ids) await spied.holds.add(id, { at: 1 });
    calls.length = 0;
    const page = await spied.holds.list({ limit: 2, after: "" });
    assert.equal(page.length, 2);
    assert.ok(!calls.some((c) => /hgetall|hkeys|hvals|hscan/i.test(c)), `a page never reads the whole hash (${calls})`);
    // An index lost (or written before it existed) is rebuilt from the hash once.
    await real.del(`${prefix}holds:ix`);
    assert.deepEqual((await spied.holds.list()).map((r) => r.id), [...ids].sort());
    for (const id of ids) await spied.holds.remove(id);
    assert.deepEqual(await spied.holds.list(), []);
  }
  for (const id of ids) await st.holds.remove(id);
});

if (SUITE_STORE === "redis") {
  // A build from before the index, still running in a deploy's overlap,
  // writes the hash alone: these are its writes, made on the hash directly.
  await test("the store (redis): a page reads past an id another writer removed, stays full, and rebuilds the index for an id it added even when the counts are equal", async () => {
    const { getSharedRedisClient } = await import("../src/shared-limit.js");
    const real = await getSharedRedisClient();
    const prefix = `a402-mpps-suite-${process.pid}-drift-${++seq}:`;
    const st = freshStore(prefix);
    const H = `${prefix}holds`, IX = `${prefix}holds:ix`;
    const ids = Array.from({ length: 10 }, () => `pg-${randomUUID()}`).sort();
    for (const id of ids) await st.holds.add(id, { at: 1 });
    const walk = async () => { const pages = []; let after = ""; for (;;) { const page = await st.holds.list({ limit: 3, after }); pages.push(page); for (const r of page) after = r.id; if (page.length < 3) return pages; } };
    // CONTROL: no drift, no rebuild.
    assert.ok(!(await walk()).some((p) => p.reindexed));
    // A removed id at the last place of the first page, and an added id inside
    // that page: equal counts, so only the page's own read can see them.
    const V = `${ids[0]}~`;
    await real.hDel(H, ids[2]);
    await real.hSet(H, V, JSON.stringify({ at: 1 }));
    assert.equal(await real.zCard(IX), await real.hLen(H), "counts equal");
    let pages = await walk();
    assert.deepEqual(pages[0].map((r) => r.id), [ids[0], V, ids[1]], "the page met the removed id, rebuilt, and read itself again: full, the added id in its place");
    assert.equal(pages[0].reindexed, true, "and says so");
    assert.deepEqual(pages.flat().map((r) => r.id), [ids[0], V, ...ids.slice(1).filter((x) => x !== ids[2])], "the walk is not cut short");
    assert.equal(await real.zCard(IX), await real.hLen(H), "the removed id left the index");
    // One add before the walk's place and one removal past it: equal counts.
    const Z = `aa-${randomUUID()}`;
    await real.hSet(H, Z, JSON.stringify({ at: 1 }));
    await real.hDel(H, ids[4]);
    assert.equal(await real.zCard(IX), await real.hLen(H), "counts equal: a count alone cannot see it");
    pages = await walk();
    assert.equal(pages[0].reindexed, undefined);
    assert.equal(pages[1].reindexed, true, "the page that met the removed id rebuilt the index and says so");
    assert.deepEqual(pages[1].map((r) => r.id), [ids[3], ids[5], ids[6]], "and stays full");
    const left = [Z, V, ...ids.filter((_, i) => i !== 2 && i !== 4)].sort();
    assert.deepEqual((await walk()).flat().map((r) => r.id), left, "the added id is listed from then on");
    assert.equal(await real.zCard(IX), await real.hLen(H));
    for (const id of left) await st.holds.remove(id);
  });

  await test("the sweep (redis): a walk whose page rebuilt the index walks again from the start, so an id another writer added before its place is reached in the same pass", async () => {
    const { getSharedRedisClient } = await import("../src/shared-limit.js");
    const real = await getSharedRedisClient();
    const prefix = `a402-mpps-suite-${process.pid}-redrift-${++seq}:`;
    const st = freshStore(prefix);
    const s = await scene({ store: st });
    for (let i = 0; i < 5; i++) { const b = makeBuyer(s.chain); const r = await b.pay(`${s.app.base}/api/ok`); assert.equal(r.res.status, 200); }
    await waitUntil(async () => (await st.holds.list()).length === 0, { deadlineMs: 15_000 });
    const now = Date.now();
    const stale = Array.from({ length: 6 }, () => randomUUID()).sort();
    for (const h of stale) await st.holds.add(h, { channel: "0x" + "ab".repeat(32), amount: "10000", at: now - 3_600_000, acceptedAt: now - 3_600_000, owner: "gone", leaseUntil: now - 3_000_000 });
    // Each list: its first id as another writer added it (no index entry), and
    // an index entry past the first page whose id that writer removed.
    const drift = async (list) => {
      const ix = `${prefix}${list}:ix`;
      const all = await real.zRange(ix, 0, -1);
      await real.zRem(ix, all[0]);
      await real.zAdd(ix, { score: 0, value: `${all[2]}~` });
      assert.equal(await real.zCard(ix), await real.hLen(`${prefix}${list}`), `${list}: counts equal`);
      return all[0];
    };
    await drift("open");
    const firstHold = await drift("holds");
    sessions.__setMppSessionSweepPageForTests(2);
    const pass = await sessions.runMppSessionSweep({ log: () => {} });
    sessions.__setMppSessionSweepPageForTests(null);
    assert.equal(pass.supervised, 5, "every open channel, the one added before the walk's place included");
    for (const h of stale) { const rec = await st.holds.get(h); assert.ok(!rec || rec.reclaimed, `hold ${h === firstHold ? "added before the walk's place" : h} reached`); }
    assert.equal(pass.booksComplete, true);
    await s.app.close();
  });
}

await test("source guard: a hold leaves the books only through decideHold (or a 200's own atomic take)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/mpp-sessions.js", import.meta.url), "utf8");
  // The span of a named function's body, by its braces.
  const spanOf = (name) => {
    const at = src.search(new RegExp(`(async )?function ${name}\\(`));
    assert.ok(at >= 0, `${name} is defined`);
    const open = src.indexOf("{", src.indexOf(")", at));
    let depth = 0;
    for (let i = open; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}" && --depth === 0) return [at, i];
    }
    throw new Error(`${name} has no end`);
  };
  const within = (i, [a, b]) => i >= a && i <= b;
  const all = (re) => [...src.matchAll(re)].map((m) => m.index);
  const remove = spanOf("removeHold"), decide = spanOf("decideHold"), keep = spanOf("keepHold");
  const removals = all(/\.holds\.remove\(/g);
  assert.ok(removals.length >= 1, "the removal exists");
  for (const i of removals) assert.ok(within(i, remove), `a hold removed outside removeHold, at ${src.slice(0, i).split("\n").length}`);
  // The paired record removal: only beside the hold's, or for a record with no hold to decide (kept or malformed, in the reconcile).
  const calls = all(/removeHold\(/g).filter((i) => !within(i, remove));
  assert.ok(calls.length >= 1);
  for (const i of calls) assert.ok(within(i, decide), `removeHold called outside decideHold, at ${src.slice(0, i).split("\n").length}`);
  // A hold row deleted in an atomic update: only the 200's own take.
  for (const i of all(/\.holds\.update\(/g)) {
    const body = src.slice(i, src.indexOf(");", i) + 2);
    if (/op: "delete"/.test(body)) assert.ok(within(i, keep), `a hold deleted by update outside keepHold, at ${src.slice(0, i).split("\n").length}`);
  }
  // No other path settles a refusal's booking: the booking mark is set only in decideHold.
  for (const i of all(/markDecline\(call, "booking"\)/g)) assert.ok(within(i, decide), "a refusal booked outside decideHold");
  // No hold leaves the books on a credit outcome read outside the helper (the old pattern).
  assert.doesNotMatch(src, /how !== "unknown"[^\n]*(remove|drop)/);
  assert.doesNotMatch(src, /dropHold|bookDeclineOnce/);
});

for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
if (SUITE_STORE === "pg") { const sdb = await import("../src/state-db.js"); await sdb.__dropStateSchema().catch(() => {}); await sdb.closeStateDb().catch(() => {}); }
if (SUITE_STORE === "redis") { const { closeSharedRedis } = await import("../src/shared-limit.js"); await closeSharedRedis().catch(() => {}); }
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join("; ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
