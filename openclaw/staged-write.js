// One way to replace a file in a folder other local users may be able to
// write to (the config folder): the new contents are staged in a temp file
// beside it under a random name, created exclusively (never an existing file,
// never through a symbolic link) with the file's mode, written and flushed
// through the descriptor, then renamed over the file (a rename replaces a
// link, never follows it), so a process killed at any point leaves the old
// file or the new one whole. A failed write removes its own temp file and
// leaves the file as it was.
//
// Every writer in this package that stages a file uses this helper
// (scripts/test-staged-writes.js fails a temp name built from the process
// id, or a writeFileSync then a rename, outside it). mcp/staged-write.js and
// openclaw/staged-write.js are the same file, since neither package depends
// on the other; the same test holds them equal.
//
// The same folder's files are read and appended to through readOwnFile and
// appendOwnFile: opened by descriptor without following a link and without
// waiting on a FIFO, then refused unless the open file is a plain file this
// user owns (as the key store checks its file, ./key-store.js), so a
// link, a FIFO or a folder planted at a file's name is refused at once, and
// nothing is written through it. The refusal's code is ENOTOWNFILE. A hard
// link is refused the same way (a file with more than one name): an append or
// a mode change through it would land on a file outside the folder.
//
// The lock beside a shared file (lockBeside, `<file>.lock`) names its holder:
// it is made whole (its pid, its process's start time, a nonce for this run of
// this process and one for this hold, written to a temp file that is then
// linked to the lock's name, which fails when a lock is there), so a reader
// never sees a lock with no holder. A lock is taken over only when its holder
// has stopped: its pid is gone, or the pid now belongs to another process
// (its start time differs from the one in the lock: a reused pid), or it is
// this pid from an earlier run. A holder that is alive, and whose start time
// can be read and matches, keeps the lock however long it is paused, with no
// age bound: a waiter waits to its deadline and refuses. When a live pid's
// start time cannot be compared (the lock names none, as an earlier
// version's lock or one written where no start can be read, or none can be
// read for the pid now), the pid may be a later process given a stopped
// holder's pid, so the lock is taken over once it is older than
// `uncomparedStaleMs` (LOCK_UNCOMPARED_STALE_MS, ten minutes; no hold lasts
// that long) or dated in the future, never sooner. The lock is read through
// readOwnFile, so a link or a FIFO at its name is never followed or waited
// on. A lock that is a plain file naming no holder (an earlier version's, an
// empty one, another user's, or over LOCK_MAX_BYTES)
// is taken over once it is older than `staleMs` or dated in the future. A
// lock read while it has a second name (the moment between the link that
// makes it and the removal of its temp name) is read as the holder it names.
// A takeover never moves or removes whatever is at the lock's name: it makes
// a claim on the one lock it judged (`<file>.lock.claim-<id>-<n>`, made whole,
// failing when another waiter made it first), reads the lock again, and
// removes it only when it is still the lock judged (lockBeside below), so two
// waiters that judged one lock stale never both take it, and a fresh lock is
// never removed. The holder checks it still holds the lock (held()) before
// it writes, and a release removes only its own lock. Anything at the lock's
// name that is not a plain file (a folder), or that cannot be removed, is
// never taken over: the wait ends at its deadline and refuses.

import { openSync, readSync, writeSync, fsyncSync, fchmodSync, fstatSync, lstatSync, linkSync, readFileSync, closeSync, renameSync, unlinkSync, constants as fsConstants } from "node:fs";
import { dirname, basename, join } from "node:path";
import { randomBytes, createHash } from "node:crypto";

const NOFOLLOW = fsConstants.O_NOFOLLOW || 0;
const NONBLOCK = fsConstants.O_NONBLOCK || 0;
const CREATE_NEW = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW;
const READ_OWN = fsConstants.O_RDONLY | NOFOLLOW | NONBLOCK;
const APPEND_OWN = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NOFOLLOW | NONBLOCK;
const ownUid = () => (typeof process.getuid === "function" ? process.getuid() : null);
const notOwn = (message) => Object.assign(new Error(message), { code: "ENOTOWNFILE" });
const writeAll = (fd, data) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  let off = 0;
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
};

/** `file` opened with `flags`, checked through its descriptor: a plain file
 *  owned by `uid`. Throws ENOTOWNFILE for a link, a FIFO, a folder or another
 *  user's file; ENOENT and other open errors pass through. */
function openOwn(file, flags, mode, uid, links = false) {
  let fd;
  try { fd = mode == null ? openSync(file, flags) : openSync(file, flags, mode); } catch (e) {
    // ELOOP (EMLINK on some systems): the name is a link. ENXIO: a FIFO with
    // no reader, opened for writing. EISDIR: a folder, opened for writing.
    if (e?.code === "ELOOP" || e?.code === "EMLINK") throw notOwn(`${file} is a link, not a file this package wrote`);
    if (e?.code === "ENXIO" || e?.code === "EISDIR") throw notOwn(`${file} is not a plain file`);
    throw e;
  }
  try {
    if (process.platform !== "win32") {
      const st = fstatSync(fd);
      if (!st.isFile()) throw notOwn(`${file} is not a plain file`);
      if (uid != null && st.uid !== uid) throw notOwn(`${file} belongs to another user`);
      if (st.nlink !== 1 && !links) throw notOwn(`${file} has another name (a hard link), not a file this package wrote`);
    }
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}

// The most a file read through readPlainFile holds unless the caller says
// otherwise: far past any config file a client writes.
export const PLAIN_READ_MAX_BYTES = 16 * 1024 * 1024;
const READ_PLAIN = fsConstants.O_RDONLY | NONBLOCK;
// At most `maxBytes` of `fd` (one byte past it refused with `name` named).
function readBounded(fd, name, maxBytes) {
  const chunks = [];
  let total = 0;
  for (;;) {
    const buf = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - total));
    const got = readSync(fd, buf, 0, buf.length, null);
    if (got <= 0) break;
    chunks.push(got === buf.length ? buf : buf.subarray(0, got));
    total += got;
    if (total > maxBytes) throw notOwn(`${name} is longer than ${maxBytes} bytes`);
  }
  return Buffer.concat(chunks, total);
}
/** The bytes of `file` (text when `encoding` is given), following a link (a
 *  client config file may be one), read only when what it names is a plain
 *  file: opened without waiting (a FIFO planted at the name is refused, never
 *  read), checked through the descriptor, and read no further than
 *  `maxBytes`. Throws ENOTOWNFILE for anything else; ENOENT and other open
 *  errors pass through. Every read of a path in a folder another user may
 *  reach goes through this or readOwnFile. */
export function readPlainFile(file, { encoding = null, maxBytes = PLAIN_READ_MAX_BYTES } = {}) {
  let fd;
  try { fd = openSync(file, READ_PLAIN); } catch (e) {
    if (e?.code === "ENXIO" || e?.code === "EISDIR") throw notOwn(`${file} is not a plain file`);
    throw e;
  }
  try {
    if (process.platform !== "win32" && !fstatSync(fd).isFile()) throw notOwn(`${file} is not a plain file`);
    const bytes = readBounded(fd, file, maxBytes);
    return encoding ? bytes.toString(encoding) : bytes;
  } finally { closeSync(fd); }
}

/** The text of `file` (utf8), read only when it is a plain file this user
 *  owns (`uid`: tests only). ENOENT passes through. `maxBytes`: a file
 *  longer than this is refused (ENOTOWNFILE), read through the descriptor
 *  no further than one byte past it. `links`: a file with a second name is
 *  read too (only a read, never a write or a mode change, goes through one:
 *  the lock and its claims carry a second name while they are made). */
export function readOwnFile(file, { uid = ownUid(), maxBytes = null, links = false } = {}) {
  const fd = openOwn(file, READ_OWN, null, uid, links);
  try {
    if (maxBytes == null) return readFileSync(fd, "utf8");
    return readBounded(fd, file, maxBytes).toString("utf8");
  } finally { closeSync(fd); }
}

/** Append `data` to `file`, made with `mode` (default 0600) when missing and
 *  set to it through the descriptor; refused unless it is a plain file this
 *  user owns. `sync`: flushed to disk (the file, and the folder when the
 *  file was made) before this returns. */
export function appendOwnFile(file, data, { mode = 0o600, uid = ownUid(), sync = false } = {}) {
  const fd = openOwn(file, APPEND_OWN, mode, uid);
  let made = false;
  try {
    if (process.platform !== "win32") fchmodSync(fd, mode);
    made = sync && fstatSync(fd).size === 0;
    writeAll(fd, data);
    if (sync) fsyncSync(fd);
  } finally { closeSync(fd); }
  if (made) syncFolderOf(file);
}

/** Flush the folder holding `file` (its new or renamed entry), where a folder
 *  can be opened for that; a folder that cannot is left to the system. */
function syncFolderOf(file) {
  if (process.platform === "win32") return;
  let fd = null;
  try { fd = openSync(dirname(file), fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY || 0)); fsyncSync(fd); } catch { /* left to the system */ } finally { if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } } }
}

/** The random temp name beside `file`: `.<name>.<24 hex>.tmp`. */
export const stagingPathOf = (file) => join(dirname(file), `.${basename(file)}.${randomBytes(12).toString("hex")}.tmp`);

/**
 * Replace `file` with `data` (a string or Buffer). `mode`: the file's mode
 * (default 0600). `stagingName`: the temp file's name in the same folder
 * (tests only; default random). Throws on failure, with the fs error's code;
 * a temp path that already exists throws EEXIST and nothing is written.
 */
export function writeFileStaged(file, data, { mode = 0o600, stagingName = null } = {}) {
  const tmp = stagingName ? join(dirname(file), stagingName) : stagingPathOf(file);
  const fd = openSync(tmp, CREATE_NEW, mode);
  let open = true;
  try {
    if (process.platform !== "win32") fchmodSync(fd, mode);
    writeAll(fd, data);
    fsyncSync(fd);
    open = false;
    closeSync(fd);
    renameSync(tmp, file);
  } catch (e) {
    if (open) { try { closeSync(fd); } catch { /* already closed */ } }
    try { unlinkSync(tmp); } catch { /* not there */ }
    throw e;
  }
}

// ---- the lock beside a shared file ------------------------------------------
const RUN = randomBytes(9).toString("hex");
const LOCK_FUTURE_SLACK_MS = 1_000;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};
/** When process `pid` started, as a string that is the same for every read
 *  of one process and differs for a later process given the same pid; null
 *  when it cannot be read (no such pid, or no way to read it here). Linux:
 *  /proc/<pid>/stat field 22 (clock ticks after boot). Elsewhere `readOther`
 *  (pid -> string or null) when the caller gives one: this file starts no
 *  process of its own, so a package that may not run one reads liveness only
 *  there. */
export function processStartOf(pid, readOther = null) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // f[0] is field 3 (state), so field 22 is f[19].
      return /^[0-9]+$/.test(f[19] || "") ? `linux:${f[19]}` : null;
    } catch { return null; }
  }
  if (typeof readOther !== "function") return null;
  try { const v = readOther(pid); return typeof v === "string" && v ? v : null; } catch { return null; }
}
const ownStarts = new Map();
const ownStartOf = (startOf) => { if (!ownStarts.has(startOf)) ownStarts.set(startOf, startOf(process.pid)); return ownStarts.get(startOf); };
// A lock is a few dozen bytes of JSON; read through readOwnFile (no link
// followed, no FIFO waited on, a plain file of this user's with one name,
// at most LOCK_MAX_BYTES), so anything else planted at its name reads as no
// holder named, at once.
const LOCK_MAX_BYTES = 1024;
const holderOf = (path) => {
  try {
    // A second name is read too: a lock (and a claim) is made by linking a
    // whole temp file to its name and then removing the temp, so for a moment
    // it has two; judged as naming no holder then, a live holder's lock could
    // be taken over by age.
    const j = JSON.parse(readOwnFile(path, { maxBytes: LOCK_MAX_BYTES, links: true }));
    return j && Number.isInteger(j.pid) && typeof j.run === "string" && typeof j.token === "string" ? j : null;
  } catch { return null; }
};
/** Whether the holder a lock names has stopped: true for this pid from an
 *  earlier run, a pid that is gone, or a pid another process now has (its
 *  start time read now differs from the one the lock names); false for a
 *  live holder whose start time matches; "unknown" for a live pid whose start
 *  cannot be compared (the lock names none, or none can be read for the pid
 *  now). */
const holderStopped = (h, alive, startOf) => {
  if (h.pid === process.pid) return h.run !== RUN;
  if (!alive(h.pid)) return true;
  if (typeof h.start !== "string" || !h.start) return "unknown";
  const now = startOf(h.pid);
  if (typeof now !== "string" || now === "") return "unknown";
  return now !== h.start;
};
/** How long a lock whose live holder cannot be told from a later process
 *  given its pid is held before it is taken over (lockBeside's
 *  `uncomparedStaleMs`). */
export const LOCK_UNCOMPARED_STALE_MS = 10 * 60_000;


// Made whole: `content` written to a temp file beside `path`, then linked to
// `path` (which fails when something is there). "made", "exists" or "error".
function makeWhole(path, content) {
  const tmp = stagingPathOf(path);
  let r = "error";
  try {
    const fd = openSync(tmp, CREATE_NEW, 0o600);
    try { writeAll(fd, content); } finally { closeSync(fd); }
    try { linkSync(tmp, path); r = "made"; } catch (e) { r = e?.code === "EEXIST" ? "exists" : "error"; }
  } catch { r = "error"; }
  try { unlinkSync(tmp); } catch { /* not there */ }
  return r;
}
// What one lock is, as judged: its holder (pid, run and the hold's nonce,
// new for every hold), or for a lock that names none its file (device, inode,
// size and time), as a short hex name.
const lockIdOf = (h, st) => createHash("sha256").update(h ? `h:${h.pid}:${h.run}:${h.token}` : `f:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`).digest("hex").slice(0, 24);
const lockIdNow = (lock) => {
  let st;
  try { st = lstatSync(lock); } catch { return null; }
  return st.isFile() ? lockIdOf(holderOf(lock), st) : null;
};
// The most claims one judged lock gets: one per claimant that stopped while
// taking it over, so past this something else is wrong and the wait refuses.
const CLAIMS_MAX = 16;

/**
 * Take the lock beside `file` (`<file>.lock`). Returns the release (which
 * carries held(): whether this hold still owns the lock), or null when it
 * cannot be taken inside `waitMs`. `staleMs` applies only to a lock that
 * names no holder. `startOf` (pid -> start string or null) is how a pid's
 * start time is read, by the holder for itself and by a waiter for the pid a
 * lock names: every writer of one file passes the same one. `alive`, `now`:
 * tests only.
 *
 * A lock judged stale is taken over through a claim on that one lock, never
 * by moving whatever is at the lock's name: `<file>.lock.claim-<id>-<n>`,
 * made whole (it fails when that name is there), where <id> names the lock
 * judged (lockIdOf) and <n> counts claimants. The claimant reads the lock
 * again and removes it only when it is still the lock judged, then removes
 * the claims on it, and makes its own lock as any waiter does. Two waiters
 * that judged one lock stale cannot both remove it: one makes claim <n>, the
 * other finds it there and waits (a claim's claimant is judged as a holder
 * is; only one that has stopped is passed, to claim <n+1>). A waiter whose
 * judgment is out of date (the lock it judged was already replaced by a
 * fresh one) finds a lock of another id when it reads again and removes
 * nothing, so a fresh lock is never removed or moved by a takeover.
 */
export function lockBeside(file, { waitMs = 250, staleMs = 10_000, uncomparedStaleMs = LOCK_UNCOMPARED_STALE_MS, alive = pidAlive, startOf = processStartOf, now = () => Date.now() } = {}) {
  const lock = `${file}.lock`;
  const token = randomBytes(9).toString("hex");
  const start = ownStartOf(startOf); // may run `ps`, so the wait is counted from after it
  const until = now() + waitMs;
  const mine = { pid: process.pid, run: RUN, token, ...(start ? { start } : {}) };
  // A pid's start time is read once per wait: a holder judged alive is read
  // again only when its pid is gone (which needs no start time).
  const starts = new Map();
  const startOnce = (pid) => { if (!starts.has(pid)) starts.set(pid, startOf(pid)); return starts.get(pid); };
  const held = () => { const h = holderOf(lock); return Boolean(h && h.token === token && h.run === RUN && h.pid === process.pid); };
  const release = () => { if (held()) { try { unlinkSync(lock); } catch { /* gone */ } } };
  release.held = held;
  // Whether the file at `path` (a lock or a claim, lstat `st`) is stale: its
  // holder has stopped, or by its age when that cannot be told.
  const staleAt = (path, st, h = holderOf(path)) => {
    const stopped = h ? holderStopped(h, alive, startOnce) : null;
    if (stopped === true || stopped === false) return stopped;
    // A live pid whose start cannot be compared may be a later process given
    // a stopped holder's pid: taken over once older than uncomparedStaleMs
    // (no hold lasts that long), never sooner.
    const bound = stopped === "unknown" ? uncomparedStaleMs : staleMs;
    return now() - st.mtimeMs > bound || st.mtimeMs > now() + LOCK_FUTURE_SLACK_MS;
  };
  // Take over the lock judged stale as `id`: true when it was removed here.
  const takeOver = (id) => {
    const claimOf = (n) => `${lock}.claim-${id}-${n}`;
    for (let n = 1; n <= CLAIMS_MAX; n++) {
      const r = makeWhole(claimOf(n), JSON.stringify({ ...mine, token: randomBytes(9).toString("hex") }));
      if (r === "error") return false;
      if (r === "exists") {
        let cst = null;
        try { cst = lstatSync(claimOf(n)); } catch (e) { if (e?.code === "ENOENT") { n--; continue; } return false; }
        if (cst.isFile() && staleAt(claimOf(n), cst)) continue;
        return false;
      }
      let removed = false;
      try {
        if (lockIdNow(lock) === id) { try { unlinkSync(lock); removed = true; } catch { /* left: the wait goes on */ } }
      } finally {
        // The lock judged is gone (removed here, or replaced before this read):
        // no claim on it can remove anything, so they all go.
        for (let k = 1; k <= n; k++) { try { unlinkSync(claimOf(k)); } catch { /* gone */ } }
      }
      return removed;
    }
    return false;
  };
  let tookOver = false;
  for (;;) {
    const made = makeWhole(lock, JSON.stringify(mine));
    if (made === "made") return release;
    if (made === "error") return null;
    // A lock is there: judged by its holder, or by its age when none is named.
    let st = null;
    try { st = lstatSync(lock); } catch (e) { if (e?.code === "ENOENT") continue; return null; }
    // Anything at the lock's name that is not a plain file is never taken over.
    const h = st.isFile() ? holderOf(lock) : null;
    if (st.isFile() && staleAt(lock, st, h)) {
      // Judging a holder can take longer than the wait (its start time is read
      // from `ps` on a busy host), so a stale lock gets one takeover however
      // late it was judged; only a further one is held to the deadline.
      if (tookOver && now() >= until) return null;
      tookOver = true;
      if (takeOver(lockIdOf(h, st))) continue;
    }
    if (now() >= until) return null;
    sleepSync(1 + Math.floor(Math.random() * 8));
  }
}
