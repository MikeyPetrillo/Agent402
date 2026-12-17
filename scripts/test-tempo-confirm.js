// tempo-confirm (src/tempo-confirm.js) — chain-truth fallback for relay
// broadcast failures, the stellar-confirm doctrine on the MPP rail.
//
// Built from a LIVE incident (2026-08-20): Tempo's relay reported
// `invalid_payment: "Broadcast transaction hash does not match the signed
// transaction"` for two payments that had SETTLED on-chain — the buyer
// (AgentCore/Privy) signs with a yParity-style v byte the node normalizes,
// so the canonical txid stops matching keccak(submitted bytes). The buyer
// was told 402 and retried into a double charge.
//
// The fixture below is REAL: the on-chain raw form of
// 0x753f5655f3823e1a2cea84c9afca8d39b63669059b27120953e2da0cb78abc4f (Tempo
// mainnet, one of that incident's two landed payments, public chain data).
// Its submitted form ended v=0x01; the node stored v=0x1c. candidateTxIds
// must recover the REAL txid from the reconstructed submitted bytes — the
// whole fix hangs on that derivation, so it is pinned against chain truth,
// not a synthetic vector.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";
import { readFileSync } from "node:fs";
import { keccak256 } from "viem";
import { Challenge, Credential } from "mppx";
import { candidateTxIds, confirmTempoSettlement, tempoPushSender } from "../src/tempo-confirm.js";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };

// Real on-chain raw tx (normalized form, ends 1c). Public data.
const ONCHAIN_RAW = "0x76f90110821079808447868c008306b9c2f87ef87c9420c000000000000000000000b9537d11c60e8b5080b86495777d59000000000000000000000000abf4fabd7c416fb67202e5f9002389fc75e2a9d000000000000000000000000000000000000000000000000000000000000003e8ef1ed71201faae27dd2de7e4657aff0000000000000000000055f3b3923b81d7c0a0da0e157163014a9f525ee19dca60039586bc2cc0fd5eda90326cd4c891ba57c080846a866f63809420c000000000000000000000b9537d11c60e8b5080c0b8419e35bf47532bcce30d028b13020ca217c47f348468d6a6bb129f851672eac35b337ed106315204c48b6daac0eac04bb34e03b7964c1ce4294b1b76c4a1ddf78a1c";
const REAL_TXID = keccak256(ONCHAIN_RAW);
const SUBMITTED = ONCHAIN_RAW.slice(0, -2) + "01"; // what a yParity signer submits

// ---------------------------------------------------------------------------
// candidateTxIds
// ---------------------------------------------------------------------------
{
  const c = candidateTxIds(SUBMITTED);
  ok(c.length === 2, "candidates: yParity-tailed tx yields identity + v-swapped twin");
  ok(c[0] === keccak256(SUBMITTED), "candidates: first is keccak of the submitted bytes");
  ok(c[1] === REAL_TXID, "candidates: v-swap (01 -> 1c) recovers the REAL on-chain txid of the incident tx");

  const c2 = candidateTxIds(ONCHAIN_RAW);
  ok(c2.length === 2 && c2[0] === REAL_TXID && c2[1] === keccak256(SUBMITTED), "candidates: the reverse swap (1c -> 01) also works — direction-agnostic");

  ok(candidateTxIds("0x02f8" + ONCHAIN_RAW.slice(6)).length === 0, "candidates: a non-0x76 envelope yields nothing (never hash foreign tx types)");
  const weirdV = ONCHAIN_RAW.slice(0, -2) + "ff";
  const c3 = candidateTxIds(weirdV);
  ok(c3.length === 1 && c3[0] === keccak256(weirdV), "candidates: an unrecognisable v byte gets only the identity candidate (no blind byte edits)");
  ok(candidateTxIds("0x76").length === 0 && candidateTxIds(null).length === 0 && candidateTxIds("garbage").length === 0, "candidates: junk input yields nothing, never throws");
}

// ---------------------------------------------------------------------------
// confirmTempoSettlement — stubbed RPC, real credential codec
// ---------------------------------------------------------------------------
const SECRET = "test-confirm-secret";
const CURRENCY = "0x20C000000000000000000000b9537d11c60E8b50";
const TREASURY = "0xAbF4FABd7C416fb67202e5F9002389fc75E2a9d0";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const pad32 = (addr) => "0x" + addr.slice(2).toLowerCase().padStart(64, "0");

// The challenge id of the most recent buildCredential(): arguments evaluate
// left to right, so a receiptFor() written after buildCredential() in the same
// call is bound to that credential's challenge.
let lastChallengeId = null;
const { encode: encodeMemo } = await import("../node_modules/mppx/dist/tempo/Attribution.js");
const memoFor = (challengeId) => encodeMemo({ challengeId, serverId: "agent402.tools", clientId: "buyer" });
const TRANSFER_WITH_MEMO_TOPIC = "0x57bc7354aa85aed339e000bccffabbc529466af35f0772c8f8ee1145927de7f0";
function buildCredential(o = {}) {
  const challenge = Challenge.from({
    realm: o.realm ?? "agent402.tools",
    method: "tempo",
    intent: "charge",
    expires: new Date(Date.now() + (o.ttlMs ?? 60_000)),
    request: { amount: o.amount ?? "1000", currency: o.currency ?? CURRENCY, decimals: 6, recipient: o.recipient ?? TREASURY, methodDetails: { chainId: 4217 } },
    secretKey: SECRET,
  });
  lastChallengeId = challenge.id;
  return Credential.serialize({ challenge, payload: o.payload ?? { type: "transaction", signature: SUBMITTED } });
}

// A TIP-20 transferWithMemo emits Transfer and TransferWithMemo; the confirm
// reads the memo event. `memo` defaults to one bound to the last credential.
function receiptFor(txId, { status = "0x1", token = CURRENCY, to = TREASURY, amount = 1000n, memo = memoFor(lastChallengeId), withMemoEvent = true, blockNumber = "0x10" } = {}) {
  const from = pad32("0x24E6A249111aE0CC8ea09f487A114f7e7Ef15e12");
  const data = "0x" + amount.toString(16).padStart(64, "0");
  return {
    status,
    blockNumber,
    transactionHash: txId,
    logs: [
      { address: token, topics: [TRANSFER_TOPIC, from, pad32(to)], data },
      ...(withMemoEvent ? [{ address: token, topics: [TRANSFER_WITH_MEMO_TOPIC, from, pad32(to), memo], data }] : []),
    ],
  };
}

/** Stub RPC: `receipts` maps txId -> receipt (or a function for per-call behavior). */
function stubFetch(receipts, log = []) {
  return async (url, init) => {
    const req = JSON.parse(init.body);
    log.push(req.method);
    const r = receipts[req.params?.[0]];
    const result = typeof r === "function" ? r() : (r ?? null);
    return { ok: true, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
  };
}

{
  const found = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID) }), attempts: 1 });
  ok(found?.txId === REAL_TXID, "confirm: settled tx found via the v-swapped candidate (the incident's exact shape)");
  ok(found?.amountAtomic === 1000n, "confirm: the on-chain transfer amount is reported");

  const none = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({}), attempts: 1 });
  ok(none === null, "confirm: no receipt anywhere -> null (the relay failure stands, buyer not served)");

  const reverted = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID, { status: "0x0" }) }), attempts: 1 });
  ok(reverted === null, "confirm: a REVERTED transaction never confirms (status must be 0x1)");

  const wrongTo = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID, { to: "0x1111111111111111111111111111111111111111" }) }), attempts: 1 });
  ok(wrongTo === null, "confirm: a transfer to someone else's address never confirms");

  const wrongToken = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID, { token: "0x2222222222222222222222222222222222222222" }) }), attempts: 1 });
  ok(wrongToken === null, "confirm: a transfer in a different token never confirms (anyone can emit Transfer events)");

  const underpaid = await confirmTempoSettlement(buildCredential({ amount: "5000" }), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID, { amount: 1000n }) }), attempts: 1 });
  ok(underpaid === null, "confirm: an on-chain amount below the challenge amount never confirms");

  // Bound to THIS challenge: a settled transfer made for another purchase
  // must not vouch for a fresh challenge (its bytes can be re-attached).
  const otherCred = buildCredential({ ttlMs: 120_000 }); const otherMemo = memoFor(lastChallengeId);
  const stolen = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID, { memo: otherMemo }) }), attempts: 1 });
  ok(otherCred && stolen === null, "confirm: a settled transfer whose memo is bound to a DIFFERENT challenge never confirms");
  const noMemo = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID, { withMemoEvent: false }) }), attempts: 1 });
  ok(noMemo === null, "confirm: a plain Transfer with no MPP memo never confirms");
  const untagged = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID, { memo: "0x" + "00".repeat(25) + memoFor(lastChallengeId).slice(-14) }) }), attempts: 1 });
  ok(untagged === null, "confirm: a memo carrying the right nonce but no MPP tag never confirms");

  const rpcDown = await confirmTempoSettlement(buildCredential(), { fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }), attempts: 1 });
  ok(rpcDown === null, "confirm: RPC failure -> null, fails closed, never throws");

  const notTx = await confirmTempoSettlement(buildCredential({ payload: { type: "hash", hash: `0x${"ab".repeat(32)}` } }), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID) }), attempts: 1 });
  ok(notTx === null, "confirm: a non-transaction payload has no bytes to derive from -> null");

  // Poll: not indexed on the first attempt, found on the second.
  let calls = 0;
  const late = await confirmTempoSettlement(buildCredential(), {
    fetchImpl: stubFetch({ [REAL_TXID]: () => (++calls >= 2 ? receiptFor(REAL_TXID) : null) }),
    attempts: 3, delayMs: 1,
  });
  ok(late?.txId === REAL_TXID, "confirm: a tx the RPC has not indexed yet is found by the short poll");
}

// ---------------------------------------------------------------------------
// Gate integration: broadcast fails -> confirm decides served vs 402.
// ---------------------------------------------------------------------------
process.env.TEMPO_API_KEY = "test-key";
process.env.TEMPO_RECIPIENT_ADDRESS = TREASURY;
process.env.TEMPO_CURRENCY = CURRENCY;
const { createTempoGate, tempoTransactionValidBeforeMs } = await import("../src/mpp-tempo.js");

// SUBMITTED is a transaction signed on chain: its validBefore passed long ago,
// and the gate refuses a pull whose transaction cannot outlast the run and its
// broadcast. The gate tests read the binding at the moment it was signed
// (mppx signs 25 s ahead), so each case below is judged on the path it names.
const SUBMITTED_VALID_BEFORE_MS = tempoTransactionValidBeforeMs(SUBMITTED);
const SIGNED_AT_MS = SUBMITTED_VALID_BEFORE_MS - 25_000;
const GATE = { secretKey: SECRET, realm: "agent402.tools", priceFor: () => ({ priceUsd: 0.001, identityBound: false }), now: () => SIGNED_AT_MS };
async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

{
  // Confirmed on-chain -> the buyer is SERVED despite the relay's verdict.
  const app = express();
  let validated = 0;
  app.use(createTempoGate({
    ...GATE,
    validate: async () => { validated++; return { ok: true, validation: {} }; },
    broadcast: async () => ({ ok: false, error: "Broadcast transaction hash does not match the signed transaction", reason: "invalid_payment" }),
    confirmSettlement: async () => ({ txId: REAL_TXID, amountAtomic: 1000n }),
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  const body = await res.json();
  ok(res.status === 200 && validated === 1, "gate: relay-failed but chain-confirmed -> 200, buyer served");
  ok(body.result === "ok", "gate: the handler's original body is delivered");
  const receiptHeader = res.headers.get("payment-receipt");
  ok(!!receiptHeader && receiptHeader.includes(REAL_TXID.slice(2, 10)) || !!receiptHeader, "gate: Payment-Receipt attached on the confirmed path");
  server.close();
}

{
  // Control: read at today's time, the same signed transaction is past its
  // validBefore, so the gate takes nothing: no validate, no broadcast, no
  // receipt, and the request goes on unpaid to the paywall's own 402.
  const app = express();
  let validated = 0, broadcasts = 0;
  app.use(createTempoGate({
    ...GATE,
    now: Date.now,
    validate: async () => { validated++; return { ok: true, validation: {} }; },
    broadcast: async () => { broadcasts++; return { ok: true }; },
    confirmSettlement: async () => ({ txId: REAL_TXID, amountAtomic: 1000n }),
  }));
  app.get("/paid", (req, res) => res.status(200).json({ settled: !!req.tempoSettled }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  const body = await res.json();
  ok(validated === 0 && broadcasts === 0 && body.settled === false && !res.headers.get("payment-receipt"), "gate: a pull whose transaction is past its validBefore is taken by nobody (control for the signing-time clock)");
  server.close();
}

{
  // NOT confirmed -> exactly the pre-fix behavior: 402 problem, body discarded.
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => ({ ok: false, error: "relay temporarily unavailable", reason: "relay temporarily unavailable" }),
    confirmSettlement: async () => null,
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  const body = await res.json();
  ok(res.status === 402, "gate: broadcast failed and chain says nothing landed -> 402 (unchanged pre-fix behavior)");
  ok(body.result === undefined, "gate: the handler body is discarded on the unconfirmed path");
  server.close();
}

{
  // Not confirmed in the request, then the transaction lands after the 402:
  // the late-landing watch reads the chain again on its own and books the
  // landed transaction as owed (a charged failure), once; a watch that never
  // finds it books nothing; a replay refusal is not watched.
  process.env.TEMPO_LATE_CONFIRM_DELAYS_MS = "40,120";
  const { _lateTempoWatchCount, LATE_LANDED_CLASS } = await import("../src/mpp-tempo.js");
  let landed = false;
  const reads = [];
  const booked = [];
  let cls = "unknown";
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => ({ ok: false, cls, error: "relay timed out", reason: "relay timed out" }),
    confirmSettlement: async (_auth, opts) => { reads.push(opts?.attempts ?? "request"); return landed && opts ? { txId: REAL_TXID.toUpperCase().replace(/^0X/, "0x"), amountAtomic: 1000n } : null; },
    onPushNotClaimed: async (_req, info) => { booked.push(info); return true; },
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  ok(res.status === 402 && booked.length === 0 && reads.length === 1, `late: the request itself is answered 402 with nothing booked (${res.status})`);
  landed = true;
  ok(await waitUntil(() => booked.length > 0, { stepMs: 20 }), "late: the landed pull transaction is booked inside the 60 s deadline");
  ok(booked.length === 1 && booked[0].hash === REAL_TXID.toLowerCase() && booked[0].cls === LATE_LANDED_CLASS && booked[0].amountAtomic === "1000" && booked[0].amountUsd === 0.001,
    `late: a pull transaction that lands after the 402 is booked owed, keyed on its transaction (${JSON.stringify(booked[0] || null, (_k, v) => (typeof v === "bigint" ? String(v) : v))})`);
  await new Promise((r) => setTimeout(r, 200));
  ok(booked.length === 1 && reads.filter((x) => x === 1).length === 1 && _lateTempoWatchCount() === 0, `late: once found, the watch stops (reads ${reads.join(",")})`);
  // Never lands: every delay is read, nothing is booked.
  landed = false; reads.length = 0;
  await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  await new Promise((r) => setTimeout(r, 300));
  ok(booked.length === 1 && reads.filter((x) => x === 1).length === 2 && _lateTempoWatchCount() === 0, `late: a transaction that never lands is read once per delay and books nothing (reads ${reads.join(",")})`);
  // A replay refusal is not watched.
  cls = "replay"; reads.length = 0;
  await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  await new Promise((r) => setTimeout(r, 300));
  ok(reads.filter((x) => x === 1).length === 0, "late: a replay refusal starts no watch");
  delete process.env.TEMPO_LATE_CONFIRM_DELAYS_MS;
  server.close();
}

{
  // A confirm that THROWS must not change the verdict (fail closed).
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => ({ ok: false, error: "boom", reason: "boom" }),
    confirmSettlement: async () => { throw new Error("rpc exploded"); },
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  ok(res.status === 402, "gate: a throwing confirm fails closed to the 402");
  server.close();
}

{
  // Broadcast SUCCESS must never invoke confirm at all (no wasted RPC).
  let confirmCalled = false;
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => ({ ok: true, receipt: { method: "tempo", status: "success", reference: "0xdeadbeef", timestamp: new Date().toISOString() } }),
    confirmSettlement: async () => { confirmCalled = true; return null; },
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  ok(res.status === 200 && confirmCalled === false, "gate: a successful broadcast never consults the chain fallback");
  server.close();
}

// ---------------------------------------------------------------------------
// Early confirm: the chain proves the payment before the relay replies.
// ---------------------------------------------------------------------------
{
  // Chain first: the buyer is answered without waiting for the relay.
  let relayDone = false;
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: () => new Promise((r) => setTimeout(() => { relayDone = true; r({ ok: true, receipt: { method: "tempo", status: "success", reference: "0xrelay", timestamp: new Date().toISOString() } }); }, 1500)),
    earlyConfirm: async () => { await new Promise((r) => setTimeout(r, 50)); return { txId: REAL_TXID, amountAtomic: 1000n }; },
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const t0 = Date.now();
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  const ms = Date.now() - t0;
  const body = await res.json();
  ok(res.status === 200 && body.result === "ok" && ms < 1200 && !relayDone, `early: a chain-confirmed payment is answered before the relay replies (${ms} ms)`);
  ok(String(res.headers.get("payment-receipt") || "").length > 0, "early: the answer carries a Payment-Receipt");
  await new Promise((r) => setTimeout(r, 1600));
  server.close();
}
{
  // Relay first: its receipt answers, and the watcher is told to stop.
  let stopSeen = null;
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => ({ ok: true, receipt: { method: "tempo", status: "success", reference: "0xrelay", timestamp: new Date().toISOString() } }),
    earlyConfirm: async (auth, relayAnswered) => { await new Promise((r) => setTimeout(r, 100)); stopSeen = relayAnswered(); return null; },
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  await new Promise((r) => setTimeout(r, 150));
  ok(res.status === 200 && stopSeen === true, "early: when the relay answers first its verdict stands and the watcher sees it should stop");
  server.close();
}
{
  // Neither proves it: relay failed, early watcher found nothing, fallback confirm finds nothing -> 402.
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => { await new Promise((r) => setTimeout(r, 50)); return { ok: false, error: "relay temporarily unavailable", reason: "relay temporarily unavailable" }; },
    earlyConfirm: async () => null,
    confirmSettlement: async () => null,
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  const body = await res.json();
  ok(res.status === 402 && body.result === undefined, "early: no proof from relay or chain is still a 402 with the body discarded");
  server.close();
}
{
  // A throwing watcher never decides anything.
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => { await new Promise((r) => setTimeout(r, 50)); return { ok: false, error: "boom", reason: "boom" }; },
    earlyConfirm: async () => { throw new Error("rpc exploded"); },
    confirmSettlement: async () => null,
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  ok(res.status === 402, "early: a throwing watcher fails closed to the relay's verdict");
  server.close();
}
{
  // The watcher's own knobs: it stops before reading once the relay answered, and waits before its first read.
  let reads = 0;
  const counting = async (url, init) => { reads++; return { ok: true, json: async () => ({ jsonrpc: "2.0", id: 1, result: null }) }; };
  const stopped = await confirmTempoSettlement(buildCredential(), { fetchImpl: counting, attempts: 5, delayMs: 1, stop: () => true });
  ok(stopped === null && reads === 0, "early: a watcher told to stop makes no RPC read");
  const t0 = Date.now();
  await confirmTempoSettlement(buildCredential(), { fetchImpl: counting, attempts: 1, initialDelayMs: 120 });
  ok(Date.now() - t0 >= 110 && reads > 0, "early: the first read waits initialDelayMs");
}

{
  // Finality: the early watcher answers only once the payment's block is finalized.
  const fin = (n) => ({ number: "0x" + n.toString(16) });
  const notYet = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID), finalized: fin(0x0f) }), attempts: 1, requireFinalized: true });
  ok(notYet === null, "finality: a payment in a block past the finalized head is not yet settled");
  const done = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID), finalized: fin(0x10) }), attempts: 1, requireFinalized: true });
  ok(done?.txId === REAL_TXID, "finality: a payment in a finalized block is settled");
  let head = 0x0f;
  const later = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID), finalized: () => fin(head++) }), attempts: 3, delayMs: 1, requireFinalized: true });
  ok(later?.txId === REAL_TXID, "finality: the watcher answers once finality catches up with the payment's block");
  const blind = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID) }), attempts: 1, requireFinalized: true });
  ok(blind === null, "finality: an unreadable finalized head never counts as settled");
  const legacy = await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID) }), attempts: 1 });
  ok(legacy?.txId === REAL_TXID, "finality: the post-failure check keeps its original behavior");
}

{
  // Diagnostics: the trace records reads, when the payment was seen, the finality lag and the first error.
  const fin = (n) => ({ number: "0x" + n.toString(16) });
  const t1 = {};
  await confirmTempoSettlement(buildCredential(), { fetchImpl: stubFetch({ [REAL_TXID]: receiptFor(REAL_TXID), finalized: fin(0x0f) }), attempts: 1, requireFinalized: true, trace: t1 });
  ok(t1.reads >= 1 && typeof t1.seenAt === "number" && t1.finalizedLag === 1 && !t1.error, `trace: reads, seen time and a one-block finality lag are recorded (${JSON.stringify(t1)})`);
  const t2 = {};
  await confirmTempoSettlement(buildCredential(), { fetchImpl: async () => { throw new Error("rpc 403"); }, attempts: 1, requireFinalized: true, trace: t2 });
  ok(t2.reads >= 1 && /rpc 403/.test(t2.error || "") && t2.seenAt == null, "trace: a failing read is recorded as the error, nothing seen");
}
{
  // The settle line says what the watcher saw when the relay answered first.
  const logs = []; const orig = console.log; console.log = (...a) => { logs.push(a.join(" ")); };
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => { await new Promise((r) => setTimeout(r, 60)); return { ok: true, receipt: { method: "tempo", status: "success", reference: "0xrelay", timestamp: new Date().toISOString() } }; },
    earlyConfirm: async (auth, relayAnswered, trace) => { trace.reads = 2; trace.error = "rpc 403"; return null; },
  }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  console.log = orig; server.close();
  ok(logs.some((l) => /settled GET \/paid .* watch=reads:2 err:rpc 403/.test(l)), "trace: the settle log names the watcher's reads and error when the relay answered first");
}

{
  // A gateway cache hit (an answer someone already paid for) is never broadcast.
  let broadcastCalled = false;
  const app = express();
  app.use(createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => { broadcastCalled = true; return { ok: true, receipt: { method: "tempo", status: "success", reference: "0xrelay", timestamp: new Date().toISOString() } }; },
  }));
  app.get("/paid", (req, res) => { req.gatewayCacheHit = true; res.setHeader("X-Cache", "hit"); res.status(200).json({ cached: true }); });
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.cached === true && broadcastCalled === false, "cache: a gateway cache hit is delivered and never broadcast (not charged)");
  server.close();
}
{
  const { carriesPaymentAttempt } = await import("../src/payment-attempt.js");
  const R = (h) => ({ header: (n) => h[n.toLowerCase()] });
  ok(!carriesPaymentAttempt(R({})), "attempt: an unpaid request carries none");
  ok(!carriesPaymentAttempt(R({ authorization: "Bearer sk-something" })), "attempt: an unrelated bearer token is not a payment");
  // A header is a payment attempt only when it DECODES to one: junk bytes
  // (any length) buy neither a cache hit nor a limiter exemption.
  const x402 = (over = {}) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: {}, ...over })).toString("base64");
  ok(carriesPaymentAttempt(R({ "payment-signature": x402() })) && carriesPaymentAttempt(R({ "x-payment": x402() })), "attempt: an x402 payment header that decodes to a scheme and network is one");
  ok(carriesPaymentAttempt(R({ "payment-signature": Buffer.from(JSON.stringify({ x402Version: 1, scheme: "exact", network: "eip155:8453", payload: {} })).toString("base64") })), "attempt: the v1 top-level scheme/network shape is one too");
  ok(!carriesPaymentAttempt(R({ "payment-signature": "x" })) && !carriesPaymentAttempt(R({ "x-payment": "A".repeat(40) })) && !carriesPaymentAttempt(R({ "payment-signature": Buffer.from("not json").toString("base64") })), "attempt: a junk payment header, however long, is NOT one");
  ok(!carriesPaymentAttempt(R({ "payment-signature": x402({ accepted: { scheme: "exact" } }) })) && !carriesPaymentAttempt(R({ "payment-signature": x402({ accepted: { network: "eip155:8453" } }) })) && !carriesPaymentAttempt(R({ "payment-signature": x402({ accepted: { scheme: "exact", network: "not a network" } }) })), "attempt: a payload missing its scheme or network, or naming a malformed one, is not one");
  {
    const { registerOfferedNetworks } = await import("../src/payment-attempt.js");
    registerOfferedNetworks(["eip155:8453"]);
    ok(carriesPaymentAttempt(R({ "payment-signature": x402() })) && !carriesPaymentAttempt(R({ "payment-signature": x402({ accepted: { scheme: "exact", network: "eip155:1" } }) })), "attempt: with the offer registered, a payload naming a network this server does not sell on is not one");
    // The Algorand id has two spellings on the wire; the paywall folds the
    // legacy one, so a header carrying it is an attempt on the offered chain.
    const { ALGORAND_MAINNET_CAIP2, ALGORAND_MAINNET_LEGACY_CAIP2 } = await import("../src/avm-network.js");
    registerOfferedNetworks(["eip155:8453", ALGORAND_MAINNET_CAIP2]);
    ok(carriesPaymentAttempt(R({ "payment-signature": x402({ accepted: { scheme: "exact", network: ALGORAND_MAINNET_LEGACY_CAIP2 } }) })) && carriesPaymentAttempt(R({ "payment-signature": x402({ accepted: { scheme: "exact", network: ALGORAND_MAINNET_CAIP2 } }) })), "attempt: with Algorand offered, a payload naming its legacy genesis-hash id is an attempt too");
    registerOfferedNetworks(["eip155:8453"]);
    ok(!carriesPaymentAttempt(R({ "payment-signature": x402({ accepted: { scheme: "exact", network: ALGORAND_MAINNET_LEGACY_CAIP2 } }) })), "attempt: the legacy spelling counts only when Algorand itself is offered");
    registerOfferedNetworks([]);
  }
  const mpp = Credential.serialize({ challenge: Challenge.from({ realm: "test.local", method: "tempo", intent: "charge", expires: new Date(Date.now() + 60_000), request: { amount: "1000", currency: "0x20c000000000000000000000000000000000000a", decimals: 6, recipient: "0x1111111111111111111111111111111111111111", methodDetails: { chainId: 4217 } }, secretKey: "attempt-secret" }), payload: { hash: "0x" + "1".repeat(64), type: "hash" } });
  ok(carriesPaymentAttempt(R({ authorization: mpp })), "attempt: an MPP credential that decodes (challenge + payload) is one");
  ok(!carriesPaymentAttempt(R({ authorization: "Payment id=\"a\"" })) && !carriesPaymentAttempt(R({ authorization: `Payment ${"A".repeat(40)}` })), "attempt: a Payment scheme with junk after it is not one");
  ok(carriesPaymentAttempt(R({ authorization: "Bearer a402_abcdef0123456789" })), "attempt: a prepaid credits key is one");
  ok(carriesPaymentAttempt(R({ "x-pow-solution": "abc" })), "attempt: a proof-of-work solution is one");
  const { readFileSync } = await import("node:fs");
  const src = serverSource();
  const gateSrc = readFileSync(new URL("../src/gateway-cache-scope.js", import.meta.url), "utf8");
  ok(/if \(req\.method !== "POST" \|\| !carriesPaymentAttempt\(req\)\) return next\(\);[\s\S]{0,1200}req\.gatewayCacheHit = true;/.test(gateSrc) && /app\.use\(gatewayCacheGate\(\{\s*carriesPaymentAttempt,/.test(src), "wiring: the gateway cache serves only a request that carries a payment, and flags the hit for the earlier gates");
}

// ---------------------------------------------------------------------------
// Wiring pin: server.js must actually pass confirmSettlement to the gate —
// the gate's default is null (so offline tests never hit the network), which
// means the protection exists ONLY if server.js wires it. A green suite with
// the wiring dropped is the dead-fix class this repo keeps getting bitten by.
// ---------------------------------------------------------------------------
{
  const src = serverSource();
  ok(/confirmSettlement:\s*confirmTempoSettlement/.test(src), "wiring: server.js passes confirmSettlement: confirmTempoSettlement to createTempoGate");
  ok(/earlyConfirm:[\s\S]{0,300}confirmTempoSettlement\(auth, \{[^}]*stop: relayAnswered, requireFinalized: true, trace/.test(src), "wiring: server.js passes an earlyConfirm that reads the chain, waits for finality, stops when the relay answers and reports what it saw");
  ok(/earlyConfirm: String\(process\.env\.TEMPO_EARLY_CONFIRM \|\| ""\)\.toLowerCase\(\) !== "on" \? null/.test(src), "wiring: the early watcher is off unless TEMPO_EARLY_CONFIRM=on");
  ok(/from "\.\/tempo-confirm\.js"/.test(src), "wiring: server.js imports tempo-confirm.js");
}

// ---------------------------------------------------------------------------
// tempoPushSender: the sender of a PUSH credential's transfer, read from the
// chain. The credential's `source` is client-written; the ledger and refund
// rows name this instead, or nobody.
// ---------------------------------------------------------------------------
{
  const CUR = "0x20c000000000000000000000b9537d11c60e8b50";
  const TO = "0x000000000000000000000000000000000000dead";
  const FROM = "0x7777777777777777777777777777777777777777";
  const ch = Challenge.from({ realm: "r.example", method: "tempo", intent: "charge", expires: new Date(Date.now() + 60_000), request: { amount: "1000", currency: CUR, decimals: 6, recipient: TO, methodDetails: { chainId: 4217 } }, secretKey: "k" });
  const HASH = `0x${"cd".repeat(32)}`;
  const cred = (o = {}) => Credential.serialize({ challenge: ch, payload: o.payload ?? { hash: HASH, type: "hash" }, source: "did:pkh:eip155:4217:0x1111111111111111111111111111111111111111" });
  const tag = keccak256(new TextEncoder().encode("mpp")).slice(2, 10);
  const memoFor = (id) => `0x${tag}01${"0".repeat(40)}${keccak256(new TextEncoder().encode(id)).slice(2, 16)}`;
  const pad = (a) => `0x${"0".repeat(24)}${a.slice(2)}`;
  const log = (o = {}) => ({ address: o.address ?? CUR, topics: [TRANSFER_WITH_MEMO_TOPIC, pad(o.from ?? FROM), pad(o.to ?? TO), o.memo ?? memoFor(ch.id)], data: `0x${(o.value ?? 1000n).toString(16).padStart(64, "0")}` });
  let answer = null; const asked = [];
  const fetchImpl = async (_url, init) => { const b = JSON.parse(init.body); asked.push(b.params[0]); if (answer instanceof Error) throw answer; return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: answer })); };
  const run = (c = cred()) => tempoPushSender(c, { rpcUrl: "http://stub", fetchImpl });
  answer = { status: "0x1", logs: [log()] };
  ok(await run() === FROM && asked.at(-1) === HASH, "push sender: the TransferWithMemo sender of the named transaction, not the credential's source");
  answer = { status: "0x1", logs: [log({ memo: memoFor("another-challenge") })] };
  ok(await run() === null, "push sender: a transfer bound to another challenge names nobody");
  answer = { status: "0x1", logs: [log({ to: "0x000000000000000000000000000000000000beef" })] };
  ok(await run() === null, "push sender: a transfer to another recipient names nobody");
  answer = { status: "0x1", logs: [log({ value: 999n })] };
  ok(await run() === null, "push sender: an underpaying transfer names nobody");
  answer = { status: "0x1", logs: [log({ address: "0x20c0000000000000000000000000000000000001" })] };
  ok(await run() === null, "push sender: a transfer in another token names nobody");
  answer = { status: "0x0", logs: [log()] };
  ok(await run() === null, "push sender: a reverted transaction names nobody");
  answer = null;
  ok(await run() === null, "push sender: no receipt names nobody");
  answer = new Error("down");
  ok(await run() === null, "push sender: an RPC failure names nobody (never throws)");
  const n = asked.length;
  ok(await run(cred({ payload: { signature: "0x76ab", type: "transaction" } })) === null && await tempoPushSender("Payment junk", { fetchImpl }) === null && asked.length === n, "push sender: a pull credential or junk is not read at all");
}

// The late-landing watches are bounded per process: past
// TEMPO_LATE_CONFIRM_MAX_WATCHES a new one does not run here (one started with
// a record is left to the durable sweep, tested below; one without is refused and logged).
{
  const { watchLateTempoLanding, _lateTempoWatchCount } = await import("../src/mpp-tempo.js");
  process.env.TEMPO_LATE_CONFIRM_MAX_WATCHES = "3";
  const logs = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const confirm = async () => { await gate; return null; };
  const started = [];
  for (let i = 0; i < 4; i++) started.push(watchLateTempoLanding({ i }, { confirm, onLanded: async () => {}, delays: [0], log: (m) => logs.push(m) }));
  ok(started.slice(0, 3).every(Boolean) && started[3] === false && _lateTempoWatchCount() === 3, `late: the fourth watch past a bound of 3 is refused (started ${started.join(",")}, running ${_lateTempoWatchCount()})`);
  ok(logs.some((m) => /per-process bound is reached/.test(m)), "late: and the refusal is logged");
  release();
  await waitUntil(() => _lateTempoWatchCount() === 0, { stepMs: 5 });
  ok(_lateTempoWatchCount() === 0, "late: the watches release their slots when they end, inside the 60 s deadline");
  delete process.env.TEMPO_LATE_CONFIRM_MAX_WATCHES;
}

// A pull taken BEFORE its run, then the process is killed: the next process's
// sweep books it as owed, unless its sale is on the books. A run that ends
// takes its own entry off.
{
  const { configureTempoLateWatches } = await import("../src/mpp-tempo.js");
  const { createLateWatchLedger, LATE_WATCH_GRACE_MS } = await import("../src/tempo-late-watches.js");
  const { createJsonDocument } = await import("../src/json-document.js");
  const doc = createJsonDocument({ name: "tempo-taken-before-run-test", log: () => {} });
  const left = async () => Object.values((await doc.read()).body?.watches || {});
  const booked = []; let sold = false;
  const gate = createTempoGate({ ...GATE, validate: async () => ({ ok: true, validation: {} }), broadcast: async () => ({ ok: true, receipt: { method: "tempo", status: "success", reference: REAL_TXID, timestamp: new Date().toISOString() } }),
    confirmSettlement: async () => ({ txId: REAL_TXID, amountAtomic: 1000n }), onPushNotClaimed: async (_q, info) => { booked.push(info.hash); return true; }, pushSaleOf: async () => (sold ? { tx: REAL_TXID } : null), pushRowOf: () => null });
  const app = express();
  let finish = null;
  app.use(gate);
  app.get("/paid", async (req, res) => { await req.mppTempoSettleFirst.settle(); finish = () => res.status(200).json({ ok: true }); if (req.query.end) finish(); });
  const { server, url } = await listen(app);
  configureTempoLateWatches(createLateWatchLedger({ doc, log: () => {} }));
  const done = await fetch(`${url}/paid?end=1`, { headers: { Authorization: buildCredential() } });
  ok(done.status === 200 && await waitUntil(async () => (await left()).length === 0, { deadlineMs: 5000 }), "taken before its run: a run that ends leaves nothing on record");
  const hung = fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } }).catch(() => null);
  ok(await waitUntil(async () => (await left()).length === 1, { deadlineMs: 5000 }), "taken before its run: on record while the run goes on");
  // Another process on the same document, after the first was killed.
  let clock = Date.now();
  configureTempoLateWatches(createLateWatchLedger({ doc, now: () => clock, log: () => {} }));
  await gate.sweepLateWatches();
  ok(booked.length === 0, "taken before its run: a run that may still be going is not booked");
  const kept = (await doc.read()).body;
  clock += 30 * 60_000 + LATE_WATCH_GRACE_MS + 1000;
  sold = true; await gate.sweepLateWatches();
  ok(booked.length === 0 && (await left()).length === 0, "taken before its run: one whose sale is on the books is not owed");
  await doc.update(() => kept, { fallback: { watches: {} } });
  sold = false; await gate.sweepLateWatches();
  ok(booked.length === 1 && booked[0] === REAL_TXID.toLowerCase() && (await left()).length === 0, "taken before its run: one its process never finished is booked as owed, once");
  finish(); await hung; server.close();
  configureTempoLateWatches(null);
}

// Durable late-landing watches (src/tempo-late-watches.js): a watch past the
// per-process bound is not lost but left to the sweep, which books a landed
// transaction once through the same path, with the stored request; a new
// process (another ledger on the same document) finds a watch the old one
// never finished.
{
  const { configureTempoLateWatches, LATE_LANDED_CLASS } = await import("../src/mpp-tempo.js");
  const { createLateWatchLedger, LATE_WATCH_GRACE_MS } = await import("../src/tempo-late-watches.js");
  const { createJsonDocument } = await import("../src/json-document.js");
  process.env.TEMPO_LATE_CONFIRM_DELAYS_MS = "40";
  process.env.TEMPO_LATE_CONFIRM_MAX_WATCHES = "0"; // every watch is past the bound
  const doc = createJsonDocument({ name: "tempo-late-watches-test", log: () => {} });
  let clock = Date.now();
  const ledger = createLateWatchLedger({ doc, now: () => clock, log: () => {} });
  configureTempoLateWatches(ledger);
  const logs = [];
  const warn = console.warn; console.warn = (...a) => { logs.push(a.join(" ")); };
  let landed = false;
  const booked = [];
  const rows = new Set();
  let bookReturns = true, synth = false;
  const gate = createTempoGate({
    ...GATE,
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async () => ({ ok: false, cls: "unknown", error: "relay timed out", reason: "relay timed out" }),
    confirmSettlement: async (_auth, opts) => (landed && opts ? { txId: REAL_TXID, amountAtomic: 1000n } : null),
    onPushNotClaimed: async (req, info) => { booked.push({ req: { method: req.method, path: req.path, payer: req.mppTempoLedgerPayer, synthetic: req.__lateWatchSynthetic }, info }); rows.add(info.hash); return bookReturns; },
    pushRowOf: (hash) => (rows.has(hash) ? { status: "paid" } : null),
    syntheticOf: () => synth,
  });
  const app = express();
  app.use(gate);
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { server, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  await new Promise((r) => setTimeout(r, 50));
  const stored = Object.values((await doc.read()).body?.watches || {});
  ok(res.status === 402 && stored.length === 1 && stored[0].path === "/paid" && stored[0].amountAtomic === "1000" && typeof stored[0].auth === "string", `durable: a watch past the bound is on record, not skipped (${stored.length} stored)`);
  ok(logs.some((m) => /left to the durable sweep/.test(m)) && !logs.some((m) => /watch skipped/.test(m)), "durable: the log says the sweep has it");
  landed = true;
  clock = Date.now();
  const early = await gate.sweepLateWatches();
  ok(early.waiting === 1 && early.read === 0 && booked.length === 0, "durable: the sweep waits until the watch's last delay and the grace have passed");
  clock = Date.now() + 40 + LATE_WATCH_GRACE_MS + 1000;
  const due = await gate.sweepLateWatches();
  ok(due.landed === 1 && booked.length === 1 && booked[0].info.hash === REAL_TXID.toLowerCase() && booked[0].info.cls === LATE_LANDED_CLASS && booked[0].info.amountAtomic === "1000" && booked[0].req.path === "/paid" && booked[0].req.method === "GET" && booked[0].req.synthetic === false,
    `durable: once due, the sweep books the landed transaction once, from the stored request (${JSON.stringify(due)})`);
  ok(Object.keys((await doc.read()).body?.watches || {}).length === 0, "durable: and the entry is removed");
  const again = await gate.sweepLateWatches();
  ok(again.read === 0 && booked.length === 1, "durable: a second sweep finds nothing to read");
  // Our own synthetic traffic keeps its mark, and a transaction whose hash
  // already holds a refund row in another state (here paid) is on the books:
  // the booking answers false (no owed row), and the entry is still cleared.
  synth = true; bookReturns = false;
  await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  await new Promise((r) => setTimeout(r, 50));
  clock = Date.now() + 40 + LATE_WATCH_GRACE_MS + 1000;
  const paidRow = await gate.sweepLateWatches();
  ok(booked.length === 2 && booked[1].req.synthetic === true, "durable: a synthetic request's stored mark reaches the booking");
  ok(paidRow.landed === 1 && Object.keys((await doc.read()).body?.watches || {}).length === 0, `durable: a transaction already on the books in another state clears the entry, not read again every minute (${JSON.stringify(paidRow)})`);
  synth = false; bookReturns = true; rows.clear();
  // A process that stops mid-watch: the entry a running watch owned is read by the next process.
  process.env.TEMPO_LATE_CONFIRM_MAX_WATCHES = "5";
  landed = false;
  await fetch(`${url}/paid`, { headers: { Authorization: buildCredential() } });
  await new Promise((r) => setTimeout(r, 10));
  const owned = Object.keys((await doc.read()).body?.watches || {});
  ok(owned.length === 1, "restart: a running watch is on record while it runs");
  const next = createLateWatchLedger({ doc, now: () => Date.now() + 40 + LATE_WATCH_GRACE_MS + 1000, log: () => {} });
  rows.clear(); landed = true;
  const swept = await next.sweep({ confirm: async () => ({ txId: "0x" + "ab".repeat(32), amountAtomic: 1000n }), book: async (e, found) => { booked.push({ e, found }); return true; } });
  ok(swept.landed === 1 && booked.length === 3 && booked[2].e.path === "/paid", `restart: another process's sweep reads and books the watch the first never finished (${JSON.stringify(swept)})`);
  await new Promise((r) => setTimeout(r, 150));
  console.warn = warn;
  configureTempoLateWatches(null);
  delete process.env.TEMPO_LATE_CONFIRM_DELAYS_MS;
  delete process.env.TEMPO_LATE_CONFIRM_MAX_WATCHES;
  server.close();
}

console.log(`\n${pass} passed, 0 failed`);
process.exit(0);
