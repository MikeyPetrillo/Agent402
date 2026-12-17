#!/usr/bin/env node
// The vault job: a protected second copy of the nightly backup, and its
// monthly restore drill. Runs as its own scheduled service (Railway cron,
// services/backup-vault), never inside the serving process.
//
// Why: the serving process holds the backup bucket's read and write
// credential (the storage offers no write-only one), so a compromised server
// could erase or rewrite its own backups. This job holds that bucket's
// READ-ONLY credential and a credential for a second bucket the server can
// only read, so what reaches the vault stays there for the vault's own
// lifecycle rule, whatever happens on the server.
//
// Each run (nightly, after the backup hour):
//   1. Copy: every complete night in the backup bucket (a night whose
//      manifest, backups/<day>/_manifest.json.gz[.enc], went up last) that
//      the vault does not hold yet, newest first, at most
//      BACKUP_VAULT_MAX_DAYS_PER_RUN (3) nights, and only nights from the
//      last COPY_WINDOW_DAYS (2): a copy's age counts from when it is
//      written, so with the vault's lifecycle rule at BACKUP_KEEP_DAYS minus
//      that window no vault copy outlives the published period of the night
//      it copies, and never a night dated after today (UTC): a night named
//      for a later day is no night the backup has made yet. Every object the
//      manifest lists is read, held
//      to its recorded size and SHA-256, and written under the same key; the
//      manifest goes last. A night the vault already holds (its manifest is
//      there) is never written again, and this job never deletes anything.
//   2. Drill, when due (no passing drill within BACKUP_DRILL_EVERY_DAYS (30),
//      the last drill failed, or --drill): the newest night in the vault up
//      to today (UTC) is read back, every object held to its digest, decrypted and gunzipped,
//      and its state tables restored into a throwaway Postgres cluster this
//      job starts in a temp directory (initdb, a loopback port, removed
//      after). The restore runs as a role without superuser rights, and every
//      schema statement must be one CREATE TABLE or CREATE INDEX on the drill
//      schema, so a tampered backup cannot run a program or reach this job's
//      credentials. Each table must hold the row count the manifest records,
//      and a drill that restored no table at all fails.
//   With an encryption key set, a night whose manifest or any listed object
//   is not encrypted (.enc) is refused: whoever can write the backup bucket
//   cannot stand a plain night in for the encrypted one.
//   3. Status: status/latest.json in the vault (no counts, no names beyond
//      table names that failed): the time, the newest night held up to
//      today, the oldest night held, the nights copied, the copy errors,
//      the last drill and the last passing drill.
//      The server reads it with the vault's read-only credential and its
//      backup word reads unproven when it is not current.
// Exit code 0 when every step passed, 1 otherwise (the platform shows the run
// as failed; the page comes from the server's word).
//
// Env:
//   BACKUP_SOURCE_S3_ENDPOINT / _BUCKET / _KEY_ID / _SECRET / _REGION
//       the backup bucket, with its READ-ONLY credential
//   BACKUP_VAULT_S3_ENDPOINT / _BUCKET / _KEY_ID / _SECRET / _REGION
//       the vault bucket, with its read and write credential
//   BACKUP_ENCRYPTION_KEY       the backup's key (manifests and the drill decrypt)
//   BACKUP_VAULT_MAX_DAYS_PER_RUN (3), BACKUP_DRILL_EVERY_DAYS (30)
//   BACKUP_DRILL_PG_BIN         the directory of initdb and pg_ctl (default: PATH,
//                               then /usr/lib/postgresql/<n>/bin)
//
//   node scripts/backup-vault.js [--drill | --no-drill] [--no-copy]
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  bucketConfigured, decryptBackupBuffer, encKeyState, getObject, listAll, parseEncKey, putObject,
  readManifest, VAULT_STATUS_FORMAT, VAULT_STATUS_KEY,
} from "../src/backup.js";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MANIFEST_RE = /^backups\/(\d{4}-\d{2}-\d{2})\/_manifest\.json\.gz(\.enc)?$/;
const OBJECT_KEY_RE = /^backups\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)?$/;
const MANIFEST_MAX_BYTES = 8 * 1024 * 1024;
/** Nights older than this many days are never copied (see the header: the
 *  vault's lifecycle rule is BACKUP_KEEP_DAYS minus this). */
export const COPY_WINDOW_DAYS = 2;
const MANIFEST_MAX_OBJECTS = 10_000;
const clampInt = (v, d, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** A bucket's settings from the environment, under its own prefix. */
export function bucketConfigFrom(prefix, env = process.env) {
  const v = (k) => String(env[`${prefix}_${k}`] || "").trim();
  return { endpoint: v("ENDPOINT").replace(/\/+$/, ""), bucket: v("BUCKET"), keyId: v("KEY_ID"), secret: v("SECRET"), region: v("REGION") || "auto" };
}

/** The job's settings from the environment. A key that is set and is not a
 *  key throws: read as no key, it would switch off the rule that every copied
 *  and drilled night is encrypted. */
export function vaultJobConfig(env = process.env) {
  if (encKeyState(env.BACKUP_ENCRYPTION_KEY ?? "") === "invalid") throw new Error("BACKUP_ENCRYPTION_KEY is set but is not a 32-byte key (64 hex chars or base64): refusing to copy or drill");
  return {
    source: bucketConfigFrom("BACKUP_SOURCE_S3", env),
    vault: bucketConfigFrom("BACKUP_VAULT_S3", env),
    encKey: parseEncKey(env.BACKUP_ENCRYPTION_KEY),
    maxDaysPerRun: clampInt(env.BACKUP_VAULT_MAX_DAYS_PER_RUN, 3, 1, 30),
    drillEveryDays: clampInt(env.BACKUP_DRILL_EVERY_DAYS, 30, 1, 365),
    pgBin: String(env.BACKUP_DRILL_PG_BIN || "").trim(),
  };
}

/** The complete nights a listing holds: day -> manifest key. */
export function completeNights(objects) {
  const out = new Map();
  for (const o of objects || []) {
    const m = MANIFEST_RE.exec(String(o?.key || ""));
    if (m) out.set(m[1], o.key);
  }
  return out;
}

/** The newest night a listing holds that is dated today (UTC) or earlier,
 *  or null: a night named for a later day is never copied, drilled or
 *  reported as the newest. */
export function newestNightUpTo(nights, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  return [...nights.keys()].filter((d) => DAY_RE.test(d) && d <= today).sort().pop() || null;
}

/** Read and check a night's manifest: its day, and every key it lists inside
 *  that night. With an encryption key set, the manifest and every object it
 *  lists must be encrypted (.enc). */
export function checkedManifest(buf, manifestKey, encKey) {
  if (buf.length > MANIFEST_MAX_BYTES) throw new Error("manifest too large");
  const day = MANIFEST_RE.exec(manifestKey)?.[1];
  if (encKey && !manifestKey.endsWith(".enc")) throw new Error("an unencrypted manifest is refused while the backup is encrypted");
  const doc = readManifest(buf, encKey, { encrypted: manifestKey.endsWith(".enc") });
  if (doc.day !== day) throw new Error(`manifest names ${doc.day}, not ${day}`);
  if (doc.objects.length > MANIFEST_MAX_OBJECTS) throw new Error("manifest lists too many objects");
  for (const o of doc.objects) {
    const key = String(o?.key || "");
    if (!OBJECT_KEY_RE.test(key) || !key.startsWith(`backups/${day}/`) || key.includes("..") || MANIFEST_RE.test(key)) throw new Error(`manifest lists a key outside its night: ${key.slice(0, 80)}`);
    if (!Number.isSafeInteger(o.bytes) || o.bytes < 0 || !/^[0-9a-f]{64}$/.test(String(o.sha256))) throw new Error(`manifest entry ${key} has no size or digest`);
    if (o.rows !== undefined && (!Number.isSafeInteger(o.rows) || o.rows < 0)) throw new Error(`manifest entry ${key} has a bad row count`);
    if (encKey && !key.endsWith(".enc")) throw new Error(`manifest lists an unencrypted object while the backup is encrypted: ${key.slice(0, 80)}`);
  }
  return doc;
}

/** Read one object and hold it to the manifest's size and digest. */
async function fetchChecked(bucket, entry) {
  const buf = await getObject(entry.key, { bucket });
  if (!buf) throw new Error(`${entry.key} is missing`);
  if (buf.length !== entry.bytes || sha256(buf) !== entry.sha256) throw new Error(`${entry.key} does not match its manifest`);
  return buf;
}

/** Copy one complete night into the vault: every object, then the manifest. */
export async function copyNight({ source, vault, encKey, manifestKey }) {
  const raw = await getObject(manifestKey, { bucket: source });
  if (!raw) throw new Error(`${manifestKey} is missing`);
  const doc = checkedManifest(raw, manifestKey, encKey);
  for (const entry of doc.objects) await putObject(entry.key, await fetchChecked(source, entry), { bucket: vault });
  await putObject(manifestKey, raw, { bucket: vault });
  return { day: doc.day, objects: doc.objects.length };
}

// ---------------------------------------------------------------------------
// The throwaway database.
const CREATE_TABLE_RE = /^CREATE TABLE IF NOT EXISTS \{\{schema\}\}\.[a-z_][a-z0-9_]* \(/;
const CREATE_INDEX_RE = /^CREATE (UNIQUE )?INDEX IF NOT EXISTS [A-Za-z0-9_"]+ ON (ONLY )?\{\{schema\}\}\.[a-z_][a-z0-9_]* /;
/** Whether a CREATE TABLE is its name and one column list, with nothing after it (no AS query). */
function endsAtColumnList(s) {
  let depth = 0, quote = null;
  for (let i = s.indexOf("("); i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return s.slice(i + 1).trim() === "";
  }
  return false;
}
/** A schema object the drill will run: one statement each, on the drill schema only. */
export function screenSchemaDoc(doc) {
  if (doc?.format !== "a402-state-schema-v1" || !Array.isArray(doc.tables)) throw new Error("not an a402 state schema object");
  for (const t of doc.tables) {
    const stmts = [[t.create, CREATE_TABLE_RE], ...(Array.isArray(t.indexes) ? t.indexes : []).map((s) => [s, CREATE_INDEX_RE])];
    for (const [sql, re] of stmts) {
      const s = String(sql || "");
      if (!re.test(s) || (re === CREATE_TABLE_RE && !endsAtColumnList(s)) || /--|\/\*/.test(s) || s.includes(";") || /\$\$|\\\\/.test(s)) throw new Error(`schema object holds a statement the drill will not run (table ${String(t.name).slice(0, 40)})`);
    }
  }
  return doc;
}

function findPgBin(dir) {
  const has = (d) => existsSync(join(d, "initdb")) && existsSync(join(d, "pg_ctl"));
  if (dir) { if (has(dir)) return dir; throw new Error(`BACKUP_DRILL_PG_BIN has no initdb and pg_ctl: ${dir}`); }
  const which = spawnSync("sh", ["-c", "command -v initdb"], { encoding: "utf8" });
  const onPath = which.status === 0 ? String(which.stdout).trim().replace(/\/initdb$/, "") : "";
  if (onPath && has(onPath)) return onPath;
  try {
    const versions = readdirSync("/usr/lib/postgresql").filter((v) => /^\d+$/.test(v)).sort((a, b) => b - a);
    for (const v of versions) if (has(`/usr/lib/postgresql/${v}/bin`)) return `/usr/lib/postgresql/${v}/bin`;
  } catch { /* none installed there */ }
  throw new Error("no initdb found: install Postgres server binaries or set BACKUP_DRILL_PG_BIN");
}
const freePort = () => new Promise((res, rej) => {
  const s = createServer(); s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});

/** Start a throwaway cluster: superuser `drill_admin` for setup only, and a
 *  role without superuser rights that owns the drill database. */
export async function startDrillCluster({ pgBin = "" } = {}) {
  const bin = findPgBin(pgBin);
  const dir = mkdtempSync(join(tmpdir(), "a402-drill-pg-"));
  const data = join(dir, "data");
  const run = (cmd, args) => {
    // The cluster gets a bare environment: none of this job's credentials.
    const r = spawnSync(join(bin, cmd), args, { encoding: "utf8", env: { PATH: process.env.PATH || "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" } });
    if (r.status !== 0) throw new Error(`${cmd} failed: ${String(r.stderr || r.stdout || r.error?.message || "").slice(0, 300)}`);
  };
  run("initdb", ["-D", data, "-U", "drill_admin", "-A", "trust", "-E", "UTF8", "--no-sync"]);
  const port = await freePort();
  run("pg_ctl", ["-D", data, "-w", "-l", join(dir, "log"), "-o", `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off`, "start"]);
  const stop = () => {
    spawnSync(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"], { encoding: "utf8", env: { PATH: process.env.PATH || "/usr/bin:/bin", LC_ALL: "C" } });
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const { default: pg } = await import("pg");
    const admin = new pg.Client({ connectionString: `postgres://drill_admin@127.0.0.1:${port}/postgres?sslmode=disable` });
    await admin.connect();
    try {
      await admin.query("CREATE ROLE drill_restore LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION");
      await admin.query("CREATE DATABASE drill OWNER drill_restore");
    } finally { await admin.end(); }
  } catch (e) { stop(); throw e; }
  return { url: `postgres://drill_restore@127.0.0.1:${port}/drill?sslmode=disable`, stop };
}

/** Restore one night's state objects (already checked) into the drill
 *  database and hold every table to the manifest's row count. */
export async function drillRestore({ dir, doc, encKey, url }) {
  const schema = `a402_drill_${randomBytes(4).toString("hex")}`;
  // The state-database module opens its pool from STATE_DATABASE_URL at its
  // first query: close any pool it holds, point it at the throwaway database
  // only (never a URL from this job's environment), and put the caller's
  // setting back after.
  const sdb = await import("../src/state-db.js");
  const sr = await import("./state-restore.js");
  const before = { url: process.env.STATE_DATABASE_URL, schema: process.env.STATE_DB_SCHEMA };
  await sdb.closeStateDb();
  process.env.STATE_DATABASE_URL = url;
  process.env.STATE_DB_SCHEMA = schema;
  try {
    const su = await sdb.stateQuery("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
    if (su.rows[0]?.rolsuper !== false) throw new Error("the drill restore must run as a role without superuser rights");
    await sr.restoreStateDir(dir, { schema, key: encKey });
    const expected = doc.objects.filter((o) => /^backups\/[^/]+\/state\/[a-z_][a-z0-9_]*\.ndjson\.gz(\.enc)?$/.test(o.key) && o.rows !== undefined)
      .map((o) => ({ table: o.key.split("/")[3].replace(/\.ndjson.*$/, ""), rows: o.rows }));
    const mismatches = [];
    for (const { table, rows } of expected) {
      let n = null;
      try { n = Number((await sdb.stateQuery(`SELECT count(*)::bigint AS n FROM ${schema}.${table}`)).rows[0].n); } catch { n = null; }
      if (n !== rows) mismatches.push(table);
    }
    return { tables: expected.length, mismatches };
  } finally {
    await sdb.closeStateDb();
    for (const [k, v] of [["STATE_DATABASE_URL", before.url], ["STATE_DB_SCHEMA", before.schema]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

/** Run the drill on the newest night in the vault dated today (UTC) or earlier. */
export async function runDrill({ vault, encKey, pgBin = "", now = Date.now(), log = console.log }) {
  const nights = completeNights(await listAll("backups/", { bucket: vault }));
  const day = newestNightUpTo(nights, now);
  if (!day) throw new Error("the vault holds no complete night");
  const manifestKey = nights.get(day);
  const raw = await getObject(manifestKey, { bucket: vault });
  if (!raw) throw new Error(`${manifestKey} is missing`);
  const doc = checkedManifest(raw, manifestKey, encKey);
  const { isSchemaFile } = await import("./state-restore.js");
  const dir = mkdtempSync(join(tmpdir(), "a402-drill-"));
  let cluster = null, schemas = 0;
  try {
    for (const entry of doc.objects) {
      const buf = await fetchChecked(vault, entry);
      // Every object must open: decrypt when .enc, then gunzip.
      let plain = entry.key.endsWith(".enc") ? decryptBackupBuffer(buf, encKey || (() => { throw new Error("BACKUP_ENCRYPTION_KEY is required for the drill"); })()) : buf;
      if (/\.gz(\.enc)?$/.test(entry.key)) plain = gunzipSync(plain);
      const m = /^backups\/[^/]+\/state\/([^/]+)$/.exec(entry.key);
      if (!m) continue;
      // The restorer's own rule names the schema object, so the one screened is the one run.
      if (isSchemaFile(m[1])) {
        if (schemas++) throw new Error("the night holds more than one schema object");
        screenSchemaDoc(JSON.parse(plain.toString("utf8")));
      }
      writeFileSync(join(dir, m[1]), buf);
    }
    cluster = await startDrillCluster({ pgBin });
    const r = await drillRestore({ dir, doc, encKey, url: cluster.url });
    log(`[backup-vault] drill ${day}: ${r.tables} state table(s), ${r.mismatches.length} mismatch(es)${r.mismatches.length ? `: ${r.mismatches.join(", ")}` : ""}`);
    // A drill that restored no table proves nothing about the night.
    return { day, ...r, ok: r.tables > 0 && r.mismatches.length === 0 };
  } finally {
    cluster?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One run of the job. Returns { ok, status } where status is what was written. */
/** One run. drill: "auto" (when due), "force" or "skip" (the copy alone). */
export async function runVaultJob({ env = process.env, now = Date.now(), drill: drillMode = "auto", copy = true, log = console.log } = {}) {
  const c = vaultJobConfig(env);
  if (!bucketConfigured(c.source) || !bucketConfigured(c.vault)) throw new Error("BACKUP_SOURCE_S3_* and BACKUP_VAULT_S3_* must both be set");
  let prev = null;
  try { const b = await getObject(VAULT_STATUS_KEY, { bucket: c.vault }); prev = b ? JSON.parse(b.toString("utf8")) : null; } catch { prev = null; }
  if (prev?.format !== VAULT_STATUS_FORMAT) prev = null;

  let copyErrors = 0;
  const copied = [];
  if (copy) {
    const cutoff = new Date(now - COPY_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
    const today = new Date(now).toISOString().slice(0, 10);
    const inSource = completeNights(await listAll("backups/", { bucket: c.source }));
    const inVault = completeNights(await listAll("backups/", { bucket: c.vault }));
    const due = [...inSource.keys()].filter((d) => DAY_RE.test(d) && d >= cutoff && d <= today && !inVault.has(d)).sort().reverse().slice(0, c.maxDaysPerRun);
    for (const day of due) {
      try { const r = await copyNight({ source: c.source, vault: c.vault, encKey: c.encKey, manifestKey: inSource.get(day) }); copied.push(day); log(`[backup-vault] copied ${day}: ${r.objects} object(s)`); }
      catch (e) { copyErrors++; log(`[backup-vault] copy ${day} failed: ${String(e?.message || e).slice(0, 200)}`); }
    }
  }
  const vaultNights = completeNights(await listAll("backups/", { bucket: c.vault }));
  const newestDay = newestNightUpTo(vaultNights, now);
  // The oldest night still held: the server reads from it whether the
  // vault's own lifecycle rule is in place (src/backup.js vaultWords).
  const oldestDay = [...vaultNights.keys()].filter((d) => DAY_RE.test(d)).sort()[0] || null;
  const ahead = [...vaultNights.keys()].filter((d) => newestDay === null || d > newestDay).length;
  if (ahead) log(`[backup-vault] ${ahead} night(s) in the vault dated after today are ignored`);

  const lastPass = Date.parse(prev?.lastDrillPassAt || "");
  const drillDue = drillMode === "force" || drillMode !== "skip" && (!Number.isFinite(lastPass) || now - lastPass >= c.drillEveryDays * 86_400_000 || prev?.drill?.result === "failed");
  let drill = prev?.drill || null;
  let lastDrillPassAt = prev?.lastDrillPassAt || null, lastDrillPassDay = prev?.lastDrillPassDay || null;
  if (drillDue) {
    const at = new Date(now).toISOString();
    try {
      const r = await runDrill({ vault: c.vault, encKey: c.encKey, pgBin: c.pgBin, now, log });
      drill = { at, day: r.day, result: r.ok ? "ok" : "failed", tables: r.tables, mismatches: r.mismatches.slice(0, 50) };
      if (r.ok) { lastDrillPassAt = at; lastDrillPassDay = r.day; }
    } catch (e) {
      drill = { at, day: newestDay, result: "failed", error: String(e?.message || e).slice(0, 200) };
      log(`[backup-vault] drill failed: ${drill.error}`);
    }
  }
  const status = { format: VAULT_STATUS_FORMAT, at: new Date(now).toISOString(), newestDay, oldestDay, copied, copyErrors, drill, lastDrillPassAt, lastDrillPassDay };
  await putObject(VAULT_STATUS_KEY, Buffer.from(JSON.stringify(status)), { bucket: c.vault });
  const ok = copyErrors === 0 && (!drillDue || drill?.result === "ok");
  log(`[backup-vault] ${ok ? "OK" : "ATTENTION"} newest=${newestDay || "none"} copied=${copied.length} copyErrors=${copyErrors} drill=${drillDue ? drill?.result : "not due"}`);
  return { ok, status };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  try {
    const r = await runVaultJob({ drill: args.includes("--drill") ? "force" : args.includes("--no-drill") ? "skip" : "auto", copy: !args.includes("--no-copy") });
    process.exitCode = r.ok ? 0 : 1;
  } catch (e) {
    console.error(`[backup-vault] FAILED: ${String(e?.message || e).slice(0, 300)}`);
    process.exitCode = 1;
  }
}
