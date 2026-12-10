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
//   3. the next run starts from that cursor and, with every read answering,
//      finishes and publishes;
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
let stuck = true, pendingB = 0, seenCursor = null;
const readFn = async (payTo) => {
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

// 3. The next run starts from the saved cursor and finishes.
stuck = false;
const r2 = await sol.refreshSolanaLeaderboard({ ...base, runMaxMs: 5000 });
ok(!r2?.aborted && seenCursor === "sig-1", `the next run starts from that cursor and finishes (${JSON.stringify(r2)}; cursor read ${seenCursor})`);
const after = JSON.parse(readFileSync(SOL_FILE, "utf8"));
ok(Array.isArray(after.rows) && after.rows.length === 2 && after.state?.[A]?.cursor === "sig-2", `...and publishes its board with both payTos (${after.rows?.length} rows)`);

// 4. Control: a run inside its limit (the default) is not cut.
const r3 = await sol.refreshSolanaLeaderboard(base);
ok(!r3?.aborted, `a run inside the default limit is not cut (${JSON.stringify(r3)})`);

clearTimeout(guard);
console.log(`test-solana-board-run-limit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
