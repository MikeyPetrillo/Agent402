#!/usr/bin/env node
// A Tempo pull is broadcast after the work, and Tempo holds no funds for it.
// What bounds the work a wallet can take unpaid (src/mpp-tempo.js,
// src/server.js settleFirstPlanFor, src/challenge-life.js):
//   - a wallet with no paid sale on the books is paid BEFORE the work on a
//     route with a settle point, whatever the budget mode: a balance moved
//     while its first run is under way changes nothing, the call is served
//     once and paid once; a wallet that cannot pay runs nothing;
//   - from its first paid sale on, the wallet is served first as before;
//   - a broadcast the chain refuses after the work, for the wallet's balance,
//     counts as an unpaid run: past a few, the next payment is taken first;
//   - a route that pays upstream and has no measured run is budgeted a short
//     default run, so a transaction with only the broadcast allowance left is
//     answered a fresh challenge before anything runs, while the stock
//     client's 25 s always passes and a route with no upstream cost keeps the
//     allowance alone;
//   - on a route that pays upstream and has no settle point of its own, an
//     account whose recent runs ended unpaid has its next pull paid before
//     the handler: served once, charged once, never turned away.
// Booted PAID server (scripts/lib/paid-wires-rig.js): the model upstream and
// the Tempo relay are local stubs.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import "./lib/file-mode.js";
import { bootPaidWires, sleep } from "./lib/paid-wires-rig.js";
import { waitUntil } from "./lib/wait-until.js";
import { CUT_RUNS_MAX } from "../src/tempo-cut-runs.js";
import { tempoDefaultRunSeconds, TEMPO_DEFAULT_RUN_SECONDS, TEMPO_DEFAULT_LIFE_MAX_SECONDS, TEMPO_BROADCAST_ALLOWANCE_SECONDS, TEMPO_SPONSORED_BROADCAST_ALLOWANCE_SECONDS, challengeLifeShortfall } from "../src/challenge-life.js";
import { settleFirstSlugs, SETTLE_FIRST_GATEWAY_TOOLS } from "../src/settle-first-tools.js";

let pass = 0, rig = null;
const fail = async (m) => { console.error(`FAIL - ${m}`); for (const l of (rig?.log() || "").split("\n").filter(Boolean).slice(-20)) console.error("  server:", l.slice(0, 300)); await rig?.stop().catch(() => {}); process.exit(1); };
const ok = async (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else await fail(m); };

// ---- the default run, offline ----
{
  const plain = tempoDefaultRunSeconds(TEMPO_BROADCAST_ALLOWANCE_SECONDS), sponsored = tempoDefaultRunSeconds(TEMPO_SPONSORED_BROADCAST_ALLOWANCE_SECONDS);
  await ok(TEMPO_DEFAULT_RUN_SECONDS >= 5 && TEMPO_DEFAULT_RUN_SECONDS <= 8 && plain === TEMPO_DEFAULT_RUN_SECONDS, `the default run is between 5 and 8 s (${TEMPO_DEFAULT_RUN_SECONDS})`);
  await ok(TEMPO_DEFAULT_LIFE_MAX_SECONDS === 20 && plain + TEMPO_BROADCAST_ALLOWANCE_SECONDS <= 20 && sponsored + TEMPO_SPONSORED_BROADCAST_ALLOWANCE_SECONDS <= 20 && sponsored > 0, `with the broadcast allowance it asks at most 20 s of a transaction, sponsored or not (${plain + TEMPO_BROADCAST_ALLOWANCE_SECONDS} s, ${sponsored + TEMPO_SPONSORED_BROADCAST_ALLOWANCE_SECONDS} s)`);
  const now = 1_000_000;
  for (const allowanceSeconds of [TEMPO_BROADCAST_ALLOWANCE_SECONDS, TEMPO_SPONSORED_BROADCAST_ALLOWANCE_SECONDS]) {
    const d = tempoDefaultRunSeconds(allowanceSeconds);
    await ok(challengeLifeShortfall({ expiresAtMs: now + 21_000, defaultRunSeconds: d, nowMs: now, allowanceSeconds }) === null, `a stock transaction that took 4 s to arrive passes (allowance ${allowanceSeconds} s)`);
    await ok(challengeLifeShortfall({ expiresAtMs: now + (allowanceSeconds + 1) * 1000, defaultRunSeconds: d, nowMs: now, allowanceSeconds })?.requiredSeconds === allowanceSeconds + d, `one with a second more than the allowance is short (allowance ${allowanceSeconds} s)`);
  }
}

const CHAT = { method: "POST", path: "/v1/premium/chat/completions", body: { messages: [{ role: "user", content: "say ok" }], max_tokens: 16 } };
const SQL = { method: "POST", path: "/api/sql-guard", body: { sql: "select 1" } };
const SUM = { method: "POST", path: "/api/summarize", body: { text: "The harbor opens at dawn and the boats leave in a line. ".repeat(12) } };
{
  const armed = settleFirstSlugs(SETTLE_FIRST_GATEWAY_TOOLS);
  await ok(armed.has("v1-chat-premium") && !armed.has("summarize") && !armed.has("sql-guard"), "the suite's routes: the chat tier has a settle point, summarize and sql-guard have none");
}

// The settle breaker's own count is set out of reach, so what moves a wallet
// to paying first here is the Tempo gate's count alone.
rig = await bootPaidWires({ label: "tempo-unpaid-runs", env: { GATEWAY_SETTLE_FIRST_BUDGET_USD: "1000", GATEWAY_SETTLE_FIRST_UNSETTLED_MAX: "50", GATEWAY_SETTLE_BREAKER_MAX: "50", GATEWAY_SETTLE_BREAKER_UNKNOWN_MAX: "50", GATEWAY_SETTLE_BREAKER_BURST_MAX: "50" } });
try {
  const FUNDS = 1_000_000_000n;
  const fresh = async () => { const w = await rig.wallet("tempo"); rig.fund(w, FUNDS); return w; };
  // A wallet with one paid sale behind it: its first call, which is paid
  // before the work (so it adds nothing to what the wallet paid after work,
  // the figure its unpaid runs are set against). Counts below are from here.
  const base = new Map();
  const seasoned = async () => {
    const w = await fresh(), r = await rig.pay(w, CHAT);
    if (r.status !== 200) await fail(`a new wallet's first call is served (${r.status} ${r.text.slice(0, 200)})`);
    await sleep(150);
    base.set(w, { ...rig.outcomesOf(w) });
    return w;
  };
  const settledOf = (w) => rig.outcomesOf(w).settled - (base.get(w)?.settled || 0);
  const attemptsOf = (w) => rig.outcomesOf(w).attempts - (base.get(w)?.attempts || 0);
  // Start a call, and read what the wallet had paid at the moment its model call began.
  const startedWith = async (w, route, opts) => {
    const c0 = rig.st.completions;
    rig.st.llmDelayMs = 700;
    const run = rig.pay(w, route, opts);
    const began = await waitUntil(() => rig.st.completions > c0, { deadlineMs: 15_000 });
    const paidAtStart = settledOf(w);
    return { run, began: !!began, paidAtStart, c0 };
  };

  // ---- a wallet with no paid sale: paid before the work, served once ----
  {
    const w = await fresh();
    const { run, began, paidAtStart, c0 } = await startedWith(w, CHAT);
    rig.fund(w, 0n); // the balance leaves while the run is under way
    const r = await run;
    rig.st.llmDelayMs = 0;
    await ok(began && paidAtStart === 1, `a wallet's first run on a route with a settle point: its payment is taken before the model call (${paidAtStart} taken when the call began)`);
    await ok(r.status === 200 && !!r.headers.get("payment-receipt") && settledOf(w) === 1 && rig.st.completions - c0 === 1, `a balance drained while that first run is under way changes nothing: served once, paid once (${r.status}, ${settledOf(w)} taken, ${rig.st.completions - c0} model call)`);
    // From its first paid sale on, the wallet is served first again.
    rig.fund(w, FUNDS);
    await sleep(200);
    const again = await startedWith(w, CHAT), r2 = await again.run;
    rig.st.llmDelayMs = 0;
    await ok(again.began && again.paidAtStart === 1 && r2.status === 200 && settledOf(w) === 2, `with a paid sale behind it the wallet is served first and paid after, as before (${again.paidAtStart} taken when the second call began, ${settledOf(w)} after it, ${r2.status})`);
  }
  // A first run from a wallet that cannot pay runs nothing.
  {
    const w = await fresh(), cred = await rig.credentialFor(w, CHAT);
    rig.fund(w, 0n, { shown: FUNDS });
    const c0 = rig.st.completions, r = await rig.send(CHAT, cred);
    await ok(r.status === 402 && rig.st.completions === c0 && settledOf(w) === 0 && /method="tempo"/.test(r.headers.get("www-authenticate") || ""), `a first run whose wallet cannot pay runs nothing, and its 402 carries a fresh challenge (${r.status}, model calls +${rig.st.completions - c0})`);
    rig.fund(w, FUNDS);
    const paid = await rig.pay(w, CHAT);
    await ok(paid.status === 200 && settledOf(w) === 1, `the same wallet, funded, is then served and paid once (${paid.status})`);
  }
  // Many first calls at once from one new wallet: every one served and paid once.
  {
    const w = await fresh(), c0 = rig.st.completions;
    rig.st.llmDelayMs = 300;
    const rs = await Promise.all(Array.from({ length: 12 }, () => rig.pay(w, CHAT)));
    rig.st.llmDelayMs = 0;
    await ok(rs.every((r) => r.status === 200) && settledOf(w) === 12 && rig.st.completions - c0 === 12, `twelve first calls at once from a new wallet: all served, one payment each (${rs.map((r) => r.status)}, ${settledOf(w)} taken)`);
  }

  // ---- a broadcast refused after the work counts as an unpaid run ----
  {
    const w = await seasoned(), had = 0, codes = [];
    for (let i = 0; i < CUT_RUNS_MAX; i++) {
      rig.fund(w, FUNDS);
      const { run, paidAtStart } = await startedWith(w, CHAT);
      rig.fund(w, 0n);
      codes.push([(await run).status, paidAtStart - had]);
      await sleep(60);
    }
    rig.fund(w, FUNDS);
    const { run, paidAtStart, c0 } = await startedWith(w, CHAT);
    rig.fund(w, 0n);
    const r = await run;
    rig.st.llmDelayMs = 0;
    await ok(codes.every(([s, p]) => s === 402 && p === 0), `a wallet that has paid here, emptied mid-run ${CUT_RUNS_MAX} times: each run is served first and its broadcast fails (${JSON.stringify(codes)})`);
    await ok(paidAtStart - had === 1 && r.status === 200 && settledOf(w) - had === 1 && rig.st.completions - c0 === 1, `its next payment is taken before the model call, and emptying the wallet saves nothing (${r.status}, ${paidAtStart - had} taken when the call began)`);
    const other = await seasoned(), o = await startedWith(other, CHAT), ro = await o.run;
    rig.st.llmDelayMs = 0;
    await ok(ro.status === 200 && o.paidAtStart === 0, `control: another wallet that has paid here is served first (${ro.status}, ${o.paidAtStart} taken when its call began)`);
  }

  // ---- the default run on a route that pays upstream ----
  {
    const w = await seasoned(), had = attemptsOf(w);
    for (const route of [SUM, CHAT]) {
      const c0 = rig.st.completions, r = await rig.pay(w, route, { txLifeMs: 9000 });
      await ok(r.status === 402 && rig.st.completions === c0 && attemptsOf(w) === had && /valid for about \d+ s more/.test(r.text) && /need about 11 s/.test(r.text) && /Nothing ran and nothing was charged/.test(r.text) && /method="tempo"/.test(r.headers.get("www-authenticate") || ""),
        `${route.path}: a transaction valid for 9 s more is answered a fresh challenge before anything runs (${r.status} ${r.text.slice(0, 200).replace(/\s+/g, " ")})`);
    }
    const stock = await rig.pay(w, SUM);
    await ok(stock.status === 200, `the stock client's 25 s transaction is served on that route (${stock.status} ${stock.status === 200 ? "" : stock.text.slice(0, 200)})`);
    const enough = await rig.pay(w, SUM, { txLifeMs: 14_000 });
    await ok(enough.status === 200, `one valid for 14 s is served too (${enough.status})`);
    const local = await rig.pay(w, SQL, { txLifeMs: 9000 });
    await ok(local.status === 200, `control: a route with no upstream cost still asks the broadcast allowance alone (${local.status} ${local.status === 200 ? "" : local.text.slice(0, 200)})`);
  }

  // ---- a route that pays upstream and has no settle point of its own ----
  {
    // Control: an account in good standing is served first there, paid after.
    const b = await seasoned();
    const cb = await startedWith(b, SUM), rb = await cb.run;
    rig.st.llmDelayMs = 0;
    await ok(cb.began && cb.paidAtStart === 0 && rb.status === 200 && settledOf(b) === 1, `control: an account with no unpaid runs is served first on the route and paid after (${cb.paidAtStart} taken when the call began, ${rb.status})`);
    // Runs cut on the route itself: the next pull is paid before the work and served.
    const a = await seasoned();
    rig.st.llmDelayMs = 30_000;
    const cut = await Promise.all(Array.from({ length: CUT_RUNS_MAX }, () => rig.pay(a, SUM)));
    rig.st.llmDelayMs = 0;
    await ok(cut.every((r) => r.status >= 500) && settledOf(a) === 0, `${CUT_RUNS_MAX} runs on the route are cut off by their payments' lives, unpaid (${cut.map((r) => r.status)})`);
    const s0 = settledOf(a);
    const next = await startedWith(a, SUM);
    rig.fund(a, 0n); // the balance leaves while the run is under way
    const r = await next.run;
    rig.st.llmDelayMs = 0;
    await ok(next.began && next.paidAtStart - s0 === 1, `the account's next pull there is paid before the model call (${next.paidAtStart - s0} taken when the call began)`);
    await ok(r.status === 200 && !!r.headers.get("payment-receipt") && settledOf(a) - s0 === 1 && rig.st.completions - next.c0 === 1 && !/unpaid-runs/.test(r.text),
      `and it is served once and charged once, whatever its balance does during the run (${r.status}, ${settledOf(a) - s0} taken, ${rig.st.completions - next.c0} model call)`);
    // The same account with nothing to pay with: nothing runs, the gate's own 402.
    const c1 = rig.st.completions, broke = await rig.pay(a, SUM);
    await ok(broke.status === 402 && rig.st.completions === c1 && /method="tempo"/.test(broke.headers.get("www-authenticate") || ""), `with no balance its pull runs nothing and is answered the payment challenge (${broke.status})`);
    rig.fund(a, FUNDS);
    const chat = await rig.pay(a, CHAT), sql = await rig.pay(a, SQL);
    await ok(chat.status === 200 && sql.status === 200, `the same account is served on a route with its own settle point and on one with no upstream cost (${chat.status}, ${sql.status})`);
    // A broadcast the chain refuses for the wallet's balance counts there too.
    const d = await seasoned(), dc = [];
    for (let i = 0; i < CUT_RUNS_MAX; i++) {
      rig.fund(d, FUNDS);
      const { run } = await startedWith(d, SUM);
      rig.fund(d, 0n);
      dc.push((await run).status);
      await sleep(60);
    }
    rig.st.llmDelayMs = 0;
    rig.fund(d, FUNDS);
    const d0 = settledOf(d), nd = await startedWith(d, SUM), rd = await nd.run;
    rig.st.llmDelayMs = 0;
    await ok(dc.every((x) => x === 402) && nd.began && nd.paidAtStart - d0 === 1 && rd.status === 200 && settledOf(d) - d0 === 1 && rig.st.completions - nd.c0 === 1,
      `a wallet emptied mid-run ${CUT_RUNS_MAX} times on that route: its next pull there is paid first and served once (${dc}, ${nd.paidAtStart - d0} taken at the start, ${rd.status})`);
  }
} finally { rig.st.llmDelayMs = 0; await rig.stop(); }
console.log(`\n${pass} checks passed`);
