#!/usr/bin/env node
// The durable copy of a large kept answer (src/idempotency-durable.js,
// src/idempotency-large.js) and the debt booked when a kept answer is lost
// anyway (src/idempotency.js sayNotKept).
//
// Before: a large answer lived only on the disk of the process that served
// it. After a deploy the same call sent again found the reference and no
// file: the answer could not be sent again, and nothing was owed for it.
//
// Offline. The bucket is scripts/lib/s3-stub.js (it checks every request's
// SigV4 signature), the replay store one local store shared by the "processes"
// (store instances with folders of their own), the refund ledger the real one
// in file mode in a temp folder. One section sends the same wire over a real
// loopback socket. Every negative assertion has a live control in this run.
// The clock the stores read is this suite's own (`skew` over the real one), so
// nothing here depends on the date it runs.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";
import { createServer } from "node:http";
import { connect } from "node:net";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { createS3Stub } from "./lib/s3-stub.js";

const TMP = mkdtempSync(join(tmpdir(), "idem-durable-"));
process.env.REFUND_DB_DIR = TMP;
for (const k of ["IDEM_LARGE_S3_ENDPOINT", "IDEM_LARGE_S3_BUCKET", "IDEM_LARGE_S3_KEY_ID", "IDEM_LARGE_S3_SECRET", "IDEM_LARGE_S3_REGION", "IDEM_LARGE_S3_ADDRESSING", "IDEM_LARGE_DURABLE", "IDEM_LARGE_DIR"]) delete process.env[k];

const ledger = await import("../src/refund-ledger.js");
const { createIdempotency, chargedReplayVerdict, RESEND_SERVED_NOTE } = await import("../src/idempotency.js");
const { createLocalIdempotencyStore, createIdempotencyStore } = await import("../src/idempotency-store.js");
const { withLargeAnswers, LARGE_REF, LARGE_KEY_SUFFIX, REPLAY_HOLD_BYTES, DURABLE_MAX_LIFE_MS } = await import("../src/idempotency-large.js");
const { lostAnswerDebt, KEPT_LOST_NOTE, KEPT_LOST_CUT_NOTE, KEPT_LOST_REASON, NOT_KEPT_HELD_SENTENCE } = await import("../src/idempotency-files.js");
const { publicRefundStatusOf } = await import("../src/refund-status-word.js");
const durableMod = await import("../src/idempotency-durable.js");
const { createDurableCopies, durableConfigOf, durableObjectKey, DURABLE_KEY_SUFFIX, DURABLE_MARK, DURABLE_OVERHEAD_BYTES, DURABLE_PREFIX, UPLOAD_GRACE_MS, SWEEP_PAST_MS } = durableMod;
const { s3Once, s3Target } = await import("../src/s3-wire.js");
const { isReviewHold, reviewHoldKind, planRefunds, REVIEW_HOLD } = await import("./refund-run.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`NOT OK - ${m}`); } };
setTimeout(() => { console.log("NOT OK - timed out"); process.exit(1); }, 540_000).unref();
const MiB = 1024 * 1024;
const until = (cond, deadlineMs = 30_000) => waitUntil(cond, { deadlineMs, stepMs: 10 });
const sha = (b) => createHash("sha256").update(b).digest("hex");
let dirN = 0;
const dirOf = (label) => join(mkdtempSync(join(TMP, `${label}-${++dirN}-`)), "w");
// The clock every store instance reads: the real one, moved by the suite.
let skew = 0;
const now = () => Date.now() + skew;

ledger.__resetRefunds();
const rows = (status = "all") => ledger.listRefunds({ status, limit: 500 });

// The store every "process" shares (the Redis of a deploy), with its writes seen.
const inner = createLocalIdempotencyStore();
const writes = []; // [key, body]
// `faults.on(key)`: how a read of a key goes wrong: "failed" (the store could not be read; get says null, as the
// shared store's does) or "missing" (nothing there yet). Unset: every read is the store's own.
const faults = { on: null, claimed: null };
const readShared = async (key) => { const f = faults.on?.(key); return f ? { body: null, failed: f === "failed" } : { body: await inner.get(key), failed: false }; };
const shared = { ...inner, read: readShared, get: async (key) => (await readShared(key)).body, claim: (...a) => { faults.claimed?.(a[0]); return inner.claim(...a); }, set: (k, b, ...rest) => { writes.push([k, b]); return inner.set(k, b, ...rest); } };
const markersWritten = () => writes.filter(([k, b]) => k.endsWith(DURABLE_KEY_SUFFIX) && b !== null).length;

const bucket = createS3Stub();
// Every request this process sends anywhere, counted before the stub sees it.
const realFetch = globalThis.fetch;
let outbound = 0; // requests to anything that is not this suite's own loopback server
globalThis.fetch = (input, init) => { const u = String(typeof input === "string" ? input : input?.url ?? input); if (!/^http:\/\/127\.0\.0\.1:/.test(u)) outbound++; return realFetch(input, init); };
bucket.install();

const stores = [];
const folderOf = new Map(); // store -> its folder
const processOf = (label, opts = {}) => { const dir = dirOf(label); const s = withLargeAnswers(shared, { dir, now, sweepEveryMs: 3_600_000, durable: bucket.cfg, ...opts }); stores.push(s); folderOf.set(s, dir); return s; };

// One "process": the real middleware on a store, with the server's own
// bookkeeping for a lost answer (lostAnswerDebt) on the real ledger, and the
// server's own rule for a charged answer served again (chargedReplayVerdict).
const servers = [];
const answerOf = (tag, mib = 3) => ({ model: "m", tag, data: tag.slice(0, 1).repeat(Math.ceil(mib * MiB)) });
const payHeaderOf = (n) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: "eip155:8453", scheme: "exact" }, payload: { signature: `0x${"5".repeat(130)}`, authorization: { from: `0x${"a".repeat(40)}`, to: `0x${"b".repeat(40)}`, value: "400000", nonce: `0x${String(n).padStart(64, "0")}` } } })).toString("base64");
const txOfPayment = (req) => `0x${sha(String(req.headers["payment-signature"])).slice(0, 64)}`;
async function serverOf(store) {
  const runs = { n: 0 }, replays = [];
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { if (/^Bearer a402_/.test(String(req.headers.authorization || ""))) { req.creditsSettled = true; req.creditsKeyId = "key-1"; } next(); });
  app.use(createIdempotency({
    isCatalogRoute: (req) => req.path.startsWith("/api/"), freeMode: false, store, contact: "operator@example.test",
    implicitReplay: () => true,
    lostAnswer: {
      rowOf: (req) => (req.creditsSettled
        ? { slug: "big", synthetic: false, requestId: null, network: "credits", payer: "key-1", tx: `credits-lost:${randomUUID()}`, wire: "credits", priceUsd: 0.25 }
        : { slug: "big", synthetic: false, requestId: null, network: "eip155:8453", payer: `0x${"a".repeat(40)}`, tx: txOfPayment(req), wire: "x402", priceUsd: 0.4 }),
      // The server's own booking (src/server.js bookLostAnswer): `held` is read from the row that stands.
      book: async (row, o) => { await ledger.recordRefundOwed(lostAnswerDebt(row, o)); return { held: publicRefundStatusOf(ledger.refundByEvidence(row.tx)) === "held" }; },
      standing: (row) => { const r = ledger.refundByEvidence(row.tx); return r ? publicRefundStatusOf(r) : null; },
    },
    onReplay: async (req, { charged }) => {
      replays.push(charged || null);
      if (!(charged && charged.tx)) return undefined;
      const v = await chargedReplayVerdict(charged.tx, { voidOnClaim: (tx) => ledger.voidOwedOnResend(tx, RESEND_SERVED_NOTE), rowOf: (tx) => ledger.refundByEvidenceFresh(tx) });
      return v.verdict === "serve" ? undefined : { serve: false, status: 402, body: { error: "payment_refunded" } };
    },
  }));
  app.post("/api/big/:tag", (req, res) => { runs.n++; res.json(answerOf(req.params.tag)); });
  app.post("/api/file/:tag", (req, res) => { runs.n++; res.type("application/pdf").send(fileOf(req.params.tag)); });
  // Answers too large to leave in one write: a client that hangs up after the first bytes cuts them short.
  app.post("/api/wide/:tag", (req, res) => { runs.n++; res.json(answerOf(req.params.tag, WIDE_MIB)); });
  app.post("/api/widefile/:tag", (req, res) => { runs.n++; res.type("application/pdf").send(Buffer.alloc(WIDE_MIB * MiB, req.params.tag.slice(0, 1))); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  /** `key`: an Idempotency-Key with a credits key; `pay`: a signed payment's number, with no key unless one is given. */
  const call = async (tag, { key = null, pay = null, file = false, route = null } = {}) => {
    const headers = { "content-type": "application/json" };
    if (pay !== null) headers["payment-signature"] = payHeaderOf(pay); else headers.authorization = "Bearer a402_ck_durablesuitekey00000000";
    if (key) headers["idempotency-key"] = key;
    const r = await fetch(`${base}/api/${route || (file ? "file" : "big")}/${tag}`, { method: "POST", headers, body: JSON.stringify({ q: tag }) });
    const h = createHash("sha256");
    const parts = [];
    let n = 0;
    for await (const c of r.body) { h.update(c); n += c.length; if (n <= 64 * 1024) parts.push(Buffer.from(c)); }
    let json = null;
    if (n <= 64 * 1024) { try { json = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { json = null; } }
    return { status: r.status, replay: r.headers.get("x-idempotent-replay"), replayed: r.headers.get("x-replayed-answer"), retryAfter: r.headers.get("retry-after"), n, sha: h.digest("hex"), json };
  };
  /** Sends the keyed call, reads the first bytes of its answer and hangs up: the answer is cut short on its way out. */
  const leave = async (route, tag, key) => {
    const body = JSON.stringify({ q: tag });
    const c = connect(server.address().port, "127.0.0.1");
    c.write(`POST /api/${route}/${tag} HTTP/1.1\r\nHost: x\r\ncontent-type: application/json\r\nauthorization: Bearer a402_ck_durablesuitekey00000000\r\nidempotency-key: ${key}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    await new Promise((r) => c.once("data", r));
    c.destroy();
  };
  return { store, runs, replays, call, leave };
}
const WIDE_MIB = 24;
const fileOf = (tag) => Buffer.alloc(2 * MiB, tag.slice(0, 1));
const shaOfAnswer = (tag) => sha(Buffer.from(JSON.stringify(answerOf(tag)), "utf8"));
/** Run `fn` (a first call on a process) and resolve the bucket objects it made, once its copy is there. */
const objectsMadeBy = async (proc, fn) => {
  const before = new Set(bucket.objects.keys()), put0 = proc.store.largeAnswers().durable.put, failed0 = proc.store.largeAnswers().durable.putFailed;
  const out = await fn();
  await until(() => { const d = proc.store.largeAnswers().durable; return d.put > put0 || d.putFailed > failed0; });
  return { out, made: [...bucket.objects.keys()].filter((k) => !before.has(k)) };
};

// ── 0. With the settings unset nothing leaves, and nothing is written that was not before ──
{
  const local = createLocalIdempotencyStore();
  const seen = [];
  const spied = { ...local, set: (k, b, ...rest) => { seen.push(k); return local.set(k, b, ...rest); } };
  ok(durableConfigOf() === null, "no bucket setting: no durable copy is configured");
  const plain = withLargeAnswers(spied, { dir: dirOf("unset") });
  const before = outbound, calls0 = bucket.calls;
  const big = answerOf("u");
  const size = Buffer.byteLength(JSON.stringify(big), "utf8");
  ok(await plain.set("k-unset", big, size) === true, "settings unset: a large answer is kept as before");
  const ref = (await local.get(`k-unset${LARGE_KEY_SUFFIX}`))?.[LARGE_REF];
  ok(ref && !Object.hasOwn(ref, "d") && !Object.hasOwn(ref, "at"), "settings unset: its reference carries exactly the fields it did (no `d`, no `at`)");
  const back = await plain.get("k-unset");
  ok(back && JSON.stringify(back).length === JSON.stringify(big).length, "settings unset: it is read back whole");
  await plain.drop("k-unset");
  await new Promise((r) => setTimeout(r, 50));
  ok(outbound === before && bucket.calls === calls0, `settings unset: fetch was never called (${outbound - before} requests)`);
  ok(!seen.some((k) => k.endsWith(DURABLE_KEY_SUFFIX)) && plain.keepsDurable === false && plain.keptState("k-unset") === null && !Object.hasOwn(plain.largeAnswers(), "durable"), "settings unset: no marker key is written, nothing is ever read as lost, and the counts carry no durable part");
  plain.stop();

  // The settings themselves.
  const set = (o) => { for (const [k, v] of Object.entries(o)) { if (v === null) delete process.env[k]; else process.env[k] = v; } };
  const four = { IDEM_LARGE_S3_ENDPOINT: "https://objects.example.test/", IDEM_LARGE_S3_BUCKET: "b", IDEM_LARGE_S3_KEY_ID: "id", IDEM_LARGE_S3_SECRET: "s" };
  set(four);
  const c = durableConfigOf();
  ok(c && c.endpoint === "https://objects.example.test" && c.region === "auto" && c.addressing === "path", "the four settings configure a copy: region auto and path-style addressing by default, as the backup bucket");
  for (const name of Object.keys(four)) { set({ [name]: null }); ok(durableConfigOf() === null, `${name} unset: no durable copy`); set(four); }
  set({ IDEM_LARGE_DURABLE: "off" }); ok(durableConfigOf() === null, "IDEM_LARGE_DURABLE=off is the kill switch"); set({ IDEM_LARGE_DURABLE: null });
  set({ IDEM_LARGE_S3_ENDPOINT: "http://objects.example.test" }); ok(durableConfigOf() === null, "an endpoint that is not https configures nothing"); set(four);
  set({ IDEM_LARGE_S3_ADDRESSING: "virtual" }); ok(durableConfigOf()?.addressing === "virtual", "IDEM_LARGE_S3_ADDRESSING=virtual selects virtual-hosted style"); set({ IDEM_LARGE_S3_ADDRESSING: null });
  // The one predicate copy reads (keptAnswerCopiesOn): the bucket settings AND a shared store named by REDIS_URL, read at call time.
  {
    const { keptAnswerCopiesOn } = durableMod;
    const had = process.env.REDIS_URL;
    ok(durableConfigOf() !== null && keptAnswerCopiesOn() === false, "keptAnswerCopiesOn: the bucket set and no REDIS_URL reads false");
    set({ REDIS_URL: "   " }); ok(keptAnswerCopiesOn() === false, "keptAnswerCopiesOn: a blank REDIS_URL reads false");
    set({ REDIS_URL: "redis://127.0.0.1:1" }); ok(keptAnswerCopiesOn() === true, "keptAnswerCopiesOn: the bucket and REDIS_URL set reads true");
    set({ IDEM_LARGE_DURABLE: "off" }); ok(keptAnswerCopiesOn() === false, "keptAnswerCopiesOn: IDEM_LARGE_DURABLE=off reads false"); set({ IDEM_LARGE_DURABLE: null });
    set({ IDEM_LARGE_S3_SECRET: null }); ok(keptAnswerCopiesOn() === false, "keptAnswerCopiesOn: a bucket setting missing reads false"); set(four);
    ok(keptAnswerCopiesOn({ REDIS_URL: "" }) === false && keptAnswerCopiesOn({ REDIS_URL: "redis://127.0.0.1:1" }) === true, "keptAnswerCopiesOn: a given environment's REDIS_URL is the one read");
    set({ REDIS_URL: had === undefined ? null : had });
  }
  // Configured, but the store is this process's alone (no Redis): the key of a copy would live nowhere another process reads.
  const alone = withLargeAnswers(createLocalIdempotencyStore(), { dir: dirOf("alone") });
  ok(alone.keepsDurable === false, "configured beside a store that is not shared: no copy is made");
  alone.stop();
  // A backup's bucket is never the copies' bucket: refused, said once with setting names only, and nothing is copied.
  {
    const { durableRefusalOf } = durableMod;
    const backup = { BACKUP_S3_ENDPOINT: "https://Objects.Example.test/", BACKUP_S3_BUCKET: "backups", BACKUP_S3_KEY_ID: "backup-key-id", BACKUP_S3_SECRET: "backup-secret-value" };
    const vault = { BACKUP_VAULT_S3_ENDPOINT: "https://vault.example.test", BACKUP_VAULT_S3_BUCKET: "vault" };
    const mine = (o) => ({ ...four, IDEM_LARGE_S3_KEY_ID: "copies-key-id", IDEM_LARGE_S3_SECRET: "copies-secret-value", IDEM_LARGE_S3_ADDRESSING: null, ...o });
    set({ ...backup, ...vault, REDIS_URL: "redis://127.0.0.1:1" });
    set(mine({ IDEM_LARGE_S3_BUCKET: "kept" }));
    ok(durableRefusalOf() === null && durableConfigOf()?.bucket === "kept", "control: another bucket on the backup's endpoint is accepted");
    set(mine({ IDEM_LARGE_S3_ENDPOINT: "https://other.example.test", IDEM_LARGE_S3_BUCKET: "backups" }));
    ok(durableRefusalOf() === null && durableConfigOf()?.bucket === "backups", "control: the same bucket name on another endpoint is accepted");
    const same = [
      ["the same endpoint and bucket", { IDEM_LARGE_S3_ENDPOINT: "https://objects.example.test", IDEM_LARGE_S3_BUCKET: "backups" }],
      ["a trailing slash and another case of the host", { IDEM_LARGE_S3_ENDPOINT: "https://OBJECTS.example.TEST///", IDEM_LARGE_S3_BUCKET: "backups" }],
      ["the default port and a trailing dot", { IDEM_LARGE_S3_ENDPOINT: "https://objects.example.test.:443/", IDEM_LARGE_S3_BUCKET: "backups" }],
      ["another case of the bucket", { IDEM_LARGE_S3_ENDPOINT: "https://objects.example.test", IDEM_LARGE_S3_BUCKET: "Backups" }],
      ["virtual-hosted addressing of the same bucket", { IDEM_LARGE_S3_ENDPOINT: "https://objects.example.test", IDEM_LARGE_S3_BUCKET: "backups", IDEM_LARGE_S3_ADDRESSING: "virtual" }],
      ["an endpoint whose host already names the backup bucket", { IDEM_LARGE_S3_ENDPOINT: "https://backups.objects.example.test", IDEM_LARGE_S3_BUCKET: "kept" }],
      ["the vault's bucket", { IDEM_LARGE_S3_ENDPOINT: "https://vault.example.test/", IDEM_LARGE_S3_BUCKET: "vault" }],
    ];
    for (const [label, o] of same) {
      set(mine(o));
      const why = durableRefusalOf();
      ok(typeof why === "string" && durableConfigOf() === null && /^IDEM_LARGE_S3_ENDPOINT and IDEM_LARGE_S3_BUCKET name the same bucket as BACKUP_(VAULT_)?S3_ENDPOINT and BACKUP_(VAULT_)?S3_BUCKET/.test(why), `${label}: refused, no durable copy is configured`);
    }
    // The backup naming its bucket in its endpoint's host, the copies naming it in path style.
    set({ BACKUP_S3_ENDPOINT: "https://backups.objects.example.test", BACKUP_S3_BUCKET: "nightly" });
    set(mine({ IDEM_LARGE_S3_ENDPOINT: "https://objects.example.test", IDEM_LARGE_S3_BUCKET: "backups" }));
    ok(typeof durableRefusalOf() === "string" && durableConfigOf() === null, "a backup endpoint whose host already names the bucket is the same bucket too");
    set(backup);
    // What the server does with it at boot: the store is built without a copy, and says why once.
    set(mine({ IDEM_LARGE_S3_ENDPOINT: "https://objects.example.test", IDEM_LARGE_S3_BUCKET: "backups" }));
    const said = [], warn = console.warn;
    console.warn = (...a) => { said.push(a.join(" ")); };
    let refused = null, second = null, calls0 = bucket.calls, out0 = outbound;
    try {
      const sharedKind = { ...createLocalIdempotencyStore(), kind: "shared" };
      refused = withLargeAnswers(sharedKind, { dir: dirOf("refused") });
      second = withLargeAnswers({ ...createLocalIdempotencyStore(), kind: "shared" }, { dir: dirOf("refused2") });
      const big = answerOf("z"), size = Buffer.byteLength(JSON.stringify(big), "utf8");
      await refused.set("k-refused", big, size);
      await new Promise((r) => setTimeout(r, 50));
    } finally { console.warn = warn; }
    const lines = said.filter((l) => l.startsWith("[idempotency-durable]"));
    ok(refused.keepsDurable === false && second.keepsDurable === false && !Object.hasOwn(refused.largeAnswers(), "durable") && refused.largeAnswers().kept === 1 && bucket.calls === calls0 && outbound === out0, `a refused configuration makes no copy and sends nothing, and the answer is still kept on this disk (${refused.largeAnswers().kept} kept, ${outbound - out0} requests)`);
    ok(lines.length === 1 && /durable copies of large kept answers are OFF: IDEM_LARGE_S3_ENDPOINT and IDEM_LARGE_S3_BUCKET name the same bucket as BACKUP_S3_ENDPOINT and BACKUP_S3_BUCKET/.test(lines[0]), `the log says why exactly once a process, whatever number of stores is built (${lines.length} lines: ${lines[0] || "none"})`);
    ok(!/objects\.example|backups|copies-key-id|copies-secret-value|backup-key-id|backup-secret-value/i.test(lines.join("\n")), "the line carries setting names only: no endpoint, bucket name, key id or secret");
    refused.stop(); second.stop();
    // Control: the same boot with a bucket of its own builds the copy and says nothing.
    set(mine({ IDEM_LARGE_S3_ENDPOINT: "https://objects.example.test", IDEM_LARGE_S3_BUCKET: "kept" }));
    const said2 = [];
    console.warn = (...a) => { said2.push(a.join(" ")); };
    let accepted = null;
    try { accepted = withLargeAnswers({ ...createLocalIdempotencyStore(), kind: "shared" }, { dir: dirOf("accepted") }); } finally { console.warn = warn; }
    ok(accepted.keepsDurable === true && !said2.some((l) => /are OFF/.test(l)), "control: with a bucket of its own the same boot makes copies and logs no refusal");
    accepted.stop();
    // One rule for the page and the store: for every REDIS_URL, the store
    // builds copies exactly when keptAnswerCopiesOn() says they are made. A
    // whitespace-only value names no store, so neither says yes.
    {
      const { keptAnswerCopiesOn } = durableMod;
      const agree = [];
      for (const url of [null, "", " ", "   ", "\t\n", "redis://127.0.0.1:1", "  redis://127.0.0.1:1  "]) {
        set({ REDIS_URL: url });
        const built = withLargeAnswers({ ...createLocalIdempotencyStore(), kind: "shared" }, { dir: dirOf(`rule${agree.length}`) });
        agree.push([JSON.stringify(url), keptAnswerCopiesOn(), built.keepsDurable]);
        built.stop();
      }
      ok(agree.every(([, said, built]) => said === built), `the store builds copies exactly when keptAnswerCopiesOn() reads true, for every REDIS_URL (${agree.map((r) => r.join(":")).join(" ")})`);
      ok(agree.filter(([, said]) => said).length === 2 && agree.slice(0, 5).every(([, said, built]) => said === false && built === false), "a REDIS_URL that is unset, empty or only whitespace makes no copy and names none");
      const src = readFileSync(new URL("../src/idempotency-large.js", import.meta.url), "utf8");
      ok(!/process\.env\.REDIS_URL/.test(src) && /store\.kind === "shared" && keptAnswerCopiesOn\(\) \? durableConfigOf\(\) : null/.test(src), "src/idempotency-large.js reads no REDIS_URL of its own: it asks the exported predicate");
      set({ REDIS_URL: "redis://127.0.0.1:1" });
    }
    set({ IDEM_LARGE_DURABLE: "off" }); set(mine({ IDEM_LARGE_S3_ENDPOINT: "https://objects.example.test", IDEM_LARGE_S3_BUCKET: "backups" }));
    ok(durableConfigOf() === null, "the kill switch still wins over a refused configuration");
    set({ IDEM_LARGE_DURABLE: null, REDIS_URL: null, IDEM_LARGE_S3_ADDRESSING: null, ...Object.fromEntries(Object.keys({ ...backup, ...vault }).map((k) => [k, null])) });
  }
  set(Object.fromEntries(Object.keys(four).map((k) => [k, null])));
}

// ── 1. The wire: both ways of naming the bucket are signed as sent ──────────
{
  const p = s3Target({ endpoint: "https://objects.example.test", bucket: "kept", addressing: "path" }, "kept/v1/1-a");
  const v = s3Target({ endpoint: "https://objects.example.test", bucket: "kept", addressing: "virtual" }, "kept/v1/1-a");
  ok(p.host === "objects.example.test" && p.path === "/kept/kept/v1/1-a" && p.origin === "https://objects.example.test", "path style: the bucket is the first path segment (what the backup sends)");
  ok(v.host === "kept.objects.example.test" && v.path === "/kept/v1/1-a" && v.origin === "https://kept.objects.example.test", "virtual-hosted style: the bucket is in the host");
  const vb = createS3Stub({ endpoint: "https://virtual.example.test", bucket: "vkept", addressing: "virtual" });
  vb.install();
  try {
    const put = await s3Once("PUT", "kept/v1/9-x", { body: Buffer.from("abc"), c: vb.cfg });
    const list = await s3Once("GET", "", { query: `list-type=2&prefix=${encodeURIComponent(DURABLE_PREFIX)}`, c: vb.cfg });
    const xml = await list.text();
    ok(put.status === 200 && list.status === 200 && xml.includes("<Key>kept/v1/9-x</Key>") && vb.state.badSignatures === 0, "virtual-hosted style: a PUT and a list verify against the signature a bucket recomputes");
    const wrong = await s3Once("GET", "kept/v1/9-x", { c: { ...vb.cfg, secret: "another" } });
    ok(wrong.status === 403 && vb.state.badSignatures === 1, "control: the stub refuses a request signed with another secret");
  } finally { vb.restore(); }
}

// ── 2. A restart: another process replays the answer from its durable copy ──
const A = await serverOf(processOf("A"));
let lostKeyObject = null, lostTx = null;
{
  const B = await serverOf(processOf("B"));
  const first = await objectsMadeBy(A, () => A.call("restart", { key: "k-restart" }));
  ok(first.out.status === 200 && A.runs.n === 1 && first.made.length === 1 && first.made[0].startsWith(DURABLE_PREFIX), `the first call runs once and its copy lands in the bucket under ${DURABLE_PREFIX}`);
  const obj = bucket.bytesOf(first.made[0]);
  const plainText = Buffer.from(JSON.stringify(answerOf("restart")), "utf8");
  ok(obj.length === plainText.length + DURABLE_OVERHEAD_BYTES && obj.subarray(0, 8).toString("latin1") === "A402IDM1", "the object is the answer's length plus its header and tag, under the format's magic");
  const run = Buffer.from("r".repeat(64));
  const dirA = folderOf.get(A.store);
  const localBytes = readFileSync(join(dirA, readdirSync(dirA).find((f) => f.endsWith(".json"))));
  ok(!obj.includes(run) && !obj.includes(Buffer.from('"model"')), "the bucket object never contains the answer's plaintext");
  ok(localBytes.includes(run) && sha(localBytes) === shaOfAnswer("restart"), "control: the same search finds the plaintext in the local file");
  const marker = writes.find(([k, b]) => k.endsWith(DURABLE_KEY_SUFFIX) && b)?.[1];
  ok(marker && marker[DURABLE_MARK] === 1 && Buffer.from(marker.k, "base64").length === 32 && !obj.includes(Buffer.from(marker.k, "base64")), "the object's key is in the store's marker only, never in the bucket");
  const again = await B.call("restart", { key: "k-restart" });
  ok(again.status === 200 && again.replay === "true" && again.sha === shaOfAnswer("restart") && B.runs.n === 0, "another process, with an empty folder, replays the answer byte for byte and runs nothing");
  ok(B.store.largeAnswers().durable.hydrated === 1 && B.store.largeAnswers().files === 1, "it read the copy back to its own disk once");
  const third = await B.call("restart", { key: "k-restart" });
  ok(third.status === 200 && third.replay === "true" && B.store.largeAnswers().durable.hydrated === 1, "and serves the next repeat from that file, with no second read of the bucket");
  ok(rows().length === 0, "a replayed answer books nothing");
}

// ── 3. A lost object: owed once, held for review; the intact control replays ──
{
  const C = await serverOf(processOf("C"));
  const lostCall = await objectsMadeBy(A, () => A.call("lost", { key: "k-lost" }));
  const keptCall = await objectsMadeBy(A, () => A.call("okay", { key: "k-okay" }));
  ok(lostCall.made.length === 1 && keptCall.made.length === 1, "two answers are kept, each with its copy");
  lostKeyObject = lostCall.made[0];
  bucket.objects.delete(lostKeyObject);
  const runs0 = C.runs.n;
  const control = await C.call("okay", { key: "k-okay" });
  ok(control.status === 200 && control.replay === "true" && control.sha === shaOfAnswer("okay") && rows().length === 0, "control: the intact answer replays 200 on another process and books nothing");
  const lost = await C.call("lost", { key: "k-lost" });
  ok(lost.status === 409 && lost.json?.error === "answer_not_kept" && lost.json.refundOwed === true && lost.json.charged === true && lost.json.chargedAgain === false && C.runs.n === runs0, `the lost answer's repeat is told 409 answer_not_kept with refundOwed true, and nothing runs (${lost.status} ${JSON.stringify(lost.json).slice(0, 120)})`);
  const booked = rows();
  ok(booked.length === 1 && booked[0].status === "owed" && Number(booked[0].priceUsd) === 0.25 && String(booked[0].evidence).startsWith("credits-lost:") && booked[0].payer === "key-1" && Number(booked[0].httpStatus) === 499, `exactly one ledger row, with the charge's own id, payer and amount (${booked.length} rows)`);
  lostTx = booked[0]?.evidence;
  ok(booked[0]?.note === KEPT_LOST_NOTE && booked[0]?.hangupReason === KEPT_LOST_REASON && isReviewHold(booked[0]) && reviewHoldKind(booked[0]) === "a kept answer was lost before its window ended", "the row is held for review, and the refund run names why");
  const cutRow = lostAnswerDebt({ slug: "big", tx: "0xabc" }, { lost: true, cut: true }), todayRow = lostAnswerDebt({ slug: "big", tx: "0xabc" });
  ok(cutRow.note === KEPT_LOST_CUT_NOTE && isReviewHold(cutRow) && todayRow.hangupReason === "answer cut and not kept" && !Object.hasOwn(todayRow, "note") && todayRow.httpStatus === 499, "a lost answer whose first send was cut says so and is held too; the row of an answer cut and not kept is what it was");
  const second = await C.call("lost", { key: "k-lost" });
  ok(second.status === 409 && second.json?.refundOwed === true && rows().length === 1 && C.runs.n === runs0, "a second repeat is told the same and adds no row");
  const D = await serverOf(processOf("D"));
  const third = await D.call("lost", { key: "k-lost" });
  ok(third.status === 409 && third.json?.refundOwed === true && rows().length === 1, "a repeat on a third process adds no row either");
  // The public word counts it: a row held for review is still someone waiting on money.
  const alarm = ledger.refundAlarmStatus({ now: Date.now() + 20 * 60_000 });
  ok(alarm.status === "owed" && alarm.owedCount === 1, `the refunds-owed word reads owed for it past the notice grace (${alarm.status})`);
}

// ── 4. Never both: the process that still holds the file serves it, and the debt is void first ──
{
  const replays0 = A.replays.length;
  const served = await A.call("lost", { key: "k-lost" });
  const charged = A.replays.slice(replays0).find(Boolean);
  ok(served.status === 200 && served.replay === "true" && served.sha === shaOfAnswer("lost"), "the process that still holds the file serves the repeat");
  ok(charged && charged.tx === lostTx, "and its replay named the booked charge, read from the reference the booking rewrote");
  const after = rows();
  ok(after.length === 1 && after[0].status === "void", `so the debt was voided before the answer went out: served and owed are never both (${after[0]?.status})`);
  const keptServed = await A.call("okay", { key: "k-okay" });
  ok(keptServed.status === 200 && A.replays.at(-1) === null, "control: an answer that was never booked replays with no charge named");
}

// ── 4a. A debt paid since it was booked: the repeat no longer says it is owed ──
{
  const P = await serverOf(processOf("P"));
  const bought = await objectsMadeBy(A, () => A.call("paid", { key: "k-paid" }));
  bucket.objects.delete(bought.made[0]);
  const rows0 = rows().length;
  const first = await P.call("paid", { key: "k-paid" });
  const debt = rows().filter((r) => r.status === "owed" && r.note === KEPT_LOST_NOTE).at(-1);
  ok(first.status === 409 && first.json?.refundOwed === true && rows().length === rows0 + 1 && debt, "control: before the debt is paid the repeat says it is owed");
  ledger.markRefundPaid(debt.id, `0x${"7a".repeat(32)}`, "test");
  const paid = await P.call("paid", { key: "k-paid" });
  ok(paid.status === 409 && paid.json?.refundOwed === false && /A refund of the charge has been paid: to ask about it,/.test(paid.json.hint) && !/owed back|has not been paid/.test(paid.json.hint) && rows().length === rows0 + 1, `a repeat after the debt is paid says it was paid, not that it is owed (${paid.status}, ${paid.json?.refundOwed})`);
}

// ── 4b. A file (not JSON) kept by reference: the same, its charge standing on its note ──
{
  const Q = await serverOf(processOf("Q"));
  const f = await objectsMadeBy(A, () => A.call("pdf", { key: "k-file", file: true }));
  ok(f.out.status === 200 && f.out.sha === sha(fileOf("pdf")) && f.made.length === 1 && !bucket.bytesOf(f.made[0]).includes(Buffer.alloc(64, "p")), "a 2 MiB file bought with a key is kept with an encrypted copy");
  const control = await Q.call("pdf", { key: "k-file", file: true });
  ok(control.status === 200 && control.replay === "true" && control.sha === sha(fileOf("pdf")) && Q.runs.n === 0, "control: another process replays the file byte for byte from its copy");
  const g = await objectsMadeBy(A, () => A.call("gone", { key: "k-file-gone", file: true }));
  bucket.objects.delete(g.made[0]);
  const rows0 = rows().length;
  const lost = await Q.call("gone", { key: "k-file-gone", file: true });
  const mine = rows().filter((r) => r.status === "owed" && r.note === KEPT_LOST_NOTE).at(-1);
  ok(lost.status === 409 && lost.json?.refundOwed === true && rows().length === rows0 + 1 && Q.runs.n === 0, "a lost file's repeat is told 409 with refundOwed true and owed once");
  await Q.call("gone", { key: "k-file-gone", file: true });
  ok(rows().length === rows0 + 1, "a second repeat adds no row");
  const served = await A.call("gone", { key: "k-file-gone", file: true });
  const now2 = rows().find((r) => r.evidence === mine?.evidence);
  ok(served.status === 200 && served.sha === sha(fileOf("gone")) && now2?.status === "void", `the process that still holds the file serves it, its debt voided first (${now2?.status})`);
}

// ── 5. No key: a signed payment's large answer, lost, is covered the same way ──
{
  const E = await serverOf(processOf("E"));
  const lostPay = await objectsMadeBy(A, () => A.call("paylost", { pay: 1 }));
  const keptPay = await objectsMadeBy(A, () => A.call("payokay", { pay: 2 }));
  ok(lostPay.out.status === 200 && lostPay.made.length === 1 && keptPay.made.length === 1, "two answers paid with no key are kept under the payment alone, each with its copy");
  bucket.objects.delete(lostPay.made[0]);
  const rows0 = rows().length, runs0 = E.runs.n;
  const control = await E.call("payokay", { pay: 2 });
  ok(control.status === 200 && control.replay === "true" && control.replayed === "1" && control.sha === shaOfAnswer("payokay") && rows().length === rows0 && E.runs.n === runs0, "control: the intact one is replayed to the same payment on another process, nothing booked");
  const lost = await E.call("paylost", { pay: 1 });
  const added = rows().slice().filter((r) => String(r.evidence).startsWith("0x"));
  ok(lost.status === 409 && lost.json?.error === "answer_not_kept" && lost.json.refundOwed === true && E.runs.n === runs0, `the lost one's resend is told 409 with refundOwed true and the handler does not run (${lost.status})`);
  ok(added.length === 1 && added[0].status === "owed" && Number(added[0].priceUsd) === 0.4 && added[0].payer === `0x${"a".repeat(40)}` && added[0].note === KEPT_LOST_NOTE, "exactly one row, to the paying wallet, for the amount paid, held for review");
  const plan = planRefunds(added), planWith = planRefunds(added, { includeReviewHolds: true });
  ok(plan.send.length === 0 && plan.held[REVIEW_HOLD]?.length === 1 && !planWith.held[REVIEW_HOLD], "the refund run holds the row for review: it is in no send list until a person includes review holds");
  ok(!/Idempotency-Key/.test(lost.json?.hint || "") && /payment/.test(lost.json?.hint || ""), "its words name the payment, not a key the caller never sent");
  const again = await E.call("paylost", { pay: 1 });
  ok(again.status === 409 && rows().filter((r) => String(r.evidence).startsWith("0x")).length === 1, "a second resend adds no row");
  // A payment whose answer was never kept large has no note and takes the normal path, as before.
  const other = await E.call("payfresh", { pay: 3 });
  ok(other.status === 200 && !other.replay && E.runs.n === runs0 + 1, "control: a payment with nothing kept runs the call as it always did");

  // The same loss with no durable copy configured: exactly the path from before.
  const plainShared = createLocalIdempotencyStore();
  const P1 = await serverOf(withLargeAnswers(plainShared, { dir: dirOf("P1"), now }));
  const P2 = await serverOf(withLargeAnswers(plainShared, { dir: dirOf("P2"), now }));
  stores.push(P1.store, P2.store);
  const rowsBefore = rows().length;
  const p1 = await P1.call("plainpay", { pay: 4 });
  await until(() => P1.store.largeAnswers().kept === 1);
  const p2 = await P2.call("plainpay", { pay: 4 });
  ok(p1.status === 200 && p2.status === 200 && !p2.replay && P2.runs.n === 1 && rows().length === rowsBefore, "no durable copy configured: a keyless resend on another process runs the call and books nothing, as before");
  const k1 = await P1.call("plainkey", { key: "k-plain" });
  await until(() => P1.store.largeAnswers().kept === 2);
  const k2 = await P2.call("plainkey", { key: "k-plain" });
  ok(k1.status === 200 && k2.status === 409 && k2.json?.refundOwed === false && rows().length === rowsBefore, "no durable copy configured: a keyed repeat on another process is told 409 with refundOwed false and nothing is booked, as before");
}

// ── 5b. An answer cut short on its way out and kept on another process: never both either ──
// No bucket here (the store as it runs with the settings unset): the process
// that sent the answer holds it, the repeat reaches one that does not. Its
// debt is booked there, held for review (the holder may have read its copy just
// before the mark and be sending it), and the charge is marked first where the
// holder's replay reads it.
{
  const cutRows = () => rows().filter((r) => r.note === KEPT_LOST_CUT_NOTE);
  const H = await serverOf(processOf("H", { durable: null })), N = await serverOf(processOf("N", { durable: null }));
  ok(H.store.keepsDurable === false && N.store.keepsDurable === false, "two processes with no bucket share the store");
  const cutNotes = () => writes.filter(([k, b]) => k.endsWith(":taken") && b && b.cut === true);
  // JSON kept by reference.
  const notes0 = cutNotes().length, kept0 = H.store.largeAnswers().kept;
  await H.leave("wide", "cutjson", "k-cut-json");
  await until(() => cutNotes().length > notes0 && H.store.largeAnswers().kept > kept0);
  const jsonNote = cutNotes().at(-1)[1];
  ok(H.runs.n === 1 && jsonNote.ref === true && jsonNote.file === false && !jsonNote.charged && jsonNote.row, "a large JSON answer whose buyer hung up half way is kept by reference, and its note says cut, kept by reference and not booked");
  const takenNotes = () => writes.filter(([k]) => k.endsWith(":taken")).length;
  const taken0 = takenNotes();
  const whole = await H.call("wholejson", { key: "k-whole-json" });
  await until(() => takenNotes() > taken0);
  const rows0 = rows().length;
  const wholeElsewhere = await N.call("wholejson", { key: "k-whole-json" });
  ok(whole.status === 200 && wholeElsewhere.status === 409 && wholeElsewhere.json?.refundOwed === false && rows().length === rows0, "control: one that went out whole, asked for where it is not held, is booked nowhere");
  const said = await N.call("cutjson", { key: "k-cut-json", route: "wide" });
  const booked = cutRows();
  ok(said.status === 409 && said.json?.error === "answer_not_kept" && said.json.refundOwed === true && said.json.hint.includes(NOT_KEPT_HELD_SENTENCE) && !/repaid by hand/.test(said.json.hint) && N.runs.n === 0, `the cut one, asked for where it is not held, is told 409 with refundOwed true and runs nothing (${said.status})`);
  ok(booked.length === 1 && booked[0].status === "owed" && booked[0].hangupReason === KEPT_LOST_REASON && isReviewHold(booked[0]) && rows().length === rows0 + 1, `one row, owed and held for review (${booked.length})`);
  const said2 = await N.call("cutjson", { key: "k-cut-json", route: "wide" });
  ok(said2.status === 409 && said2.json?.refundOwed === true && rows().length === rows0 + 1, "a second repeat there adds no row");
  const replays0 = H.replays.length;
  const served = await H.call("cutjson", { key: "k-cut-json", route: "wide" });
  const named = H.replays.slice(replays0).find(Boolean);
  ok(served.status === 200 && served.replay === "true" && served.n === Buffer.byteLength(JSON.stringify(answerOf("cutjson", WIDE_MIB)), "utf8") && H.runs.n === 2, `the process that holds it serves the repeat whole (${served.status}, ${served.n} bytes)`);
  ok(named && named.tx === booked[0].evidence, `and its replay names the booked charge, read from the reference the booking rewrote (${JSON.stringify(named || null)})`);
  ok(rows().find((r) => r.evidence === booked[0].evidence)?.status === "void", "so the debt is void before the answer goes out: served and owed are never both");
  // A file kept by reference: its charge stands on its note, written before the debt.
  const notes1 = cutNotes().length;
  await H.leave("widefile", "cutpdf", "k-cut-file");
  await until(() => cutNotes().length > notes1);
  const fileNote = cutNotes().at(-1)[1];
  const rows1 = rows().length, order = [];
  const seenFrom = writes.length;
  const fileSaid = await N.call("cutpdf", { key: "k-cut-file", route: "widefile" });
  for (const [k, b] of writes.slice(seenFrom)) if (k.endsWith(":taken") && b?.charged) order.push(b.charged.tx);
  const fileRow = cutRows().find((r) => r.evidence === order[0]);
  ok(fileNote.file === true && fileSaid.status === 409 && fileSaid.json?.refundOwed === true && rows().length === rows1 + 1 && fileRow?.status === "owed", `a cut file asked for where it is not held is owed once, its charge written on its note (${fileNote.file}, ${fileSaid.status} ${JSON.stringify(fileSaid.json).slice(0, 200)}, ${rows().length - rows1} rows, ${JSON.stringify(order)} ${fileRow?.evidence})`);
  const replays1 = H.replays.length;
  const fileServed = await H.call("cutpdf", { key: "k-cut-file", route: "widefile" });
  ok(fileServed.status === 200 && fileServed.replay === "true" && fileServed.n === WIDE_MIB * MiB && H.replays.slice(replays1).find(Boolean)?.tx === fileRow?.evidence && rows().find((r) => r.evidence === fileRow?.evidence)?.status === "void", "the holder serves the file with the charge named, and its debt is void first");
  // The two at once: the holder may read its copy before the mark. Whatever the order, an answer that went out
  // whole never leaves a debt the refund run would send by itself.
  for (const [route, tag] of [["wide", "racea"], ["wide", "raceb"], ["widefile", "racec"]]) {
    const n = cutNotes().length, k = `k-${tag}`;
    await H.leave(route, tag, k);
    await until(() => cutNotes().length > n);
    const before = new Set(rows().map((r) => r.evidence));
    const [h, other] = await Promise.all([H.call(tag, { key: k, route }), N.call(tag, { key: k, route })]);
    const made = rows().filter((r) => !before.has(r.evidence));
    ok(h.status === 200 && made.length === 1 && (made[0].status === "void" || isReviewHold(made[0])) && !planRefunds(made, { senders: { evm: true } }).send.length && (other.status !== 409 || other.json.hint.includes(NOT_KEPT_HELD_SENTENCE)), `${route}: served whole while another process books it: void or held for review, never sent by itself (${h.status}, ${other.status}, ${made.map((r) => `${r.status} ${r.note}`)})`);
  }
  // An older row of the same payment stands in place of the new one: the 409 says what that row is.
  {
    const n = cutNotes().length;
    await H.leave("wide", "older", "k-older");
    await until(() => cutNotes().length > n);
    const { tx } = cutNotes().at(-1)[1].row;
    ledger.recordRefundOwed({ slug: "big", network: "eip155:8453", payer: `0x${"a".repeat(40)}`, priceUsd: 0.05, tx, httpStatus: 499, hangupReason: "answer cut and not kept" });
    const count = rows().length;
    for (const at of ["first", "second"]) {
      const r = await N.call("older", { key: "k-older", route: "wide" });
      ok(r.status === 409 && rows().length === count && /owed back to you and is repaid by hand/.test(r.json.hint) && !r.json.hint.includes("held for review"), `a payment whose older row is not held: the ${at} 409 says so (${r.json?.hint})`);
    }
  }
  // A mark the shared store does not take books nothing; the next repeat asks again.
  let refuse = true;
  const deaf = { ...shared, set: (k, b, size, opts) => (refuse && opts?.replaces === true ? Promise.resolve(false) : shared.set(k, b, size, opts)) };
  const storeM = withLargeAnswers(deaf, { dir: dirOf("M"), now, sweepEveryMs: 3_600_000, durable: null }); stores.push(storeM);
  const M2 = await serverOf(storeM);
  const notes2 = cutNotes().length;
  await H.leave("wide", "cutdeaf", "k-cut-deaf");
  await until(() => cutNotes().length > notes2);
  const rows2 = rows().length;
  const unmarked = await M2.call("cutdeaf", { key: "k-cut-deaf", route: "wide" });
  ok(unmarked.status === 409 && unmarked.json?.refundOwed === false && rows().length === rows2 && M2.runs.n === 0, `a mark the shared store did not take books nothing and says so (${unmarked.status}, refundOwed ${unmarked.json?.refundOwed})`);
  refuse = false;
  const marked = await M2.call("cutdeaf", { key: "k-cut-deaf", route: "wide" });
  ok(marked.status === 409 && marked.json?.refundOwed === true && rows().length === rows2 + 1, "the next repeat, once the store takes the mark, books it once");
}

// ── 6. Tampered and swapped objects are never served ────────────────────────
{
  const F = await serverOf(processOf("F"));
  const t = await objectsMadeBy(A, () => A.call("tamper", { key: "k-tamper" }));
  const whole = bucket.bytesOf(t.made[0]);
  const flipped = Buffer.from(whole);
  flipped[Math.floor(flipped.length / 2)] ^= 0x01;
  bucket.put(t.made[0], flipped);
  const runs0 = F.runs.n, files0 = F.store.largeAnswers().files;
  const r = await F.call("tamper", { key: "k-tamper" });
  ok(r.status === 409 && r.sha !== shaOfAnswer("tamper") && F.runs.n === runs0 && F.store.largeAnswers().files === files0, `an object with one flipped byte is never served (${r.status}) and leaves no file`);
  const dirF = folderOf.get(F.store);
  ok(readdirSync(dirF).filter((f) => f.endsWith(".tmp")).length === 0, "its half-read temp file is removed");

  // A swap: key s1's object, whole and authentic, placed under key s2's name.
  const s1 = await objectsMadeBy(A, () => A.call("swapone", { key: "k-swap-1" }));
  const s2 = await objectsMadeBy(A, () => A.call("swaptwo", { key: "k-swap-2" }));
  bucket.put(s2.made[0], bucket.bytesOf(s1.made[0]));
  const sw = await F.call("swaptwo", { key: "k-swap-2" });
  ok(sw.status === 409 && sw.sha !== shaOfAnswer("swapone") && sw.sha !== shaOfAnswer("swaptwo"), "one key's object placed under another key's name is never served");
  const control = await F.call("swapone", { key: "k-swap-1" });
  ok(control.status === 200 && control.replay === "true" && control.sha === shaOfAnswer("swapone"), "control: the untouched object is read back and served on the same process");

  // The same swap with the right key in hand: the name, the length and the id
  // are bound into the authentication, so even then it does not open.
  const dir = dirOf("aad");
  const seen = [];
  const d = createDurableCopies({ cfg: bucket.cfg, store: { set: async (k, v) => { seen.push(v); return true; } }, dir, now });
  const { ensurePrivateDirAsync, privateWriteAtomicAsync } = await import("../src/private-file.js");
  await ensurePrivateDirAsync(dir);
  const body = randomBytes(300_000), exp = now() + 300_000, idA = "a".repeat(64), idB = "b".repeat(64);
  await privateWriteAtomicAsync(join(dir, `${idA}-${exp}.json`), body);
  d.enqueue({ key: "ka", name: `${idA}-${exp}.json`, id: idA, exp, bytes: body.length, sha256: sha(body) });
  await until(() => d.counts().put === 1);
  const k = Buffer.from(seen.find(Boolean).k, "base64");
  bucket.put(durableObjectKey(idB, exp), bucket.bytesOf(durableObjectKey(idA, exp)));
  const dir2 = dirOf("aad2");
  await ensurePrivateDirAsync(dir2);
  const d2 = createDurableCopies({ cfg: bucket.cfg, store: { set: async () => true }, dir: dir2, now });
  const swapped = await d2.hydrate({ name: `${idB}-${exp}.json`, id: idB, exp, bytes: body.length, sha256: sha(body) }, k);
  const right = await d2.hydrate({ name: `${idA}-${exp}.json`, id: idA, exp, bytes: body.length, sha256: sha(body) }, k);
  ok(swapped === "lost" && !readdirSync(dir2).some((f) => f.startsWith(idB)), "under the right key, the object under another name still fails its authentication");
  ok(right === "here" && sha(readFileSync(join(dir2, `${idA}-${exp}.json`))) === sha(body), "control: the same object under its own name opens with that key");
  const wrongSha = await d2.hydrate({ name: `${idA}-${exp}.json`, id: idA, exp, bytes: body.length, sha256: sha(Buffer.from("x")) }, k);
  ok(wrongSha === "lost", "an authentic object whose plaintext is not the digest asked for is refused too");
  // An object that is not GCM at all under the magic.
  const iv = randomBytes(12), c = createCipheriv("aes-256-ctr", k, Buffer.concat([iv, Buffer.alloc(4)]));
  bucket.put(durableObjectKey(idA, exp), Buffer.concat([Buffer.from("A402IDM1"), iv, c.update(body), randomBytes(16)]));
  ok((await d2.hydrate({ name: `${"c".repeat(64)}-${exp}.json`, id: idA, exp, bytes: body.length, sha256: sha(body) }, k)) === "lost", "an object with a forged tag is refused");
}

// ── 7. The bucket down ──────────────────────────────────────────────────────
{
  const G = await serverOf(processOf("G"));
  // On the PUT: the answer is still a 200, the local replay works, no marker.
  const markers0 = markersWritten(), failed0 = A.store.largeAnswers().durable.putFailed, runsA = A.runs.n;
  bucket.fail.put = 503;
  const down = await objectsMadeBy(A, () => A.call("putdown", { key: "k-putdown" }));
  bucket.fail.put = null;
  const dA = A.store.largeAnswers().durable;
  ok(down.out.status === 200 && down.out.sha === shaOfAnswer("putdown") && A.runs.n === runsA + 1, "bucket down on the PUT: the answer is still a 200, whole");
  ok(dA.putFailed === failed0 + 1 && dA.putRetried >= 1 && down.made.length === 0 && markersWritten() === markers0, "the copy is tried twice, counted as failed, and no marker is written");
  const local = await A.call("putdown", { key: "k-putdown" });
  ok(local.status === 200 && local.replay === "true" && local.sha === shaOfAnswer("putdown") && A.runs.n === runsA + 1, "and the repeat on the same process replays from its own disk");
  const rows0 = rows().length, runsG = G.runs.n;
  const early = await G.call("putdown", { key: "k-putdown" });
  ok(early.status === 503 && early.json?.error === "idempotent_replay_busy" && G.runs.n === runsG && rows().length === rows0, "on another process, inside the upload's grace, the repeat is told busy: nothing runs, nothing is booked");
  skew += UPLOAD_GRACE_MS + 1_000;
  const late = await G.call("putdown", { key: "k-putdown" });
  ok(late.status === 409 && late.json?.refundOwed === true && rows().length === rows0 + 1 && G.runs.n === runsG, "past the grace, with no copy and no marker, it is a definite loss: 409, owed once");

  // On the GET: busy, nothing run, nothing booked; then the same answer is served.
  const good = await objectsMadeBy(A, () => A.call("getdown", { key: "k-getdown" }));
  ok(good.made.length === 1, "control: with the bucket back, a copy is made again");
  const rows1 = rows().length;
  for (const how of [503, "throw"]) {
    bucket.fail.get = how;
    const r = await G.call("getdown", { key: "k-getdown" });
    ok(r.status === 503 && r.json?.error === "idempotent_replay_busy" && r.retryAfter === "5" && G.runs.n === runsG && rows().length === rows1, `bucket down on the GET (${how}): 503 idempotent_replay_busy, nothing run, nothing booked`);
  }
  bucket.fail.get = null;
  const back = await G.call("getdown", { key: "k-getdown" });
  ok(back.status === 200 && back.replay === "true" && back.sha === shaOfAnswer("getdown") && rows().length === rows1, "control: once the bucket answers, the same repeat is served and nothing was ever booked for it");
}

// ── 8. Deletion: the sweep, an answer's own end, and a drop ──────────────────
{
  const expired = `${DURABLE_PREFIX}${now() - SWEEP_PAST_MS - 5_000}-${"e".repeat(64)}`;
  const justPast = `${DURABLE_PREFIX}${now() - 1_000}-${"9".repeat(64)}`;
  const liveOne = `${DURABLE_PREFIX}${now() + 300_000}-${"f".repeat(64)}`;
  const foreign = "elsewhere/keep-me";
  for (const k of [expired, justPast, liveOne, foreign, `${DURABLE_PREFIX}not-a-name`]) bucket.put(k, Buffer.from("orphan"));
  const H = processOf("H", { sweepEveryMs: 20 });
  ok(await until(() => !bucket.objects.has(expired)), "an expired object another process left is deleted by any process's sweep");
  ok(bucket.objects.has(liveOne) && bucket.objects.has(justPast), "an unexpired one stays, and so does one inside the minute after its time");
  ok(bucket.objects.has(foreign) && bucket.objects.has(`${DURABLE_PREFIX}not-a-name`), "nothing outside the prefix, and no name that is not this module's, is touched");
  ok(H.largeAnswers().durable.swept >= 1 && H.largeAnswers().durable.bucketObjects >= 2, "the sweep counts what it removed and what the bucket still holds");
  bucket.fail.list = 503;
  const failed0 = H.largeAnswers().durable.sweepFailed;
  ok(await until(() => H.largeAnswers().durable.sweepFailed > failed0) && bucket.objects.has(liveOne), "a list the bucket refuses is counted and removes nothing");
  bucket.fail.list = null;
  H.stop();

  // An answer's own end: its file and its object both go, and the marker's life was the answer's.
  const I = processOf("I", { ttlMs: 60_000, sweepEveryMs: 20 });
  const v = answerOf("i", 2), size = Buffer.byteLength(JSON.stringify(v), "utf8");
  const before = new Set(bucket.objects.keys());
  await I.set("k-ends", v, size);
  await until(() => I.largeAnswers().durable.put === 1);
  const mine = [...bucket.objects.keys()].find((k) => !before.has(k));
  ok(mine && bucket.objects.has(mine) && I.largeAnswers().files === 1, "control: the answer's file and object are both there while it lives");
  skew += 61_000;
  ok(await until(() => I.largeAnswers().files === 0 && !bucket.objects.has(mine)), "when its time is over, the file and the object are both deleted");
  // A drop.
  const before2 = new Set(bucket.objects.keys());
  await I.set("k-drop", v, size);
  await until(() => I.largeAnswers().durable.put === 2);
  const dropped = [...bucket.objects.keys()].find((k) => !before2.has(k));
  const J = processOf("J");
  await I.drop("k-drop");
  ok(await until(() => !bucket.objects.has(dropped)) && (await inner.get(`k-drop${DURABLE_KEY_SUFFIX}`)) === null, "a dropped answer's object is deleted and its marker expires");
  ok((await J.get("k-drop")) === null && J.keptState("k-drop") === null, "and another process finds nothing for it, and nothing lost");
  // An answer with a long life gets no copy (the bucket's own rule would outlive it).
  const before3 = I.largeAnswers().durable.queued;
  await I.set("k-long", v, size, { ttlMs: DURABLE_MAX_LIFE_MS + 60_000 });
  const longRef = (await inner.get(`k-long${LARGE_KEY_SUFFIX}`))?.[LARGE_REF];
  ok(I.largeAnswers().durable.queued === before3 && longRef && !Object.hasOwn(longRef, "d"), "an answer kept longer than the bucket's own rule gets no copy and no `d` on its reference");
  I.stop(); J.stop();

  // The bucket's own bound: with more listed there than this process may hold, no new copy is sent.
  const full = processOf("full", { diskMaxBytes: 5 * MiB });
  await full.set("k-warm", answerOf("w", 1.5), 2 * MiB); // first use: the folder, and the first list of the bucket
  await until(() => full.largeAnswers().durable.bucketObjects > 0);
  const listedBytes = full.largeAnswers().durable.bucketBytes, queued0 = full.largeAnswers().durable.queued;
  await full.set("k-full", v, size);
  const fullRef = (await inner.get(`k-full${LARGE_KEY_SUFFIX}`))?.[LARGE_REF];
  ok(listedBytes > 5 * MiB && full.largeAnswers().durable.queued === queued0 && full.largeAnswers().durable.putRefusedBucket >= 1 && fullRef && !Object.hasOwn(fullRef, "d"), `with ${(listedBytes / MiB).toFixed(0)} MB listed in the bucket against a 5 MB bound, a new answer is kept locally, gets no copy, and its reference does not promise one`);
  full.stop();

  // Room: a file pushed out to make room keeps its copy and is read back.
  const own = createS3Stub({ endpoint: "https://room.example.test", bucket: "room" });
  own.install();
  const K = withLargeAnswers(createLocalIdempotencyStore(), { dir: dirOf("K"), now, durable: own.cfg, diskMaxBytes: 5 * MiB, sweepEveryMs: 3_600_000 });
  const a = answerOf("a", 2), b = answerOf("b", 2), c2 = answerOf("c", 2);
  let n = 0;
  for (const [k, val] of [["k-room-a", a], ["k-room-b", b], ["k-room-c", c2]]) { await K.set(k, val, Buffer.byteLength(JSON.stringify(val), "utf8")); n++; await until(() => K.largeAnswers().durable.put === n); }
  ok(K.largeAnswers().files === 2 && own.objects.size === 3, "control: the third answer pushed the first one's file out to make room, and its copy stayed");
  const backA = await K.get("k-room-a");
  ok(K.largeAnswers().diskBytes <= 5 * MiB && K.largeAnswers().durable.hydrated === 1 && backA && JSON.stringify(backA).length === JSON.stringify(a).length, `under the disk bound (${K.largeAnswers().diskBytes} bytes), an answer whose file was pushed out is read back from its copy`);
  ok(own.state.badSignatures === 0, "that bucket's requests verified too");
  K.stop();
  own.restore();
}

// ── 9. The same wire over a real socket ─────────────────────────────────────
// The stub is a function; here the streamed PUT (a signed length, no chunked
// encoding), the streamed GET, the list and the DELETE cross a loopback
// socket through the real HTTP client.
{
  const held = new Map(), seenReq = [];
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const key = decodeURIComponent(u.pathname.split("/").slice(2).join("/"));
    seenReq.push({ method: req.method, length: req.headers["content-length"], chunked: req.headers["transfer-encoding"] || null, auth: /^AWS4-HMAC-SHA256 /.test(req.headers.authorization || "") });
    if (req.method === "PUT") { const parts = []; for await (const c of req) parts.push(c); held.set(key, Buffer.concat(parts)); res.writeHead(200).end(); return; }
    if (req.method === "DELETE") { held.delete(key); res.writeHead(204).end(); return; }
    if (u.searchParams.get("list-type") === "2") { res.writeHead(200).end(`<ListBucketResult>${[...held].map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join("")}</ListBucketResult>`); return; }
    const b = held.get(key);
    if (!b) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-length": String(b.length) }).end(b);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const cfg = { endpoint: `http://127.0.0.1:${srv.address().port}`, bucket: "sock", keyId: "AKIDSOCK", secret: "socket-secret", region: "auto", addressing: "path" };
  const one = createLocalIdempotencyStore();
  const W = withLargeAnswers(one, { dir: dirOf("W"), now, durable: cfg, sweepEveryMs: 3_600_000 });
  const R = withLargeAnswers(one, { dir: dirOf("R"), now, durable: cfg, sweepEveryMs: 3_600_000 });
  try {
    const v = answerOf("s", 5), text = JSON.stringify(v), size = Buffer.byteLength(text, "utf8");
    await W.set("k-sock", v, size, { text });
    ok(await until(() => W.largeAnswers().durable.put === 1), "over a real socket: the streamed copy is taken");
    const put = seenReq.find((r) => r.method === "PUT");
    ok(put && Number(put.length) === size + DURABLE_OVERHEAD_BYTES && put.chunked === null && put.auth, `the PUT carried its signed length (${put?.length}) and no chunked encoding`);
    const got = await R.get("k-sock");
    ok(got && sha(got.data) === sha(Buffer.from(text, "utf8")) && R.largeAnswers().durable.hydrated === 1, "and another process reads it back byte for byte");
    await W.drop("k-sock");
    ok(await until(() => held.size === 0), "and a drop deletes it");
  } finally { W.stop(); R.stop(); srv.close(); }
}

// ── 10. Bounds: memory held and the event loop, at 80 MB ────────────────────
// Timed as scripts/test-idempotency-large.js times a replay: the repo's loop
// meter with the collector's pauses set apart, against a live control on the
// same meter (the same answer hashed and encrypted in one turn).
{
  const { gapMeter } = await import("./lib/ours-clock.js");
  const BOUND_MS = 20, HELD_MAX = 6 * MiB;
  const X = processOf("X"), Y = processOf("Y");
  const value = { model: "m", data: "A".repeat(80 * MiB) };
  const text = JSON.stringify(value), size = Buffer.byteLength(text, "utf8");
  const want = sha(Buffer.from(text, "utf8"));
  const timed = async (fn, sample) => {
    const m = gapMeter(2, { lessCollector: true });
    const iv = setInterval(sample, 5);
    let out;
    try { out = await fn(); await new Promise((r) => setTimeout(r, 10)); } finally { clearInterval(iv); }
    const g = m.stop();
    return { out, worst: g.worstLessCollector, wall: g.worstWall };
  };
  const before = new Set(bucket.objects.keys());
  ok(await X.set("k-80", value, size, { text }) === true, "an 80 MB answer is kept");
  let peakStoreHeld = 0, sawUploading = false;
  const up = await timed(() => until(() => X.largeAnswers().durable.put === 1, 120_000), () => { const l = X.largeAnswers(); peakStoreHeld = Math.max(peakStoreHeld, l.heldBytes); if (l.durable.uploading > 0) sawUploading = true; });
  const dX = X.largeAnswers().durable;
  const obj = [...bucket.objects.keys()].find((k) => !before.has(k));
  ok(up.out === true && bucket.objects.get(obj)?.length === size + DURABLE_OVERHEAD_BYTES, "its copy lands whole");
  ok(up.worst < BOUND_MS, `80 MB upload: the longest loop turn is ${up.worst.toFixed(1)} ms (wall ${up.wall.toFixed(1)}), under ${BOUND_MS} ms`);
  ok(sawUploading && peakStoreHeld === 0 && dX.heldPeakBytes > 0 && dX.heldPeakBytes <= HELD_MAX && bucket.state.largestPutPiece <= MiB + 64, `during the upload nothing is taken from the write and read budget (IDEM_LARGE_MEMORY_MAX_MB), the copy holds ${(dX.heldPeakBytes / MiB).toFixed(1)} MB at most, and no piece sent is over a slice (${bucket.state.largestPutPiece} bytes)`);

  let peakReplays = 0, peakHeldY = 0, close = null;
  const down = await timed(() => Y.get("k-80", { onOpen: (c) => { close = c; } }), () => { const l = Y.largeAnswers(); peakReplays = Math.max(peakReplays, l.replays.heldBytes); peakHeldY = Math.max(peakHeldY, l.heldBytes); });
  const dY = Y.largeAnswers().durable;
  ok(down.out && down.out.file && down.out.bytes === size && dY.hydrated === 1, "another process reads the 80 MB copy back and opens it as a file");
  ok(down.worst < BOUND_MS, `80 MB read back and digest check: the longest loop turn is ${down.worst.toFixed(1)} ms (wall ${down.wall.toFixed(1)}), under ${BOUND_MS} ms`);
  ok(peakHeldY === 0 && peakReplays <= REPLAY_HOLD_BYTES && dY.heldPeakBytes > 0 && dY.heldPeakBytes <= HELD_MAX, `during the read back nothing is taken from the write and read budget, the replay holds one slice of REPLAYS_HELD_MAX_BYTES (${peakReplays} bytes), and the copy holds ${(dY.heldPeakBytes / MiB).toFixed(2)} MB at most`);
  // The file it opened is the answer, byte for byte.
  const h = createHash("sha256"), buf = Buffer.allocUnsafe(MiB);
  for (let at = 0; at < size;) { const { bytesRead } = await down.out.file.read(buf, 0, Math.min(MiB, size - at), at); if (!bytesRead) break; h.update(buf.subarray(0, bytesRead)); at += bytesRead; }
  ok(h.digest("hex") === want, "and the file is the answer byte for byte");
  close?.();
  ok(await until(() => Y.largeAnswers().replays.heldBytes === 0), "the replay's place is given back when it closes");
  // Live control on the same meter: the whole answer through the hash and the cipher in one turn.
  const whole = Buffer.from(text, "utf8");
  const old = await timed(async () => { await new Promise((r) => setTimeout(r, 5)); const c = createCipheriv("aes-256-gcm", randomBytes(32), randomBytes(12)); return createHash("sha256").update(whole).digest("hex").length + c.update(whole).length; }, () => {});
  ok(old.worst >= BOUND_MS, `control: the same 80 MB hashed and encrypted in one turn reads ${old.worst.toFixed(1)} ms on this meter, past the bound`);
}

// ── 11. The drain waits for copies on their way, bounded ────────────────────
{
  const { largeAnswerDurableFlush } = await import("../src/idempotency-large.js");
  const Z = processOf("Z");
  const v = answerOf("z", 4);
  await Z.set("k-flush", v, Buffer.byteLength(JSON.stringify(v), "utf8"));
  const waiting = Z.largeAnswers().durable.uploading + Z.largeAnswers().durable.waiting;
  await largeAnswerDurableFlush({ timeoutMs: 20_000 });
  ok(waiting >= 1 && Z.largeAnswers().durable.put === 1 && Z.largeAnswers().durable.uploading === 0, "the drain's flush returns once the copy on its way has landed");
  const t0 = performance.now();
  await largeAnswerDurableFlush({ timeoutMs: 20_000 });
  ok(performance.now() - t0 < 1_000, "and at once when nothing is on its way");
}

// ── A read that fails is not an answer lost: the repeat is told to retry, and no debt is booked ──
{
  const calls = { json: ["whole", { key: "k-unread" }], file: ["wholefile", { key: "k-unread-file", file: true }] };
  for (const [tag, o] of Object.values(calls)) await objectsMadeBy(A, () => A.call(tag, o));
  skew += UPLOAD_GRACE_MS + 1_000; // no longer "its copy may be on its way"
  const rows0 = rows().length;
  const FAULTS = {
    "the marker of the copy": (k) => (k.endsWith(DURABLE_KEY_SUFFIX) ? "failed" : null),
    "the reference": (k) => (k.endsWith(LARGE_KEY_SUFFIX) ? "failed" : null),
  };
  for (const [what, on] of Object.entries(FAULTS)) for (const [kind, [tag, o]] of Object.entries(calls)) {
    const X = await serverOf(processOf("X")); // another process: no file here
    faults.on = on;
    const r = await X.call(tag, o);
    faults.on = null;
    ok(r.status === 503 && r.json?.error === "idempotent_replay_busy" && Number(r.retryAfter) > 0 && rows().length === rows0 && X.runs.n === 0, `${what} could not be read (${kind}): told to retry, nothing booked, nothing run (${r.status} ${r.json?.error}, ${rows().length - rows0} booked)`);
    const back = await X.call(tag, o);
    ok(back.status === 200 && back.replay === "true" && back.sha === (kind === "file" ? sha(fileOf(tag)) : shaOfAnswer(tag)) && X.runs.n === 0, `and once it can be, the intact answer is replayed (${what}, ${kind}: ${back.status})`);
  }
  // The same under the claim: the first look finds nothing yet, the look under the claim cannot read the copy's marker.
  {
    const X = await serverOf(processOf("X"));
    let held = false;
    faults.claimed = () => { held = true; };
    faults.on = (k) => (!held ? "missing" : k.endsWith(DURABLE_KEY_SUFFIX) ? "failed" : null);
    const r = await X.call(...calls.json);
    faults.on = null; faults.claimed = null;
    ok(held && r.status === 503 && r.json?.error === "idempotent_replay_busy" && X.runs.n === 0 && rows().length === rows0, `an answer that landed since and cannot be read under the claim: told to retry, nothing run or booked (${r.status} ${r.json?.error}, ${X.runs.n} runs)`);
    const again = await X.call(...calls.json);
    ok(again.status === 200 && again.replay === "true", "and the claim was let go: the next repeat gets the answer");
  }
  // A copy that is truly gone is still lost: one debt.
  const X = await serverOf(processOf("X"));
  const gone = await objectsMadeBy(A, () => A.call("really", { key: "k-really" }));
  bucket.objects.delete(gone.made[0]);
  const r = await X.call("really", { key: "k-really" });
  ok(r.status === 409 && r.json?.refundOwed === true && rows().length === rows0 + 1, `control: an answer whose copy is gone is still told lost and owed once (${r.status})`);
}
// The shared store says when it could not read: get still answers null, as it did.
{
  let mode = "ok";
  const held = new Map();
  const client = { get: async (k) => { if (mode === "error") throw new Error("down"); return held.get(k) ?? null; }, set: async (k, v) => { if (mode === "error") throw new Error("down"); held.set(k, v); return "OK"; }, del: async () => 1, eval: async () => 1 };
  const s = createIdempotencyStore({ redis: async () => (mode === "away" ? null : client), local: createLocalIdempotencyStore(), pendingDoc: null });
  const state = async (k) => { const r = await s.read(k); return `${r.body === null || r.body === undefined ? "none" : "held"}/${r.failed}/${(await s.get(k)) == null ? "null" : "held"}`; };
  await s.set("here", { a: 1 }, 7);
  const healthy = `${await state("here")} ${await state("absent")}`;
  mode = "error"; const broken = `${await state("here")} ${await state("absent")}`;
  mode = "away"; const away = `${await state("here")} ${await state("absent")}`;
  ok(healthy === "held/false/held none/false/null" && broken === "held/false/held none/true/null" && away === broken, `the shared store's read tells "nothing there" from "could not ask" (${healthy}; ${broken}; ${away})`);
  s.stop?.();
}

ok(bucket.state.badSignatures === 0 && bucket.state.lengthMismatches === 0, `every request to the bucket in this run verified against its signature and its signed length (${bucket.calls} requests)`);
ok(!writes.some(([k, b]) => b && typeof b === "object" && JSON.stringify(b).includes(bucket.cfg.secret)) && [...rows()].every((r) => !JSON.stringify(r).includes(bucket.cfg.secret)), "the bucket's secret is in no store entry and no ledger row");

for (const s of servers) s.close();
for (const s of stores) s.stop();
bucket.restore();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
