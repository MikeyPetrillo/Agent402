// The restore drill end to end (scripts/backup-vault.js): the nightly backup
// of a REAL state database goes into a stub bucket, the vault job copies the
// night and restores it into a throwaway Postgres cluster it starts itself
// (initdb, a loopback port, removed after), and every table holds the row
// count the manifest records:
//   - a clean night drills ok (the live control), and the job writes a status
//     object the server reads as ok
//   - a manifest whose row count for one table differs fails the drill and
//     names that table; the server's word reads unproven
//   - a schema object carrying a second statement is refused before anything
//     runs, even with its digest matching
//   - the restore refuses to run as a superuser role (the drill's own role
//     has no superuser rights, so a tampered backup cannot run a program)
//   - a night that restores no table fails the drill, and an empty night
//     planted after today is never the one drilled (control: the intact night)
//   - the throwaway cluster is gone after each drill
// Requires STATE_DATABASE_URL and Postgres server binaries (initdb, pg_ctl);
// under CI either missing is a failure.
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-backup-vault-pg" });

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const hasInitdb = spawnSync("sh", ["-c", "command -v initdb || ls /usr/lib/postgresql/*/bin/initdb"], { encoding: "utf8" }).status === 0;
if (!hasInitdb) {
  const msg = "test-backup-vault-pg: no Postgres server binaries (initdb); install them or set BACKUP_DRILL_PG_BIN";
  if (process.env.CI) { console.error(`FAIL - ${msg} (a missing dependency is a failure under CI)`); process.exit(1); }
  console.log(`SKIP - ${msg}`); process.exit(0);
}

const store = { src: new Map(), vault: new Map() };
const RIGHTS = { "src-rw": ["src", "rw"], "src-ro": ["src", "ro"], "vault-rw": ["vault", "rw"], "vault-ro": ["vault", "ro"] };
const stub = createServer((req, res) => {
  const ch = [];
  req.on("data", (c) => ch.push(c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const [, bucket, ...rest] = u.pathname.split("/");
    const key = rest.map(decodeURIComponent).join("/");
    const keyId = /Credential=([^/]+)\//.exec(req.headers.authorization || "")?.[1] || "";
    const [canBucket, right] = RIGHTS[keyId] || [];
    const objects = store[bucket];
    if (!objects || canBucket !== bucket || ((req.method === "PUT" || req.method === "DELETE") && right !== "rw")) return res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
    if (req.method === "PUT") { objects.set(key, Buffer.concat(ch)); return res.writeHead(200).end(); }
    if (req.method === "DELETE") { objects.delete(key); return res.writeHead(204).end(); }
    if (u.searchParams.get("list-type") === "2") {
      const prefix = u.searchParams.get("prefix") || "";
      const xml = ['<?xml version="1.0"?><ListBucketResult>'];
      for (const [k, v] of objects) if (k.startsWith(prefix)) xml.push(`<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`);
      xml.push("</ListBucketResult>");
      return res.writeHead(200).end(xml.join(""));
    }
    return objects.has(key) ? res.writeHead(200).end(objects.get(key)) : res.writeHead(404).end();
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const EP = `http://127.0.0.1:${stub.address().port}`;
const bucketEnv = (prefix, bucket, keyId) => ({ [`${prefix}_ENDPOINT`]: EP, [`${prefix}_BUCKET`]: bucket, [`${prefix}_KEY_ID`]: keyId, [`${prefix}_SECRET`]: "s" });
const KEY_HEX = "cd".repeat(32);
const SCRATCH = mkdtempSync(join(tmpdir(), "vault-pg-"));
Object.assign(process.env, bucketEnv("BACKUP_S3", "src", "src-rw"), { BACKUP_DATA_DIR: join(SCRATCH, "no-volume"), BACKUP_ENCRYPTION_KEY: KEY_HEX });

const sdb = await import("../src/state-db.js");
const bk = await import("../src/backup.js");
const vj = await import("./backup-vault.js");
const S = sdb.stateDbSchema();
const jobEnv = { ...bucketEnv("BACKUP_SOURCE_S3", "src", "src-ro"), ...bucketEnv("BACKUP_VAULT_S3", "vault", "vault-rw"), BACKUP_ENCRYPTION_KEY: KEY_HEX };
const drillDirs = () => readdirSync(tmpdir()).filter((d) => d.startsWith("a402-drill"));
const encKey = bk.parseEncKey(KEY_HEX);
const sha = (b) => createHash("sha256").update(b).digest("hex");

try {
  // Rows of every kind the restore handles: documents, records, log lines, and
  // a table with a bigint above 2^53 and a serial column.
  await sdb.documents.put("a.json", { x: 1 });
  await sdb.documents.put("b.json", "text body");
  for (let i = 0; i < 25; i++) await sdb.records.put("c", `r${i}`, { n: i });
  for (let i = 0; i < 7; i++) await sdb.logLines.append("s", { k: i });
  await sdb.stateQuery(`CREATE TABLE ${S}.drill_big (id BIGSERIAL PRIMARY KEY, v BIGINT NOT NULL, note TEXT)`);
  await sdb.stateQuery(`INSERT INTO ${S}.drill_big (v, note) SELECT 9007199254740993 + g, 'n' || g FROM generate_series(1, 40) g`);
  // The directory search's trigram index: a restore into an empty database has
  // to bring the extension the index needs.
  await sdb.stateQuery("CREATE EXTENSION IF NOT EXISTS pg_trgm");
  await sdb.stateQuery(`CREATE INDEX drill_big_note_trgm ON ${S}.drill_big USING gin (note gin_trgm_ops)`);
  const run = await bk.runBackup({ log: () => {} });
  ok(run.ok === true && store.src.has(run.manifest), `the backup of the real database wrote its night and manifest (${run.manifest})`);
  const man = bk.readManifest(store.src.get(run.manifest), encKey, { encrypted: true });
  const rowsOf = (t) => man.objects.find((o) => o.key.endsWith(`/state/${t}.ndjson.gz.enc`))?.rows;
  ok(rowsOf("records") === 25 && rowsOf("drill_big") === 40 && rowsOf("log_lines") === 7, `the manifest records each table's rows (records ${rowsOf("records")}, drill_big ${rowsOf("drill_big")})`);

  // 1. A clean night drills ok.
  const logs = [];
  const j1 = await vj.runVaultJob({ env: jobEnv, drill: "force", log: (m) => logs.push(m) });
  ok(j1.ok === true && j1.status.drill?.result === "ok" && j1.status.drill.day === run.day && j1.status.lastDrillPassAt, `a clean night is copied and drills ok (${JSON.stringify(j1.status.drill)})`);
  ok(j1.status.drill.tables >= 4 && j1.status.drill.mismatches.length === 0, `every state table restored with the manifest's row count (${j1.status.drill.tables} tables)`);
  ok(drillDirs().length === 0, "the throwaway cluster and the staged objects are gone after the drill");
  ok(Number((await sdb.stateQuery(`SELECT count(*) AS n FROM ${S}.records`)).rows[0].n) === 25, "the suite's own database is untouched and still reachable after the drill (the drill put the caller's setting back)");
  Object.assign(process.env, bucketEnv("BACKUP_VAULT_S3", "vault", "vault-ro"));
  bk.resetVaultReading();
  await bk.readVaultStatus({ force: true });
  ok(bk.backupAlarmStatus() === "ok" && bk.vaultWords().drill === "ok" && bk.vaultWords().copy === "ok", `the server reads the job's status as ok (${JSON.stringify(bk.vaultWords())})`);

  // 2. A row count that differs fails the drill and names the table.
  const mk = run.manifest;
  const tampered = { ...man, objects: man.objects.map((o) => (o.key.endsWith("/state/records.ndjson.gz.enc") ? { ...o, rows: o.rows + 1 } : o)) };
  store.vault.set(mk, bk.encryptBackupBuffer(gzipSync(Buffer.from(JSON.stringify(tampered))), encKey));
  const j2 = await vj.runVaultJob({ env: jobEnv, drill: "force", log: () => {} });
  ok(j2.ok === false && j2.status.drill.result === "failed" && j2.status.drill.mismatches.join() === "records", `a row count that differs fails the drill and names the table (${JSON.stringify(j2.status.drill)})`);
  ok(j2.status.lastDrillPassAt === j1.status.lastDrillPassAt, "...and the last passing drill keeps its time");
  bk.resetVaultReading();
  await bk.readVaultStatus({ force: true });
  ok(bk.backupAlarmStatus() === "unproven" && bk.vaultWords().drill === "failed", "...and the server's word reads unproven");
  // The next run drills again by itself (a failed drill is due), and passes on the intact manifest.
  store.vault.set(mk, store.src.get(mk));
  const j3 = await vj.runVaultJob({ env: jobEnv, log: () => {} });
  ok(j3.ok === true && j3.status.drill.result === "ok" && j3.status.drill.at !== j2.status.drill.at, "after a failed drill the next run drills again unasked, and passes on the intact night");
  const j4 = await vj.runVaultJob({ env: jobEnv, log: () => {} });
  ok(j4.ok === true && j4.status.drill.at === j3.status.drill.at, "a run inside the month after a passing drill does not drill again");

  // 2b. A night that restores no table fails the drill, and a night dated
  // after today is never the one drilled (an empty manifest planted far ahead
  // would otherwise drill ok forever).
  {
    const emptyMan = (d) => bk.encryptBackupBuffer(gzipSync(Buffer.from(JSON.stringify({ ...man, day: d, objects: [] }))), encKey);
    const futureKey = bk.manifestKey("2099-12-31", true);
    store.vault.set(futureKey, emptyMan("2099-12-31"));
    const jf = await vj.runVaultJob({ env: jobEnv, drill: "force", log: () => {} });
    ok(jf.ok === true && jf.status.drill.result === "ok" && jf.status.drill.day === run.day && jf.status.newestDay === run.day, `an empty night planted in 2099 is not the one drilled: today's night is, and passes (${JSON.stringify(jf.status.drill)})`);
    store.vault.delete(futureKey);
    store.vault.set(mk, emptyMan(run.day));
    const je = await vj.runVaultJob({ env: jobEnv, drill: "force", log: () => {} });
    ok(je.ok === false && je.status.drill.result === "failed" && je.status.drill.tables === 0, `a night whose manifest lists nothing restores no table and fails the drill (${JSON.stringify(je.status.drill)})`);
    ok(drillDirs().length === 0, "...and nothing is left behind");
    store.vault.set(mk, store.src.get(mk));
    const jr = await vj.runVaultJob({ env: jobEnv, drill: "force", log: () => {} });
    ok(jr.ok === true && jr.status.drill.result === "ok" && jr.status.drill.tables >= 4, "the intact night drills ok again (control)");
  }

  // 3. A schema object carrying a second statement is refused, digest and all.
  {
    const schemaKey = man.objects.find((o) => /\/state\/_schema\.json\.gz\.enc$/.test(o.key)).key;
    const doc = JSON.parse(gunzipSync(bk.decryptBackupBuffer(store.vault.get(schemaKey), encKey)).toString("utf8"));
    doc.tables[0].create = `${doc.tables[0].create}; CREATE TABLE {{schema}}.planted (x int)`;
    const obj = bk.encryptBackupBuffer(gzipSync(Buffer.from(JSON.stringify(doc))), encKey);
    store.vault.set(schemaKey, obj);
    const m3 = { ...man, objects: man.objects.map((o) => (o.key === schemaKey ? { ...o, bytes: obj.length, sha256: sha(obj) } : o)) };
    store.vault.set(mk, bk.encryptBackupBuffer(gzipSync(Buffer.from(JSON.stringify(m3))), encKey));
    const j5 = await vj.runVaultJob({ env: jobEnv, drill: "force", log: () => {} });
    ok(j5.ok === false && j5.status.drill.result === "failed" && /will not run/.test(j5.status.drill.error || ""), `a schema object with a second statement is refused before the restore (${j5.status.drill.error})`);
    ok(drillDirs().length === 0, "...and nothing is left behind");
  }

  // 4. The restore will not run as a superuser.
  {
    const su = (await sdb.stateQuery("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).rows[0]?.rolsuper;
    let err = null;
    try { await vj.drillRestore({ dir: SCRATCH, doc: man, encKey, url: process.env.STATE_DATABASE_URL }); } catch (e) { err = String(e.message); }
    ok(su === true ? /superuser/.test(err || "") : true, `pointed at a superuser role the restore refuses (${err || `the test role is not a superuser: ${su}`})`);
    const c = await vj.startDrillCluster();
    try {
      const { default: pg } = await import("pg");
      const cl = new pg.Client({ connectionString: c.url }); await cl.connect();
      const r = await cl.query("SELECT rolsuper, current_user AS u FROM pg_roles WHERE rolname = current_user");
      let copyRefused = false;
      try { await cl.query("COPY (SELECT 1) TO PROGRAM 'true'"); } catch { copyRefused = true; }
      await cl.end();
      ok(r.rows[0].rolsuper === false && r.rows[0].u === "drill_restore" && copyRefused, "the drill's own role has no superuser rights and cannot run a program");
    } finally { c.stop(); }
    ok(drillDirs().length === 0, "the cluster is removed when stopped");
  }
} finally {
  try { await sdb.__dropStateSchema(); } catch { /* dropped */ }
  await sdb.closeStateDb();
  stub.close();
  rmSync(SCRATCH, { recursive: true, force: true });
}
ok(!existsSync(SCRATCH), "scratch removed");
// 5. A table longer than the longest string the runtime makes is read line by line.
{
  const { constants } = await import("node:buffer");
  const { linesOf } = await import("../src/ndjson-lines.js");
  const line = Buffer.alloc(16 * 1024 * 1024, 97); line[line.length - 1] = 10;
  const big = Buffer.concat(Array(Math.ceil(constants.MAX_STRING_LENGTH / line.length) + 1).fill(line));
  let n = 0, same = true;
  for (const l of linesOf(big)) { n++; same &&= l.length === line.length - 1; }
  ok(big.length > constants.MAX_STRING_LENGTH && n === big.length / line.length && same, `${Math.round(big.length / 1048576)} MB of rows, longer than any one string, reads as ${n} lines`);
  ok([...linesOf("a\n\u00e9\u4e2d\r\n\nlast")].join("|") === "a|\u00e9\u4e2d\r||last" && [...linesOf("")].length === 0, "lines keep their text, and the last one needs no line feed");
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
