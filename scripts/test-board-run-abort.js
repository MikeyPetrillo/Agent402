#!/usr/bin/env node
// A board rebuild past its bound stops (src/board-refresh-slots.js aborts the
// run's signal; each board reads it at its scan's yield points). Offline: an
// in-memory chain per board plays the RPC.
//
//   * the schedule: a run that settles cut short ({ aborted: true }) after its
//     bound leaves the word stalled (the board did not rebuild); the log line
//     names the board
//   * Solana: an aborted scan starts no further payTo, keeps the published
//     board, saves the cursors its rows moved, and the next run resumes from
//     them; a run asked for while the cut scan winds down waits for it and
//     then rebuilds (never handed the cut scan, never two scans at once)
//   * MPP: the transfer feed stops before its next page; the RPC scan stops
//     before its next range; the published board stays; a run asked for
//     during the wind-down waits and rebuilds
//   * Base: every eth_getLogs range not yet read fails at once, the published
//     board stays, the log cache keeps its cursor, the next scan gives the
//     reference board; a tick during the wind-down waits and rebuilds
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { createServer } from "node:http";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const guard = setTimeout(() => { console.error("FAIL - the suite did not finish in time (a run did not stop)"); process.exit(1); }, 90_000);
const tick = () => new Promise((r) => setImmediate(r));

const SOL_FILE = join(mkdtempSync(join(tmpdir(), "board-abort-sol-")), "lb.json");
process.env.SOLANA_LB_CACHE_FILE = SOL_FILE;
process.env.SOLANA_LB_CHECKPOINT_MS = "3600000"; // only the stop at the bound saves mid-scan
process.env.SOLANA_LB_RETRY_PAUSE_MS = "0";
process.env.SOLANA_LB_CONCURRENCY = "1";

const S = await import("../src/board-refresh-slots.js");
const sol = await import("../src/solana-leaderboard.js");
const { creditFromTx } = await import("../src/solana-buyer.js");
const mpp = await import("../src/mpp-leaderboard.js");
const { syncTempoTransfers, emptyFeedState } = await import("../src/tempo-transfers.js");
const { TEMPO_USDC } = await import("../src/tempo-buyer.js");
const LB = await import("../src/leaderboard.js");
const C = await import("../src/leaderboard-log-cache.js");

// ---- 1. the schedule: a cut-short run is not a finish ------------------------
{
  S.__resetBoardRefresh();
  const H = 3_600_000, MIN = 60_000;
  let t = Date.parse("2026-11-21T00:00:00Z") + 9 * H - 5 * MIN;
  const timers = new Map(); let seq = 0;
  const setTimer = (fn, ms) => { const id = ++seq; timers.set(id, { at: t + Math.max(0, ms), fn, id }); return { id, unref() {} }; };
  const clearTimer = (h) => { if (h) timers.delete(h.id); };
  const runTo = async (to) => {
    for (;;) {
      const due = [...timers.values()].filter((x) => x.at <= to).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      timers.delete(due.id); t = Math.max(t, due.at); due.fn();
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }
    t = to; for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  const warns = [], errors = [];
  const slot = Date.parse("2026-11-21T09:00:00Z");
  let calls = 0;
  const s = S.scheduleBoardRefresh({ board: "solana", now: () => t, setTimer, clearTimer, heapHigh: () => false, runMaxMs: 30 * MIN, log: { log() {}, warn: (m) => warns.push(m), error: (m) => errors.push(m) },
    // The first run stops when its signal fires; the second finishes.
    run: ({ signal }) => (++calls === 1 ? new Promise((res) => signal.addEventListener("abort", () => setTimeout(() => res({ aborted: true }), 0))) : Promise.resolve({ ok: true })) });
  await runTo(slot + 31 * MIN);
  await new Promise((r) => setTimeout(r, 5)); await runTo(slot + 32 * MIN);
  ok(S.boardRefreshStatus().status === "stalled", `a run cut short at its bound leaves the word stalled (${S.boardRefreshStatus().status})`);
  ok(errors.some((m) => m.startsWith("[board-refresh] solana: ")) && warns.some((m) => /^\[board-refresh\] solana: slot stopped at its bound/.test(m)), `the log lines name the board (${JSON.stringify([...errors, ...warns])})`);
  await runTo(slot + 12 * H + MIN);
  ok(calls === 2 && S.boardRefreshStatus().status === "ok", "the next slot's finished run clears it");
  s.stop();
}

// ---- 2. Solana ----------------------------------------------------------------
{
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const P = ["Pay1111111111111111111111111111111111111111", "Pay2222222222222222222222222222222222222222", "Pay3333333333333333333333333333333333333333"];
  const nowSec = Math.floor(Date.now() / 1000);
  const chains = new Map(P.map((p, k) => [p, Array.from({ length: 20 }, (_, i) => ({ signature: `${k}s${20 - i}`, blockTime: nowSec - 600 - i * 60, buyer: `Buyer${i % 5}`, amount: 1000 }))]));
  const txOf = new Map();
  const index = () => { txOf.clear(); for (const [payTo, c] of chains) for (const x of c) txOf.set(x.signature, { payTo, x }); };
  index();
  let hook = null; // (method, payTo) before each answer
  const log = [];
  const rpc = async (method, params) => {
    const payTo = method === "getTokenAccountsByOwner" ? params[0] : method === "getSignaturesForAddress" ? params[0].slice(4) : txOf.get(params[0])?.payTo;
    log.push({ method, payTo });
    if (hook) hook(method, payTo);
    if (method === "getTokenAccountsByOwner") return { value: [{ pubkey: `ATA-${payTo}` }] };
    if (method === "getSignaturesForAddress") {
      const chain = chains.get(payTo) || [];
      const { limit = 1000, before, until } = params[1] || {};
      let i = before ? chain.findIndex((x) => x.signature === before) + 1 : 0;
      const out = [];
      for (; i < chain.length && out.length < limit; i++) { if (chain[i].signature === until) break; out.push(chain[i]); }
      return out.map(({ signature, blockTime }) => ({ signature, blockTime, err: null }));
    }
    if (method === "getTransaction") {
      const { payTo: owner, x } = txOf.get(params[0]);
      return { blockTime: x.blockTime, meta: { err: null,
        preTokenBalances: [{ accountIndex: 0, mint: USDC, owner, uiTokenAmount: { amount: "0" } }, { accountIndex: 1, mint: USDC, owner: x.buyer, uiTokenAmount: { amount: "999999" } }],
        postTokenBalances: [{ accountIndex: 0, mint: USDC, owner, uiTokenAmount: { amount: String(x.amount) } }, { accountIndex: 1, mint: USDC, owner: x.buyer, uiTokenAmount: { amount: String(999999 - x.amount) } }] } };
    }
    throw new Error("unknown " + method);
  };
  const listPayTos = async () => new Map(P.map((p, i) => [p, new Set([`https://s${i}.example`])]));
  const count = (snap, p) => snap.rows.find((r) => (r.payTo ?? r.sellerProvided?.payees?.[0]?.payTo) === p)?.inboundTransfers;
  const base = { listPayTos, rpc, creditFromTx, prime: () => {}, windowHours: 168 };

  await sol.refreshSolanaLeaderboard(base);
  const first = sol.getSolanaLeaderboardSnapshot({ window: "24h" });
  ok(P.every((p) => count(first, p) === 20), `control: the first scan reads every payTo (${P.map((p) => count(first, p))})`);
  const firstAt = sol.getSolanaLeaderboardSnapshot().at ?? first.at;

  // Five new payments each; the scan is aborted while it reads the second payTo.
  for (const [k, p] of P.entries()) chains.set(p, [...Array.from({ length: 5 }, (_, i) => ({ signature: `${k}n${5 - i}`, blockTime: nowSec - 30 - i, buyer: "BuyerN", amount: 1000 })), ...chains.get(p)]);
  index();
  const ac = new AbortController();
  let abortedAt = -1, run3 = null, run2Settled = false;
  hook = (method, payTo) => {
    if (abortedAt < 0 && payTo === P[1] && method === "getSignaturesForAddress") {
      ac.abort(); abortedAt = log.length;
      // A run asked for while the cut scan winds down.
      run3 = sol.refreshSolanaLeaderboard(base);
    }
  };
  const r2 = await sol.refreshSolanaLeaderboard({ ...base, signal: ac.signal });
  run2Settled = true;
  ok(r2?.aborted === true, `the aborted scan answers { aborted: true } (${JSON.stringify(r2)})`);
  ok(sol.getSolanaLeaderboardSnapshot({ window: "24h" }).rows.every((r) => r.inboundTransfers === 20), "the published board is the previous one (no half-built board)");
  const doc = existsSync(SOL_FILE) ? JSON.parse(readFileSync(SOL_FILE, "utf8")) : null;
  ok(doc?.state?.[P[0]]?.lastSig === "0n5" && doc.rows.every((r) => r.payTo && Number(doc.at) === Number(firstAt || doc.at)), `the cursor the first payTo moved is saved with the previous board (${doc?.state?.[P[0]]?.lastSig})`);
  hook = null;
  const r3 = await run3;
  const snap3 = sol.getSolanaLeaderboardSnapshot({ window: "24h" });
  ok(r3?.aborted !== true && P.every((p) => count(snap3, p) === 25), `the run asked for during the wind-down waited and rebuilt: every payment once (${P.map((p) => count(snap3, p))})`);
  const p0reads = log.slice(abortedAt).filter((e) => e.payTo === P[0] && e.method === "getTransaction").length;
  ok(p0reads === 0, `the next run resumed from the saved cursor: none of the first payTo's payments read again (${p0reads})`);
  // One scan at a time: the cut scan's last read of the second payTo comes
  // before the rebuild's first read (of the first payTo's head).
  const afterCut = log.slice(abortedAt);
  const firstP0 = afterCut.findIndex((e) => e.payTo === P[0]);
  const cutReads = afterCut.slice(0, firstP0 < 0 ? afterCut.length : firstP0);
  ok(firstP0 >= 0 && cutReads.every((e) => e.payTo === P[1] && e.method !== "getTransaction") && !afterCut.slice(firstP0).some((e, i, a) => e.payTo === P[1] && a.slice(i).some((x) => x.payTo === P[0])), `no two scans at once: the cut scan read no transaction after its signal, then the rebuild read in order (${afterCut.map((e) => e.payTo?.slice(3, 4)).join("")})`);
  void run2Settled;
}

// ---- 3. MPP --------------------------------------------------------------------
{
  // The feed: three pages; aborted after the first.
  const ac = new AbortController();
  let fetches = 0;
  const fetchImpl = async () => { fetches++; if (fetches === 1) ac.abort(); return { ok: true, status: 200, json: async () => ({ data: Array.from({ length: 50 }, () => ({})), nextCursor: `c${fetches}` }) }; };
  const st = emptyFeedState();
  const r = await syncTempoTransfers(st, { apiKey: "k", token: TEMPO_USDC, fetchImpl, signal: ac.signal });
  ok(fetches === 1 && r.aborted === true && r.complete === false && r.pages === 1, `the feed stops before its next page (${fetches} fetch, ${JSON.stringify(r)})`);

  mpp.__testReset();
  const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const topic = (a) => "0x" + a.toLowerCase().slice(2).padStart(64, "0");
  const A = "0x1111111111111111111111111111111111111111", P1 = "0x9999999999999999999999999999999999999999";
  const snap = { verifiedSellers: 1, discoveredTotal: 1, sellers: [{ name: "Alpha", origin: "https://alpha.example", serviceUrl: "https://alpha.example", url: "https://alpha.example", verified: true, verifiedAt: 1, lastProbeAt: 1, endpoints: [], offers: [{ method: "tempo", intent: "charge", recipient: A, currency: TEMPO_USDC.toLowerCase(), chainId: 4217 }] }] };
  const LATEST = 1_000_000;
  let getLogs = 0, hook = null;
  const order = [];
  const rpcFn = async (method, params) => {
    order.push(method);
    if (hook) hook(method);
    if (method === "eth_blockNumber") return "0x" + LATEST.toString(16);
    if (method === "eth_getLogs") { getLogs++; return parseInt(params[0].fromBlock, 16) === LATEST - mpp.MPP_LB_WINDOW_BLOCKS + 1 ? [{ topics: [T, topic(P1), topic(A)], data: "0x3e8" }] : []; }
    throw new Error("unexpected " + method);
  };
  const first = await mpp.refreshMppLeaderboard({ snapshot: snap, rpcFn, now: 10, self: null });
  const fullRanges = getLogs;
  ok(first?.generatedAt === 10 && fullRanges >= 3, `control: the RPC scan reads ${fullRanges} ranges and publishes`);
  const ac2 = new AbortController();
  getLogs = 0;
  let run3 = null, cutSettled = false, run3FirstAfterSettle = null;
  hook = (method) => {
    if (method === "eth_getLogs" && getLogs === 1 && !ac2.signal.aborted) {
      ac2.abort();
      run3 = mpp.refreshMppLeaderboard({ snapshot: snap, rpcFn, now: 30, self: null });
    }
    if (method === "eth_blockNumber" && ac2.signal.aborted && run3FirstAfterSettle === null) run3FirstAfterSettle = cutSettled;
  };
  const r2 = await mpp.refreshMppLeaderboard({ snapshot: snap, rpcFn, now: 20, self: null, signal: ac2.signal });
  cutSettled = true;
  const rangesInCut = getLogs;
  ok(r2?.aborted === true && rangesInCut === 2, `the RPC scan stops before its next range (${rangesInCut} of ${fullRanges} ranges, ${JSON.stringify(r2?.aborted)})`);
  ok(mpp.mppLeaderboardSnapshot(21).generatedAt === 10 && !mpp.mppLeaderboardSnapshot(21).lastError, "the published board is the previous one, with no error recorded");
  const r3 = await run3;
  hook = null;
  ok(r3?.generatedAt === 30 && mpp.mppLeaderboardSnapshot(31).generatedAt === 30 && run3FirstAfterSettle === true, `the run asked for during the wind-down waited for the cut rebuild, then rebuilt (${r3?.generatedAt}, waited ${run3FirstAfterSettle})`);
}

// ---- 4. Base --------------------------------------------------------------------
{
  const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const hex = (n) => "0x" + n.toString(16);
  const addr = (prefix, i) => "0x" + prefix + i.toString(16).padStart(40 - prefix.length, "0");
  const topic = (a) => "0x" + "0".repeat(24) + a.slice(2);
  const SELLERS = Array.from({ length: 40 }, (_, i) => addr("5e11", i));
  const PAYERS = Array.from({ length: 30 }, (_, i) => addr("ba7e", i));
  const LOGS = [];
  for (let block = 1; block <= 20_000; block += 7) {
    LOGS.push({ address: USDC, topics: [TRANSFER, topic(PAYERS[block % PAYERS.length]), topic(SELLERS[block % SELLERS.length])], data: "0x" + (10_000).toString(16).padStart(64, "0"), blockNumber: hex(block), logIndex: "0x0" });
  }
  let HEAD = 12_000, hook = null, holdLogs = false;
  const calls = [], held = [];
  const srv = createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      const send = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.url.startsWith("/bazaar")) {
        const items = SELLERS.map((w, i) => ({ resource: `https://s${i}.example/api`, accepts: [{ network: "eip155:8453", asset: USDC, payTo: w, amount: "10000" }] }));
        return send(/offset=0/.test(req.url) ? { items, pagination: { total: items.length } } : { items: [] });
      }
      const j = JSON.parse(body || "{}");
      if (j.method === "eth_blockNumber") { calls.push("head"); if (hook) hook("head"); return send({ jsonrpc: "2.0", id: j.id, result: hex(HEAD) }); }
      if (j.method === "eth_getLogs") {
        const p = j.params[0];
        calls.push("logs");
        if (hook) hook("logs");
        if (holdLogs) { held.push(() => send({ jsonrpc: "2.0", id: j.id, result: [] })); return; }
        const from = parseInt(p.fromBlock, 16), to = parseInt(p.toBlock, 16);
        const tos = new Set((p.topics[2] || []).map((t) => t.toLowerCase()));
        return send({ jsonrpc: "2.0", id: j.id, result: LOGS.filter((l) => { const b = parseInt(l.blockNumber, 16); return b >= from && b <= to && b <= HEAD && tos.has(l.topics[2]); }) });
      }
      return send({ jsonrpc: "2.0", id: j.id, error: { code: -32601, message: "no" } });
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const opts = { bazaarUrl: `${url}/bazaar`, rpcs: [`${url}/rpc`], spanBlocks: 10_000, chunkBlocks: 1_000, walletChunk: 200, fundingScan: false };
  const figures = (snap) => JSON.stringify(snap.leaderboard);
  const dir = mkdtempSync(join(tmpdir(), "board-abort-base-"));
  const cache = C.createLogWindowCache({ store: C.createLogCacheStore({ prefix: "abort", dir }), token: USDC, segmentBlocks: 4_000, reorgMarginBlocks: 50 });

  // Warm the cache, then the head moves on by several chunks.
  await LB.runLeaderboard({ ...opts, logCache: cache }); await cache.persist();
  HEAD = 18_000;
  const ref = await LB.runLeaderboard({ ...opts });
  const cursorBefore = cache.stats().lastCursor;

  const ac = new AbortController();
  calls.length = 0;
  let atAbort = -1;
  hook = (k) => { if (k === "logs" && atAbort < 0) { ac.abort(); atAbort = calls.length; } };
  const cut = await LB.runLeaderboard({ ...opts, logCache: cache, signal: ac.signal });
  hook = null;
  ok(cut?.aborted === true && !cut.leaderboard, `the aborted scan answers { aborted: true } and returns no board (${JSON.stringify(Object.keys(cut || {}))})`);
  ok(calls.slice(atAbort).filter((k) => k === "logs").length === 0, `no eth_getLogs range is read after the abort (${calls.slice(atAbort).length} later call(s))`);
  await cache.persist();
  ok(cache.stats().lastCursor === cursorBefore, `the log cache's cursor holds where the cut left it (${cache.stats().lastCursor} vs ${cursorBefore})`);
  const resumed = await LB.runLeaderboard({ ...opts, logCache: cache });
  ok(figures(resumed) === figures(ref), "the next scan from the kept cache gives the reference board");

  // Through the refresh tick: the published board stays, and a tick during the wind-down rebuilds.
  const prev = { ...resumed, asOf: "2026-01-01T00:00:00.000Z" };
  LB._setLeaderboardSnapshotForTests(prev);
  HEAD = 19_000;
  const ac2 = new AbortController();
  let second = null, firstSettled = false, secondSawSettled = null;
  hook = (k) => {
    if (k === "logs" && !ac2.signal.aborted) { ac2.abort(); second = LB.__refreshTickForTest({ ...opts, logCache: cache }); }
    else if (k === "head" && ac2.signal.aborted && secondSawSettled === null) secondSawSettled = firstSettled;
  };
  const t1 = await LB.__refreshTickForTest({ ...opts, logCache: cache, signal: ac2.signal });
  firstSettled = true;
  ok(t1?.aborted === true && LB.getLeaderboardSnapshot().asOf === prev.asOf, `the aborted tick keeps the published board (${LB.getLeaderboardSnapshot().asOf})`);
  await second;
  hook = null;
  ok(LB.getLeaderboardSnapshot().asOf !== prev.asOf && secondSawSettled === true, `a tick asked for during the wind-down waited for the cut scan, then rebuilt (${LB.getLeaderboardSnapshot().asOf}, waited ${secondSawSettled})`);

  // A cut scan that does not settle (its read held open): a tick waiting on
  // it stops when its own signal fires, and leaves no waiter behind.
  HEAD = 19_500;
  const ac3 = new AbortController();
  hook = (k) => { if (k === "logs" && !ac3.signal.aborted) { ac3.abort(); holdLogs = true; } };
  const stuck = LB.__refreshTickForTest({ ...opts, logCache: cache, signal: ac3.signal });
  const logsHeld = await waitUntil(() => held.length, { stepMs: 10 });
  ok(logsHeld, "the cut scan holds its logs read inside the 60 s deadline");
  hook = null;
  const waits = [];
  for (let slot = 0; slot < 3; slot++) {
    const ac = new AbortController();
    const t = LB.__refreshTickForTest({ ...opts, logCache: cache, signal: ac.signal });
    await tick(); await tick();
    ac.abort();
    waits.push(await Promise.race([t, new Promise((r) => setTimeout(() => r("still waiting"), 2000))]));
  }
  ok(held.length === 1 && waits.every((w) => w?.aborted === true), `ticks waiting on a cut scan that has not settled stop at their own signal (${JSON.stringify(waits)})`);
  const SL = await import("../src/board-refresh-slots.js");
  const lingering = LB.__warmingRunForTest?.() ? SL.__windDownWaiters(LB.__warmingRunForTest().done) : 0;
  ok(lingering === 0, `no waiter is left on the cut scan (${lingering})`);
  holdLogs = false;
  for (const f of held.splice(0)) f();
  const stuckEnd = await Promise.race([stuck, new Promise((r) => setTimeout(() => r("still running"), 30_000))]);
  ok(stuckEnd?.aborted === true, `the held scan ends once its read returns (${JSON.stringify(stuckEnd)})`);
  srv.close();
}

clearTimeout(guard);
console.log(`\ntest-board-run-abort: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
