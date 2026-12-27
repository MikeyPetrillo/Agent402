// What a wallet's runs in flight on short-lived payments come to
// (src/short-life-runs.js) is one figure for every server process.
//
// Offline: two counts on one store see each other's runs, a run leaves the
// count when its response ends, and a store that does not answer leaves each
// process its own count. Then, over a REAL Redis, two PAID servers
// (scripts/lib/paid-wires-rig.js): with a wallet's short-lived runs going on
// the first, its next on the second is settled before its upstream call, as it
// is when one server has them all, and every run is served. A server with no
// shared limits serves it first and settles after, as before.
//
//   REDIS_URL=redis://127.0.0.1:6379 node scripts/test-short-life-runs-redis.js
//
// Under CI a missing REDIS_URL fails the test: a skipped integration test is
// not coverage. Locally it prints how to point one at the test and exits 0.
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { randomBytes } from "node:crypto";
const REDIS = String(process.env.REDIS_URL || "").trim();
await import("./lib/offline-stores.js"); // this process's own stores; the servers below are given the Redis
await import("./lib/file-mode.js");
const { createMemoryLimits } = await import("../src/shared-limits.js");
const { createShortLifeRuns, LONG_LIFE_MS, SHORT_LIFE_WINDOW_MS, SHORT_LIFE_NAME } = await import("../src/short-life-runs.js");
const { createCutRuns, CUT_RUNS_MAX } = await import("../src/tempo-cut-runs.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const turn = () => new Promise((r) => setTimeout(r, 5));

{
  const limits = createMemoryLimits(), A = createShortLifeRuns({ limits, on: true }), B = createShortLifeRuns({ limits, on: true });
  const runs = [A.hold("w", 10), B.hold("w", 10), A.hold("w", 10)];
  const befores = await Promise.all(runs.map((r) => r.before));
  ok(JSON.stringify(befores) === "[0,10,20]", `each run is held to the ones before it, on either process (${befores})`);
  ok(await B.inFlight("w") === 30 && await A.inFlight("w") === 30 && await A.inFlight("v") === 0, "a payment that outlives its run reads the same figure, and another wallet's is its own");
  const due = createCutRuns({ limits: createMemoryLimits() });
  ok(await due.due("w", 10, B.inFlight("w")) === true && await due.due("w", 11, B.inFlight("w")) === false && await due.due("w", 10, B.inFlight("w"), { alone: false }) === false, `${CUT_RUNS_MAX} runs of the price asked for, on any process, settle the next first; the allowance and a paying wallet's are as they were`);
  runs[0].release(); runs[0].release(); runs[1].release(); await turn();
  ok(await B.inFlight("w") === 10 && await A.inFlight("w") === 10, "a run leaves the count once, when its response ends");
  runs[2].release(); await turn();
  ok(await B.inFlight("w") === 0 && A._size() === 0 && B._size() === 0, "nothing is kept once every run has ended");
  ok(SHORT_LIFE_WINDOW_MS > LONG_LIFE_MS, "no payment counted here outlives the window an abandoned entry ages out of");
}
{
  // A store that does not answer, and one that throws: this process's own count.
  const warn = console.warn; console.warn = () => {};
  for (const [k, op] of [["answers nothing", async () => ({ ok: false, error: "down" })], ["throws", async () => { throw new Error("down"); }]]) {
    const limits = { windowAdd: op, windowRead: op, windowRemove: op };
    const A = createShortLifeRuns({ limits, on: true }), B = createShortLifeRuns({ limits, on: true });
    const one = A.hold("w", 10), two = A.hold("w", 10);
    ok(await one.before === 0 && await two.before === 10 && await A.inFlight("w") === 20 && await B.inFlight("w") === 0, `a store that ${k} leaves each process its own count`);
    one.release(); two.release(); await turn();
    ok(await A.inFlight("w") === 0 && A._size() === 0, `...and it empties as before (a store that ${k})`);
  }
  console.warn = warn;
  // What this process counts itself decides at once, with no wait for the store; less than that waits for it.
  const never = () => new Promise(() => {}), quiet = { windowAdd: never, windowRead: never, windowReadMany: never, windowRemove: never };
  const Q = createShortLifeRuns({ limits: quiet, on: true }), cuts = createCutRuns({ limits: quiet });
  const held = Array.from({ length: CUT_RUNS_MAX + 1 }, () => Q.hold("w", 10)), next = held[CUT_RUNS_MAX];
  const soon = (p) => Promise.race([p, turn().then(() => "waiting")]);
  ok(next.own === CUT_RUNS_MAX * 10 && await soon(cuts.due("w", 10, next.before, { own: next.own })) === true && await soon(cuts.due("w", 10, Q.inFlight("w"), { own: Q.ownInFlight("w") })) === true, "enough runs on this process settle the next first without a read of the store");
  ok(await soon(cuts.due("w", 10, held[1].before, { own: held[1].own })) === "waiting" && await soon(cuts.due("w", 10, next.before, { own: next.own, alone: false })) === "waiting", "...fewer runs, or a wallet that has paid here, are decided on every process's figure");
  // An add that lands after the run ended is taken out too.
  const limits = createMemoryLimits(), slow = { ...limits, windowAdd: async (...a) => { await turn(); return limits.windowAdd(...a); } };
  const S = createShortLifeRuns({ limits: slow, on: true });
  S.hold("w", 10).release(); await turn(); await turn(); await turn();
  ok((await limits.windowRead(SHORT_LIFE_NAME, "w", { windowMs: 1000 })).sum === 0, "a run that ends before its entry lands leaves none behind");
  // A WALLET THAT HAS PAID: its runs going count alone only past what its paid history covers.
  {
    const cuts = createCutRuns({ limits: createMemoryLimits() }), bar = CUT_RUNS_MAX * 10;
    const paid = (going, headroom, own = 0) => cuts.due("w", 10, going, { alone: false, own, headroom });
    ok(await paid(bar + 99, 100) === false && await paid(bar + 100, 100) === true && await paid(bar + 100, () => 100) === true && await paid(Promise.resolve(bar + 100), 100) === true, "a paying wallet's runs going settle the next first once they pass what its history covers, on every process's figure");
    ok(await paid(bar, 0) === true && await paid(bar - 1, 0) === false && await cuts.due("w", 10, bar - 1) === false && await cuts.due("w", 10, bar) === true, "a record that covers nothing is held as a wallet that never paid, and that wallet is as it was");
    ok(await paid(1e12, undefined) === false && await paid(1e12, Infinity) === false && await paid(1e12, () => { throw new Error("no ledger"); }) === false && await paid(1e12, NaN) === false, "a history that cannot be read never counts a paying wallet's runs alone, as before");
    let reads = 0;
    await paid(bar - 1, () => { reads++; return 0; });
    ok(reads === 0, "the history is read only once the runs going reach the first figure");
    // One figure for every process: two processes' runs come to the cap together, not each.
    const limits = createMemoryLimits(), P1 = createShortLifeRuns({ limits, on: true }), P2 = createShortLifeRuns({ limits, on: true });
    const held = [];
    for (let i = 0; i < CUT_RUNS_MAX + 2; i++) held.push((i % 2 ? P2 : P1).hold("p", 10));
    const next = P2.hold("p", 10);
    ok(next.own < bar + 20 && await next.before === bar + 20 && await cuts.due("p", 10, next.before, { alone: false, own: next.own, headroom: 20 }) === true && await cuts.due("p", 10, next.before, { alone: false, own: next.own, headroom: 21 }) === false, `the cap is counted over every process, not once for each (${next.own} here, ${await next.before} in all)`);
    for (const r of [...held, next]) r.release();
  }
  // What a wallet's history covers (src/paid-record.js): PAID_HEADROOM_X times what the ledger shows it has paid.
  {
    const pr = await import("../src/paid-record.js");
    const W = "0x" + "ab".repeat(20);
    pr._resetPaidRecordForTest();
    pr.setPaidRecordLedger({});
    ok(pr.paidHeadroomMicro(W) === 0 && pr.paidHeadroomMicro("") === 0, "a wallet with no paid record has no headroom");
    let usd = 0.001, sumReads = 0, loaded = true, has = true;
    pr.setPaidRecordLedger({ payerHasPaidSale: () => has, salesLedgerLoaded: () => loaded, payerPaidUsd: () => { sumReads++; if (usd === null) throw new Error("away"); return usd; } });
    ok(pr.paidHeadroomMicro(W, 1_000) === Math.round(0.001 * pr.PAID_HEADROOM_X * 1e6), `one cheap payment covers ${pr.PAID_HEADROOM_X} times its own price and no more (${pr.paidHeadroomMicro(W, 1_000)} micro-dollars)`);
    usd = 25;
    ok(pr.paidHeadroomMicro(W, 2_000) === Math.round(0.001 * pr.PAID_HEADROOM_X * 1e6) && pr.paidHeadroomMicro(W, 1_000 + 60_000) === 25 * pr.PAID_HEADROOM_X * 1e6 && sumReads === 2, "the sum is kept a short time, then read again: a regular buyer's headroom grows with what it paid");
    pr._resetPaidRecordForTest();
    usd = null;
    ok(pr.paidHeadroomMicro(W) === Infinity, "a sum that cannot be read limits nothing");
    usd = 5; loaded = false;
    ok(pr.paidHeadroomMicro(W) === Infinity, "nor does a ledger not yet loaded");
    loaded = true; has = false;
    ok(pr.paidHeadroomMicro(W) === 0, "control: a wallet the ledger does not know has none");
    has = true; usd = 0; pr.notePaidSettlement(W);
    ok(pr.paidHeadroomMicro(W) === 0, "a settlement the ledger does not show yet covers nothing by itself");
    ok(pr.notePaidAmount(W, 0.02) === true && pr.notePaidAmount(W, 0.03) === true && pr.notePaidAmount(W, -1) === false && pr.paidHeadroomMicro(W) === Math.round(0.05 * pr.PAID_HEADROOM_X * 1e6), "what this process saw it pay counts at once, before the ledger shows it");
    usd = 1; pr._setPaidUsdForTest(null);
    ok(pr.paidHeadroomMicro(W, 5 * 60_000) === 1 * pr.PAID_HEADROOM_X * 1e6, "the larger of the two figures counts, never their sum");
    pr.setPaidRecordLedger({ payerHasPaidSale: () => true, salesLedgerLoaded: () => true });
    ok(pr.paidHeadroomMicro(W) === Infinity, "with no sum to read a paying wallet is as it was");
    pr._resetPaidRecordForTest(); pr.setPaidRecordLedger({});
  }
  const M = createShortLifeRuns({ on: false }), h = M.hold("w", 10);
  ok(h.before === 0 && M.inFlight("w") === 10 && (h.release(), M.inFlight("w")) === 0, "with no shared store the count is this process's own, read at once");
}

if (!REDIS) {
  const msg = "test-short-life-runs-redis: no REDIS_URL; start a local redis and export REDIS_URL=redis://127.0.0.1:6379";
  if (process.env.CI) { console.error(`FAIL - ${msg} (a missing redis is a failure under CI)`); process.exit(1); }
  console.log(`SKIP - ${msg}\n\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

const { bootPaidWires, sleep } = await import("./lib/paid-wires-rig.js");
const { waitUntil } = await import("./lib/wait-until.js");
const CHAT = { method: "POST", path: "/v1/chat/completions", body: { messages: [{ role: "user", content: "hi" }] } };
const SHARED = { REFUND_OWED_NOTICE_MINUTES: "0", SHARED_LIMITS: "on", SHARED_LIMITS_PREFIX: `slr-${randomBytes(5).toString("hex")}` };
const boot = (label, env = {}) => bootPaidWires({ label, env: () => ({ ...SHARED, REDIS_URL: REDIS, ...env }) });
// The third server's limits are its own (SHARED_LIMITS=off).
const rigs = await Promise.all([boot("short-life-a"), boot("short-life-b"), boot("short-life-own", { SHARED_LIMITS: "off" })]);
const [A, B, C] = rigs;
const orderOf = (rig, from, id) => rig.st.events.slice(from).filter((e) => e.t === "upstream" || (e.t === "settle" && e.id === id)).map((e) => e.t);
try {
  let open = false;
  A.st.llmHook = async () => { while (!open) await sleep(25); return false; };
  const short = { validForSeconds: 60 };
  const w = await A.wallet("evm"), from = A.st.events.length;
  const going = Array.from({ length: CUT_RUNS_MAX }, () => A.pay(w, CHAT, short));
  ok(await waitUntil(() => orderOf(A, from, w.id).length >= CUT_RUNS_MAX, { stepMs: 25 }) && orderOf(A, from, w.id).every((t) => t === "upstream"), `${CUT_RUNS_MAX} short-lived runs on the first server are served first (${orderOf(A, from, w.id)})`);
  const bFrom = B.st.events.length, r = await B.pay(w, CHAT, short);
  ok(r.status === 200 && orderOf(B, bFrom, w.id)[0] === "settle", `the wallet's next, on the second server, is settled before its upstream call and served (${r.status} ${orderOf(B, bFrom, w.id)})`);
  const v = await B.wallet("evm"), vFrom = B.st.events.length, q = await B.pay(v, CHAT, short);
  ok(q.status === 200 && orderOf(B, vFrom, v.id)[0] === "upstream", `control: another wallet's run there is served first (${q.status} ${orderOf(B, vFrom, v.id)})`);
  const cFrom = C.st.events.length, c = await C.pay(w, CHAT, short);
  ok(c.status === 200 && orderOf(C, cFrom, w.id)[0] === "upstream", `a server with no shared limits decides on its own runs (${c.status} ${orderOf(C, cFrom, w.id)} ${c.status === 200 ? "" : c.text?.slice(0, 200)})`);
  open = true;
  const done = await Promise.all(going);
  ok(done.every((x) => x.status === 200), `every run on the first server is served and paid (${done.map((x) => x.status)})`);
  // Its runs ended, a fresh wallet's figure is empty again on both.
  const u = await A.wallet("evm");
  for (let i = 0; i < CUT_RUNS_MAX + 1; i++) {
    const rig = i % 2 ? B : A, at = rig.st.events.length, x = await rig.pay(u, CHAT, short);
    if (x.status !== 200 || orderOf(rig, at, u.id)[0] !== "upstream") { ok(false, `runs one after another are each served first (run ${i}: ${x.status} ${orderOf(rig, at, u.id)})`); break; }
    if (i === CUT_RUNS_MAX) ok(true, "runs one after another, on either server, are each served first");
  }
} catch (e) { ok(false, `the paid half ran to its end (${String(e?.stack || e).slice(0, 400)})`); }
finally { await Promise.all(rigs.map((x) => x.stop().catch(() => {}))); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
