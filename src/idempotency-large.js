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
// and, when a reference is there, reads the file back.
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
const digestOf = (text) => createHash("sha256").update(text).digest("hex");
const refOf = (v) => {
  const ref = v && typeof v === "object" && !Array.isArray(v) ? v[LARGE_REF] : null;
  return ref && typeof ref === "object" ? ref : null;
};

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

  return {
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
      if (!(exp > now()) || !(bytes > 0) || typeof ref.sha256 !== "string") return plain;
      const name = `${idOf(key)}-${exp}.json`;
      // Another container's file: what this key holds inline, if anything
      // (a build without large answers would serve the same), else a miss.
      if (!files.has(name)) { counts.missing++; return plain; }
      if (!take(bytes)) { counts.busy++; return { [LARGE_BUSY]: 1 }; }
      try {
        const text = await privateReadFileAsync(join(dir, name), { encoding: "utf8" });
        if (text.length === 0 || digestOf(text) !== ref.sha256) { counts.missing++; return plain; }
        counts.read++;
        return JSON.parse(text);
      } catch { counts.missing++; return plain; } finally { give(bytes); }
    },
    /** `opts.text`: the body already serialized (JSON.stringify(body)), so a
     *  large answer is serialized once; never passed to the inner store. */
    async set(key, body, size, opts = {}) {
      const { text: given, ...rest } = opts && typeof opts === "object" ? opts : {};
      if (!(size > inlineMaxBytes)) return store.set(key, body, size, rest);
      if (size > maxBytes) { counts.refusedSize++; return false; }
      if (size > diskMaxBytes) { counts.refusedDisk++; return false; }
      if (!take(size)) { counts.refusedMemory++; return false; }
      try {
        await prepare();
        const life = Number(rest.ttlMs) > 0 ? Math.ceil(Number(rest.ttlMs)) : ttlMs;
        const exp = now() + life;
        const id = idOf(key);
        const name = `${id}-${exp}.json`;
        const text = typeof given === "string" ? given : JSON.stringify(body);
        const bytes = Buffer.byteLength(text, "utf8");
        // One file per key: an earlier copy (the same answer, kept again as
        // charged) gives way, then the soonest to expire until it fits.
        for (const [n, f] of [...files]) if (f.id === id) await remove(n);
        if (diskBytes + bytes > diskMaxBytes) {
          const order = [...files].sort((a, b) => a[1].exp - b[1].exp);
          for (const [n] of order) { if (diskBytes + bytes <= diskMaxBytes) break; await remove(n); }
        }
        await privateWriteAtomicAsync(join(dir, name), text);
        files.set(name, { id, exp, bytes });
        diskBytes += bytes;
        const ref = { [LARGE_REF]: { exp, bytes, sha256: digestOf(text) } };
        const ok = await store.set(`${key}${LARGE_KEY_SUFFIX}`, ref, Buffer.byteLength(JSON.stringify(ref), "utf8"), { ...rest, ttlMs: life });
        if (ok === false) { await remove(name); return false; }
        counts.kept++;
        return true;
      } catch {
        return false;
      } finally { give(size); }
    },
    /** Counts and bytes (operator view and tests). */
    largeAnswers() { return { ...counts, files: files.size, diskBytes, heldBytes: held, diskMaxBytes, memoryMaxBytes, maxBytes, inlineMaxBytes }; },
    stop() { clearInterval(timer); store.stop?.(); },
  };
}
