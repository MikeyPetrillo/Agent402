// A durable copy of a large kept answer (src/idempotency-large.js).
//
// A large answer is one private file on the disk of the process that served
// it. A deploy starts a new container with an empty disk, so the same call
// sent again inside its ten minutes found the reference and no file: the
// answer the buyer paid for could not be sent again.
//
// With a bucket of its own configured (IDEM_LARGE_S3_ENDPOINT, _BUCKET,
// _KEY_ID, _SECRET; any one unset: this module is never built and nothing
// here runs), the file is still written and served locally exactly as before,
// and a copy is sent BEHIND the answer: the answering request never waits on
// it and never fails for it. A process that finds the reference and no file
// reads the copy back to its own disk and then serves it through the same
// path as any local file.
//
// WHAT THE BUCKET HOLDS. Never the answer in the clear. Each object is
// AES-256-GCM under a random key made for that one object. The key lives only
// in the replay store (Redis), in a marker beside the reference, with the
// answer's own remaining life: when the answer's time is over the key is
// gone, and what may still sit in the bucket cannot be read by anyone. The
// object's name, the answer's length and the id of its key are bound into the
// authentication (AAD), so an object moved under another name is refused.
//
//   name    kept/v1/<exp>-<id>      exp: when the answer's life ends (ms);
//                                   id: a digest of the answer's key
//   body    "A402IDM1" | iv (12) | ciphertext | tag (16)
//   marker  { __agent402IdemDurable: 1, exp, bytes, sha256, k }
//           under the answer's key + ":large:durable", life = the answer's
//
// The name is computed from the request's own key and the reference's `exp`,
// never read from a stored value, as the local file's name is.
//
// DELETION. An object is deleted when its file is (its time is over, the key
// is dropped, the answer is kept again). Every process also lists the prefix
// at first use and at every sweep and deletes any object whose time in its
// name is past, whoever wrote it: a crash never outlives the time promised.
// The bucket's own lifecycle rule (one day) is the last layer, for a build
// that does not sweep (a rollback).
//
// BOUNDS. A copy is streamed from the file a slice (1 MiB) at a time through
// the cipher, and read back the same way to a private temp file that is
// renamed only once the tag, the length and the sha256 all agree: no answer
// is ever held whole in memory here, and no step holds the event loop for
// more than one slice. At most UPLOADS_AT_ONCE copies are sent at once and
// HYDRATES_AT_ONCE read back; the queue is bounded, and a job past it is not
// copied (the local file still serves).
//
// SECRETS. The bucket secret and an object's key are never logged and never
// placed in an error's text; a failure is logged as its HTTP status or its
// class, once a minute at most.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { join } from "node:path";
import { privateOpenAsync, privateWriteAtomicAsync } from "./private-file.js";
import { s3Once, parseListPage, s3AddressingOf } from "./s3-wire.js";
import { secretEqual } from "./secret-equal.js";

/** What the marker's key adds to the answer's key. */
export const DURABLE_KEY_SUFFIX = ":large:durable";
/** The field a marker carries. */
export const DURABLE_MARK = "__agent402IdemDurable";
/** Every object this module writes, lists or deletes is under this prefix. */
export const DURABLE_PREFIX = "kept/v1/";
const MAGIC = Buffer.from("A402IDM1", "latin1");
const IV_BYTES = 12, TAG_BYTES = 16, KEY_BYTES = 32;
/** What an object adds to its answer's length. */
export const DURABLE_OVERHEAD_BYTES = MAGIC.length + IV_BYTES + TAG_BYTES;
const SLICE_BYTES = 1024 * 1024;
export const UPLOADS_AT_ONCE = 2;
export const HYDRATES_AT_ONCE = 2;
/** Jobs waiting for an upload: past this one is not copied. */
export const UPLOAD_QUEUE_MAX = 64;
export const PUT_DEADLINE_MS = 60_000;
export const GET_DEADLINE_MS = 60_000;
const SMALL_DEADLINE_MS = 15_000;
/** How long a read waits on a copy being read back before it answers busy. */
export const HYDRATE_WAIT_MS = 15_000;
/** How long after its write a reference with no marker yet reads busy: its upload may be in flight in another process. */
export const UPLOAD_GRACE_MS = 120_000;
/** A copy is not started for an answer with less life than this left. */
export const UPLOAD_MIN_LIFE_MS = 30_000;
/** An object is swept once its time is this far past. */
export const SWEEP_PAST_MS = 60_000;
const LIST_PAGES_MAX = 20, SWEEP_DELETES_MAX = 500;
const OBJECT = /^kept\/v1\/(\d{1,16})-([0-9a-f]{64})$/;

/** The object's name for an answer whose key digest is `id` and whose life ends at `exp`. */
export const durableObjectKey = (id, exp) => `${DURABLE_PREFIX}${exp}-${id}`;
const aadOf = (id, exp, bytes) => Buffer.from(`${id}\n${exp}\n${bytes}`, "utf8");

// A BUCKET OF ITS OWN, NEVER A BACKUP'S. This module lists a prefix and
// deletes what it finds past its time, and its bucket carries a one-day
// lifecycle rule; the backup bucket is written and never deleted from by the
// server (src/backup.js), and the vault is one the server can only read. A
// copy configured into either would put short-lived answers beside the
// backups, under a credential that deletes, and under the wrong retention.
// So a configuration that names the bucket of BACKUP_S3_* or
// BACKUP_VAULT_S3_* is refused: no copy is made, and the large store says why
// once (durableRefusalOf, logged by src/idempotency-large.js).
const BACKUP_BUCKETS = Object.freeze([
  ["BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET"],
  ["BACKUP_VAULT_S3_ENDPOINT", "BACKUP_VAULT_S3_BUCKET"],
]);
/**
 * Every way one bucket can be named, as text to compare: the host that ends
 * up addressed with the bucket in it (`bucket.host`, what virtual-hosted
 * style sends and what path style means), and the endpoint's own host when a
 * path is all that follows it. Host and bucket are lowercased (DNS has no
 * case, and a bucket name is lowercase by rule), a trailing dot, trailing
 * slashes and the default port are dropped, and the scheme is not compared.
 * An endpoint that is not a URL is compared as its trimmed text.
 */
function bucketNamesOf(endpoint, bucket) {
  const b = String(bucket || "").trim().toLowerCase();
  const raw = String(endpoint || "").trim().replace(/(?<!\/)\/+$/, "");
  if (!b || !raw) return null;
  let host = raw.toLowerCase(), path = "";
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    host = u.host.toLowerCase().replace(/\.(?=:|$)/, "").replace(/:443$/, "");
    path = u.pathname.replace(/(?<!\/)\/+$/, "").toLowerCase();
  } catch { /* compared as text */ }
  // `host` alone is listed so that an endpoint already carrying a bucket in
  // its host (https://bucket.host) is seen against the same bucket named in
  // path or virtual style on the bare host.
  return { full: `${b}.${host}${path}`, host: `${host}${path}` };
}
/** Whether two named buckets are one: the same bucket on the same endpoint in
 *  either addressing style, or one side's endpoint host already naming the
 *  other's bucket. */
function sameBucket(a, b) {
  return Boolean(a && b) && (a.full === b.full || a.host === b.full || a.full === b.host);
}
/**
 * Why the durable copy's settings are refused, as one line that carries
 * setting NAMES only (never an endpoint, a bucket name, a key id or a
 * secret), or null when nothing refuses them. Today one reason: the endpoint
 * and bucket are a backup's.
 */
export function durableRefusalOf(env = process.env) {
  const mine = bucketNamesOf(env.IDEM_LARGE_S3_ENDPOINT, env.IDEM_LARGE_S3_BUCKET);
  if (!mine) return null;
  for (const [endpoint, bucket] of BACKUP_BUCKETS) {
    if (sameBucket(mine, bucketNamesOf(env[endpoint], env[bucket]))) {
      return `IDEM_LARGE_S3_ENDPOINT and IDEM_LARGE_S3_BUCKET name the same bucket as ${endpoint} and ${bucket}; the copies need a bucket of their own, never a backup's`;
    }
  }
  return null;
}

/**
 * The bucket settings, or null when a durable copy is not configured: any of
 * the four unset, IDEM_LARGE_DURABLE=off, an endpoint that is not https, or a
 * bucket that is a backup's (durableRefusalOf).
 * Null means this module is never built: the large store runs as it did.
 */
export function durableConfigOf() {
  if (String(process.env.IDEM_LARGE_DURABLE || "").trim().toLowerCase() === "off") return null;
  const c = {
    endpoint: String(process.env.IDEM_LARGE_S3_ENDPOINT || "").trim().replace(/(?<!\/)\/+$/, ""),
    bucket: String(process.env.IDEM_LARGE_S3_BUCKET || "").trim(),
    keyId: String(process.env.IDEM_LARGE_S3_KEY_ID || "").trim(),
    secret: String(process.env.IDEM_LARGE_S3_SECRET || "").trim(),
    region: String(process.env.IDEM_LARGE_S3_REGION || "auto").trim() || "auto",
    addressing: s3AddressingOf(process.env.IDEM_LARGE_S3_ADDRESSING),
  };
  if (!c.endpoint || !c.bucket || !c.keyId || !c.secret) return null;
  try { if (new URL(c.endpoint).protocol !== "https:") return null; } catch { return null; }
  if (durableRefusalOf()) return null;
  return c;
}

/**
 * True while this server is configured to make durable copies of large kept
 * answers: the bucket settings (durableConfigOf) and a shared store named by
 * REDIS_URL, the condition src/idempotency-large.js builds the copies on.
 * Read at call time. The one predicate for copy that names the copies (the
 * changelog entry about them reads it).
 */
export function keptAnswerCopiesOn(env = process.env) {
  return Boolean(String(env.REDIS_URL || "").trim() && durableConfigOf());
}

/** A marker read from the store, or null: every field present and well formed. */
export function durableMarkerOf(v) {
  if (!v || typeof v !== "object" || Array.isArray(v) || v[DURABLE_MARK] !== 1) return null;
  const exp = Number(v.exp), bytes = Number(v.bytes);
  if (!(exp > 0) || !(bytes > 0) || typeof v.sha256 !== "string" || typeof v.k !== "string") return null;
  let k = null;
  try { k = Buffer.from(v.k, "base64"); } catch { k = null; }
  return k && k.length === KEY_BYTES ? { exp, bytes, sha256: v.sha256, k } : null;
}

/** An error that means the copy can never be read: not found, not authentic, not this answer. */
const lostError = (why) => Object.assign(new Error(`durable copy unreadable: ${why}`), { lost: true });

/**
 * `cfg`: durableConfigOf's answer. `store`: the replay store the markers live
 * in. `dir`: the large store's folder. `room(bytes)`: resolves a function
 * that gives the place back once `bytes` more fit on this disk (the large
 * store makes room under its bound), or null when they do not.
 * `bucketMaxBytes`: the most the objects listed in the bucket may hold
 * together before a new copy is not sent.
 */
export function createDurableCopies({ cfg, store, dir, now = () => Date.now(), room = async () => () => {}, bucketMaxBytes = Infinity, log = (line) => console.warn(line) }) {
  const counts = { queued: 0, put: 0, putFailed: 0, putRetried: 0, putSkipped: 0, putRefusedQueue: 0, putRefusedBucket: 0, markerFailed: 0, hydrated: 0, hydrateBusy: 0, lost: 0, removed: 0, removeFailed: 0, swept: 0, sweeps: 0, sweepFailed: 0 };
  // Bytes this module holds in memory now, and the most it has held: slices
  // of answers on their way to or from the bucket, never an answer.
  let heldBytes = 0, heldPeak = 0;
  const hold = (n) => { heldBytes += n; if (heldBytes > heldPeak) heldPeak = heldBytes; };
  const unhold = (n) => { heldBytes = Math.max(0, heldBytes - n); };
  let bucketBytes = 0, bucketObjects = 0;
  let lastLogAt = 0;
  const say = (line) => { const t = Date.now(); if (t - lastLogAt < 60_000) return; lastLogAt = t; try { log(`[idempotency-durable] ${line}`); } catch { /* a log line never breaks a copy */ } };
  const drain = (res) => res?.body?.cancel?.().catch(() => {});

  // ---- uploads ------------------------------------------------------------
  const queue = []; // jobs waiting, oldest first; at most UPLOAD_QUEUE_MAX
  const live = new Map(); // name -> job, queued or running: at most UPLOAD_QUEUE_MAX + UPLOADS_AT_ONCE
  let active = 0;
  let idle = []; // resolvers of flush()
  const settle = () => { if (active === 0 && queue.length === 0) { const w = idle; idle = []; for (const r of w) r(); } };

  /** The object's bytes for one file, a slice at a time. */
  async function* sealed(fh, job, key, iv) {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aadOf(job.id, job.exp, job.bytes));
    yield Buffer.concat([MAGIC, iv]);
    const slice = Buffer.allocUnsafe(Math.min(SLICE_BYTES, job.bytes));
    hold(slice.length);
    try {
      for (let at = 0; at < job.bytes;) {
        const { bytesRead } = await fh.read(slice, 0, Math.min(slice.length, job.bytes - at), at);
        if (!bytesRead) throw new Error("the file ended early");
        at += bytesRead;
        const out = cipher.update(slice.subarray(0, bytesRead));
        hold(out.length);
        try { yield out; } finally { unhold(out.length); }
      }
    } finally { unhold(slice.length); }
    yield Buffer.concat([cipher.final(), cipher.getAuthTag()]);
  }
  const deleteObject = async (id, exp) => {
    try {
      const res = await s3Once("DELETE", durableObjectKey(id, exp), { c: cfg, timeoutMs: SMALL_DEADLINE_MS });
      await drain(res);
      // A delete of an object that is not there is a delete that held.
      if (res.ok || res.status === 404) { counts.removed++; return true; }
      counts.removeFailed++; say(`DELETE answered HTTP ${res.status}; the sweep or the bucket's lifecycle rule removes the object`);
    } catch { counts.removeFailed++; say("DELETE failed in transport; the sweep or the bucket's lifecycle rule removes the object"); }
    return false;
  };
  /** One attempt. Resolves "put", "skipped" or "marker"; throws on a failed PUT. */
  const sendOnce = async (job) => {
    if (job.cancelled || job.exp - now() < UPLOAD_MIN_LIFE_MS) return "skipped";
    let fh = null;
    try { fh = await privateOpenAsync(join(dir, job.name)); } catch { return "skipped"; } // the file is gone
    try {
      if ((await fh.stat()).size !== job.bytes) return "skipped";
      const key = randomBytes(KEY_BYTES), iv = randomBytes(IV_BYTES);
      const res = await s3Once("PUT", durableObjectKey(job.id, job.exp), { body: Readable.from(sealed(fh, job, key, iv), { objectMode: false }), contentLength: job.bytes + DURABLE_OVERHEAD_BYTES, c: cfg, timeoutMs: PUT_DEADLINE_MS });
      await drain(res);
      if (!res.ok) throw Object.assign(new Error("PUT refused"), { status: res.status });
      // The key is written only now, once the object is whole in the bucket:
      // a marker is the word that a copy can be read back.
      const marker = { [DURABLE_MARK]: 1, exp: job.exp, bytes: job.bytes, sha256: job.sha256, k: key.toString("base64") };
      let marked = false;
      const life = job.exp - now();
      if (!job.cancelled && life > 0) {
        try { marked = (await store.set(`${job.key}${DURABLE_KEY_SUFFIX}`, marker, Buffer.byteLength(JSON.stringify(marker), "utf8"), { ttlMs: life, replaces: true })) !== false; } catch { marked = false; }
      }
      // No marker (the store did not take it), or the answer was dropped
      // while its copy was on the way: nothing can read the object, so it goes.
      if (!marked || job.cancelled) {
        if (marked) await Promise.resolve(store.set(`${job.key}${DURABLE_KEY_SUFFIX}`, null, 4, { ttlMs: 1 })).catch(() => {});
        await deleteObject(job.id, job.exp);
        return job.cancelled ? "skipped" : "marker";
      }
      return "put";
    } finally { await fh.close().catch(() => {}); }
  };
  const run = async (job) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const how = await sendOnce(job);
        if (how === "put") counts.put++;
        else if (how === "marker") { counts.markerFailed++; say("a copy was sent and its marker was not taken by the replay store; the object was deleted"); }
        else counts.putSkipped++;
        return;
      } catch (e) {
        if (attempt >= 1) { counts.putFailed++; say(`PUT failed (${e?.status ? `HTTP ${e.status}` : "transport or deadline"}); the answer still replays from this process's disk`); return; }
        counts.putRetried++;
        await new Promise((r) => { const t = setTimeout(r, 1_000); t.unref?.(); });
      }
    }
  };
  const pump = () => {
    while (active < UPLOADS_AT_ONCE && queue.length) {
      const job = queue.shift();
      active++;
      run(job).catch(() => {}).finally(() => { active--; if (live.get(job.name) === job) live.delete(job.name); pump(); settle(); });
    }
  };

  // ---- reading a copy back ------------------------------------------------
  const flights = new Map(); // name -> promise of "here" | "busy" | "lost": at most HYDRATES_AT_ONCE
  /** The answer's bytes from the object's, a piece at a time; throws lostError on anything that is not this answer. */
  async function* opened(res, job, key) {
    const hash = createHash("sha256");
    let head = Buffer.alloc(0), tail = Buffer.alloc(0), decipher = null, plain = 0, got = 0;
    const want = job.bytes + DURABLE_OVERHEAD_BYTES;
    for await (const raw of res.body) {
      got += raw.length;
      if (got > want) throw lostError("longer than its answer");
      // One slice a turn, whatever size the transport hands over.
      for (let at = 0; at < raw.length; at += SLICE_BYTES) {
        let piece = Buffer.from(raw.buffer, raw.byteOffset + at, Math.min(SLICE_BYTES, raw.length - at));
        if (!decipher) {
          head = Buffer.concat([head, piece]);
          if (head.length < MAGIC.length + IV_BYTES) continue;
          if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw lostError("not an object of this kind");
          decipher = createDecipheriv("aes-256-gcm", key, head.subarray(MAGIC.length, MAGIC.length + IV_BYTES));
          decipher.setAAD(aadOf(job.id, job.exp, job.bytes));
          piece = head.subarray(MAGIC.length + IV_BYTES);
          head = null;
        }
        // The last 16 bytes are the tag: held back until the body ends.
        const all = tail.length ? Buffer.concat([tail, piece]) : piece;
        const keep = Math.min(TAG_BYTES, all.length);
        tail = Buffer.from(all.subarray(all.length - keep));
        const body = all.subarray(0, all.length - keep);
        if (!body.length) continue;
        const out = decipher.update(body);
        hash.update(out);
        plain += out.length;
        hold(out.length);
        try { yield out; } finally { unhold(out.length); }
        if (at + SLICE_BYTES < raw.length) await new Promise((r) => setImmediate(r));
      }
    }
    if (!decipher || tail.length !== TAG_BYTES || got !== want) throw lostError("shorter than its answer");
    try { decipher.setAuthTag(tail); const last = decipher.final(); if (last.length) { hash.update(last); plain += last.length; yield last; } } catch { throw lostError("not authentic"); }
    if (plain !== job.bytes || !secretEqual(hash.digest("hex"), job.sha256)) throw lostError("not this answer");
  }
  const fetchBack = async (job, key) => {
    // The place it takes on this disk, given back when it is a file here or given up.
    const release = await room(job.bytes);
    if (typeof release !== "function") return "busy";
    let res = null;
    try {
      try { res = await s3Once("GET", durableObjectKey(job.id, job.exp), { c: cfg, timeoutMs: GET_DEADLINE_MS }); } catch { say("GET failed in transport or at its deadline; the read answers busy"); return "busy"; }
      if (res.status === 404) return "lost";
      if (!res.ok || !res.body) { say(`GET answered HTTP ${res.status}; the read answers busy`); return "busy"; }
      try {
        // A private temp file, renamed into place only when every check held;
        // a throw from the reader removes it (src/private-file.js).
        await privateWriteAtomicAsync(join(dir, job.name), opened(res, job, key));
        return "here";
      } catch (e) {
        if (e?.lost === true) return "lost";
        say("a copy could not be read back whole (transport or disk); the read answers busy");
        return "busy";
      }
    } finally { release(); await drain(res); }
  };

  // ---- the sweep ----------------------------------------------------------
  let sweeping = null;
  const sweepOnce = async () => {
    counts.sweeps++;
    let token = "", total = 0, objects = 0, deletes = 0;
    for (let page = 0; page < LIST_PAGES_MAX; page++) {
      // Query names in order, as the signature's canonical form wants them.
      const q = `${token ? `continuation-token=${encodeURIComponent(token)}&` : ""}list-type=2&prefix=${encodeURIComponent(DURABLE_PREFIX)}`;
      const res = await s3Once("GET", "", { query: q, c: cfg, timeoutMs: SMALL_DEADLINE_MS });
      if (!res.ok) { await drain(res); throw Object.assign(new Error("list refused"), { status: res.status }); }
      const { objects: found, next } = parseListPage(await res.text());
      const t = now();
      for (const o of found) {
        const m = OBJECT.exec(o.key);
        if (!m) continue; // not ours to judge
        if (Number(m[1]) + SWEEP_PAST_MS <= t) {
          if (deletes >= SWEEP_DELETES_MAX) continue; // the next sweep
          deletes++;
          if (await deleteObject(m[2], Number(m[1]))) counts.swept++;
        } else { total += o.size; objects++; }
      }
      if (!next) break;
      token = next;
    }
    bucketBytes = total; bucketObjects = objects;
  };

  return {
    /**
     * Whether a copy of `bytes` more would be taken now: asked before the
     * reference is written, so a reference says a copy is on its way (`d`)
     * only when one is. False past the queue's bound, or when the objects
     * last listed in the bucket already hold `bucketMaxBytes`.
     */
    accepts(bytes) {
      if (queue.length >= UPLOAD_QUEUE_MAX) { counts.putRefusedQueue++; return false; }
      if (bucketBytes + bytes > bucketMaxBytes) { counts.putRefusedBucket++; return false; }
      return true;
    },
    /** Send a copy of the file `name` behind its answer. Returns at once. */
    enqueue({ key, name, id, exp, bytes, sha256 }) {
      if (live.has(name) || queue.length >= UPLOAD_QUEUE_MAX) return false;
      const job = { key, name, id, exp, bytes, sha256, cancelled: false };
      live.set(name, job);
      queue.push(job);
      counts.queued++;
      pump();
      return true;
    },
    /**
     * Read the copy of `job` ({ name, id, exp, bytes, sha256 }) back to this
     * disk under the marker's key `k`. Resolves "here" (the file is in
     * place), "lost" (it can never be read: not found, not authentic, not
     * this answer) or "busy" (not now: the bucket, the disk, or the wait).
     */
    async hydrate(job, k) {
      let flight = flights.get(job.name);
      if (!flight) {
        if (flights.size >= HYDRATES_AT_ONCE) { counts.hydrateBusy++; return "busy"; }
        flight = fetchBack(job, k).catch(() => "busy").finally(() => { flights.delete(job.name); });
        flights.set(job.name, flight);
      }
      let timer = null;
      const waited = new Promise((r) => { timer = setTimeout(() => r("busy"), HYDRATE_WAIT_MS); timer.unref?.(); });
      const how = await Promise.race([flight, waited]).finally(() => clearTimeout(timer));
      if (how === "here") counts.hydrated++; else if (how === "lost") counts.lost++; else counts.hydrateBusy++;
      return how;
    },
    /** The answer `name` kept is over: its copy on the way is abandoned and its object deleted. */
    async remove({ name, id, exp }) {
      const job = live.get(name);
      if (job) job.cancelled = true;
      return deleteObject(id, exp);
    },
    /** Delete every object whose time is past, whoever wrote it. One pass at a time. */
    sweep() {
      return (sweeping ||= sweepOnce().catch((e) => { counts.sweepFailed++; say(`the sweep's list failed (${e?.status ? `HTTP ${e.status}` : "transport or deadline"}); the next sweep reads again`); }).finally(() => { sweeping = null; }));
    },
    /** Resolves once no copy is queued or on its way, or after `timeoutMs`. */
    flush({ timeoutMs = 10_000 } = {}) {
      if (active === 0 && queue.length === 0) return Promise.resolve(true);
      let timer = null;
      const done = new Promise((r) => { idle.push(() => r(true)); });
      const late = new Promise((r) => { timer = setTimeout(() => r(false), timeoutMs); timer.unref?.(); });
      return Promise.race([done, late]).finally(() => clearTimeout(timer));
    },
    /** Counts for the operator view and the suite. Never a name, a key or a setting's value. */
    counts() { return { ...counts, uploading: active, waiting: queue.length, readingBack: flights.size, heldBytes, heldPeakBytes: heldPeak, bucketBytes, bucketObjects, addressing: cfg.addressing }; },
  };
}
