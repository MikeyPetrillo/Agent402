#!/usr/bin/env node
// The Solana board's rebuild stops at its run limit, the length of its lease,
// even when a payTo's read never ends, and keeps its progress.
//
// The scan's lease is renewed while it runs, so a run that never finished
// held it (and the active-jobs list) for hours: one was named in every
// event-loop stall of two hours. Offline, with a read that never settles:
//   1. a run with a short limit settles { aborted: true, limit: "run" } soon
//      after the limit, with the read still pending;
//   2. the cursor the payTo read before the stuck one moved is saved with the
//      board (the store holds it), and the published board is kept;
//   3. the rows the cut run finished stay in the open pass (saved), the run
//      asks for a continuation, and the next run reads only the payTos the
//      pass has not read, then publishes the whole board (2026-12-11: every
//      run was cut after the same first 660 of 815 payTos and started over);
//   3b. a pass past its age is dropped: the next run reads every payTo;
//   4. control: the limit is the lease's length, and a run inside it is not cut.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const guard = setTimeout(() => { console.error("FAIL - the suite did not finish in time (a run did not stop at its limit)"); process.exit(1); }, 30_000);

const SOL_FILE = join(mkdtempSync(join(tmpdir(), "sol-board-limit-")), "lb.json");
process.env.SOLANA_LB_CACHE_FILE = SOL_FILE;
process.env.SOLANA_LB_CHECKPOINT_MS = "3600000"; // only the stop saves mid-scan
process.env.SOLANA_LB_RETRY_PAUSE_MS = "0";
process.env.SOLANA_LB_CONCURRENCY = "1";
const sol = await import("../src/solana-leaderboard.js");

const A = "PayA111111111111111111111111111111111111111";
const B = "PayB111111111111111111111111111111111111111";
const listPayTos = async () => new Map([[A, new Set(["https://a.example"])], [B, new Set(["https://b.example"])]]);
let stuck = true, pendingB = 0, seenCursor = null, readsA = 0;
const readFn = async (payTo) => {
  if (payTo === A) readsA++;
  const st = (sol._stateForTest()[payTo] ||= {});
  if (payTo === A) { seenCursor = st.cursor ?? null; st.cursor = `sig-${(Number(String(st.cursor || "sig-0").slice(4)) || 0) + 1}`; return { credits: 3, payers: 1, rpcCalls: 1, read: 1 }; }
  if (stuck) { pendingB++; return new Promise(() => {}); } // a wait nothing ends
  return { credits: 1, payers: 1, rpcCalls: 1, read: 1 };
};
const base = { listPayTos, readFn, prime: () => {}, windowHours: 168 };

ok(sol.SOLANA_LB_RUN_MAX_MS === sol.SOLANA_LB_LEASE_TTL_MS && sol.SOLANA_LB_LEASE_TTL_MS === 30 * 60_000, `the run limit is the lease's length (${sol.SOLANA_LB_RUN_MAX_MS / 60_000} min)`);

// A board published before: the cut run keeps it.
sol.__setSolanaLeaderboardForTest({ at: Date.now() - 86_400_000, rows: [{ payTo: "PayKept", origins: ["https://kept.example"], credits: 9, payers: 2, stale: false }] });
// 1-2. A read that never settles: the run stops at its limit.
const t0 = Date.now();
const r1 = await sol.refreshSolanaLeaderboard({ ...base, runMaxMs: 300 });
const took = Date.now() - t0;
ok(r1?.aborted === true && r1?.limit === "run", `a run whose read never ends settles at its limit (${JSON.stringify(r1)})`);
ok(took >= 250 && took < 5000 && pendingB === 1, `...soon after the limit, with the stuck read left behind (${took} ms, ${pendingB} pending)`);
const saved = JSON.parse(readFileSync(SOL_FILE, "utf8"));
ok(saved?.state?.[A]?.cursor === "sig-1", `the cursor the payTo before it moved is saved with the board (${JSON.stringify(saved?.state?.[A])})`);
ok(Array.isArray(saved.rows) && saved.rows.length === 1 && saved.rows[0].payTo === "PayKept" && !saved.rows.some((r) => r.payTo === A), `the published board is kept as it was (${saved.rows?.map((r) => r.payTo).join(", ")})`);

ok(r1?.remaining === 1 && r1?.continueAfterMs === sol.SOLANA_LB_CONTINUE_AFTER_MS, `the cut run names the payTos its pass has left and asks for a continuation (${JSON.stringify(r1)})`);
ok(Array.isArray(saved.pass?.rows) && saved.pass.rows.length === 1 && saved.pass.rows[0].payTo === A && saved.pass.rows[0].credits === 3, `the row the cut run finished is saved in the open pass (${JSON.stringify(saved.pass?.rows?.map((r) => r.payTo))})`);

// 3. The next run reads only what the pass has not, and publishes the whole board.
stuck = false;
const readsBefore = readsA;
const r2 = await sol.refreshSolanaLeaderboard({ ...base, runMaxMs: 5000 });
ok(!r2?.aborted && readsA === readsBefore, `the next run finishes without reading the payTo its pass already read (${JSON.stringify(r2)}; ${readsA - readsBefore} reads of it)`);
const after = JSON.parse(readFileSync(SOL_FILE, "utf8"));
ok(Array.isArray(after.rows) && after.rows.length === 2 && after.rows.find((r) => r.payTo === A)?.credits === 3 && after.state?.[A]?.cursor === "sig-1" && !after.pass, `...and publishes its board with both payTos, the first from the pass, and closes the pass (${after.rows?.length} rows)`);

// 3b. A pass past its age is dropped.
stuck = true;
await sol.refreshSolanaLeaderboard({ ...base, runMaxMs: 300 });
stuck = false;
sol.__setSolanaLeaderboardForTest({ pass: { ...sol._passForTest(), startedAt: Date.now() - sol.SOLANA_LB_PASS_MAX_AGE_MS - 1 } });
const readsOld = readsA;
const r2b = await sol.refreshSolanaLeaderboard({ ...base, runMaxMs: 5000 });
ok(!r2b?.aborted && readsA === readsOld + 1 && seenCursor === "sig-2", `control: a pass past its age is dropped and every payTo is read again (${readsA - readsOld} reads of the first; cursor read ${seenCursor})`);

// 4. Control: a run inside its limit (the default) is not cut.
const r3 = await sol.refreshSolanaLeaderboard(base);
ok(!r3?.aborted, `a run inside the default limit is not cut (${JSON.stringify(r3)})`);

clearTimeout(guard);
console.log(`test-solana-board-run-limit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
