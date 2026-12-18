// The state backup's snapshot survives a slow consumer. Between FETCHes the
// client waits on gzip and the disk; past the pool's idle-in-transaction
// limit Postgres ended the session and the whole snapshot failed with
// "Client has encountered a connection error and is not queryable". The
// limit is lifted for the snapshot transaction only: every other transaction
// keeps it. Requires STATE_DATABASE_URL (CI fails without it).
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
const sdb = await import("../src/state-db.js");
const { stageStateTables } = await import("../src/backup.js");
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
  ok(seen?.i === "0", `idle-in-transaction limit off inside the snapshot (${seen?.i})`);
  ok(seen?.s && seen.s !== "1s", `statement limit raised inside the snapshot (${seen?.s})`);
  ok(seen?.iso === "repeatable read", `the snapshot is still repeatable read (${seen?.iso})`);

  // 2. Every other transaction keeps the pool's limits.
  const after = await sdb.withStateTx(async (client) => (await client.query("SELECT current_setting('idle_in_transaction_session_timeout') AS i, current_setting('statement_timeout') AS s")).rows[0]);
  ok(after.i === "800ms" && after.s === "1s", `a later transaction on the pool keeps its limits (${after.i}, ${after.s})`);
  let killed = null;
  try { await sdb.withStateTx(async (client) => { await client.query("SELECT 1"); await sleep(1_500); await client.query("SELECT 1"); }); }
  catch (e) { killed = e; }
  ok(killed, `an ordinary transaction idle past the limit is still ended (${killed?.message})`);
} finally {
  try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${S} CASCADE`); } catch { /* best effort */ }
  await sdb.closeStateDb?.();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
