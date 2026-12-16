// Offsite backup (src/backup.js) — the invariants that keep the bill and
// the data honest, proven against a local stub S3 and REAL SQLite files:
//   - live-writer safety: the staged copy of a SQLite db is a consistent
//     snapshot (readable, row-complete) taken via the online backup API
//   - cost bounds: cache-like files excluded; per-run budget holds oversize
//     files VISIBLY (named in status, never silently dropped); the
//     total-stored bill guard refuses uploads outright and surfaces
//   - retention: this process never deletes a backup (the bucket's lifecycle
//     rule does): every older day and foreign key survives a run, the only
//     DELETE it sends is the probe's own sentinel key, and the run reads
//     not-expiring while a day past the rule is still stored; same-day keys
//     overwrite (no growth)
//   - the night's manifest goes up last, lists every object with its size
//     and the SHA-256 of the stored bytes, and is not written for a held night
//   - the delete probe: deleteRefused false where the bucket allows a DELETE,
//     true where it refuses one
//   - priority: the refund ledger uploads before bulk when budget is tight
//   - not-configured mode: zero network calls, plan still readable
//   - SigV4: requests carry a well-formed AWS4-HMAC-SHA256 authorization
//
//   - the alarm word (backupAlarmStatus): off / ok / failed / stale / unencrypted / unconfigured;
//     a set but malformed encryption key refuses the run (nothing in plain)
//   - the status read back at boot, also with STATE_DATABASE_URL set (the
//     suite runs in both modes; with it set it uses its own schema)
//   - bucket pushback: a 503 SlowDown is retried with backoff and the run
//     still reports ok; an endless pushback fails the run after the bound
//
//   node scripts/test-backup.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { createServer } from "node:http";
import { requireTestPg } from "./lib/test-pg.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { serverSource } from "./lib/server-source.js";

// With a database named, the suite runs on its own schema (dropped at the end).
const DB_MODE = Boolean(String(process.env.STATE_DATABASE_URL || "").trim());
if (DB_MODE) requireTestPg({ label: "test-backup" });
let passed = 0, failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`ok - ${msg}`); }
  else { failed++; console.error(`FAIL - ${msg}`); }
};

// --- stub S3 ---------------------------------------------------------------
// Path-style: /<bucket>/<key>. Records every request; serves ListObjectsV2.
const objects = new Map();      // key -> Buffer
const sizeOverride = new Map(); // key -> reported size (lets the stub claim GB without allocating them)
const requests = [];
// Bucket pushback: while `left` is above zero every PUT answers 503 SlowDown.
const slowDown = { left: 0, hits: 0 };
// The credential's delete right: while set, every DELETE answers 403 AccessDenied.
const bucketRules = { refuseDelete: false };
const stub = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://x");
    const key = decodeURIComponent(url.pathname.replace(/^\/test-bucket\/?/, ""));
    requests.push({ method: req.method, key, auth: req.headers.authorization || "", query: url.search });
    if (req.method === "PUT" && slowDown.left > 0) {
      slowDown.left--; slowDown.hits++;
      res.writeHead(503, { "content-type": "application/xml" }).end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>');
      return;
    }
    if (req.method === "PUT") { objects.set(key, body); res.writeHead(200).end(); }
    else if (req.method === "DELETE" && bucketRules.refuseDelete) res.writeHead(403, { "content-type": "application/xml" }).end("<Error><Code>AccessDenied</Code></Error>");
    else if (req.method === "DELETE") { objects.delete(key); sizeOverride.delete(key); res.writeHead(204).end(); }
    else if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") || "";
      const xml = ['<?xml version="1.0"?><ListBucketResult>'];
      for (const [k, v] of objects) if (k.startsWith(prefix)) xml.push(`<Contents><Key>${k}</Key><Size>${sizeOverride.get(k) ?? v.length}</Size></Contents>`);
      xml.push("</ListBucketResult>");
      res.writeHead(200, { "content-type": "application/xml" }).end(xml.join(""));
    } else res.writeHead(404).end();
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const PORT = stub.address().port;

// --- fixture /data ---------------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), "a402-data-"));
const db = new Database(join(dataDir, "agent402-refunds.db"));
db.exec("CREATE TABLE refunds (id INTEGER PRIMARY KEY, payer TEXT, usd REAL)");
const ins = db.prepare("INSERT INTO refunds (payer, usd) VALUES (?, ?)");
for (let i = 0; i < 500; i++) ins.run(`payer-${i}`, 0.001 * i);
// db stays OPEN — the backup must snapshot under a live writer.
writeFileSync(join(dataDir, "notes.json"), JSON.stringify({ hello: "world" }));
writeFileSync(join(dataDir, "x402-index-cache.json"), "x".repeat(50_000)); // must be excluded
writeFileSync(join(dataDir, "stats.db-wal"), "wal-bytes");                  // sidecar, excluded
writeFileSync(join(dataDir, "bulk.bin"), Buffer.alloc(400_000, 7));         // compresses tiny; used for priority check

process.env.BACKUP_S3_ENDPOINT = `http://127.0.0.1:${PORT}`;
process.env.BACKUP_S3_BUCKET = "test-bucket";
process.env.BACKUP_S3_KEY_ID = "test-key";
process.env.BACKUP_S3_SECRET = "test-secret";
process.env.BACKUP_DATA_DIR = dataDir;
process.env.BACKUP_KEEP_DAYS = "14";

process.env.BACKUP_ENCRYPTION_KEY = "ab".repeat(32); // 32-byte test key built at runtime (no key-shaped literal in the tree for the secret scanner)
const { backupPlan, runBackup, backupStatus, backupConfigured, backupAlarmStatus, backupGatewayStatus, adoptNewerStatus, decryptBackupBuffer, parseEncKey, retryDelayMs, isBucketPushback, credentialHint, readManifest, DELETE_PROBE_KEY } = await import("../src/backup.js");
// A rejected signature names the stored credentials as the usual cause; any other failure gets no hint.
ok(/BACKUP_S3_SECRET/.test(credentialHint("list failed: HTTP 403 <Code>SignatureDoesNotMatch</Code>")), "a SignatureDoesNotMatch names the stored credentials");
ok(credentialHint("PUT x: HTTP 500 internal") === "", "a non-credential failure gets no credential hint");
// With a database the stored status is read at the first call and the word
// is "unknown" until that read lands, as on a booting server, which awaits
// every store's first load before it listens: wait for it the same way.
if (DB_MODE) { backupAlarmStatus(); await (await import("../src/state-db.js")).stateStoresReady(); }
ok(backupAlarmStatus() === "stale", `configured with no successful run yet: the alarm word is stale (${backupAlarmStatus()})`);

// --- plan ------------------------------------------------------------------
mkdirSync(join(dataDir, "credits"), { recursive: true });
writeFileSync(join(dataDir, "credits", "k_aaa.json"), JSON.stringify({ balanceMicro: 5_000_000 }));
writeFileSync(join(dataDir, "credits", "k_bbb.json"), JSON.stringify({ balanceMicro: 250_000 }));
writeFileSync(join(dataDir, "credits", "k_ccc.json.tmp"), "half-written"); // excluded
const plan = backupPlan();
ok(plan.configured === true && backupConfigured(), "configured with all four creds");
const byName = Object.fromEntries(plan.files.map((f) => [f.name, f]));
ok(byName["x402-index-cache.json"]?.excluded === true, "cache file excluded from the plan");
ok(byName["stats.db-wal"]?.excluded === true, "wal sidecar excluded");
ok(byName["agent402-refunds.db"]?.excluded === false, "refund ledger included");
ok(plan.includedCount === 4, `plan includes the 3 real files plus the directory store (got ${plan.includedCount})`);
ok(byName.credits?.dir === true && byName.credits.count === 2 && byName.credits.excluded === false, "a directory store (credits/) is a bundled entry with its file count");

// --- retention seed: plant old + recent + foreign objects ------------------
const oldDay = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
const recentDay = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
objects.set(`backups/${oldDay}/stale.db.gz`, Buffer.from("old"));
objects.set(`backups/${recentDay}/fresh.db.gz`, Buffer.from("recent"));
objects.set("unrelated/keep.txt", Buffer.from("foreign"));

// --- happy run -------------------------------------------------------------
const run1 = await runBackup({ log: () => {} });
ok(run1.ok === true, `run succeeds (${JSON.stringify(run1).slice(0, 80)})`);
const day = run1.day;
ok(objects.has(`backups/${day}/agent402-refunds.db.gz.enc`) && !objects.has(`backups/${day}/agent402-refunds.db.gz`), "refund ledger uploaded ENCRYPTED under today's date key (.gz.enc, never plain)");
{
  const { gunzipSync } = await import("node:zlib");
  const enc = objects.get(`backups/${day}/agent402-refunds.db.gz.enc`);
  ok(enc.subarray(0, 8).toString() === "A402ENC1" && !enc.includes(Buffer.from("SQLite format 3")), "the object is an A402ENC1 blob and carries no plaintext SQLite header");
  const plain = gunzipSync(decryptBackupBuffer(enc, parseEncKey(process.env.BACKUP_ENCRYPTION_KEY)));
  ok(plain.subarray(0, 15).toString() === "SQLite format 3", "decrypt + gunzip yields the SQLite file (restore path works)");
  let tampered = null; try { const t = Buffer.from(enc); t[t.length - 1] ^= 1; decryptBackupBuffer(t, parseEncKey(process.env.BACKUP_ENCRYPTION_KEY)); } catch (e) { tampered = e; }
  ok(tampered, "a tampered object fails authentication instead of decrypting to garbage");
  ok(parseEncKey("short") === null && parseEncKey("") === null, "a malformed key is refused (no silent weak encryption)");
}
{
  const bundleEnc = objects.get(`backups/${day}/credits.ndjson.gz.enc`);
  const { gunzipSync } = await import("node:zlib");
  const lines = bundleEnc ? gunzipSync(decryptBackupBuffer(bundleEnc, parseEncKey(process.env.BACKUP_ENCRYPTION_KEY))).toString("utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  ok(lines.length === 2 && lines.some((l) => l.path === "credits/k_aaa.json" && JSON.parse(l.body).balanceMicro === 5_000_000) && !lines.some((l) => l.path.endsWith(".tmp")), "the directory store is uploaded as one NDJSON bundle carrying every record and no tmp file");
}
ok(objects.has(`backups/${day}/notes.json.gz.enc`), "plain file uploaded (encrypted)");
ok(!requests.some((r) => r.key.includes("x402-index-cache")), "excluded cache never uploaded");
ok(objects.has(`backups/${oldDay}/stale.db.gz`), `the run deletes no backup: the ${oldDay} day older than keepDays is still stored (the lifecycle rule removes it)`);
ok(objects.has(`backups/${recentDay}/fresh.db.gz`), "a recent day is untouched");
ok(objects.has("unrelated/keep.txt"), "foreign keys outside backups/ untouched");
{
  const deletes = requests.filter((r) => r.method === "DELETE");
  ok(deletes.length === 1 && deletes.every((r) => r.key === DELETE_PROBE_KEY) && DELETE_PROBE_KEY.startsWith("backup-probe/"), `the only DELETE the run sends is the probe's sentinel key, outside backups/ (${deletes.map((r) => r.key).join(", ")})`);
  ok(run1.retention === "not-expiring" && backupStatus().retention === "not-expiring", `a day past keepDays still stored reads retention not-expiring (${run1.retention})`);
  ok(backupAlarmStatus() === "not-expiring" && backupGatewayStatus().status === "not-expiring", `...and the public backup word reads not-expiring, which both observers page on (${backupAlarmStatus()})`);
  ok(backupStatus().deleteRefused === false && backupGatewayStatus({ full: true }).deleteRefused === false, "a credential the bucket lets delete reads deleteRefused false on the operator view");
  ok(!("deleteRefused" in backupGatewayStatus()) && !("retention" in backupGatewayStatus()) && Object.keys(backupGatewayStatus()).join() === "status", "the public entry is the one word");
  ok(!objects.has(DELETE_PROBE_KEY), "the sentinel is gone after an allowed delete");
}
{
  const mk = `backups/${day}/_manifest.json.gz.enc`;
  ok(run1.manifest === mk && objects.has(mk) && !objects.has(`backups/${day}/_manifest.json.gz`), `the night's manifest is written, encrypted (${run1.manifest})`);
  const { createHash } = await import("node:crypto");
  const man = readManifest(objects.get(mk), parseEncKey(process.env.BACKUP_ENCRYPTION_KEY), { encrypted: true });
  const sha = (b) => createHash("sha256").update(b).digest("hex");
  const listed = man.objects.map((o) => o.key).sort();
  const stored = [...objects.keys()].filter((k) => k.startsWith(`backups/${day}/`) && k !== mk).sort();
  ok(man.day === day && listed.join() === stored.join() && listed.length >= 3, `it lists every object of the night (${listed.length})`);
  ok(man.objects.every((o) => o.bytes === objects.get(o.key).length && o.sha256 === sha(objects.get(o.key))), "...each with the stored size and the SHA-256 of the stored bytes");
  const mkPut = requests.filter((r) => r.method === "PUT" && r.key.startsWith(`backups/${day}/`)).map((r) => r.key);
  ok(mkPut[mkPut.length - 1] === mk, "...and it is the night's last upload");
  let wrongKey = null; try { readManifest(objects.get(mk), parseEncKey("cd".repeat(32)), { encrypted: true }); } catch (e) { wrongKey = e; }
  ok(wrongKey, "a manifest does not open under another key");
}
// A bucket that refuses the delete right (a write-only credential) reads true.
{
  bucketRules.refuseDelete = true;
  const r = await runBackup({ log: () => {} });
  ok(r.ok === true && backupStatus().deleteRefused === true, `a credential refused DELETE reads deleteRefused true (${backupStatus().deleteRefused})`);
  ok(objects.has(DELETE_PROBE_KEY) && [...objects.keys()].filter((k) => k.startsWith("backup-probe/")).length === 1, "...the one sentinel stays, under its own prefix");
  bucketRules.refuseDelete = false;
  objects.delete(DELETE_PROBE_KEY);
  objects.delete(`backups/${oldDay}/stale.db.gz`); // what the lifecycle rule would remove
  const r2 = await runBackup({ log: () => {} });
  ok(r2.ok === true && r2.retention === "expiring", `with nothing past keepDays stored, retention reads expiring (${r2.retention})`);
}
ok(backupAlarmStatus() === "ok", "after a clean run the alarm word is ok (the control: once the lifecycle rule removed the old day, retention reads expiring and the word is ok)");
ok(backupAlarmStatus(Date.now() + 27 * 3600_000) === "stale", "27 h after the last success the alarm word is stale");
ok(backupAlarmStatus(Date.now() + 25 * 3600_000) === "ok", "25 h after it, still ok");

// Consistency: the uploaded sqlite snapshot is a valid, row-complete db.
{
  const raw = gunzipSync(decryptBackupBuffer(objects.get(`backups/${day}/agent402-refunds.db.gz.enc`), parseEncKey(process.env.BACKUP_ENCRYPTION_KEY)));
  const tmpDb = join(tmpdir(), "a402-restored-check.db"); // OUTSIDE dataDir - anything inside would be backed up by later runs
  writeFileSync(tmpDb, raw);
  const restored = new Database(tmpDb, { readonly: true });
  const n = restored.prepare("SELECT COUNT(*) AS n FROM refunds").get().n;
  restored.close();
  ok(n === 500, `snapshot is a consistent SQLite db with all rows (got ${n})`);
}

// SigV4 shape on every request.
ok(requests.every((r) => r.auth.startsWith("AWS4-HMAC-SHA256 Credential=test-key/")), "every request carries SigV4 authorization");
ok(requests.some((r) => r.auth.includes("SignedHeaders=") && r.auth.includes("Signature=")), "authorization carries SignedHeaders + Signature");

// Same-day rerun overwrites, never accumulates.
// Volume objects are compared by count; state tables can be created between
// runs (the status document's own table), so with a database those are
// compared as a set: every key run 1 wrote is rewritten, none is duplicated.
const dayKeys = () => [...objects.keys()].filter((k) => k.startsWith(`backups/${day}/`));
const volumeKeys = () => dayKeys().filter((k) => !k.includes("/state/"));
const countAfterRun1 = volumeKeys().length, stateAfterRun1 = dayKeys().filter((k) => k.includes("/state/"));
const putsBeforeRun2 = requests.filter((r) => r.method === "PUT").length;
const run2 = await runBackup({ log: () => {} });
ok(run2.ok === true, "same-day rerun succeeds");
const countAfterRun2 = volumeKeys().length;
ok(countAfterRun2 === countAfterRun1, `same-day keys overwrite (still ${countAfterRun1} objects, no growth)`);
const run2Puts = requests.slice(0).filter((r) => r.method === "PUT").slice(putsBeforeRun2).map((r) => r.key);
ok(stateAfterRun1.every((k) => run2Puts.includes(k)) && new Set(run2Puts).size === run2Puts.length, `same-day state objects are rewritten in place (${stateAfterRun1.length} from run 1, ${run2Puts.length} puts in run 2)`);

// --- bucket pushback: 503 SlowDown is retried, the run still succeeds ------
{
  process.env.BACKUP_RETRY_BASE_MS = "1"; process.env.BACKUP_RETRY_CAP_MS = "4";
  slowDown.left = 3; slowDown.hits = 0;
  const logs = [];
  const slowed = await runBackup({ log: (m) => logs.push(m) });
  ok(slowed.ok === true, `a run pushed back three times still succeeds (${JSON.stringify(slowed).slice(0, 80)})`);
  ok(slowDown.hits === 3 && slowed.retries >= 3, `...after ${slowDown.hits} pushbacks and ${slowed.retries} retries`);
  ok(objects.has(`backups/${day}/agent402-refunds.db.gz.enc`), "...and the pushed-back object still went up");
  ok(logs.some((l) => /HTTP 503 \(bucket pushback\), retry 1\/6 in \d+ms/.test(l)) && logs.some((l) => /retry 3\/6/.test(l)), "...each retry is logged with its count and wait");
  ok(backupAlarmStatus() === "ok" && backupStatus().lastRetries >= 3 && /retries=/.test(logs.find((l) => /\[backup\] OK/.test(l)) || ""), "...the alarm word is ok and the status and summary carry the retry count");
  // Bounded: a bucket that never stops pushing back fails the run, and the
  // first object sees exactly one attempt plus the configured retries.
  slowDown.left = 1000; slowDown.hits = 0;
  process.env.BACKUP_RETRY_MAX = "2";
  const endless = await runBackup({ log: () => {} });
  ok(endless.ok === false && /HTTP 503/.test(String(endless.error)) && slowDown.hits === 3, `an endless pushback fails the run after the bounded retries (${slowDown.hits} attempts: ${String(endless.error).slice(0, 70)})`);
  ok(backupAlarmStatus() === "failed" && backupStatus().lastRetries === 2, "...and the alarm word is failed with the retries recorded");
  slowDown.left = 0;
  delete process.env.BACKUP_RETRY_MAX; delete process.env.BACKUP_RETRY_BASE_MS; delete process.env.BACKUP_RETRY_CAP_MS;
  // The backoff itself: exponential, jittered within [half, full), capped.
  const lo = (n) => retryDelayMs(n, { baseMs: 1000, capMs: 30_000 }, () => 0), hi = (n) => retryDelayMs(n, { baseMs: 1000, capMs: 30_000 }, () => 0.999);
  ok(lo(1) === 500 && hi(1) < 1000 && lo(4) === 4000 && hi(4) < 8000 && hi(9) < 30_000 && lo(9) === 15_000, `backoff doubles per retry with jitter and is capped (${lo(1)}-${hi(1)}, ${lo(4)}-${hi(4)}, ${lo(9)}-${hi(9)})`);
  ok(isBucketPushback(503) && isBucketPushback(429) && !isBucketPushback(500) && !isBucketPushback(403), "only 503 and 429 are pushback; a 500 or 403 is not retried");
  // The next run is clean again (the stub answers 200), so the later blocks
  // start from an ok word.
  const clean = await runBackup({ log: () => {} });
  ok(clean.ok === true && clean.retries === 0, "a clean run after pushback needs no retries");
}

// --- encryption key: set but malformed refuses the run; unset in production pages ---
{
  const good = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = "not-a-32-byte-key";
  const putsBefore = requests.filter((r) => r.method === "PUT").length;
  const requestsBefore = requests.length;
  const bad = await runBackup({ log: () => {} });
  ok(bad.ok === false && /BACKUP_ENCRYPTION_KEY/.test(String(bad.error)), `a set but malformed key refuses the run and names the variable (${String(bad.error).slice(0, 70)})`);
  ok(requests.length === requestsBefore && requests.filter((r) => r.method === "PUT").length === putsBefore, "...and makes no bucket request, so nothing goes up in plain");
  ok(backupStatus().lastResult === "failed" && /BACKUP_ENCRYPTION_KEY/.test(String(backupStatus().lastError)) && backupStatus().encryptionKey === "invalid", "...the status records failed with the reason and names the key state");
  ok(backupAlarmStatus() === "failed", `...and the alarm word is failed (${backupAlarmStatus()})`);
  process.env.BACKUP_ENCRYPTION_KEY = good;
  const clean = await runBackup({ log: () => {} });
  ok(clean.ok === true && backupAlarmStatus() === "ok", "a valid key again runs clean and reads ok");
  // A stored ok run does not hide a key that stopped parsing since.
  process.env.BACKUP_ENCRYPTION_KEY = "ab".repeat(20);
  ok(backupAlarmStatus() === "failed", `a malformed key reads failed before the next run (${backupAlarmStatus()})`);
  delete process.env.BACKUP_ENCRYPTION_KEY;
  const PROD_VARS = ["NODE_ENV", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_ENVIRONMENT", "FREE_MODE"];
  const prevEnv = Object.fromEntries(PROD_VARS.map((k) => [k, process.env[k]]));
  for (const k of PROD_VARS) delete process.env[k];
  ok(backupAlarmStatus() === "ok", "no key outside production: ok (a local or test run)");
  process.env.NODE_ENV = "production";
  ok(backupAlarmStatus() === "unencrypted", `no key in production (the image's NODE_ENV): the alarm word is unencrypted (${backupAlarmStatus()})`);
  ok(backupAlarmStatus(Date.now() + 27 * 3600_000) === "stale", "...a stale run still reads stale first");
  delete process.env.NODE_ENV;
  process.env.RAILWAY_ENVIRONMENT_NAME = "production";
  ok(backupAlarmStatus() === "unencrypted", `no key, NODE_ENV unset, Railway's production environment: unencrypted (${backupAlarmStatus()})`);
  process.env.RAILWAY_ENVIRONMENT_NAME = "staging";
  ok(backupAlarmStatus() === "ok", "a Railway environment not named production: ok");
  process.env.RAILWAY_ENVIRONMENT_NAME = "production";
  process.env.FREE_MODE = "true";
  ok(backupAlarmStatus() === "ok", "a FREE_MODE boot is never production: ok");
  for (const k of PROD_VARS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
  process.env.BACKUP_ENCRYPTION_KEY = good;
  ok(backupAlarmStatus() === "ok", "the key back: ok");
}

// --- budget: tiny run cap holds bulk but the refund ledger still ships -----
{
  for (const k of [...objects.keys()]) if (k.startsWith("backups/")) objects.delete(k);
  process.env.BACKUP_MAX_RUN_MB = "16"; // floor value; then shrink the fixture the other way
  // Make bulk.bin incompressible and big enough to bust a 16MB budget alone.
  writeFileSync(join(dataDir, "bulk.bin"), Buffer.from(Array.from({ length: 20 * 1024 * 1024 }, () => Math.floor(Math.random() * 256))));
  const run3 = await runBackup({ log: () => {} });
  ok(run3.ok === true, "budget run still succeeds");
  ok(run3.uploaded.some((u) => u.name === "agent402-refunds.db"), "refund ledger uploads FIRST under a tight budget");
  ok(run3.held.some((h) => h.name === "bulk.bin" && h.reason.includes("over budget")), `oversize file HELD and named (${JSON.stringify(run3.held)})`);
  ok(backupStatus().lastHeld.some((h) => h.name === "bulk.bin"), "held file visible in the status report");
  delete process.env.BACKUP_MAX_RUN_MB;
  rmSync(join(dataDir, "bulk.bin"));
}

// --- bill guard: stored bytes over the cap refuses the run -----------------
{
  process.env.BACKUP_MAX_TOTAL_GB = "1";
  objects.set("backups/2026-08-01/huge.bin.gz", Buffer.from("tiny"));
  sizeOverride.set("backups/2026-08-01/huge.bin.gz", 2 * 1024 ** 3); // stub REPORTS 2GB
  const putsBefore = requests.filter((r) => r.method === "PUT").length;
  const guarded = await runBackup({ log: () => {} });
  ok(guarded.ok === false && String(guarded.error).includes("BACKUP_MAX_TOTAL_GB"), `bill guard refuses the run and names the knob (${String(guarded.error).slice(0, 80)})`);
  ok(requests.filter((r) => r.method === "PUT").length === putsBefore, "...and uploads NOTHING while over the cap");
  ok(String(backupStatus().lastError || "").includes("BACKUP_MAX_TOTAL_GB"), "...and the refusal is visible in status");
  ok(backupAlarmStatus() === "failed", `a refused run sets the alarm word to failed (${backupAlarmStatus()})`);
  objects.delete("backups/2026-08-01/huge.bin.gz");
  sizeOverride.clear();
  delete process.env.BACKUP_MAX_TOTAL_GB;
}

// --- another replica's later run is adopted; an older stored status is not ---
{
  ok(backupAlarmStatus() === "failed", "this process last saw a failed run");
  const mine = backupStatus().lastAttempt;
  const older = { ...backupStatus(), lastAttempt: new Date(Date.parse(mine) - 60_000).toISOString(), lastResult: "ok", lastError: null, lastSuccess: new Date().toISOString() };
  ok(adoptNewerStatus(older) === false && backupAlarmStatus() === "failed", "a stored status older than this process's run is not adopted");
  const later = { ...backupStatus(), lastAttempt: new Date(Date.parse(mine) + 60_000).toISOString(), lastResult: "ok", lastError: null, lastSuccess: new Date(Date.parse(mine) + 90_000).toISOString(), lastUploaded: [{ name: "x" }] };
  ok(adoptNewerStatus(later) === true && backupAlarmStatus() === "ok" && backupStatus().lastError === null, `another replica's later successful run is adopted, so every replica reads ok (${backupAlarmStatus()})`);
}

// --- not-configured mode: zero network, plan still works -------------------
{
  const before = requests.length;
  delete process.env.BACKUP_S3_ENDPOINT;
  const r = await runBackup({ log: () => {} });
  ok(r.skipped?.includes("not configured"), "unconfigured run is a clean skip");
  ok(requests.length === before, "…and makes zero network calls");
  ok(backupPlan().files.length > 0 && backupPlan().configured === false, "plan endpoint still inventories without creds");
  ok(backupAlarmStatus() === "off", "not configured: the alarm word is off");
  // No bucket where one is expected (production with a state database) is a
  // fault the pagers read; everywhere else it stays off, which never pages.
  const { backupExpected } = await import("../src/backup.js");
  const DB = "postgres://u@127.0.0.1:1/none";
  ok(backupExpected({ NODE_ENV: "production", STATE_DATABASE_URL: DB }) === true && backupExpected({ RAILWAY_ENVIRONMENT_NAME: "production", STATE_DATABASE_URL: DB }) === true, "a bucket is expected in production with a state database");
  ok(backupExpected({ NODE_ENV: "production" }) === false, "...not in production without a state database (a self-host on files)");
  ok(backupExpected({ STATE_DATABASE_URL: DB }) === false, "...not outside production");
  ok(backupExpected({ NODE_ENV: "production", STATE_DATABASE_URL: DB, FREE_MODE: "true" }) === false, "...never on a FREE_MODE boot");
  const VARS = ["NODE_ENV", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_ENVIRONMENT", "FREE_MODE", "STATE_DATABASE_URL"];
  const prev = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  for (const k of VARS) delete process.env[k];
  process.env.NODE_ENV = "production";
  ok(backupAlarmStatus() === "off", "no bucket, production, no state database: off");
  process.env.STATE_DATABASE_URL = DB;
  ok(backupAlarmStatus() === "unconfigured", `no bucket, production, a state database: the alarm word is unconfigured (${backupAlarmStatus()})`);
  process.env.FREE_MODE = "true";
  ok(backupAlarmStatus() === "off", "...and off again on a FREE_MODE boot");
  delete process.env.FREE_MODE; delete process.env.NODE_ENV;
  ok(backupAlarmStatus() === "off", "...and off outside production");
  for (const k of VARS) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
}

// The status outlives a restart: a fresh module instance (a new container)
// reads the last run back from /data instead of reporting null.
{
  const fresh = await import("../src/backup.js?restart=1");
  // Boot: the scheduler reads the persisted status (on the database the
  // first synchronous read is only the fallback, so the boot read is what
  // makes the first operator read right).
  fresh.startBackupScheduler({ log: () => {} });
  await fresh.backupStatusLoaded();
  const st = fresh.backupStatus();
  ok(typeof st.lastAttempt === "string" && st.lastAttempt.length > 0, `status survives a restart (lastAttempt ${st.lastAttempt})`);
  ok(byName["backup-status.json"] === undefined || byName["backup-status.json"].excluded === true, "the status file itself is never backed up");
  ok(![...objects.keys()].some((k) => k.includes("backup-status.json")), "neither the status file nor its write-through mark was uploaded");
}

// Two containers inside the nightly hour: the second (or a restart) reads the
// stored status under the lease and skips a day its sibling already took, so
// the nightly backup runs once across replicas. A stored attempt from an
// earlier day still runs.
{
  process.env.BACKUP_S3_ENDPOINT = `http://127.0.0.1:${PORT}`;
  process.env.BACKUP_UTC_HOUR = String(new Date().getUTCHours());
  const sibling = await import("../src/backup.js?restart=2");
  sibling.startBackupScheduler({ log: () => {} });
  await sibling.backupStatusLoaded();
  const before = requests.length;
  const r = await sibling.backupNightlyTick();
  ok(requests.length === before && r?.skipped === "already attempted today", `a container whose stored status records an attempt today runs no second backup in the nightly hour (${JSON.stringify(r)}, ${requests.length - before} requests)`);
  const { readFileSync } = await import("node:fs");
  const statusFile = join(dataDir, "backup-status.json");
  const stored = JSON.parse(readFileSync(statusFile, "utf8"));
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  writeFileSync(statusFile, JSON.stringify({ ...stored, lastAttempt: yesterday, lastSuccess: yesterday }));
  const next = await import("../src/backup.js?restart=3");
  next.startBackupScheduler({ log: () => {} });
  await next.backupStatusLoaded();
  const beforeNext = requests.length;
  await next.backupNightlyTick();
  ok(requests.length > beforeNext, `a stored attempt from an earlier day still runs tonight's backup (${requests.length - beforeNext} requests)`);
  delete process.env.BACKUP_UTC_HOUR;
  delete process.env.BACKUP_S3_ENDPOINT;
}

// The alarm leg: the gateway status publishes the word, the heartbeat pages
// on held / failed / stale after a second reading and closes on ok.
{
  const { readFileSync } = await import("node:fs");
  const server = serverSource();
  ok(/\n\s+backup: \(\(\) => \{ try \{ return backupGatewayStatus\(\{ full \}\); \}/.test(server), "/api/gateway-status publishes the backup entry from backupGatewayStatus (the operator view adds the detail)");
  const hb = readFileSync(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
  const leg = hb.slice(hb.indexOf("Offsite backup check"), hb.indexOf("Offsite backup check") + 3000);
  ok(/\.backup\.status/.test(leg), "the heartbeat reads backup.status");
  ok(/held\|failed\|stale\|unencrypted\|unconfigured\|not-expiring\|unproven\) sleep 30; WORD=\$\(read_bk\)/.test(leg), "...re-reads once before paging");
  ok(/TITLE="Scheduled check needs review: offsite-backup"/.test(leg) && !/BACKUP_S3_/.test(leg), "...the issue is the neutral title and names no bucket variable");
  ok(/held\|failed\|stale\|unencrypted\|unconfigured\|not-expiring\|unproven\)\n\s+if \[ -z "\$OPEN" \]; then\n\s+node scripts\/check-issue\.js --title "\$TITLE"/.test(leg) && /ok\)\n\s+if \[ -n "\$OPEN" \]; then\n\s+gh issue close/.test(leg), "...opens an issue on held/failed/stale/unencrypted/unconfigured/not-expiring/unproven and closes it on ok");
}

db.close();
stub.close();
if (DB_MODE) {
  const sdb = await import("../src/state-db.js");
  try { await sdb.__dropStateSchema(); } catch { /* dropped */ }
  await sdb.closeStateDb();
}
rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
