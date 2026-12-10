#!/usr/bin/env node
// Credits jobs (src/credits-jobs.js): the shared bounds a long run takes.
// - One balance holds at most CREDITS_JOBS_PER_BALANCE long runs at once,
//   whatever number of connected apps it signed in, so one balance never takes
//   every slot of the shared store; another balance still starts (control).
// - A keyed call that started nothing leaves no idempotency entry, and one
//   connection's keyed calls never evict another connection's entry: a retry of
//   the same key is handed the same job, not a second paid run.
// Offline: a fake job store and a loopback that never answers.
//
//   node scripts/test-credits-jobs-caps.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)

const { createCreditsJobs, CREDITS_JOBS_PER_BALANCE } = await import("../src/credits-jobs.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const keepAlive = setInterval(() => {}, 1000);
const def = { slug: "long-tool" };
const makeStore = (max = 64) => {
  let active = 0, n = 0;
  const recs = new Map();
  return {
    runs: () => n,
    atCapacity: () => active >= max,
    RUN_TIMEOUT_MS: 600_000,
    create: async () => { active++; const r = { taskId: "a".repeat(36) + String(++n).padStart(12, "0"), status: "working", paidFrom: "credits" }; recs.set(r.taskId, r); return r; },
    get: (id) => recs.get(id), read: (id) => recs.get(id),
    update: () => {}, cancel: () => {}, fail: async () => {}, complete: async () => {},
  };
};
const make = (st) => createCreditsJobs({ store: () => st, loopback: () => new Promise(() => {}), baseUrl: "http://x", holdWaitMs: 5, refusalWaitMs: 5, log: () => {} });

// --- one balance, many connected apps ------------------------------------------------
{
  ok(Number.isInteger(CREDITS_JOBS_PER_BALANCE) && CREDITS_JOBS_PER_BALANCE >= 4 && CREDITS_JOBS_PER_BALANCE < 64, `a per-balance bound is exported below the shared store's size (${CREDITS_JOBS_PER_BALANCE})`);
  const st = makeStore(64);
  const cj = make(st);
  let started = 0, refused = 0, lastRefusal = "";
  for (let g = 0; g < 16; g++) for (let k = 0; k < 4; k++) {
    const r = await cj.start({ def, params: { k }, grant: { id: `g${g}`, keyId: "K1", capUsd: 50 } });
    if (r.refused) { refused++; lastRefusal = r.refused; } else started++;
  }
  ok(started === CREDITS_JOBS_PER_BALANCE, `16 apps on one balance start ${CREDITS_JOBS_PER_BALANCE} runs at most (started ${started}, refused ${refused})`);
  ok(/Nothing was charged/.test(lastRefusal), `the refusal says nothing was charged (${lastRefusal.slice(0, 90)})`);
  const other = await cj.start({ def, params: {}, grant: { id: "other", keyId: "K2", capUsd: 50 } });
  ok(!other.refused && other.url, `(control) another balance still starts a run (${other.refused || "started"})`);
  const one = makeStore(64);
  const cj1 = make(one);
  let s1 = 0;
  for (let k = 0; k < 4; k++) { const r = await cj1.start({ def, params: { k }, grant: { id: "solo", keyId: "K9", capUsd: 50 } }); if (!r.refused) s1++; }
  ok(s1 === 4, `(control) one app on one balance still starts its four runs (${s1})`);
}

// --- keyed calls: refused calls leave nothing; one connection cannot evict another ----
{
  const st = makeStore(64);
  const cj = make(st);
  const victim = { def, params: { v: 1 }, grant: { id: "victimG", keyId: "K3", capUsd: 5 }, idempotencyKey: "victim-1" };
  const a = await cj.start(victim);
  const b = await cj.start(victim);
  ok(a.url && b.again && b.url === a.url, "(control) a keyed retry is handed the same job");
  const ag = { id: "atk", keyId: "KA", capUsd: 50 };
  for (let k = 0; k < 4; k++) await cj.start({ def, params: { k }, grant: ag });
  let ref = 0;
  for (let i = 0; i < 5_001; i++) { const r = await cj.start({ def, params: {}, grant: ag, idempotencyKey: `x${i}` }); if (r.refused) ref++; }
  ok(ref === 5_001, `the other connection's 5,001 keyed calls are all refused (${ref})`);
  const runsBefore = st.runs();
  const c = await cj.start(victim);
  ok(c.again && c.url === a.url && st.runs() === runsBefore, `after them, the victim's retry is handed its own job, not a new run (again ${!!c.again}, runs ${runsBefore} -> ${st.runs()})`);
}

clearInterval(keepAlive);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
