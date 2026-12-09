// Subscription reuse refuses a credential signed by an original key Tempo
// retired (T14, TIP-1113; src/mpp-subscriptions.js activateFromCredential).
// A migrated account keeps its address and its original key's signature
// still recovers to it offline, so handing back an EXISTING subscription
// (which settles nothing on chain) reads the account on chain first.
// Offline: real mppx codec objects and real signed key authorizations,
// injected settlement, a stubbed chain (the real tempoOriginalKeyState over a
// stub fetch), a file store and the real refund ledger in a temp directory.
//
// Proves, each beside a control:
//  - an account whose original key still signs is handed its subscription
//    back exactly as before (the check reads the recovered payer, once);
//  - a retired key is refused 402 with the reason, nothing settles, no sale
//    is booked and the subscription is not handed back;
//  - a chain read that fails, answers malformed, throws or never answers
//    refuses (503, send again): fail closed, nothing charged;
//  - a settled first payment with no record of ours whose re-sent credential
//    is signed by a retired key is booked owed to the paying wallet (never
//    rebuilt and handed back, never left paid and unserved);
//  - a fresh activation does not read the chain (the chain itself refuses a
//    retired key when the first payment settles);
//  - the HTTP route answers the retired key with a fresh challenge and the
//    reason in fields, and the unreadable read with 503 and Retry-After.
//   node scripts/test-mpp-subscription-retired-key.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "a402-mppsubs-retired-"));
process.env.REFUND_DB_DIR = tmp;
process.env.MPP_SECRET_KEY = "test-mpp-secret";
process.env.TEMPO_RECIPIENT_ADDRESS = "0x000000000000000000000000000000000000dEaD";
process.env.TEMPO_CURRENCY = "usdc";
process.env.TEMPO_DECIMALS = "6";
process.env.TEMPO_SUBSCRIPTION_FEE_PAYER_KEY = "0x" + "11".repeat(32);
delete process.env.MPP_SUBSCRIPTIONS;
delete process.env.TEMPO_RPC_URL;

const { Challenge, Credential } = await import("mppx");
const Tempo = await import("mppx/tempo");
const { KeyAuthorization } = await import("ox/tempo");
const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const {
  createMppSubscriptions, subscriptionSignerState, PERIOD_COUNT, PERIOD_UNIT, TEMPO_MAINNET_CHAIN_ID,
  SUBSCRIPTION_SIGNER_RETIRED_TEXT, SUBSCRIPTION_SIGNER_UNCHECKED_TEXT, SUBSCRIPTION_SIGNER_CHECK_RETRY_AFTER_S,
} = await import("../src/mpp-subscriptions.js");
const { tempoOriginalKeyState } = await import("../src/mpp-tempo.js");
const ledger = await import("../src/refund-ledger.js");

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exitCode = 1; } };

const REALM = "agent402.test";
const clock = Date.parse("2026-12-08T00:00:00.000Z");
let txSeq = 0;

// The stubbed chain: eth_getCode answers per account. "0xef" is the TIP-1113
// configurable-account marker (the original key is retired); "0x" is a plain
// account. A mode of "error", "http500", "garbage", "throw" or "hang" fails the read.
const chain = { code: new Map(), mode: "ok", reads: [] };
const stubFetch = async (_url, init) => {
  const body = JSON.parse(init.body);
  chain.reads.push(body.params[0]);
  if (chain.mode === "throw") throw new Error("connect ECONNREFUSED");
  if (chain.mode === "hang") return new Promise(() => {});
  if (chain.mode === "http500") return new Response("upstream", { status: 500 });
  if (chain.mode === "error") return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "node busy" } });
  if (chain.mode === "garbage") return Response.json({ jsonrpc: "2.0", id: 1, result: 42 });
  return Response.json({ jsonrpc: "2.0", id: 1, result: chain.code.get(String(body.params[0]).toLowerCase()) || "0x" });
};
const chainState = (account) => tempoOriginalKeyState(account, { rpcUrl: "http://chain.example.test", fetchImpl: stubFetch, timeoutMs: 200 });

const realLedger = { recordOwed: ledger.recordRefundOwed, voidForServe: ledger.voidOwedForServe, reopenHeld: ledger.reopenHeldClaim, renoteVoid: ledger.renoteVoidRefund, byEvidence: (ev) => ledger.refundByEvidenceFresh(ev) };
function makeEngine(name, { writeMppxRecord = true, originalKeyState = chainState, refunds = null } = {}) {
  const calls = { activate: 0, sales: [] };
  const refs = new Map();
  const engine = createMppSubscriptions({
    secretKey: process.env.MPP_SECRET_KEY, realm: REALM,
    storePath: join(tmp, `${name}.json`),
    now: () => clock, log: () => {},
    originalKeyState,
    onCharge: (s) => calls.sales.push(s),
    activate: async (_header, ctx) => {
      calls.activate++;
      const sig = ctx.binding.credential.payload.signature;
      if (!refs.has(sig)) refs.set(sig, `0x${(++txSeq).toString(16).padStart(64, "b")}`);
      const reference = refs.get(sig);
      if (writeMppxRecord) {
        await engine._subStore.put({
          accessKey: { accessKeyAddress: ctx.accessKey.accessKeyAddress, keyType: ctx.accessKey.keyType },
          amount: String(ctx.binding.amountAtomic), billingAnchor: new Date(clock).toISOString(),
          chainId: TEMPO_MAINNET_CHAIN_ID, currency: "0x20C000000000000000000000b9537d11c60E8b50",
          keyAuthorization: sig, lastChargedPeriod: 0, lookupKey: ctx.lookupKey,
          payer: { address: ctx.payer, chainId: TEMPO_MAINNET_CHAIN_ID },
          periodCount: String(PERIOD_COUNT), periodUnit: PERIOD_UNIT,
          recipient: process.env.TEMPO_RECIPIENT_ADDRESS, reference,
          subscriptionExpires: ctx.binding.challenge.request.subscriptionExpires,
          subscriptionId: `sub-${name}-${calls.activate}`, timestamp: new Date(clock).toISOString(),
        });
      }
      return { receipt: { method: "tempo", status: "success", reference, timestamp: new Date(clock).toISOString() } };
    },
    chargePeriod: async () => { throw new Error("no renewals in this suite"); },
    findRenewalOnChain: async () => ({ found: false }),
    ...(refunds ? { refunds } : {}),
  });
  return { engine, calls };
}
async function mintSigned(engine, target, email = "r@example.com") {
  const offer = await engine.mintOffer({ product: "domain-monitor", target, email });
  const challenge = Challenge.deserialize(offer.header);
  const account = privateKeyToAccount(generatePrivateKey());
  const signed = await Tempo.Subscription.signSubscriptionKeyAuthorization({
    accessKey: challenge.request.methodDetails.accessKey, account, challengeId: challenge.id, chainId: TEMPO_MAINNET_CHAIN_ID, request: challenge.request,
  });
  const credential = Credential.from({ challenge, payload: { type: "keyAuthorization", signature: KeyAuthorization.serialize(signed) } });
  return { header: `Payment ${Credential.serialize(credential).replace(/^Payment\s+/i, "")}`, payer: account.address.toLowerCase() };
}
async function attempt(fn) { try { return { value: await fn() }; } catch (error) { return { error }; } }
const rowFor = async (evidence) => { await ledger.refundLedgerFlush(); return ledger.refundByEvidence(evidence); };
const subRecords = (engine) => Object.entries(engine._store._snapshot()).filter(([k]) => k.startsWith("a402:sub:")).map(([, v]) => v);
function failSubWrites(engine) {
  const cas = engine._store.compareAndSet.bind(engine._store);
  let left = 1;
  engine._store.compareAndSet = async (k, d) => { if (left > 0 && String(k).startsWith("a402:sub:mpp_")) { left--; throw new Error("simulated store failure"); } return cas(k, d); };
  return () => { engine._store.compareAndSet = cas; };
}

// 0. The stubbed chain through the real read: the words the check acts on.
{
  const plain = privateKeyToAccount(generatePrivateKey()).address;
  const moved = privateKeyToAccount(generatePrivateKey()).address;
  chain.code.set(moved.toLowerCase(), "0xef");
  chain.code.set(plain.toLowerCase(), "0xef0100" + "ab".repeat(20)); // an EIP-7702 delegation keeps its key
  ok(await chainState(moved) === "retired", "the configurable-account marker reads retired");
  ok(await chainState(plain) === "original", "an EIP-7702 delegation reads original (control)");
  ok(await chainState(privateKeyToAccount(generatePrivateKey()).address) === "original", "an account with no code reads original (control)");
  for (const mode of ["throw", "http500", "error", "garbage"]) {
    chain.mode = mode;
    ok(await subscriptionSignerState(moved, chainState) === "unreadable", `a failed chain read (${mode}) reads unreadable`);
  }
  chain.mode = "hang";
  const t0 = Date.now();
  ok(await subscriptionSignerState(moved, () => new Promise(() => {}), 50) === "unreadable" && Date.now() - t0 < 2000, "a check that never answers is bounded and reads unreadable");
  ok(await subscriptionSignerState(moved, chainState) === "unreadable", "a hanging RPC ends at the read's own timeout: unreadable");
  ok(await subscriptionSignerState(moved, async () => { throw new Error("x"); }) === "unreadable", "a check that throws reads unreadable");
  ok(await subscriptionSignerState(moved, async () => "revoked") === "unreadable", "an unknown word reads unreadable");
  chain.mode = "ok";
}

// 1. Control: an active subscription whose signer's original key still signs
//    is handed back on a re-sent credential, exactly as before.
{
  const { engine, calls } = makeEngine("control");
  const s = await mintSigned(engine, "control.example.org");
  chain.reads.length = 0;
  const first = await engine.activateFromCredential(s.header);
  ok(first.status === "active" && first.replay === false && calls.activate === 1, "setup: a fresh activation settles once");
  ok(chain.reads.length === 0, "a fresh activation reads no chain (the chain refuses a retired key at settlement)");
  const again = await engine.activateFromCredential(s.header);
  ok(again.replay === true && again.subId === first.subId && calls.activate === 1 && calls.sales.length === 1, "an active key's re-sent credential is handed the subscription back, nothing charged again");
  ok(chain.reads.length === 1 && chain.reads[0].toLowerCase() === s.payer, `the reuse reads the recovered payer on chain, once (${chain.reads.length})`);
}

// 2. Retired: the account migrated after subscribing; the re-sent credential is refused.
{
  const { engine, calls } = makeEngine("retired");
  const s = await mintSigned(engine, "retired.example.org");
  const first = await engine.activateFromCredential(s.header);
  ok(first.status === "active", "setup: subscribed while the original key signed");
  chain.code.set(s.payer, "0xef");
  const r = await attempt(() => engine.activateFromCredential(s.header));
  ok(r.error?.statusCode === 402 && r.error.signerRetired === true && r.error.firstPaymentOwed === false, `a retired key's reuse is refused 402 (${r.error?.statusCode} ${r.error?.message})`);
  ok(r.error?.message === SUBSCRIPTION_SIGNER_RETIRED_TEXT && /no longer accepts that key/.test(r.error.message) && /nothing was charged/.test(r.error.message), "the refusal says why and that nothing was charged");
  ok(!r.value && calls.activate === 1 && calls.sales.length === 1, "nothing settles and no sale is booked");
  chain.code.delete(s.payer);
  const back = await engine.activateFromCredential(s.header);
  ok(back.replay === true && back.subId === first.subId, "control: the same credential with the key not retired is handed back");
}

// 3. Unreadable: every failed read refuses (fail closed), nothing handed back.
{
  const { engine, calls } = makeEngine("unreadable");
  const s = await mintSigned(engine, "unreadable.example.org");
  await engine.activateFromCredential(s.header);
  for (const mode of ["throw", "http500", "error", "garbage", "hang"]) {
    chain.mode = mode;
    const r = await attempt(() => engine.activateFromCredential(s.header));
    ok(r.error?.statusCode === 503 && r.error.signerUnchecked === true && r.error.retryAfter === SUBSCRIPTION_SIGNER_CHECK_RETRY_AFTER_S && r.error.message === SUBSCRIPTION_SIGNER_UNCHECKED_TEXT && !r.value,
      `a chain read that fails (${mode}) refuses with 503 and Retry-After, never hands the subscription back (${r.error?.statusCode})`);
  }
  chain.mode = "ok";
  ok(calls.activate === 1 && calls.sales.length === 1, "nothing settled or booked across the refusals");
}

// 4. A settled first payment with no record of ours, re-sent by a retired key:
//    booked owed to the paying wallet, never rebuilt and handed back.
{
  const { engine, calls } = makeEngine("rebuild-retired");
  const s = await mintSigned(engine, "rebuild.example.org");
  const restore = failSubWrites(engine);
  const first = await attempt(() => engine.activateFromCredential(s.header));
  restore();
  const ev = `0x${txSeq.toString(16).padStart(64, "b")}`;
  ok(first.error?.statusCode === 500 && (await rowFor(ev))?.status === "owed", "setup: settled, record not written, booked owed");
  chain.code.set(s.payer, "0xef");
  const r = await attempt(() => engine.activateFromCredential(s.header));
  ok(r.error?.statusCode === 402 && r.error.signerRetired === true && r.error.firstPaymentOwed === true && /recorded as owed to the paying wallet/.test(r.error.message), `refused, and told the first payment is owed (${r.error?.message})`);
  ok((await rowFor(ev))?.status === "owed" && subRecords(engine).length === 0 && calls.sales.length === 0, "the debt stands, no subscription is rebuilt, no sale is booked");
  chain.code.delete(s.payer);
  const back = await engine.activateFromCredential(s.header);
  ok(back.status === "active" && back.replay === true && (await rowFor(ev))?.status === "void", "control: with the key not retired the retry rebuilds it and voids the debt (never served and refunded)");
}

// 5. A settled first payment with no record and NO debt yet (the process died
//    before booking), re-sent by a retired key: the debt is booked now.
{
  let skipBooking = true;
  const refunds = { ...realLedger, recordOwed: async (row) => { if (skipBooking) { skipBooking = false; return; } return realLedger.recordOwed(row); } };
  const { engine, calls } = makeEngine("rebuild-unbooked", { refunds });
  const s = await mintSigned(engine, "unbooked.example.org");
  const restore = failSubWrites(engine);
  const first = await attempt(() => engine.activateFromCredential(s.header));
  restore();
  const ev = `0x${txSeq.toString(16).padStart(64, "b")}`;
  ok(first.error?.statusCode === 500 && !(await rowFor(ev)), "setup: settled, record not written, no debt booked");
  chain.code.set(s.payer, "0xef");
  const r = await attempt(() => engine.activateFromCredential(s.header));
  ok(r.error?.signerRetired === true && r.error.firstPaymentOwed === true, `refused, the first payment booked owed now (${r.error?.message})`);
  const row = await rowFor(ev);
  ok(row?.status === "owed" && row.payer === s.payer && subRecords(engine).length === 0 && calls.sales.length === 0, "owed to the paying wallet, not rebuilt, no sale");
  const twice = await attempt(() => engine.activateFromCredential(s.header));
  await ledger.refundLedgerFlush();
  ok(twice.error?.signerRetired === true && ledger.listRefunds({ status: "all" }).filter((x) => x.payer === s.payer).length === 1, "a second refusal books nothing more (one row)");
  chain.code.delete(s.payer);
}

// 6. The HTTP route: a fresh challenge and the reason in fields; 503 + Retry-After.
{
  const express = (await import("express")).default;
  const { mppSubscribeHandler } = await import("../src/mpp-subscribe-route.js");
  const { engine } = makeEngine("route");
  const app = express();
  app.use(express.json());
  app.post("/subscribe", mppSubscribeHandler({ engine, rateLimited: () => false, isCanary: () => false, warn: () => {} }));
  const server = await new Promise((r) => { const sv = app.listen(0, "127.0.0.1", () => r(sv)); });
  const url = `http://127.0.0.1:${server.address().port}/subscribe`;
  const post = (headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ product: "domain-monitor", target: "route.example.org" }) });
  try {
    const unpaid = await post();
    const ch = Challenge.deserialize(unpaid.headers.get("www-authenticate"));
    const account = privateKeyToAccount(generatePrivateKey());
    const signed = await Tempo.Subscription.signSubscriptionKeyAuthorization({ accessKey: ch.request.methodDetails.accessKey, account, challengeId: ch.id, chainId: TEMPO_MAINNET_CHAIN_ID, request: ch.request });
    const header = `Payment ${Credential.serialize(Credential.from({ challenge: ch, payload: { type: "keyAuthorization", signature: KeyAuthorization.serialize(signed) } })).replace(/^Payment\s+/i, "")}`;
    const paid = await post({ authorization: header });
    ok(paid.status === 200 && (await paid.json()).status === "active", "setup: subscribed through the route");
    chain.code.set(account.address.toLowerCase(), "0xef");
    const refused = await post({ authorization: header });
    const body = await refused.json();
    ok(refused.status === 402 && /^Payment /i.test(refused.headers.get("www-authenticate") || "") && body.details?.reason === "original-key-retired" && body.details?.charged === false && body.detail === SUBSCRIPTION_SIGNER_RETIRED_TEXT,
      `the route answers 402, a fresh challenge and the whole reason in fields (${refused.status} ${JSON.stringify(body.details)})`);
    chain.code.delete(account.address.toLowerCase());
    chain.mode = "error";
    const unchecked = await post({ authorization: header });
    const ub = await unchecked.json();
    ok(unchecked.status === 503 && unchecked.headers.get("retry-after") === String(SUBSCRIPTION_SIGNER_CHECK_RETRY_AFTER_S) && ub.charged === false && ub.error === SUBSCRIPTION_SIGNER_UNCHECKED_TEXT, `an unreadable signer answers 503 with Retry-After (${unchecked.status})`);
    chain.mode = "ok";
    const back = await post({ authorization: header });
    ok(back.status === 200 && (await back.json()).replay === true, "control: readable and not retired, the route hands it back");
  } finally { server.close(); }
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed${process.exitCode ? ", FAILURES above" : ""}`);
process.exit(process.exitCode || 0);
