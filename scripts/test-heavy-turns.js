#!/usr/bin/env node
// The heavy runs take turns (src/heavy-turns.js): the crawl persist, the
// decide export, the Solana and Base board scans and the discovery walk.
//   * a waiter is never passed over by a later one (first come, first served);
//   * a long run gives way at its yield point to a waiting short one and takes
//     its turn back after; a checkpoint outside a heavy run does nothing;
//   * a wait past its bound answers false (the caller goes on or retries);
//   * under contention (five kinds, each starting runs over and over, the
//     persist never yielding) no two kinds ever hold the turn at once, and
//     every kind finishes all its runs (no starvation);
//   * the Solana scan holds the turn while it reads and gives way before a
//     payTo to a waiting persist, and the MPP scan before an RPC range; the Base scan, the discovery walk and the
//     export are wired the same way (source pins).
// Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { indexSource } from "./lib/server-source.js";
process.env.SOLANA_LB_CACHE_FILE = join(mkdtempSync(join(tmpdir(), "heavy-turns-")), "lb.json");
process.env.SOLANA_LB_RETRY_PAUSE_MS = "0";
process.env.SOLANA_LB_CONCURRENCY = "1";
process.env.MPP_LB_CACHE_FILE = join(mkdtempSync(join(tmpdir(), "heavy-turns-mpp-")), "mpp-lb.json");

const H = await import("../src/heavy-turns.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
H._setHeavyPollForTest(2);

// ---- first come, first served -------------------------------------------------
{
  H._resetHeavyForTest();
  const order = [];
  const rel = H.beginHeavy("persist");
  const a = H.heavyIdle("export", 5000).then((r) => { order.push("export"); return r; });
  await sleep(5);
  const b = H.heavyIdle("solana-board", 5000).then((r) => { order.push("solana-board"); return r; });
  await sleep(5);
  rel();
  const ra = await a;
  const releaseA = H.beginHeavy("export");
  await sleep(20);
  ok(ra === true && order.join() === "export", `the earlier waiter gets the turn; the later one waits behind it (${order.join()})`);
  releaseA();
  ok((await b) === true && order.join() === "export,solana-board", "the later waiter runs once the earlier one ends");
}

// ---- a wait past its bound answers false ------------------------------------
{
  H._resetHeavyForTest();
  const rel = H.beginHeavy("persist");
  const t0 = Date.now();
  const r = await H.heavyIdle("export", 40);
  ok(r === false && Date.now() - t0 >= 35, `a wait past its bound answers false (${Date.now() - t0} ms)`);
  rel();
  ok((await H.heavyIdle("export", 40)) === true, "control: with nothing held the turn is given at once");
}

// ---- a long run gives way at its yield point ----------------------------------
{
  H._resetHeavyForTest();
  ok((await H.heavyCheckpoint()) === false, "a checkpoint outside a heavy run does nothing");
  const events = [];
  let steps = 0;
  const long = H.runHeavy("solana-board", async () => {
    for (let i = 0; i < 20; i++) { await H.heavyCheckpoint(); events.push(`scan${i}`); steps++; await sleep(2); }
  });
  await waitUntil(() => steps >= 3, { deadlineMs: 5000 });
  const short = (async () => {
    const rel = await H.acquireHeavy("index-persist", 5000);
    const got = rel !== null;
    events.push("persist-start"); await sleep(15); events.push("persist-end");
    rel();
    return got;
  })();
  ok((await short) === true, "the waiting persist got the turn without waiting out the scan");
  await long;
  const i0 = events.indexOf("persist-start"), i1 = events.indexOf("persist-end");
  ok(i0 > 0 && i1 === i0 + 1 && events.filter((e) => e.startsWith("scan")).length === 20, `the scan paused for the whole persist, then finished every step (${events.slice(Math.max(0, i0 - 1), i1 + 2).join(" ")})`);
  ok(H.heavyStats().yields >= 1, `the scan gave way at a yield point (${H.heavyStats().yields})`);
}

// ---- contention: never two at once, nobody starves ---------------------------
{
  H._resetHeavyForTest();
  let worstHolders = 0, sampling = true;
  (async () => { while (sampling) { const held = H.heavyStats().held; worstHolders = Math.max(worstHolders, Object.keys(held).length); await new Promise((r) => setImmediate(r)); } })();
  const done = {};
  const kinds = [
    { name: "index-persist", runs: 6, yields: false, steps: 3 },
    { name: "decide-export", runs: 6, yields: true, steps: 8 },
    { name: "solana-board", runs: 4, yields: true, steps: 12 },
    { name: "base-board", runs: 4, yields: true, steps: 12 },
    { name: "mpp-board", runs: 4, yields: true, steps: 12 },
    { name: "index-discovery", runs: 4, yields: true, steps: 10 },
  ];
  const loops = kinds.map(async (k) => {
    done[k.name] = 0;
    for (let r = 0; r < k.runs; r++) {
      if (k.yields) await H.runHeavy(k.name, async () => { for (let s = 0; s < k.steps; s++) { await H.heavyCheckpoint(); await sleep(1); } }, { waitMs: 60_000 });
      else { const rel = await H.acquireHeavy(k.name, 60_000, { goOn: true }); try { await sleep(3); } finally { rel(); } }
      done[k.name]++;
      await sleep(Math.floor(Math.random() * 3));
    }
  });
  const t0 = Date.now();
  await Promise.race([Promise.all(loops), sleep(30_000)]);
  sampling = false;
  ok(kinds.every((k) => done[k.name] === k.runs), `every kind finished all its runs under contention, none starved (${JSON.stringify(done)} in ${Date.now() - t0} ms)`);
  ok(worstHolders <= 1, `no two kinds ever held the turn at once (most at once: ${worstHolders})`);
  ok(H.heavyStats().timedOut === 0, `no wait reached its bound (${H.heavyStats().timedOut})`);
}

// ---- the Solana scan holds the turn and gives way before a payTo -------------
{
  H._resetHeavyForTest();
  const sol = await import("../src/solana-leaderboard.js");
  sol.__resetSolanaLeaderboardForTest();
  const P = Array.from({ length: 12 }, (_, i) => `PayH${String(i).padStart(2, "0")}x`.padEnd(44, "1"));
  const listPayTos = async () => new Map(P.map((p, i) => [p, new Set([`https://h${i}.example`])]));
  const reads = [];
  let persistAt = -1;
  const readFn = async (payTo) => { reads.push(payTo); await sleep(3); return { credits: 1, payers: 1, rpcCalls: 1, read: 1 }; };
  const run = sol.refreshSolanaLeaderboard({ listPayTos, readFn, prime: () => {}, windowHours: 168 });
  await waitUntil(() => reads.length >= 3, { deadlineMs: 5000 });
  ok(H.heavyStats().held["solana-board"] === 1, "the Solana scan holds the turn while it reads");
  const rel = await H.acquireHeavy("index-persist", 5000);
  const got = rel !== null;
  persistAt = reads.length;
  await sleep(20);
  const duringPersist = reads.length - persistAt;
  rel();
  await run;
  ok(got === true && duringPersist === 0 && reads.length === 12, `a waiting persist gets the turn before the scan's next payTo, and the scan reads none while it runs, then finishes (${duringPersist} read during it, ${reads.length} in all)`);
}

// ---- the MPP scan holds the turn and gives way before an RPC range ----------
{
  H._resetHeavyForTest();
  const mpp = await import("../src/mpp-leaderboard.js");
  mpp.__testReset();
  const recipient = "0x" + "ab".repeat(20);
  const snapshot = { sellers: [{ verified: true, name: "seller", origin: "https://s.example", offers: [{ method: "tempo", intent: "charge", recipient, currency: "0x20c000000000000000000000b9537d11c60e8b50", chainId: 4217 }] }] };
  const ranges = [];
  const rpcFn = async (method, params) => {
    if (method === "eth_blockNumber") return "0x" + (33_000 * 12).toString(16);
    ranges.push(params[0].fromBlock);
    await sleep(30);
    return [];
  };
  // The window is three ranges (99,000 blocks in 33,000-block reads).
  // Control first: with nothing waiting the scan reads all three and holds the turn throughout.
  const before = H.heavyStats().yields;
  const run0 = mpp.refreshMppLeaderboard({ snapshot, rpcFn, feed: null, peerFreshMs: 0 });
  await waitUntil(() => ranges.length >= 1, { deadlineMs: 5000 });
  ok(H.heavyStats().held["mpp-board"] === 1, "the MPP scan holds the turn while it reads");
  await run0;
  ok(ranges.length === 3 && H.heavyStats().yields === before && !H.heavyStats().held["mpp-board"], `control: with nothing waiting it reads every range without giving way, then lets the turn go (${ranges.length} ranges)`);
  ranges.length = 0;
  const yieldsBefore = H.heavyStats().yields;
  const run = mpp.refreshMppLeaderboard({ snapshot, rpcFn, feed: null, peerFreshMs: 0 });
  await waitUntil(() => ranges.length >= 1, { deadlineMs: 5000 });
  const rel = await H.acquireHeavy("index-persist", 5000);
  const at = ranges.length;
  await sleep(20);
  const during = ranges.length - at;
  ok(rel !== null && during === 0 && at < 3 && H.heavyStats().yields > yieldsBefore, `a waiting persist gets the turn before the MPP scan's next range, and the scan reads none while it runs (${at} read before it, ${during} during it)`);
  rel?.();
  const board = await run;
  ok(ranges.length === 3 && board?.rows?.length === 1, `the MPP scan then finishes every range and ranks its recipient (${ranges.length} ranges, ${board?.rows?.length} row)`);
  mpp.__testReset();
}

// ---- yield points of one run reached at once share one yield -----------------
{
  H._resetHeavyForTest();
  // The discovery walk's sources run in parallel under one handle; a persist
  // arrives while they run. Every mark is given back at the end.
  const walk = H.runHeavy("index-discovery", async () => {
    const source = async () => { for (let page = 0; page < 6; page++) { await H.heavyCheckpoint({ pollMs: 2 }); await sleep(3); } };
    await Promise.allSettled([source(), source(), source()]);
  });
  await sleep(5);
  const persist = (async () => { const rel = await H.acquireHeavy("index-persist", 2000, { goOn: true }); await sleep(20); rel?.(); })();
  await Promise.all([walk, persist]);
  const st = H.heavyStats();
  ok(JSON.stringify(st.held) === "{}" && st.waiting === 0, `concurrent yield points under one run leave no mark behind (${JSON.stringify(st)})`);
  const t0 = Date.now();
  const got = await H.acquireHeavy("decide-export", 300);
  ok(!!got && Date.now() - t0 < 100, "and the next kind takes the turn at once");
  got?.();
}

// ---- an aborted run stops waiting at its yield point --------------------------
{
  H._resetHeavyForTest();
  const ac = new AbortController();
  const relOther = H.beginHeavy("index-persist");
  let waited = -1;
  const run = H.runHeavy("solana-board", async () => {
    const w = H.heavyIdle("decide-export", 5000); // a waiter, so the checkpoint yields
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 30);
    await H.heavyCheckpoint({ pollMs: 1000, signal: ac.signal, maxWaitMs: 5000 });
    waited = Date.now() - t0;
    return w;
  }, { waitMs: 0 });
  relOther();
  await sleep(50);
  ok(waited >= 0 && waited < 500, `an aborted run's yield wait ends with its signal, not its poll or bound (${waited} ms)`);
  await run;
  await sleep(20);
  ok(JSON.stringify(H.heavyStats().held) === "{}", `and it holds no mark after it ends (${JSON.stringify(H.heavyStats().held)})`);
}

// ---- wiring --------------------------------------------------------------------
{
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  ok(/runHeavy\("base-board", \(\) => refreshOnceUnleased\(\.\.\.args\)\)/.test(src("leaderboard.js")) && (src("leaderboard.js").match(/await heavyCheckpoint\(\{ signal \}\);/g) || []).length === 2, "the Base scan takes its turn and gives way before each log range");
  for (const f of ["solana-leaderboard.js", "mpp-leaderboard.js"]) ok(!/await heavyCheckpoint\(\);/.test(src(f)) && /await heavyCheckpoint\(\{ signal \}\);/.test(src(f)), `${f}: each yield point reads the scan's abort signal`);
  ok(/runHeavy\("index-discovery"/.test(indexSource()) && (indexSource().match(/await heavyCheckpoint\(\);/g) || []).length >= 2, "the discovery walk takes its turn and gives way before each page");
  {
    const ex = src("decide/index-export.js");
    const skip = ex.indexOf("if (e.unchanged) continue;"), yieldAt = ex.indexOf("if (performance.now() - sinceYield >= EXPORT_YIELD_MS) { await heavyCheckpoint();");
    ok(skip > 0 && yieldAt > skip && !/% EXPORT_YIELD_ROWS/.test(ex), "the export gives way by the time spent on rows it built, an unchanged row skipped first");
  }
  ok(/holdHeavy\("decide-export", taken\)/.test(src("decide/index-export.js")) && /await heavyCheckpoint\(\)/.test(src("decide/index-export.js")), "the export holds its turn and gives way at its yield points");
  ok(/await acquireHeavy\("index-persist", PERSIST_HEAVY_WAIT_MS, \{ goOn: true \}\)/.test(indexSource()) && /runHeavy\("solana-board"/.test(src("solana-leaderboard.js")), "the persist and the Solana scan take their turns");
}

console.log(`test-heavy-turns: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
