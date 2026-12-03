// A whole-file JSON index that several processes sharing one directory
// change by read-modify-write (the credits claim index, src/credits.js): the
// read, the change and the write run under an exclusive lock file and inside
// one event-loop turn, so a writer never puts back a copy read before another
// writer's change, in this process or in another one.
//
// The lock file is created exclusively (O_EXCL, private to this user) and
// holds a token, a pid and a time. It is held only for the synchronous
// section (a read and an atomic rewrite of one file, microseconds), never
// across an await, so a lock older than INDEX_LOCK_STALE_MS was left by a
// process that died inside the section: it is taken over by an atomic rename
// that exactly one contender wins, and a lock replaced between the read and
// the rename is put back. A wait longer than INDEX_LOCK_WAIT_MS throws
// (code EINDEXLOCK): the caller changes nothing and fails closed.
import { closeSync, writeSync, renameSync, linkSync, unlinkSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { privateCreateExclusive, privateReadText, privateWriteAtomic, privateLockSync } from "./private-file.js";

export const INDEX_LOCK_STALE_MS = 10_000;
export const INDEX_LOCK_WAIT_MS = 5_000;

function createLock(lockPath, token) {
  let fd;
  try { fd = privateCreateExclusive(lockPath); } catch (e) { if (e?.code === "EEXIST") return false; throw e; }
  try { writeSync(fd, JSON.stringify({ token, pid: process.pid, at: Date.now() })); } finally { closeSync(fd); }
  return true;
}
const heldBy = (p) => { try { return JSON.parse(privateReadText(p) || "null"); } catch { return null; } };
function lockAge(lockPath, held) {
  const at = Number(held?.at);
  if (Number.isFinite(at)) return Date.now() - at;
  try { return Date.now() - statSync(lockPath).mtimeMs; } catch { return 0; }
}
function tryLock(lockPath, token, staleMs) {
  if (createLock(lockPath, token)) return true;
  const held = heldBy(lockPath);
  if (lockAge(lockPath, held) < staleMs) return false; // a live holder (or one still writing its body)
  const moved = `${lockPath}.${token}.stale`;
  try { renameSync(lockPath, moved); } catch { return false; } // another contender took it first
  const movedBody = heldBy(moved);
  if ((movedBody?.token ?? null) !== (held?.token ?? null)) {
    // Replaced between the read and the rename: a LIVE lock was moved. Put it
    // back (the link fails when yet another lock is there) and wait again.
    try { linkSync(moved, lockPath); } catch { /* the path is held already */ }
    try { unlinkSync(moved); } catch { /* gone */ }
    return false;
  }
  try { unlinkSync(moved); } catch { /* gone */ }
  return createLock(lockPath, token);
}
function unlock(lockPath, token) {
  if (heldBy(lockPath)?.token === token) { try { unlinkSync(lockPath); } catch { /* gone */ } }
}

/** Run the synchronous `fn` holding the lock file at `lockPath`; resolves its result. */
export async function withFileLock(lockPath, fn, { staleMs = INDEX_LOCK_STALE_MS, waitMs = INDEX_LOCK_WAIT_MS } = {}) {
  const token = randomBytes(12).toString("hex");
  const deadline = Date.now() + waitMs;
  for (let i = 0; ; i++) {
    if (tryLock(lockPath, token, staleMs)) {
      try {
        const out = fn();
        if (typeof out?.then === "function") throw new Error("withFileLock runs a synchronous section only");
        return out;
      } finally { unlock(lockPath, token); }
    }
    if (Date.now() > deadline) throw Object.assign(new Error(`lock ${lockPath} wait exceeded`), { code: "EINDEXLOCK" });
    await new Promise((r) => setTimeout(r, Math.min(2 + i, 25)));
  }
}

/**
 * Read-modify-write of the JSON object at `file` under its lock. `mutate`
 * gets the object as it is on disk now ({} when the file is absent) and
 * returns { write, result }: the object is rewritten when `write` is true.
 * Resolves `result`. A file that cannot be read or parsed, or a write that
 * fails, throws: nothing is decided from a copy that may be missing entries.
 */
export function updateJsonIndex(file, mutate, opts) {
  return withFileLock(`${file}.lock`, () => {
    const text = privateReadText(file);
    const idx = text == null ? {} : JSON.parse(text);
    if (!idx || typeof idx !== "object" || Array.isArray(idx)) throw new Error(`index ${file} is not an object`);
    const { write = false, result } = mutate(idx) || {};
    if (write) privateWriteAtomic(file, JSON.stringify(idx));
    return result;
  }, opts);
}

// A per-record lock for a read-decide-write that must stay synchronous (the
// credits key records on the file backend, whose gate answers in the same
// turn): src/private-file.js privateLockSync, which waits in short blocking
// slices, takes over a lock left by a dead process on this host at once and
// any other lock older than `staleMs`. The section runs inside one event-loop
// turn, so the lock is held for microseconds and the wait stays short. A lock
// still held by a live holder after `waitMs`, or lost to a takeover before
// the write (`stillHeld()` false), throws EINDEXLOCK: the caller changes
// nothing and fails closed.
export const RECORD_LOCK_WAIT_MS = 250;
const lockBusy = (lockPath, why) => Object.assign(new Error(`lock ${lockPath} ${why}`), { code: "EINDEXLOCK" });
/** Run `fn(stillHeld)` holding the lock at `lockPath`, synchronously; returns its result. */
export function withFileLockSync(lockPath, fn, { waitMs = RECORD_LOCK_WAIT_MS, staleMs = INDEX_LOCK_STALE_MS } = {}) {
  const release = privateLockSync(lockPath, { waitMs, staleMs });
  if (!release) throw lockBusy(lockPath, "wait exceeded");
  const stillHeld = () => { if (release.held() !== true) throw lockBusy(lockPath, "was taken over"); };
  try { return fn(stillHeld); } finally { release(); }
}
