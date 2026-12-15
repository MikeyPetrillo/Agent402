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
// or written: src/job-result-ceiling.js has the heap arithmetic). A write
// past it is not kept (the call is answered as it always was; only its
// replay is lost, as before), and a read past it answers busy, so the request
// is told to retry shortly and is never run, or charged, a second time.
//
// The files are this process's: a replay that reaches another container (a
// deploy's overlap, a second replica) finds the reference and no file, and
// takes the normal path, exactly as an answer that was never kept.
import { createHash } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { ensurePrivateDirAsync, privateReadFileAsync, privateWriteAtomicAsync } from "./private-file.js";
import { IDEM_INLINE_MAX_BYTES, IDEM_MAX_BODY_BYTES } from "./idempotency-limits.js";
import { IDEM_TTL_MS } from "./idempotency-store.js";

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
export const isLargeBody = (v) => Boolean(v && typeof v === "object" && v[LARGE_BODY] === 1 && Buffer.isBuffer(v.data));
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
  return res.end(body.data);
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
} = {}) {
  // name -> { id, exp, bytes }: what this process wrote and has not removed.
  const files = new Map();
  let diskBytes = 0;
  let held = 0; // bytes being written or read now
  let ready = null;
  const counts = { kept: 0, read: 0, refusedSize: 0, refusedDisk: 0, refusedMemory: 0, busy: 0, missing: 0, swept: 0 };

  const forget = (name) => { const f = files.get(name); if (f) { diskBytes -= f.bytes; files.delete(name); } };
  const remove = async (name) => { forget(name); try { await rm(join(dir, name), { force: true }); } catch { /* the next sweep */ } };
  // A file this process did not write is never read (a reference only leads
  // to a file in `files`). What an earlier process left past its life is
  // removed; one still in its life may be another live process's, and stays.
  const prepare = () => (ready ||= (async () => {
    await ensurePrivateDirAsync(dir);
    let names = [];
    try { names = await readdir(dir); } catch { names = []; }
    const t = now();
    for (const n of names) {
      const m = NAME.exec(n);
      if (m && Number(m[2]) <= t) { try { await rm(join(dir, n), { force: true }); } catch { /* left */ } }
    }
  })().catch((e) => { ready = null; throw e; }));
  const sweep = async () => {
    const t = now();
    for (const [name, f] of [...files]) if (f.exp <= t) { await remove(name); counts.swept++; }
  };
  const timer = setInterval(() => { sweep().catch(() => {}); }, sweepEveryMs);
  timer.unref?.();

  const take = (n) => { if (held + n > memoryMaxBytes && held > 0) return false; held += n; return true; };
  const give = (n) => { held = Math.max(0, held - n); };

  const wrapped = {
    ...store,
    kind: store.kind,
    local: store.local,
    async get(key) {
      // Both reads at once: a lookup takes no longer than it did.
      const [v, r] = await Promise.all([store.get(key), store.get(`${key}${LARGE_KEY_SUFFIX}`).catch(() => null)]);
      // A reference is never an answer, wherever it is found.
      const plain = refOf(v) ? null : v;
      const ref = refOf(r);
      if (!ref) return plain;
      const exp = Number(ref.exp), bytes = Number(ref.bytes);
      const path = pathOf(ref.part);
      if (!(exp > now()) || !(bytes > 0) || typeof ref.sha256 !== "string" || !path) return plain;
      if (path.length > 0 && !(ref.shell && typeof ref.shell === "object")) return plain;
      const name = `${idOf(key)}-${exp}.json`;
      // Another container's file: what this key holds inline, if anything
      // (a build without large answers would serve the same), else a miss.
      if (!files.has(name)) { counts.missing++; return plain; }
      if (!take(bytes)) { counts.busy++; return { [LARGE_BUSY]: 1 }; }
      try {
        // The bytes as written, never decoded or parsed here: the digest is
        // taken a slice per turn, and the answer is sent as these bytes.
        const data = await privateReadFileAsync(join(dir, name), { encoding: null });
        if (data.length !== bytes || (await digestInTurns(data)) !== ref.sha256) { counts.missing++; return plain; }
        counts.read++;
        const handle = largeBodyOf(data, ref.fields);
        return path.length ? placeAt(ref.shell, path, handle) : handle;
      } catch { counts.missing++; return plain; } finally { give(bytes); }
    },
    /**
     * `opts.part`: where in `value` the large part sits (a list of keys; none:
     * the whole value), and `opts.text`: that part already serialized
     * (JSON.stringify), so it is serialized once. The file holds the part's
     * bytes; the reference holds the rest of the value (small) and the part's
     * short fields (largeFieldsOf), which a replay reads without the bytes.
     * Neither option is passed to the inner store.
     */
    async set(key, value, size, opts = {}) {
      const { text: given, part, ...rest } = opts && typeof opts === "object" ? opts : {};
      if (!(size > inlineMaxBytes)) return store.set(key, value, size, rest);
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
        const data = Buffer.from(typeof given === "string" ? given : JSON.stringify(partValue), "utf8");
        const bytes = data.length;
        // One file per key: an earlier copy (the same answer, kept again as
        // charged) gives way, then the soonest to expire until it fits.
        for (const [n, f] of [...files]) if (f.id === id) await remove(n);
        if (diskBytes + bytes > diskMaxBytes) {
          const order = [...files].sort((a, b) => a[1].exp - b[1].exp);
          for (const [n] of order) { if (diskBytes + bytes <= diskMaxBytes) break; await remove(n); }
        }
        const sha256 = await digestInTurns(data);
        await privateWriteAtomicAsync(join(dir, name), data);
        files.set(name, { id, exp, bytes });
        diskBytes += bytes;
        // What the key held inline before (the first write, uncharged, of an
        // answer now kept again as charged) expires before the reference is
        // written: once this process's file is gone (a restart, another
        // container) a read falls back to the inline copy, which would be
        // replayed without its charge. Not expired, nothing is kept (the
        // caller then drops the key: src/idempotency.js).
        let cleared = false;
        try { cleared = (await store.set(key, null, 4, { ttlMs: 1 })) !== false; } catch { cleared = false; }
        if (!cleared) { await remove(name); return false; }
        const ref = { [LARGE_REF]: { exp, bytes, sha256, part: path, fields: largeFieldsOf(partValue), ...(path.length ? { shell: placeAt(value, path, null) } : {}) } };
        const ok = await store.set(`${key}${LARGE_KEY_SUFFIX}`, ref, Buffer.byteLength(JSON.stringify(ref), "utf8"), { ...rest, ttlMs: life });
        if (ok === false) { await remove(name); return false; }
        counts.kept++;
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
      for (const [n, f] of [...files]) if (f.id === id) await remove(n);
      await Promise.all([
        store.set(`${key}${LARGE_KEY_SUFFIX}`, null, 4, { ttlMs: 1 }).catch(() => false),
        store.set(key, null, 4, { ttlMs: 1 }).catch(() => false),
      ]);
      return true;
    },
    /** Counts and bytes (operator view and tests). */
    largeAnswers() { return { ...counts, files: files.size, diskBytes, heldBytes: held, diskMaxBytes, memoryMaxBytes, maxBytes, inlineMaxBytes }; },
    stop() { clearInterval(timer); LIVE.delete(wrapped); store.stop?.(); },
  };
  LIVE.add(wrapped);
  return wrapped;
}
