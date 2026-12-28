// Nightly offsite backup of /data and of the state database (every table,
// one consistent snapshot, uploaded first) to an S3-compatible bucket (Railway
// Buckets). The volume holds the money-adjacent state — refund ledger,
// stats, status history, buyer memory — with nothing but platform
// snapshots behind it; this module puts a bounded, priced copy elsewhere.
//
// COST DISCIPLINE (the reason half this file exists):
//   - Objects are date-keyed (backups/YYYY-MM-DD/<file>.gz): a same-day
//     retry OVERWRITES, it never accumulates.
//   - Retention is the bucket's own lifecycle rule (the backups/ folder,
//     BACKUP_KEEP_DAYS days), set by the operator: this process never deletes
//     a backup, so its bucket credential can lose the delete right wherever the
//     storage offers that, and a compromised server cannot prune its own
//     history. The run reads whether anything older than the rule is still
//     stored (`retention` on the operator view: expiring | not-expiring).
//   - BACKUP_MAX_RUN_MB (512) caps compressed upload bytes per run; files
//     over the remaining budget are HELD and named in the status report,
//     never silently dropped.
//   - BACKUP_MAX_TOTAL_GB (20) is the bill guard: if the bucket's stored
//     bytes exceed it, the run refuses to upload and flags loudly — a
//     runaway can cost at most one alert cycle, not a compounding invoice.
//   - Cache-like files (*cache*, *tmp*, -wal/-shm sidecars) are excluded:
//     they rebuild themselves and would dominate the bill for zero value.
//
// SERVING-PATH DISCIPLINE: everything here is background work — no catalog
// route, no paywall contact, no buyer-visible surface. The operator
// endpoints (server.js) are 404-posture. Uploads stream from a temp copy in
// the container's ephemeral disk (never /data — backing up must not grow
// the volume being backed up). SQLite files are copied with better-sqlite3's
// online backup API, so a live writer never yields a torn copy.
//
// Env (all optional; module is a NO-OP without the four BACKUP_S3_* creds —
// the plan/status surface still works so the inventory is visible pre-bucket):
//   BACKUP_S3_ENDPOINT   https://<host>  (S3-compatible; path-style)
//   BACKUP_S3_BUCKET     bucket name
//   BACKUP_S3_KEY_ID / BACKUP_S3_SECRET
//   BACKUP_S3_REGION     default "auto"
//   BACKUP_DATA_DIR      default /data
//   BACKUP_UTC_HOUR      default 4 (nightly window)
//   BACKUP_KEEP_DAYS     default 14
//   BACKUP_MAX_RUN_MB    default 512 (compressed, per run)
//   BACKUP_MAX_TOTAL_GB  default 20  (stored, bill guard)
//   BACKUP_RETRY_MAX     default 6   (extra attempts per bucket request)
//   BACKUP_RETRY_BASE_MS default 1000, BACKUP_RETRY_CAP_MS default 30000
//   BACKUP_VAULT_S3_ENDPOINT / _BUCKET / _KEY_ID / _SECRET / _REGION
//                        the protected copy's bucket, read with its READ-ONLY
//                        credential: the vault job (scripts/backup-vault.js,
//                        its own service) copies each complete night there and
//                        restores the newest one into a throwaway database
//                        every month; this process only reads the job's
//                        status object (status/latest.json) to say whether
//                        the copy and its restore drill are current
//   BACKUP_VAULT_STALE_HOURS default 50, BACKUP_DRILL_STALE_DAYS default 35

import { createHash, createHmac } from "node:crypto";
import { createReadStream, statSync, readdirSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { ensurePrivateDir, privateWriteAtomic, privateWriteStream } from "./private-file.js";
import { createGzip, gzipSync, gunzipSync } from "node:zlib";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonDocument } from "./json-document.js";
import { isProductionEnv } from "./production-env.js";
import { trackStoreReady, leased, stateDbEnabled, stateDbSchema, stateDbTimeouts, stateQuery, withStateTx } from "./state-db.js";

const cfg = () => ({
  endpoint: (process.env.BACKUP_S3_ENDPOINT || "").trim().replace(/\/+$/, ""),
  bucket: (process.env.BACKUP_S3_BUCKET || "").trim(),
  keyId: (process.env.BACKUP_S3_KEY_ID || "").trim(),
  secret: (process.env.BACKUP_S3_SECRET || "").trim(),
  region: (process.env.BACKUP_S3_REGION || "auto").trim(),
  encKey: parseEncKey(process.env.BACKUP_ENCRYPTION_KEY),
  dataDir: (process.env.BACKUP_DATA_DIR || "/data").trim(),
  utcHour: clampInt(process.env.BACKUP_UTC_HOUR, 4, 0, 23),
  keepDays: clampInt(process.env.BACKUP_KEEP_DAYS, 14, 2, 90),
  maxRunMb: clampInt(process.env.BACKUP_MAX_RUN_MB, 512, 16, 4096),
  maxTotalGb: clampInt(process.env.BACKUP_MAX_TOTAL_GB, 20, 1, 500),
});
/** Days a nightly backup is kept before retention deletes it (the legal and
 *  security pages quote this, so the stated period is the one the code runs). */
export const backupKeepDays = () => cfg().keepDays;
/** The UTC hour the nightly run starts in, and the hours without a successful
 *  run after which the backup word reads stale (the trust page quotes both). */
export const backupUtcHour = () => cfg().utcHour;
export const backupStaleHours = () => clampInt(process.env.BACKUP_STALE_HOURS, 26, 2, 24 * 30);
function clampInt(v, dflt, lo, hi) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}

// Client-side encryption (AES-256-GCM) of every object before upload: the
// bundles carry customer emails, paid reports and access-key material, and
// the bucket's own encryption is one layer under someone else's control.
// BACKUP_ENCRYPTION_KEY = 32 bytes as 64 hex chars or base64; without it the
// run still uploads (a plaintext backup beats none) but reports
// `encrypted:false`, the boot log says so and, in production, the alarm word
// is unencrypted. A key that is set but does not parse refuses the run (failed):
// it was meant to encrypt, so nothing goes up in plain. Format: "A402ENC1" +
// 12-byte IV + ciphertext + 16-byte GCM tag. Decrypt: scripts/backup-restore.js.
const ENC_MAGIC = Buffer.from("A402ENC1");
export function parseEncKey(raw) {
  const v = String(raw || "").trim();
  if (!v) return null;
  const buf = /^[0-9a-f]{64}$/i.test(v) ? Buffer.from(v, "hex") : Buffer.from(v, "base64");
  return buf.length === 32 ? buf : null;
}
/** "set" | "unset" | "invalid" (set, but not a 32-byte key). */
export function encKeyState(raw = process.env.BACKUP_ENCRYPTION_KEY) {
  if (!String(raw || "").trim()) return "unset";
  return parseEncKey(raw) ? "set" : "invalid";
}
const ENC_KEY_INVALID = "BACKUP_ENCRYPTION_KEY is set but is not a 32-byte key (64 hex chars or base64): refusing to upload unencrypted";
export function encryptBackupBuffer(plain, key) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([ENC_MAGIC, iv, body, c.getAuthTag()]);
}
export function decryptBackupBuffer(buf, key) {
  if (buf.length < ENC_MAGIC.length + 12 + 16 || !buf.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) throw new Error("not an A402ENC1 object");
  const iv = buf.subarray(8, 20), tag = buf.subarray(buf.length - 16), body = buf.subarray(20, buf.length - 16);
  const d = createDecipheriv("aes-256-gcm", key, iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]);
}

export const backupConfigured = () => {
  const c = cfg();
  return Boolean(c.endpoint && c.bucket && c.keyId && c.secret);
};

// Known-critical files upload FIRST so a tight budget always covers the
// ledger before bulk. Everything else follows smallest-first (most files
// safe beats one big file safe).
// Real store names (the old list named files that never existed, so priority
// ordering was dead): the refund debt ledger, the sales ledger, the two
// customer directories (prepaid credit balances, delivered paid reports), then
// the subscriber/alert stores. Everything else follows smallest-first.
const PRIORITY = ["agent402-refunds.db", "agent402-sales.db", "credits", "human-checkout", "stripe-subscriptions.json", "mpp-subscriptions.json", "free-alerts.json", "newsletter.json", "newsletter-issues.json", "followups.json", "monitor-runs.json", "agent402-stats.db", "status.db"];
// Directory-shaped stores (one JSON file per record) are bundled into one
// gzip'd NDJSON object each: {"path","body"} per file. Until 2026-08-28 the
// plan skipped every directory, so prepaid credit balances and every purchased
// report had NO offsite copy while the module said the volume was covered.
const DIR_BUNDLE_MAX_FILES = 50_000;
const EXCLUDE = [/cache/i, /\btmp\b|\.tmp$/i, /-wal$/, /-shm$/, /\.log$/i, /^backup-status\.json(\.rowmark)?$/, /^_manifest\.json/, /^wish-day-key\.json/]; // the demand board's day key (src/wish-day-key.js) is never copied; // the status file, a name the manifest owns and, on the database, its write-through mark

/** Inventory of /data: what a run would consider, with sizes and the
 *  exclude/include decision per file. Pure read — safe pre-bucket. */
export function backupPlan() {
  const c = cfg();
  let names = [];
  try { names = readdirSync(c.dataDir); } catch (e) { return { dataDir: c.dataDir, error: String(e.message), missing: e?.code === "ENOENT" }; }
  const files = [];
  for (const name of names) {
    let st;
    try { st = statSync(join(c.dataDir, name)); } catch { continue; }
    const excluded = EXCLUDE.some((re) => re.test(name));
    if (st.isDirectory()) {
      let bytes = 0, count = 0;
      try {
        for (const f of readdirSync(join(c.dataDir, name))) {
          if (EXCLUDE.some((re) => re.test(f))) continue;
          try { const fs = statSync(join(c.dataDir, name, f)); if (fs.isFile()) { bytes += fs.size; count++; } } catch { /* raced */ }
        }
      } catch { continue; }
      if (!count) continue; // an empty directory is not a store
      files.push({ name, bytes, excluded, dir: true, count });
      continue;
    }
    if (!st.isFile()) continue;
    files.push({ name, bytes: st.size, excluded });
  }
  const included = files.filter((f) => !f.excluded);
  order(included);
  return {
    dataDir: c.dataDir,
    configured: backupConfigured(),
    utcHour: c.utcHour, keepDays: c.keepDays, maxRunMb: c.maxRunMb, maxTotalGb: c.maxTotalGb,
    files,
    includedCount: included.length,
    includedBytes: included.reduce((a, f) => a + f.bytes, 0),
  };
}
function order(files) {
  files.sort((a, b) => {
    const pa = PRIORITY.indexOf(a.name), pb = PRIORITY.indexOf(b.name);
    if (pa !== -1 || pb !== -1) return (pa === -1 ? 1e9 : pa) - (pb === -1 ? 1e9 : pb);
    return a.bytes - b.bytes;
  });
}

// ---------------------------------------------------------------------------
// Minimal SigV4 for path-style S3 PUT/GET/DELETE — no SDK dependency. Bodies
// ride UNSIGNED-PAYLOAD over https, so uploads stream instead of buffering.
function sig({ method, host, path, query = "", headers, secret, keyId, region, now }) {
  const amzDate = now.toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const date = amzDate.slice(0, 8);
  const all = { ...headers, host, "x-amz-date": amzDate };
  const names = Object.keys(all).map((h) => h.toLowerCase()).sort();
  const canonHeaders = names.map((h) => `${h}:${String(all[Object.keys(all).find((k) => k.toLowerCase() === h)]).trim()}\n`).join("");
  const signedHeaders = names.join(";");
  const canon = [method, path, query, canonHeaders, signedHeaders, all["x-amz-content-sha256"]].join("\n");
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canon).digest("hex")].join("\n");
  let k = createHmac("sha256", "AWS4" + secret).update(date).digest();
  for (const part of [region, "s3", "aws4_request"]) k = createHmac("sha256", k).update(part).digest();
  const signature = createHmac("sha256", k).update(toSign).digest("hex");
  return {
    ...all,
    Authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

// Bucket pushback. The bucket answers HTTP 503 SlowDown ("reduce your request
// rate") or 429 when a prefix's request rate is exceeded, and one such answer
// used to fail the whole nightly run. Every request here is idempotent (a PUT
// rewrites the same date key; GET, LIST and DELETE repeat safely), so a
// request that is pushed back, or that fails in transport, is retried with
// exponential backoff and jitter, bounded by BACKUP_RETRY_MAX extra attempts.
// Uploads already run one at a time (the run awaits each ship), so the retry
// is the only pacing a run needs. A stream body cannot be re-sent, so a
// caller passes a factory and a fresh stream is opened per attempt.
const RETRY_STATUSES = new Set([429, 503]);
const retryCfg = () => ({
  max: clampInt(process.env.BACKUP_RETRY_MAX, 6, 0, 12),
  baseMs: clampInt(process.env.BACKUP_RETRY_BASE_MS, 1000, 1, 60_000),
  capMs: clampInt(process.env.BACKUP_RETRY_CAP_MS, 30_000, 1, 300_000),
});
/** Delay before retry number `attempt` (1-based): exponential, capped at
 *  capMs, with jitter in [half, full) so retries from one run never line up. */
export function retryDelayMs(attempt, { baseMs = 1000, capMs = 30_000 } = {}, rand = Math.random) {
  const full = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(full / 2 + rand() * (full / 2));
}
/** True for a status the bucket uses to ask for a slower request rate. */
export const isBucketPushback = (status) => RETRY_STATUSES.has(Number(status));
/** Names the usual cause when the bucket rejects our signature: the stored secret no longer matches the bucket's. */
export const credentialHint = (text) => (/SignatureDoesNotMatch|InvalidAccessKeyId/.test(String(text))
  ? " - the bucket rejected our signature: BACKUP_S3_KEY_ID and BACKUP_S3_SECRET must match the bucket's current credentials"
  : "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let runRetries = 0;            // retries the current run needed (reported on the result and the status)
let retryLog = () => {};       // the run's logger while a run is in progress

/** A bucket config ({ endpoint, bucket, keyId, secret, region }) with every part set. */
export const bucketConfigured = (c) => Boolean(c && c.endpoint && c.bucket && c.keyId && c.secret);

// This process's own bucket requests (PUT, GET and list on backups/, and the
// one DELETE of the probe's own sentinel key below). No backup object is ever
// deleted here: retention is the bucket's lifecycle rule.
async function s3(method, key, opts = {}) {
  return bucketRequest(cfg(), method, key, opts);
}

async function bucketRequest(c, method, key, { body, contentLength, query = "" } = {}) {
  const rc = retryCfg();
  for (let attempt = 0; ; attempt++) {
    let res = null, err = null;
    try {
      res = await s3Once(method, key, { body: typeof body === "function" ? body() : body, contentLength, query, c });
    } catch (e) { err = e; }
    if (!err && !isBucketPushback(res.status)) return res;
    if (attempt >= rc.max) { if (err) throw err; return res; }
    if (res) await res.text().catch(() => {}); // drain before the retry
    const wait = retryDelayMs(attempt + 1, rc);
    runRetries++;
    retryLog(`[backup] ${method} ${key || "(list)"}: ${err ? `transport error (${String(err?.message || err).slice(0, 80)})` : `HTTP ${res.status} (bucket pushback)`}, retry ${attempt + 1}/${rc.max} in ${wait}ms`);
    await sleep(wait);
  }
}

async function s3Once(method, key, { body, contentLength, query = "", c } = {}) {
  const url = new URL(c.endpoint);
  // SigV4 signs the canonical URI, and the request must send exactly that, so
  // the path is percent-encoded PER SEGMENT here and the same string is used
  // for both. Every backup key is unreserved characters only, so this is a
  // no-op for them; the dataset's Hive partition (dt=YYYY-MM-DD) carries an
  // "=", which fetch normalizes and the raw-path signature did not - the
  // first live snapshot failed SignatureDoesNotMatch on exactly that.
  const path = `/${[c.bucket, ...(key ? String(key).split("/") : [])].map(encodeURIComponent).join("/")}`;
  const headers = sig({
    method, host: url.host, path,
    query,
    headers: {
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      ...(contentLength !== undefined ? { "content-length": String(contentLength) } : {}),
    },
    secret: c.secret, keyId: c.keyId, region: c.region, now: new Date(),
  });
  const res = await fetch(`${c.endpoint}${path}${query ? `?${query}` : ""}`, {
    method, headers, body, duplex: body ? "half" : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  return res;
}

/** Object write for OTHER producers in this process (today: the dated dataset
 *  snapshot). It shares this file's SigV4 signer deliberately - that signer was
 *  proven against the live bucket before the first backup ran, and a second
 *  hand-rolled copy is a second thing to get subtly wrong. Body must be a
 *  Buffer: the length is signed, so a stream would have to be measured first. */
export async function putObject(key, body, { bucket = null } = {}) {
  if (!Buffer.isBuffer(body)) throw new Error("putObject needs a Buffer body");
  // No explicit content-length: undici derives it from a Buffer and REFUSES a
  // caller-supplied one ("invalid content-length header", UND_ERR_INVALID_ARG).
  // The streaming upload below does pass it, correctly - a stream cannot be
  // measured, so undici requires the header there. That asymmetry is why the
  // proven backup path never hit this and the first draft of this one did.
  const res = await (bucket ? bucketRequest(bucket, "PUT", key, { body }) : s3("PUT", key, { body }));
  if (!res.ok) throw new Error(`PUT ${key}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return { key, bytes: body.length };
}

/** Read one object back. For the dataset exporter, which pulls a recorded day
 *  out of the bucket to load into a warehouse. Returns null for a missing key
 *  so a caller can distinguish "no such day" from a transport failure, which
 *  still throws. */
export async function getObject(key, { bucket = null } = {}) {
  const res = await (bucket ? bucketRequest(bucket, "GET", key) : s3("GET", key));
  if (res.status === 404 || res.status === 403) return null; // 403 = missing, on a credential without ListBucket at that path
  if (!res.ok) throw new Error(`GET ${key}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Does this key already exist? The dataset snapshot asks before writing: a
 *  day that has been recorded is never rewritten.
 *
 *  Asks by LISTING the key as a prefix rather than HEAD-ing it. A HEAD on a
 *  MISSING key answers 403, not 404, on a credential without ListBucket at
 *  that path - S3's documented behaviour, so that an outsider cannot probe for
 *  the existence of objects they cannot read. Our bucket does that, and the
 *  first live run failed on it (the stub answered a tidy 404, which is the
 *  "stub-proven is not proven" lesson yet again).
 *
 *  Treating 403 as "absent" would have been the easy fix and the wrong one: it
 *  makes a permissions failure look identical to an unrecorded day, which is
 *  the flattering-failure shape. The list call is already proven against this
 *  bucket (the nightly backup's bill guard uses it), an empty result is a real
 *  absence, and a broken credential still throws. */
export async function objectExists(key) {
  const found = await listAll(key);
  return found.some((o) => o.key === key);
}

export async function listAll(prefix, { bucket = null } = {}) {
  // ListObjectsV2, paginated. Returns [{key, size}].
  const out = [];
  let token = "";
  for (let page = 0; page < 50; page++) {
    const q = `list-type=2&prefix=${encodeURIComponent(prefix)}${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`;
    const res = await (bucket ? bucketRequest(bucket, "GET", "", { query: q }) : s3("GET", "", { query: q }));
    if (!res.ok) throw new Error(`list failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const xml = await res.text();
    for (const m of xml.matchAll(/<Contents>[\s\S]*?<Key>([^<]+)<\/Key>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g)) {
      out.push({ key: m[1], size: Number(m[2]) });
    }
    const t = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml);
    if (!t) break;
    token = t[1];
  }
  return out;
}

// ---------------------------------------------------------------------------
// The night's manifest, the retention reading and the credential probes.
export const MANIFEST_FORMAT = "a402-backup-manifest-v1";
/** backups/<day>/_manifest.json.gz, with .enc when the night was encrypted. */
export const manifestKey = (day, encrypted) => `backups/${day}/_manifest.json.gz${encrypted ? ".enc" : ""}`;
/** Read a manifest object's bytes (decrypt when .enc, then gunzip); throws on anything else. */
export function readManifest(buf, key, { encrypted }) {
  let b = buf;
  if (encrypted) { if (!key) throw new Error("an encrypted manifest needs the backup encryption key"); b = decryptBackupBuffer(b, key); }
  const doc = JSON.parse(gunzipSync(b).toString("utf8"));
  if (doc?.format !== MANIFEST_FORMAT || !/^\d{4}-\d{2}-\d{2}$/.test(String(doc.day)) || !Array.isArray(doc.objects)) throw new Error("not an a402 backup manifest");
  return doc;
}
async function fileSha256(file) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest("hex");
}

/** Days past keepDays a night may still be stored before the retention word
 *  reads not-expiring (the lifecycle rule runs at midnight UTC and can keep a
 *  file a day past its age). /trust prints it. */
export const RETENTION_GRACE_DAYS = 2;
/** expiring | not-expiring, from a listing of backups/: not-expiring when a
 *  day older than keepDays + RETENTION_GRACE_DAYS is still stored. Pure. */
export function retentionWord(objects, { keepDays, now = Date.now() }) {
  const cutoff = new Date(now - (keepDays + RETENTION_GRACE_DAYS) * 86_400_000).toISOString().slice(0, 10);
  for (const o of objects || []) {
    const m = /^backups\/(\d{4}-\d{2}-\d{2})\//.exec(String(o?.key || ""));
    if (m && m[1] < cutoff) return "not-expiring";
  }
  return "expiring";
}

// The probes touch only their own sentinel keys, under prefixes no backup
// uses, so a probe can never remove or replace a backup.
export const DELETE_PROBE_KEY = "backup-probe/delete-check.txt";
export const WRITE_PROBE_KEY = "probe/write-check.txt";
const refusedStatus = (st) => st === 401 || st === 403 || st === 405 || st === 501;
/** Is a DELETE refused to this credential? Writes the sentinel, then deletes
 *  it: true (refused), false (allowed), null (unread: the sentinel could not
 *  be written, or the bucket did not answer). */
export async function probeDeleteRefused(bucket) {
  try {
    const put = await bucketRequest(bucket, "PUT", DELETE_PROBE_KEY, { body: Buffer.from("a402 delete probe\n") });
    await put.text().catch(() => {});
    if (!put.ok) return null;
    const del = await bucketRequest(bucket, "DELETE", DELETE_PROBE_KEY);
    await del.text().catch(() => {});
    if (del.ok) return false;
    return refusedStatus(del.status) ? true : null;
  } catch { return null; }
}
/** Is a write refused to this credential (the server's copy of the vault's
 *  read-only credential)? true (refused), false (accepted: the credential can
 *  write, so it is not the read-only one), null (unread). */
export async function probeWriteRefused(bucket) {
  try {
    const put = await bucketRequest(bucket, "PUT", WRITE_PROBE_KEY, { body: Buffer.from("a402 write probe\n") });
    await put.text().catch(() => {});
    if (put.ok) return false;
    return refusedStatus(put.status) ? true : null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// The protected copy (the vault). The vault job (scripts/backup-vault.js) runs
// as its own service with the backup bucket's READ-ONLY credential and the
// vault's read and write one: it copies each complete night into the vault,
// never deletes and never rewrites a night the vault holds, restores the newest
// night into a throwaway database every BACKUP_DRILL_EVERY_DAYS, and writes
// what it did to status/latest.json in the vault. This process holds only the
// vault's read-only credential and reads that object at most hourly; the
// backup word reads unproven when the copy or its drill is not current.
export const VAULT_STATUS_KEY = "status/latest.json";
export const VAULT_STATUS_FORMAT = "a402-backup-vault-status-v1";
const VAULT_READ_EVERY_MS = 60 * 60_000;
const VAULT_UNREAD_GRACE_MS = 6 * 3600_000;
const vaultCfg = () => ({
  endpoint: (process.env.BACKUP_VAULT_S3_ENDPOINT || "").trim().replace(/\/+$/, ""),
  bucket: (process.env.BACKUP_VAULT_S3_BUCKET || "").trim(),
  keyId: (process.env.BACKUP_VAULT_S3_KEY_ID || "").trim(),
  secret: (process.env.BACKUP_VAULT_S3_SECRET || "").trim(),
  region: (process.env.BACKUP_VAULT_S3_REGION || "auto").trim(),
});
export const vaultConfigured = () => bucketConfigured(vaultCfg());
const vaultStaleHours = () => clampInt(process.env.BACKUP_VAULT_STALE_HOURS, 50, 2, 24 * 30);
const drillStaleDays = () => clampInt(process.env.BACKUP_DRILL_STALE_DAYS, 35, 2, 365);
const vault = { readAt: 0, lastOkAt: 0, error: null, doc: null, credential: null, since: Date.now() };
let vaultReading = null;
/** Reset the vault reading (tests). */
export function resetVaultReading(now = Date.now()) { Object.assign(vault, { readAt: 0, lastOkAt: 0, error: null, doc: null, credential: null, since: now }); }

/** The vault job's status object, kept only in the fields this process reads. */
export function parseVaultStatus(raw) {
  let doc;
  try { doc = JSON.parse(String(raw)); } catch { return null; }
  if (!doc || doc.format !== VAULT_STATUS_FORMAT) return null;
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : null);
  const time = (v) => (Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
  const drill = doc.drill && typeof doc.drill === "object" ? doc.drill : null;
  return {
    at: time(doc.at),
    newestDay: day(doc.newestDay),
    oldestDay: day(doc.oldestDay),
    copyErrors: Number.isFinite(doc.copyErrors) ? Math.max(0, Math.floor(doc.copyErrors)) : 0,
    drill: drill ? { at: time(drill.at), day: day(drill.day), result: drill.result === "ok" ? "ok" : drill.result === "failed" ? "failed" : null } : null,
    lastDrillPassAt: time(doc.lastDrillPassAt),
  };
}

/** Read the vault's status object now (the scheduler calls this at most hourly). */
export async function readVaultStatus({ now = Date.now(), force = false } = {}) {
  if (!vaultConfigured()) return null;
  if (vaultReading) return vaultReading;
  if (!force && now - vault.readAt < VAULT_READ_EVERY_MS) return vault.doc;
  vault.readAt = now;
  vaultReading = (async () => {
    const b = vaultCfg();
    try {
      const res = await bucketRequest(b, "GET", VAULT_STATUS_KEY);
      if (res.status === 404 || res.status === 403) { await res.text().catch(() => {}); vault.doc = null; vault.error = "no status object"; vault.lastOkAt = now; }
      else if (!res.ok) { await res.text().catch(() => {}); vault.error = `HTTP ${res.status}`; }
      else {
        const text = (await res.text()).slice(0, 64 * 1024);
        const doc = parseVaultStatus(text);
        vault.doc = doc; vault.error = doc ? null : "status object unreadable"; vault.lastOkAt = now;
      }
      // Once per process: the credential here must be the read-only one.
      if (vault.credential === null) vault.credential = await probeWriteRefused(b);
    } catch (e) { vault.error = String(e?.message || e).slice(0, 120); }
    return vault.doc;
  })().finally(() => { vaultReading = null; });
  return vaultReading;
}

/** The vault as words: { copy, drill, credential, ... }. copy: off (no
 *  vault credential here), unread (not read yet, inside the grace), ok, or a
 *  fault: unreachable, missing (no status object), stale (the job has not
 *  written within BACKUP_VAULT_STALE_HOURS, or the newest night it holds is
 *  more than two days old or dated after today), writable (the credential
 *  here can write). retention: expiring, or not-expiring while the oldest
 *  night the vault holds is past the same period the backup bucket is read
 *  against (the vault's own lifecycle rule is missing); absent while the
 *  job's status names no oldest night.
 *  drill: ok, failed (the last drill failed), overdue (no passing drill within
 *  BACKUP_DRILL_STALE_DAYS), none. */
export function vaultWords(now = Date.now()) {
  if (!vaultConfigured()) return { configured: false, copy: "off" };
  const d = vault.doc;
  const out = { configured: true, credential: vault.credential === true ? "read-only" : vault.credential === false ? "writable" : "unknown" };
  const drillWord = !d ? "none"
    : d.drill?.result === "failed" ? "failed"
    : (!d.lastDrillPassAt || now - Date.parse(d.lastDrillPassAt) > drillStaleDays() * 86_400_000) ? "overdue"
    : "ok";
  out.drill = drillWord;
  // lastDrill: when the vault job last restored a night, which night, and how it went (operator view).
  if (d) Object.assign(out, { at: d.at, newestDay: d.newestDay, lastDrillPassAt: d.lastDrillPassAt, lastDrill: d.drill ? { at: d.drill.at, day: d.drill.day, result: d.drill.result } : null });
  // The vault's copies are written at most COPY_WINDOW_DAYS after their night
  // and expire BACKUP_KEEP_DAYS minus that window after they are written, so
  // a vault night is held to the backup bucket's own period.
  if (d?.oldestDay) out.retention = retentionWord([{ key: `backups/${d.oldestDay}/` }], { keepDays: cfg().keepDays, now });
  if (!vault.lastOkAt) {
    out.copy = now - vault.since > VAULT_UNREAD_GRACE_MS ? "unreachable" : "unread";
    return out;
  }
  if (now - vault.lastOkAt > VAULT_UNREAD_GRACE_MS) out.copy = "unreachable";
  else if (!d) out.copy = "missing";
  else if (vault.credential === false) out.copy = "writable";
  else {
    const twoDaysAgo = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);
    const today = new Date(now).toISOString().slice(0, 10);
    const jobStale = !d.at || now - Date.parse(d.at) > vaultStaleHours() * 3600_000;
    // A newest night dated after today is no night the backup made: stale.
    out.copy = jobStale || !d.newestDay || d.newestDay < twoDaysAgo || d.newestDay > today ? "stale" : "ok";
  }
  return out;
}
/** True when the protected copy or its drill is not current: a vault
 *  configured here whose copy or drill is not ok, or no vault at all on a boot
 *  whose backup is expected (production with a state database), where a
 *  backup nothing has restored is not proof of one. A boot outside
 *  production, and a self-host with no state database, is not held to a vault. */
function vaultUnproven(now) {
  const w = vaultWords(now);
  if (w.copy === "off") return backupExpected();
  if (w.copy === "unread") return false;
  return w.copy !== "ok" || w.drill !== "ok";
}

// ---------------------------------------------------------------------------
// The run. Status is in-memory and served by the operator endpoint — a
// backup that fails forever must be VISIBLE, not quietly absent.
const status = {
  lastAttempt: null, lastSuccess: null, lastError: null,
  lastUploaded: [], lastHeld: [], lastHeldState: [], storedBytes: null,
  // Read by each run: expiring | not-expiring (the lifecycle rule is missing).
  retention: null,
  // Whether this process's credential was refused a DELETE (true), allowed one
  // (false) or could not be read (null). Operator view only.
  deleteRefused: null,
  // "ok" | "held" (a state table did not go up) | "failed" (the run threw).
  lastResult: null,
  // Bucket requests the last run had to repeat (pushback or transport).
  lastRetries: 0,
};
// Persisted beside the data it describes, so /__operator/backup.json still
// shows the last run after a redeploy (it read null on every fresh container
// until 2026-10-02). Best-effort both ways: a status file is never worth a
// failed backup.
const statusFile = () => join(cfg().dataDir, "backup-status.json");
let statusDoc = null;
const statusStore = () => (statusDoc ||= createJsonDocument({ file: statusFile(), log: () => {} }));
let statusLoaded = false;
let statusDirty = false; // a status save refused while the row was unread
let statusReady = Promise.resolve();
const absorbStatus = (saved) => {
  if (!saved || typeof saved !== "object") return;
  for (const k of Object.keys(status)) if (k in saved && status[k] == null) status[k] = saved[k];
  if (saved?.encrypted !== undefined && status.encrypted === undefined) status.encrypted = saved.encrypted;
};
function loadStatus() {
  if (statusLoaded) return;
  statusLoaded = true;
  const d = statusStore();
  absorbStatus(d.loadSync(null));
  // On the database the synchronous read is only the fallback: the row
  // arrives here, so a boot that calls this early has it before any reader.
  // A read that outlasts its retries lands later through onLoad (the
  // document's background re-read), so the word never stays stale on it.
  // A status saved while the row is unread is refused; it is saved again
  // (merged over the stored one) once the row arrives.
  if (d.backend === "pg") statusReady = trackStoreReady(d.load(null, { onLoad: (saved) => { absorbStatus(saved); if (statusDirty) { statusDirty = false; saveStatus(); } } }).then(() => {}, () => {}));
}
// Another replica's run: each process reads the stored status once at boot, so
// a replica that did not run the latest backup kept the earlier result and the
// alarm word differed by which replica answered. A read at most every
// STATUS_REFRESH_MS adopts the stored status when it records a later attempt.
const STATUS_REFRESH_MS = 60_000;
let statusRefreshedAt = 0;
let statusRefreshing = null;
export function adoptNewerStatus(saved) {
  if (!saved || typeof saved !== "object" || running) return false;
  const theirs = Date.parse(saved.lastAttempt || "");
  const ours = Date.parse(status.lastAttempt || "");
  if (!Number.isFinite(theirs) || (Number.isFinite(ours) && theirs <= ours)) return false;
  for (const k of Object.keys(status)) if (k in saved) status[k] = saved[k];
  if (saved.encrypted !== undefined) status.encrypted = saved.encrypted;
  return true;
}
function refreshStatus(now = Date.now(), { force = false } = {}) {
  const d = statusStore();
  if (d.backend !== "pg" || statusRefreshing || (!force && now - statusRefreshedAt < STATUS_REFRESH_MS)) return statusRefreshing;
  statusRefreshedAt = now;
  statusRefreshing = d.read({ quiet: true })
    .then((r) => { if (r?.ok && r.exists) adoptNewerStatus(r.body); }, () => {})
    .finally(() => { statusRefreshing = null; });
  return statusRefreshing;
}
/** True while the database copy of the status has not been read (the word is unknown, not stale). */
function statusUnread() {
  const d = statusStore();
  return d.backend === "pg" && !d.loaded;
}
/** Settles once the persisted status has been read (immediately in file
 *  mode). Does not start the read: startBackupScheduler does, at boot. */
export const backupStatusLoaded = () => statusReady;
function saveStatus() {
  if (statusUnread()) { statusDirty = true; return; } // saved once the stored status is read
  void statusStore().save(status); // best-effort; a failed save is re-sent by the document
}
/** The bytes the last run sent (gzip, before encryption), or null before any run here. */
const lastRunBytes = () => (Array.isArray(status.lastUploaded) && status.lastAttempt ? status.lastUploaded.reduce((a, u) => a + (Number(u?.gzBytes) || 0), 0) : null);
export const backupStatus = () => { loadStatus(); refreshStatus(); return { ...status, lastRunBytes: lastRunBytes(), configured: backupConfigured(), encryptionKey: encKeyState(), vault: vaultWords() }; };

// The backup alarm as one word, never a number (/api/gateway-status; the
// heartbeat pages on held / failed / stale / unencrypted / unconfigured /
// not-expiring / unproven):
//   off     BACKUP_S3_* not configured (a FREE_MODE boot, a self-host, any
//           boot with no state database): nothing to page about
//   unconfigured  BACKUP_S3_* not configured in production with a state
//           database (backupExpected): the database is not being backed up
//   failed  the last run threw (nothing or only part went up)
//   held    the last run left a state table without an offsite copy
//   stale   no successful run within BACKUP_STALE_HOURS (26: one nightly
//           window plus slack), including none at all since configured
//   unencrypted  BACKUP_ENCRYPTION_KEY unset in production (backupProduction):
//           the runs succeed but every object goes up as plain gzip
//   not-expiring  a night older than BACKUP_KEEP_DAYS plus two days is still
//           stored in the backup bucket (the last run's retention reading)
//           or in the vault (its oldest night): the storage's lifecycle rule
//           that keeps the published retention period is missing
//   unproven no vault is configured (BACKUP_VAULT_S3_* unset) on a boot whose
//           backup is expected (backupExpected), or one is configured and its copy or its
//           monthly restore drill is not current: the job's status object is
//           missing, older than BACKUP_VAULT_STALE_HOURS or holds no night
//           from the last two days, the last drill failed, no drill passed
//           within BACKUP_DRILL_STALE_DAYS, the vault could not be read for
//           six hours, or the credential here can write to the vault
//   ok      the last run succeeded and is recent
//   unknown the stored status has not been read yet (database unreachable)
//           and this process has not run a backup: no page either way
// A key that is set but does not parse reads failed at once: every run
// refuses it, so the word does not wait for the next nightly run to say so.
// Production is the image's NODE_ENV=production (the Dockerfile sets it, and
// the PostHog, PoW, stats and tweet-queue guards read the same thing) or the
// platform's own environment name, which Railway sets on every deployment
// whatever the image does; never a FREE_MODE boot.
export function backupProduction(env = process.env) {
  return isProductionEnv(env);
}
/** A boot whose missing bucket is a fault: production, with a state database to back up. */
export function backupExpected(env = process.env) {
  return backupProduction(env) && stateDbEnabled(env);
}
export function backupAlarmStatus(now = Date.now()) {
  if (!backupConfigured()) return backupExpected() ? "unconfigured" : "off";
  const keyState = encKeyState();
  if (keyState === "invalid") return "failed";
  loadStatus();
  refreshStatus(now);
  if (statusUnread() && !status.lastAttempt) return "unknown";
  const result = status.lastResult || (status.lastAttempt ? (status.lastError ? "failed" : "ok") : null);
  if (result === "failed" || result === "held") return result;
  const staleMs = backupStaleHours() * 3600_000;
  const last = Date.parse(status.lastSuccess || "");
  if (!Number.isFinite(last) || now - last > staleMs) return "stale";
  if (keyState === "unset" && backupProduction()) return "unencrypted";
  if (status.retention === "not-expiring" || (vaultConfigured() && vaultWords(now).retention === "not-expiring")) return "not-expiring";
  if (vaultUnproven(now)) return "unproven";
  return "ok";
}

/** The backup entry on /api/gateway-status: one word publicly; for the
 *  operator, whether the lifecycle rule is in place, whether this process's
 *  credential can delete, when the last run succeeded and how much it sent
 *  and the bucket holds, and the vault's words (configured or not, its copy,
 *  its last restore drill's date, night and result). */
export function backupGatewayStatus({ full = false, now = Date.now() } = {}) {
  const word = backupAlarmStatus(now);
  if (!full) return { status: word };
  return { status: word, retention: status.retention ?? null, deleteRefused: status.deleteRefused ?? null, lastSuccess: status.lastSuccess ?? null, lastRunBytes: lastRunBytes(), storedBytes: status.storedBytes ?? null, vault: vaultWords(now) };
}

let running = false;
export async function runBackup({ log = console.log } = {}) {
  if (!backupConfigured()) return { skipped: "not configured (BACKUP_S3_* unset)" };
  if (running) return { skipped: "already running" };
  running = true;
  loadStatus();
  status.lastAttempt = new Date().toISOString();
  runRetries = 0;
  retryLog = log;
  const c = cfg();
  const day = status.lastAttempt.slice(0, 10);
  const tmp = mkdtempSync(join(tmpdir(), "a402-backup-"));
  try {
    if (encKeyState() === "invalid") throw new Error(ENC_KEY_INVALID);
    // Bill guard BEFORE any upload: if the bucket already holds more than
    // the cap, something is wrong (retention broken, foreign writes) — stop
    // and surface rather than keep paying.
    const existing = await listAll("backups/");
    const storedBytes = existing.reduce((a, o) => a + o.size, 0);
    status.storedBytes = storedBytes;
    if (storedBytes > c.maxTotalGb * 1024 ** 3) {
      throw new Error(`bucket holds ${(storedBytes / 1024 ** 3).toFixed(1)}GB > BACKUP_MAX_TOTAL_GB=${c.maxTotalGb} - refusing to add more; investigate retention`);
    }

    let budget = c.maxRunMb * 1024 * 1024;
    const uploaded = [], held = [];
    const shipped = []; // what the manifest lists: key, bytes, sha256 of the stored bytes, rows of a state table
    // Encrypt (when a key is set), check the budget, upload. Returns false
    // when the object was held over budget.
    const ship = async (gz, objName, name, extra = {}) => {
      let up = gz, suffix = ".gz";
      if (c.encKey) {
        const enc = gz + ".enc";
        privateWriteAtomic(enc, encryptBackupBuffer(readFileSync(gz), c.encKey));
        rmSync(gz, { force: true });
        up = enc; suffix = ".gz.enc";
      }
      const bytes = statSync(up).size;
      if (bytes > budget) {
        held.push({ name, reason: `over budget (${(bytes / 1e6).toFixed(1)}MB compressed, ${(budget / 1e6).toFixed(1)}MB left)` });
        rmSync(up, { force: true });
        return false;
      }
      const key = `backups/${day}/${objName}${suffix}`;
      const sha256 = await fileSha256(up);
      const res = await s3("PUT", key, { body: () => createReadStream(up), contentLength: bytes });
      if (!res.ok) throw new Error(`upload ${key} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      budget -= bytes;
      uploaded.push({ name, gzBytes: bytes, encrypted: Boolean(c.encKey), ...extra });
      shipped.push({ key, bytes, sha256, ...(extra.rows !== undefined ? { rows: extra.rows } : {}) });
      rmSync(up, { force: true });
      return true;
    };

    // The state database (src/state-db.js) FIRST: once the stores leave the
    // volume it is the only copy of the money ledgers, so it takes the run
    // budget before any volume file. Every table is read inside ONE
    // repeatable-read transaction (stageStateTables), so the objects are one
    // consistent snapshot, staged to the temp dir before anything uploads.
    // Each table goes up as gzip'd NDJSON under state/, beside a schema
    // object (state/_schema.json) that lets scripts/state-restore.js create
    // the tables in an empty database. Restore: scripts/state-restore.js
    // --dir <day>/state, or scripts/backup-restore.js --state-dir (or on one
    // state/ object).
    const heldState = [];
    if (stateDbEnabled()) {
      let staged = null;
      try { staged = await stageStateTables(join(tmp, "state")); }
      catch (e) { held.push({ name: "state/*", reason: `snapshot failed: ${String(e?.message || e).slice(0, 120)}` }); heldState.push("state/*"); }
      if (staged) {
        for (const f of staged.failed) { const name = `state/${f.table}.ndjson`; held.push({ name, reason: `stage failed: ${f.error}` }); heldState.push(name); }
        if (!(await ship(staged.schemaFile, "state/_schema.json", "state/_schema.json"))) heldState.push("state/_schema.json");
        for (const t of orderStateTables(staged.tables)) {
          const name = `state/${t.table}.ndjson`;
          if (!(await ship(t.file, name, name, { rows: t.rows }))) heldState.push(name);
        }
      }
    }

    // Volume files. With the state database on, a missing data dir is what
    // /data is once the volume is removed: an empty file plan, not a failure.
    const plan = backupPlan();
    if (plan.error && !(plan.missing && stateDbEnabled())) throw new Error(`data dir unreadable: ${plan.error}`);
    const candidates = plan.error ? [] : plan.files.filter((f) => !f.excluded);
    order(candidates);
    for (const f of candidates) {
      const src = join(c.dataDir, f.name);
      const objName = f.dir ? `${f.name}.ndjson` : f.name;
      const gz = join(tmp, objName + ".gz");
      try {
        if (f.dir) await stageDir(src, f.name, gz);
        else await stageCopy(src, f.name, gz, tmp);
      } catch (e) {
        held.push({ name: f.name, reason: `stage failed: ${e.message}` });
        continue;
      }
      await ship(gz, objName, f.name);
    }

    // Retention is the bucket's lifecycle rule, never a delete from here.
    // What is read here is only whether that rule is in place: a day older
    // than keepDays plus the rule's own slack (it runs at midnight UTC, and a
    // day's objects are written in the nightly hour) still stored means it
    // is not, and the operator view says so.
    const retention = retentionWord(existing, { keepDays: c.keepDays, now: Date.now() });

    // The manifest goes up LAST, and only for a night whose state tables all
    // went up: its presence marks a complete night. The vault job copies a
    // night only once its manifest is there, checks every object it lists
    // against its digest, and the monthly restore drill holds each restored
    // table to the row count the manifest records.
    if (!heldState.length) {
      const manifest = { format: MANIFEST_FORMAT, day, at: new Date().toISOString(), encrypted: Boolean(c.encKey), objects: shipped };
      const plain = gzipSync(Buffer.from(JSON.stringify(manifest)));
      const body = c.encKey ? encryptBackupBuffer(plain, c.encKey) : plain;
      const res = await s3("PUT", manifestKey(day, Boolean(c.encKey)), { body });
      if (!res.ok) throw new Error(`upload ${manifestKey(day, Boolean(c.encKey))} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }

    // Whether this process's credential can delete: one sentinel object under
    // its own prefix, written and then deleted. Never a backup key.
    status.deleteRefused = await probeDeleteRefused(c);

    status.lastUploaded = uploaded;
    status.encrypted = Boolean(c.encKey);
    status.lastHeld = held;
    status.lastHeldState = heldState;
    status.retention = retention;
    status.lastRetries = runRetries;
    const summary = `day=${day} uploaded=${uploaded.length} (${(uploaded.reduce((a, u) => a + u.gzBytes, 0) / 1e6).toFixed(1)}MB gz) held=${held.length} retention=${retention} stored=${(storedBytes / 1e6).toFixed(0)}MB${runRetries ? ` retries=${runRetries}` : ""}`;
    // A state table that did not go up leaves the database without an offsite
    // copy of it: that is a failed run, named, never a quiet success.
    if (heldState.length) {
      const error = `state tables held: ${heldState.join(", ")}`;
      status.lastError = `${new Date().toISOString()} ${error.slice(0, 300)}`;
      status.lastResult = "held";
      log(`[backup] INCOMPLETE ${summary} - ${error}`);
      return { ok: false, error, day, uploaded, held, heldState, retention, retries: runRetries };
    }
    status.lastSuccess = new Date().toISOString();
    status.lastError = null;
    status.lastResult = "ok";
    log(`[backup] OK ${summary}`);
    return { ok: true, day, uploaded, held, heldState, retention, manifest: manifestKey(day, Boolean(c.encKey)), retries: runRetries };
  } catch (e) {
    status.lastRetries = runRetries;
    status.lastError = `${new Date().toISOString()} ${String(e.message).slice(0, 260)}${credentialHint(e.message)}`;
    status.lastResult = "failed";
    log(`[backup] FAILED: ${e.message}`);
    return { ok: false, error: String(e.message), retries: runRetries };
  } finally {
    retryLog = () => {};
    saveStatus();
    rmSync(tmp, { recursive: true, force: true });
    running = false;
  }
}

/** The tables in the state schema (names only, from the catalog). */
export async function stateTables() {
  const r = await stateQuery("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name", [stateDbSchema()]);
  return r.rows.map((x) => String(x.table_name)).filter((t) => TABLE_RE.test(t));
}
const TABLE_RE = /^[a-z_][a-z0-9_]*$/;
// Live locks: never backed up, never restored.
const STATE_SKIP = new Set(["leases"]);
// Rows left out of a table's backup: an A2A task lives for minutes
// (src/a2a-store.js), so no copy of it is made to outlast it.
const STATE_ROWS_KEPT = { records: " WHERE t.collection <> 'a2a-tasks'" };
// Rows per FETCH. A cursor page is held in memory whole (rows, then their
// JSON text), so a table whose single rows can be very large reads a few at a
// time: one documents row is a whole store (two 150 MB documents in one page
// took the process past 600 MB), a records row can be a delivered report.
// Every other table keeps the caller's page.
const STATE_PAGE_ROWS = { documents: 1, records: 200 };
export const statePageRows = (table, dflt = 5000) => Math.min(dflt, STATE_PAGE_ROWS[table] ?? dflt);
// The money ledgers go up first when the budget is tight; the rest follow
// smallest first.
const STATE_PRIORITY = ["refunds", "sales", "sale_feedback", "records", "decide_ledger_credits", "decide_ledger_runs", "decide_ledger_decisions", "decide_ledger_seller_spend", "decide_ledger_feedback", "revenue_transfers", "revenue_cursors", "stripe_shadow", "documents", "log_lines", "imports"];
function orderStateTables(tables) {
  return [...tables].sort((a, b) => {
    const pa = STATE_PRIORITY.indexOf(a.table), pb = STATE_PRIORITY.indexOf(b.table);
    if (pa !== -1 || pb !== -1) return (pa === -1 ? 1e9 : pa) - (pb === -1 ? 1e9 : pb);
    return a.bytes - b.bytes;
  });
}

/** Run fn(client) inside one REPEATABLE READ READ ONLY transaction on a
 *  dedicated connection: every read in it sees the same snapshot. It runs
 *  in withStateTx, so a connection that drops mid-snapshot is an error the
 *  caller sees (never an uncaught one) and the client is discarded.
 *  Between FETCHes the client waits on gzip and the disk, so the pool's
 *  idle-in-transaction limit (30 s) is raised for this transaction only:
 *  past it Postgres ended the session mid-stage and the whole snapshot
 *  failed ("Client has encountered a connection error and is not
 *  queryable"). Both the idle limit and the statement limit (one FETCH of a
 *  very large row) are the backup's own (STATE_DB_BACKUP_STATEMENT_TIMEOUT_MS),
 *  so a stalled snapshot still ends; the client-side read limit follows.
 *  Both are SET LOCAL: no other transaction's limits change. */
async function withSnapshot(fn) {
  if (!stateDbEnabled()) throw new Error("state database not configured");
  const ms = stateDbTimeouts().backupStatementMs;
  return withStateTx(async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    return fn(client);
  }, { timeoutMs: ms, idleTxMs: ms });
}

/** Wait for `out` to drain; rejects if it errors or closes first (a gzip or
 *  file stream destroyed by a full disk never drains). */
export function waitDrain(out) {
  if (out.destroyed || out.closed) return Promise.reject(out.errored || new Error("stream closed before drain"));
  return new Promise((resolve, reject) => {
    const done = (err) => {
      out.off("drain", onDrain); out.off("error", onError); out.off("close", onClose);
      if (err) reject(err); else resolve();
    };
    const onDrain = () => done();
    const onError = (e) => done(e || new Error("stream error before drain"));
    const onClose = () => done(out.errored || new Error("stream closed before drain"));
    out.on("drain", onDrain); out.on("error", onError); out.on("close", onClose);
  });
}

/** Stream one table through a server-side cursor into gzip'd NDJSON (one
 *  row_to_json object per line). The row is read as TEXT, so no value passes
 *  through a JavaScript number: a bigint above 2^53 is written exactly. */
async function stageOnClient(client, schema, table, gzPath, pageRows, onPage = null, deadline = Infinity) {
  if (!TABLE_RE.test(table)) throw new Error("bad table name");
  const out = createGzip({ level: 6 });
  const done = pipeline(out, privateWriteStream(gzPath));
  done.catch(() => {}); // seen by the await below; a stream that dies mid-FETCH is no unhandled rejection
  let n = 0;
  try {
    await client.query(`DECLARE a402_backup_cur NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS r FROM ${schema}.${table} t${STATE_ROWS_KEPT[table] || ""}`);
    for (;;) {
      const page = await client.query(`FETCH ${Math.max(1, Math.floor(pageRows))} FROM a402_backup_cur`);
      for (const row of page.rows) {
        if (!out.write(row.r + "\n")) await waitDrain(out);
        n++;
      }
      if (onPage) await onPage(client, table, out);
      if (page.rows.length === 0) break;
      if (Date.now() > deadline) throw new Error("snapshot time limit reached");
    }
    await client.query("CLOSE a402_backup_cur");
  } finally {
    out.end();
    await done;
  }
  return n;
}

/** The DDL to recreate every table in the schema from the catalog: columns
 *  (serial and identity columns as such), constraints and indexes, with the
 *  schema name left as {{schema}} for the restore to fill in. */
async function captureSchema(client, schema, tables) {
  const out = { format: "a402-state-schema-v1", tables: [] };
  for (const table of tables) {
    const rel = `${schema}.${table}`;
    const cols = (await client.query(`
      SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull,
             pg_get_expr(d.adbin, d.adrelid) AS dflt, a.attidentity AS identity
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [rel])).rows;
    const serialOf = { bigint: "BIGSERIAL", integer: "SERIAL", smallint: "SMALLSERIAL" };
    const colDefs = cols.map((col) => {
      const q = `"${col.name.replace(/"/g, '""')}"`;
      if (col.dflt && /^nextval\(/.test(col.dflt) && serialOf[col.type]) return `${q} ${serialOf[col.type]}${col.notnull ? " NOT NULL" : ""}`;
      const ident = col.identity === "a" ? " GENERATED ALWAYS AS IDENTITY" : col.identity === "d" ? " GENERATED BY DEFAULT AS IDENTITY" : "";
      return `${q} ${col.type}${col.notnull ? " NOT NULL" : ""}${col.dflt && !ident ? ` DEFAULT ${col.dflt}` : ""}${ident}`;
    });
    const cons = (await client.query(`SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND contype IN ('p', 'u', 'c', 'x') ORDER BY conname`, [rel])).rows;
    const consDefs = cons.map((k) => `CONSTRAINT "${k.name.replace(/"/g, '""')}" ${k.def}`);
    const idx = (await client.query(`
      SELECT i.indexname AS name, i.indexdef AS def FROM pg_indexes i
       WHERE i.schemaname = $1 AND i.tablename = $2
         AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = $3::regclass AND k.conname = i.indexname)
       ORDER BY i.indexname`, [schema, table, rel])).rows;
    const onSchema = new RegExp(` ON (ONLY )?${schema}\\.`);
    out.tables.push({
      name: table,
      create: `CREATE TABLE IF NOT EXISTS {{schema}}.${table} (\n  ${[...colDefs, ...consDefs].join(",\n  ")}\n)`,
      indexes: idx.map((i) => i.def.replace(/^CREATE (UNIQUE )?INDEX /, "CREATE $1INDEX IF NOT EXISTS ").replace(onSchema, " ON $1{{schema}}.")),
    });
  }
  return out;
}

/** Stage every state table (or `tables`) into `dir` as gzip'd NDJSON, all
 *  read inside one repeatable-read transaction: one consistent snapshot of
 *  the whole database, written to disk before anything uploads. A table that
 *  fails to stage is reported in `failed` and the others still stage. Also
 *  writes the schema object (`schemaFile`). `onPage(client, table, out)`, a
 *  test hook, is awaited after each page is written (a slow or full disk).
 *  The whole snapshot has a time limit (STATE_DB_BACKUP_TOTAL_TIMEOUT_MS,
 *  30 min): an open snapshot holds back Postgres cleanup for as long as it
 *  runs, so past the limit the table in progress and every table not yet
 *  staged are reported failed (the run reads held) and the snapshot ends. */
export async function stageStateTables(dir, { pageRows = 5000, tables = null, onPage = null } = {}) {
  ensurePrivateDir(dir); // every staged part holds the whole database: private to this user (src/private-file.js)
  const schema = stateDbSchema();
  const deadline = Date.now() + stateDbTimeouts().backupTotalMs;
  return withSnapshot(async (client) => {
    const names = (tables || (await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name", [schema])).rows.map((x) => String(x.table_name)))
      .filter((t) => TABLE_RE.test(t) && !STATE_SKIP.has(t));
    const staged = [], failed = [];
    for (const table of names) {
      const file = join(dir, `state-${table}.ndjson.gz`);
      if (Date.now() > deadline) { failed.push({ table, error: "snapshot time limit reached" }); continue; }
      await client.query("SAVEPOINT a402_table");
      try {
        const rows = await stageOnClient(client, schema, table, file, statePageRows(table, pageRows), onPage, deadline);
        await client.query("RELEASE SAVEPOINT a402_table");
        staged.push({ table, file, rows, bytes: statSync(file).size });
      } catch (e) {
        await client.query("ROLLBACK TO SAVEPOINT a402_table");
        rmSync(file, { force: true });
        failed.push({ table, error: String(e?.message || e).slice(0, 120) });
      }
    }
    const schemaDoc = await captureSchema(client, schema, staged.map((t) => t.table));
    const schemaFile = join(dir, "state-_schema.json.gz");
    privateWriteAtomic(schemaFile, gzipSync(Buffer.from(JSON.stringify(schemaDoc))));
    return { tables: staged, failed, schemaFile };
  });
}

/** Stage one state table as gzip'd NDJSON (its own snapshot transaction,
 *  read through a cursor so a large table never sits in memory at once). */
export async function stageStateTable(table, gzPath, { pageRows = 5000 } = {}) {
  if (!TABLE_RE.test(table)) throw new Error("bad table name");
  const schema = stateDbSchema();
  return withSnapshot((client) => stageOnClient(client, schema, table, gzPath, statePageRows(table, pageRows)));
}

/** Stage a directory store as one gzip'd NDJSON bundle: {"path","body"} per
 *  regular file (JSON records are read as text; a file that changes under us
 *  is skipped, never half-read). Restore: scripts/backup-restore.js. */
async function stageDir(srcDir, name, gzPath) {
  const out = createGzip({ level: 6 });
  const done = pipeline(out, privateWriteStream(gzPath));
  done.catch(() => {}); // seen by the await below; a stream that dies mid-FETCH is no unhandled rejection
  let n = 0;
  for (const f of readdirSync(srcDir)) {
    if (EXCLUDE.some((re) => re.test(f))) continue;
    if (++n > DIR_BUNDLE_MAX_FILES) break;
    let body;
    try { const st = statSync(join(srcDir, f)); if (!st.isFile()) continue; body = readFileSync(join(srcDir, f), "utf8"); } catch { continue; }
    if (!out.write(JSON.stringify({ path: `${name}/${f}`, body }) + "\n")) await waitDrain(out);
  }
  out.end();
  await done;
}

/** Stage one file into the temp dir as gzip. SQLite files go through the
 *  online backup API (consistent under live writers); everything else is a
 *  plain stream copy. Never touches /data for scratch space. */
async function stageCopy(src, name, gzPath, tmp) {
  if (/\.(db|sqlite3?)$/i.test(name)) {
    const { default: Database } = await import("better-sqlite3");
    const raw = join(tmp, name + ".raw");
    const db = new Database(src, { readonly: true });
    try { await db.backup(raw); } finally { db.close(); }
    await pipeline(createReadStream(raw), createGzip({ level: 6 }), privateWriteStream(gzPath));
    rmSync(raw, { force: true });
  } else {
    await pipeline(createReadStream(src), createGzip({ level: 6 }), privateWriteStream(gzPath));
  }
}

// ---------------------------------------------------------------------------
// Nightly scheduler: a 10-minute tick that fires once per UTC day inside the
// configured hour. The day is taken from the STORED status, read under the
// lease: lastDay alone is per process, and with two replicas each one would
// run the same night's backup. A restart inside the hour reads the stored
// attempt the same way. (A second run would be safe, date-keyed objects
// overwrite, so the stored read only saves the duplicate work.)
let lastDay = null;
let scheduledTick = null;
/** Run one scheduler tick now (tests): the same function the interval calls. */
export const backupNightlyTick = () => (scheduledTick ? scheduledTick() : Promise.resolve({ skipped: "no scheduler" }));
export function startBackupScheduler({ log = console.log } = {}) {
  // Read the persisted status now, not at the first operator read: on the
  // database the first synchronous read is only the fallback (null).
  try { loadStatus(); } catch { /* best-effort: a status read never blocks boot */ }
  if (!backupConfigured()) {
    log("[backup] not configured (BACKUP_S3_* unset) - nightly offsite backup disabled, plan endpoint still live");
    return null;
  }
  // The run itself is awaited under the lease, so two containers inside the
  // same hour do not both upload; the day is taken only once the lease is held.
  const nightly = leased("backup-nightly", { ttlMs: 60 * 60_000, log, failOpen: true }, async () => {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    if (now.getUTCHours() !== cfg().utcHour || lastDay === day) return;
    // Under the lease: the other replica may have taken this day already.
    // lastAttempt is written when a run STARTS (runBackup), so a run that
    // then fails still counts as the day's attempt and no sibling replica
    // retries it: one attempt per day, success or not, and a failed night
    // reads as failed on the status surfaces rather than being retried
    // against the same fault.
    try { await refreshStatus(now.getTime(), { force: true }); } catch { /* the stored status is advisory here */ }
    lastDay = day;
    if (String(status.lastAttempt || "").slice(0, 10) === day) return { skipped: "already attempted today" };
    await runBackup({ log }).catch((e) => log(`[backup] scheduler run threw: ${e.message}`));
  });
  scheduledTick = () => { refreshStatus(); void readVaultStatus().catch(() => {}); return nightly().catch(() => {}); };
  const timer = setInterval(scheduledTick, 10 * 60 * 1000);
  timer.unref?.(); // never keep the process alive for the backup timer
  if (vaultConfigured()) void readVaultStatus({ force: true }).catch(() => {}); // the first reading, not ten minutes in
  log(`[backup] nightly scheduler armed (UTC hour ${cfg().utcHour}, retention by the bucket lifecycle rule at ${cfg().keepDays} days, vault ${vaultConfigured() ? "read" : "off"}, run cap ${cfg().maxRunMb}MB, bill guard ${cfg().maxTotalGb}GB, ${cfg().encKey ? "AES-256-GCM client-side encryption ON" : encKeyState() === "invalid" ? `ERROR: ${ENC_KEY_INVALID}` : "WARNING: BACKUP_ENCRYPTION_KEY unset - objects upload as plain gzip"})`);
  return timer;
}
