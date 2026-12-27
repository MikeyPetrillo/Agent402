// The proof-of-work replay table against a REAL Postgres (STATE_DATABASE_URL
// set). Two module instances with their own local files stand in for two
// containers sharing the table:
//   1. the local SQLite file's unexpired rows are imported once at the first
//      boot with the database on, marked, and not imported again;
//   2. a challenge one container accepts is written to the table;
//   3. the invariant: a solved challenge is accepted once; one the OTHER
//      container accepted is refused here within the challenge TTL once the
//      refresh has run, in both directions, with a fresh solve as the control;
//      and the window the design leaves (both accept before either refreshes)
//      is counted, not hidden.
//   4. the gate's path, claimSolution: the shared table decides before the
//      call is served, so two containers given one solution at the same
//      moment serve it once; the claim's added time is measured against the
//      synchronous check; and a table that does not answer inside the bound
//      serves a pure-CPU tool on the local check and refuses a `failClosed`
//      one.
// verifySolution stays synchronous throughout, for a caller that cannot wait.
// Requires STATE_DATABASE_URL (CI fails without it; locally it skips).
//
//   node scripts/test-pow-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { waitUntil } from "./lib/wait-until.js";
requireTestPg({ label: "test-pow-pg" });
const sdb = await import("../src/state-db.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const dir = mkdtempSync(join(tmpdir(), "a402-pow-pg-"));
const FILE_A = join(dir, "pow-a.db");
const FILE_B = join(dir, "pow-b.db");
process.env.POW_SECRET = "pow-pg-test-secret";
process.env.POW_DIFFICULTY = "8";
process.env.POW_ALLOW_EPHEMERAL = "true";
process.env.POW_PG_REFRESH_MS = "60000"; // the test pulls by hand; the timer must not race it
const S = () => `${process.env.STATE_DB_SCHEMA}.pow_used`;
const dbCount = async () => Number((await sdb.stateQuery(`SELECT count(*)::bigint AS n FROM ${S()}`)).rows[0].n);
const nowSec = () => Math.floor(Date.now() / 1000);
const seedLocal = (file, rows) => {
  const g = new Database(file);
  g.exec("CREATE TABLE IF NOT EXISTS pow_used (challenge TEXT PRIMARY KEY, exp INTEGER NOT NULL)");
  const ins = g.prepare("INSERT OR IGNORE INTO pow_used (challenge, exp) VALUES (?, ?)");
  for (const r of rows) ins.run(r.challenge, r.exp);
  g.close();
};
function leadingZeroBits(buf) {
  let bits = 0;
  for (const byte of buf) { if (byte === 0) { bits += 8; continue; } bits += Math.clz32(byte) - 24; break; }
  return bits;
}
function solve(ch) {
  for (let n = 0; n < 5_000_000; n++) {
    if (leadingZeroBits(createHash("sha256").update(`${ch.challenge}:${n}`).digest()) >= ch.difficulty) return `${ch.token}:${n}`;
  }
  throw new Error("solver gave up");
}

try {
  // ---- 1. import once ---------------------------------------------------------
  seedLocal(FILE_A, [{ challenge: "a".repeat(32), exp: nowSec() + 200 }, { challenge: "b".repeat(32), exp: nowSec() - 10 }]);
  process.env.POW_DB_PATH = FILE_A;
  const a = await import("../src/pow.js");
  ok(await a.powReplayReady(), "container A: the shared replay store loads");
  const mark = await sdb.imports.done("pow-a.db");
  ok(mark && mark.source === FILE_A, "container A: the import is marked under the file's basename");
  ok((await dbCount()) === 1, "only the unexpired local row is imported");
  ok(a.powReplayStatus().mode === "shared", "the status word says the table is shared");

  seedLocal(FILE_A, [{ challenge: "c".repeat(32), exp: nowSec() + 200 }]); // written after the import
  const a2 = await import("../src/pow.js?a2");
  ok(await a2.powReplayReady(), "a second boot on the same file loads");
  ok((await dbCount()) === 1, "a second boot does not import the file again (the mark holds)");

  // ---- 2. an accepted challenge reaches the table -------------------------------
  process.env.POW_DB_PATH = FILE_B;
  const b = await import("../src/pow.js?b");
  ok(await b.powReplayReady(), "container B: the shared replay store loads");
  const dbHas = async (ch) => (await sdb.stateQuery(`SELECT exp FROM ${S()} WHERE challenge = $1`, [ch])).rows.length === 1;
  const localHas = (file, ch) => { const g = new Database(file, { readonly: true }); try { return Boolean(g.prepare("SELECT 1 FROM pow_used WHERE challenge = ?").get(ch)); } finally { g.close(); } };
  ok(localHas(FILE_B, "a".repeat(32)) && !localHas(FILE_B, "b".repeat(32)), "B's first load pulled A's unexpired row and not the expired one");

  const c1 = a.issueChallenge("hash");
  const s1 = solve(c1);
  ok(a.verifySolution(s1, "hash").ok === true, "A accepts a fresh solution (synchronously)");
  ok(a.verifySolution(s1, "hash").reason === "challenge already used", "A refuses its replay at once (the local check)");
  await a.powReplayFlush();
  ok(await dbHas(c1.challenge), "the accepted challenge is in the shared table");

  // ---- 3. the other container refuses it after its refresh -----------------------
  const pulled = await b.powReplaySync();
  ok(pulled === 1 && localHas(FILE_B, c1.challenge), `B's refresh pulled it into B's local table (${pulled})`);
  ok(b.verifySolution(s1, "hash").reason === "challenge already used", "B refuses the solution A accepted (within the TTL)");
  const c2 = b.issueChallenge("hash");
  ok(b.verifySolution(solve(c2), "hash").ok === true, "control: B still accepts a fresh solution");
  await b.powReplayFlush();
  ok((await a.powReplaySync()) >= 1 && a.verifySolution(solve(c2), "hash").reason === "challenge already used", "and A refuses the one B accepted, after A's refresh");
  ok((await a.powReplaySync()) === 0, "a refresh with nothing new absorbs nothing (the margin re-read is free)");

  // The window the design leaves: both containers accept the same solution
  // before either has refreshed. The second write finds the row and counts
  // it, so the size of the window is measurable.
  const c3 = a.issueChallenge("hash");
  const s3 = solve(c3);
  const hitsBefore = a.powReplayStatus().windowHits + b.powReplayStatus().windowHits;
  ok(a.verifySolution(s3, "hash").ok === true && b.verifySolution(s3, "hash").ok === true, "window: both containers accept before a refresh (documented in src/pow.js)");
  await Promise.all([a.powReplayFlush(), b.powReplayFlush()]);
  ok(a.powReplayStatus().windowHits + b.powReplayStatus().windowHits === hitsBefore + 1, "window: the second write is counted, one row stays");
  ok((await dbCount()) === 4, `the table holds one row per accepted challenge (${await dbCount()})`);

  // A probe token (the status Worker's) is single-use across containers too.
  const cp = a.issueChallenge(a.PROBE_POW_SLUG, { probe: true });
  const sp = solve(cp);
  ok(a.verifySolution(sp, a.PROBE_POW_SLUG).probe === true, "a probe challenge is accepted by A");
  await a.powReplayFlush(); await b.powReplaySync();
  ok(b.verifySolution(sp, a.PROBE_POW_SLUG).reason === "challenge already used", "and refused by B after its refresh");

  // ---- 4. claimSolution: the shared table decides before serving ----------------
  const c4 = a.issueChallenge("hash");
  const s4 = solve(c4);
  const hits4 = a.powReplayStatus().windowHits + b.powReplayStatus().windowHits;
  const both = await Promise.all([a.claimSolution(s4, "hash"), b.claimSolution(s4, "hash")]);
  ok(both.filter((r) => r.ok === true).length === 1, `two containers given one solution at once serve it once (${JSON.stringify(both.map((r) => r.ok))})`);
  ok(both.find((r) => !r.ok)?.reason === "challenge already used", "the other is refused as already used, before anything is served");
  ok(a.powReplayStatus().windowHits + b.powReplayStatus().windowHits === hits4, "no second serving is counted: there was none");
  ok(a.powReplayStatus().claims.refused + b.powReplayStatus().claims.refused === 1, "the refusal is counted as decided by the shared table");
  ok((await a.claimSolution(s4, "hash")).reason === "challenge already used" && (await b.claimSolution(s4, "hash")).reason === "challenge already used", "and a later replay is refused on both");
  ok((await b.claimSolution(`${c4.token.slice(0, -2)}xx:1`, "hash")).reason === "bad signature", "control: an unsigned token is refused by the local checks, with no round trip");
  // Twenty solutions, each sent to both containers at once: one serving each.
  let served = 0;
  for (let i = 0; i < 20; i++) {
    const s = solve(a.issueChallenge("hash"));
    const pair = await Promise.all(i % 2 ? [b.claimSolution(s, "hash"), a.claimSolution(s, "hash")] : [a.claimSolution(s, "hash"), b.claimSolution(s, "hash")]);
    served += pair.filter((r) => r.ok).length;
  }
  ok(served === 20, `twenty solutions raced on two containers are served twenty times, never more (${served})`);

  // The claim's added time on the free path: the same redemptions through the
  // synchronous check (local table only) and through the claim (one INSERT).
  const N = 200;
  const timed = async (fn) => {
    const ms = [];
    for (let i = 0; i < N; i++) { const s = solve(a.issueChallenge("hash")); const t0 = performance.now(); const r = await fn(s); ms.push(performance.now() - t0); if (!r.ok) throw new Error(`redemption ${i} refused: ${r.reason}`); }
    ms.sort((x, y) => x - y);
    return { p50: ms[Math.floor(N * 0.5)], p95: ms[Math.floor(N * 0.95)], max: ms[N - 1] };
  };
  const syncT = await timed((s) => a.verifySolution(s, "hash"));
  await a.powReplayFlush();
  const claimT = await timed((s) => a.claimSolution(s, "hash"));
  const f = (x) => x.toFixed(2);
  console.log(`# claim latency over ${N} redemptions (ms): local check p50 ${f(syncT.p50)} p95 ${f(syncT.p95)}; shared claim p50 ${f(claimT.p50)} p95 ${f(claimT.p95)} max ${f(claimT.max)}; added p50 ${f(claimT.p50 - syncT.p50)} p95 ${f(claimT.p95 - syncT.p95)}`);
  // A loaded CI runner is slow; the bound here is the claim's own wait, which
  // a claim that answered can never pass. The printed figures are the measure.
  ok(claimT.p50 < 50, `the shared claim adds little to a free call: p50 ${f(claimT.p50)} ms against ${f(syncT.p50)} ms`);
  ok(a.powReplayStatus().claims.unanswered === 0 && a.powReplayStatus().claims.maxWaitMs < a.powReplayStatus().claims.boundMs, "every claim so far was answered inside the bound");

  // A table that does not answer: another session holds the table locked, so
  // the INSERT waits. The claim gives up at its bound (set short here).
  process.env.POW_PG_CLAIM_MS = "150";
  process.env.POW_DB_PATH = join(dir, "pow-c.db");
  const c = await import("../src/pow.js?c");
  ok(await c.powReplayReady(), "container C (short claim bound) loads");
  const pg = await import("pg");
  const holder = new pg.default.Client({ connectionString: process.env.STATE_DATABASE_URL });
  await holder.connect();
  const cCpu = c.issueChallenge("hash"), cPaid = c.issueChallenge("hash");
  const sCpu = solve(cCpu), sPaid = solve(cPaid);
  let lateRows;
  try {
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE ${S()} IN ACCESS EXCLUSIVE MODE`);
    const t0 = performance.now();
    const cpu = await c.claimSolution(sCpu, "hash");
    const waited = performance.now() - t0;
    ok(cpu.ok === true, "store unanswered: a pure-CPU tool is served on the local check");
    ok(waited >= 140 && waited < 2000, `and the wait is the bound, not the store's (${Math.round(waited)} ms against 150)`);
    ok(c.verifySolution(sCpu, "hash").reason === "challenge already used", "its local mark stands, so this container refuses the replay");
    const paid = await c.claimSolution(sPaid, "hash", { failClosed: true });
    ok(paid.ok === false && paid.storeUnanswered === true && paid.reason === c.POW_STORE_UNANSWERED_REASON, "store unanswered: a tool with a cost per call is refused, not served");
    ok((await c.claimSolution(sPaid, "hash", { failClosed: true })).reason === "challenge already used", "and its challenge stays used here: it is never served later on a claim nobody confirmed");
    const st = c.powReplayStatus().claims;
    ok(st.unanswered === 2 && st.failedClosed === 1 && st.shared === 0, `both are counted, the refused one as failed closed (${JSON.stringify(st)})`);
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    await holder.end().catch(() => {});
  }
  // The writes that outlived their wait land once the table answers, so the
  // other containers refuse both challenges from then on.
  await waitUntil(async () => (lateRows = (await dbHas(cCpu.challenge)) && (await dbHas(cPaid.challenge))), { deadlineMs: 30_000, stepMs: 50 }).catch(() => {});
  ok(lateRows === true, "both late writes reach the shared table once it answers");
  ok((await a.claimSolution(sCpu, "hash")).reason === "challenge already used" && (await a.claimSolution(sPaid, "hash", { failClosed: true })).reason === "challenge already used", "and another container refuses both");
  const cOk = await c.claimSolution(solve(c.issueChallenge("hash")), "hash", { failClosed: true });
  ok(cOk.ok === true && c.powReplayStatus().claims.shared === 1, "control: with the table answering again a fail-closed tool is served");
} finally {
  await sdb.__dropStateSchema();
  await sdb.closeStateDb();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\ntest-pow-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
