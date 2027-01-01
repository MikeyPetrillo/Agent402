// Large answers kept for a replay, by reference (src/idempotency.js).
//
// The replay store (src/idempotency-store.js) holds an answer in this
// process's memory and in Redis, which suits the answers most routes give.
// A video clip, an upscaled image or a frame set runs to tens of megabytes:
// held there, a few of them would push every other answer out of the local
// store and put a large value in Redis. Such an answer was simply not kept,
// so a charged buyer whose connection dropped, or whose settle came back
// unconfirmed, could not collect it with the same payment and waited for a
// refund instead (gap audit finding 9).
//
// An answer larger than IDEM_INLINE_MAX_BYTES and no larger than
// IDEM_MAX_BODY_BYTES is written here instead, as one private file (0600, in
// a 0700 directory) on this process's own disk, and the store keeps only a
// small reference to it, with the same life, under a key of its own (the
// answer's key plus LARGE_KEY_SUFFIX). A read of the answer's key reads both
// and, when a reference is there, reads the file back as bytes.
//
// Served as bytes: the file holds the answer's own JSON (the large part of
// what is kept, `opts.part`), the reference the rest and the answer's short
// fields. A replay checks the file's sha256 a slice per event-loop turn and
// sends the bytes as they are (sendAnswer), so no replay parses or
// serializes the answer in one turn: a JSON.parse and a res.json of an 80 MB
// answer held the loop 120 ms (scripts/test-idempotency-large.js times it).
//
// Why a key of its own: a build without this module (main before it, or a
// rollback, or the old process in a deploy's overlap, all sharing Redis)
// serves any value stored under an answer's key as that answer. A reference
// kept there would be replayed as a 200 whose body is the reference itself.
// Under its own key, such a build finds a miss and takes the normal path
// (scripts/test-idempotency-large.js runs main's middleware against it). The file's name is derived from the key
// itself (never from the reference), so a reference can only ever lead to the
// answer stored under its own key. The directory's name carries "cache",
// which the file backup leaves out (src/backup.js), so a paid answer never
// outlives its replay window in a backup.
//
// Bounds: the files together are held to IDEM_LARGE_DISK_MAX_MB (default
// 2048; the soonest to expire go first to make room), and the bytes being
// written or read at once to IDEM_LARGE_MEMORY_MAX_MB (default 96, one answer
// at the replay bound; each byte is held about three times while it is read
// or written: src/job-result-ceiling.js has the heap arithmetic). A replay
// the middleware sends is read from its file a slice at a time, under a budget
// of its own (REPLAYS_HELD_MAX_BYTES). A write
// past it is not kept (the call is answered as it always was; only its
// replay is lost, as before), and a read past it answers busy, so the request
// is told to retry shortly and is never run, or charged, a second time.
//
// The files are this process's: a replay that reaches another container (a
// deploy's overlap, a second replica) finds the reference and no file, and
// takes the normal path, exactly as an answer that was never kept.
//
// A DURABLE COPY (src/idempotency-durable.js), only with a bucket of its own
// configured and a shared store: the file is written and served here exactly
// as above, a copy encrypted under a key of its own is sent behind the answer,
// and a process that finds the reference and no file reads the copy back to
// its own disk first and then serves it through the same path. Then, and only
// then, the reference also carries `at` (when it was written) and `d: 1` (a
// copy is on its way), which a build without this code ignores. With no
// bucket configured nothing in this file runs differently from before: no
// field is added, no other key is read or written, no request leaves.
//
// A DEFINITE LOSS. With a durable copy configured, a read that finds the
// reference and can say that neither a file nor a copy will ever answer it
// (no copy was made and none is on its way, or the copy is not found, not
// authentic or not this answer) remembers the key (keptState): the proof the
// middleware books a lost kept answer on (src/idempotency.js sayNotKept). A
// bucket that does not answer is never a loss: the read answers busy.
import { createHash } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { readSync } from "node:fs";
import { createReadBudget, holdKeysOf, readHold, sendFileBytes } from "./job-read-budget.js";
import { ensurePrivateDirAsync, privateOpenAsync, privateReadFileAsync, privateWriteAtomicAsync } from "./private-file.js";
import { IDEM_INLINE_MAX_BYTES, IDEM_MAX_BODY_BYTES } from "./idempotency-limits.js";
import { IDEM_TTL_MS } from "./idempotency-store.js";
import { createDurableCopies, durableConfigOf, durableRefusalOf, durableMarkerOf, keptAnswerCopiesOn, DURABLE_KEY_SUFFIX, UPLOAD_GRACE_MS } from "./idempotency-durable.js";

/** The directory's name: it must match the backup's cache exclusion. */
export const LARGE_ANSWER_DIR_NAME = "agent402-idempotency-answer-cache";
/** The field a stored reference carries. */
export const LARGE_REF = "__agent402IdemLargeAnswer";
/** What the reference's key adds to the answer's key (keys are hex digests,
 *  so no answer's own key ends in it). */
export const LARGE_KEY_SUFFIX = ":large";
/** IDEM_LARGE_MEMORY_MAX_MB when unset. */
export const IDEM_LARGE_MEMORY_DEFAULT_MB = 96;
/** What a read answers while the memory bound is spent. */
export const LARGE_BUSY = "__agent402IdemLargeBusy";
export const isLargeBusy = (v) => Boolean(v && typeof v === "object" && v[LARGE_BUSY] === 1);

const MB = 1024 * 1024;
const mbOf = (value, dflt) => { const n = Number(value); return (Number.isFinite(n) && n > 0 ? n : dflt) * MB; };
const NAME = /^([0-9a-f]{64})-(\d{1,16})\.json$/;
/** The same while it is being written (src/private-file.js): left by a process that stopped in the middle. */
const HALF_WRITTEN = /^([0-9a-f]{64})-(\d{1,16})\.json\.(\d{1,10})\.\d+\.[0-9a-f]+\.tmp$/;
const idOf = (key) => createHash("sha256").update(`idem-large\n${String(key)}`).digest("hex");
/** A slice of bytes hashed per event-loop turn (an 80 MB answer in one
 *  update held the loop for tens of milliseconds). */
const DIGEST_SLICE_BYTES = 2 * 1024 * 1024;
async function digestInTurns(data) {
  const h = createHash("sha256");
  for (let at = 0; at < data.length; at += DIGEST_SLICE_BYTES) {
    h.update(data.subarray(at, at + DIGEST_SLICE_BYTES));
    if (at + DIGEST_SLICE_BYTES < data.length) await new Promise((r) => setImmediate(r));
  }
  return h.digest("hex");
}
/** The sha256 of a file's first `bytes`, one slice in memory at a time, or null when it is shorter. */
async function digestOfFile(fh, bytes) {
  const h = createHash("sha256"), buf = Buffer.allocUnsafe(Math.min(bytes, REPLAY_HOLD_BYTES));
  for (let at = 0; at < bytes;) {
    const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, bytes - at), at);
    if (!bytesRead) return null;
    h.update(buf.subarray(0, bytesRead));
    at += bytesRead;
  }
  return h.digest("hex");
}
/** A kept file's digest, read once and shared. A read that failed is not kept: the next replay reads again. */
function digestOnce(kept, fh, bytes) {
  if (!kept.digest) {
    const p = kept.digest = digestOfFile(fh, bytes).catch((e) => { if (kept.digest === p) kept.digest = null; throw e; });
  }
  return kept.digest;
}
/** What one replay holds in memory while it is checked and sent: a slice, never the answer. */
export const REPLAY_HOLD_BYTES = MB;
/** The most all replays hold together (one caller's a quarter of it: src/job-read-budget.js). */
export const REPLAYS_HELD_MAX_BYTES = 32 * MB;
const pathOf = (p) => (Array.isArray(p) && p.length <= 4 && p.every((k) => typeof k === "string" && k && k !== "__proto__") ? p : null);
const valueAt = (v, path) => { let at = v; for (const k of path) { if (!at || typeof at !== "object" || !Object.hasOwn(at, k)) return undefined; at = at[k]; } return at; };
/** `v` with the value at `path` replaced (copies along the path only). */
const placeAt = (v, path, x) => (path.length === 0 ? x : { ...v, [path[0]]: placeAt(v?.[path[0]], path.slice(1), x) });
/**
 * The short fields of a large answer, kept beside its bytes: every string of
 * at most 512 characters, number, boolean and null, in objects up to four
 * levels down (arrays and long strings left out), at most 256 fields. What a
 * replay reads of an answer before it is sent (src/provider-regions.js
 * answerBlockedHere reads `model` and the like) without its bytes parsed.
 */
export function largeFieldsOf(v) {
  let n = 0;
  const walk = (x, depth) => {
    if (x === null || typeof x === "number" || typeof x === "boolean") return x;
    if (typeof x === "string") return x.length <= 512 ? x : undefined;
    if (!x || typeof x !== "object" || Array.isArray(x) || depth >= 4) return undefined;
    const out = {};
    for (const k of Object.keys(x)) {
      if (n >= 256) break;
      const w = walk(x[k], depth + 1);
      if (w !== undefined) { out[k] = w; n++; }
    }
    return out;
  };
  return walk(v, 0) ?? null;
}
/** The field a large answer read back carries in place of its value. */
export const LARGE_BODY = "__agent402IdemLargeBody";
/** A large answer read back: its JSON bytes as written (`data`) and its short
 *  fields (`fields`). Sent as the bytes (sendLargeBody); serializing it
 *  (JSON.stringify, res.json) still gives the answer, by a parse, so a path
 *  that does not know the handle answers right, only slower. */
const largeBodyOf = (data, fields) => Object.defineProperties({}, {
  [LARGE_BODY]: { value: 1, enumerable: false },
  data: { value: data, enumerable: false },
  bytes: { value: data.length, enumerable: false },
  fields: { value: fields && typeof fields === "object" ? fields : null, enumerable: false },
  toJSON: { value() { return JSON.parse(data.toString("utf8")); }, enumerable: false },
});
/** The same for an answer left in its file: `file` (an open FileHandle) is
 *  read a slice at a time as it is sent, under `pace` (sendFileBytes). */
const largeFileOf = (file, bytes, fields, pace) => Object.defineProperties({}, {
  [LARGE_BODY]: { value: 1, enumerable: false },
  file: { value: file, enumerable: false },
  bytes: { value: bytes, enumerable: false },
  pace: { value: pace, enumerable: false },
  fields: { value: fields && typeof fields === "object" ? fields : null, enumerable: false },
  toJSON: { value() {
    const data = Buffer.alloc(bytes);
    for (let at = 0; at < bytes;) { const n = readSync(file.fd, data, at, bytes - at, at); if (!n) break; at += n; }
    return JSON.parse(data.toString("utf8"));
  }, enumerable: false },
});
export const isLargeBody = (v) => Boolean(v && typeof v === "object" && v[LARGE_BODY] === 1 && (Buffer.isBuffer(v.data) || v.file));
/** What a replay reads of an answer before sending it: its short fields when
 *  it is a large answer read back, else the answer. */
export const answerFieldsOf = (v) => (isLargeBody(v) ? v.fields : v);
/**
 * Send an answer as JSON: a large answer read back goes out as its bytes, with
 * no parse, no serialization and no ETag pass over them (each a long turn at
 * tens of megabytes); any other answer through res.json, as always.
 */
export function sendAnswer(res, body) {
  if (!isLargeBody(body)) return res.json(body);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(body.bytes));
  return body.file ? sendFileBytes(res, body.file, body.bytes, body.pace) : res.end(body.data);
}
const refOf = (v) => {
  const ref = v && typeof v === "object" && !Array.isArray(v) ? v[LARGE_REF] : null;
  return ref && typeof ref === "object" ? ref : null;
};

// The stores this process built, newest last (one in production): the
// operator's perf view reads their counts (largeAnswerCounts), so a refusal
// for disk or memory, a busy read and a missing file are seen, not only kept.
const LIVE = new Set();
/** Counts and bytes of the newest large-answer store this process built, or null (/__operator/perf.json). */
export function largeAnswerCounts() {
  const last = [...LIVE].at(-1);
  return last ? last.largeAnswers() : null;
}
/** Wait, at most `timeoutMs`, for the durable copies still on their way (the drain); at once when none is configured. */
export function largeAnswerDurableFlush({ timeoutMs = 10_000 } = {}) {
  return Promise.all([...LIVE].map((s) => s.flushDurable({ timeoutMs }))).then(() => {});
}
/** An answer with more life than this gets no durable copy: the bucket's own
 *  lifecycle rule (one day) would remove the object before its time. */
export const DURABLE_MAX_LIFE_MS = 20 * 3600_000;
/** Keys this process has read as lost, at most. */
const LOST_KEYS_MAX = 1024;

// Settings that ask for a durable copy and are refused (a backup's bucket):
// said once a process, as the server builds its store at boot, with setting
// names only. Not said when the copy is switched off (IDEM_LARGE_DURABLE=off).
let durableRefusalSaid = false;
function sayDurableRefusal() {
  if (durableRefusalSaid || String(process.env.IDEM_LARGE_DURABLE || "").trim().toLowerCase() === "off") return;
  let why = null;
  try { why = durableRefusalOf(); } catch { why = null; }
  if (!why) return;
  durableRefusalSaid = true;
  console.warn(`[idempotency-durable] durable copies of large kept answers are OFF: ${why}. Large answers are kept on this process's disk only.`);
}

/**
 * Wrap a replay store so answers past the inline bound are kept by reference.
 * Every other method passes through unchanged.
 */
export function withLargeAnswers(store, {
  dir = process.env.IDEM_LARGE_DIR || join(dataRoot(), LARGE_ANSWER_DIR_NAME),
  inlineMaxBytes = IDEM_INLINE_MAX_BYTES,
  maxBytes = IDEM_MAX_BODY_BYTES,
  diskMaxBytes = mbOf(process.env.IDEM_LARGE_DISK_MAX_MB, 2048),
  memoryMaxBytes = mbOf(process.env.IDEM_LARGE_MEMORY_MAX_MB, IDEM_LARGE_MEMORY_DEFAULT_MB),
  ttlMs = IDEM_TTL_MS,
  now = () => Date.now(),
  sweepEveryMs = 60_000,
  // The bucket a durable copy goes to (durableConfigOf's shape), or null for
  // none. Unset: the settings, and only beside a shared store with a Redis
  // named, since the key of a copy lives in that store and nowhere else.
  durable: durableGiven = undefined,
} = {}) {
  // name -> { id, exp, bytes }: what this process wrote and has not removed.
  const files = new Map();
  let diskBytes = 0;
  // name -> { exp, bytes }: files in the folder this process did not write, as
  // last listed. Never read, but they fill the disk and end like any other.
  const others = new Map();
  let othersBytes = 0;
  let held = 0; // bytes being written or read now
  let ready = null;
  const counts = { kept: 0, read: 0, refusedSize: 0, refusedDisk: 0, refusedMemory: 0, busy: 0, missing: 0, swept: 0 };

  const forget = (name) => { const f = files.get(name); if (f) { diskBytes -= f.bytes; files.delete(name); } };
  const forgetOther = (name) => { const f = others.get(name); if (f) { othersBytes -= f.bytes; others.delete(name); } };
  let removed = new Set(); // names removed while the folder is being listed
  // `copy`: the answer itself is over (its time, a drop, a newer copy of the
  // same key), so its durable copy goes too. A file removed only to make room
  // keeps its copy, and is read back from it if it is asked for again.
  const remove = async (name, { copy = false } = {}) => {
    if (copy && durable) { const m = NAME.exec(name); if (m) void durable.remove({ name, id: m[1], exp: Number(m[2]) }).catch(() => {}); }
    removed.add(name); forget(name); forgetOther(name);
    try { await rm(join(dir, name), { force: true }); } catch { /* the next sweep */ }
    removed.add(name); forgetOther(name); // a listing begun meanwhile may have seen it
  };
  // A file this process did not write is never read (a reference only leads
  // to a file in `files`). What another process left is removed once its life
  // is over, at every sweep: a restart must not outlive the time promised. One
  // still in its life may be another live process's, and stays.
  let listing = null;
  const list = () => (listing ||= listOnce().finally(() => { listing = null; }));
  const listOnce = async () => {
    removed = new Set();
    let names = [];
    try { names = await readdir(dir); } catch { names = []; }
    const here = new Set(names);
    for (const n of [...others.keys()]) if (!here.has(n)) forgetOther(n);
    for (const n of names) {
      const m = NAME.exec(n), half = m ? null : HALF_WRITTEN.exec(n);
      if ((!m && !half) || files.has(n) || removed.has(n)) continue;
      const exp = Number((m || half)[2]);
      if (exp <= now()) { await remove(n); counts.swept++; continue; }
      if (others.has(n) || (half && Number(half[3]) === process.pid)) continue;
      let bytes = 0;
      try { bytes = (await lstat(join(dir, n))).size; } catch { continue; }
      if (files.has(n) || others.has(n) || removed.has(n)) continue;
      others.set(n, { exp, bytes });
      othersBytes += bytes;
    }
  };
  const prepare = () => (ready ||= (async () => { await ensurePrivateDirAsync(dir); await list(); if (durable) void durable.sweep(); })().catch((e) => { ready = null; throw e; }));
  const sweep = async () => {
    const t = now();
    for (const [name, f] of [...files]) if (f.exp <= t) { await remove(name, { copy: true }); counts.swept++; }
    await list();
    for (const [k, l] of [...lost]) if (l.exp <= t) lost.delete(k);
    if (durable) await durable.sweep();
  };
  const timer = setInterval(() => { sweep().catch(() => {}); }, sweepEveryMs);
  timer.unref?.();

  const replays = createReadBudget({ maxBytes: REPLAYS_HELD_MAX_BYTES, keysOf: (who) => holdKeysOf(who, { networks: false }) });
  const take = (n) => { if (held + n > memoryMaxBytes && held > 0) return false; held += n; return true; };
  const give = (n) => { held = Math.max(0, held - n); };
  // Room for `bytes` more under the disk bound: the soonest to expire go first.
  let incoming = 0; // bytes of copies being read back to this disk now
  const makeRoom = async (bytes) => {
    if (diskBytes + othersBytes + incoming + bytes > diskMaxBytes) {
      const order = [...files, ...others].sort((a, b) => a[1].exp - b[1].exp);
      for (const [n] of order) { if (diskBytes + othersBytes + incoming + bytes <= diskMaxBytes) break; await remove(n); }
    }
    return diskBytes + othersBytes + incoming + bytes <= diskMaxBytes;
  };
  // The copies are built on the predicate copy reads (keptAnswerCopiesOn: the
  // bucket settings and a REDIS_URL that is not blank), so a page that names
  // them and this store cannot answer differently for one environment.
  const durableCfg = durableGiven === undefined ? (store.kind === "shared" && keptAnswerCopiesOn() ? durableConfigOf() : null) : durableGiven;
  if (durableGiven === undefined && !durableCfg) sayDurableRefusal();
  const durable = durableCfg ? createDurableCopies({
    cfg: durableCfg, store, dir, now, bucketMaxBytes: diskMaxBytes,
    // The place a copy read back takes on this disk, held until it is a file here or given up.
    room: async (bytes) => {
      if (bytes > diskMaxBytes) return null;
      try { await prepare(); } catch { return null; }
      if (!(await makeRoom(bytes))) return null;
      incoming += bytes;
      let given = false;
      return () => { if (!given) { given = true; incoming = Math.max(0, incoming - bytes); } };
    },
  }) : null;
  // key -> { exp, bytes }: answers this process read as definitely lost (a
  // reference, no file, and no copy that can ever be read), until their time.
  const lost = new Map();
  // Reads that say when they failed: a failed read is never "nothing there".
  const readOf = typeof store.read === "function" ? (k) => store.read(k) : async (k) => { try { return { body: await store.get(k), failed: false }; } catch { return { body: null, failed: true }; } };
  // key -> true: the last read of its answer here found nothing and could not ask the shared store.
  const unread = new Map();
  const noteUnread = (key, failed) => { unread.delete(key); if (failed) { unread.set(key, true); while (unread.size > LOST_KEYS_MAX) unread.delete(unread.keys().next().value); } };
  const noteLost = (key, exp, bytes) => { lost.delete(key); lost.set(key, { exp, bytes }); while (lost.size > LOST_KEYS_MAX) lost.delete(lost.keys().next().value); };
  // A reference with no file here: "here" once its copy is a file on this
  // disk, "busy" when that cannot be said now (the bucket, the disk, a copy
  // that may still be on its way), "lost" when it never will be.
  const recover = async (key, name, ref, exp, bytes) => {
    // The marker that could not be read says nothing of the copy: asked again, never lost.
    const read = await readOf(`${key}${DURABLE_KEY_SUFFIX}`);
    if (read.failed) return "busy";
    const marker = durableMarkerOf(read.body);
    if (marker && marker.exp === exp && marker.bytes === bytes && marker.sha256 === ref.sha256) {
      const id = idOf(key);
      const how = await durable.hydrate({ name, id, exp, bytes, sha256: ref.sha256 }, marker.k);
      if (how === "here") {
        if (!files.has(name)) { forgetOther(name); files.set(name, { id, exp, bytes }); diskBytes += bytes; }
        lost.delete(key);
      } else if (how === "lost") noteLost(key, exp, bytes);
      return how;
    }
    // No marker yet: the copy may be on its way from the process that wrote the answer.
    if (ref.d === 1 && Number(ref.at) > 0 && now() - Number(ref.at) < UPLOAD_GRACE_MS) return "busy";
    noteLost(key, exp, bytes);
    return "lost";
  };

  const wrapped = {
    ...store,
    kind: store.kind,
    local: store.local,
    /**
     * `opts.onOpen`: the caller sends the answer from its file. It is handed
     * the function that closes the file and gives the replay's place back,
     * which it calls when the response ends; `opts.who` are the caller's keys
     * (src/dispatch-caller.js provenCallerKeysOf), which bound its share, and
     * a reader that does not take the answer at a pace is cut off. Without
     * `onOpen` the answer's bytes are read whole, under the memory bound.
     */
    async get(key, { onOpen = null, who = null } = {}) {
      // Both reads at once: a lookup takes no longer than it did.
      const [{ body: v, failed }, { body: r, failed: refFailed }] = await Promise.all([typeof store.read === "function" ? store.read(key) : store.get(key).then((body) => ({ body, failed: false })), readOf(`${key}${LARGE_KEY_SUFFIX}`)]);
      noteUnread(key, (failed || refFailed) && (v === null || v === undefined) && (r === null || r === undefined));
      // A reference is never an answer, wherever it is found.
      const plain = refOf(v) ? null : v;
      const ref = refOf(r);
      if (!ref) return plain;
      const exp = Number(ref.exp), bytes = Number(ref.bytes);
      const path = pathOf(ref.part);
      if (!(exp > now()) || !(bytes > 0) || typeof ref.sha256 !== "string" || !path) return plain;
      if (path.length > 0 && !(ref.shell && typeof ref.shell === "object")) return plain;
      const name = `${idOf(key)}-${exp}.json`;
      // Another container's file: what this key holds inline, if anything (an
      // answer kept after this one), but only when the inline copy this answer
      // replaced is known to be gone: otherwise it may be that one, without
      // its charge, and the key reads as a miss.
      const other = ref.cleared === true ? plain : null;
      if (!files.has(name)) {
        const how = durable ? await recover(key, name, ref, exp, bytes) : "gone";
        if (how === "busy") { counts.busy++; return { [LARGE_BUSY]: 1 }; }
        if (how !== "here") { counts.missing++; return other; }
      }
      if (typeof onOpen === "function") {
        const hold = readHold(replays, { who });
        if (!hold.grow(REPLAY_HOLD_BYTES)) { counts.busy++; return { [LARGE_BUSY]: 1 }; }
        let file = null, open = true;
        const close = () => { if (!open) return; open = false; hold.release(); file?.close().catch(() => {}); };
        try {
          file = await privateOpenAsync(join(dir, name));
          // Read against its digest once: the file is this process's own and private.
          const kept = files.get(name);
          const whole = (await file.stat()).size === bytes && (await digestOnce(kept, file, bytes)) === ref.sha256;
          if (!whole) { close(); counts.missing++; return other; }
          counts.read++;
          const handle = largeFileOf(file, bytes, ref.fields, hold.pace());
          onOpen(close);
          return path.length ? placeAt(ref.shell, path, handle) : handle;
        } catch { close(); counts.missing++; return other; }
      }
      if (!take(bytes)) { counts.busy++; return { [LARGE_BUSY]: 1 }; }
      try {
        // The bytes as written, never decoded or parsed here: the digest is
        // taken a slice per turn, and the answer is sent as these bytes.
        const data = await privateReadFileAsync(join(dir, name), { encoding: null });
        if (data.length !== bytes || (await digestInTurns(data)) !== ref.sha256) { counts.missing++; return other; }
        counts.read++;
        const handle = largeBodyOf(data, ref.fields);
        return path.length ? placeAt(ref.shell, path, handle) : handle;
      } catch { counts.missing++; return other; } finally { give(bytes); }
    },
    /**
     * `opts.part`: where in `value` the large part sits (a list of keys; none:
     * the whole value), and `opts.text`: that part already serialized
     * (JSON.stringify), so it is serialized once. The file holds the part's
     * bytes; the reference holds the rest of the value (small) and the part's
     * short fields (largeFieldsOf), which a replay reads without the bytes.
     * `opts.text` may also be the raw bytes of a file answer, its place in
     * `value` null, and `opts.byReference` keeps one here whatever its size
     * (src/idempotency-files.js).
     * `opts.replaces`: an earlier copy of this answer, kept without its
     * charge, must be gone before this one is kept. Of the three only
     * `replaces` reaches the inner store, with an answer kept inline (a shared
     * store then answers false when its write did not land).
     */
    async set(key, value, size, opts = {}) {
      const { text: given, part, replaces = false, byReference = false, ...rest } = opts && typeof opts === "object" ? opts : {};
      if (!byReference && !(size > inlineMaxBytes)) return store.set(key, value, size, replaces ? { ...rest, replaces: true } : rest);
      if (size > maxBytes) { counts.refusedSize++; return false; }
      if (size > diskMaxBytes) { counts.refusedDisk++; return false; }
      const path = pathOf(part ?? []);
      if (!path) return false;
      const partValue = valueAt(value, path);
      if (partValue === undefined) return false;
      if (!take(size)) { counts.refusedMemory++; return false; }
      try {
        await prepare();
        const life = Number(rest.ttlMs) > 0 ? Math.ceil(Number(rest.ttlMs)) : ttlMs;
        const exp = now() + life;
        const id = idOf(key);
        const name = `${id}-${exp}.json`;
        const data = Buffer.isBuffer(given) ? given : Buffer.from(typeof given === "string" ? given : JSON.stringify(partValue), "utf8");
        const bytes = data.length;
        // One file per key: an earlier copy (the same answer, kept again as
        // charged) gives way, then the soonest to expire until it fits.
        for (const [n, f] of [...files]) if (f.id === id) await remove(n, { copy: true });
        await makeRoom(bytes);
        const sha256 = await digestInTurns(data);
        await privateWriteAtomicAsync(join(dir, name), data);
        forgetOther(name);
        files.set(name, { id, exp, bytes });
        diskBytes += bytes;
        // What the key held inline before (the first write, uncharged, of an
        // answer now kept again as charged) expires before the reference is
        // written: once this process's file is gone (a restart, another
        // container) a read falls back to the inline copy, which would be
        // replayed without its charge. Not expired, a charged rewrite is not
        // kept (the caller then drops the key: src/idempotency.js); a first
        // answer is, its reference saying so (`cleared`).
        let cleared = false;
        try { cleared = (await store.set(key, null, 4, { ttlMs: 1 })) !== false; } catch { cleared = false; }
        if (!cleared && (replaces || store.kind !== "shared")) { await remove(name); return false; }
        // A durable copy is made only for an answer the bucket's own rule would not outlive.
        const copied = Boolean(durable) && life <= DURABLE_MAX_LIFE_MS && durable.accepts(bytes);
        const ref = { [LARGE_REF]: { exp, bytes, sha256, cleared, part: path, fields: largeFieldsOf(partValue), ...(path.length ? { shell: placeAt(value, path, null) } : {}), ...(copied ? { at: now(), d: 1 } : {}) } };
        const ok = await store.set(`${key}${LARGE_KEY_SUFFIX}`, ref, Buffer.byteLength(JSON.stringify(ref), "utf8"), { ...rest, ttlMs: life });
        if (ok === false) { await remove(name); return false; }
        counts.kept++;
        lost.delete(key);
        // Behind the answer: returns at once, and a copy that fails only loses the copy.
        if (copied) durable.enqueue({ key, name, id, exp, bytes, sha256 });
        return true;
      } catch {
        return false;
      } finally { give(size); }
    },
    /**
     * Forget what a key keeps, inline and by reference: its file goes, and
     * both entries are written to expire at once in every layer (a resend
     * finds nothing, on this container or another).
     */
    async drop(key) {
      const id = idOf(key);
      for (const [n, f] of [...files]) if (f.id === id) await remove(n, { copy: true });
      lost.delete(key);
      const gone = await Promise.all([
        store.set(`${key}${LARGE_KEY_SUFFIX}`, null, 4, { ttlMs: 1 }).catch(() => false),
        store.set(key, null, 4, { ttlMs: 1 }).catch(() => false),
        // The key of its copy, wherever the copy was written: without it the object cannot be read.
        ...(durable ? [store.set(`${key}${DURABLE_KEY_SUFFIX}`, null, 4, { ttlMs: 1 }).catch(() => false)] : []),
      ]);
      return gone.every((x) => x !== false);
    },
    /** Whether a durable copy is made here (a bucket of its own is configured). */
    keepsDurable: Boolean(durable),
    /**
     * `{ exp, bytes }` when a read in this process found `key`'s answer kept
     * (its reference, still in its life) and definitely lost: no file here and
     * no copy that can ever be read. Null otherwise, and always null without a
     * durable copy configured: there, an answer not held here may be on
     * another container's disk, and nothing says it is lost.
     */
    keptState(key) {
      const l = lost.get(key);
      return l && l.exp > now() ? { exp: l.exp, bytes: l.bytes } : null;
    },
    /** Whether the last read of `key` here found nothing because the shared store could not be read: then nothing says
     *  the answer is gone, and no caller may say so or book its debt. */
    unreadState(key) { return unread.get(key) === true; },
    /**
     * Rewrite the small part of `key`'s reference: `make(shell, part)` is
     * handed the answer's stored form without its bytes (undefined when the
     * file is the whole answer) and answers `{ shell, part }`, the form the
     * bytes now sit in. The bytes, their file and the reference's life are
     * untouched. Resolves true only when every process reads the new form
     * (the shared store took the write): a process that still holds the file
     * then serves the answer in that form, and so does a build without this
     * method, which reads the reference as any other. Throws when the
     * reference could not be read: false says there is none to rewrite.
     */
    async reshell(key, make) {
      const { body: r, failed } = await readOf(`${key}${LARGE_KEY_SUFFIX}`);
      if (failed) throw new Error("the reference could not be read");
      const ref = refOf(r);
      if (!ref) return false;
      const exp = Number(ref.exp), path = pathOf(ref.part), life = exp - now();
      if (!(life > 0) || !path || (path.length > 0 && !(ref.shell && typeof ref.shell === "object"))) return false;
      let next = null;
      try { next = make(path.length ? ref.shell : undefined, path); } catch { next = null; }
      const part = pathOf(next?.part);
      if (!part || !part.length || !(next.shell && typeof next.shell === "object") || valueAt(next.shell, part) !== null) return false;
      const out = { [LARGE_REF]: { ...ref, part, shell: next.shell } };
      try { return (await store.set(`${key}${LARGE_KEY_SUFFIX}`, out, Buffer.byteLength(JSON.stringify(out), "utf8"), { ttlMs: Math.ceil(life), replaces: true })) !== false; } catch { return false; }
    },
    /** Resolves once no durable copy is on its way, or after `timeoutMs` (the drain). */
    flushDurable({ timeoutMs = 10_000 } = {}) { return durable ? durable.flush({ timeoutMs }) : Promise.resolve(true); },
    /** Counts and bytes (operator view and tests). */
    largeAnswers() { return { ...counts, ...(durable ? { durable: durable.counts(), lostKeys: lost.size } : {}), files: files.size, diskBytes, othersFiles: others.size, othersBytes, heldBytes: held, replays: replays.view(), diskMaxBytes, memoryMaxBytes, maxBytes, inlineMaxBytes, pendingRemovals: typeof store.pendingRemovals === "function" ? store.pendingRemovals() : null }; },
    stop() { clearInterval(timer); LIVE.delete(wrapped); store.stop?.(); },
  };
  LIVE.add(wrapped);
  return wrapped;
}
