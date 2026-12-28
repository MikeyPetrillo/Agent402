#!/usr/bin/env node
// A cap of 1 must mean 1 across every replica.
//
//   node scripts/test-shared-limit.js
//
// WHY: rate limits lived in a per-process Map, so scaling 1 -> 2 replicas
// doubled every one of them. The RATE_LIMIT_REPLICAS divisor fixes any budget
// larger than the replica count but CANNOT fix a budget of 1: dividing 1 by 2
// floors back to 1, because zero is an outage rather than a limit. The trial's
// per-tool cap is exactly 1, so it stayed doubled — measured in production as
// the same tool granting two trials.
//
// One shared counter is the only construction that makes a cap of 1 hold. These
// assertions run against an injected store rather than a live Redis: the
// property is "two callers share one counter", and a fake proves that exactly
// while a skipped test proves nothing.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spend, peek, refund, windowKey, sharedLimitEnabled, getSharedRedisClient, getSkippableRedisClient, connectionState, SKIP_MS, SKIP_MAX_MS, __setTestClient, __setSkipForTest } from "../src/shared-limit.js";
import { childJson } from "./lib/child-json.js";

let pass = 0, fail = 0;
const say = console.log.bind(console), sayFail = console.error.bind(console); // kept: a case below mutes the console
const ok = (c, m) => { if (c) { pass++; say(`ok - ${m}`); } else { fail++; sayFail(`FAIL - ${m}`); } };

// Minimal Redis-compatible store. INCR/DECR are atomic here for the same reason
// they are in Redis: single-threaded execution.
const makeStore = () => {
  const m = new Map();
  return {
    calls: { incr: 0, expire: 0, decr: 0 },
    async incr(k) { this.calls.incr++; const n = (m.get(k) || 0) + 1; m.set(k, n); return n; },
    async decr(k) { this.calls.decr++; const n = (m.get(k) || 0) - 1; m.set(k, n); return n; },
    async get(k) { return m.has(k) ? String(m.get(k)) : null; },
    async expire(k) { this.calls.expire++; return 1; },
    async set(k, v) { m.set(k, Number(v)); return "OK"; },
    _dump: m,
  };
};

// --- THE DEFECT, and the fix ------------------------------------------------
// Two replicas, one store. A cap of 1 must yield exactly one grant TOTAL.
{
  const store = makeStore();
  __setTestClient(store);
  ok(sharedLimitEnabled(), "shared limiting reports available when a store is present");

  const replicaA = await spend("trial-tool", "ip|uuid", 1, 3600);
  const replicaB = await spend("trial-tool", "ip|uuid", 1, 3600);
  ok(replicaA.limited === false, "replica A gets the one grant");
  ok(replicaB.limited === true,
    "replica B is refused — a cap of 1 means 1 across processes, which the in-memory limiter could not express");

  // The rejected increment must be handed back, or a refused caller inflates
  // the counter and extends their own lockout.
  ok(Number(store._dump.get(windowKey("trial-tool", "ip|uuid", 3600))) === 1,
    "an over-limit attempt does not inflate the counter");
  ok(store.calls.expire === 1, "the TTL is set once on creation, not refreshed on every hit (a sliding window never resets)");
}

// --- refund gives the grant back, and cannot mint budget --------------------
{
  const store = makeStore();
  __setTestClient(store);
  await spend("trial-tool", "k", 1, 3600);
  ok((await spend("trial-tool", "k", 1, 3600)).limited, "budget spent");
  await refund("trial-tool", "k", 3600);
  ok((await spend("trial-tool", "k", 1, 3600)).limited === false, "after a refund the grant is available again");

  await refund("trial-tool", "never-charged", 3600);
  const key = windowKey("trial-tool", "never-charged", 3600);
  ok(Number(store._dump.get(key)) === 0,
    "refunding an uncharged key floors at zero rather than minting negative budget");
}

// --- FAIL CLOSED ------------------------------------------------------------
// Granting when we cannot count turns a Redis outage into unmetered free
// access. A buyer paying is a worse experience; unbounded free calls are a
// worse failure.
{
  __setTestClient({
    async incr() { throw new Error("redis down"); },
    async decr() { throw new Error("redis down"); },
    async get() { throw new Error("redis down"); },
    async expire() { throw new Error("redis down"); },
    async set() { throw new Error("redis down"); },
  });
  const s = await spend("trial-tool", "k", 1, 3600);
  ok(s.limited === true && s.degraded === true, "a failing store reports LIMITED, not granted — fail closed");
  const p = await peek("trial-tool", "k", 1, 3600);
  ok(p.limited === true && p.degraded === true, "peek fails closed too");
  // A refund against a dead store must not throw into the request path.
  let threw = false;
  try { await refund("trial-tool", "k", 3600); } catch { threw = true; }
  ok(!threw, "a refund against a dead store never throws into the response path");
}

// --- An UNREACHABLE store must still take the shared path -------------------
//
// The fail-closed guarantee at the top of src/shared-limit.js was defeated by
// the branch that CHOSE it. sharedLimitEnabled() returned false once a connect
// failed, and the caller's `else` is the per-process limiter — which GRANTS. So
// a replica that could not reach Redis stopped refusing and began handing out
// its own private allowance: fail-OPEN, reached by a route the fail-closed code
// could not see. Observed in production as one tool granting two trials in a
// row while the logs showed connection timeouts.
//
// REDIS_URL is read at module load, so this runs in a child process with an
// unreachable address — the only way to observe the real boot-time behaviour.
{
  const { execFileSync } = await import("node:child_process");
  const probe = `
    import { sharedLimitEnabled, spend, connectionState } from "${new URL("../src/shared-limit.js", import.meta.url).href}";
    // Order matters, and it is the order production actually sees: the FIRST
    // request finds the flag clear, its spend fails and marks the store
    // unavailable, and the SECOND request is the one that used to be told
    // "not shared" and sent down the granting per-process branch. Checking
    // enabled before any connect attempt observes nothing.
    const t0 = Date.now();
    const first = await spend("trial-tool", "k", 1, 3600);
    const waitedMs = Date.now() - t0;
    const enabled = sharedLimitEnabled();
    const second = await spend("trial-tool", "k", 1, 3600);
    // The request path refuses on a short deadline while the connect keeps
    // running in the background, so the OUTCOME is recorded a moment later.
    // Poll for it rather than reading too early and asserting a null.
    for (let i = 0; i < 100 && connectionState().connected === null; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log(JSON.stringify({ enabled, limited: second.limited, degraded: second.degraded, first: first.limited, waitedMs, st: connectionState() }));
  `;
  let out = {};
  try {
    const raw = execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
      env: { ...process.env, REDIS_URL: "redis://127.0.0.1:6390" }, // nothing listening
      encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
    });
    out = childJson(raw);
  } catch (e) { console.error("probe failed:", e.message); }

  ok(out.enabled === true,
    "a CONFIGURED but unreachable store still reports the shared path — never silently downgrades to the per-process limiter that grants");
  ok(out.limited === true, "...and the call is REFUSED rather than granted (fail closed holds end to end)");
  ok(out.degraded === true, "...and the refusal is marked degraded so it is attributable, not silent");
  ok(out.st?.connected === false, "connectionState reports the store was NOT reached, separately from being configured");
  // The request must not inherit the connect budget. connectTimeout is 10s so a
  // slow IPv6 private network is not mistaken for an outage, but a buyer on the
  // trial gate must never wait that long for an answer that is "refused"
  // regardless. node-redis also backs off ~3s across its reconnect attempts,
  // which is exactly the wait this deadline exists to cap.
  ok(typeof out.waitedMs === "number" && out.waitedMs < 2500,
    `a refused call returns on a SHORT deadline, not the connect timeout (waited ${out.waitedMs}ms)`);
}

// --- SHARED_LIMITS_PREFIX: two runs on one Redis keep their own counters -----
// The trial counters key under the deployment's prefix, like every other shared
// counter (src/shared-limits.js), so a reused Redis never carries one run's
// trial into the next; an unset prefix keeps the key production has always used.
{
  const saved = process.env.SHARED_LIMITS_PREFIX;
  const bucket = Math.floor(Date.now() / 1000 / 3600);
  try {
    delete process.env.SHARED_LIMITS_PREFIX;
    ok(windowKey("trial-ip", "2001:db8:7:1::/64", 3600) === `rl:trial-ip:2001:db8:7:1::/64:${bucket}`, "no prefix: the key is the unprefixed one production uses");
    process.env.SHARED_LIMITS_PREFIX = "  ";
    ok(windowKey("trial-tool", "k|hash", 3600) === `rl:trial-tool:k|hash:${bucket}`, "a blank prefix is no prefix");
    process.env.SHARED_LIMITS_PREFIX = "run:A*1";
    ok(windowKey("trial-tool", "k|hash", 3600) === `rl:runA1:trial-tool:k|hash:${bucket}`, "the prefix is normalized as the other shared counters normalize it");

    const store = makeStore();
    __setTestClient(store);
    process.env.SHARED_LIMITS_PREFIX = "runA";
    const a1 = await spend("trial-tool", "ip|hash", 1, 3600);
    const a2 = await spend("trial-tool", "ip|hash", 1, 3600);
    process.env.SHARED_LIMITS_PREFIX = "runB";
    const b1 = await spend("trial-tool", "ip|hash", 1, 3600);
    ok(a1.limited === false && a2.limited === true, "CONTROL: inside one run the cap of 1 still holds (second call refused)");
    ok(b1.limited === false, "a second run on the same store does not see the first run's trial count");
    ok(Number(store._dump.get(`rl:runA:trial-tool:ip|hash:${bucket}`)) === 1 && Number(store._dump.get(`rl:runB:trial-tool:ip|hash:${bucket}`)) === 1 && !store._dump.has(`rl:trial-tool:ip|hash:${bucket}`), "each run counts under its own prefixed key, none under the bare key");
    await refund("trial-tool", "ip|hash", 3600);
    ok(Number(store._dump.get(`rl:runB:trial-tool:ip|hash:${bucket}`)) === 0 && Number(store._dump.get(`rl:runA:trial-tool:ip|hash:${bucket}`)) === 1, "a refund gives back the current run's count only");
  } finally {
    if (saved === undefined) delete process.env.SHARED_LIMITS_PREFIX; else process.env.SHARED_LIMITS_PREFIX = saved;
  }
}

// --- a store that is connected and stops answering ---------------------------
// One counter command that gets no answer in time, and the counters skip the
// store: they are answered as they are while it is away (this module's own:
// refused), at once. A check that must be shared still reads the store itself.
// The skip is bounded: one command of ours asks again, and an answer ends it.
// This section runs about 5 s and counts across it, so its window is one that
// does not turn meanwhile (a 60 s one restarted the count at a minute turn).
{
  const WINDOW = 1_000_000_000; // seconds: the next turn is in 2033
  const savedOp = process.env.SHARED_LIMITS_OP_MS;
  process.env.SHARED_LIMITS_OP_MS = "300";
  const quiet = console.error, log = console.log; console.error = () => {}; console.log = () => {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const store = makeStore(), never = () => new Promise(() => {});
  let hung = false, pings = 0, down = false;
  const incr = store.incr.bind(store), get = store.get.bind(store);
  store.incr = (k) => (down ? Promise.reject(new Error("refused")) : hung ? never() : incr(k));
  store.get = (k) => (hung ? never() : get(k));
  store.ping = () => { pings++; return hung ? never() : Promise.resolve("PONG"); };
  __setTestClient(store); __setSkipForTest({ ms: 900 });
  const alive = setInterval(() => {}, 1_000); // the bounds below run on timers that do not hold the process
  try {
    const timed = async (fn) => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };
    // Control: a command that fails at once is a failure of that command, never a skip.
    down = true; const failedFast = await spend("skip", "a", 5, WINDOW); down = false;
    ok(failedFast.degraded === true && (await getSkippableRedisClient()) === store && (await spend("skip", "a", 5, WINDOW)).limited === false, "control: a command that fails at once starts no skip, and the next one counts");
    hung = true;
    const [first, firstMs] = await timed(() => spend("skip", "a", 5, WINDOW));
    const [rest, restMs] = await timed(async () => { const out = []; for (let i = 0; i < 10; i++) out.push(await spend("skip", "a", 5, WINDOW), await peek("skip", "a", 5, WINDOW)); return out; });
    ok(first.limited === true && first.degraded === true && firstMs >= 280, `the first command that gets no answer waits its own bound, and is refused (${Math.round(firstMs)} ms)`);
    ok(rest.every((r) => r.limited === true && r.degraded === true) && restMs < 250 && (await getSkippableRedisClient()) === null, `after it, twenty more are answered at once, each refused as when the store is away (${Math.round(restMs)} ms)`);
    ok(pings === 0 && connectionState().skips >= 1, "nothing asks the store for a counter while it is skipped");
    ok((await getSharedRedisClient()) === store, "a check that must be shared still gets the store itself, with its own bound and its own refusal");
    // The shared counters of src/shared-limits.js skip it the same way, and say so as they do when it is away.
    {
      const { createRedisLimits } = await import("../src/shared-limits.js");
      const limits = createRedisLimits(getSkippableRedisClient), [r, ms] = await timed(() => limits.windowRead("skip-w", "k", { windowMs: 1_000 }));
      ok(r.ok === false && r.error === "redis unavailable" && ms < 250, `a shared window read is answered at once as when the store is away (${r.error}, ${Math.round(ms)} ms)`);
    }
    // The skip runs out: one command of ours asks, callers are still answered at once, and no answer doubles the skip.
    await sleep(1_000);
    const [duringProbe, probeMs] = await timed(() => spend("skip", "a", 5, WINDOW));
    await sleep(450);
    ok(pings === 1 && duringProbe.degraded === true && probeMs < 250 && (await getSkippableRedisClient()) === null, `once the skip has run out one command of ours asks again, and no caller waits on it (${pings} asked, ${Math.round(probeMs)} ms)`);
    await sleep(1_000);
    ok(pings === 1 && (await getSkippableRedisClient()) === null, "a store that still does not answer is skipped for longer before it is asked again");
    // The store answers again: the next probe ends the skip, and the counter is the shared one again, with what it held.
    hung = false;
    await sleep(1_100); await getSkippableRedisClient(); await sleep(200);
    const back = await spend("skip", "a", 5, WINDOW);
    ok(pings === 2 && back.limited === false && back.degraded === false && back.count === 2, `an answered probe ends the skip, and the count goes on from where it was (${JSON.stringify(back)})`);
    ok(SKIP_MS >= 1_000 && SKIP_MAX_MS <= 60_000 && SKIP_MAX_MS >= SKIP_MS, "the skip is bounded");
  } finally {
    clearInterval(alive); console.error = quiet; console.log = log;
    __setSkipForTest(); __setTestClient(null);
    if (savedOp === undefined) delete process.env.SHARED_LIMITS_OP_MS; else process.env.SHARED_LIMITS_OP_MS = savedOp;
  }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
