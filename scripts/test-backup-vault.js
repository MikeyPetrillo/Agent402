// The vault job (scripts/backup-vault.js) and the server's reading of it
// (src/backup.js), offline against a stub bucket service on port 0 whose
// credentials carry the rights the storage gives them (a read-only key is
// refused every write and delete with 403):
//   - the job copies a complete night (its manifest last) and only reads the
//     backup bucket: no write or delete reaches it, and the job sends no
//     DELETE anywhere
//   - a night the vault holds is never written again; a night whose object
//     does not match its manifest digest is not copied (no manifest lands);
//     at most BACKUP_VAULT_MAX_DAYS_PER_RUN nights per run, none older than
//     the two-day copy window
//   - a manifest listing a key outside its night, or a schema object holding
//     a statement other than one CREATE TABLE or CREATE INDEX on the drill
//     schema, is refused (controls: a real-shaped one passes)
//   - the server's words: ok on a current copy with a passing drill (the
//     live control), and unproven on each fault: drill failed, drill overdue,
//     job status stale, newest night old, status object missing, the vault
//     unreachable past the grace, a server credential that can write; off
//     without a vault, and no page inside the first reading's grace
//   - a night dated after today is never copied, drilled or read as the
//     newest (the server's word reads unproven on one), and with a key set a
//     plain manifest or object is refused (controls: today's night, a keyless
//     backup)
//   - the vault's oldest night past the retention period reads not-expiring
//   - the vault image copies what the job imports
//
//   node scripts/test-backup-vault.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// --- stub buckets: /<bucket>/<key>; rights by access key id -----------------
const store = { src: new Map(), vault: new Map() };
const RIGHTS = { "src-rw": ["src", "rw"], "src-ro": ["src", "ro"], "vault-rw": ["vault", "rw"], "vault-ro": ["vault", "ro"] };
const requests = [];
const stub = createServer((req, res) => {
  const ch = [];
  req.on("data", (c) => ch.push(c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const [, bucket, ...rest] = u.pathname.split("/");
    const key = rest.map(decodeURIComponent).join("/");
    const keyId = /Credential=([^/]+)\//.exec(req.headers.authorization || "")?.[1] || "";
    requests.push({ method: req.method, bucket, key, keyId });
    const [canBucket, right] = RIGHTS[keyId] || [];
    const objects = store[bucket];
    if (!objects || canBucket !== bucket) return res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
    if ((req.method === "PUT" || req.method === "DELETE") && right !== "rw") return res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
    if (req.method === "PUT") { objects.set(key, Buffer.concat(ch)); return res.writeHead(200).end(); }
    if (req.method === "DELETE") { objects.delete(key); return res.writeHead(204).end(); }
    if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
      const prefix = u.searchParams.get("prefix") || "";
      const xml = ['<?xml version="1.0"?><ListBucketResult>'];
      for (const [k, v] of objects) if (k.startsWith(prefix)) xml.push(`<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`);
      xml.push("</ListBucketResult>");
      return res.writeHead(200).end(xml.join(""));
    }
    if (req.method === "GET") return objects.has(key) ? res.writeHead(200).end(objects.get(key)) : res.writeHead(404).end();
    res.writeHead(405).end();
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const EP = `http://127.0.0.1:${stub.address().port}`;
const bucketEnv = (prefix, bucket, keyId) => ({ [`${prefix}_ENDPOINT`]: EP, [`${prefix}_BUCKET`]: bucket, [`${prefix}_KEY_ID`]: keyId, [`${prefix}_SECRET`]: "s" });

// --- a real night in the backup bucket, from the backup itself ------------
const dataDir = mkdtempSync(join(tmpdir(), "a402-vault-data-"));
writeFileSync(join(dataDir, "notes.json"), JSON.stringify({ hello: "world" }));
writeFileSync(join(dataDir, "ledger.ndjson"), '{"a":1}\n{"a":2}\n');
const KEY_HEX = "ab".repeat(32);
Object.assign(process.env, bucketEnv("BACKUP_S3", "src", "src-rw"), { BACKUP_DATA_DIR: dataDir, BACKUP_ENCRYPTION_KEY: KEY_HEX });
delete process.env.STATE_DATABASE_URL;
const bk = await import("../src/backup.js");
const vj = await import("./backup-vault.js");
const run = await bk.runBackup({ log: () => {} });
ok(run.ok === true && store.src.has(run.manifest), `the backup wrote a night and its manifest (${run.manifest})`);
const day = run.day;

const jobEnv = { ...bucketEnv("BACKUP_SOURCE_S3", "src", "src-ro"), ...bucketEnv("BACKUP_VAULT_S3", "vault", "vault-rw"), BACKUP_ENCRYPTION_KEY: KEY_HEX };
const logs = [];
const mark = requests.length;
const j1 = await vj.runVaultJob({ env: jobEnv, drill: "skip", log: (m) => logs.push(m) });
const jobReqs = requests.slice(mark);
const nightKeys = (m) => [...m.keys()].filter((k) => k.startsWith(`backups/${day}/`)).sort();
ok(j1.ok === true && nightKeys(store.vault).join() === nightKeys(store.src).filter((k) => !k.startsWith("backup-probe/")).join() && nightKeys(store.vault).length >= 3, `the job copies every object of the night into the vault (${nightKeys(store.vault).length})`);
ok(nightKeys(store.vault).every((k) => store.vault.get(k).equals(store.src.get(k))), "...byte for byte");
const vaultPuts = jobReqs.filter((r) => r.bucket === "vault" && r.method === "PUT" && r.key.startsWith("backups/")).map((r) => r.key);
ok(vaultPuts[vaultPuts.length - 1] === run.manifest, "...the manifest last");
ok(!jobReqs.some((r) => r.bucket === "src" && r.method !== "GET") && jobReqs.filter((r) => r.bucket === "src").every((r) => r.keyId === "src-ro"), "the job only reads the backup bucket, with the read-only key");
ok(!jobReqs.some((r) => r.method === "DELETE"), "the job sends no DELETE");
ok(store.vault.has(bk.VAULT_STATUS_KEY), "the job writes its status object");
const st1 = JSON.parse(store.vault.get(bk.VAULT_STATUS_KEY).toString("utf8"));
ok(st1.format === bk.VAULT_STATUS_FORMAT && st1.newestDay === day && st1.copied.join() === day && st1.copyErrors === 0, `...naming the newest night and the night copied (${JSON.stringify(st1).slice(0, 120)})`);
ok(!/rows|bytes|sha256/.test(store.vault.get(bk.VAULT_STATUS_KEY).toString("utf8")), "...and no sizes, digests or row counts");

// A night the vault holds is never written again, even when the backup
// bucket's copy changes (a same-day rerun, or a server rewriting history).
{
  const k = nightKeys(store.src).find((x) => x.endsWith("notes.json.gz.enc"));
  const held = Buffer.from(store.vault.get(k));
  store.src.set(k, Buffer.from("rewritten by the server"));
  const m2 = requests.length;
  const j2 = await vj.runVaultJob({ env: jobEnv, drill: "skip", log: () => {} });
  const puts = requests.slice(m2).filter((r) => r.bucket === "vault" && r.method === "PUT").map((r) => r.key);
  ok(j2.ok === true && puts.join() === bk.VAULT_STATUS_KEY && store.vault.get(k).equals(held), `a night the vault holds is not written again (puts: ${puts.join(", ")})`);
  store.src.set(k, held); // the night as the backup wrote it
}

// A night whose object does not match its manifest is not copied.
const plantNight = (d, { tamper = false } = {}) => {
  const key = bk.parseEncKey(KEY_HEX);
  const obj = bk.encryptBackupBuffer(gzipSync(Buffer.from(`night ${d}`)), key);
  const okey = `backups/${d}/notes.json.gz.enc`;
  const sha = createHash("sha256").update(obj).digest("hex");
  // Tampered: one byte changed, the size kept, so only the digest can tell.
  const changed = Buffer.from(obj); changed[changed.length - 1] ^= 1;
  store.src.set(okey, tamper ? changed : obj);
  const man = { format: bk.MANIFEST_FORMAT, day: d, at: new Date().toISOString(), encrypted: true, objects: [{ key: okey, bytes: obj.length, sha256: sha }] };
  store.src.set(bk.manifestKey(d, true), bk.encryptBackupBuffer(gzipSync(Buffer.from(JSON.stringify(man))), key));
  return okey;
};
const dayAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
{
  const bad = dayAgo(1);
  const okey = plantNight(bad, { tamper: true });
  const j3 = await vj.runVaultJob({ env: jobEnv, drill: "skip", log: () => {} });
  ok(j3.ok === false && j3.status.copyErrors === 1 && !store.vault.has(bk.manifestKey(bad, true)), `a night whose object does not match its digest is not copied and no manifest lands (copyErrors ${j3.status.copyErrors})`);
  plantNight(bad); // the control: the same night, intact
  const j4 = await vj.runVaultJob({ env: jobEnv, drill: "skip", log: () => {} });
  ok(j4.ok === true && store.vault.has(bk.manifestKey(bad, true)) && store.vault.has(okey), "...the same night intact is copied on the next run");
}
// Newest first, at most the per-run cap, only nights inside the copy window.
{
  for (const n of [2, 3, 20]) plantNight(dayAgo(n));
  for (const d of [day, dayAgo(1)]) store.vault.delete(bk.manifestKey(d, true)); // as if the vault held neither yet
  const j5 = await vj.runVaultJob({ env: { ...jobEnv, BACKUP_VAULT_MAX_DAYS_PER_RUN: "2" }, drill: "skip", log: () => {} });
  ok(j5.status.copied.join() === [day, dayAgo(1)].join(), `newest first, at most the cap (${j5.status.copied.join(", ")})`);
  const j6 = await vj.runVaultJob({ env: jobEnv, drill: "skip", log: () => {} });
  ok(j6.status.copied.join() === dayAgo(2) && vj.COPY_WINDOW_DAYS === 2, `the rest on the next run (${j6.status.copied.join(", ")})`);
  ok(!store.vault.has(bk.manifestKey(dayAgo(3), true)) && !store.vault.has(bk.manifestKey(dayAgo(20), true)), "a night older than the copy window is never copied, so no vault copy outlives the published period");
}
// A night dated after today is never copied, and never read as the newest
// night: whoever can write the backup bucket cannot plant one that the drill
// and the server's word would take for the latest backup.
{
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  for (const d of [tomorrow, "2099-12-31"]) plantNight(d);
  store.vault.delete(bk.manifestKey(day, true)); // the control: today's night, due again
  const logs = [];
  const j7 = await vj.runVaultJob({ env: jobEnv, drill: "skip", log: (m) => logs.push(m) });
  ok(j7.status.copied.join() === day && !store.vault.has(bk.manifestKey(tomorrow, true)) && !store.vault.has(bk.manifestKey("2099-12-31", true)), `a night dated after today is not copied; today's night is (copied ${j7.status.copied.join(", ")})`);
  ok(j7.status.newestDay === day, `the newest night reported is today's (${j7.status.newestDay})`);
  // Planted straight into the vault (a vault written before this rule): still not the newest.
  store.vault.set(bk.manifestKey("2099-12-31", true), store.src.get(bk.manifestKey("2099-12-31", true)));
  const j8 = await vj.runVaultJob({ env: jobEnv, drill: "skip", log: (m) => logs.push(m) });
  ok(j8.status.newestDay === day && logs.some((l) => /1 night\(s\) in the vault dated after today are ignored/.test(l)), `a future night the vault holds is ignored as the newest, and logged (${j8.status.newestDay})`);
  ok(vj.newestNightUpTo(new Map([[day, "m"], ["2099-12-31", "m"]])) === day && vj.newestNightUpTo(new Map([["2099-12-31", "m"]])) === null, "newestNightUpTo takes the newest night up to today, and none when every night is later");
  ok(j8.status.oldestDay === dayAgo(2), `the status names the oldest night the vault holds (${j8.status.oldestDay})`);
  store.vault.delete(bk.manifestKey("2099-12-31", true));
  for (const d of [tomorrow, "2099-12-31"]) { store.src.delete(bk.manifestKey(d, true)); store.src.delete(`backups/${d}/notes.json.gz.enc`); }
}

// --- manifests and schema objects the job refuses ---------------------------
{
  const key = bk.parseEncKey(KEY_HEX);
  const mk = (objects, d = "2026-12-01") => bk.encryptBackupBuffer(gzipSync(Buffer.from(JSON.stringify({ format: bk.MANIFEST_FORMAT, day: d, objects }))), key);
  const good = { key: "backups/2026-12-01/state/sales.ndjson.gz.enc", bytes: 10, sha256: "a".repeat(64), rows: 3 };
  const refused = (objects, d) => { try { vj.checkedManifest(mk(objects, d), "backups/2026-12-01/_manifest.json.gz.enc", key); return false; } catch { return true; } };
  ok(!refused([good]), "a manifest of keys inside its night is read (control)");
  ok(refused([{ ...good, key: "backups/2026-11-30/state/sales.ndjson.gz.enc" }]), "a key in another night is refused");
  ok(refused([{ ...good, key: "status/latest.json" }]) && refused([{ ...good, key: "backups/2026-12-01/../x" }]), "a key outside backups/ or with a parent step is refused");
  ok(refused([good], "2026-12-02"), "a manifest naming another day is refused");
  ok(refused([{ ...good, sha256: "nope" }]) && refused([{ ...good, rows: -1 }]), "an entry without a digest, or with a bad row count, is refused");
  // With a key set, a plain night is refused: a writer of the backup bucket
  // without the key cannot stand one in for the encrypted night.
  const plainMk = (objects) => gzipSync(Buffer.from(JSON.stringify({ format: bk.MANIFEST_FORMAT, day: "2026-12-01", objects })));
  const read = (buf, mkey, k) => { try { vj.checkedManifest(buf, mkey, k); return true; } catch { return false; } };
  const plainGood = { ...good, key: "backups/2026-12-01/state/sales.ndjson.gz" };
  ok(!read(plainMk([plainGood]), "backups/2026-12-01/_manifest.json.gz", key) && !read(plainMk([]), "backups/2026-12-01/_manifest.json.gz", key), "with a key set, an unencrypted manifest is refused, an empty one too");
  ok(read(plainMk([plainGood]), "backups/2026-12-01/_manifest.json.gz", null), "...the same manifest is read on a backup that has no key (control)");
  ok(!read(mk([plainGood]), "backups/2026-12-01/_manifest.json.gz.enc", key) && read(mk([good]), "backups/2026-12-01/_manifest.json.gz.enc", key), "with a key set, an encrypted manifest listing an unencrypted object is refused; one listing only encrypted objects is read (control)");
  const table = { name: "sales", create: "CREATE TABLE IF NOT EXISTS {{schema}}.sales (\n  \"id\" BIGSERIAL NOT NULL,\n  \"tx\" text NOT NULL DEFAULT ''::text,\n  CONSTRAINT \"sales_pkey\" PRIMARY KEY (id)\n)", indexes: ["CREATE INDEX IF NOT EXISTS sales_at_idx ON {{schema}}.sales USING btree (at)", "CREATE UNIQUE INDEX IF NOT EXISTS sales_tx ON ONLY {{schema}}.sales USING btree (tx)"] };
  const screened = (t) => { try { vj.screenSchemaDoc({ format: "a402-state-schema-v1", tables: [t] }); return true; } catch { return false; } };
  ok(screened(table), "a schema object of CREATE TABLE and CREATE INDEX statements on the drill schema passes (control)");
  ok(!screened({ ...table, create: `${table.create}; COPY x TO PROGRAM 'sh'` }), "a second statement after a semicolon is refused");
  ok(!screened({ ...table, create: "CREATE TABLE IF NOT EXISTS {{schema}}.sales (a) AS SELECT pg_sleep(9)" }) && !screened({ ...table, create: "CREATE TABLE IF NOT EXISTS {{schema}}.sales (\"a)\") AS SELECT (1)" }), "a CREATE TABLE that runs a query is refused");
  ok(screened({ ...table, create: "CREATE TABLE IF NOT EXISTS {{schema}}.sales (\n  \"a\" text DEFAULT ')('::text\n)" }), "control: a parenthesis inside a default's text is read as text");
  const { isSchemaFile } = await import("./state-restore.js");
  ok(["_schema.json.gz.enc", "_schema.ndjson.gz.enc", "state-_schema.json.gz", "_schema"].every(isSchemaFile) && !isSchemaFile("sales.ndjson.gz") && /isSchemaFile\(m\[1\]\)/.test(readFileSync(join(ROOT, "scripts/backup-vault.js"), "utf8")), "the drill screens the object the restore reads as the schema, whatever its name");
  ok(!screened({ ...table, create: "CREATE FUNCTION f() RETURNS int AS 'select 1' LANGUAGE sql" }), "a statement other than CREATE TABLE is refused");
  ok(!screened({ ...table, create: table.create.replace("{{schema}}", "public") }), "a table outside the drill schema is refused");
  ok(!screened({ ...table, indexes: ["CREATE INDEX IF NOT EXISTS i ON public.sales (x)"] }), "an index outside the drill schema is refused");
}

// --- the server's reading of the vault -------------------------------------
{
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const putStatus = (o) => store.vault.set(bk.VAULT_STATUS_KEY, Buffer.from(JSON.stringify({ format: bk.VAULT_STATUS_FORMAT, at: new Date(now).toISOString(), newestDay: today, copied: [], copyErrors: 0, drill: { at: new Date(now).toISOString(), day: today, result: "ok" }, lastDrillPassAt: new Date(now - 86_400_000).toISOString(), ...o })));
  const word = async (o, { at = now } = {}) => {
    if (o === null) store.vault.delete(bk.VAULT_STATUS_KEY); else putStatus(o);
    await bk.readVaultStatus({ now: at, force: true });
    return bk.backupAlarmStatus(at);
  };
  ok(bk.backupAlarmStatus() === "ok" && bk.vaultWords().copy === "off" && bk.vaultWords().configured === false, "no vault configured, outside production: the word is ok and the vault reads off, not configured");
  // A boot whose backup is expected (production with a state database) is held
  // to a vault: with none, the nightly run alone is not proof of a restore.
  {
    const VARS = ["NODE_ENV", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_ENVIRONMENT", "FREE_MODE", "STATE_DATABASE_URL"];
    const prev = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
    const restore = () => { for (const k of VARS) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } };
    for (const k of VARS) delete process.env[k];
    Object.assign(process.env, { NODE_ENV: "production", STATE_DATABASE_URL: "postgres://u:p@127.0.0.1:1/none" });
    const keyWas = process.env.BACKUP_ENCRYPTION_KEY;
    ok(bk.backupAlarmStatus() === "unproven" && bk.backupGatewayStatus().status === "unproven", `no vault configured in production with a state database: the public word is unproven, never ok (${bk.backupAlarmStatus()})`);
    const full = bk.backupGatewayStatus({ full: true });
    ok(full.vault.configured === false && full.vault.copy === "off" && Object.keys(bk.backupGatewayStatus()).join() === "status", "...the operator view says the vault is not configured; the public view stays one word");
    ok(typeof full.lastSuccess === "string" && Number.isFinite(Date.parse(full.lastSuccess)) && Number.isInteger(full.lastRunBytes) && full.lastRunBytes > 0 && Number.isInteger(full.storedBytes), `...and when the last backup ran and its size (${full.lastSuccess}, ${full.lastRunBytes} bytes sent, ${full.storedBytes} stored)`);
    process.env.FREE_MODE = "true";
    ok(bk.backupAlarmStatus() === "ok", "...a FREE_MODE boot is not held to a vault");
    delete process.env.FREE_MODE; delete process.env.STATE_DATABASE_URL;
    ok(bk.backupAlarmStatus() !== "unproven", `...nor a production boot with no state database (${bk.backupAlarmStatus()})`);
    restore();
    if (keyWas === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    ok(bk.backupAlarmStatus() === "ok", "...and outside production the word is ok again (control)");
  }
  Object.assign(process.env, bucketEnv("BACKUP_VAULT_S3", "vault", "vault-ro"));
  bk.resetVaultReading(now);
  ok(bk.backupAlarmStatus(now) === "ok" && bk.vaultWords(now).copy === "unread", "a vault not read yet inside the grace pages nothing");
  ok(await word({}) === "ok", `a current copy with a passing drill reads ok (the live control) (${JSON.stringify(bk.vaultWords(now))})`);
  {
    const w = bk.backupGatewayStatus({ full: true, now }).vault;
    ok(w.configured === true && w.lastDrill?.result === "ok" && w.lastDrill.day === today && w.lastDrill.at === new Date(now).toISOString(), `the operator view names the last restore drill: its date, its night and its result (${JSON.stringify(w.lastDrill)})`);
    const VARS = ["NODE_ENV", "STATE_DATABASE_URL", "FREE_MODE"];
    const prev = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
    delete process.env.FREE_MODE;
    Object.assign(process.env, { NODE_ENV: "production", STATE_DATABASE_URL: "postgres://u:p@127.0.0.1:1/none" });
    ok(bk.backupAlarmStatus(now) === "ok", `in production with a state database, a configured vault with a current copy and drill reads ok (${bk.backupAlarmStatus(now)})`);
    for (const k of VARS) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  }
  ok(bk.vaultWords(now).credential === "read-only" && requests.some((r) => r.keyId === "vault-ro" && r.method === "PUT" && r.key === bk.WRITE_PROBE_KEY), "the server's vault credential is probed with one write of its own sentinel, refused: read-only");
  ok(!requests.some((r) => r.keyId === "vault-ro" && r.method === "DELETE"), "the server sends the vault no DELETE");
  ok(await word({ drill: { at: new Date(now).toISOString(), day: today, result: "failed" } }) === "unproven" && bk.vaultWords(now).drill === "failed", "the last drill failed: unproven (drill failed)");
  ok(await word({ lastDrillPassAt: new Date(now - 40 * 86_400_000).toISOString() }) === "unproven" && bk.vaultWords(now).drill === "overdue", "no passing drill in 35 days: unproven (drill overdue)");
  ok(await word({ lastDrillPassAt: new Date(now - 30 * 86_400_000).toISOString() }) === "ok", "...30 days since the last pass is still ok");
  ok(await word({ at: new Date(now - 60 * 3600_000).toISOString() }) === "unproven" && bk.vaultWords(now).copy === "stale", "the job has not written in 50 h: unproven (copy stale)");
  ok(await word({ newestDay: dayAgo(3) }) === "unproven" && bk.vaultWords(now).copy === "stale", "the newest night held is three days old: unproven (copy stale)");
  const tomorrow = new Date(now + 86_400_000).toISOString().slice(0, 10);
  ok(await word({ newestDay: tomorrow }) === "unproven" && bk.vaultWords(now).copy === "stale", "a newest night dated after today: unproven (copy stale)");
  ok(await word({ newestDay: "2099-12-31" }) === "unproven" && bk.vaultWords(now).copy === "stale", "...a night planted far ahead too");
  ok(await word({ newestDay: today }) === "ok", "...and today's night reads ok (control)");
  // The vault's own lifecycle rule: its oldest night held past the period pages.
  ok(await word({ oldestDay: dayAgo(20) }) === "not-expiring" && bk.vaultWords(now).retention === "not-expiring", "the vault still holds a night 20 days old: not-expiring (its lifecycle rule is missing)");
  ok(await word({ oldestDay: dayAgo(bk.backupKeepDays()) }) === "ok" && bk.vaultWords(now).retention === "expiring", `a vault whose oldest night is ${bk.backupKeepDays()} days old reads ok (control: inside the rule's slack)`);
  ok(await word({}) === "ok" && !("retention" in bk.vaultWords(now)), "a status naming no oldest night reads no vault retention and pages nothing (an earlier job's status)");
  ok(await word(null) === "unproven" && bk.vaultWords(now).copy === "missing", "no status object: unproven (missing)");
  ok(await word({}) === "ok", "...and ok again once it is written");
  // The credential on the server can write: the vault is not protected from it.
  process.env.BACKUP_VAULT_S3_KEY_ID = "vault-rw";
  bk.resetVaultReading(now);
  ok(await word({}) === "unproven" && bk.vaultWords(now).copy === "writable" && bk.vaultWords(now).credential === "writable", "a server vault credential that can write: unproven (writable)");
  store.vault.delete(bk.WRITE_PROBE_KEY);
  process.env.BACKUP_VAULT_S3_KEY_ID = "vault-ro";
  // Unreachable: a vault the server cannot read pages only after the grace.
  process.env.BACKUP_VAULT_S3_ENDPOINT = "http://127.0.0.1:1";
  bk.resetVaultReading(now);
  await bk.readVaultStatus({ now, force: true });
  ok(bk.backupAlarmStatus(now) === "ok" && bk.vaultWords(now).copy === "unread", "an unreadable vault inside the grace pages nothing");
  ok(bk.backupAlarmStatus(now + 7 * 3600_000) === "unproven" && bk.vaultWords(now + 7 * 3600_000).copy === "unreachable", "...and reads unproven once six hours pass without a reading");
  process.env.BACKUP_VAULT_S3_ENDPOINT = EP;
  const g = bk.backupGatewayStatus({ full: true });
  ok(Object.keys(bk.backupGatewayStatus()).join() === "status" && g.vault && !("status" in g.vault), "the vault words are operator detail, under keys that are not the public word");
  ok(bk.parseVaultStatus("{") === null && bk.parseVaultStatus(JSON.stringify({ format: "other" })) === null, "a status object that does not parse, or of another format, is not read");
}

// --- the vault image carries what the job imports ---------------------------
{
  const dockerfile = readFileSync(join(ROOT, "services/backup-vault/Dockerfile"), "utf8");
  const pkg = JSON.parse(readFileSync(join(ROOT, "services/backup-vault/package.json"), "utf8"));
  const seen = new Set(), ext = new Set();
  const walk = (f) => {
    if (seen.has(f)) return; seen.add(f);
    for (const m of readFileSync(f, "utf8").matchAll(/(?:import|export)[^'"]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)) {
      const p = m[1] || m[2];
      if (p.startsWith(".")) walk(resolve(dirname(f), p)); else if (!p.startsWith("node:")) ext.add(p.split("/").slice(0, p.startsWith("@") ? 2 : 1).join("/"));
    }
  };
  walk(join(ROOT, "scripts/backup-vault.js"));
  const files = [...seen].map((f) => f.slice(ROOT.length));
  ok(/^COPY src\/ \.\/src\/$/m.test(dockerfile) && files.filter((f) => f.startsWith("scripts/")).every((f) => dockerfile.includes(f)), `the image copies src/ and every script the job imports (${files.filter((f) => f.startsWith("scripts/")).join(", ")})`);
  // better-sqlite3 is imported only by the volume-file staging, which the job never reaches.
  const missing = [...ext].filter((d) => d !== "better-sqlite3" && !pkg.dependencies?.[d]);
  ok(missing.length === 0 && ext.has("pg"), `the image's package lists every package the job imports (${[...ext].join(", ")}${missing.length ? `; missing ${missing.join(", ")}` : ""})`);
  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  ok(pkg.dependencies.pg === rootPkg.dependencies.pg, `...at the server's own pg version (${pkg.dependencies.pg})`);
  ok(/^USER node$/m.test(dockerfile) && /postgresql/.test(dockerfile) && /CMD \["node", "scripts\/backup-vault\.js"\]/.test(dockerfile), "the image runs the job as the node user, with Postgres server binaries for the drill");
  ok(!/BACKUP_S3_|SECRET|KEY_ID/.test(dockerfile), "the image names no credential");
}

{
  // a key that is set and is not one stops the job before it copies or drills
  let e = null; try { vj.vaultJobConfig({ BACKUP_ENCRYPTION_KEY: "not-a-key" }); } catch (x) { e = x; }
  ok(/BACKUP_ENCRYPTION_KEY is set but/.test(e?.message || ""), "a malformed encryption key refuses the run");
  ok(vj.vaultJobConfig({}).encKey === null && vj.vaultJobConfig({ BACKUP_ENCRYPTION_KEY: KEY_HEX }).encKey?.length === 32, "control: no key and a real key are read as they were");
}

stub.close();
rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
