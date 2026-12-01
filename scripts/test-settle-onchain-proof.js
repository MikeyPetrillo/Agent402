#!/usr/bin/env node
// A facilitator that broadcasts a transferWithAuthorization and then answers
// the same /settle "authorization nonce already submitted; transaction already
// on-chain" leaves a buyer who paid holding a 402. src/settle-onchain-proof.js
// recovers that settlement, and only when the chain proves the transfer is
// THIS request's: the AuthorizationUsed(payer, nonce) log on the asset, in a
// successful transaction that moved at least the price from the payer to our
// payTo, mined no earlier than this request's payment was first seen, not a
// recorded sale, with this request holding the authorization's claim and
// claiming the tx (src/settlement-claims.js). The same words come back for a
// REPLAY of a payload that already settled; that must never be served twice.
//
// Boots PAID servers against a stub facilitator and a stub RPC and sends real
// paid requests through the middleware:
//   proof found                          -> 200 + PAYMENT-RESPONSE naming the tx
//   the same, thrown as a non-2xx        -> 200
//   log indexed only on a later poll     -> 200
//   nonce spent paying someone else      -> 402
//   short transfer / reverted / RPC down -> 402
//   any other settle error               -> 402, the chain is never read
//   tx mined before the request arrived  -> 402
//   a replay of a payload that settled   -> refused before the facilitator
//   two concurrent replays               -> at most one 200
//   a replay racing an original settle   -> only the original answers
//   a tx already in the sales ledger     -> 402 (fresh boot: no claims held)
// With REDIS_URL set (CI's redis step) the concurrent cases also run across
// TWO servers sharing that Redis; under CI a missing REDIS_URL is a failure.
//
//   node scripts/test-settle-onchain-proof.js
//   REDIS_URL=redis://127.0.0.1:6379 node scripts/test-settle-onchain-proof.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";

const REDIS_URL = (process.env.REDIS_URL || "").trim();
const PAY_TO = "0x000000000000000000000000000000000000dEaD";
const OTHER = "0x00000000000000000000000000000000000000ee";
const AUTH_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ON_CHAIN = "authorization nonce already submitted; transaction already on-chain";
const DIR = mkdtempSync(join(tmpdir(), "a402-onchain-"));
const LEDGER = join(DIR, "sales.db");

let pass = 0, facilitator = null;
const procs = new Map(); // name -> booted server
// Every boot's output, the stopped ones' included (a restart is a new boot).
const boots = [];
const serverLog = () => boots.flatMap(({ name, srv }) => srv.log().split("\n").filter((l) => l.trim()).map((l) => `[${name}] ${l.slice(0, 400)}`)).slice(-120);
const cleanup = () => { for (const p of procs.values()) p.child.kill("SIGKILL"); facilitator?.close(); try { rmSync(DIR, { recursive: true, force: true }); } catch { /* */ } };
const fail = (m) => { console.error(`FAIL - ${m}`); for (const l of serverLog().slice(-30)) console.error("  server:", l); cleanup(); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const topic = (a) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();
const word = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const txOf = (nonce) => "0x" + createHash("sha256").update(String(nonce)).digest("hex");

if (process.env.CI && !REDIS_URL) fail("CI must run this with REDIS_URL (the cross-replica half is not optional there)");

// --- The claim layer on its own ------------------------------------------
// The server's replay guard (src/replay-guard.js) refuses most replays before
// the paywall, so a booted server cannot show what the settlement claims do
// by themselves. Here the claim hooks and the recovery decision run against
// a fake resource server: each "request" is its own req object, as two
// requests (or two replicas) would be. With REDIS_URL set the claims go
// through Redis, and the local state is dropped between requests so only the
// shared store can answer.
{
  const claims = await import("../src/settlement-claims.js");
  const { recoverAlreadyOnChain } = await import("../src/settle-onchain-proof.js");
  const hooks = { beforeVerify: [], beforeSettle: [], afterSettle: [], settleFailure: [] };
  const fake = {
    onBeforeVerify: (f) => hooks.beforeVerify.push(f), onBeforeSettle: (f) => hooks.beforeSettle.push(f),
    onAfterSettle: (f) => hooks.afterSettle.push(f), onSettleFailure: (f) => hooks.settleFailure.push(f),
  };
  // The earlier build's claim name is read and written until
  // LEGACY_CLAIM_ENDS; the hook reads this clock for it.
  const ENDS = Date.parse(claims.LEGACY_CLAIM_ENDS);
  let hookClock = ENDS - 1;
  claims.registerSettlementClaimHooks(fake, { now: () => hookClock });
  claims.registerSettlementClaimRelease(fake);
  const NET = "eip155:8453";
  const ctxFor = (nonce, req = {}) => ({
    transportContext: { request: { adapter: { req } } },
    requirements: { network: NET, scheme: "exact" },
    paymentPayload: { payload: { authorization: { nonce, from: "0x" + "a1".repeat(20) } } },
  });
  const otherReplica = () => { if (REDIS_URL) claims.__resetSettlementClaims(); };
  const run = async (list, ctx) => { let out; for (const f of list) { const r = await f(ctx); if (r !== undefined) out = r; } return out; };
  const uniq = () => word(Date.now() * 1000 + Math.floor(Math.random() * 1000));
  const provedTx = (tx) => async () => ({ proven: true, transaction: tx, payer: "0x" + "a1".repeat(20) });
  const unsold = async () => null;
  // Transactions unique to this run: a claim lives in the shared Redis for
  // 30 days, so a fixed hash claimed by an earlier run (one that stopped
  // before its cleanup, or another suite on the same Redis) would already be
  // held here.
  const RUN = Math.random().toString(16).slice(2, 10).padEnd(8, "0");
  const runTx = (b) => "0x" + RUN + b.repeat(28);

  // A second request with the same authorization is refused before settle.
  let nonce = uniq();
  const a = ctxFor(nonce), b = ctxFor(nonce);
  await run(hooks.beforeVerify, a); await run(hooks.beforeVerify, b);
  ok((await run(hooks.beforeSettle, a)) === undefined, "claims: the first request to reach settle proceeds");
  otherReplica();
  const refusal = await run(hooks.beforeSettle, b);
  ok(refusal?.abort === true && refusal.reason === claims.DUPLICATE_AUTHORIZATION, `claims: a second request with the same authorization is aborted before the facilitator (${refusal?.reason})`);
  // ...and cannot recover the original's transaction either.
  otherReplica();
  let rb = await recoverAlreadyOnChain(b, { prove: provedTx(runTx("c1")), saleByTx: unsold });
  ok(!rb.recovered && /another request owns this authorization/.test(rb.reason), `claims: the replay's recovery is refused (${rb.reason})`);
  // Another wallet's authorization with the same nonce is a different payment:
  // its recovery claims its own signer-keyed name, not the first wallet's.
  {
    const other = { ...ctxFor(nonce), paymentPayload: { payload: { authorization: { nonce, from: "0x" + "b2".repeat(20) } } } };
    await run(hooks.beforeVerify, other);
    otherReplica();
    const ro = await recoverAlreadyOnChain(other, { prove: provedTx(runTx("c9")), saleByTx: unsold });
    ok(!/another request owns this authorization/.test(ro.reason || ""), `claims: another wallet's same nonce is not refused as the first wallet's (${ro.reason || "recovered"})`);
  }
  // The original settles normally; a later replay still cannot recover.
  await run(hooks.afterSettle, { ...a, result: { success: true, transaction: runTx("c1"), network: NET } });
  otherReplica();
  const c = ctxFor(nonce);
  await run(hooks.beforeVerify, c);
  ok((await run(hooks.beforeSettle, c))?.abort === true, "claims: after the original settled, the same authorization is still refused");

  // A failed settle nobody recovered releases the authorization for a retry.
  nonce = uniq();
  const d = ctxFor(nonce), e = ctxFor(nonce);
  await run(hooks.beforeVerify, d); await run(hooks.beforeSettle, d);
  await run(hooks.settleFailure, { ...d, error: new Error("insufficient_funds") });
  otherReplica();
  await run(hooks.beforeVerify, e);
  ok((await run(hooks.beforeSettle, e)) === undefined, "claims: after an unrecovered failure, a retry of the authorization proceeds");

  // Recovery: the holder recovers once; the tx cannot be served twice.
  const txR = runTx("d1");
  let rr = await recoverAlreadyOnChain(e, { prove: provedTx(txR), saleByTx: unsold });
  ok(rr.recovered && rr.result.transaction === txR, "claims: the authorization's holder recovers its own transaction");
  nonce = uniq();
  const f = ctxFor(nonce);
  await run(hooks.beforeVerify, f); await run(hooks.beforeSettle, f);
  otherReplica();
  rr = await recoverAlreadyOnChain(f, { prove: provedTx(txR), saleByTx: unsold });
  ok(!rr.recovered && /already served this transaction/.test(rr.reason), `claims: a transaction already served is never recovered again (${rr.reason})`);
  // A recorded sale refuses even with no claim held.
  nonce = uniq();
  const g = ctxFor(nonce);
  await run(hooks.beforeVerify, g); await run(hooks.beforeSettle, g);
  rr = await recoverAlreadyOnChain(g, { prove: provedTx(runTx("e1")), saleByTx: async () => ({ id: 1 }) });
  ok(!rr.recovered && /already a recorded sale/.test(rr.reason), `claims: a transaction in the sales ledger is refused (${rr.reason})`);
  // The proof is asked for "no earlier than first seen".
  let asked = null;
  await recoverAlreadyOnChain(g, { prove: async (o) => { asked = o.notBeforeMs; return { proven: false, reason: "x" }; }, saleByTx: unsold });
  ok(typeof asked === "number" && asked <= Date.now() && asked > Date.now() - 60_000, "claims: the proof is bound to the time this request's payment was first seen");
  // No stamp, no recovery.
  rr = await recoverAlreadyOnChain(ctxFor(uniq()), { prove: provedTx(runTx("f1")), saleByTx: unsold });
  ok(!rr.recovered, `claims: a request with no first-seen stamp never recovers (${rr.reason})`);

  // The claim names the signer: another wallet's authorization with the same
  // nonce is a different payment and proceeds; the first wallet's resend, in
  // any address case, is still refused.
  const ctxFrom = (n, from) => ({ ...ctxFor(n), paymentPayload: { payload: { authorization: { nonce: n, from } } } });
  nonce = uniq();
  const w1 = ctxFrom(nonce, "0x" + "Ab".repeat(20)), w2 = ctxFrom(nonce, "0x" + "c2".repeat(20)), w1again = ctxFrom(nonce.toUpperCase().replace(/^0X/, "0x"), "0x" + "ab".repeat(20));
  for (const x of [w1, w2, w1again]) await run(hooks.beforeVerify, x);
  ok((await run(hooks.beforeSettle, w1)) === undefined, "claims: wallet one reaches settle");
  otherReplica();
  ok((await run(hooks.beforeSettle, w2)) === undefined, "claims: another wallet's authorization with the same nonce proceeds");
  otherReplica();
  ok((await run(hooks.beforeSettle, w1again))?.reason === claims.DUPLICATE_AUTHORIZATION, "claims: wallet one's resend (address and nonce in another case) is refused");
  ok(claims.nonceClaimKey(NET, nonce, "0x" + "Ab".repeat(20)) === `nonce:${NET}:0x${"ab".repeat(20)}:${nonce}`, "claims: an EVM signer is lowercased in the key");
  ok(claims.nonceClaimKey(NET, nonce, "GABCdef") === `nonce:${NET}:GABCdef:${nonce}`, "claims: any other signer is kept as signed");
  rr = await recoverAlreadyOnChain(w1, { prove: provedTx(runTx("a7")), saleByTx: unsold });
  ok(rr.recovered, `claims: the holder still recovers its own settlement (${rr.reason || "recovered"})`);

  // Deploy window: an earlier build's claim at the name without the signer
  // is honored; this build's claim is written there tagged, so the earlier
  // build refuses it too, and the tag is released with the claim.
  nonce = uniq();
  const legacyName = claims.legacyNonceClaimKey(NET, nonce);
  const signer = "0x" + "a1".repeat(20);
  ok((await claims.claimSettlementKey(legacyName, "earlier-build-request", { ttlSeconds: 60 })).claimed, "deploy window: an earlier build claims the authorization");
  otherReplica();
  const lw = ctxFrom(nonce, signer);
  await run(hooks.beforeVerify, lw);
  ok((await run(hooks.beforeSettle, lw))?.reason === claims.DUPLICATE_AUTHORIZATION, "deploy window: this build honors the earlier build's claim");
  otherReplica();
  ok((await claims.claimSettlementKey(claims.nonceClaimKey(NET, nonce, signer), "probe")).claimed, "deploy window: and the refused request gave back the key it took");
  await claims.releaseSettlementKey(claims.nonceClaimKey(NET, nonce, signer), "probe");
  await claims.releaseSettlementKey(legacyName, "earlier-build-request");
  nonce = uniq();
  const tw = ctxFrom(nonce, signer), tw2 = ctxFrom(nonce, "0x" + "b2".repeat(20));
  await run(hooks.beforeVerify, tw); await run(hooks.beforeVerify, tw2);
  ok((await run(hooks.beforeSettle, tw)) === undefined, "deploy window: this build claims a fresh authorization");
  otherReplica();
  const seen = await claims.claimSettlementKey(claims.legacyNonceClaimKey(NET, nonce), "earlier-build-request", { ttlSeconds: 60 });
  ok(!seen.claimed && String(seen.holder).startsWith(claims.LEGACY_TAG), `deploy window: an earlier build finds the name held, tagged (${seen.holder})`);
  otherReplica();
  ok((await run(hooks.beforeSettle, tw2)) === undefined, "deploy window: another signer's tagged claim there does not refuse a different payment");
  await run(hooks.settleFailure, { ...tw, error: new Error("insufficient_funds") });
  otherReplica();
  ok((await claims.claimSettlementKey(claims.legacyNonceClaimKey(NET, nonce), "earlier-build-request", { ttlSeconds: 60 })).claimed, "deploy window: the tagged claim is released with the request's own");
  await claims.releaseSettlementKey(claims.legacyNonceClaimKey(NET, nonce), "earlier-build-request");

  // From LEGACY_CLAIM_ENDS the earlier build's name is neither read nor
  // written: a claim left there refuses nothing, and a fresh authorization
  // leaves the name free. The signer's own key still refuses a resend.
  ok(Number.isFinite(ENDS) && claims.legacyClaimActive(ENDS - 1) && !claims.legacyClaimActive(ENDS), `cutoff: the earlier build's name is live until ${claims.LEGACY_CLAIM_ENDS} and off from it`);
  ok(ENDS >= Date.parse("2026-11-09T12:35:30Z") + claims.SETTLED_TTL_SECONDS * 1000, "cutoff: not before the earlier build's last settled claim can lapse");
  hookClock = ENDS;
  nonce = uniq();
  const afterName = claims.legacyNonceClaimKey(NET, nonce);
  ok((await claims.claimSettlementKey(afterName, "earlier-build-request", { ttlSeconds: 60 })).claimed, "cutoff: a claim sits at the earlier build's name");
  otherReplica();
  const aw = ctxFrom(nonce, signer), awAgain = ctxFrom(nonce, signer);
  await run(hooks.beforeVerify, aw); await run(hooks.beforeVerify, awAgain);
  ok((await run(hooks.beforeSettle, aw)) === undefined, "cutoff: from the date that claim refuses nothing");
  otherReplica();
  ok((await run(hooks.beforeSettle, awAgain))?.reason === claims.DUPLICATE_AUTHORIZATION, "cutoff: the signer's own key still refuses the same authorization twice");
  await claims.releaseSettlementKey(afterName, "earlier-build-request");
  nonce = uniq();
  const fw = ctxFrom(nonce, signer);
  await run(hooks.beforeVerify, fw);
  ok((await run(hooks.beforeSettle, fw)) === undefined, "cutoff: a fresh authorization reaches settle");
  otherReplica();
  ok((await claims.claimSettlementKey(claims.legacyNonceClaimKey(NET, nonce), "probe", { ttlSeconds: 60 })).claimed, "cutoff: and writes nothing at the earlier build's name");
  await claims.releaseSettlementKey(claims.legacyNonceClaimKey(NET, nonce), "probe");
  // A tagged claim taken just before the date is still released by its holder after it.
  hookClock = ENDS - 1;
  nonce = uniq();
  const sw = ctxFrom(nonce, signer);
  await run(hooks.beforeVerify, sw);
  ok((await run(hooks.beforeSettle, sw)) === undefined, "cutoff: a request claims both names just before the date");
  hookClock = ENDS;
  await run(hooks.settleFailure, { ...sw, error: new Error("insufficient_funds") });
  otherReplica();
  ok((await claims.claimSettlementKey(claims.legacyNonceClaimKey(NET, nonce), "probe", { ttlSeconds: 60 })).claimed, "cutoff: its tagged claim is released after the date");
  await claims.releaseSettlementKey(claims.legacyNonceClaimKey(NET, nonce), "probe");
  hookClock = ENDS - 1;
  if (REDIS_URL) { const { closeSharedRedis } = await import("../src/shared-limit.js"); await closeSharedRedis(); }
}

// --- One key, one owner, whatever the process's loop or connection did -------
// A replica whose event loop is blocked while its claim's SET NX is in flight
// reads the reply only after the command deadline's timer: that timer must not
// turn another replica's "already held" into a local claim. And a claim made
// in this process before Redis answered (the connection still opening) still
// holds the key once Redis is reachable.
if (REDIS_URL) {
  const claims = await import("../src/settlement-claims.js");
  const shared = await import("../src/shared-limit.js");
  const key = () => `tx:eip155:8453:0x${Math.random().toString(16).slice(2).padEnd(64, "0")}`;
  const block = (ms) => { const t = Date.now(); while (Date.now() - t < ms) { /* a GC pause or a synchronous load */ } };
  let k = key();
  ok((await claims.claimSettlementKey(k, "replica-B")).claimed, "claims: replica B holds a key in Redis");
  claims.__resetSettlementClaims();
  const pending = claims.claimSettlementKey(k, "replica-A");
  await new Promise((r) => setImmediate(r));
  block(claims.COMMAND_DEADLINE_MS * 3);
  const a = await pending;
  ok(!a.claimed && a.holder === "replica-B", `claims: a loop blocked past the deadline while the claim was in flight never claims a key another replica holds (${JSON.stringify(a)})`);
  // A SHORT block (late by less than half the deadline, so the timer does not
  // re-arm): the only thing between the late timer and the reply already in
  // the socket is the poll-phase wait. The client writes the command in an
  // immediate, so the microtasks drain first and the block is queued behind
  // that write; the reply lands during the block.
  for (const factor of [1.3, 1.1, 1.4]) {
    k = key();
    ok((await claims.claimSettlementKey(k, "replica-B")).claimed, `claims: replica B holds a key in Redis (short stall x${factor})`);
    claims.__resetSettlementClaims();
    const p = claims.claimSettlementKey(k, "replica-A");
    for (let i = 0; i < 20; i++) await null;
    await new Promise((r) => setImmediate(r));
    block(claims.COMMAND_DEADLINE_MS * factor);
    const s = await p;
    ok(!s.claimed && s.holder === "replica-B", `claims: a loop blocked just past the deadline (x${factor}) reads the reply that landed during the block, never a local claim (${JSON.stringify(s)})`);
  }
  await shared.closeSharedRedis();
  // Redis not answering yet (a connection still opening, a command past its
  // deadline): the claim is made in this process.
  claims.__resetSettlementClaims();
  k = key();
  const { createClient } = await import("redis");
  const c = createClient({ url: REDIS_URL }); await c.connect();
  shared.__setTestClient({ set: async () => { throw new Error("connecting"); }, get: async () => { throw new Error("connecting"); }, del: async () => { throw new Error("connecting"); } });
  ok((await claims.claimSettlementKey(k, "first-request")).claimed, "claims: a claim while Redis does not answer is made in this process");
  shared.__setTestClient(c);
  const second = await claims.claimSettlementKey(k, "second-request");
  ok(!second.claimed && second.holder === "first-request", `claims: once Redis answers, the key this process claimed without it is not claimed again (${JSON.stringify(second)})`);
  ok((await c.get(`settle-claim:${k}`)) === "first-request", "claims: and the local claim is written to Redis for the other replicas");
  claims.__resetSettlementClaims();
  const other = await claims.claimSettlementKey(k, "replica-C");
  ok(!other.claimed, "claims: another replica then sees it held");
  shared.__setTestClient(null);
  await c.quit();
  await shared.closeSharedRedis();
}

// Stub state.
let settleMode = "on-chain";    // on-chain | on-chain-thrown | other | ok | first-wins
let rpcMode = "proof";          // proof | late | elsewhere | short | reverted | down
let minedMode = "now";          // now | before
let settleDelayMs = 0;
let settles = 0, rpcCalls = 0, logCalls = 0;
const payments = new Map();     // nonce(lower) -> { payer, asset, amount, tx }
const settledNonces = new Set();

const infoFor = (nonce) => payments.get(String(nonce).toLowerCase());
const rpcAnswer = (method, params) => {
  if (method === "eth_blockNumber") return "0x1000";
  if (method === "eth_getBlockByNumber") {
    const s = Math.floor(Date.now() / 1000) - (minedMode === "before" ? 120 : 0);
    return { number: params[0], timestamp: "0x" + s.toString(16) };
  }
  if (method === "eth_getLogs") {
    logCalls++;
    const f = params[0];
    const p = infoFor(f.topics?.[2]);
    if (!p || f.topics?.[0] !== AUTH_USED || f.topics?.[1] !== topic(p.payer)) return [];
    if (rpcMode === "late" && logCalls < 2) return [];
    return [{ address: p.asset, topics: [AUTH_USED, topic(p.payer), f.topics[2]], transactionHash: p.tx, blockNumber: "0xfff", data: "0x" }];
  }
  if (method === "eth_getTransactionReceipt") {
    const p = [...payments.values()].reverse().find((x) => x.tx === params[0]);
    if (!p) return null;
    const to = rpcMode === "elsewhere" ? OTHER : PAY_TO;
    const value = rpcMode === "short" ? BigInt(p.amount) - 1n : BigInt(p.amount);
    return {
      status: rpcMode === "reverted" ? "0x0" : "0x1", transactionHash: p.tx, blockNumber: "0xfff",
      logs: [
        { address: p.asset, topics: [AUTH_USED, topic(p.payer), p.nonce], data: "0x" },
        { address: p.asset, topics: [TRANSFER, topic(p.payer), topic(to)], data: word(value) },
      ],
    };
  }
  return null;
};

facilitator = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", async () => {
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    let parsed = {}; try { parsed = JSON.parse(body || "{}"); } catch { /* */ }
    const auth = parsed?.paymentPayload?.payload?.authorization || {};
    const payer = auth.from;
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") return reply(200, { isValid: true, payer });
    if (req.url === "/settle") {
      settles++;
      if (settleDelayMs) await sleep(settleDelayMs);
      const n = String(auth.nonce || "").toLowerCase();
      const success = () => { settledNonces.add(n); return reply(200, { success: true, transaction: infoFor(n)?.tx, network: "eip155:8453", payer }); };
      const onChain = (status = 200) => reply(status, { success: false, errorReason: "invalid_payload", errorMessage: ON_CHAIN, transaction: "", network: "eip155:8453", payer });
      if (settleMode === "ok") return success();
      if (settleMode === "first-wins") return settledNonces.has(n) ? onChain() : success();
      if (settleMode === "other") return reply(200, { success: false, errorReason: "invalid_payload", errorMessage: "authorization signature invalid", transaction: "", network: "eip155:8453", payer });
      if (settleMode === "on-chain-thrown") return onChain(400);
      return onChain();
    }
    if (req.url === "/rpc") {
      rpcCalls++;
      if (rpcMode === "down") return reply(503, { error: "down" });
      return reply(200, { jsonrpc: "2.0", id: parsed.id ?? 1, result: rpcAnswer(parsed.method, parsed.params || []) });
    }
    return reply(404, {});
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC_PORT = facilitator.address().port;

// Boots the server `name` on port 0 and returns its base URL (a restart gets a new port).
async function boot(name) {
  const srv = await bootServer({
    stores: false,
    timeoutMs: 60_000,
    env: {
      FREE_MODE: "",
      WALLET_ADDRESS: PAY_TO, NETWORK: "base", PAYMENT_NETWORKS: "base",
      FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC_PORT}/rpc`,
      EVM_RPC_8453: `http://127.0.0.1:${FAC_PORT}/rpc`, PAYMENT_SETTLE_FALLBACK: "",
      SALES_LEDGER_DB: LEDGER, STATS_ALLOW_EPHEMERAL: "true", STATE_DATABASE_URL: "",
      REDIS_URL, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    },
  }).catch((e) => fail(`server ${name} did not boot: ${e.message}`));
  procs.set(name, srv);
  boots.push({ name, srv });
  return srv.url;
}
async function stop(name) {
  const p = procs.get(name)?.child;
  if (!p) return;
  p.kill("SIGTERM");
  await new Promise((r) => { if (p.exitCode !== null || p.signalCode !== null) return r(); p.once("exit", r); setTimeout(r, 8000); });
  procs.delete(name);
}

const TOOL = { path: "/api/hash", body: JSON.stringify({ text: "x" }) };
let accepted = null, n = 0;
async function newPayment(base, { tx = null } = {}) {
  if (!accepted) {
    const r = await fetch(`${base}${TOOL.path}`, { method: "POST", headers: { "content-type": "application/json" }, body: TOOL.body });
    ok(r.status === 402, `unpaid ${TOOL.path} -> 402 (got ${r.status})`);
    const req402 = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf-8"));
    accepted = (req402.accepts || []).find((a) => a.network === "eip155:8453" && a.scheme === "exact");
    ok(!!accepted, "offers exact on Base");
  }
  n++;
  const nonce = word(1000 + n + Math.floor(Math.random() * 1e9) * 1000);
  const p = { payer: "0x" + (0xa000 + n).toString(16).padStart(40, "0"), nonce, asset: accepted.asset, amount: accepted.amount, tx: tx || txOf(nonce) };
  payments.set(nonce.toLowerCase(), p);
  p.cred = Buffer.from(JSON.stringify({
    x402Version: 2, resource: accepted.resource, accepted,
    payload: { signature: "0x" + "11".repeat(65), authorization: { from: p.payer, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce } },
  })).toString("base64");
  return p;
}
async function send(base, p) {
  const t0 = Date.now();
  const r = await fetch(`${base}${TOOL.path}`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": p.cred }, body: TOOL.body });
  const body = Buffer.from(await r.arrayBuffer()).toString("utf8");
  let receipt = null;
  const hdr = r.headers.get("payment-response");
  if (hdr) { try { receipt = JSON.parse(Buffer.from(hdr, "base64").toString("utf-8")); } catch { /* */ } }
  return { status: r.status, receipt, ms: Date.now() - t0, body, replayed: r.headers.get("x-replayed-answer") === "1" };
}
async function one(base, label, opts) {
  const p = await newPayment(base, opts);
  const before = settles; logCalls = 0; rpcCalls = 0;
  const r = await send(base, p);
  ok(settles === before + 1, `${label}: settled exactly once (${settles - before}; answered ${r.status}${r.replayed ? " replayed" : ""}: ${r.body.slice(0, 160)})`);
  return { ...r, p };
}

let A = "", Bsrv = "";
try {
  A = await boot("A");

  // --- The genuine case and the proof rules ------------------------------
  settleMode = "on-chain"; rpcMode = "proof"; minedMode = "now";
  let r = await one(A, "proof");
  ok(r.status === 200 && r.receipt?.success === true && r.receipt?.transaction === r.p.tx, `proof found -> 200 with PAYMENT-RESPONSE naming the tx (status ${r.status}, tx ${String(r.receipt?.transaction).slice(0, 12)})`);
  ok(serverLog().some((l) => l.includes(`recovered eip155:8453 settlement from chain proof: tx ${r.p.tx}`)), "the recovery is logged with its tx");
  const soldTx = r.p.tx;

  settleMode = "on-chain-thrown";
  r = await one(A, "proof, thrown");
  ok(r.status === 200 && r.receipt?.transaction === r.p.tx, `the same error as a non-2xx settle answer -> 200 (status ${r.status})`);

  settleMode = "on-chain"; rpcMode = "late";
  r = await one(A, "late index");
  ok(r.status === 200 && r.receipt?.transaction === r.p.tx && logCalls >= 2, `log indexed only on a later poll -> 200 (status ${r.status}, getLogs ${logCalls})`);

  rpcMode = "elsewhere";
  r = await one(A, "nonce spent elsewhere");
  ok(r.status === 402, `nonce spent by a transfer to someone else -> 402 (status ${r.status})`);
  rpcMode = "short";
  r = await one(A, "short");
  ok(r.status === 402, `transfer short of the price -> 402 (status ${r.status})`);
  rpcMode = "reverted";
  r = await one(A, "reverted");
  ok(r.status === 402, `reverted transaction -> 402 (status ${r.status})`);
  rpcMode = "down";
  r = await one(A, "rpc down");
  ok(r.status === 402 && r.ms < 20_000 && rpcCalls >= 2, `RPC down -> 402 inside the bound (status ${r.status}, ${r.ms} ms, ${rpcCalls} RPC tries)`);
  settleMode = "other"; rpcMode = "proof";
  r = await one(A, "other error");
  ok(r.status === 402 && rpcCalls === 0, `another settle error -> 402 and the chain is never read (status ${r.status}, RPC calls ${rpcCalls})`);

  // --- Replays -------------------------------------------------------------
  settleMode = "on-chain"; rpcMode = "proof"; minedMode = "before";
  r = await one(A, "mined before");
  ok(r.status === 402 && serverLog().some((l) => l.includes("mined before this request's payment was first seen")), `a tx mined before the request's payment was first seen -> 402 (status ${r.status})`);
  minedMode = "now";

  // The production shape: a payload that settled normally, sent again.
  settleMode = "ok";
  const orig = await newPayment(A);
  let first = await send(A, orig);
  ok(first.status === 200 && first.receipt?.transaction === orig.tx, `original settles normally -> 200 (status ${first.status})`);
  settleMode = "on-chain";
  let before = settles;
  let again = await send(A, orig);
  // On this plain catalog route an identical resend is either refused or
  // answered from its first answer (marked, byte-identical); never settled again.
  const replayOk = again.status === 200 && again.replayed && again.body === first.body;
  ok((again.status !== 200 || replayOk) && settles === before, `the same payload again -> refused or replayed from its first answer, before the facilitator (status ${again.status}, replayed ${again.replayed}, settles +${settles - before})`);

  // Two concurrent replays, both told "already on-chain": at most one answer.
  async function concurrent(label, baseX, baseY, mode) {
    settleMode = mode; settleDelayMs = 400;
    const p = await newPayment(baseX);
    const before = settles;
    const [x, y] = await Promise.all([send(baseX, p), send(baseY, p)]);
    settleDelayMs = 0;
    // "Concurrent" is a wish under load: the second request can arrive after
    // the first has answered, and is then answered from that first answer by
    // the shared idempotency store (marked, byte-identical), which settles
    // nothing. That is the same allowance the plain resend below has. So one
    // answer settles and wins; any other 200 must be that replay of it.
    const wins = [x, y].filter((q) => q.status === 200 && !q.replayed);
    const replays = [x, y].filter((q) => q.status === 200 && q.replayed);
    ok(wins.length === 1 && replays.every((q) => q.body === wins[0].body), `${label}: exactly one 200 that is not a replay of it (statuses ${x.status}${x.replayed ? " replayed" : ""}, ${y.status}${y.replayed ? " replayed" : ""})`);
    ok([...wins, ...replays].every((q) => q.receipt?.transaction === p.tx), `${label}: the answer names the payment's own tx`);
    ok(settles - before <= 2, `${label}: settle calls ${settles - before}`);
  }
  await concurrent("two concurrent replays", A, A, "on-chain");
  await concurrent("a replay racing an original that settles normally", A, A, "first-wins");

  // --- Cross-replica, over the shared Redis ------------------------------
  if (REDIS_URL) {
    Bsrv = await boot("B");
    await concurrent("two concurrent replays on two servers", A, Bsrv, "on-chain");
    await concurrent("a replay on server B racing an original on server A", A, Bsrv, "first-wins");
    settleMode = "ok";
    const origX = await newPayment(A);
    first = await send(A, origX);
    settleMode = "on-chain"; before = settles;
    again = await send(Bsrv, origX);
    // The shared idempotency store answers the copy on B from A's first answer
    // (marked, byte-identical), or B refuses it; either way the facilitator is
    // never asked again.
    const crossReplay = again.status === 200 && again.replayed && again.body === first.body;
    ok(first.status === 200 && (again.status !== 200 || crossReplay) && settles === before, `a payload settled on A, replayed on B -> refused or replayed from A's first answer, before the facilitator (statuses ${first.status}, ${again.status}, replayed ${again.replayed}, settles +${settles - before})`);
    await stop("B");
  } else {
    console.log("# REDIS_URL unset: the cross-replica cases run in CI's redis step");
  }

  // --- The sales ledger -----------------------------------------------------
  // A fresh boot holds no claims, so only the ledger can refuse: a new
  // payload whose proof points at a tx already recorded as a sale.
  await stop("A");
  if (REDIS_URL) {
    const { createClient } = await import("redis");
    const c = createClient({ url: REDIS_URL }); await c.connect();
    for await (const keys of c.scanIterator({ MATCH: "settle-claim:*", COUNT: 500 })) { for (const k of [].concat(keys)) await c.del(k); }
    await c.quit();
  }
  A = await boot("A");
  settleMode = "on-chain"; rpcMode = "proof"; minedMode = "now";
  r = await one(A, "already a sale", { tx: soldTx });
  ok(r.status === 402 && serverLog().some((l) => l.includes("the transaction is already a recorded sale")), `a tx already in the sales ledger -> 402 (status ${r.status})`);

  // --- A Redis that stops answering never holds a settle ----------------------
  {
    const { __setTestClient } = await import("../src/shared-limit.js");
    const claims = await import("../src/settlement-claims.js");
    const never = () => new Promise(() => {});
    __setTestClient({ isReady: true, set: never, get: never, del: never });
    const t0 = Date.now();
    const a = await claims.claimSettlementKey("stall:1", "holder-a", { ttlSeconds: 60 });
    const b = await claims.claimSettlementKey("stall:1", "holder-b", { ttlSeconds: 60 });
    await claims.extendSettlementKey("stall:1", "holder-a");
    await claims.releaseSettlementKey("stall:1", "holder-a");
    const took = Date.now() - t0;
    __setTestClient(null);
    ok(a.claimed && !b.claimed, "a stalled Redis falls back to this process: the first holder claims, a second is refused");
    ok(took < claims.COMMAND_DEADLINE_MS * 8, `every command gives up at the deadline (${took} ms for 4 calls, deadline ${claims.COMMAND_DEADLINE_MS} ms)`);
  }

  console.log(`\nOK: ${pass} passed, 0 failed`);
} catch (e) {
  fail(`unexpected: ${e.stack || e}`);
}
cleanup();
process.exit(0);
