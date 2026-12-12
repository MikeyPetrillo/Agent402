// Payment-nonce replay guard (M3) — defends Attack II (replay / insufficient
// idempotency) from "Five Attacks on x402". Two layers:
//
//   A. Unit — paymentReplayKey() identity extraction + the guard state machine
//      (concurrent replay refused, sequential replay refused, release-on-failure
//      allows retry, TTL expiry, FIFO eviction).
//   B. HTTP — an Express harness mounting the EXACT guard code path the server
//      uses (begin → 409 on duplicate → settle/release on finish). Proves that
//      N concurrent identical authorizations collapse to a single grant, and
//      that a failed settle releases the nonce for a legitimate retry.
//
// Offline, no facilitator, no network. The per-process sections pin that
// path: a REDIS_URL in the caller's environment would send every call to a
// shared Redis whose keys outlive the run (a fixed key here is "consumed" on
// the next run) and whose state _state() does not show. The real-Redis
// behavior has its own suite (scripts/test-replay-guard-redis.js); the
// Redis code path here runs against an in-memory client (section A4).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pushAll } from "./lib/spread-safe.js";
import express from "express";
import { randomBytes } from "node:crypto";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";
delete process.env.REDIS_URL;
const { paymentReplayKey, paymentValidBeforeMs, consumedHoldFor, createReplayGuard, CONSUMED_VALIDITY_MARGIN_MS, SETTLED_HOLD_MS, MAX_SETTLED_VALIDITY_HOLD_MS, MAX_SETTLED_MARK_HOLD_MS, MAX_VALIDITY_HOLD_MS } = await import("../src/replay-guard.js");
// The earlier key names end on dates (LEGACY_NONCE_TWIN_ENDS,
// LEGACY_BARE_ENTRY_ENDS). This suite's deploy-window cases read them
// against a clock before both; the dated block below drives it across each.
const { setLegacyNameClockForTest, LEGACY_NONCE_TWIN_ENDS, LEGACY_BARE_ENTRY_ENDS } = await import("../src/replay-guard.js");
const TWIN_ENDS = Date.parse(LEGACY_NONCE_TWIN_ENDS), BARE_ENDS = Date.parse(LEGACY_BARE_ENTRY_ENDS);
setLegacyNameClockForTest(() => TWIN_ENDS - 1);
const { __setTestClient } = await import("../src/shared-limit.js");

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// A fake Express req exposing .header() over a case-insensitive header bag.
function fakeReq(headers = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return { header: (n) => lower[String(n).toLowerCase()] };
}
// Build an x402-style base64 payment credential carrying an EIP-3009 nonce.
function evmCred({ network = "eip155:8453", nonce = "0xabc", from = "0x" + "1".repeat(40) } = {}) {
  return Buffer.from(JSON.stringify({ network, payload: { authorization: { nonce, from } } })).toString("base64");
}

// ---- A1. Key extraction ------------------------------------------------------
{
  const a = paymentReplayKey(fakeReq({ "x-payment": evmCred({ nonce: "0xDEAD" }) }));
  const b = paymentReplayKey(fakeReq({ "x-payment": evmCred({ nonce: "0xdead" }) })); // case-normalized nonce
  const c = paymentReplayKey(fakeReq({ "x-payment": evmCred({ nonce: "0xBEEF" }) }));
  ok(a && a === b, "same nonce (case-insensitive) → same replay key");
  ok(a !== c, "different nonce → different replay key");

  // Re-encoded credential with a different JSON key order but the same nonce
  // still maps to one identity (nonce-scoped, not byte-scoped).
  const reordered = Buffer.from(JSON.stringify({ payload: { authorization: { from: "0x" + "1".repeat(40), nonce: "0xDEAD" } }, network: "eip155:8453" })).toString("base64");
  ok(paymentReplayKey(fakeReq({ "x-payment": reordered })) === a, "re-encoded same-nonce authorization → same key");

  // The paywall drops a UTF-8 byte order mark from the decoded bytes, so the
  // key reads the nonce through one, and through base64url, or the copies
  // would each get a claim of their own.
  const json = JSON.stringify({ network: "eip155:8453", payload: { authorization: { nonce: "0xDEAD", from: "0x" + "1".repeat(40) } } });
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]).toString("base64");
  const url = Buffer.from(json).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  ok(paymentReplayKey(fakeReq({ "payment-signature": bom })) === a, "a byte-order-marked copy of the authorization → same key");
  ok(paymentReplayKey(fakeReq({ "payment-signature": url })) === a, "a base64url copy of the authorization → same key");

  // Same nonce on a different network is a distinct identity.
  const otherNet = paymentReplayKey(fakeReq({ "x-payment": evmCred({ nonce: "0xDEAD", network: "eip155:137" }) }));
  ok(otherNet !== a, "same nonce, different network → different key");

  ok(paymentReplayKey(fakeReq({})) === null, "no payment header → null (unpaid crawl not guarded)");
  ok(paymentReplayKey(fakeReq({ "x-pow-solution": "abc" })) === null, "PoW-only request → null (not guarded here)");

  // A credential we can't parse for a nonce still yields a stable raw identity.
  const opaque = Buffer.from("not json at all").toString("base64");
  const o1 = paymentReplayKey(fakeReq({ "x-payment": opaque }));
  const o2 = paymentReplayKey(fakeReq({ "x-payment": opaque }));
  ok(o1 && o1 === o2 && o1.startsWith("c:"), "unparseable credential → stable raw-hash identity");
}
{
  // The identity is the nonce scoped to its network AND its signed payer: the
  // chain consumes a nonce per (token, from), so two wallets that sign the
  // same nonce are two payments.
  const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40);
  const ka = paymentReplayKey(fakeReq({ "x-payment": evmCred({ nonce: "0x77", from: A }) }));
  const kb = paymentReplayKey(fakeReq({ "x-payment": evmCred({ nonce: "0x77", from: B }) }));
  ok(ka && kb && ka !== kb, "same nonce, different payer → different key");
  const kA = paymentReplayKey(fakeReq({ "x-payment": evmCred({ nonce: "0x77", from: "0x" + "A".repeat(40) }) }));
  ok(kA === ka, "an EVM payer is case-folded (checksummed and lowercase spell one wallet)");
  // A non-EVM payer string is kept as signed: base58 is case-sensitive.
  const b58 = (from) => Buffer.from(JSON.stringify({ network: "solana:x", payload: { authorization: { nonce: "0x77", from } } })).toString("base64");
  ok(paymentReplayKey(fakeReq({ "x-payment": b58("AbCdEf") })) !== paymentReplayKey(fakeReq({ "x-payment": b58("abcdef") })), "a base58 payer is never case-folded");
  // v2 carries the network on `accepted`: two networks are two identities there too.
  const v2 = (network) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network }, payload: { authorization: { nonce: "0x77", from: A } } })).toString("base64");
  ok(paymentReplayKey(fakeReq({ "x-payment": v2("eip155:8453") })) !== paymentReplayKey(fakeReq({ "x-payment": v2("eip155:137") })), "v2: same nonce and payer, different network → different key");
  ok(/^n2:[0-9a-f]{64}:[0-9a-f]{64}$/.test(ka), "a nonce key carries the earlier build's key for the deploy window");
}
{
  // An EIP-3009 nonce keys a payment only on an EVM network. A signed Solana
  // transaction or Algorand group with an authorization block typed beside it
  // keeps one identity whatever nonce the block names, and a header naming no
  // network never keys on its unsigned nonce.
  const A = "0x" + "a".repeat(40);
  const solTx = Buffer.alloc(200, 7).toString("base64");
  const forged = (network, nonce, extra = {}) => fakeReq({ "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, ...(network ? { accepted: { scheme: "exact", network } } : {}), payload: { ...extra, authorization: { nonce, from: A } } })).toString("base64") });
  for (const [label, net, extra] of [["Solana", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", { transaction: solTx }], ["Algorand", "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k", { paymentGroup: ["AQID"], paymentIndex: 0 }]]) {
    const keys = ["0x01", "0x02", "0x03"].map((n) => paymentReplayKey(forged(net, n, extra)));
    ok(keys.every((k) => k && !k.startsWith("n2:")) && new Set(keys.map((k) => k.split(":").slice(0, 2).join(":"))).size === 1, `${label}: a forged authorization nonce never mints a replay identity (${keys.map((k) => k.slice(0, 2)).join(",")})`);
  }
  const bare = ["0x01", "0x02"].map((n) => paymentReplayKey(forged(null, n)));
  ok(bare.every((k) => k && !k.startsWith("n2:")), "a header naming no network never keys on its unsigned nonce");
}

// ---- A2. Guard state machine (local fallback path — no REDIS_URL in this
// process, so every call below exercises the per-process Map/Set) -----------
{
  const g = createReplayGuard();
  const k = "n:test";
  ok(await g.begin(k) === "ok", "first use → ok");
  ok(await g.begin(k) === "inflight", "concurrent duplicate (still in flight) → inflight");
  await g.settle(k);
  ok(await g.begin(k) === "consumed", "after settle, replay → consumed");
  ok(g._state().consumed === 1 && g._state().inFlight === 0, "state: 1 consumed, 0 in flight");
}
// One EIP-3009 authorization under unsigned network fields the paywall does not
// read (a top-level `network`, a `payload.network`): one claim on this process,
// in flight and once settled, though each copy's legacy part differs.
{
  const g = createReplayGuard();
  const auth = { from: "0x" + "1".repeat(40), to: "0x" + "2".repeat(40), value: "1000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "ab".repeat(32) };
  const base = { x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", amount: "1000" }, payload: { signature: "0x" + "cd".repeat(65), authorization: auth } };
  const copies = [base, { ...base, network: "base" }, { ...base, network: "anything" }, { ...base, payload: { ...base.payload, network: "base-sepolia" } }];
  const keys = copies.map((c) => paymentReplayKey(fakeReq({ "payment-signature": Buffer.from(JSON.stringify(c)).toString("base64") })));
  ok(keys.every((x) => x.startsWith("n2:")) && new Set(keys).size > 1, "setup: each copy's nonce key differs only in its legacy part");
  const verdicts = [];
  for (const k of keys) verdicts.push(await g.begin(k));
  ok(verdicts[0] === "ok" && verdicts.slice(1).every((v) => v === "inflight"), `one authorization under other unsigned network fields is one claim in flight (${verdicts.join(",")})`);
  await g.settle(keys[0]);
  const after = [];
  for (const k of keys.slice(1)) after.push(await g.begin(k));
  ok(after.every((v) => v === "consumed"), `and once settled, each copy is consumed (${after.join(",")})`);
}
{
  const g = createReplayGuard();
  const k = "n:retry";
  ok(await g.begin(k) === "ok", "first attempt → ok");
  await g.release(k); // gated call was NOT granted (e.g. settle failed)
  ok(await g.begin(k) === "ok", "release-on-failure → same authorization may retry");
  ok(g._state().inFlight === 1 && g._state().consumed === 0, "retry is in flight, nothing consumed yet");
}
{
  // TTL expiry: a consumed nonce older than ttl is pruned, freeing the key.
  const g = createReplayGuard({ ttlMs: 1000 });
  const k = "n:ttl";
  await g.begin(k, 0);
  await g.settle(k, 0);
  ok(await g.begin(k, 500) === "consumed", "within TTL → still consumed");
  ok(await g.begin(k, 5000) === "ok", "past TTL → pruned, key reusable (safe: on-chain nonce still dead)");
}
{
  // FIFO eviction keeps memory bounded; eviction is always safe.
  const g = createReplayGuard({ maxEntries: 3 });
  for (let i = 0; i < 5; i++) { await g.begin(`k${i}`); await g.settle(`k${i}`); }
  ok(g._state().consumed <= 3, `consumed capped at maxEntries (got ${g._state().consumed})`);
}

// ---- A3. A shared store that is configured and does not answer ---------------
// A caller that requires the shared store (the long-running and composite
// routes) is told "unavailable" and refuses; every other caller keeps the
// per-process fallback. With no shared store configured at all (one process)
// the fallback is the guarantee for both.
{
  const g = createReplayGuard();
  ok(await g.begin("n:solo", undefined, { requireShared: true }) === "ok", "no shared store configured: a route that requires it still claims locally");
  const broken = { get: async () => { throw new Error("simulated outage"); }, set: async () => { throw new Error("simulated outage"); }, del: async () => { throw new Error("simulated outage"); }, expire: async () => { throw new Error("simulated outage"); } };
  __setTestClient(broken);
  try {
    ok(await g.begin("n:slow", undefined, { requireShared: true }) === "unavailable", "store configured and failing: a route that requires it is refused");
    ok(g._state().inFlight === 1, "and the refusal claims nothing locally");
    ok(await g.begin("n:fast") === "ok", "store configured and failing: a fast route falls back to the per-process claim");
    ok(await g.begin("n:fast") === "inflight", "and the per-process claim still refuses a concurrent duplicate");
  } finally {
    __setTestClient(null);
  }
}

// ---- A3h. A shared store that is connected and never answers -----------------
// A hung Redis (the connection stays up, no command answers) used to hold
// every paid call at its claim for as long as the socket lived. Each command
// is bounded (SHARED_LIMITS_OP_MS, default 1 s, measured in loop time): the
// claim then reads as a failed store, so a route that requires the shared
// store is refused and every other route claims on this process. The claim a
// route requires has a longer bound of its own (REPLAY_CLAIM_OP_MS, default
// 5 s; 1.5 s here): it is refused after that, never held for the socket's life.
{
  const { REQUIRED_CLAIM_OP_MS } = await import("../src/replay-guard.js");
  ok(REQUIRED_CLAIM_OP_MS() === 5_000, `a required claim's commands are bounded at 5 s by default (${REQUIRED_CLAIM_OP_MS()} ms)`);
  process.env.SHARED_LIMITS_OP_MS = "8000";
  ok(REQUIRED_CLAIM_OP_MS() === 8_000, "and never under the bound every other command has");
  delete process.env.SHARED_LIMITS_OP_MS;
  process.env.REPLAY_CLAIM_OP_MS = "1500";
  ok(REQUIRED_CLAIM_OP_MS() === 1_500, "REPLAY_CLAIM_OP_MS sets it");
  const g = createReplayGuard({ consumedRetryDelaysMs: [], pendingRetryMs: 50 });
  const never = () => new Promise(() => {});
  const hung = { isReady: true, get: never, set: never, del: never, expire: never, mGet: never, eval: never };
  __setTestClient(hung);
  const timed = async (fn) => { const t0 = performance.now(); const v = await Promise.race([fn(), new Promise((r) => setTimeout(() => r("still-waiting"), 4_000))]); return { v, ms: Math.round(performance.now() - t0) }; };
  try {
    const a = await timed(() => g.begin("n:hung-long", undefined, { requireShared: true }));
    ok(a.v === "unavailable" && a.ms >= 1_400 && a.ms < 3_500 && g._state().inFlight === 0, `a hung store: a route that requires it is refused after the required claim's bound, claiming nothing here (${a.v} after ${a.ms} ms, ${g._state().inFlight} in flight)`);
    const b = await timed(() => g.begin("n:hung-fast"));
    ok(b.v === "ok" && b.ms < 2_500, `a hung store: another route claims on this process within the command bound (${b.v} after ${b.ms} ms)`);
    const c = await timed(() => g.held("n:hung-other"));
    ok(c.v === "unavailable" && c.ms < 2_500, `a hung store: the read-only check answers unavailable within the bound (${c.v} after ${c.ms} ms)`);
    const d = await timed(() => g.settle("n:hung-fast").then(() => "settled"));
    ok(d.v === "settled" && d.ms < 2_500 && g._state().pendingConsumed === 1, `a hung store: the settle keeps its mark here and queues the store write (${d.v} after ${d.ms} ms)`);
    const e = await timed(() => g.release("n:hung-long").then(() => "released"));
    ok(e.v === "released" && e.ms < 2_500, `a hung store: a release returns within the bound (${e.v} after ${e.ms} ms)`);
    // The store answers again: the queued mark is written and the queue empties.
    const kv = new Map();
    __setTestClient({ isReady: true, get: async (k) => kv.get(k) ?? null, set: async (k, v, o = {}) => { if (o.NX && kv.has(k)) return null; kv.set(k, v); return "OK"; }, del: async (k) => (kv.delete(k) ? 1 : 0), expire: async () => 1 });
    await waitUntil(() => g._state().pendingConsumed === 0, { stepMs: 20 });
    ok(g._state().pendingConsumed === 0 && [...kv.keys()].some((k) => k.includes("hung-fast")), "once the store answers, the queued mark is written");
    // The payment the store never answered for was not consumed: with the store back it is claimed.
    ok(await g.begin("n:hung-long", undefined, { requireShared: true }) === "ok", "the refused payment was not consumed: once the store answers, the same payment is claimed");
    await g.release("n:hung-long");
  } finally {
    __setTestClient(null);
    delete process.env.REPLAY_CLAIM_OP_MS;
  }
}

// ---- A3p. A store that pauses and then answers --------------------------------
// A store that holds every command for a while (a pause inside a deploy's
// overlap window, where the shared claim is required) and then answers: the
// required claim waits it out and the call proceeds, where the short bound
// alone would refuse a paying caller. Each command here answers after 400 ms
// against a 100 ms bound for every other command and 3 s for the required
// claim.
{
  const kv = new Map();
  const slowly = (fn) => (...args) => new Promise((r) => setTimeout(() => r(fn(...args)), 400));
  const paused = {
    isReady: true,
    get: slowly((k) => kv.get(k) ?? null),
    set: slowly((k, v, o = {}) => { if (o.NX && kv.has(k)) return null; kv.set(k, v); return "OK"; }),
    del: slowly((k) => (kv.delete(k) ? 1 : 0)),
    expire: slowly(() => 1),
  };
  process.env.SHARED_LIMITS_OP_MS = "100";
  process.env.REPLAY_CLAIM_OP_MS = "3000";
  __setTestClient(paused);
  try {
    const g = createReplayGuard();
    const t0 = performance.now();
    const v = await g.begin("n2:paused", undefined, { requireShared: true });
    const ms = Math.round(performance.now() - t0);
    ok(v === "ok" && ms >= 400 && [...kv.keys()].some((k) => k.includes(":f:")), `a store that answers each command late: the required claim waits and is taken in the store (${v} after ${ms} ms)`);
    // The same payment sent again meanwhile is the replay it is, from this process and from another.
    ok(await g.begin("n2:paused", undefined, { requireShared: true }) === "inflight", "the same payment sent again to this process is refused as in flight");
    const other = createReplayGuard();
    ok(await other.begin("n2:paused", undefined, { requireShared: true }) === "inflight", "and another process reads it in flight from the store (one claim, one run)");
    // Two processes claiming one payment at once through the slow store: exactly one runs it.
    const [x, y] = await Promise.all([createReplayGuard().begin("n2:race", undefined, { requireShared: true }), createReplayGuard().begin("n2:race", undefined, { requireShared: true })]);
    ok([x, y].sort().join() === "inflight,ok", `two processes claiming one payment at once through the slow store: one claim (${x}, ${y})`);
    // A claim the route does not require keeps the short bound: it is taken on this process at once.
    const g2 = createReplayGuard();
    const t1 = performance.now();
    const v2 = await g2.begin("n2:paused-fast");
    const ms2 = Math.round(performance.now() - t1);
    ok(v2 === "ok" && ms2 < 400, `a claim that is not required falls back to this process inside the short bound (${v2} after ${ms2} ms)`);
    await g2.release("n2:paused-fast");
  } finally {
    __setTestClient(null);
    delete process.env.SHARED_LIMITS_OP_MS; delete process.env.REPLAY_CLAIM_OP_MS;
  }
}

// ---- A3q. A claim that was sent, landed, and was never answered ----------------
// The store takes the SET NX and its answer never comes (the command times
// out). The call is refused (or, on a route that does not require the store,
// claimed on this process), and the claim that landed is dropped by this
// call's own token: left in the store it would refuse the buyer's retry of
// the same unused payment as in flight for the claim's whole life. A name
// another request holds is never dropped by a call that failed.
{
  const kv = new Map();
  let swallow = 0; // SET NX calls whose answer never comes (the write is applied when the name is free)
  const store = {
    isReady: true,
    get: async (k) => kv.get(k) ?? null,
    set: (k, v, o = {}) => {
      const took = !(o.NX && kv.has(k));
      if (took) kv.set(k, v);
      if (o.NX && swallow > 0) { swallow--; return new Promise(() => {}); }
      return Promise.resolve(took ? "OK" : null);
    },
    del: async (k) => (kv.delete(k) ? 1 : 0),
    expire: async () => 1,
  };
  // This section's own claims (an earlier section's guard may still write a claim of its own here).
  const claimsIn = () => [...kv.keys()].filter((k) => k.includes(":f:") && /landed|held|:t2:|:c:b{64}/.test(k));
  // The drop by token is sent and not waited for: the store is read once it has run.
  const dropsRun = () => new Promise((r) => setTimeout(r, 20));
  process.env.SHARED_LIMITS_OP_MS = "100";
  process.env.REPLAY_CLAIM_OP_MS = "300";
  __setTestClient(store);
  const keepQ = setInterval(() => {}, 1000); // a command bound alone does not hold the loop
  try {
    const g = createReplayGuard();
    swallow = 1;
    const v = await g.begin("n2:landed", undefined, { requireShared: true });
    await dropsRun();
    ok(v === "unavailable" && g._state().inFlight === 0, `a claim whose answer never came refuses a route that requires the store, claiming nothing here (${v})`);
    ok(claimsIn().length === 0, `the claim that landed is dropped by its own token (left: ${claimsIn().join(",") || "none"})`);
    ok(await g.begin("n2:landed", undefined, { requireShared: true }) === "ok", "so the buyer's retry of the same payment is claimed, never refused as a replay of itself");
    ok(await createReplayGuard().begin("n2:landed", undefined, { requireShared: true }) === "inflight", "and that claim then holds: the payment runs once");
    await g.release("n2:landed");
    // A token key (its legacy twin is claimed too): both names are dropped.
    const tk = `t2:${"a".repeat(64)}:${"b".repeat(64)}`;
    swallow = 1;
    const vt = await g.begin(tk, undefined, { requireShared: true });
    await dropsRun();
    ok(vt === "unavailable" && claimsIn().length === 0, `the same for a key with a legacy name (${vt}, left: ${claimsIn().join(",") || "none"})`);
    // The legacy twin's answer is the one that never comes: both names are dropped.
    const sets = store.set;
    let nx = 0;
    store.set = (k, v2, o = {}) => { if (o.NX && ++nx === 2) swallow = 1; return sets(k, v2, o); };
    const vl = await g.begin(tk, undefined, { requireShared: true });
    store.set = sets;
    await dropsRun();
    ok(vl === "unavailable" && claimsIn().length === 0, `and when the legacy name's claim is the one never answered (${vl}, left: ${claimsIn().join(",") || "none"})`);
    ok(await g.begin(tk, undefined, { requireShared: true }) === "ok", "the retry is claimed");
    await g.release(tk);
    // On a route that does not require the store the call is claimed here, and the landed claim is dropped too.
    swallow = 1;
    const vf = await g.begin("n2:landed-fast");
    await dropsRun();
    ok(vf === "ok" && claimsIn().length === 0 && g._state().inFlight === 1, `on a route that does not require the store the call is claimed on this process and the unanswered claim is dropped (${vf}, left: ${claimsIn().join(",") || "none"})`);
    await g.release("n2:landed-fast");
    ok(await g.begin("n2:landed-fast") === "ok", "its retry after a release is claimed");
    await g.release("n2:landed-fast");
    // Another request holds the name: a call whose own claim is never answered leaves that claim alone.
    const holder = createReplayGuard();
    ok(await holder.begin("n2:held", undefined, { requireShared: true }) === "ok", "control: a first request claims the payment");
    const held = claimsIn().map((k) => `${k}=${kv.get(k)}`).join();
    swallow = 1;
    const vr = await createReplayGuard().begin("n2:held", undefined, { requireShared: true });
    await dropsRun();
    ok(vr === "unavailable" && claimsIn().map((k) => `${k}=${kv.get(k)}`).join() === held, `a second request whose claim is never answered is refused and the first request's claim is untouched (${vr})`);
    ok(await createReplayGuard().begin("n2:held", undefined, { requireShared: true }) === "inflight", "so the payment still reads in flight: it runs once");
    await holder.release("n2:held");
  } finally {
    clearInterval(keepQ);
    __setTestClient(null);
    delete process.env.SHARED_LIMITS_OP_MS; delete process.env.REPLAY_CLAIM_OP_MS;
  }
}

// ---- A3r. A store that stops answering mid-claim: refused after one bound ------
// The store answers the reads, then holds every command from the claim on.
// The claim passes its bound and the call is refused; the drop by token that
// follows is sent (on one connection it runs right after a claim that lands
// late) and not waited for, so the refusal comes one bound after the claim
// was sent, not one more bound for each name dropped.
{
  const BOUND = 1_000;
  const never = () => new Promise(() => {});
  const make = (hangOnNx) => {
    const kv = new Map();
    const s = { hung: false, dropAt: null, nx: 0 };
    s.client = {
      isReady: true,
      get: (k) => (s.hung ? never() : Promise.resolve(kv.get(k) ?? null)),
      set: (k, v, o = {}) => {
        if (s.hung) return never();
        if (o.NX && ++s.nx === hangOnNx) { s.hung = true; return never(); }
        if (o.NX && kv.has(k)) return Promise.resolve(null);
        kv.set(k, v); return Promise.resolve("OK");
      },
      del: () => never(),
      expire: () => never(),
      eval: () => { if (s.dropAt === null) s.dropAt = performance.now(); return never(); },
    };
    return s;
  };
  process.env.SHARED_LIMITS_OP_MS = "100";
  process.env.REPLAY_CLAIM_OP_MS = String(BOUND);
  const keepR = setInterval(() => {}, 1000); // a command bound alone does not hold the loop
  try {
    for (const [label, key, hangOnNx] of [
      ["its claim is the command never answered", "n2:mid-claim", 1],
      ["the claim of its legacy name is the command never answered", `t2:${"c".repeat(64)}:${"d".repeat(64)}`, 2],
    ]) {
      const s = make(hangOnNx);
      __setTestClient(s.client);
      const g = createReplayGuard();
      const t0 = performance.now();
      const v = await g.begin(key, undefined, { requireShared: true });
      const doneAt = performance.now();
      const ms = Math.round(doneAt - t0);
      const afterDrop = s.dropAt === null ? null : Math.round(doneAt - s.dropAt);
      ok(v === "unavailable" && ms >= BOUND - 50, `${label}: refused once the claim passes its ${BOUND} ms bound (${v} after ${ms} ms)`);
      ok(afterDrop !== null && afterDrop < BOUND / 2, `${label}: the drop by token is sent and the refusal does not wait on it (refused ${afterDrop ?? "-"} ms after the drop was sent)`);
      __setTestClient(null);
    }
  } finally {
    clearInterval(keepR);
    __setTestClient(null);
    delete process.env.SHARED_LIMITS_OP_MS; delete process.env.REPLAY_CLAIM_OP_MS;
  }
}

// ---- A3b. The store fails AFTER the claim landed ------------------------------
// A command that throws once the SET NX has claimed the key must not leave
// that claim behind: the buyer's retry of the same unused authorization would
// otherwise read "inflight" for the claim's whole life.
{
  const g = createReplayGuard();
  const store = new Map();
  let failOnce = false;
  const flaky = {
    isReady: true,
    get: async (k) => { if (failOnce && [...store.keys()].some((x) => x.includes(":f:"))) { failOnce = false; throw new Error("READONLY"); } return store.has(k) ? store.get(k) : null; },
    set: async (k, v, o = {}) => { if (o.NX && store.has(k)) return null; store.set(k, v); return "OK"; },
    del: async (k) => (store.delete(k) ? 1 : 0),
    expire: async () => 1,
  };
  __setTestClient(flaky);
  try {
    failOnce = true;
    ok(await g.begin("n2:partial", undefined, { requireShared: true }) === "unavailable", "a store error after the claim refuses the call");
    await new Promise((r) => setTimeout(r, 20)); // the drop is sent and not waited for
    ok(![...store.keys()].some((k) => k.includes(":f:")), `and drops the claim it took (left: ${[...store.keys()].join(",") || "none"})`);
    ok(await g.begin("n2:partial", undefined, { requireShared: true }) === "ok", "so the buyer's retry of the same authorization is claimed, not refused as in flight");
    await g.release?.("n2:partial");
  } finally {
    __setTestClient(null);
  }
}

// ---- A4. The Redis code path against an in-memory client ---------------------
// A minimal client with the commands the guard sends (GET, SET NX/EX, DEL,
// EXPIRE) and a hook that runs between two commands, so an interleaving that
// a real Redis allows can be placed exactly.
function memoryRedis() {
  const kv = new Map(); // key -> { v, exp (ms) }
  const live = (k) => { const e = kv.get(k); if (e && e.exp && e.exp <= Date.now()) { kv.delete(k); return null; } return e || null; };
  const c = {
    kv, between: null, sets: [],
    afterGet: null,
    async get(k) { const v = live(k)?.v ?? null; if (c.afterGet) { const f = c.afterGet; c.afterGet = null; await f(); } return v; },
    async set(k, v, o = {}) {
      if (o.NX && live(k)) return null;
      kv.set(k, { v, exp: o.EX ? Date.now() + o.EX * 1000 : 0 });
      c.sets.push({ k, ex: o.EX });
      if (c.between) { const f = c.between; c.between = null; await f(); }
      return "OK";
    },
    async del(k) {
      const had = kv.delete(k);
      if (c.between) { const f = c.between; c.between = null; await f(); }
      return had ? 1 : 0;
    },
    async expire(k, sec) { const e = live(k); if (!e) return 0; e.exp = Date.now() + sec * 1000; return 1; },
  };
  return c;
}
{
  // A re-send racing the first request's settle: with the consumed mark
  // written before the claim is dropped, the racing begin() reads either the
  // claim ("inflight") or the mark ("consumed"), never neither. The hook runs
  // the racing begin() right after settle's first write lands, whichever
  // command that is.
  const mem = memoryRedis();
  __setTestClient(mem);
  try {
    const g1 = createReplayGuard(), g2 = createReplayGuard();
    const k = "n:race";
    ok(await g1.begin(k) === "ok", "redis path: replica 1 claims the nonce");
    let raced = null;
    mem.between = async () => { raced = await g2.begin(k); };
    await g1.settle(k);
    ok(raced === "inflight" || raced === "consumed", `redis path: a begin() between settle's two writes is refused (got ${raced})`);
    ok(await g2.begin(k) === "consumed", "redis path: after settle the nonce reads consumed");
  } finally { __setTestClient(null); }
}
{
  // The consumed mark of a granted payment is held until its authorization
  // expires (plus a margin) when that is later than the guard's TTL: a
  // forgiven hang-up is granted without being settled, so the chain would
  // still accept the authorization.
  const mem = memoryRedis();
  __setTestClient(mem);
  try {
    const g = createReplayGuard({ ttlMs: 60 * 60 * 1000 });
    const now = Date.now();
    await g.begin("n:long");
    await g.settle("n:long", now, { validBeforeMs: now + 3 * 3600_000 });
    const ex = mem.sets.find((x) => x.k === "replay:c:n:long")?.ex;
    ok(ex >= Math.floor((3 * 3600_000 + CONSUMED_VALIDITY_MARGIN_MS) / 1000) - 1, `redis path: a 3 h authorization keeps its consumed mark past its validBefore (EX ${ex} s)`);
    await g.begin("n:short");
    await g.settle("n:short", now, { validBeforeMs: now + 300_000 });
    ok(mem.sets.find((x) => x.k === "replay:c:n:short")?.ex === 3600, "redis path: a 300 s authorization keeps the guard's 1 h TTL (the longer of the two)");
  } finally { __setTestClient(null); }
}
{
  // The same on the per-process path, with an injected clock.
  const g = createReplayGuard({ ttlMs: 1000 });
  await g.begin("n:held", 0);
  await g.settle("n:held", 0, { validBeforeMs: 10_000 });
  ok(await g.begin("n:held", 5_000) === "consumed", "local path: past the TTL but before validBefore the mark holds");
  ok(await g.begin("n:held", 10_000 + CONSUMED_VALIDITY_MARGIN_MS - 1) === "consumed", "local path: and through the margin after validBefore");
  const g2 = createReplayGuard({ ttlMs: 1000 });
  await g2.begin("n:held", 0);
  await g2.settle("n:held", 0, { validBeforeMs: 10_000 });
  ok(await g2.begin("n:held", 10_000 + CONSUMED_VALIDITY_MARGIN_MS + 1) === "ok", "local path: past validBefore plus the margin the key is free (the chain refuses it now)");
  // An entry held long at the head does not keep a shorter one behind it alive.
  const g3 = createReplayGuard({ ttlMs: 1000 });
  await g3.begin("n:a", 0); await g3.settle("n:a", 0, { validBeforeMs: 1e9 });
  await g3.begin("n:b", 0); await g3.settle("n:b", 0);
  ok(await g3.begin("n:b", 2_000) === "ok" && await g3.begin("n:a", 2_000) === "consumed", "local path: each entry expires on its own time");
}
{
  const cred = (auth) => fakeReq({ "payment-signature": Buffer.from(JSON.stringify({ payload: { authorization: auth } })).toString("base64") });
  ok(paymentValidBeforeMs(cred({ nonce: "0x1", validBefore: "1900000000" })) === 1_900_000_000_000, "paymentValidBeforeMs reads the signed validBefore (seconds) as ms");
  ok(paymentValidBeforeMs(cred({ nonce: "0x1" })) === null && paymentValidBeforeMs(cred({ nonce: "0x1", validBefore: "-5" })) === null && paymentValidBeforeMs(cred({ nonce: "0x1", validBefore: "1e9" })) === null, "no or malformed validBefore -> null (the guard's TTL applies)");
  ok(paymentValidBeforeMs(fakeReq({})) === null, "no payment header -> null");
  const far = paymentValidBeforeMs(cred({ nonce: "0x1", validBefore: "99999999999999999999" }));
  ok(Number.isFinite(far) && far > Date.now() + 50 * 365 * 24 * 3600_000, "an absurd validBefore is held for a century, never Infinity");
}

{
  // The x402 call site passes the authorization's validBefore for every
  // grant, and marks the ones that were settled (not grantedUnsettled in
  // src/hangup-settlement.js: a forgiven hang-up, a served first-call
  // allowance), whose hold the guard bounds; and it requires the shared claim on a
  // long-running route and whenever another container may be serving (the
  // booted cases are scripts/test-replay-store-outage.js; the hold read back
  // from Redis is scripts/test-replay-consumed-hold.js).
  const { readFileSync } = await import("node:fs");
  const server = serverSource();
  ok(server.includes("replayGuard.settle(replayKey, undefined, consumedHoldFor(req, { settled: !grantedUnsettled(req) }))"), "server.js holds every granted x402 payment's consumed mark while its authorization stays valid, and tells the guard which grants were settled (those are bounded)");
  const { grantedUnsettled } = await import("../src/hangup-settlement.js");
  const ticket = (granted) => ({ value: { granted, reason: granted ? null : "payer budget" }, enumerable: false });
  const settled = {}; // a connected buyer, settled
  const forgiven = Object.defineProperty({ __a402ClientGoneAt: 1 }, "__a402HangupTicket", ticket(true));
  const residual = Object.defineProperty({ __a402ClientGoneAt: 1 }, "__a402HangupTicket", ticket(true));
  Object.defineProperty(residual, "__a402SettleCheckedConnectedAt", { value: 2, enumerable: false }); // the charge was sent before the close
  const unforgiven = Object.defineProperty({ __a402ClientGoneAt: 1 }, "__a402HangupTicket", ticket(false));
  const allowance = { __a402Allowance: { state: "served" } };
  const inherited = Object.create({ __a402ClientGoneAt: 1, __a402Allowance: { state: "served" } });
  ok(grantedUnsettled(settled) === false && grantedUnsettled(residual) === false && grantedUnsettled(unforgiven) === false, "a settled grant, a residual-window hang-up (charge sent) and an unforgiven hang-up keep the default hold");
  ok(grantedUnsettled(forgiven) === true && grantedUnsettled(allowance) === true, "a forgiven hang-up and a served first-call allowance are held to validBefore");
  ok(grantedUnsettled(inherited) === false && grantedUnsettled(null) === false, "own properties only: an inherited flag never makes a grant read as unsettled");
  ok(/requireShared: sharedClaimRequired\(\{ longRunning: !!replayDef && isLongRunningSlug\(replayDef\.slug\), draining: drainSignal\(\)\.aborted \}\)/.test(server), "server.js requires the shared claim on a long-running route and whenever another container may serve (src/replay-topology.js)");
}

// ---- A4b. A SETTLED payment's consumed mark lasts while its authorization
// stays valid (plus the margin), on both stores, however far out its client
// signed validBefore (the hard bound is MAX_SETTLED_MARK_HOLD_MS from the
// settle): the cache reader takes a valid authorization the guard does not
// hold as its payer's proof. Its twin under the earlier key name lasts the
// same, and no longer than MAX_SETTLED_VALIDITY_HOLD_MS from the settle, so
// a far validBefore keeps one long-lived key per paid call. A payment with
// the stock five-minute expiry keeps exactly the default hold, and a settle
// sends the store the same commands whatever hold it asks for.
{
  const DAY = 24 * 3600_000;
  const signed = (validBefore) => fakeReq({ "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: "eip155:8453" }, payload: { authorization: { from: "0x" + "c".repeat(40), nonce: "0x" + randomBytes(32).toString("hex"), validAfter: "0", validBefore: String(validBefore) } } })).toString("base64") });
  const t0 = Date.now();
  const sec = (ms) => Math.floor(ms / 1000);
  const week = signed(sec(t0 + 7 * DAY)), century = signed(9999999999), stock = signed(sec(t0 + 300_000)), padded = signed("0".repeat(40) + sec(t0 + 7 * DAY));
  // Valid 31 days and a year: past the twin's bound, inside the mark's.
  const month = signed(sec(t0 + 31 * DAY)), year = signed(sec(t0 + 365 * DAY));
  ok(consumedHoldFor(week).settled === true && consumedHoldFor(week).validBeforeMs === sec(t0 + 7 * DAY) * 1000, "consumedHoldFor: a settled grant carries its authorization's validBefore, marked settled");
  ok(consumedHoldFor(week, { settled: false }).settled === false && consumedHoldFor(week, { settled: false }).validBeforeMs === sec(t0 + 7 * DAY) * 1000, "consumedHoldFor: a grant that was not settled carries it too, not marked settled");
  ok(consumedHoldFor(padded).validBeforeMs === sec(t0 + 7 * DAY) * 1000, "consumedHoldFor: a validBefore spelled with leading zeros (a uint256 the cache reader accepts) reads the same expiry");
  const mem = memoryRedis();
  __setTestClient(mem);
  try {
    const g = createReplayGuard();
    const exOf = (key) => { const { 1: id, 2: legacy } = key.split(":"); return [mem.sets.findLast((x) => x.k === `replay:c:n2:${id}`)?.ex, mem.sets.findLast((x) => x.k === `replay:c:n:${legacy}`)?.ex]; };
    const run = async (req, opts) => { const k = paymentReplayKey(req); await g.begin(k, t0); const before = mem.sets.length; await g.settle(k, t0, opts); return { k, cmds: mem.sets.length - before }; };
    const w = await run(week, consumedHoldFor(week));
    const wantWeek = Math.ceil((sec(t0 + 7 * DAY) * 1000 + CONSUMED_VALIDITY_MARGIN_MS - t0) / 1000);
    ok(exOf(w.k).every((ex) => ex >= wantWeek - 5 && ex <= wantWeek + 1), `redis path: a settled seven-day authorization keeps its consumed mark and its legacy twin until it expires plus the margin (EX ${exOf(w.k)} s, want about ${wantWeek})`);
    const bound = Math.ceil(MAX_SETTLED_VALIDITY_HOLD_MS / 1000), hard = Math.ceil(MAX_SETTLED_MARK_HOLD_MS / 1000);
    // Past the twin's bound: the mark itself lasts to the authorization's expiry, the twin for its bound.
    for (const [label, req, life] of [["31 days", month, 31 * DAY], ["a year", year, 365 * DAY]]) {
      const m = await run(req, consumedHoldFor(req));
      const want = Math.ceil((sec(t0 + life) * 1000 + CONSUMED_VALIDITY_MARGIN_MS - t0) / 1000);
      const [mark, twin] = exOf(m.k);
      ok(mark >= want - 5 && mark <= want + 1, `redis path: a settled authorization valid ${label} keeps its consumed mark until it expires plus the margin, past the twin's bound (EX ${mark} s, want about ${want})`);
      ok(twin <= bound && twin >= bound - 5, `redis path: and its twin under the earlier key name for that bound and no longer: one long-lived key (EX ${twin} s, bound ${bound})`);
    }
    const c = await run(century, consumedHoldFor(century));
    ok(exOf(c.k)[0] <= hard && exOf(c.k)[0] >= hard - 5 && exOf(c.k)[1] <= bound && exOf(c.k)[1] >= bound - 5, `redis path: a settled authorization valid for centuries keeps its mark for the hard bound and its twin for the twin's (EX ${exOf(c.k)} s, bounds ${hard} and ${bound})`);
    // (Another payment: the twin is written only where no entry stands.)
    const live = signed(9999999999);
    const u = await run(live, consumedHoldFor(live, { settled: false }));
    ok(exOf(u.k).every((ex) => ex > hard), `redis path: one as long granted without a settle is held to its validBefore plus the margin under both names (EX ${exOf(u.k)} s)`);
    const st = await run(stock, consumedHoldFor(stock));
    ok(exOf(st.k).every((ex) => ex === Math.ceil(SETTLED_HOLD_MS / 1000)), `redis path: a settled stock five-minute payment keeps exactly the default hold (EX ${exOf(st.k)} s)`);
    const plain = signed(sec(t0 + 300_000));
    const pl = await run(plain, {});
    ok(w.cmds === pl.cmds && c.cmds === pl.cmds && st.cmds === pl.cmds, `redis path: a longer hold is a longer TTL on the same writes, no extra command (${w.cmds}, ${c.cmds}, ${st.cmds} vs ${pl.cmds})`);
    // Another replica (no local mark) reads the store's mark near the expiry.
    const g2 = createReplayGuard();
    ok(await g2.held(w.k) === "consumed" && await g2.begin(w.k) === "consumed", "redis path: another replica reads the seven-day authorization as consumed");
  } finally { __setTestClient(null); }
  // Per-process store, injected clock.
  const g = createReplayGuard();
  const settleAt0 = async (req, opts) => { const k = paymentReplayKey(req); await g.begin(k, t0); await g.settle(k, t0, opts); return k; };
  const kw = await settleAt0(week, consumedHoldFor(week));
  const expiry = sec(t0 + 7 * DAY) * 1000;
  ok(await g.begin(kw, t0 + SETTLED_HOLD_MS + 1) === "consumed" && await g.begin(kw, expiry - 300_000) === "consumed" && await g.held(kw, expiry - 1) === "consumed", "local path: a settled seven-day authorization reads consumed past the default hold, five minutes before it expires, and at its last second");
  ok(await g.begin(kw, expiry + CONSUMED_VALIDITY_MARGIN_MS + 1) === "ok", "local path: past its validBefore plus the margin the key is free (the chain refuses it by then)");
  for (const [label, req, life] of [["31 days", month, 31 * DAY], ["a year", year, 365 * DAY]]) {
    const km = await settleAt0(req, consumedHoldFor(req));
    const end = sec(t0 + life) * 1000;
    ok(await g.held(km, t0 + MAX_SETTLED_VALIDITY_HOLD_MS + 1) === "consumed" && await g.held(km, end - 300_000) === "consumed" && await g.held(km, end - 1) === "consumed" && await g.begin(km, end + CONSUMED_VALIDITY_MARGIN_MS + 1) === "ok", `local path: a settled authorization valid ${label} reads consumed past the twin's bound, five minutes before it expires and at its last second, and is free past its validBefore plus the margin`);
  }
  const kc = await settleAt0(century, consumedHoldFor(century));
  ok(await g.begin(kc, t0 + MAX_SETTLED_MARK_HOLD_MS - 1) === "consumed" && await g.begin(kc, t0 + MAX_SETTLED_MARK_HOLD_MS + 1) === "ok", "local path: a settled authorization valid for centuries is held for the hard bound and let go after it");
  const ks = await settleAt0(stock, consumedHoldFor(stock));
  ok(await g.begin(ks, t0 + SETTLED_HOLD_MS - 1) === "consumed" && await g.begin(ks, t0 + SETTLED_HOLD_MS + 1) === "ok", "local path: a settled stock five-minute payment is held for exactly the default hold");
  ok(MAX_SETTLED_VALIDITY_HOLD_MS >= 7 * DAY + CONSUMED_VALIDITY_MARGIN_MS && MAX_SETTLED_VALIDITY_HOLD_MS <= 366 * DAY, "the twin's bound covers a seven-day authorization and is under a year");
  // The mark's hard bound is the furthest a validBefore is read, and the epoch
  // is inside it: an authorization signed valid from the epoch (the stock
  // client's) that settled is still held when the cache reader meets it.
  ok(MAX_SETTLED_MARK_HOLD_MS === MAX_VALIDITY_HOLD_MS && MAX_SETTLED_MARK_HOLD_MS > Date.now() + 10 * 365 * DAY, `the mark's hard bound is the furthest a validBefore is read, and longer than the time since the epoch (${Math.round(MAX_SETTLED_MARK_HOLD_MS / (365 * DAY))} years)`);
  // A long-held mark is not the first one out when the per-process store
  // fills with default-hold marks written after it, and it does not keep
  // their expired entries in the store.
  {
    const small = createReplayGuard({ maxEntries: 4 });
    const kl = paymentReplayKey(week);
    await small.begin(kl, t0); await small.settle(kl, t0, consumedHoldFor(week));
    for (let i = 0; i < 12; i++) { await small.begin(`n:fill${i}`, t0); await small.settle(`n:fill${i}`, t0); }
    ok(await small.held(kl, t0 + 1) === "consumed", "local path: twelve later default-hold marks in a store of four do not push out the long-held one");
    ok(small._state().consumed <= 8, `local path: the store stays bounded (${small._state().consumed} entries, at most four of each kind)`);
    await small.begin("n:late", t0 + SETTLED_HOLD_MS + 1);
    ok(small._state().consumed === 1 && await small.held(kl, t0 + SETTLED_HOLD_MS + 1) === "consumed", `local path: expired default-hold marks are pruned behind a long-held one (${small._state().consumed} left)`);
    await small.release("n:late");
    // And once the long-held mark itself has expired, the next claim prunes it too.
    await small.begin("n:later", t0 + MAX_SETTLED_VALIDITY_HOLD_MS + SETTLED_HOLD_MS);
    ok(small._state().consumed === 0, `local path: an expired long-held mark is pruned from its own map (${small._state().consumed} left)`);
    await small.release("n:later");
  }
  // The bounds in words, as /privacy and /.well-known/x402 print them
  // (scripts/test-legal-claims.js and scripts/test-discovery.js read the pages).
  {
    const { settledValidityHoldText, settledMarkHoldText } = await import("../src/replay-guard.js");
    ok(settledMarkHoldText() === `${MAX_SETTLED_MARK_HOLD_MS / (365 * DAY)} years` && settledValidityHoldText() === `${MAX_SETTLED_VALIDITY_HOLD_MS / DAY} days`, `the bounds read in words as the figures the guard enforces (${settledMarkHoldText()}; ${settledValidityHoldText()})`);
  }
}

// ---- A5. Payer- and network-scoped keys on the Redis path, and the deploy
// window: an earlier build keyed on the nonce alone ("n:" + sha256 of
// "<v1 network>:<nonce>") and wrote a bare timestamp there.
{
  const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40);
  const keyOf = (o) => paymentReplayKey(fakeReq({ "x-payment": evmCred(o) }));
  const legacyName = (k) => "n:" + k.split(":")[2];
  const mem = memoryRedis();
  __setTestClient(mem);
  try {
    const g1 = createReplayGuard(), g2 = createReplayGuard();
    const ka = keyOf({ nonce: "0x51", from: A }), kb = keyOf({ nonce: "0x51", from: B });
    ok(await g1.begin(ka) === "ok", "redis path: payer A claims nonce 0x51");
    ok(await g2.begin(kb) === "ok", "redis path: payer B signing the same nonce is accepted while A is in flight");
    ok(await g2.begin(ka) === "inflight", "redis path: payer A's same nonce on another replica is refused (inflight)");
    await g1.settle(ka);
    await g2.settle(kb);
    ok(await g2.begin(ka) === "consumed", "redis path: payer A's same nonce after settle is refused (consumed)");
    ok(await g1.begin(kb) === "consumed", "redis path: payer B's same nonce after settle is refused (consumed)");
    const kc = keyOf({ nonce: "0x52", from: A }), kd = keyOf({ nonce: "0x52", from: A, network: "eip155:137" });
    ok(await g1.begin(kc) === "ok" && await g2.begin(kd) === "ok", "redis path: same payer and nonce on two networks are both accepted");
    await g1.release(kc); await g2.release(kd);
    const kc2 = keyOf({ nonce: "0x53", from: A });
    ok(await g1.begin(kc2) === "ok", "redis path: a fresh nonce claims");
    await g1.settle(kc2);
    ok(await g1.begin(keyOf({ nonce: "0x53", from: B })) === "ok", "redis path: another payer's same nonce is accepted after the first one settled");

    // A settle that completes between a begin()'s consumed read and its claim:
    // the claim succeeds (the settle dropped its own), and the consumed mark
    // read again under the claim refuses the re-send.
    const kr = keyOf({ nonce: "0x5f", from: A });
    ok(await g1.begin(kr) === "ok", "redis path: replica 1 claims a payment");
    mem.afterGet = async () => { await g1.settle(kr); };
    ok(await g2.begin(kr) === "consumed", "redis path: a settle that lands between a re-send's read and its claim is still seen (consumed)");

    // Deploy window, earlier build first: its claim and its consumed mark
    // (bare timestamps at the legacy name) are honored for the same credential.
    const ke = keyOf({ nonce: "0x61", from: A });
    await mem.set("replay:f:" + legacyName(ke), String(Date.now()), { NX: true, EX: 120 });
    ok(await g1.begin(ke) === "inflight", "deploy window: a payment an earlier build holds in flight is refused (inflight)");
    ok(!mem.kv.has("replay:f:" + ke.split(":").slice(0, 2).join(":")), "deploy window: and the refused claim is given back");
    const kf = keyOf({ nonce: "0x62", from: A });
    await mem.set("replay:c:" + legacyName(kf), String(Date.now()), { EX: 3600 });
    ok(await g1.begin(kf) === "consumed", "deploy window: a payment an earlier build consumed is refused (consumed)");
    // This build first: an earlier build still running checks any entry at
    // the legacy name, so this build writes its claim and its consumed mark
    // there as well, and drops only its own tagged entry.
    const kg = keyOf({ nonce: "0x63", from: A });
    ok(await g1.begin(kg) === "ok", "deploy window: this build claims a payment");
    ok(Boolean(await mem.get("replay:f:" + legacyName(kg))), "deploy window: an earlier build sees that claim at the legacy name");
    await g1.settle(kg);
    ok(Boolean(await mem.get("replay:c:" + legacyName(kg))), "deploy window: an earlier build sees the consumed mark at the legacy name");
    ok(!(await mem.get("replay:f:" + legacyName(kg))), "deploy window: the tagged legacy claim is dropped on settle");
    const kh = keyOf({ nonce: "0x64", from: A });
    await g1.begin(kh); await g1.release(kh);
    ok(!(await mem.get("replay:f:" + legacyName(kh))), "deploy window: a release drops the tagged legacy claim");
    // A tagged legacy entry (another payer's, written by this build) is not a
    // refusal for a different payer.
    ok(await g2.begin(keyOf({ nonce: "0x63", from: B })) === "ok", "deploy window: another payer's tagged legacy mark does not refuse this payer");
    // An earlier build's claim on the legacy name is never deleted by this build.
    const ki = keyOf({ nonce: "0x65", from: A });
    await mem.set("replay:f:" + legacyName(ki), "12345", { EX: 120 });
    await g1.release(ki);
    ok((await mem.get("replay:f:" + legacyName(ki))) === "12345", "deploy window: an earlier build's claim is left to its owner");
  } finally { __setTestClient(null); }
}

// ---- A6. A payment with no parseable nonce (a signed Solana transaction, an
// Algorand group) keys on its signed payload, not on the echoed offer around
// it: the copies the v1-accept translation folds (a surplus price alias, the
// Algorand full-hash network id), and a reordered or padded offer block, are
// one payment to the guard, read in the order the server reads them (intake
// canonicalization, then the key, then the translation).
{
  const { canonicalizePaymentHeaders, decodePaymentHeader, encodePaymentHeader } = await import("../src/payment-header.js");
  const { translateV1Accepts } = await import("../src/x402-v1-accepts.js");
  const { paymentReplayKeyAsync } = await import("../src/replay-guard.js");
  const { ALGORAND_MAINNET_CAIP2, ALGORAND_MAINNET_LEGACY_CAIP2 } = await import("../src/avm-network.js");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const keyAtIntake = async (header) => { const h = { "payment-signature": header }; canonicalizePaymentHeaders({ headers: h }); return paymentReplayKeyAsync(fakeReq(h)); };
  const translated = (header) => { const t = translateV1Accepts(decodePaymentHeader(header)); return t ? encodePaymentHeader(t.payload) : header; };
  const svmAccepted = { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "1000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "So11111111111111111111111111111111111111112", maxTimeoutSeconds: 60, extra: { feePayer: "FeePayer1111111111111111111111111111111111" } };
  const svmPayload = { transaction: Buffer.from("one signed transaction").toString("base64") };
  const svm = b64({ x402Version: 2, accepted: svmAccepted, payload: svmPayload });
  const svmAlias = b64({ x402Version: 2, accepted: { ...svmAccepted, maxAmountRequired: "1000" }, payload: svmPayload });
  const svmReordered = b64({ payload: svmPayload, accepted: Object.fromEntries(Object.entries(svmAccepted).reverse()), x402Version: 2 });
  const avmAccepted = { scheme: "exact", network: ALGORAND_MAINNET_CAIP2, amount: "1000", asset: "31566704", payTo: "ALGOPAYTO", maxTimeoutSeconds: 60 };
  const avmPayload = { paymentGroup: ["c2lnbmVkIGdyb3Vw", "ZmVlIHR4bg=="], paymentIndex: 0 };
  const avm = b64({ x402Version: 2, accepted: avmAccepted, payload: avmPayload });
  const avmLegacyNet = b64({ x402Version: 2, accepted: { ...avmAccepted, network: ALGORAND_MAINNET_LEGACY_CAIP2 }, payload: avmPayload });
  ok(translated(svmAlias) === translated(svm) && translated(avmLegacyNet) === translated(avm), "nonce-less: the translation folds each copy to the bytes of the original (one payment at the paywall)");
  // The identity the guard claims under (a key's last part is the name an
  // earlier build used, the header's own hash, which differs per copy).
  const idOf = (k) => String(k).split(":").slice(0, 2).join(":");
  const kSvm = await keyAtIntake(svm), kAvm = await keyAtIntake(avm);
  ok(idOf(await keyAtIntake(svmAlias)) === idOf(kSvm), "nonce-less: a surplus price alias copy of one Solana payment keys as the original");
  ok(idOf(await keyAtIntake(avmLegacyNet)) === idOf(kAvm), "nonce-less: an Algorand payment re-sent under the full-hash network id keys as the original");
  ok(idOf(await keyAtIntake(svmReordered)) === idOf(kSvm), "nonce-less: a reordered copy of the offer block keys as the original");
  ok(idOf(kSvm) !== idOf(kAvm) && idOf(await keyAtIntake(b64({ x402Version: 2, accepted: svmAccepted, payload: { transaction: Buffer.from("another signed transaction").toString("base64") } }))) !== idOf(kSvm),
    "nonce-less: two signed payloads are two payments");
  ok(String(kSvm).startsWith("t2:") && paymentReplayKey(fakeReq({ "x-payment": Buffer.from("not json at all").toString("base64") })).startsWith("c:"), "nonce-less: a transaction field that does not decode keys as t2: on its bytes, bytes that do not decode as a header keep the raw identity");
  ok(String(paymentReplayKey(fakeReq({ "x-payment": b64({ x402Version: 2, accepted: svmAccepted, payload: { other: "field" } }) }))).startsWith("p2:"), "nonce-less: a payload with no transaction field keys as p2:");
  {
    const g = createReplayGuard();
    ok(await g.begin(kSvm) === "ok" && await g.begin(await keyAtIntake(svmAlias)) === "inflight" && await g.begin(await keyAtIntake(svmReordered)) === "inflight",
      "nonce-less: while one copy runs, the alias and reordered copies are refused in flight (one handler run per signed payment)");
    await g.settle(kSvm);
    ok(await g.begin(await keyAtIntake(svmAlias)) === "consumed", "nonce-less: after it settles, the alias copy is refused consumed");
  }
  // The deploy window: an earlier build keyed this payment on its header's
  // own hash ("c:"); its claim and its consumed mark are honored, and this
  // build writes its own there, tagged.
  const mem = memoryRedis();
  __setTestClient(mem);
  try {
    const g = createReplayGuard();
    const rawOf = (k) => "c:" + String(k).split(":")[2];
    const ka = await keyAtIntake(svmAlias);
    await mem.set("replay:f:" + rawOf(ka), String(Date.now()), { NX: true, EX: 120 });
    ok(await g.begin(ka) === "inflight", "nonce-less deploy window: a copy an earlier build holds in flight is refused");
    const kb = await keyAtIntake(avm);
    ok(await g.begin(kb) === "ok" && Boolean(await mem.get("replay:f:" + rawOf(kb))), "nonce-less deploy window: this build's claim is visible to an earlier build");
    ok(await g.begin(await keyAtIntake(avmLegacyNet)) === "inflight", "nonce-less redis path: the full-hash copy is refused while the original runs");
    await g.settle(kb);
    ok(Boolean(await mem.get("replay:c:" + rawOf(kb))) && await g.begin(await keyAtIntake(avmLegacyNet)) === "consumed", "nonce-less redis path: the consumed mark covers both copies and an earlier build's name");
  } finally { __setTestClient(null); }
}

// ---- A6b. The deploy window when a build derives a family's identity another
// way: both builds write their primary's name, tagged, at the hash of the
// header itself, so an entry there under another primary of the SAME family
// is this very header, held by the other build. Another header in the family
// is another payment, and an entry tagged by another family never matches.
{
  const { createHash } = await import("node:crypto");
  const { paymentReplayKeyAsync } = await import("../src/replay-guard.js");
  const sha = (x) => createHash("sha256").update(x).digest("hex");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const permit2 = (nonce) => b64({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { signature: "0x" + "5".repeat(130), permit2Authorization: { from: "0x" + "a".repeat(40), nonce, deadline: "1999999999", permitted: { token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "1000" } } } });
  const svm = (tx) => b64({ x402Version: 2, accepted: { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, payload: { transaction: Buffer.from(tx).toString("base64") } });
  // One header per family under this build's key, and the key a build that
  // derives the identity another way would give the same header (same last
  // part: the header's own hash). A Stellar key is written out: its identity
  // needs a signed envelope (scripts/test-stellar-nonce-claim.js reads one).
  const keyOf = async (header) => paymentReplayKeyAsync(fakeReq({ "payment-signature": header }));
  const families = {
    p2: [await keyOf(permit2("71")), await keyOf(permit2("72"))],
    t2: [await keyOf(svm("signed transaction one")), await keyOf(svm("signed transaction two"))],
    s2: [`s2:${sha("stellar entries one")}:${sha("stellar header one")}`, `s2:${sha("stellar entries two")}:${sha("stellar header two")}`],
  };
  ok(Object.entries(families).every(([f, ks]) => ks.every((k) => new RegExp(`^${f}:[0-9a-f]{64}:[0-9a-f]{64}$`).test(String(k))) && ks[0] !== ks[1]), `setup: a Permit2, a signed-transaction and a Stellar key, two payments each (${Object.values(families).map((ks) => String(ks[0]).slice(0, 3)).join(" ")})`);
  const otherShape = (key) => { const [f, id, raw] = String(key).split(":"); return `${f}:${sha(`another derivation\n${id}`)}:${raw}`; };
  const primaryOf = (key) => String(key).split(":").slice(0, 2).join(":");
  const legacyOf = (key) => "c:" + String(key).split(":")[2];
  for (const [family, [key, other]] of Object.entries(families)) {
    const mem = memoryRedis();
    __setTestClient(mem);
    try {
      const earlier = createReplayGuard(), current = createReplayGuard();
      const old = otherShape(key);
      ok(primaryOf(old) !== primaryOf(key) && legacyOf(old) === legacyOf(key), `${family} setup: the two derivations name one header under two primaries`);
      // In flight on the other build: refused here, the refused claim given
      // back, the other build's claim left to it; released there, accepted here.
      ok(await earlier.begin(old) === "ok", `${family} derivation change: the other build claims the payment`);
      const theirs = await mem.get("replay:f:" + legacyOf(key));
      ok(await current.held(key) === "inflight" && await current.begin(key) === "inflight", `${family} derivation change: the same header is refused while the other build runs it (inflight)`);
      ok(!mem.kv.has("replay:f:" + primaryOf(key)) && await mem.get("replay:f:" + legacyOf(key)) === theirs, `${family} derivation change: the refused claim is given back and the other build's claim is left to it`);
      ok(await current.begin(other) === "ok", `${family} derivation change: another payment of the family is accepted meanwhile`);
      await current.release(other);
      await earlier.release(old);
      ok(await current.held(key) === null && await current.begin(key) === "ok", `${family} derivation change: once the other build releases it, the same header is accepted (a retry is never held)`);
      await current.release(key);
      // Consumed on the other build: refused here for as long as the mark lives.
      ok(await earlier.begin(old) === "ok", `${family} derivation change: the other build claims it again`);
      await earlier.settle(old);
      ok(await current.held(key) === "consumed" && await current.begin(key) === "consumed", `${family} derivation change: the same header is refused after the other build granted it (consumed)`);
      ok(!mem.kv.has("replay:f:" + primaryOf(key)), `${family} derivation change: a refused re-send leaves no claim behind`);
      ok(await current.begin(other) === "ok", `${family} derivation change: another payment of the family is still accepted`);
      await current.settle(other);
      // The other direction: this build first, the other derivation second.
      const third = `${family}:${sha(`third ${family}`)}:${sha(`third header ${family}`)}`;
      ok(await current.begin(third) === "ok" && await earlier.begin(otherShape(third)) === "inflight", `${family} derivation change: a payment this build runs is refused under the other derivation`);
      await current.settle(third);
      ok(await earlier.begin(otherShape(third)) === "consumed", `${family} derivation change: and refused consumed once this build granted it`);
    } finally { __setTestClient(null); }
    // An entry tagged by another family at the same header hash never matches,
    // nor does one this key's own primary tagged with nothing at the primary.
    for (const foreign of [...Object.keys(families).filter((f) => f !== family), "n2", "c", "zz"]) {
      const mem2 = memoryRedis();
      __setTestClient(mem2);
      try {
        const g = createReplayGuard();
        const tag = `v2|${foreign}:${sha(`foreign ${foreign}`)}`;
        await mem2.set("replay:c:" + legacyOf(key), tag, { EX: 3600 });
        await mem2.set("replay:f:" + legacyOf(key), `${tag}|token`, { EX: 120 });
        ok(await g.held(key) === null && await g.begin(key) === "ok", `${family}: an entry tagged by ${foreign} at the same header hash never refuses it`);
        await g.release(key);
      } finally { __setTestClient(null); }
    }
    const mem3 = memoryRedis();
    __setTestClient(mem3);
    try {
      const g = createReplayGuard();
      await mem3.set("replay:c:" + legacyOf(key), `v2|${primaryOf(key)}`, { EX: 3600 });
      await mem3.set("replay:f:" + legacyOf(key), `v2|${primaryOf(key)}|token`, { EX: 120 });
      ok(await g.held(key) === null && await g.begin(key) === "ok", `${family}: a tagged twin of this key's own primary, with nothing at the primary, does not refuse it`);
      await g.release(key);
      await mem3.set("replay:c:" + legacyOf(key), "v2|", { EX: 3600 });
      ok(await g.begin(key) === "ok", `${family}: a tag that names no primary does not refuse it`);
      await g.release(key);
    } finally { __setTestClient(null); }
  }
  // A nonce key's legacy name is shared by every payer that signs the nonce:
  // a tagged entry there under another primary is another payer's, in flight
  // or consumed, whatever derivation wrote it.
  {
    const mem = memoryRedis();
    __setTestClient(mem);
    try {
      const g = createReplayGuard();
      const kn = paymentReplayKey(fakeReq({ "x-payment": evmCred({ nonce: "0x7a", from: "0x" + "c".repeat(40) }) }));
      const name = "n:" + kn.split(":")[2];
      await mem.set("replay:c:" + name, `v2|n2:${sha("another payer")}`, { EX: 3600 });
      await mem.set("replay:f:" + name, `v2|n2:${sha("another payer")}|token`, { EX: 120 });
      ok(await g.held(kn) === null && await g.begin(kn) === "ok", "nonce key: another primary's tagged entries at the shared nonce name never refuse this payer");
      await g.settle(kn);
      ok(await g.begin(kn) === "consumed", "nonce key: and its own settle still refuses its re-send");
    } finally { __setTestClient(null); }
  }
}

// ---- A7. A real signed Solana transaction and a real Algorand group key on
// what the chain consumes (the message bytes; the group id or transaction
// id), so fields the facilitator ignores, a deeply nested filler, a rewritten
// signature section or a network alias cannot give one payment two identities.
{
  const k = await import("@solana/kit");
  const { default: algosdk } = await import("algosdk");
  const { paymentReplayKeyAsync } = await import("../src/replay-guard.js");
  const { ALGORAND_MAINNET_CAIP2, ALGORAND_MAINNET_LEGACY_CAIP2 } = await import("../src/avm-network.js");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const idOf = (k2) => String(k2).split(":").slice(0, 2).join(":");
  const keyOf = async (o) => paymentReplayKeyAsync(fakeReq({ "payment-signature": b64(o) }));
  const deep = (n) => { let v = 1; for (let i = 0; i < n; i++) v = { v }; return v; };

  // Solana: the buyer partially signs; the fee payer (account 0) is the
  // facilitator's and its slot arrives empty.
  const payer = await k.generateKeyPairSigner(), feePayer = await k.generateKeyPairSigner();
  const svmTx = async (memo, signer = payer) => {
    const msg = k.pipe(k.createTransactionMessage({ version: 0 }),
      (m) => k.setTransactionMessageFeePayer(feePayer.address, m),
      (m) => k.setTransactionMessageLifetimeUsingBlockhash({ blockhash: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY", lastValidBlockHeight: 10n }, m),
      (m) => k.appendTransactionMessageInstruction({ programAddress: k.address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), accounts: [{ address: signer.address, role: k.AccountRole.READONLY_SIGNER }], data: new TextEncoder().encode(memo) }, m));
    return k.getBase64EncodedWireTransaction(await k.partiallySignTransaction([signer.keyPair], k.compileTransaction(msg)));
  };
  const tx1 = await svmTx("pay one"), tx2 = await svmTx("pay two");
  const svmAccepted = { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "1000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "So11111111111111111111111111111111111111112", maxTimeoutSeconds: 60, extra: { feePayer: feePayer.address } };
  const svm = (payload, accepted = svmAccepted) => keyOf({ x402Version: 2, accepted, payload });
  const s0 = await svm({ transaction: tx1 });
  ok(String(s0).startsWith("t2:"), "chain tx: a decodable Solana transaction keys as t2:");
  const svmCopies = [
    await svm({ transaction: tx1, pad: 1 }), await svm({ transaction: tx1, pad: 2 }), await svm({ pad: "x".repeat(500), transaction: tx1 }),
    await svm({ transaction: tx1, pad: deep(200) }), await svm({ transaction: tx1, pad: deep(40) }),
    await svm({ transaction: tx1 }, { ...svmAccepted, network: "solana" }),
  ];
  ok(svmCopies.every((x) => idOf(x) === idOf(s0)), `chain tx: junk keys, deep nesting and a network alias around one Solana transaction are one identity (${svmCopies.map((x) => String(x).slice(0, 3)).join(",")})`);
  // The fee payer's slot (signature 0) filled with bytes: the message is the same.
  const raw = Buffer.from(tx1, "base64"); raw.fill(7, 1, 65);
  ok(idOf(await svm({ transaction: raw.toString("base64") })) === idOf(s0), "chain tx: rewriting the empty fee-payer signature slot does not change the identity");
  // A copy without base64 padding decodes to the same bytes (padding exists
  // when the wire length is not a multiple of three; the memo below makes it so).
  const padded = await svmTx("pay one!");
  ok(/=$/.test(padded) || /=$/.test(tx1), "chain tx: a transaction with base64 padding exists for the next check");
  const pt = /=$/.test(padded) ? padded : tx1;
  ok(idOf(await svm({ transaction: pt.replace(/=+$/, "") })) === idOf(await svm({ transaction: pt })), "chain tx: an unpadded base64 copy keys as the original");
  ok(idOf(await svm({ transaction: tx2 })) !== idOf(s0), "chain tx: two signed Solana transactions are two identities");
  ok(idOf(await svm({ transaction: await svmTx("pay one", feePayer) })) !== idOf(s0), "chain tx: the same memo from another signer is another identity");
  {
    const big = await svm({ transaction: "A".repeat(7000) });
    ok(String(big).startsWith("t2:") && idOf(big) !== idOf(s0) && idOf(await svm({ transaction: "A".repeat(7000), pad: deep(20) })) === idOf(big),
      "chain tx: an oversized transaction is not decoded and keys on its bytes, not the payload around it");
  }

  // Algorand: a grouped payment (buyer's signed transfer + the facilitator's
  // unsigned fee transaction) and an ungrouped one.
  const buyer = algosdk.generateAccount(), fac = algosdk.generateAccount();
  const sp = { fee: 0n, firstValid: 100n, lastValid: 1100n, genesisHash: Buffer.from("wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=", "base64"), genesisID: "mainnet-v1.0", minFee: 1000n, flatFee: true };
  const xfer = (amount, note = "a") => algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: buyer.addr, receiver: fac.addr, amount, assetIndex: 31566704, note: new TextEncoder().encode(note), suggestedParams: sp });
  const feeTxn = () => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: fac.addr, receiver: fac.addr, amount: 0, suggestedParams: { ...sp, fee: 2000n } });
  const grouped = (amount) => { const [a, b] = algosdk.assignGroupID([xfer(amount), feeTxn()]); return [Buffer.from(a.signTxn(buyer.sk)).toString("base64"), Buffer.from(algosdk.encodeUnsignedTransaction(b)).toString("base64")]; };
  const g1 = grouped(1000), g2 = grouped(2000);
  const avmAccepted = { scheme: "exact", network: ALGORAND_MAINNET_CAIP2, amount: "1000", asset: "31566704", payTo: "ALGOPAYTO", maxTimeoutSeconds: 60 };
  const avm = (payload, accepted = avmAccepted) => keyOf({ x402Version: 2, accepted, payload });
  const a0 = await avm({ paymentGroup: g1, paymentIndex: 0 });
  ok(String(a0).startsWith("t2:"), "chain tx: a decodable Algorand group keys as t2:");
  const avmCopies = [
    await avm({ paymentGroup: g1, paymentIndex: 0, pad: 1 }), await avm({ paymentGroup: g1, paymentIndex: 0, pad: 2 }),
    await avm({ paymentGroup: g1, paymentIndex: 0, pad: deep(200) }), await avm({ paymentGroup: g1, paymentIndex: 1 }),
    await avm({ paymentGroup: g1, paymentIndex: 0 }, { ...avmAccepted, network: ALGORAND_MAINNET_LEGACY_CAIP2 }),
  ];
  ok(avmCopies.every((x) => idOf(x) === idOf(a0)), `chain tx: junk keys, deep nesting, another member's index and the full-hash network id around one Algorand group are one identity (${avmCopies.map((x) => String(x).slice(0, 3)).join(",")})`);
  ok(idOf(await avm({ paymentGroup: g2, paymentIndex: 0 })) !== idOf(a0), "chain tx: two Algorand groups are two identities");
  const lone1 = Buffer.from(xfer(1000, "lone").signTxn(buyer.sk)).toString("base64"), lone2 = Buffer.from(xfer(1000, "other").signTxn(buyer.sk)).toString("base64");
  const l0 = await avm({ paymentGroup: [lone1], paymentIndex: 0 });
  ok(String(l0).startsWith("t2:") && idOf(await avm({ paymentGroup: [lone1], paymentIndex: 0, pad: [deep(30)] })) === idOf(l0), "chain tx: an ungrouped Algorand payment keys on its transaction id, padding aside");
  ok(idOf(await avm({ paymentGroup: [lone2], paymentIndex: 0 })) !== idOf(l0) && idOf(l0) !== idOf(a0), "chain tx: two ungrouped Algorand payments are two identities");
  ok(idOf(await avm({ paymentGroup: [lone1, lone2], paymentIndex: 1 })) === idOf(await avm({ paymentGroup: [lone2], paymentIndex: 0 })), "chain tx: the identity is read at paymentIndex, the transaction the facilitator settles");
  ok(!String(await avm({ paymentGroup: g1, paymentIndex: 5 })).startsWith("t2:") && !String(await avm({ paymentGroup: Array(17).fill(g1[0]), paymentIndex: 0 })).startsWith("t2:"), "chain tx: an out-of-range index or an oversized group is not decoded");
  ok(idOf(a0) !== idOf(s0), "chain tx: a Solana and an Algorand payment are two identities");

  // A transaction field that does not decode keys on its bytes, whatever is
  // nested beside it; a payload with no transaction field keeps the payload
  // key, and nesting past the depth bound there keys on the raw credential.
  {
    const u0 = await keyOf({ x402Version: 2, accepted: svmAccepted, payload: { transaction: "bm90IGEgdHg=" } });
    const uCopies = [deep(20), deep(40), deep(200)].map((pad) => keyOf({ x402Version: 2, accepted: svmAccepted, payload: { transaction: "bm90IGEgdHg=", pad } }));
    ok(String(u0).startsWith("t2:") && (await Promise.all(uCopies)).every((x) => idOf(x) === idOf(u0)),
      "chain tx: an undecodable transaction keys on its bytes, whatever is nested beside it");
  }
  ok(String(await keyOf({ x402Version: 2, accepted: svmAccepted, payload: { other: "x", pad: deep(20) } })).startsWith("p2:") && String(await keyOf({ x402Version: 2, accepted: svmAccepted, payload: { other: "x", pad: deep(200) } })).startsWith("c:"),
    "chain tx: a payload with no transaction field keeps the payload key, nesting past the bound keeps the raw identity");
  // Just past the bound, well short of the stack limit: only the bound turns it raw.
  ok(String(await keyOf({ x402Version: 2, accepted: svmAccepted, payload: { other: "x", pad: deep(40) } })).startsWith("c:"),
    "chain tx: a payload nested just past the depth bound keys on the raw credential");

  // Spellings a base64 decoder reads as the same bytes: characters outside the
  // alphabet (skipped), the URL-safe alphabet, anything after the first "=",
  // and code units whose low byte is an alphabet character. Padding an entry
  // until its text is past any length cap must not give one signed payment a
  // second identity.
  const spell = {
    punct: (s, n = 7000) => { let out = ""; const per = Math.ceil(n / s.length); for (const ch of s) out += ch + ".".repeat(per); return out; },
    spaces: (s) => s.replace(/(.{4})/g, "$1 \n\t"),
    urlSafe: (s) => s.replace(/\+/g, "-").replace(/\//g, "_"),
    tail: (s) => (s.includes("=") ? s : s + "=") + "=QUJD".repeat(1500),
    lowByte: (s) => s.replace(/A/g, "Ł"),
  };
  const spelled = (s) => Object.values(spell).map((f) => f(s));
  // Read through this server's one decoder (src/base64-bytes.js), which holds
  // the low-byte reading on every Node version (24.24.0's own decoder skips a
  // code unit past 0xFF instead).
  const { base64BytesOf } = await import("../src/base64-bytes.js");
  ok(spelled(g1[0]).every((x) => base64BytesOf(x).equals(Buffer.from(g1[0], "base64"))) && spell.punct(g1[0]).length > 6000,
    "padding: every spelling decodes to the signed entry's own bytes, and the punctuated one is past the former text cap");
  ok(base64BytesOf("Q\u0155JD").equals(Buffer.from("QUJD", "base64")) && base64BytesOf("Q\u00d5JD").equals(Buffer.from("QJD", "base64")),
    "the decoder reads a code unit past 0xFF by its low byte on any Node version; one in 0x80-0xFF is skipped");
  {
    const copies = await Promise.all(spelled(g1[0]).map((e) => avm({ paymentGroup: [e, g1[1]], paymentIndex: 0 })));
    const other = await Promise.all(spelled(g1[1]).map((e) => avm({ paymentGroup: [g1[0], e], paymentIndex: 0 })));
    ok(copies.concat(other).every((x) => String(x).startsWith("t2:") && idOf(x) === idOf(a0)),
      `padding: one signed Algorand group with any entry respelled or padded past the cap is one identity (${copies.concat(other).map((x) => idOf(x) === idOf(a0) ? "=" : "x").join("")})`);
    const g2copies = await Promise.all(spelled(g2[0]).map((e) => avm({ paymentGroup: [e, g2[1]], paymentIndex: 0 })));
    ok(g2copies.every((x) => idOf(x) !== idOf(a0)) && new Set(g2copies.map(idOf)).size === 1, "padding: a second Algorand group padded the same way is still its own one identity");
    const g = createReplayGuard();
    ok(await g.begin(a0) === "ok" && (await Promise.all(copies.map((x) => g.begin(x)))).every((r) => r === "inflight"),
      "padding: while the clean Algorand copy runs, every padded copy is refused in flight (one handler run)");
    await g.settle(a0);
  }
  {
    const copies = await Promise.all(spelled(tx1).map((t) => svm({ transaction: t })));
    ok(copies.every((x) => String(x).startsWith("t2:") && idOf(x) === idOf(s0)),
      `padding: one signed Solana transaction respelled or padded past the cap is one identity (${copies.map((x) => idOf(x) === idOf(s0) ? "=" : "x").join("")})`);
    const t2copies = await Promise.all(spelled(tx2).map((t) => svm({ transaction: t })));
    ok(t2copies.every((x) => idOf(x) !== idOf(s0)) && new Set(t2copies.map(idOf)).size === 1, "padding: a second Solana transaction padded the same way is still its own one identity");
    const g = createReplayGuard();
    ok(await g.begin(s0) === "ok" && (await Promise.all(copies.map((x) => g.begin(x)))).every((r) => r === "inflight"),
      "padding: while the clean Solana copy runs, every padded copy is refused in flight (one handler run)");
    await g.settle(s0);
  }
  // A transaction field whose bytes are past the cap is not decoded; it keys
  // on those bytes, so its spellings are one identity and another is another.
  {
    const bigA = Buffer.alloc(5000, 1).toString("base64"), bigB = Buffer.alloc(5000, 2).toString("base64");
    const b0 = await avm({ paymentGroup: [bigA], paymentIndex: 0 });
    const bCopies = await Promise.all(spelled(bigA).map((e) => avm({ paymentGroup: [e], paymentIndex: 0, pad: deep(10) })));
    ok(String(b0).startsWith("t2:") && bCopies.every((x) => idOf(x) === idOf(b0)) && idOf(await avm({ paymentGroup: [bigB], paymentIndex: 0 })) !== idOf(b0),
      "padding: an over-cap Algorand entry keys on its bytes; its spellings are one identity, other bytes another");
    const sb0 = await svm({ transaction: bigA });
    const sbCopies = await Promise.all(spelled(bigA).map((t) => svm({ transaction: t, pad: 1 })));
    ok(String(sb0).startsWith("t2:") && sbCopies.every((x) => idOf(x) === idOf(sb0)) && idOf(await svm({ transaction: bigB })) !== idOf(sb0) && idOf(sb0) !== idOf(b0),
      "padding: an over-cap Solana transaction keys on its bytes; its spellings are one identity, other bytes another");
  }
  // Stellar: an envelope that does not decode keys on its bytes too, so its
  // spellings and the fields beside it do not fork it.
  {
    const stAccepted = { scheme: "exact", network: "stellar:pubnet", amount: "1000", asset: "C" + "A".repeat(55), payTo: "G" + "A".repeat(55), maxTimeoutSeconds: 60 };
    const env = Buffer.from("not an envelope at all").toString("base64");
    const st0 = await keyOf({ x402Version: 2, accepted: stAccepted, payload: { transaction: env } });
    const stCopies = await Promise.all(spelled(env).map((t) => keyOf({ x402Version: 2, accepted: stAccepted, payload: { transaction: t, pad: deep(5) } })));
    ok(String(st0).startsWith("t2:") && stCopies.every((x) => idOf(x) === idOf(st0)) && idOf(await keyOf({ x402Version: 2, accepted: stAccepted, payload: { transaction: Buffer.from("another").toString("base64") } })) !== idOf(st0),
      "padding: an undecodable Stellar envelope keys on its bytes; its spellings are one identity, other bytes another");
  }
  // The Solana payer read (verify-failure attribution) reads the same bytes.
  {
    const { svmRequiredSigners } = await import("../src/svm-payer.js");
    const want = JSON.stringify(svmRequiredSigners(tx1));
    ok(want !== "null" && spelled(tx1).every((t) => JSON.stringify(svmRequiredSigners(t)) === want),
      "padding: the Solana signer read is the same for every spelling of one transaction");
  }

  // The guard and the deploy window: copies are refused in flight and once
  // consumed, and an earlier build's claim under the raw-header name is honored.
  {
    const g = createReplayGuard();
    ok(await g.begin(s0) === "ok" && await g.begin(svmCopies[0]) === "inflight" && await g.begin(svmCopies[3]) === "inflight", "chain tx: while one copy runs, padded copies are refused in flight");
    await g.settle(s0);
    ok(await g.begin(svmCopies[1]) === "consumed", "chain tx: after it settles, a padded copy is refused consumed");
  }
  const mem = memoryRedis();
  __setTestClient(mem);
  try {
    const g = createReplayGuard();
    const rawOf = (k2) => "c:" + String(k2).split(":")[2];
    await mem.set("replay:f:" + rawOf(avmCopies[0]), String(Date.now()), { NX: true, EX: 120 });
    ok(await g.begin(avmCopies[0]) === "inflight", "chain tx deploy window: a copy an earlier build holds in flight is refused");
    ok(await g.begin(a0) === "ok" && Boolean(await mem.get("replay:f:" + rawOf(a0))), "chain tx deploy window: this build's claim is visible to an earlier build");
    ok(await g.begin(avmCopies[1]) === "inflight", "chain tx redis path: a padded copy is refused while the original runs");
    await g.settle(a0);
    ok(Boolean(await mem.get("replay:c:" + rawOf(a0))) && await g.begin(avmCopies[2]) === "consumed", "chain tx redis path: the consumed mark covers the copies and an earlier build's name");
  } finally { __setTestClient(null); }
}

// ---- B. HTTP harness: the real guard code path in an Express app -------------
// Replicates server.js's wrapping of the paywall: begin → 409 on duplicate →
// settle/release on finish. The stub "paywall" stands in for x402mw.
function buildApp({ grant }) {
  const app = express();
  const guard = createReplayGuard();
  let handlerCalls = 0;
  app.use(async (req, res, next) => {
    const key = paymentReplayKey(req);
    if (key) {
      const verdict = await guard.begin(key);
      if (verdict !== "ok") {
        res.setHeader("X-Payment-Replay", verdict);
        return res.status(409).json({ error: "replay", reason: verdict });
      }
      let resolved = false;
      const fin = () => { if (resolved) return; resolved = true; if (res.statusCode === 200) guard.settle(key).catch(() => {}); else guard.release(key).catch(() => {}); };
      res.on("finish", fin);
      res.on("close", fin);
    }
    next();
  });
  // Stub paywall: async so concurrent requests interleave at the guard. Grants
  // (200) or rejects settlement (402) per the harness config.
  app.use(async (req, res) => {
    handlerCalls++;
    await new Promise((r) => setTimeout(r, 120));
    if (grant) res.status(200).json({ ok: true });
    else res.status(402).json({ error: "settle failed" });
  });
  return { app, stats: () => ({ handlerCalls }) };
}

function listen(app) {
  return new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
}

try {
  // B1. Concurrent replay: 8 identical authorizations at once → exactly 1 grant,
  // 7 refused. This is the paper's duplicate-grant window, held to DGR = 1.
  {
    const { app, stats } = buildApp({ grant: true });
    const srv = await listen(app);
    const port = srv.address().port;
    const cred = evmCred({ nonce: "0xC0NCURRENT" });
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`http://127.0.0.1:${port}/api/hash`, { method: "POST", headers: { "x-payment": cred } }).then((r) => r.status)
      )
    );
    const granted = results.filter((s) => s === 200).length;
    const refused = results.filter((s) => s === 409).length;
    ok(granted === 1, `concurrent replay: exactly 1 grant (got ${granted})`);
    ok(refused === 7, `concurrent replay: 7 refused with 409 (got ${refused})`);
    ok(stats().handlerCalls === 1, `paywall/facilitator invoked once, not 8× (got ${stats().handlerCalls})`);

    // A brand-new authorization still works after the storm.
    const fresh = await fetch(`http://127.0.0.1:${port}/api/hash`, { method: "POST", headers: { "x-payment": evmCred({ nonce: "0xFRESH" }) } });
    ok(fresh.status === 200, `fresh nonce still granted (got ${fresh.status})`);

    // Replaying the already-settled nonce is now refused outright.
    const replay = await fetch(`http://127.0.0.1:${port}/api/hash`, { method: "POST", headers: { "x-payment": cred } });
    ok(replay.status === 409, `settled nonce replay refused (got ${replay.status})`);
    ok(replay.headers.get("x-payment-replay") === "consumed", "replay marked consumed");
    srv.close();
  }

  // B2. Release-on-failure: a settle that fails (402) must NOT burn the nonce —
  // two sequential attempts with the same authorization both reach the paywall.
  {
    const { app, stats } = buildApp({ grant: false });
    const srv = await listen(app);
    const port = srv.address().port;
    const cred = evmCred({ nonce: "0xRETRYABLE" });
    const r1 = await fetch(`http://127.0.0.1:${port}/api/hash`, { method: "POST", headers: { "x-payment": cred } });
    const r2 = await fetch(`http://127.0.0.1:${port}/api/hash`, { method: "POST", headers: { "x-payment": cred } });
    ok(r1.status === 402 && r2.status === 402, `both attempts reach the paywall (got ${r1.status}, ${r2.status})`);
    ok(stats().handlerCalls === 2, `failed settle released the nonce — paywall invoked twice (got ${stats().handlerCalls})`);
    srv.close();
  }
} catch (e) {
  ok(false, `HTTP harness threw: ${e.message}`);
}

// A large multisig Algorand transfer (past the Solana-sized decode cap, still
// inside a request header) keys on its transaction id, so two signer subsets of
// one payment share one identity.
{
  const { default: algosdk } = await import("algosdk");
  const accts = Array.from({ length: 130 }, () => algosdk.generateAccount());
  const params = { version: 1, threshold: 1, addrs: accts.map((a) => a.addr) };
  const sp = { fee: 1000, flatFee: true, firstValid: 1000, lastValid: 2000, genesisID: "mainnet-v1.0", genesisHash: new Uint8Array(32).fill(7), minFee: 1000 };
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: algosdk.multisigAddress(params), receiver: accts[0].addr, amount: 1000, assetIndex: 31566704, suggestedParams: sp });
  const blob = (i) => algosdk.signMultisigTransaction(txn, params, accts[i].sk).blob;
  const hdr = (b) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k" }, payload: { paymentGroup: [Buffer.from(b).toString("base64")], paymentIndex: 0 } })).toString("base64");
  const keyOfHdr = (h) => String(paymentReplayKey({ header: (n) => (n === "payment-signature" ? h : undefined) })).split(":").slice(0, 2).join(":");
  const a = blob(0), b = blob(1);
  ok(a.length > 4500 && keyOfHdr(hdr(a)) === keyOfHdr(hdr(b)), `a ${a.length}-byte multisig transfer signed by two subsets is one identity`);
}

// ---- A5. The store fails or recovers between begin() and settle()/release() --
// An in-memory client that can be switched off, and a claim that can be made
// to lapse (its TTL ran out while the store did not answer).
function switchableRedis() {
  const m = memoryRedis();
  let down = false;
  const wrap = (f) => async (...a) => { if (down) throw new Error("simulated outage"); return f(...a); };
  const c = { kv: m.kv, setDown: (v) => { down = v; }, lapse: (k) => m.kv.delete(k), get: wrap(m.get), set: wrap(m.set), del: wrap(m.del), expire: wrap(m.expire) };
  return c;
}
const { replayGuardStoreStatus } = await import("../src/replay-guard.js");
{
  // A consumed mark the store did not take: this process refuses the payment
  // at once, and the mark reaches the store on a later try, so another
  // replica reads it once the in-flight claim has lapsed.
  const r = switchableRedis();
  __setTestClient(r);
  try {
    const a = createReplayGuard({ consumedRetryDelaysMs: [5, 5], pendingRetryMs: 20 });
    const b = createReplayGuard();
    ok(await a.begin("n:split") === "ok", "store split: claimed on the store");
    const before = replayGuardStoreStatus({ full: true });
    r.setDown(true);
    await a.settle("n:split");
    r.setDown(false);
    const mid = replayGuardStoreStatus({ full: true });
    ok(mid.status === "pending" && mid.consumedWriteFailures === before.consumedWriteFailures + 1, `store split: the missed write is counted and reads pending (${JSON.stringify(mid)})`);
    r.lapse("replay:f:n:split");
    ok(await a.begin("n:split") === "consumed", "store split: this process refuses the settled payment after the store recovers");
    ok(await a.held("n:split") === "consumed", "store split: held() reads it consumed too");
    await waitUntil(() => r.kv.has("replay:c:n:split"), { stepMs: 10 });
    ok(r.kv.has("replay:c:n:split"), "store split: the consumed mark is written in the background once the store answers, inside the 60 s deadline");
    ok(await b.begin("n:split") === "consumed", "store split: another replica then reads the payment consumed");
    const after = replayGuardStoreStatus({ full: true });
    ok(after.status === "ok" && after.consumedWritesRecovered === before.consumedWritesRecovered + 1 && a._state().pendingConsumed === 0, `store split: the background write ends and the word returns to ok (${JSON.stringify(after)})`);
  } finally { __setTestClient(null); }
}
{
  // A store that fails once on the consumed write: the bounded retry lands it.
  const r = switchableRedis();
  __setTestClient(r);
  try {
    const a = createReplayGuard({ consumedRetryDelaysMs: [5, 5] });
    const b = createReplayGuard();
    await a.begin("n:blip");
    const set = r.set;
    let fails = 1;
    r.set = async (k, ...rest) => { if (fails > 0 && k.includes(":c:")) { fails--; throw new Error("blip"); } return set(k, ...rest); };
    const f0 = replayGuardStoreStatus({ full: true }).consumedWriteFailures;
    await a.settle("n:blip");
    r.lapse("replay:f:n:blip");
    ok(await b.begin("n:blip") === "consumed", "store blip: the retried consumed write reaches the store");
    ok(replayGuardStoreStatus({ full: true }).consumedWriteFailures === f0 && a._state().pendingConsumed === 0, "store blip: a write that landed on a retry is not counted as missed");
  } finally { __setTestClient(null); }
}
{
  // A claim taken on this process while the store did not answer is cleared
  // by release() and settle() after the store recovers, and is written to
  // the store once it answers.
  const r = switchableRedis();
  __setTestClient(r);
  try {
    const g = createReplayGuard({ renewMs: 10 });
    r.setDown(true);
    ok(await g.begin("n:local1") === "ok", "local claim: taken on this process while the store is out");
    r.setDown(false);
    ok(await g.begin("n:local1") === "inflight", "local claim: still refuses a duplicate after the store recovers");
    await g.release("n:local1");
    ok(await g.held("n:local1") === null && g._state().inFlight === 0, "local claim: release after recovery clears it");
    ok(await g.begin("n:local1") === "ok", "local claim: so the buyer's retry is claimed");
    await g.release("n:local1");
    r.setDown(true);
    await g.begin("n:local2");
    r.setDown(false);
    await waitUntil(() => r.kv.has("replay:f:n:local2"), { stepMs: 5 });
    ok(r.kv.has("replay:f:n:local2"), "local claim: written to the store once it answers, inside the 60 s deadline");
    ok(await createReplayGuard().begin("n:local2") === "inflight", "local claim: so another replica reads it in flight");
    await g.settle("n:local2");
    ok(!r.kv.has("replay:f:n:local2") && r.kv.has("replay:c:n:local2") && g._state().inFlight === 0, "local claim: settle after recovery writes the mark and drops the claim");
  } finally { __setTestClient(null); }
}
{
  // Owner token: a claim that lapsed and was taken by another request is not
  // dropped by its first holder's release or settle.
  const r = switchableRedis();
  __setTestClient(r);
  try {
    const a = createReplayGuard(), b = createReplayGuard(), c = createReplayGuard();
    await a.begin("n:own");
    r.lapse("replay:f:n:own");
    ok(await b.begin("n:own") === "ok", "owner token: a lapsed claim is taken by another request");
    await a.release("n:own");
    ok(await c.begin("n:own") === "inflight", "owner token: the first holder's release leaves the new holder's claim");
    await a.begin("n:own2");
    r.lapse("replay:f:n:own2");
    await b.begin("n:own2");
    await a.settle("n:own2");
    ok(r.kv.has("replay:f:n:own2") && r.kv.has("replay:c:n:own2"), "owner token: the first holder's settle writes its mark and leaves the new claim");
    await b.release("n:own");
    ok(!r.kv.has("replay:f:n:own"), "owner token: the holder's own release drops its claim");
  } finally { __setTestClient(null); }
}

{
  // Missed consumed marks share ONE retry loop over a bounded queue: a timer
  // per mark grew the heap with the outage (20k marks, RSS 102 -> 226 MB).
  // Pinned: one interval for many marks, a pass that stops at the first
  // write the store refuses, every mark written once the store answers, the
  // loop stopped when the queue empties, and a mark whose hold ended dropped.
  const r = switchableRedis();
  __setTestClient(r);
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const RETRY_MS = 37; // unique, so only this guard's loop is counted
  let started = 0, live = 0;
  const ours = new Set();
  globalThis.setInterval = (fn, ms, ...a) => { const t = realSetInterval(fn, ms, ...a); if (ms === RETRY_MS) { started++; live++; ours.add(t); } return t; };
  globalThis.clearInterval = (t) => { if (ours.delete(t)) live--; return realClearInterval(t); };
  try {
    const g = createReplayGuard({ consumedRetryDelaysMs: [], pendingRetryMs: RETRY_MS });
    const N = 400;
    for (let i = 0; i < N; i++) await g.begin(`n:q${i}`);
    const before = replayGuardStoreStatus({ full: true });
    r.setDown(true);
    for (let i = 0; i < N; i++) await g.settle(`n:q${i}`);
    ok(g._state().pendingConsumed === N && replayGuardStoreStatus().status === "pending", `pending queue: ${N} missed marks are queued and read pending`);
    ok(started === 1 && live === 1, `pending queue: one shared retry loop for ${N} missed marks (intervals started ${started})`);
    // While the store is down a pass stops at its first refused write.
    const set0 = r.set;
    let tries = 0;
    r.set = async (...a) => { tries++; return set0(...a); };
    await new Promise((res) => setTimeout(res, RETRY_MS * 3 + 10));
    ok(tries > 0 && tries <= 4, `pending queue: a pass stops at the first write the store refuses (${tries} writes tried over about three passes)`);
    r.set = set0;
    r.setDown(false);
    await waitUntil(() => g._state().pendingConsumed === 0, { stepMs: 10 });
    let written = 0;
    for (let i = 0; i < N; i++) if (r.kv.has(`replay:c:n:q${i}`)) written++;
    const after = replayGuardStoreStatus({ full: true });
    ok(written === N && g._state().pendingConsumed === 0 && after.consumedWritesRecovered === before.consumedWritesRecovered + N, `pending queue: every queued mark is written once the store answers (${written}/${N})`);
    ok(after.status === "ok" && live === 0, `pending queue: the loop stops when the queue empties (live intervals ${live})`);
    // A mark whose hold ends while the store is down is dropped, counted abandoned.
    const short = createReplayGuard({ ttlMs: 60, consumedRetryDelaysMs: [], pendingRetryMs: RETRY_MS });
    await short.begin("n:qshort");
    r.setDown(true);
    const ab0 = replayGuardStoreStatus({ full: true }).consumedWritesAbandoned;
    await short.settle("n:qshort");
    await waitUntil(() => short._state().pendingConsumed === 0, { stepMs: 10 });
    ok(short._state().pendingConsumed === 0 && replayGuardStoreStatus({ full: true }).consumedWritesAbandoned === ab0 + 1 && live === 0, "pending queue: a mark whose hold ended is dropped as abandoned and the loop stops");
    r.setDown(false);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    __setTestClient(null);
  }
}

// ---- The earlier key names end on their dates ------------------------------
// A nonce key ("n2:") stops writing at its earlier name ("n:") on the first
// date and stops reading it on the second; an untagged entry at any earlier
// name holds nothing from the second. A "c:" name keeps its tagged entries
// (one header under two derivations) on both sides.
{
  const A = "0x" + "a".repeat(40);
  const keyOf = (o) => paymentReplayKey(fakeReq({ "x-payment": evmCred(o) }));
  const nName = (k) => "n:" + k.split(":")[2];
  const mem = memoryRedis();
  __setTestClient(mem);
  try {
    ok(Number.isFinite(TWIN_ENDS) && Number.isFinite(BARE_ENDS) && TWIN_ENDS < BARE_ENDS, `dated: the write date (${LEGACY_NONCE_TWIN_ENDS}) comes before the read date (${LEGACY_BARE_ENTRY_ENDS})`);
    ok(BARE_ENDS - TWIN_ENDS >= SETTLED_HOLD_MS, "dated: the read date leaves at least an earlier build's own hold after the write date");
    const g = createReplayGuard(), g2 = createReplayGuard();
    // Before the first date: written and read.
    setLegacyNameClockForTest(() => TWIN_ENDS - 1);
    const k1 = keyOf({ nonce: "0xd1", from: A });
    ok(await g.begin(k1) === "ok" && Boolean(await mem.get("replay:f:" + nName(k1))), "dated, before the write date: a claim is written at the nonce key's earlier name");
    await g.settle(k1);
    ok(String(await mem.get("replay:c:" + nName(k1))).startsWith("v2|"), "dated, before the write date: so is the tagged consumed mark");
    // From the first date: nothing is written there, an earlier build's entries are still read.
    setLegacyNameClockForTest(() => TWIN_ENDS);
    const k2 = keyOf({ nonce: "0xd2", from: A });
    ok(await g.begin(k2) === "ok" && !(await mem.get("replay:f:" + nName(k2))), "dated, from the write date: no claim is written at the earlier name");
    ok(await g2.begin(k2) === "inflight", "dated, from the write date: the payment's own name still refuses a concurrent copy");
    await g.settle(k2);
    ok(!(await mem.get("replay:c:" + nName(k2))) && Boolean(await mem.get("replay:c:n2:" + k2.split(":")[1])), "dated, from the write date: the consumed mark is written under the payment's own name only");
    ok(await g2.begin(k2) === "consumed" && await g2.held(k2) === "consumed", "dated, from the write date: and still refuses a re-send");
    const k3 = keyOf({ nonce: "0xd3", from: A });
    await mem.set("replay:c:" + nName(k3), String(Date.now()), { EX: 3600 });
    ok(await g.begin(k3) === "consumed" && await g.held(k3) === "consumed", "dated, between the dates: an untagged mark at the earlier name is still honored");
    const k4 = keyOf({ nonce: "0xd4", from: A });
    await mem.set("replay:f:" + nName(k4), String(Date.now()), { NX: true, EX: 120 });
    ok(await g.begin(k4) === "inflight" && await g.held(k4) === "inflight", "dated, between the dates: so is an untagged claim there");
    ok(!(await mem.get("replay:f:n2:" + k4.split(":")[1])), "dated, between the dates: the refused call gave back its own claim");
    // From the second date: the earlier name is not read.
    setLegacyNameClockForTest(() => BARE_ENDS - 1);
    ok(await g.held(k3) === "consumed", "dated, a moment before the read date: the untagged mark still holds");
    setLegacyNameClockForTest(() => BARE_ENDS);
    const gets = [];
    const realGet = mem.get.bind(mem), realMGet = typeof mem.mGet === "function" ? mem.mGet.bind(mem) : null;
    mem.get = async (k) => { gets.push(k); return realGet(k); };
    if (realMGet) mem.mGet = async (ks) => { pushAll(gets, ks); return realMGet(ks); };
    ok(await g.held(k3) === null && await g.begin(k3) === "ok", "dated, from the read date: an untagged mark at the earlier name holds nothing");
    await g.release(k3);
    ok(await g.held(k4) === null && await g.begin(k4) === "ok", "dated, from the read date: nor does an untagged claim there");
    await g.release(k4);
    ok(gets.length > 0 && !gets.some((k) => String(k).startsWith("replay:c:n:") || String(k).startsWith("replay:f:n:")), "dated, from the read date: a nonce key's earlier name is not read at all");
    mem.get = realGet; if (realMGet) mem.mGet = realMGet;
    ok(await g2.begin(k2) === "consumed", "dated, from the read date: a payment settled under its own name is still refused");
    // A "c:" name: its untagged entries end on the read date, its tagged ones never.
    const t1 = `t2:${"1".repeat(64)}:${"e".repeat(64)}`, t1other = `t2:${"2".repeat(64)}:${"e".repeat(64)}`;
    await mem.set("replay:c:c:" + "f".repeat(64), String(Date.now()), { EX: 3600 });
    ok(await g.held(`t2:${"3".repeat(64)}:${"f".repeat(64)}`) === null, "dated, from the read date: an untagged mark at a header-hash name holds nothing");
    setLegacyNameClockForTest(() => BARE_ENDS - 1);
    ok(await g.held(`t2:${"3".repeat(64)}:${"f".repeat(64)}`) === "consumed", "dated, before the read date: it did");
    setLegacyNameClockForTest(() => BARE_ENDS);
    ok(await g.begin(t1) === "ok" && String(await mem.get("replay:f:c:" + "e".repeat(64))).startsWith("v2|t2:"), "dated, from both dates: a header-hash name is still claimed, tagged");
    ok(await g2.begin(t1other) === "inflight", "dated, from both dates: the same header under another derivation is refused in flight");
    await g.settle(t1);
    ok(await g2.begin(t1other) === "consumed" && await g2.held(t1other) === "consumed", "dated, from both dates: and consumed once settled");
  } finally {
    setLegacyNameClockForTest(() => TWIN_ENDS - 1);
    __setTestClient(null);
  }
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
