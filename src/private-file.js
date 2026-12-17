// Private local files: the one way src/ writes a state file (a ledger, a
// store, a journal, a book, a cache holding buyer or payment detail).
//
// Such a file is private to this process's user whatever the umask and
// whatever sits at its path beforehand:
//   - a new file is created with O_CREAT|O_EXCL|O_NOFOLLOW at 0600 (and
//     fchmod 0600, so the umask never widens or narrows it);
//   - an existing file is used only when it is a regular file this user owns
//     (opened with O_NOFOLLOW and O_NONBLOCK, then fstat), and is made 0600;
//     a link, a FIFO, a directory or a file another user owns is refused with
//     code EPRIVATEFILE, logged once per path and reason;
//   - a whole-file rewrite goes through a temp file created the same way in
//     the same directory (a stale temp, or a link at the temp path, is
//     removed first, never written through) and renamed over the file, so a
//     link at the file's own path is replaced, never followed;
//   - a directory made here is 0700 (an existing one is left as it is).
// Reads go through the same checked open, so a planted file or link is never
// read as this process's own record.
//
// scripts/test-private-file-writes.js holds src/ to it: a raw fs write
// outside this module fails unless it is on that guard's list of writers
// that keep no state (scratch inside a mkdtemp directory, public caches, lock
// files, /proc).
import {
  openSync, closeSync, fstatSync, fchmodSync, writeSync, fsyncSync, readFileSync,
  renameSync, unlinkSync, linkSync, mkdirSync, createWriteStream, lstatSync, readlinkSync, readdirSync, rmdirSync, constants as C,
} from "node:fs";
import { open as openAsync, rename as renameAsync, unlink as unlinkAsync, mkdir as mkdirAsync } from "node:fs/promises";
import { dirname, basename, resolve as resolvePath } from "node:path";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";

const O_NOFOLLOW = C.O_NOFOLLOW || 0;
const O_NONBLOCK = C.O_NONBLOCK || 0; // a FIFO at the path fails the open instead of blocking
const WRITE_NEW = C.O_WRONLY | C.O_CREAT | C.O_EXCL | O_NOFOLLOW;
const APPEND = C.O_WRONLY | C.O_APPEND;
export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIR_MODE = 0o700;

const ownUid = () => (typeof process.getuid === "function" ? process.getuid() : null);
const warned = new Set();

/** The refusal: code EPRIVATEFILE, the path and the reason in the message. Logged once per path and reason. */
function refused(file, why) {
  const e = new Error(`private file ${file} refused: ${why}`);
  e.code = "EPRIVATEFILE";
  const k = `${file}\u0000${why}`;
  if (!warned.has(k)) {
    if (warned.size > 1000) warned.clear();
    warned.add(k);
    try { console.error(`[private-file] ${e.message}`); } catch { /* logging never throws */ }
  }
  return e;
}
/** True for an error this module raised on a refused path. */
export const isPrivateFileRefusal = (e) => e?.code === "EPRIVATEFILE";

/** An append lands in the file under every name it has, so one with another
 *  name (a hard link) is refused before its mode is touched. A read is not: it
 *  changes no content, and a whole-file write replaces the name. */
const oneName = (st, file) => { if (st.isFile() && st.nlink > 1) throw refused(file, "has another name (a hard link)"); };
/** Check an open fd: a regular file this user owns, made 0600. Closes it and throws otherwise. */
function checkFd(fd, file, append = false) {
  try {
    const st = fstatSync(fd);
    if (append) oneName(st, file);
    if (!st.isFile()) throw refused(file, "not a regular file");
    const uid = ownUid();
    if (uid != null && st.uid !== uid) throw refused(file, "owned by another user");
    if ((st.mode & 0o777) !== PRIVATE_FILE_MODE) fchmodSync(fd, PRIVATE_FILE_MODE);
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}
/** The path made absolute (against the working directory, as a relative open
 *  would read it), refused when it carries a NUL or when its own name is `.`
 *  or `..` (a name that is a directory, never a file). A directory an operator
 *  names with `..` (AGENT402_DATA_DIR=../data, a relative *_FILE) is resolved
 *  like any other: every caller builds its file name from a fixed name or a
 *  checked one, and that name is what is held here. */
function ownPath(file) {
  const f = String(file);
  if (f.includes("\u0000")) throw refused(f.replace(/\u0000/g, "\\0"), "a path with a NUL");
  const name = basename(f);
  if (name === "" || name === "." || name === "..") throw refused(f, "a path outside its directory");
  return resolvePath(f);
}
/** A link at the path fails O_NOFOLLOW with ELOOP (EMLINK on some BSDs): name it. */
function linkRefusal(e, file) {
  if (e?.code === "ELOOP" || e?.code === "EMLINK") return refused(file, "a link");
  if (e?.code === "ENXIO") return refused(file, "not a regular file"); // a FIFO with no reader under O_NONBLOCK
  return e;
}

/** Make `dir` (and its parents) private when absent; an existing directory is left as it is. */
export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}
export async function ensurePrivateDirAsync(dir) {
  await mkdirAsync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/**
 * An fd on an EXISTING file opened with `flags` (default read-only), checked:
 * no-follow, regular, this user's, made 0600. Throws ENOENT when absent and
 * EPRIVATEFILE when refused. The caller closes it. `single`: refuse a file
 * with another name (a hard link), as an append does.
 */
export function privateOpen(file, flags = C.O_RDONLY, { single = (flags & C.O_APPEND) !== 0 } = {}) {
  let fd;
  const own = ownPath(file);
  try { fd = openSync(own, flags | O_NOFOLLOW | O_NONBLOCK); } catch (e) { throw linkRefusal(e, own); }
  return checkFd(fd, file, single);
}

/** The file's text (or bytes with `encoding: null`), null when absent; throws when refused. */
export function privateReadText(file, { encoding = "utf8" } = {}) {
  let fd;
  try { fd = privateOpen(file); } catch (e) { if (e?.code === "ENOENT") return null; throw e; }
  try { return readFileSync(fd, encoding ? { encoding } : undefined); } finally { closeSync(fd); }
}
/** privateReadText, off the event loop's file calls. */
export async function privateReadTextAsync(file, { encoding = "utf8" } = {}) {
  let fh;
  try { fh = await openAsync(file, C.O_RDONLY | O_NOFOLLOW | O_NONBLOCK); }
  catch (e) { if (e?.code === "ENOENT") return null; throw linkRefusal(e, file); }
  try {
    await checkHandle(fh, file);
    return await fh.readFile(encoding ? { encoding } : undefined);
  } finally { await fh.close().catch(() => {}); }
}
/** A FileHandle for reading a private file, checked as privateOpen checks it; the caller closes it. */
export async function privateOpenAsync(file) {
  let fh;
  try { fh = await openAsync(file, C.O_RDONLY | O_NOFOLLOW | O_NONBLOCK); } catch (e) { throw linkRefusal(e, file); }
  try { await checkHandle(fh, file); return fh; } catch (e) { await fh.close().catch(() => {}); throw e; }
}
/** A drop-in for readFileSync(file, "utf8") on a private file: throws ENOENT when absent, EPRIVATEFILE when refused. */
export function privateReadFile(file, opts) {
  const text = privateReadText(file, opts);
  if (text == null) throw absent(file);
  return text;
}
/** A drop-in for fs/promises readFile(file, "utf8") on a private file. */
export async function privateReadFileAsync(file, opts) {
  const text = await privateReadTextAsync(file, opts);
  if (text == null) throw absent(file);
  return text;
}
function absent(file) {
  const e = new Error(`ENOENT: no such file or directory, open '${file}'`);
  e.code = "ENOENT";
  return e;
}
async function checkHandle(fh, file, append = false) {
  const st = await fh.stat();
  if (append) oneName(st, file);
  if (!st.isFile()) throw refused(file, "not a regular file");
  const uid = ownUid();
  if (uid != null && st.uid !== uid) throw refused(file, "owned by another user");
  if ((st.mode & 0o777) !== PRIVATE_FILE_MODE) await fh.chmod(PRIVATE_FILE_MODE);
}

function writeAll(fd, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  for (let off = 0; off < buf.length;) off += writeSync(fd, buf, off, buf.length - off);
}
/**
 * A NEW private file at `file`: the fd, made 0600 whatever the umask. Throws
 * EEXIST when anything is at the path (a file, or a link: never followed),
 * so a temp path planted between its clearing and its creation is refused.
 */
export function privateCreateExclusive(file) { return createExclusive(file); }
function createExclusive(file) {
  let fd;
  const own = ownPath(file);
  try { fd = openSync(own, WRITE_NEW, PRIVATE_FILE_MODE); } catch (e) { throw linkRefusal(e, own); }
  try { fchmodSync(fd, PRIVATE_FILE_MODE); } catch (e) { closeSync(fd); throw e; }
  return fd;
}
/** An fd to append to `file`, created private when absent, an existing one checked. */
function openAppend(file) {
  for (let i = 0; i < 3; i++) {
    try {
      const fd = openSync(ownPath(file), APPEND | C.O_CREAT | C.O_EXCL | O_NOFOLLOW, PRIVATE_FILE_MODE);
      try { fchmodSync(fd, PRIVATE_FILE_MODE); } catch (e) { closeSync(fd); throw e; }
      return fd;
    } catch (e) { if (e?.code !== "EEXIST") throw linkRefusal(e, file); }
    try { return privateOpen(file, APPEND); } catch (e) { if (e?.code !== "ENOENT") throw e; } // removed in between: create again
  }
  throw refused(file, "kept changing while it was opened");
}

/**
 * Append `data` to `file` (created private when absent). `mkdir`: make the
 * file's directory (0700) when it is missing.
 */
export function privateAppend(file, data, { mkdir = false } = {}) {
  let fd;
  try { fd = openAppend(file); }
  catch (e) {
    if (!(mkdir && e?.code === "ENOENT")) throw e;
    ensurePrivateDir(dirname(file));
    fd = openAppend(file);
  }
  try { writeAll(fd, data); } finally { closeSync(fd); }
}
/** privateAppend, off the event loop's file calls. */
export async function privateAppendAsync(file, data, { mkdir = false } = {}) {
  if (mkdir) await ensurePrivateDirAsync(dirname(file));
  let fh;
  for (let i = 0; i < 3 && !fh; i++) {
    try {
      fh = await openAsync(file, APPEND | C.O_CREAT | C.O_EXCL | O_NOFOLLOW, PRIVATE_FILE_MODE);
      try { await fh.chmod(PRIVATE_FILE_MODE); } catch (e) { await fh.close().catch(() => {}); throw e; }
    } catch (e) {
      if (e?.code !== "EEXIST") throw linkRefusal(e, file);
      fh = null;
      try { fh = await openAsync(file, APPEND | O_NOFOLLOW | O_NONBLOCK); }
      catch (e2) { if (e2?.code === "ENOENT") continue; throw linkRefusal(e2, file); }
      try { await checkHandle(fh, file, true); } catch (e3) { await fh.close().catch(() => {}); throw e3; }
    }
  }
  if (!fh) throw refused(file, "kept changing while it was opened");
  try { await fh.write(Buffer.isBuffer(data) ? data : String(data)); } finally { await fh.close().catch(() => {}); }
}

/** Remove whatever sits at a temp path (a stale temp, or a link: removed, never written through). */
function clearTemp(tmp) {
  try { unlinkSync(tmp); } catch (e) { if (e?.code !== "ENOENT") throw e; }
}

/**
 * Replace `file` with `data` (a string or Buffer) through a private temp file
 * in the same directory, renamed over it. `tmp`: the temp path (default
 * `<file>.<pid>.tmp`); `mkdir`: make the directory (0700) first; `fsync`:
 * flush the temp file before the rename.
 */
export function privateWriteAtomic(file, data, { tmp = `${file}.${process.pid}.tmp`, mkdir = false, fsync = false } = {}) {
  const own = ownPath(file);
  if (mkdir) ensurePrivateDir(dirname(own));
  clearTemp(tmp);
  const fd = createExclusive(tmp);
  try {
    try { writeAll(fd, data); if (fsync) fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, own);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone or renamed */ }
    throw e;
  }
}

let asyncTmpSeq = 0;
/**
 * privateWriteAtomic off the event loop's file calls. `data` is a string, a
 * Buffer, or an iterable (sync or async) of pieces written one at a time.
 * The temp path is unique per call, so two writes in flight never share one.
 */
export async function privateWriteAtomicAsync(file, data, { mkdir = false } = {}) {
  if (mkdir) await ensurePrivateDirAsync(dirname(file));
  const tmp = `${file}.${process.pid}.${++asyncTmpSeq}.${randomBytes(4).toString("hex")}.tmp`;
  let fh;
  try { fh = await openAsync(tmp, WRITE_NEW, PRIVATE_FILE_MODE); } catch (e) { throw linkRefusal(e, tmp); }
  try {
    try {
      await fh.chmod(PRIVATE_FILE_MODE);
      if (typeof data === "string" || Buffer.isBuffer(data)) await fh.write(data);
      else for await (const piece of data) await fh.write(piece);
    } finally { await fh.close().catch(() => {}); }
    await renameAsync(tmp, file);
  } catch (e) {
    await unlinkAsync(tmp).catch(() => {});
    throw e;
  }
}

/**
 * A write stream on a NEW private file at `file` (whatever sat at the path is
 * removed first, never written through): for staging a large private body
 * (a backup part) piece by piece.
 */
export function privateWriteStream(file) {
  clearTemp(file);
  return createWriteStream(null, { fd: createExclusive(file) });
}

// ---- a cross-process lock file -------------------------------------------
// Serializes a short read-decide-write on a shared private file across the
// processes on one data directory. The lock is a private file created with
// O_CREAT|O_EXCL (exactly one creator wins) holding a token unique to the
// take, the holder's pid, its host (below) and the time. A lock whose holder
// is judged gone, or older than `staleMs`, is taken over by an atomic rename
// that one contender wins (the moved file is read back: a lock replaced in
// between is put back and left alone).
//
// A pid is judged only on the host that wrote it: the host names the machine
// and, on Linux, the pid namespace and the kernel boot, so a lock written in
// another container on a shared volume (its own pid numbers), or before a
// reboot, is judged by its age alone, never by a pid that means another
// process here.
//
// A takeover can still race (a third process creating the lock in the gap
// while a wrongly moved live lock is put back), so the lock is not trusted
// for the whole hold: the release function's `held()` reads the lock back and
// is true only while it still carries this take's token. A caller checks it
// right before the write the lock protects and abandons the write (and the
// decision it carries) when it is false.
//
// Waits synchronously, at most `waitMs`, in slices of `stepMs`: the wait
// blocks the process's event loop, so hold it only around file calls and
// keep `waitMs` short.
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));
let lockHostId = null;
/** This process's host for a lock: the machine, the pid namespace and the boot (the last two on Linux). */
export function privateLockHost() {
  if (lockHostId != null) return lockHostId;
  let ns = ""; try { ns = readlinkSync("/proc/self/ns/pid"); } catch { /* not Linux */ }
  let boot = ""; try { boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { /* not Linux */ }
  let host = ""; try { host = hostname(); } catch { /* unnamed */ }
  lockHostId = `${host}|${ns}|${boot}`;
  return lockHostId;
}
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null; // unknown: judged by age alone
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}
function lockText(lockPath) {
  try { return privateReadText(lockPath); } catch (e) { if (isPrivateFileRefusal(e)) throw e; return null; }
}
function lockStale(lockPath, text, staleMs) {
  let held = null;
  try { held = JSON.parse(text); } catch { held = null; }
  // The pid is read only when this host wrote it; a lock with no host (or
  // another's) is judged by its age.
  if (held && held.host === privateLockHost() && pidAlive(Number(held.pid)) === false) return true;
  let at = Number(held?.at);
  if (!Number.isFinite(at)) { try { at = fstatAt(lockPath); } catch { return false; } }
  return Date.now() - at >= staleMs;
}
function fstatAt(file) {
  const fd = privateOpen(file);
  try { return fstatSync(fd).mtimeMs; } finally { closeSync(fd); }
}
function createLock(lockPath, token) {
  let fd;
  try { fd = createExclusive(lockPath); } catch (e) { if (e?.code === "EEXIST") return false; throw e; }
  try { writeAll(fd, JSON.stringify({ token, pid: process.pid, host: privateLockHost(), at: Date.now() })); } finally { closeSync(fd); }
  return true;
}
function tryLock(lockPath, token, staleMs) {
  if (createLock(lockPath, token)) return true;
  const text = lockText(lockPath);
  if (text == null) return createLock(lockPath, token); // released in between
  if (!lockStale(lockPath, text, staleMs)) return false;
  const moved = `${lockPath}.${token}.stale`;
  try { renameSync(ownPath(lockPath), ownPath(moved)); } catch { return false; } // another contender moved it first
  let movedText = null;
  try { movedText = privateReadText(moved); } catch { movedText = null; }
  if (movedText !== text) {
    // Replaced between the read and the rename: a live lock was moved. Put it
    // back (the link fails when yet another lock is there: that lock's
    // holder and the moved one's both believe they hold it, and the moved
    // one's `held()` reads false from here on) and step aside.
    try { linkSync(moved, lockPath); } catch { /* the path is held again */ }
    try { unlinkSync(moved); } catch { /* gone */ }
    return false;
  }
  try { unlinkSync(moved); } catch { /* gone */ }
  return createLock(lockPath, token);
}
/** True while the lock at `lockPath` carries `token`. */
function lockCarries(lockPath, token) {
  try { return JSON.parse(lockText(lockPath) || "null")?.token === token; } catch { return false; }
}
/** The token of the take that holds the lock at `lockPath`, or null. */
function holderToken(lockPath) {
  try { const t = JSON.parse(lockText(lockPath) || "null")?.token; return typeof t === "string" ? t : null; } catch { return null; }
}
/**
 * Take the lock at `lockPath`: a release function, or null when it is still
 * held by a live holder after `waitMs`. The release function's `held()` is
 * true while the lock is still this take's (read it right before the write
 * the lock protects). Throws when the lock file cannot be made (ENOENT for a
 * missing directory, EPRIVATEFILE for a refused path).
 *
 * `maxWaitMs` (optional, above `waitMs`): `waitMs` then bounds ONE holder,
 * not the whole wait. A waiter behind a line that is moving (the lock passes
 * from take to take) keeps its place up to `maxWaitMs`, and is refused only
 * when one take keeps the lock `waitMs` while it watches, or at `maxWaitMs`.
 * A holder that is descheduled mid-hold on a busy machine keeps the lock for
 * a while, and the waiters behind it in line each wait for every take ahead:
 * with one bound on the whole wait, those waits added up past it although
 * no holder was stuck (the spend guard's four-process burst read
 * spend_ledger_unreadable that way, CI 2026-12-15). Without `maxWaitMs` the
 * wait is bounded by `waitMs` alone, as it always was.
 */
export function privateLockSync(lockPath, { waitMs = 2000, maxWaitMs = 0, staleMs = 10_000, stepMs = 2 } = {}) {
  const token = randomBytes(16).toString("hex");
  const wait = Math.max(0, Number(waitMs) || 0);
  const maxWait = Math.max(wait, Number(maxWaitMs) || 0);
  const start = Date.now();
  const deadline = start + maxWait;
  // The take this waiter last saw holding the lock, and since when.
  let seen = null, seenAt = start;
  // The turn: a taker that found the lock held claims `<lock>.next`, and every
  // other taker steps aside while a live waiter holds it, so a holder that
  // releases and takes again at once cannot win every gap and starve a waiter
  // past its bound. The turn only orders who tries; the lock file alone keeps
  // two holders out. A turn left by a process that is gone, or older than
  // twice the wait (at least 100 ms), is passed over.
  //
  // THE LINE. The turn is one place, and with several waiters it went to
  // whichever claimed it first when it fell free: a process that had just
  // released the lock and come back for it raced the waiters for the turn as
  // an equal, so one waiter could lose turn after turn and wait past its
  // bound (four processes booking spends back to back on a loaded runner
  // read spend_ledger_unreadable that way, CI 2026-12-11). So a waiter also
  // takes a ticket in the line beside the lock (`<lock>.q/`, one file per
  // waiter named by its arrival time), and claims the turn only when its
  // ticket is the oldest live one there: the turn goes to waiters in the
  // order they came. A ticket of a process that is gone (on this host), or
  // one older than `staleMs` from another host, is passed over and removed.
  // A line that cannot be made (the directory refused) leaves the turn as it
  // was: first claim wins.
  const next = `${lockPath}.next`;
  const turnStaleMs = Math.min(staleMs, Math.max(100, 2 * wait));
  const line = waiterLine(lockPath, token, staleMs);
  let queued = false;
  const leaveTurn = () => {
    if (!queued) return;
    queued = false;
    try { if (lockCarries(next, token)) unlinkSync(next); } catch { /* gone or not ours */ }
  };
  try {
    for (;;) {
      if (turnIsOpen(next, token, turnStaleMs) && tryLock(lockPath, token, staleMs)) {
        line.leave();
        leaveTurn();
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          try { if (lockCarries(lockPath, token)) unlinkSync(lockPath); } catch { /* gone or not ours */ }
        };
        release.held = () => !released && lockCarries(lockPath, token);
        return release;
      }
      const now = Date.now();
      if (now >= deadline) return null;
      if (maxWait > wait) {
        const holder = holderToken(lockPath);
        if (holder !== seen) { seen = holder; seenAt = now; }
      }
      if (now - seenAt >= wait) return null;
      // A turn just claimed is tried at once: the lock may be free already.
      if (!queued && line.first() && (queued = createLock(next, token))) continue;
      Atomics.wait(LOCK_SLEEP, 0, 0, Math.max(1, Math.min(stepMs, deadline - Date.now())));
    }
  } finally {
    line.leave();
    leaveTurn();
  }
}
/** Test seam: a place in the line beside `lockPath` for `token`. */
export function __waiterLineForTests(lockPath, token, staleMs = 10_000) { return waiterLine(lockPath, token, staleMs); }
/** A waiter's place in the line beside `lockPath` (see privateLockSync).
 *  `first()` joins the line on its first call and is true while this
 *  waiter's ticket is the oldest live one; `leave()` removes the ticket. */
function waiterLine(lockPath, token, staleMs) {
  const dir = `${lockPath}.q`;
  let ticket = null, broken = false;
  const join = () => {
    // Twice: the line's directory is removed by the last waiter to leave it,
    // and may go between this waiter making it and writing its ticket.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        ensurePrivateDir(dir);
        const name = `${String(Date.now()).padStart(15, "0")}.${token}`;
        const fd = createExclusive(`${dir}/${name}`);
        try { writeAll(fd, JSON.stringify({ token, pid: process.pid, host: privateLockHost(), at: Date.now() })); } finally { closeSync(fd); }
        ticket = name;
        return;
      } catch (e) { if (e?.code !== "ENOENT") break; }
    }
    broken = true;
  };
  return {
    first() {
      if (broken) return true;
      if (!ticket) { join(); if (broken) return true; }
      let names;
      try { names = readdirSync(dir).filter((n) => /^\d{15}\.[0-9a-f]{32}$/.test(n)).sort(); } catch { return true; }
      if (!names.includes(ticket)) { ticket = null; join(); return broken; } // removed under us: join again, at the back
      for (const n of names) {
        if (n === ticket) return true;
        const path = `${dir}/${n}`;
        const text = lockText(path);
        if (text == null) continue; // left in between
        if (!lockStale(path, text, staleMs)) return false; // a live waiter came first
        try { unlinkSync(path); } catch { /* another waiter removed it */ }
      }
      return true;
    },
    leave() {
      if (!ticket) return;
      try { unlinkSync(`${dir}/${ticket}`); } catch { /* gone */ }
      ticket = null;
      // The last waiter out removes the line; one still waiting keeps it.
      try { rmdirSync(dir); } catch { /* not empty, or gone */ }
    },
  };
}
/** True when no other live waiter holds the turn at `next` (a stale turn is removed). */
function turnIsOpen(next, token, turnStaleMs) {
  const text = lockText(next);
  if (text == null) return true;
  let held = null;
  try { held = JSON.parse(text); } catch { held = null; }
  if (held?.token === token) return true;
  if (!lockStale(next, text, turnStaleMs)) return false;
  // Moved aside under a name of our own first, so a fresh turn written in
  // between is put back rather than removed (as tryLock does for the lock).
  const moved = `${next}.${token}.stale`;
  try { renameSync(ownPath(next), ownPath(moved)); } catch { return false; }
  let movedText = null;
  try { movedText = privateReadText(moved); } catch { movedText = null; }
  if (movedText !== text) { try { linkSync(moved, next); } catch { /* another turn is there */ } }
  try { unlinkSync(moved); } catch { /* gone */ }
  return movedText === text;
}

// A SQLite database file is created by the driver, not by this module, and the
// driver would make it (and its -wal and -shm) at 0666 less the umask. So a
// database that may be written is prepared here first: its directory made
// 0700 when absent, the file created 0600 when absent (an existing one
// checked like any private file, refused when it has another name (a hard
// link: what the driver writes would land there too), and made 0600), and any -wal, -shm or
// -journal beside it made 0600. SQLite gives the -wal, -shm and -journal it
// creates later the main file's mode, so they are 0600 from then on.
const SQLITE_SIDE_FILES = ["-wal", "-shm", "-journal"];
const inMemory = (file) => { const f = String(file ?? ""); return f === "" || f === ":memory:" || f.startsWith("file:"); };
/** The fd's device and inode, then the fd closed. */
function identityOf(fd) {
  try { const st = fstatSync(fd); return { dev: st.dev, ino: st.ino }; } finally { closeSync(fd); }
}
/**
 * Make the database at `file` and its side files private, as above.
 * `fileMustExist`: never create it. Returns the checked file's identity
 * ({ dev, ino }), or null when nothing was checked (in memory, or absent
 * under `fileMustExist`).
 */
export function preparePrivateDatabase(file, { fileMustExist = false } = {}) {
  if (inMemory(file)) return null;
  if (!fileMustExist) ensurePrivateDir(dirname(String(file)));
  let id = null;
  for (let i = 0; i < 3 && !id; i++) {
    try { id = identityOf(privateOpen(file, C.O_RDONLY, { single: true })); break; } catch (e) { if (e?.code !== "ENOENT") throw e; }
    if (fileMustExist) return null; // the driver answers its own "unable to open"
    try { id = identityOf(createExclusive(file)); } catch (e) { if (e?.code !== "EEXIST") throw e; } // made in between: check it
  }
  for (const side of SQLITE_SIDE_FILES) {
    try { closeSync(privateOpen(`${file}${side}`, C.O_RDONLY, { single: true })); } catch (e) { if (e?.code !== "ENOENT") throw e; }
  }
  return id;
}
/**
 * `new Database(file, options)` (the better-sqlite3 constructor passed in) on a
 * private file: prepared as above unless it is opened read-only (a read-only
 * open creates nothing) or in memory.
 *
 * The driver opens the file again by its name (and would follow a link), so
 * the path is read again once the driver has it open: still the regular file
 * that was checked (not a link, the same device and inode), or the database
 * is closed and the open refused (EPRIVATEFILE). What remains: a writer of the
 * database's directory who swaps a link in for the driver's open and the
 * file back before this read is not seen. That needs write access to a
 * directory this user owns (made 0700 here when absent), so it is a local
 * attacker who could already replace the file itself.
 */
export function openPrivateDatabase(Database, file, options = {}) {
  const checked = options?.readonly ? null : preparePrivateDatabase(file, { fileMustExist: options?.fileMustExist === true });
  const db = new Database(file, options);
  if (!checked) return db;
  let same = false;
  try {
    const st = lstatSync(String(file));
    same = st.isFile() && st.nlink === 1 && st.dev === checked.dev && st.ino === checked.ino;
  } catch { same = false; }
  if (!same) {
    try { db.close?.(); } catch { /* refused either way */ }
    throw refused(String(file), "changed while the database was opened");
  }
  return db;
}
