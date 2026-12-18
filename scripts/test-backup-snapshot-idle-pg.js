// The state backup's snapshot survives a slow consumer. Between FETCHes the
// client waits on gzip and the disk; past the pool's idle-in-transaction
// limit Postgres ended the session and the whole snapshot failed with
// "Client has encountered a connection error and is not queryable". The
// limit is raised to the backup's own bound for the snapshot transaction
// only (a stall past that bound still ends it), and every other transaction
// keeps the pool's. A gzip stream destroyed mid-stage (a full disk) fails
// that table promptly instead of hanging on a drain that never comes.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-backup-snapshot-idle-pg" });
// Short limits so a slow page outlasts them in a second.
process.env.STATE_DB_IDLE_TX_TIMEOUT_MS = "800";
process.env.STATE_DB_STATEMENT_TIMEOUT_MS = "1000";
process.env.STATE_DB_BACKUP_STATEMENT_TIMEOUT_MS = "5000";
const sdb = await import("../src/state-db.js");
const { stageStateTables, waitDrain } = await import("../src/backup.js");
const { PassThrough } = await import("node:stream");
// A stage that hangs fails here instead of holding the suite.
const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer in ${ms} ms`)), ms))]);
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DIR = mkdtempSync(join(tmpdir(), "backup-idle-"));
const S = sdb.stateDbSchema();
const N = 30;
try {
  await sdb.stateDb();
  await sdb.stateQuery(`INSERT INTO ${S}.records (collection, id, body) SELECT 'c', 'r' || g, jsonb_build_object('n', g) FROM generate_series(1, ${N}) g`);

  // 1. A consumer slower than the idle limit between FETCHes.
  let pages = 0, seen = null;
  let res = null, err = null;
  try {
    res = await stageStateTables(join(DIR, "state"), {
      tables: ["records"],
      pageRows: 10,
      onPage: async (client) => {
        pages++;
        if (!seen) seen = (await client.query("SELECT current_setting('idle_in_transaction_session_timeout') AS i, current_setting('statement_timeout') AS s, current_setting('transaction_isolation') AS iso")).rows[0];
        await sleep(1_500);
      },
    });
  } catch (e) { err = e; }
  ok(!err, `the snapshot survives a slow consumer (${err ? err.message : "no error"})`);
  ok(res && res.failed.length === 0, `no table failed (${JSON.stringify(res?.failed)})`);
  const rec = res?.tables.find((t) => t.table === "records");
  ok(rec?.rows === N, `every row staged (${rec?.rows})`);
  if (rec) ok(gunzipSync(readFileSync(rec.file)).toString("utf8").split("\n").filter(Boolean).length === N, "the staged file holds every row");
  ok(pages >= 3, `the consumer paused between FETCHes (${pages} pages)`);
  ok(seen?.i === "5s", `idle-in-transaction limit inside the snapshot is the backup bound (${seen?.i})`);
  ok(seen?.s && seen.s !== "1s", `statement limit raised inside the snapshot (${seen?.s})`);
  ok(seen?.iso === "repeatable read", `the snapshot is still repeatable read (${seen?.iso})`);

  // 2. Every other transaction keeps the pool's limits.
  const after = await sdb.withStateTx(async (client) => (await client.query("SELECT current_setting('idle_in_transaction_session_timeout') AS i, current_setting('statement_timeout') AS s")).rows[0]);
  ok(after.i === "800ms" && after.s === "1s", `a later transaction on the pool keeps its limits (${after.i}, ${after.s})`);
  let killed = null;
  try { await sdb.withStateTx(async (client) => { await client.query("SELECT 1"); await sleep(1_500); await client.query("SELECT 1"); }); }
  catch (e) { killed = e; }
  ok(killed, `an ordinary transaction idle past the limit is still ended (${killed?.message})`);

  // 3. A snapshot stalled past the backup bound still ends.
  process.env.STATE_DB_BACKUP_STATEMENT_TIMEOUT_MS = "1000";
  let stalled = null;
  try { await within(stageStateTables(join(DIR, "stall"), { tables: ["records"], pageRows: 10, onPage: () => sleep(2_500) }), 20_000); }
  catch (e) { stalled = e; }
  ok(stalled && !/no answer/.test(stalled.message), `a snapshot idle past the backup bound is ended (${stalled?.message})`);
  process.env.STATE_DB_BACKUP_STATEMENT_TIMEOUT_MS = "5000";

  // 4. A gzip stream destroyed mid-stage (disk full) fails that table
  // promptly; the other tables still stage.
  await sdb.stateQuery(`INSERT INTO ${S}.log_lines (stream, body) SELECT 's', jsonb_build_object('n', g) FROM generate_series(1, 5) g`);
  let res4 = null, err4 = null;
  const t0 = Date.now();
  try {
    res4 = await within(stageStateTables(join(DIR, "full"), {
      tables: ["records", "log_lines"],
      pageRows: 10,
      onPage: (_client, table, out) => {
        if (table !== "records" || out.__full) return;
        out.__full = true;
        // The next write is refused and the stream dies before it drains.
        out.write = () => { setTimeout(() => out.destroy(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })), 20); return false; };
      },
    }), 10_000);
  } catch (e) { err4 = e; }
  ok(!err4, `the snapshot answers when a stream dies mid-stage (${err4 ? err4.message : `${Date.now() - t0} ms`})`);
  ok(res4?.failed.length === 1 && res4.failed[0].table === "records" && /ENOSPC/.test(res4.failed[0].error), `that table fails with the stream's error (${JSON.stringify(res4?.failed)})`);
  ok(res4?.tables.some((t) => t.table === "log_lines" && t.rows === 5), "the other table still stages");

  // 6. Past the whole-snapshot limit, the table in progress and every
  // table not yet staged fail, and the snapshot ends.
  process.env.STATE_DB_BACKUP_TOTAL_TIMEOUT_MS = "300";
  let res6 = null, err6 = null;
  try { res6 = await within(stageStateTables(join(DIR, "total"), { tables: ["records", "log_lines"], pageRows: 10, onPage: (_c, table) => (table === "records" ? sleep(400) : null) }), 10_000); }
  catch (e) { err6 = e; }
  delete process.env.STATE_DB_BACKUP_TOTAL_TIMEOUT_MS;
  ok(!err6, `the snapshot answers past its time limit (${err6?.message || "ok"})`);
  ok(res6?.tables.length === 0 && res6.failed.map((f) => f.table).join() === "records,log_lines" && res6.failed.every((f) => /time limit/.test(f.error)), `every unfinished table fails on the time limit (${JSON.stringify(res6?.failed)})`);

  // 5. waitDrain settles on drain, on error and on close.
  const a = new PassThrough({ highWaterMark: 1 });
  const pa = waitDrain(a); a.emit("drain");
  ok(await pa.then(() => true, () => false), "waitDrain resolves on drain");
  const b = new PassThrough();
  const pb = waitDrain(b); b.destroy(new Error("boom"));
  ok(await pb.then(() => false, (e) => e.message === "boom"), "waitDrain rejects with the stream's error");
  const c = new PassThrough();
  const pc = waitDrain(c); c.destroy();
  ok(await pc.then(() => false, () => true), "waitDrain rejects on close without an error");
  ok(await waitDrain(c).then(() => false, () => true), "waitDrain on a destroyed stream rejects at once");
} finally {
  try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${S} CASCADE`); } catch { /* best effort */ }
  await sdb.closeStateDb?.();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
