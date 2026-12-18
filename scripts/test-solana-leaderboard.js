#!/usr/bin/env node
// Solana SPL leaderboard (src/solana-leaderboard.js) + the gate seams it
// feeds: detail mode on the credit counter, the primed proof cache, the
// index's Solana payTo list, ranking, stale-on-error, persistence. Offline: a
// stub Solana RPC serves token accounts, signatures and parsed transactions.
// The board's store is checked through its file (written, read back, and
// rewritten to simulate a restart). With a state database the same store is a
// row named after the file's basename, which outlives the run and is read at
// boot instead of the file; the Postgres path has its own suite
// (test-board-scan-once-pg.js). This one runs on the file backend whatever
// the calling shell exports.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const A = "J7aN3PLJnTCF5qpEnvJHJsnCjcGuqC2rYtEM8Gv3xwg";   // proven-ish seller: 3 credits from a facilitator + 1 self-funded
const B = "8Y9wxHqJt3mfMUv7pQnBRZUKGdCwjrLBGWtaeu6AGFfe";   // no USDC account
const C = "AQqnMFBwTdWhMsS4xA5v7zGiNzLh6dBGfMd1jJKYBn9E";   // RPC error on signatures
const FAC = "FacilitatorAccount11111111111111111111111111";
const now = Math.floor(Date.now() / 1000);
let rpcCalls = 0;
const rpc = createServer((req, res) => {
  let body = ""; req.on("data", (d) => body += d); req.on("end", () => {
    rpcCalls++;
    const { method, params } = JSON.parse(body);
    const reply = (result) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result })); };
    const err = (msg) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: msg } })); };
    if (method === "getTokenAccountsByOwner") {
      const owner = params[0];
      if (owner === B) return reply({ value: [] });
      return reply({ value: [{ pubkey: `ATA-${owner.slice(0, 6)}`, account: {} }] });
    }
    if (method === "getSignaturesForAddress") {
      const ata = params[0];
      if (ata.startsWith("ATA-" + C.slice(0, 6))) return err("429 Too Many Requests");
      return reply(["s1", "s2", "s3", "s4"].map((sig, i) => ({ signature: sig, blockTime: now - 60 * (i + 1), err: null })));
    }
    if (method === "getTransaction") {
      const sig = params[0];
      const selfFunded = sig === "s4";
      return reply({ meta: { err: null,
        preTokenBalances: [ { accountIndex: 0, mint: USDC, owner: A, uiTokenAmount: { amount: "1000" } }, { accountIndex: 1, mint: USDC, owner: selfFunded ? A : FAC, uiTokenAmount: { amount: "9000" } } ],
        postTokenBalances: [ { accountIndex: 0, mint: USDC, owner: A, uiTokenAmount: { amount: "2000" } }, { accountIndex: 1, mint: USDC, owner: selfFunded ? A : FAC, uiTokenAmount: { amount: "8000" } } ] } });
    }
    err("unknown method " + method);
  });
});
await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
process.env.SOLANA_RPC_URL = `http://127.0.0.1:${rpc.address().port}`;
process.env.SOLANA_LB_CACHE_FILE = join(mkdtempSync(join(tmpdir(), "solana-lb-")), "lb.json");

const buyer = await import("../src/solana-buyer.js");
const lb = await import("../src/solana-leaderboard.js");
const idx = await import("../src/x402-index.js");

// ---- 1. detail mode on the credit counter ----------------------------------
{
  const d = await buyer.solanaInboundCount(A, { detail: true });
  ok(d.credits === 3 && d.payers === 1 && d.truncated === false && d.read === 4, `detail mode: 3 credits (the self-funded one excluded), 1 funder (the facilitator), not truncated (got ${JSON.stringify(d)})`);
  const t = await buyer.solanaInboundCount(A, { detail: true, maxTxReads: 2 });
  ok(t.truncated === true && t.read === 2 && t.credits === 2, "past the read cap the row says truncated with the count it reached");
  ok(await buyer.solanaInboundCount(A) === 3, "the bare call still returns the number (gates unchanged)");
  ok((await buyer.solanaInboundCount(B, { detail: true })).credits === 0, "no USDC account: zero credits, no throw");
}
// ---- 2. the payTo list from the index ---------------------------------------
{
  const cache = idx._cacheForTests(); cache.clear();
  cache.set("https://sol.example", { manifest: {}, tools: [{ seller: "https://sol.example", route: "/a", payToByNetwork: { [MAINNET]: A, "eip155:8453": "0x" + "a".repeat(40) } }], fetchedAt: Date.now(), error: null, history: [1] });
  cache.set("https://sol2.example", { manifest: {}, tools: [{ seller: "https://sol2.example", route: "/b", payToByNetwork: { "solana": A } }, { seller: "https://sol2.example", route: "/c", payToByNetwork: { "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": B } }], fetchedAt: Date.now(), error: null, history: [1] });
  const m = idx.allSolanaPayToOrigins();
  ok(m.get(A)?.size === 2 && [...m.get(A)].sort().join(",") === "https://sol.example,https://sol2.example", "one payTo shared by two origins maps to both (mainnet CAIP-2 and bare 'solana' labels)");
  ok(!m.has(B) && !m.has("0x" + "a".repeat(40)), "a DEVNET label and an EVM payTo are never listed");
  cache.clear();
}
// ---- 3. the incremental reader ----------------------------------------------
// Cycle 1 on a payTo reads its token account, its recent signatures and each
// transaction; cycle 2 passes `until` = the newest signature seen and reads
// NOTHING new (one RPC call); a payTo with no USDC account costs one call and
// is then skipped for a day; events outside the window are pruned.
{
  const rpcLog = [];
  const rpcFn = async (method, params) => { rpcLog.push(method); const res = await fetch(process.env.SOLANA_RPC_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }); const j = await res.json(); if (j.error) throw new Error("Solana RPC error: " + j.error.message); return j.result; };
  const windowMs = 7 * 24 * 3600e3;
  const st = {};
  const r1 = await lb.readPayToIncremental(A, st, { rpc: rpcFn, creditFromTx: buyer.creditFromTx, windowMs });
  ok(r1.credits === 3 && r1.payers === 1 && r1.rpcCalls === 6 && st.ata && st.lastSig === "s1" && r1.windows["24h"].totalUsd === 0.003 && r1.windows["24h"].uniqueBuyers === 1, `cycle 1: account + signatures + 4 tx reads = 6 RPC calls, 3 credits, cursor at the newest signature (got ${JSON.stringify(r1)})`);
  rpcLog.length = 0;
  const r2 = await lb.readPayToIncremental(A, st, { rpc: rpcFn, creditFromTx: buyer.creditFromTx, windowMs });
  ok(r2.credits === 3 && r2.rpcCalls === 1 && rpcLog.join(",") === "getSignaturesForAddress", `cycle 2: ONE signatures read with until=lastSig, no transaction reads, credits carried (got ${r2.rpcCalls} calls: ${rpcLog.join(",")})`);
  const stB = {};
  const b1 = await lb.readPayToIncremental(B, stB, { rpc: rpcFn, creditFromTx: buyer.creditFromTx, windowMs });
  rpcLog.length = 0;
  const b2 = await lb.readPayToIncremental(B, stB, { rpc: rpcFn, creditFromTx: buyer.creditFromTx, windowMs });
  ok(b1.rpcCalls === 1 && b2.rpcCalls === 0 && stB.ata === null && b2.credits === 0, "a payTo with no USDC account costs one call, then nothing for a day");
  const b3 = await lb.readPayToIncremental(B, stB, { rpc: rpcFn, creditFromTx: buyer.creditFromTx, windowMs, now: Date.now() + 25 * 3600e3 });
  ok(b3.rpcCalls === 1, "and is re-checked after the day");
  const pruned = await lb.readPayToIncremental(A, st, { rpc: rpcFn, creditFromTx: buyer.creditFromTx, windowMs, now: Date.now() + 8 * 24 * 3600e3 });
  ok(pruned.credits === 0 && pruned.windows["7d"].callsSettled === 0 && pruned.windows["30d"].callsSettled === 3, "payments leave the 7-day window after a week and stay in the 30-day one");
  const later = await lb.readPayToIncremental(A, st, { rpc: rpcFn, creditFromTx: buyer.creditFromTx, windowMs, now: Date.now() + 31 * 24 * 3600e3 });
  ok(later.windows["30d"].callsSettled === 0 && Object.keys(st.hours).length === 0, "hours older than 30 days are pruned");
}
// ---- 3c. no per-seller cap, dollars and buyers, backfill pacing, atomic folds
// An in-memory chain: a payTo with N payments, newest first, paged exactly the
// way getSignaturesForAddress pages (limit, before, until).
{
  const P = "Pay1111111111111111111111111111111111111111";
  const mkChain = (n, startSec, stepSec) => Array.from({ length: n }, (_, i) => ({ signature: `c${n - i}`, blockTime: startSec - i * stepSec, err: null, buyer: `Buyer${(n - i) % 50}`, amount: 1000 + ((n - i) % 7) }));
  const chainRpc = (chain, { failTx = null } = {}) => {
    const calls = { sig: 0, tx: 0 };
    const fn = async (method, params) => {
      if (method === "getTokenAccountsByOwner") return { value: [{ pubkey: "ATA-P" }] };
      if (method === "getSignaturesForAddress") {
        calls.sig++;
        const { limit = 1000, before, until } = params[1] || {};
        let i = before ? chain.findIndex((x) => x.signature === before) + 1 : 0;
        const out = [];
        for (; i < chain.length && out.length < limit; i++) { if (chain[i].signature === until) break; out.push(chain[i]); }
        return out.map(({ signature, blockTime, err }) => ({ signature, blockTime, err }));
      }
      if (method === "getTransaction") {
        calls.tx++;
        if (failTx && failTx(params[0])) throw new Error("RPC 503");
        const x = chain.find((c) => c.signature === params[0]);
        return { blockTime: x.blockTime, meta: { err: null,
          preTokenBalances: [{ accountIndex: 0, mint: USDC, owner: P, uiTokenAmount: { amount: "0" } }, { accountIndex: 1, mint: USDC, owner: x.buyer, uiTokenAmount: { amount: "999999" } }],
          postTokenBalances: [{ accountIndex: 0, mint: USDC, owner: P, uiTokenAmount: { amount: String(x.amount) } }, { accountIndex: 1, mint: USDC, owner: x.buyer, uiTokenAmount: { amount: String(999999 - x.amount) } }] } };
      }
      throw new Error("unknown " + method);
    };
    return { fn, calls };
  };
  const nowSec = Math.floor(Date.now() / 1000);
  // 5,000 payments in the last ~14 hours: far past the old 2,000 ceiling.
  const chain = mkChain(5000, nowSec - 5, 10);
  const expectUsd = chain.reduce((a, c) => a + c.amount, 0) / 1e6;
  const { fn } = chainRpc(chain);
  const st = {};
  const r = await lb.readPayToIncremental(P, st, { rpc: fn, creditFromTx: buyer.creditFromTx, budget: { left: 1e9 } });
  ok(r.windows["24h"].callsSettled === 5000 && r.credits === 5000, `5,000 payments count as 5,000: no per-seller cap (got ${r.windows["24h"].callsSettled})`);
  ok(Math.abs(r.windows["24h"].totalUsd - expectUsd) < 1e-6, `USDC settled is the sum of the balance rises ($${r.windows["24h"].totalUsd} vs $${expectUsd})`);
  ok(r.windows["24h"].uniqueBuyers === 50 && r.payers === 50, "distinct buyers are the owners of the debited USDC accounts");
  ok(r.backfilling === false && r.windows["24h"].complete === true, "a backfill that reached the window start marks the window complete");
  // New payments after the cursor: all of them, whatever the count, no budget needed.
  const newer = mkChain(7000, nowSec + 70000, 5).slice(0, 2000).map((c) => ({ ...c, signature: `n${c.signature}` }));
  const chain2 = [...newer, ...chain];
  const { fn: fn2 } = chainRpc(chain2);
  const r2 = await lb.readPayToIncremental(P, st, { rpc: fn2, creditFromTx: buyer.creditFromTx, budget: { left: 0 }, now: (nowSec + 70001) * 1000 });
  ok(r2.windows["30d"].callsSettled === 7000 && st.lastSig === newer[0].signature, `2,000 new payments across pages are all read with a zero backfill allowance (30d total ${r2.windows["30d"].callsSettled})`);
  // A failure part-way through new payments folds only the whole batches older
  // than the failed one (FRESH_FOLD_TX at a time, oldest first) and leaves the
  // cursor at the newest of them, so the retry cannot double count.
  const newest = mkChain(300, nowSec + 80000, 1).map((c) => ({ ...c, signature: `m${c.signature}` }));
  const chain3 = [...newest, ...chain2];
  const before30 = r2.windows["30d"].callsSettled, cursor = st.lastSig;
  const bad = chainRpc(chain3, { failTx: (sig) => sig === newest[150].signature });
  const threw = await lb.readPayToIncremental(P, st, { rpc: bad.fn, creditFromTx: buyer.creditFromTx, budget: { left: 0 }, now: (nowSec + 80001) * 1000 }).then(() => false, () => true);
  const after = lb.summarizeHours(st.hours, { now: (nowSec + 80001) * 1000, coveredFrom: 0 })["30d"].callsSettled;
  const foldN = lb.FRESH_FOLD_TX, failedAt = 150, foldedBefore = Math.floor((300 - 1 - failedAt) / foldN) * foldN;
  ok(threw && after === before30 + foldedBefore && st.lastSig === (foldedBefore ? newest[300 - foldedBefore].signature : cursor), `a read that fails part-way folds only the batches older than it and moves the cursor with them (${after - before30} of 300 folded, ${foldedBefore} expected)`);
  const good = chainRpc(chain3);
  const r3 = await lb.readPayToIncremental(P, st, { rpc: good.fn, creditFromTx: buyer.creditFromTx, budget: { left: 0 }, now: (nowSec + 80001) * 1000 });
  ok(r3.windows["30d"].callsSettled === before30 + 300, "and the retry counts each of those payments exactly once");
  // Backfill is paced by the shared allowance, says it is partial, and finishes on later cycles.
  const stB = {};
  const pace = chainRpc(chain);
  const p1 = await lb.readPayToIncremental(P, stB, { rpc: pace.fn, creditFromTx: buyer.creditFromTx, budget: { left: 1200 } });
  ok(p1.backfilling === true && p1.windows["24h"].complete === false && p1.windows["24h"].callsSettled === 1200 && pace.calls.tx === 1200, "backfill stops at the cycle allowance and the row says the window is not yet complete");
  const p2 = await lb.readPayToIncremental(P, stB, { rpc: pace.fn, creditFromTx: buyer.creditFromTx, budget: { left: 1e9 } });
  ok(p2.backfilling === false && p2.windows["24h"].callsSettled === 5000 && p2.windows["24h"].complete === true, "the next cycle finishes the history with nothing counted twice");
  // State from the capped design is dropped and re-read, not trusted.
  const old = { ata: "ATA-P", ataCheckedAt: Date.now(), lastSig: "c5000", events: [{ t: nowSec, f: "x", s: "c5000" }] };
  const re = await lb.readPayToIncremental(P, old, { rpc: chainRpc(chain).fn, creditFromTx: buyer.creditFromTx, budget: { left: 1e9 } });
  ok(!("events" in old) && re.windows["24h"].callsSettled === 5000, "a payTo's old capped event list is discarded and its history re-read");
  // A payTo that takes more than one run can read: bounded, marked, finished
  // over later runs, the part past the public lane's history set aside as a
  // gap, and every payment counted exactly once.
  {
    const busyNow = nowSec + 200_000;
    const seed = mkChain(10, busyNow - 60 * 3600, 60).map((c) => ({ ...c, signature: `s${c.signature}` }));
    const busy = [...mkChain(5000, busyNow - 5, 40).map((c) => ({ ...c, signature: `b${c.signature}` })), ...seed]; // 5,000 over 55 h
    const stH = {};
    const opts = (f, t = busyNow) => ({ rpc: f, creditFromTx: buyer.creditFromTx, budget: { left: 1e9 }, now: t * 1000 });
    await lb.readPayToIncremental(P, stH, opts(chainRpc(seed).fn, busyNow - 59 * 3600));
    const times = new Map(busy.map((c) => [c.signature, c.blockTime]));
    const one = chainRpc(busy);
    const asked = [], per = [];
    const seen = async (m, p, o) => { if (m === "getTransaction") { asked.push(p[0]); per.push(o); } return one.fn(m, p); };
    const h1 = await lb.readPayToIncremental(P, stH, opts(seen));
    const recent = busy.filter((c) => c.blockTime >= busyNow - 24 * 3600).length;
    ok(asked.length === lb.PAYTO_TX_PER_RUN && h1.behind === recent - lb.PAYTO_TX_PER_RUN && h1.backfilling && Object.values(h1.windows).every((w) => !w.complete), `one run reads at most ${lb.PAYTO_TX_PER_RUN} new payments of a payTo and says how many are left (${asked.length} read, ${h1.behind} behind)`);
    ok(asked.every((x) => times.get(x) >= busyNow - 24 * 3600), "and they are ones the public lane still holds, not the oldest of the backlog");
    ok(per.every((o, i) => o?.blockTime === times.get(asked[i])), "each read carries the transaction's time");
    let h = h1, runs = 1;
    while ((h.behind || h.gaps) && runs < 40) { h = await lb.readPayToIncremental(P, stH, opts(one.fn)); runs++; }
    ok(h.windows["30d"].callsSettled === 5010 && !h.behind && !h.gaps && !h.backfilling, `later runs fill the rest, the gap included, each payment counted once (${h.windows["30d"].callsSettled} in ${runs} runs)`);
    const before = one.calls.tx;
    await lb.readPayToIncremental(P, stH, opts(one.fn));
    ok(one.calls.tx === before, "and then nothing is read again");
    // With the keyed lane's share spent, the gap waits and the row still stands.
    const stG = JSON.parse(JSON.stringify({ ...stH, gaps: [{ until: seed[0].signature, before: busy[4000].signature, to: busy[4000].blockTime }] }));
    const spent = await lb.readPayToIncremental(P, stG, opts(async (m, p) => { if (m === "getTransaction") throw Object.assign(new Error("spent"), { backgroundBudgetSpent: true }); return one.fn(m, p); }));
    ok(spent.gaps === 1 && spent.windows["7d"].complete === false, "a gap held for the spent share leaves the row served and its window marked");
  }
  // The snapshot ranks by USDC settled in the chosen window, like Base.
  lb.__setSolanaLeaderboardForTest({ at: Date.now(), scanned: 2, candidates: 2, rows: [
    { payTo: "Many", origins: ["https://many.example"], credits: 900, payers: 1, windows: { "24h": { callsSettled: 900, totalUsd: 9, uniqueBuyers: 1, complete: true }, "7d": { callsSettled: 900, totalUsd: 9, uniqueBuyers: 1, complete: true }, "30d": { callsSettled: 900, totalUsd: 9, uniqueBuyers: 1, complete: true } }, stale: false },
    { payTo: "Rich", origins: ["https://rich.example"], credits: 10, payers: 10, windows: { "24h": { callsSettled: 0, totalUsd: 0, uniqueBuyers: 0, complete: true }, "7d": { callsSettled: 10, totalUsd: 500, uniqueBuyers: 10, complete: true }, "30d": { callsSettled: 10, totalUsd: 500, uniqueBuyers: 10, complete: false } }, stale: false, backfilling: true },
  ] });
  const v7 = lb.getSolanaLeaderboardSnapshot({ window: "7d" });
  ok(v7.rows[0].payTo === "Rich" && v7.rows[0].totalUsd === 500 && v7.rows[0].callsSettled === 10 && v7.windowComplete === true, "7d ranks by USDC settled, with Base's field names on each row");
  const v24 = lb.getSolanaLeaderboardSnapshot({ window: "24h" });
  ok(v24.rows[0].payTo === "Many" && v24.active === 1, "24h ranks the same rows over the shorter window");
  ok(lb.getSolanaLeaderboardSnapshot({ window: "30d" }).windowComplete === false && v7.backfilling === 1, "a window a backfilling row does not yet reach reads windowComplete:false");
  ok(lb.getSolanaLeaderboardSnapshot({ window: "__proto__" }).window === "7d", "an unknown window falls back to 7d");
  // What is counted is inbound transfers; callsSettled stays as a same-value alias.
  ok(v7.rows.every((r) => r.inboundTransfers === r.callsSettled) && v7.rows[0].inboundTransfers === 10 && v7.rows[0].windows["24h"].inboundTransfers === 0 && v7.rows[1].windows["7d"].inboundTransfers === 900, "every row and window carries inboundTransfers equal to its callsSettled alias");
  ok(/deprecated alias of inboundTransfers/.test(v7.fieldNotes?.callsSettled || "") && /^inbound USDC transfers/.test(v7.measure) && !/settled USDC payments/.test(v7.measure), "the envelope names the measure as transfers and marks callsSettled deprecated");
  {
    const { solanaSectionHtml } = await import("../src/ledger-leaderboard.js");
    const html = solanaSectionHtml({ window: "7d", rows: [{ payTo: "X".repeat(44), origins: ["https://x.example"], inboundTransfers: 7, uniqueBuyers: 2, totalUsd: 1 }] });
    ok(/<span class="lb-num">7<\/span>/.test(html), "the /leaderboard Solana table reads inboundTransfers (no callsSettled on the row)");
    // The page reads the one field: a row carrying only the deprecated alias is not a row of the table.
    const aliasOnly = solanaSectionHtml({ window: "7d", rows: [{ payTo: "Y".repeat(44), origins: ["https://y.example"], callsSettled: 9, uniqueBuyers: 2, totalUsd: 1 }] });
    ok(!/y\.example/.test(aliasOnly) && !/<span class="lb-num">9<\/span>/.test(aliasOnly), "the /leaderboard Solana table does not fall back to the callsSettled alias");
    // And every row the board hands the page carries the field.
    ok(v7.rows.length > 0 && v7.rows.every((r) => Number.isFinite(r.inboundTransfers)), "every row of the board's view carries inboundTransfers");
  }
  lb.__resetSolanaLeaderboardForTest();
}
// ---- 3b. the scan: ranking, self, stale-on-error, evidence ------------------
{
  const payTos = new Map([[A, new Set(["https://sol.example"])], [B, new Set(["https://none.example"])], [C, new Set(["https://flaky.example"])]]);
  const readFn = (p) => buyer.solanaInboundCount(p, { detail: true });
  const snap = await lb.scanSolanaSellers(payTos, { readFn, concurrency: 2, previous: [{ payTo: C, origins: ["https://flaky.example"], credits: 25, payers: 1, at: 1 }], retryPauseMs: 0 });
  ok(snap.scanned === 3 && snap.errors === 1, `three payTos scanned, one unreadable (${snap.errors})`);
  const byP = Object.fromEntries(snap.rows.map((r) => [r.payTo, r]));
  ok(byP[A].credits === 3 && byP[B].credits === 0 && byP[C].credits === 25 && byP[C].stale === true, "an RPC failure keeps the PREVIOUS row marked stale rather than zeroing a proven seller");
  // EVERY row says whether it is stale, including the ones that read fine.
  // `stale` used to be set only on the carried-over branch, so a fresh row had
  // no such key - which is "unknown", not "current", everywhere it is
  // projected. It landed 100% null in the daily dataset's first recorded day
  // and a past day's snapshot cannot be rewritten, so an absent flag here is a
  // permanent hole in the historical record rather than a cosmetic gap.
  ok(byP[A].stale === false && byP[B].stale === false, "a freshly read row says stale:false explicitly, never leaves the field absent");
  ok(snap.rows.every((r) => typeof r.stale === "boolean"), "every row carries a boolean stale, whatever branch produced it");
  ok(byP[B].unreadable !== true || byP[B].stale === false, "an unreadable row is fresh-but-unreadable (its own flag), not stale - stale means carried over from an earlier scan");
  lb.__setSolanaLeaderboardForTest(snap);
  const view = lb.getSolanaLeaderboardSnapshot({ self: A });
  const shownOrHeld = (r) => (r.payTo ?? r.sellerProvided?.payees?.[0]?.payTo);
  ok(shownOrHeld(view.rows[0]) === C && view.rows[0].rank === 1 && shownOrHeld(view.rows[1]) === A && view.rows[1].self === true && view.active === 2, "ranked by credits desc; the host's own payTo is flagged self and ranked like everyone else");
  ok(view.stale === false && view.sellers === 3 && typeof view.scannedAt === "string", "the snapshot says when it was scanned and is not stale right after");
  const ev = lb.solanaEvidenceByOrigin(snap);
  ok(ev.settled.get("https://sol.example") === 3 && ev.payers.get("https://sol.example") === 1 && ev.settled.get("https://flaky.example") === 25, "evidence maps are keyed by origin for the resolver");
  ok(lb.getSolanaLeaderboardSnapshot({ now: Date.now() + 35 * 60 * 60_000 }).stale !== true, "a twice-daily board under three refreshes old is not stale");
  ok(lb.getSolanaLeaderboardSnapshot({ now: Date.now() + 37 * 60 * 60_000 }).stale === true, "a twice-daily board older than three refreshes reads stale");
  ok(view.rows.every((r) => !("error" in r)) && snap.rows.some((r) => r.error), "public rows never carry the RPC's error text (the internal row keeps it)");
  let attempts = 0;
  const flaky = await lb.scanSolanaSellers(new Map([[A, new Set(["https://sol.example"])]]), { readFn: async (p) => { if (++attempts === 1) throw new Error("Solana RPC HTTP 429"); return buyer.solanaInboundCount(p, { detail: true }); }, retryPauseMs: 0 });
  ok(attempts === 2 && flaky.errors === 0 && flaky.rows[0].credits === 3, "a 429 on the first read is retried once before the row is marked unreadable");
}
// ---- 4. priming the pay-time gate --------------------------------------------
{
  buyer.__resetSvmProofCacheForTest();
  const before = rpcCalls;
  buyer.primeSvmInboundCount(A, 40);
  ok(await buyer.cachedSolanaInboundCount(A, { stopAt: 20 }) === 40 && rpcCalls === before, "a primed count that clears the floor answers with NO RPC call");
  buyer.primeSvmInboundCount(A, 5);
  const live = await buyer.cachedSolanaInboundCount(A, { stopAt: 20 });
  ok(live === 3 && rpcCalls > before, "a primed count BELOW the floor falls through to a live read (never refuse on stale data)");
  ok(buyer.primedSvmInboundCount(A, Date.now() + 2 * 60 * 60_000) === null, "a primed count expires after the TTL");
  ok((await import("../src/solana-leaderboard.js")).SOLANA_LB_DEFAULT_REFRESH_MS === 12 * 60 * 60_000, "the board refreshes every 12 hours by default (its keyed Solana reads are the largest metered line)");
  const gate = await buyer.assertProvenSolanaSeller(A, { minCount: 3 }).then(() => "passed", (e) => e.statusCode);
  ok(gate === "passed", "the gate itself reads through the cached path (3 live credits, floor 3)");
  buyer.primeSvmInboundCount(A, 100);
  const c0 = rpcCalls;
  const g2 = await buyer.passesSolanaResolveGate({ header: Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact", network: MAINNET, asset: USDC, amount: "5000", payTo: A }] })).toString("base64"), minCount: 20 });
  ok(g2.ok === true && g2.inbound === 100 && rpcCalls === c0, "the resolve-time gate takes the primed count without touching the chain");
  buyer.__resetSvmProofCacheForTest();
}
// ---- 5. refresh (incremental, stateful) + persist + warm start ---------------
{
  lb.__resetSolanaLeaderboardForTest();
  const primed = [];
  const rpcFn = async (method, params) => { const res = await fetch(process.env.SOLANA_RPC_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }); const j = await res.json(); if (j.error) throw new Error("Solana RPC error: " + j.error.message); return j.result; };
  const listPayTos = async () => new Map([[A, new Set(["https://sol.example"])], [B, new Set(["https://none.example"])]]);
  await lb.refreshSolanaLeaderboard({ listPayTos, rpc: rpcFn, creditFromTx: buyer.creditFromTx, prime: (p, n) => primed.push([p, n]), windowHours: 168 });
  const first = lb.getSolanaLeaderboardSnapshot();
  ok(primed.length === 2 && primed[0][0] === A && primed[0][1] === 3, "a refresh primes every readable row into the gate");
  ok(first.rpcCallsLastScan === 7 && lb._stateForTest()[A]?.lastSig === "s1", `first refresh: 7 RPC calls (6 for the active payTo, 1 for the empty one), cursor stored (got ${first.rpcCallsLastScan})`);
  await lb.refreshSolanaLeaderboard({ listPayTos, rpc: rpcFn, creditFromTx: buyer.creditFromTx, prime: () => {}, windowHours: 168 });
  const second = lb.getSolanaLeaderboardSnapshot();
  ok(second.rpcCallsLastScan === 1 && second.rows.find((r) => (r.payTo ?? r.sellerProvided?.payees?.[0]?.payTo) === A)?.credits === 3, `second refresh: ONE RPC call in total (nothing new on the active payTo, the empty one skipped for a day) (got ${second.rpcCallsLastScan})`);
  lb.__resetSolanaLeaderboardForTest();
  ok(lb.getSolanaLeaderboardSnapshot().rows.length === 0, "reset is empty");
  ok(lb.loadPersistedSolanaLeaderboard() === true && lb.getSolanaLeaderboardSnapshot().rows.length === 2 && lb.getSolanaLeaderboardSnapshot().warmStarted === true && lb._stateForTest()[A]?.lastSig === "s1", "the persisted board AND its per-payTo cursors warm-start the next boot");
}
// A read that fails scan after scan is skipped once it reaches its limit,
// even when another read of the same batch fails that scan: the limit's mark
// is kept until the skip is counted. Two reads that fail in alternate scans
// were each reset the scan the other one failed, so neither was ever skipped
// and the cursor never moved.
{
  const sigs = ["stuckA", "stuckB"];
  let scan = 0;
  const fn = async (m, p) => {
    if (m === "getTokenAccountsByOwner") return { value: [{ pubkey: "ATA-stuck", account: {} }] };
    if (m === "getSignaturesForAddress") return sigs.map((signature, i) => ({ signature, blockTime: now - 60 * (i + 1), err: null }));
    if (m === "getTransaction") {
      // stuckA fails every scan; stuckB answers in the first scan only.
      if (p[0] === "stuckA" || scan > 1) throw new Error("internal");
      return { blockTime: now - 120, meta: { err: null, preTokenBalances: [], postTokenBalances: [] }, transaction: { message: { accountKeys: [] } } };
    }
    throw new Error(`unexpected ${m}`);
  };
  const st = {};
  let lastErr = null;
  for (scan = 1; scan <= 4 && !(st.skipped > 0); scan++) {
    try { await lb.readPayToIncremental(A, st, { rpc: fn, creditFromTx: buyer.creditFromTx, scanId: `stuck${scan}`, stuckScans: 2, txConcurrency: 2, budget: { left: 100 }, backfillDays: 1 }); lastErr = null; } catch (e) { lastErr = e; }
  }
  ok(st.skipped === 2 && !lastErr && Object.keys(st.stuck || {}).length === 0, `two reads failing in alternate scans are both skipped at their limit (skipped ${st.skipped} by scan ${scan - 1}; marks left ${JSON.stringify(st.stuck || {})})`);
}
// Every read of a batch ends before the batch is judged: a read still running
// after its batch failed would mark the state during the next scan.
{
  let releaseSlow;
  const slowGate = new Promise((r) => { releaseSlow = r; });
  const fn = async (m, p) => {
    if (m === "getTokenAccountsByOwner") return { value: [{ pubkey: "ATA-slow", account: {} }] };
    if (m === "getSignaturesForAddress") return ["fast", "slow"].map((signature, i) => ({ signature, blockTime: now - 60 * (i + 1), err: null }));
    if (m === "getTransaction") {
      if (p[0] === "slow") { await slowGate; throw new Error("internal"); }
      setImmediate(releaseSlow);   // the slow read ends only after the fast one has failed
      throw new Error("internal");
    }
    throw new Error(`unexpected ${m}`);
  };
  const st = {};
  let failed = false;
  try { await lb.readPayToIncremental(A, st, { rpc: fn, creditFromTx: buyer.creditFromTx, scanId: "slow1", stuckScans: 3, txConcurrency: 2, budget: { left: 100 }, backfillDays: 1 }); } catch { failed = true; }
  ok(failed && st.stuck?.fast?.n === 1 && st.stuck?.slow?.n === 1, `a failed batch returns only once every read in it has ended and marked (${JSON.stringify(st.stuck || {})})`);
}
rpc.close();
  // The board: the sellers after a busy one are read in the same run, the board
  // is published, and the follow-up reads only the busy one.
  {
    lb.__resetSolanaLeaderboardForTest();
    const BUSY = "Pay1111111111111111111111111111111111111111", readOf = [];
    const rows = { [BUSY]: [{ credits: 2000, payers: 1, behind: 500, rpcCalls: 1 }, { credits: 2500, payers: 1, behind: 0, rpcCalls: 1 }] };
    const readFn = async (p) => { readOf.push(p); return rows[p]?.shift() || { credits: 1, payers: 1, rpcCalls: 1 }; };
    const listPayTos = async () => new Map([[BUSY, new Set(["https://a.example"])], [A, new Set(["https://b.example"])], [B, new Set(["https://c.example"])]]);
    const r1 = await lb.refreshSolanaLeaderboard({ listPayTos, readFn, peerFreshMs: 0 });
    const s1 = lb.getSolanaLeaderboardSnapshot();
    ok(readOf.join() === [BUSY, A, B].join() && s1.sellers === 3 && r1?.continueAfterMs > 0, `a busy payTo does not hold the others: all read, the board published, a follow-up asked for (${readOf.length} read, ${r1?.continueAfterMs})`);
    readOf.length = 0;
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await lb.refreshSolanaLeaderboard({ listPayTos, readFn, peerFreshMs: 0 });
    const s2 = lb.getSolanaLeaderboardSnapshot();
    ok(readOf.join() === BUSY && s2.sellers === 3 && !r2?.continueAfterMs && s2.scannedAt === s1.scannedAt, `the follow-up reads only it and publishes the whole board under its full scan's time (${readOf.length})`);
    readOf.length = 0; rows[BUSY] = [{ credits: 1, payers: 1, behind: 9 }, { credits: 1, payers: 1 }];
    await lb.refreshSolanaLeaderboard({ listPayTos, readFn, peerFreshMs: 0 });
    readOf.length = 0;
    await lb.refreshSolanaLeaderboard({ listPayTos, readFn, peerFreshMs: 0, fullPass: true });
    ok(readOf.length === 3, "a slot's run reads every payTo, whatever the follow-up had left");
    lb.__resetSolanaLeaderboardForTest();
  }
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
