// MPP recurring subscriptions (src/mpp-subscriptions.js) with the state
// database on: the store that was one JSON file on the volume is one row.
// Proves, against a real Postgres: the file is imported once at the first
// boot and never again; a write is visible to a fresh instance (a second
// container) through the row, not the file; mppx's `update` stays synchronous
// over the in-memory map; the money invariant holds across containers (a
// renewal whose send was ambiguous is remembered as `unconfirmedCharge` in the
// row, and a SECOND instance asks the chain before it signs); and a pull whose
// lease another container holds signs nothing. Requires STATE_DATABASE_URL
// (CI fails without it; locally it skips). Fully offline otherwise: real mppx
// codec objects, injected settlement, no RPC.
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-mpp-subscriptions-pg" });

const SECRET = "test-mpp-secret";
const REALM = "agent402.test";
const RECIPIENT = "0x000000000000000000000000000000000000dEaD";
const CURRENCY = "0x20C000000000000000000000b9537d11c60E8b50";
process.env.MPP_SECRET_KEY = SECRET;
process.env.TEMPO_RECIPIENT_ADDRESS = RECIPIENT;
process.env.TEMPO_CURRENCY = "usdc";
process.env.TEMPO_DECIMALS = "6";
process.env.TEMPO_SUBSCRIPTION_FEE_PAYER_KEY = "0x" + "11".repeat(32);
delete process.env.MPP_SUBSCRIPTIONS;
delete process.env.TEMPO_RPC_URL;

const { Challenge, Credential } = await import("mppx");
const Tempo = await import("mppx/tempo");
const { KeyAuthorization } = await import("ox/tempo");
const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const sdb = await import("../src/state-db.js");
const { createMppSubscriptions, createDbStore, periodMs, PERIOD_COUNT, PERIOD_UNIT, TEMPO_MAINNET_CHAIN_ID, RENEWAL_LEASE_TTL_MS } = await import("../src/mpp-subscriptions.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const quiet = () => {};
const D1 = mkdtempSync(join(tmpdir(), "mppsubs-pg-1-"));
const D2 = mkdtempSync(join(tmpdir(), "mppsubs-pg-2-"));
const FILE = join(D1, "mpp-subscriptions.json");
const DOC = "mpp-subscriptions.json";
const PERIOD = periodMs();
let clock = Date.parse("2026-10-09T12:00:00.000Z");
const advance = (ms) => { clock += ms; };

// Each engine's mppx ids are its own (as mppx's are in production): engines
// here share one row, and an id two engines both minted would name one record.
let engineSeq = 0;
function makeEngine(storePath) {
  const no = ++engineSeq;
  const calls = { activate: 0, charge: 0, find: 0, sales: [] };
  let chargeBehaviour = () => ({ reference: `0xtx${calls.charge}` });
  let findBehaviour = { found: false };
  const engine = createMppSubscriptions({
    secretKey: SECRET, realm: REALM, storePath, now: () => clock, log: quiet,
    originalKeyState: async () => "original", // the reuse signer check never reads a chain here
    onCharge: (s) => calls.sales.push(s),
    activate: async (header, ctx) => {
      calls.activate++;
      await engine._subStore.put({
        accessKey: { accessKeyAddress: ctx.accessKey.accessKeyAddress, keyType: ctx.accessKey.keyType },
        amount: String(ctx.binding.amountAtomic),
        billingAnchor: new Date(clock).toISOString(),
        chainId: TEMPO_MAINNET_CHAIN_ID, currency: CURRENCY,
        keyAuthorization: ctx.binding.credential.payload.signature,
        lastChargedPeriod: 0, lookupKey: ctx.lookupKey,
        payer: { address: ctx.payer, chainId: TEMPO_MAINNET_CHAIN_ID },
        periodCount: String(PERIOD_COUNT), periodUnit: PERIOD_UNIT,
        recipient: RECIPIENT, reference: "0xactivation",
        subscriptionExpires: ctx.binding.challenge.request.subscriptionExpires,
        subscriptionId: `sub-${no}-${calls.activate}`, timestamp: new Date(clock).toISOString(),
      });
      return { receipt: { method: "tempo", status: "success", reference: "0xactivation", timestamp: new Date(clock).toISOString() } };
    },
    findRenewalOnChain: async (args) => { calls.find++; return typeof findBehaviour === "function" ? findBehaviour(args) : findBehaviour; },
    chargePeriod: async (rec, { periodIndex }) => {
      calls.charge++;
      const r = chargeBehaviour(rec, periodIndex);
      if (r instanceof Error) throw r;
      const mppxRec = await engine._subStore.get(rec.mppxSubscriptionId);
      await engine._subStore.put({ ...mppxRec, lastChargedPeriod: periodIndex, reference: r.reference });
      return r;
    },
  });
  return { no, engine, calls, setCharge: (fn) => { chargeBehaviour = fn; }, setFind: (v) => { findBehaviour = v; } };
}
async function signCredential(challenge) {
  const acct = privateKeyToAccount(generatePrivateKey());
  const ak = challenge.request.methodDetails.accessKey;
  const signed = await Tempo.Subscription.signSubscriptionKeyAuthorization({ accessKey: ak, account: acct, challengeId: challenge.id, chainId: TEMPO_MAINNET_CHAIN_ID, request: challenge.request });
  const credential = Credential.from({ challenge, payload: { type: "keyAuthorization", signature: KeyAuthorization.serialize(signed) } });
  return `Payment ${Credential.serialize(credential).replace(/^Payment\s+/i, "")}`;
}
const rowBody = async () => (await sdb.documents.get(DOC))?.body || null;
const sendTimeout = () => Object.assign(new Error("The request took too long to respond.\n\nURL: https://rpc.tempo.xyz/\nRequest body: {\"method\":\"eth_sendRawTransactionSync\",\"params\":[\"0x76f9\"]}"), { name: "TimeoutError", details: "The request timed out." });

try {
  // ---- (1) import once ------------------------------------------------------
  const oldRec = { subId: "mpp_old", product: "domain-monitor", target: "example.com", status: "active", payer: "0x" + "a".repeat(40), rail: "mpp-tempo", currency: CURRENCY, chainId: TEMPO_MAINNET_CHAIN_ID, priceUsd: "3.00", billingAnchor: new Date(clock).toISOString(), periodCount: PERIOD_COUNT, periodUnit: PERIOD_UNIT, lastChargedPeriod: 0, subscriptionExpires: new Date(clock + 365 * 86400_000).toISOString(), mppxSubscriptionId: "sub-old", accessKeyAddress: "0x" + "b".repeat(40), createdAt: new Date(clock).toISOString() };
  writeFileSync(FILE, JSON.stringify({ "a402:sub:mpp_old": oldRec, "mppx:tempo:subscription:sub-old": { subscriptionId: "sub-old", lastChargedPeriod: 0 } }));
  const A = makeEngine(FILE);
  ok(A.engine._store.backend === "pg", "with STATE_DATABASE_URL set the engine's store is the database one");
  ok(A.engine.get("mpp_old") === null && A.engine.listActive().length === 0, "before the first load the map is empty (the server awaits ready before listening)");
  await A.engine.ready();
  ok(A.engine.get("mpp_old")?.subId === "mpp_old", "the first load imports the file: the house record is readable");
  ok((await A.engine._store.get("mppx:tempo:subscription:sub-old"))?.lastChargedPeriod === 0, "and mppx's own records came with it");
  ok(A.engine.listActive("domain").length === 1, "listActive serves the imported subscriber after ready");
  const mark = await sdb.imports.done(DOC);
  ok(mark && mark.source === FILE, `the import is marked under the file's basename (${DOC})`);
  ok((await rowBody())?.["a402:sub:mpp_old"]?.subId === "mpp_old", "the row holds the imported body");

  // A second boot on the same file does not import again: a key written to
  // the file after the row exists (within the write-through grace) is ignored.
  const tampered = JSON.parse(readFileSync(FILE, "utf8"));
  tampered["a402:sub:mpp_ghost"] = { ...oldRec, subId: "mpp_ghost" };
  writeFileSync(FILE, JSON.stringify(tampered));
  const A2 = makeEngine(FILE);
  await A2.engine.ready();
  ok(A2.engine.get("mpp_ghost") === null && A2.engine.get("mpp_old")?.subId === "mpp_old", "a second boot reads the row, not the file: no re-import");
  ok((await rowBody())?.["a402:sub:mpp_ghost"] === undefined, "and the row is untouched by the file's later contents");

  // ---- (2) a write is visible to a second instance ----------------------------
  const offer = await A.engine.mintOffer({ product: "fund-monitor", target: "Some Manager LP" });
  const header = await signCredential(Challenge.deserialize(offer.header));
  const sub = await A.engine.activateFromCredential(header);
  ok(typeof sub.subId === "string" && sub.subId.startsWith("mpp_"), "an activation writes a house record");
  await A.engine.flush();
  ok((await rowBody())?.[`a402:sub:${sub.subId}`]?.status === "active", "the house record is in the row");
  const mppxKeys = Object.keys(await rowBody()).filter((k) => !k.startsWith("a402:"));
  ok(mppxKeys.length >= 3, `mppx's own records (access key, subscription, locks) are in the row too (${mppxKeys.length} keys)`);
  ok(JSON.parse(readFileSync(FILE, "utf8"))[`a402:sub:${sub.subId}`]?.status === "active", "write-through keeps the file current for the backup and a rollback");
  const B = makeEngine(join(D2, "mpp-subscriptions.json"));
  await B.engine.ready();
  ok(B.engine.get(sub.subId)?.status === "active" && B.engine.get("mpp_old")?.subId === "mpp_old", "a fresh instance sees the record from the row");
  ok((await B.engine._subStore.get(B.engine.get(sub.subId).mppxSubscriptionId))?.lastChargedPeriod === 0, "and mppx's subscription record for it");

  // ---- (3) update stays synchronous ----------------------------------------------
  {
    const kv = createDbStore(join(D2, "mpp-subscriptions.json"), { log: quiet });
    await kv._ready;
    const p = kv.update("a402:test:sync", (cur) => ({ op: "set", value: { seen: cur, n: 1 }, result: "r1" }));
    ok(kv._snapshot()["a402:test:sync"]?.n === 1, "update applies to the map before anything is awaited (mppx's atomic contract)");
    ok(await p === "r1", "and resolves the callback's result");
    const p2 = kv.update("a402:test:sync", (cur) => ({ op: "set", value: { n: cur.n + 1 }, result: cur.n }));
    ok(kv._snapshot()["a402:test:sync"].n === 2 && await p2 === 1, "a second update reads the first's value synchronously");
    await kv.flush();
    ok((await rowBody())?.["a402:test:sync"]?.n === 2, "the queued write landed in the row");
    const nop = await kv.update("a402:test:sync", () => ({ op: "noop", result: "untouched" }));
    ok(nop === "untouched" && kv._snapshot()["a402:test:sync"].n === 2, "a noop changes nothing");
    await kv.update("a402:test:sync", () => ({ op: "delete", result: true }));
    await kv.flush();
    ok(!("a402:test:sync" in (await rowBody())) && kv._snapshot()["a402:test:sync"] === undefined, "a delete through update leaves the row and the map");
    await kv.put("a402:test:order", { v: 1 });
    void kv.put("a402:test:order", { v: 2 });
    await kv.put("a402:test:order", { v: 3 });
    ok((await rowBody())?.["a402:test:order"]?.v === 3, "writes land in call order (one queue per store)");
    await kv.delete("a402:test:order");
  }

  // ---- (4) the money invariant across containers --------------------------------
  // Container A's pull dies in the send phase: the record remembers the
  // unconfirmed send IN THE ROW. Container B (a fresh instance) must read it
  // and ask the chain before it signs anything.
  A.setCharge(() => sendTimeout());
  advance(PERIOD);
  ok(await A.engine.refreshStatus(sub.subId) === "past_due", "A: a send-phase failure leaves the subscription past_due");
  ok(A.calls.charge === 1, "A: one attempt was made");
  const rowRec = (await rowBody())?.[`a402:sub:${sub.subId}`];
  ok(rowRec?.unconfirmedCharge?.periodIndex === 1 && rowRec.unconfirmedCharge.at, "the row carries unconfirmedCharge for period 1 (durable, not only in A's memory)");
  const B2 = makeEngine(join(D2, "mpp-subscriptions.json"));
  await B2.engine.ready();
  const recB = B2.engine.get(sub.subId);
  ok(recB?.unconfirmedCharge?.periodIndex === 1, "B: a fresh instance sees the unconfirmed send");
  B2.setFind(({ periodIndex, sinceMs }) => (periodIndex === 1 && sinceMs < clock ? { found: true, tx: "0xlanded" } : { found: false }));
  B2.setCharge(() => ({ reference: "0xMUST-NOT-HAPPEN" }));
  advance(Date.parse(recB.nextChargeAttemptAt) - clock + 1000);
  ok(await B2.engine.refreshStatus(sub.subId) === "active", "B: the next pull asks the chain first and finds the transfer -> active");
  ok(B2.calls.charge === 0 && B2.calls.find === 1, "B: NOTHING was signed (no second transfer from the other container)");
  const afterB = B2.engine.get(sub.subId);
  ok(afterB.lastChargedPeriod === 1 && afterB.lastChargeTx === "0xlanded" && !afterB.unconfirmedCharge, "B: the landed transaction is recorded as period 1's charge");
  await B2.engine.flush();
  ok((await rowBody())?.[`a402:sub:${sub.subId}`]?.lastChargeTx === "0xlanded", "and that is in the row for every container");
  ok((await B2.engine._subStore.get(afterB.mppxSubscriptionId))?.lastChargedPeriod === 1, "B: mppx's own counter advanced to the reconciled period");

  // ---- (5) the lease skip -------------------------------------------------------------
  advance(PERIOD);
  const leaseName = `mpp-sub-renewal:${sub.subId}`;
  ok(await sdb.leases.acquire(leaseName, { owner: "other-container", ttlMs: 60_000 }) === true, "another container holds this subscription's pull lease");
  B2.setFind({ found: false });
  B2.setCharge(() => ({ reference: "0xperiod2" }));
  ok(await B2.engine.refreshStatus(sub.subId) === "past_due", "a pull whose lease another holder has answers past_due (fail closed, no paid run)");
  ok(B2.calls.charge === 0, "and signs nothing");
  ok((await sdb.leases.holder(leaseName))?.owner === "other-container", "the other holder keeps the lease");
  await sdb.leases.release(leaseName, { owner: "other-container" });
  ok(await B2.engine.refreshStatus(sub.subId) === "active" && B2.calls.charge === 1 && B2.engine.get(sub.subId).lastChargedPeriod === 2, "once released, the pull charges period 2 exactly once");
  ok((await sdb.leases.holder(leaseName)) === null, "the pull released its lease after running");
  ok(RENEWAL_LEASE_TTL_MS >= 5 * 60_000, "the pull lease outlives a slow sync send");

  // ---- (6) roll-forward after a rollback window ------------------------------------
  {
    const file2 = join(D1, "mpp-subscriptions.json");
    // The last write before the rollback goes through this file's own
    // write-through (the volume's container), so its sidecar names the row's
    // current version; then the old build, on the file alone, adds a record.
    const A2 = makeEngine(file2);
    await A2.engine.ready();
    await A2.engine._writeRec({ ...(await A2.engine._readRec(sub.subId)), note: "before-rollback" });
    await A2.engine.flush();
    const rec2 = { ...oldRec, subId: "mpp_newer" };
    const body = JSON.parse(readFileSync(file2, "utf8"));
    body["a402:sub:mpp_newer"] = rec2;
    writeFileSync(file2, JSON.stringify(body));
    const A3 = makeEngine(file2);
    await A3.engine.ready();
    ok(A3.engine.get("mpp_newer")?.subId === "mpp_newer", "a file the old build changed after this store's write-through of the current row is rolled forward into the row");
    // A file whose sidecar names an older row version (the row moved on since) never replaces the row, whatever its mtime.
    await sdb.documents.mergeKeys("mpp-subscriptions.json", { "a402:sub:mpp_other": { ...oldRec, subId: "mpp_other" } });
    const body2 = JSON.parse(readFileSync(file2, "utf8"));
    body2["a402:sub:mpp_stale"] = { ...oldRec, subId: "mpp_stale" };
    writeFileSync(file2, JSON.stringify(body2));
    const future = (Date.now() + 10 * 60_000) / 1000;
    utimesSync(file2, future, future);
    const A4 = makeEngine(file2);
    await A4.engine.ready();
    ok(!A4.engine.get("mpp_stale") && A4.engine.get("mpp_other")?.subId === "mpp_other", "a newer mtime alone does not roll a file over a row that moved on");
  }
  // ---- (7) two containers: a renewal decision reads the row, never a boot copy ----------
  {
    // The store itself: a key one container writes is what the other reads next.
    const SA = createDbStore(join(D1, "g-subs.json"), { log: quiet }); await SA._ready;
    const SB = createDbStore(join(D2, "g-subs.json"), { log: quiet }); await SB._ready;
    await SA.put("sub_1", { subscriptionId: "1", lastChargedPeriod: 0 });
    await SA.put("a402:sub:mpp_1", { subId: "mpp_1", lastChargedPeriod: 0 });
    const SB2 = createDbStore(join(D2, "g-subs.json"), { log: quiet }); await SB2._ready; // boots now: reads period 0
    await SA.put("sub_1", { subscriptionId: "1", lastChargedPeriod: 1 });
    await SA.put("a402:sub:mpp_1", { subId: "mpp_1", lastChargedPeriod: 1 });
    const bMppx = await SB2.get("sub_1"), bRec = await SB2.get("a402:sub:mpp_1");
    ok(bMppx?.lastChargedPeriod === 1 && bRec?.lastChargedPeriod === 1, `a container booted before the other's charge reads the charged period (row: 1 1 | B sees: ${bMppx?.lastChargedPeriod} ${bRec?.lastChargedPeriod})`);
    void SB;

    const P = makeEngine(join(D1, "ov", "mpp-subscriptions.json"));
    await P.engine.ready();
    const offerP = await P.engine.mintOffer({ product: "fund-monitor", target: "Overlap Manager LP" });
    const subP = await P.engine.activateFromCredential(await signCredential(Challenge.deserialize(offerP.header)));
    await P.engine.flush();
    const Q = makeEngine(join(D2, "ov", "mpp-subscriptions.json")); // the new container boots during the overlap
    await Q.engine.ready();
    ok(Q.engine.get(subP.subId)?.lastChargedPeriod === 0, "the second container booted with period 0 unpaid in its copy");
    advance(PERIOD);
    P.setCharge(() => ({ reference: "0xp-period1" }));
    ok(await P.engine.refreshStatus(subP.subId) === "active" && P.calls.charge === 1, "the old container charges the due period");
    Q.setCharge(() => ({ reference: "0xq-MUST-NOT" }));
    const qStatus = await Q.engine.refreshStatus(subP.subId);
    ok(qStatus === "active" && Q.calls.charge === 0, `the second container sees the period charged and signs nothing (status ${qStatus}, charges ${Q.calls.charge})`);
    ok((await rowBody())?.[`a402:sub:${subP.subId}`]?.lastChargeTx === "0xp-period1" && !(await rowBody())?.[`a402:sub:${subP.subId}`]?.chargeClaim, "the row keeps the old container's charge, and no claim is left behind");

    // Both of the second container's reads are stale (a reply that crossed the
    // other container's charge): the claim on the row still refuses the period.
    advance(PERIOD);
    P.setCharge(() => ({ reference: "0xp-period2" }));
    const staleRec = await Q.engine._readRec(subP.subId);
    ok(await P.engine.refreshStatus(subP.subId) === "active" && P.calls.charge === 2, "the old container charges period 2");
    const kvQ = Q.engine._store, realGet = kvQ.get, realFresh = kvQ.getFresh;
    const key = `a402:sub:${subP.subId}`;
    kvQ.get = async (k) => (k === key ? JSON.parse(JSON.stringify(staleRec)) : realGet.call(kvQ, k));
    kvQ.getFresh = async (k) => (k === key ? JSON.parse(JSON.stringify(staleRec)) : realFresh.call(kvQ, k));
    const qStale = await Q.engine.refreshStatus(subP.subId);
    kvQ.get = realGet; kvQ.getFresh = realFresh;
    ok(qStale === "active" && Q.calls.charge === 0, `with stale reads the period claim on the row still refuses a second pull (status ${qStale}, charges ${Q.calls.charge})`);
    // A cancel on one container is what the other decides from.
    const token = P.engine.manageToken(subP.subId);
    await P.engine.cancel(subP.subId, token);
    await P.engine.flush();
    advance(PERIOD);
    const qCancel = await Q.engine.refreshStatus(subP.subId);
    ok(qCancel === "canceled" && Q.calls.charge === 0, `a cancel made on the other container is seen before any pull (status ${qCancel})`);

    // A live claim (the other container mid-pull) stops a second signature even with the lease free.
    const offerR = await P.engine.mintOffer({ product: "fund-monitor", target: "Claim Manager LP" });
    const subR = await P.engine.activateFromCredential(await signCredential(Challenge.deserialize(offerR.header)));
    await P.engine.flush();
    // The buyer's status read right after paying, on the OTHER container,
    // before its mirror has re-read the row (the status route uses getFresh).
    ok(Q.engine.get(subR.subId) === null, "the other container's mirror does not have the new subscriber yet");
    const seen = await Q.engine.getFresh(subR.subId);
    ok(seen?.subId === subR.subId && seen.status === "active", `getFresh on the other container finds the subscription just activated (${seen?.status})`);
    await Q.engine.refreshMirror(true);
    ok(Q.engine.listActive().some((r) => r.subId === subR.subId), "listActive on the other container picks up a new subscriber from the row");
    advance(PERIOD);
    const recR = await P.engine._readRec(subR.subId);
    await P.engine._store.put(`a402:sub:${subR.subId}`, { ...recR, chargeClaim: { period: 1, token: "other", by: "other-container", until: new Date(clock + 60_000).toISOString() } });
    const qr = await Q.engine.refreshStatus(subR.subId);
    ok(qr === "past_due" && Q.calls.charge === 0, `a period another container has claimed is not pulled here (status ${qr})`);
    await P.engine._store.put(`a402:sub:${subR.subId}`, { ...recR, chargeClaim: { period: 1, token: "other", by: "other-container", until: new Date(clock - 1).toISOString() } });
    Q.setCharge(() => ({ reference: "0xq-after-expiry" }));
    ok(await Q.engine.refreshStatus(subR.subId) === "active" && Q.calls.charge === 1, "a claim left by a container that died expires, and the period is pulled once");

    // ---- (8) fencing: a renewal lease lost before the signature signs nothing --------
    // The chain check before the signature (a send for this period that timed
    // out earlier) takes long enough that the lease's ttl passes with no
    // renew: the pull stops before signing, and the claim is cleared.
    advance(PERIOD);
    const recF = await Q.engine._readRec(subR.subId);
    const dueF = (recF.lastChargedPeriod ?? 0) + 1;
    await Q.engine._writeRec({ ...recF, unconfirmedCharge: { periodIndex: dueF, at: new Date(clock - 2 * 86400_000).toISOString(), settleableUntil: new Date(clock - 86400_000).toISOString() } });
    const realNow = Date.now;
    Q.setFind(() => { Date.now = () => realNow() + 2 * RENEWAL_LEASE_TTL_MS; return { found: false }; });
    Q.setCharge(() => ({ reference: "0xq-MUST-NOT-lost-lease" }));
    const chargesBefore = Q.calls.charge;
    let fenced;
    try { fenced = await Q.engine.refreshStatus(subR.subId); } finally { Date.now = realNow; }
    ok(fenced === "past_due" && Q.calls.charge === chargesBefore, `a renewal whose lease was lost before the signature signs nothing (status ${fenced}, charges ${Q.calls.charge - chargesBefore})`);
    ok(!(await Q.engine._readRec(subR.subId)).chargeClaim, "...and its claim on the record is cleared");
    Q.setFind({ found: false });
    Q.setCharge(() => ({ reference: "0xq-next-holder" }));
    ok(await Q.engine.refreshStatus(subR.subId) === "active" && Q.calls.charge === chargesBefore + 1, "the next renewal under a held lease charges the period once");
  }
  // ---- (9) a cancel during the other container's in-flight renewal -------------------
  // The renewal's charge is signed and sent (seconds); a cancel lands on the
  // other container meanwhile. Neither write may undo the other: the cancel
  // stands, the charged period stands, and the next period is not pulled.
  {
    const P = makeEngine(join(D1, "cx", "mpp-subscriptions.json"));
    await P.engine.ready();
    const Q = makeEngine(join(D2, "cx", "mpp-subscriptions.json"));
    await Q.engine.ready();
    const activate = async (target) => {
      const offer = await P.engine.mintOffer({ product: "fund-monitor", target });
      const sub = await P.engine.activateFromCredential(await signCredential(Challenge.deserialize(offer.header)));
      await P.engine.flush();
      return sub;
    };
    const key = (id) => `a402:sub:${id}`;

    // Order A: the cancel lands before the renewal writes its record.
    const subA = await activate("Cancel Race A LP");
    advance(PERIOD);
    let cancelA = null;
    Q.setCharge(() => { cancelA = P.engine.cancel(subA.subId, P.engine.manageToken(subA.subId)).then(() => P.engine.flush()); return { reference: "0xq-race-a" }; });
    // The renewal's next write of the record (a put or a conditional write) waits for the cancel.
    const kvQ = Q.engine._store, realPut = kvQ.put, realCas = kvQ.compareAndSet;
    const waitCancel = async (k) => { if (k === key(subA.subId) && cancelA) { const c = cancelA; cancelA = null; await c; } };
    kvQ.put = async (k, v) => { await waitCancel(k); return realPut.call(kvQ, k, v); };
    kvQ.compareAndSet = async (k, d) => { await waitCancel(k); return realCas.call(kvQ, k, d); };
    let stA;
    try { stA = await Q.engine.refreshStatus(subA.subId); } finally { kvQ.put = realPut; kvQ.compareAndSet = realCas; }
    if (cancelA) await cancelA;
    await Q.engine.flush();
    const rowA = (await rowBody())?.[key(subA.subId)];
    ok(rowA?.cancelAtPeriodEnd === true && rowA?.lastChargedPeriod === 1 && rowA?.lastChargeTx === "0xq-race-a", `a cancel made during the other container's renewal survives its write, and the charge stands (status ${stA}; row cancel=${rowA?.cancelAtPeriodEnd} period=${rowA?.lastChargedPeriod})`);
    ok(rowA?.status === "active" && stA === "active", `...and the period it paid is honoured: active until it ends (row ${rowA?.status}, answer ${stA})`);
    advance(PERIOD);
    const beforeA = Q.calls.charge;
    const stA2 = await Q.engine.refreshStatus(subA.subId);
    ok(stA2 === "canceled" && Q.calls.charge === beforeA, `the next period is not charged after that cancel (status ${stA2}, charges ${Q.calls.charge - beforeA})`);

    // Order B: the cancel reads the record before the renewal writes it, and writes after.
    const subB = await activate("Cancel Race B LP");
    advance(PERIOD);
    let renewalDone = null, cancelB = null;
    // The cancel's write of the record waits for the renewal, whichever write
    // it is: cancel() decides on the conditional write (compareAndSet), so a
    // hook on put alone left the order to timing (the write landed first on a
    // slower database and answered from the copy read before the renewal).
    const kvP = P.engine._store, realPutP = kvP.put, realCasP = kvP.compareAndSet;
    const waitRenewal = async (k) => { if (k === key(subB.subId) && renewalDone) await renewalDone; };
    kvP.put = async (k, v) => { await waitRenewal(k); return realPutP.call(kvP, k, v); };
    kvP.compareAndSet = async (k, d) => { await waitRenewal(k); return realCasP.call(kvP, k, d); };
    Q.setCharge(() => { cancelB = P.engine.cancel(subB.subId, P.engine.manageToken(subB.subId)); return { reference: "0xq-race-b" }; });
    let viewB;
    try {
      renewalDone = Q.engine.refreshStatus(subB.subId).then(() => Q.engine.flush());
      await renewalDone;
      viewB = await cancelB;
      await P.engine.flush();
    } finally { kvP.put = realPutP; kvP.compareAndSet = realCasP; }
    const rowB = (await rowBody())?.[key(subB.subId)];
    ok(rowB?.lastChargedPeriod === 1 && rowB?.lastChargeTx === "0xq-race-b" && rowB?.cancelAtPeriodEnd === true, `a cancel decided on a copy read before the renewal's write keeps the charged period (row period=${rowB?.lastChargedPeriod} tx=${rowB?.lastChargeTx} cancel=${rowB?.cancelAtPeriodEnd})`);
    ok(rowB?.status === "active" && viewB?.status === "active", `...and, the new period being paid, stays active until it ends (row ${rowB?.status}, answer ${viewB?.status})`);
  }

  // ---- an ended subscription's key leaves the row, the write-through file and the other container's map ----
  {
    mkdirSync(join(D1, "kl"), { recursive: true }); // the write-through file needs its directory
    const fileK = join(D1, "kl", "mpp-subscriptions.json");
    const K1 = makeEngine(fileK);
    await K1.engine.ready();
    K1.calls.activate = 700; // its own mppx subscription ids in the shared row
    const offerK = await K1.engine.mintOffer({ product: "domain-monitor", target: "key-lifetime.example", email: "kl@example.com" });
    const subK = await K1.engine.activateFromCredential(await signCredential(Challenge.deserialize(offerK.header)));
    await K1.engine.flush();
    const recK = await K1.engine._readRec(subK.subId);
    const held = Object.values(await rowBody()).find((v) => v && typeof v === "object" && typeof v.privateKey === "string" && v.accessKeyAddress === recK.accessKeyAddress);
    const hex = String(held?.privateKey || "").replace(/^0x/, "").toLowerCase();
    const inRow = async () => JSON.stringify(await rowBody()).toLowerCase().includes(hex);
    const inFile = () => readFileSync(fileK, "utf8").toLowerCase().includes(hex);
    // The second container boots while the subscription is live: its map has the key.
    const K2 = makeEngine(join(D2, "kl", "mpp-subscriptions.json"));
    await K2.engine.ready();
    const inMap = (E) => JSON.stringify(E.engine._store._snapshot()).toLowerCase().includes(hex);
    ok(hex.length === 64 && (await inRow()) && inFile() && inMap(K1) && inMap(K2), "control: a live subscription's key is in the row, in the write-through file and in both containers' maps");
    const viewK = await K1.engine.cancel(subK.subId, K1.engine.manageToken(subK.subId));
    await K1.engine.flush();
    ok(viewK.status === "active" && viewK.cancelAtPeriodEnd === true && !(await inRow()) && !inFile() && !inMap(K1), "after the cancel the key is in neither the row, the write-through file nor the canceling container's map");
    // The other container's sweep: held off while another holder has its lease, then it re-reads the row.
    advance(PERIOD + 60_000);
    await sdb.leases.acquire("mpp-subscription-ended-sweep", { owner: "other-container", ttlMs: 60_000 });
    const skipped = await K2.engine.sweepEnded({ max: 500 });
    ok(skipped?.skipped === "leased" && (await rowBody())?.[`a402:sub:${subK.subId}`]?.tombstone !== true, "the ended-subscription sweep does nothing while another container holds its lease");
    await sdb.leases.release("mpp-subscription-ended-sweep", { owner: "other-container" });
    const sweptK = await K2.engine.sweepEnded({ max: 500 });
    await K2.engine.flush();
    const rowK = (await rowBody())?.[`a402:sub:${subK.subId}`];
    ok(sweptK.closed >= 1 && rowK?.tombstone === true && rowK?.status === "canceled" && rowK?.email === undefined && rowK?.target === undefined && rowK?.payer === recK.payer, `the other container's sweep closes and reduces the record in the row (closed ${sweptK.closed}, reduced ${sweptK.reduced})`);
    ok(!inMap(K2) && !(await inRow()) && !JSON.stringify(await rowBody()).includes("kl@example.com"), "and its own map no longer holds the key; the email is gone from the row");
    ok((await sdb.leases.holder("mpp-subscription-ended-sweep")) === null, "the sweep released its lease");
  }
  // ---- rebuild across containers: created once, booked once ---------------------
  // A first payment settled and our record was not written. The retry reaches
  // both containers at once, and a third read falls back to a mirror that
  // never saw the record: the row holds one record and one sale is booked.
  {
    const P = makeEngine(join(D1, "rb", "mpp-subscriptions.json"));
    await P.engine.ready();
    const offerR = await P.engine.mintOffer({ product: "domain-monitor", target: "rebuild.example.org", email: "rb@example.com" });
    const headerR = await signCredential(Challenge.deserialize(offerR.header));
    const cas = P.engine._store.compareAndSet.bind(P.engine._store), put = P.engine._store.put.bind(P.engine._store);
    let failOnce = true;
    const boom = (k) => { if (failOnce && String(k).startsWith("a402:sub:mpp_")) { failOnce = false; throw new Error("simulated store failure"); } };
    P.engine._store.compareAndSet = async (k, d) => { boom(k); return cas(k, d); };
    P.engine._store.put = async (k, v) => { boom(k); return put(k, v); };
    try { await P.engine.activateFromCredential(headerR); } catch { /* setup */ }
    P.engine._store.compareAndSet = cas; P.engine._store.put = put;
    await P.engine.flush();
    const subIdR = `mpp_sub-${P.no}-1`;
    ok(P.calls.activate === 1 && P.calls.sales.length === 0 && !(await rowBody())?.[`a402:sub:${subIdR}`], "setup: the first payment settled and no house record reached the row");
    const Q = makeEngine(join(D2, "rb", "mpp-subscriptions.json"));
    const R = makeEngine(join(D2, "rb2", "mpp-subscriptions.json"));
    await Q.engine.ready(); await R.engine.ready();
    const [p1, q1] = await Promise.all([P.engine.activateFromCredential(headerR), Q.engine.activateFromCredential(headerR)]);
    await P.engine.flush(); await Q.engine.flush();
    const booked = () => P.calls.sales.length + Q.calls.sales.length + R.calls.sales.length;
    ok(p1.subId === subIdR && q1.subId === subIdR && booked() === 1 && (await rowBody())?.[`a402:sub:${subIdR}`]?.status === "active", `two containers rebuilding one record at once book the first period once (${booked()})`);
    // A cancel lands in the row; a container whose fresh read fails falls
    // back to a mirror without the record and rebuilds: it books nothing and
    // never overwrites the stored cancel.
    await Q.engine._store.compareAndSet(`a402:sub:${subIdR}`, (cur) => ({ ...cur, status: "canceled", canceledAt: new Date(clock).toISOString(), canceledReason: "requested" }));
    R.engine._store.getFresh = async () => { throw new Error("simulated read failure"); };
    const r1 = await R.engine.activateFromCredential(headerR);
    await R.engine.flush();
    ok(r1.replay === true && booked() === 1 && (await rowBody())?.[`a402:sub:${subIdR}`]?.status === "canceled", `a rebuild from a stale mirror books nothing and keeps the stored cancel (${(await rowBody())?.[`a402:sub:${subIdR}`]?.status}, ${booked()})`);
  }
  // ---- an activation that loses its create-if-absent write books nothing --------
  // A retry of the credential rebuilt the record in the row while the first
  // payment was settling: the activation's own write then loses, and the
  // period is booked once.
  {
    const L = makeEngine(join(D1, "lose", "mpp-subscriptions.json"));
    await L.engine.ready();
    const offerL = await L.engine.mintOffer({ product: "domain-monitor", target: "lose.example.org", email: "lose@example.com" });
    const headerL = await signCredential(Challenge.deserialize(offerL.header));
    const cas = L.engine._store.compareAndSet.bind(L.engine._store);
    let retried = null, stole = false;
    L.engine._store.compareAndSet = async (k, d) => {
      if (!stole && String(k).startsWith("a402:sub:mpp_")) { stole = true; retried = await L.engine.activateFromCredential(headerL); }
      return cas(k, d);
    };
    const first = await L.engine.activateFromCredential(headerL);
    L.engine._store.compareAndSet = cas;
    await L.engine.flush();
    ok(retried?.replay === true && retried.subId === first.subId && L.calls.activate === 1 && (await rowBody())?.[`a402:sub:${first.subId}`]?.status === "active", `setup: the retry rebuilt the record in the row before the activation wrote it (${retried?.subId})`);
    ok(L.calls.sales.length === 1, `the activation that lost the write books nothing: the first period is booked once (${L.calls.sales.length})`);
  }
  // ---- renewal retries across containers: one charge per period ----------------
  // A past_due subscription is retried by each container's retry sweep; two
  // sweeps (and the leased wrapper on each) running at the same moment on one
  // row sign and book the period once, and the other container then reads it paid.
  {
    const P = makeEngine(join(D1, "retry", "mpp-subscriptions.json"));
    await P.engine.ready();
    const offerT = await P.engine.mintOffer({ product: "fund-monitor", target: "Retry Overlap LP" });
    const subT = await P.engine.activateFromCredential(await signCredential(Challenge.deserialize(offerT.header)));
    await P.engine.flush();
    const Q = makeEngine(join(D2, "retry", "mpp-subscriptions.json"));
    await Q.engine.ready();
    advance(PERIOD);
    P.setCharge(() => new Error("insufficient funds"));
    ok(await P.engine.refreshStatus(subT.subId) === "past_due", "setup: the renewal failed on one container (past_due in the row)");
    await P.engine.flush();
    advance(60 * 60_000 + 1000);
    const slow = (ref) => async () => { await new Promise((r) => setTimeout(r, 40)); return { reference: ref }; };
    P.setCharge(slow("0xp-retry")); Q.setCharge(slow("0xq-retry"));
    const charges = () => P.calls.charge + Q.calls.charge;
    const sales = () => P.calls.sales.length + Q.calls.sales.length;
    const before = charges(), salesBefore = sales();
    await Promise.all([P.engine._retryDueRenewalsUnleased(), Q.engine._retryDueRenewalsUnleased(), P.engine.retryDueRenewals(), Q.engine.retryDueRenewals()]);
    await P.engine.flush(); await Q.engine.flush();
    const row = (await rowBody())?.[`a402:sub:${subT.subId}`];
    ok(charges() - before === 1 && sales() - salesBefore === 1, `two containers retrying at once sign and book the period once (${charges() - before} signed, ${sales() - salesBefore} booked)`);
    ok(row?.status === "active" && row.lastChargedPeriod === 1 && !row.chargeClaim, "the row reads the period paid, with no claim left behind");
    const again = charges();
    await Promise.all([P.engine._retryDueRenewalsUnleased(), Q.engine._retryDueRenewalsUnleased()]);
    ok(charges() === again, "a later sweep on either container signs nothing");
  }
} finally {
  await sdb.__dropStateSchema().catch(() => {});
  await sdb.closeStateDb();
  rmSync(D1, { recursive: true, force: true });
  rmSync(D2, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
