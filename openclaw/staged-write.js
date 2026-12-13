// One way to replace a file in a folder other local users may be able to
// write to (the config folder): the new contents are staged in a temp file
// beside it under a random name, created exclusively (never an existing file,
// never through a symbolic link) with the file's mode, written and flushed
// through the descriptor, then renamed over the file (a rename replaces a
// link, never follows it). A failed write removes its own temp file and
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
// this pid from an earlier run. A holder that is alive keeps the lock however
// long it is paused, with no age bound: a waiter waits to its deadline and
// refuses. When a start time cannot be read (the lock's or the pid's now),
// the pid's liveness alone decides, never the lock's age. A lock with no
// holder named (an earlier version's, empty) is taken over once it is older
// than `staleMs` or dated in the future. A takeover renames the lock to a
// unique name and checks it is the same file it judged (its inode) before
// removing it, putting back a fresh lock it moved by mistake, so a fresh lock
// is never removed; the holder checks it still holds the lock (held()) before
// it writes, and a release removes only its own lock. Anything at the lock's
// name that is not a plain file (a folder), or that cannot be moved, is never
// taken over: the wait ends at its deadline and refuses.

import { openSync, writeSync, fsyncSync, fchmodSync, fstatSync, lstatSync, linkSync, readFileSync, closeSync, renameSync, unlinkSync, constants as fsConstants } from "node:fs";
import { dirname, basename, join } from "node:path";
import { randomBytes } from "node:crypto";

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
function openOwn(file, flags, mode, uid) {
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
      if (st.nlink !== 1) throw notOwn(`${file} has another name (a hard link), not a file this package wrote`);
    }
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}

/** The text of `file` (utf8), read only when it is a plain file this user
 *  owns (`uid`: tests only). ENOENT passes through. */
export function readOwnFile(file, { uid = ownUid() } = {}) {
  const fd = openOwn(file, READ_OWN, null, uid);
  try { return readFileSync(fd, "utf8"); } finally { closeSync(fd); }
}

/** Append `data` to `file`, made with `mode` (default 0600) when missing and
 *  set to it through the descriptor; refused unless it is a plain file this
 *  user owns. */
export function appendOwnFile(file, data, { mode = 0o600, uid = ownUid() } = {}) {
  const fd = openOwn(file, APPEND_OWN, mode, uid);
  try {
    if (process.platform !== "win32") fchmodSync(fd, mode);
    writeAll(fd, data);
  } finally { closeSync(fd); }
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
const holderOf = (path) => {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    return j && Number.isInteger(j.pid) && typeof j.run === "string" && typeof j.token === "string" ? j : null;
  } catch { return null; }
};
/** Whether the holder a lock names has stopped: this pid from an earlier run,
 *  a pid that is gone, or a pid another process now has (its start time read
 *  now differs from the one the lock names). Never its age. */
const holderStopped = (h, alive, startOf) => {
  if (h.pid === process.pid) return h.run !== RUN;
  if (!alive(h.pid)) return true;
  if (typeof h.start !== "string" || !h.start) return false;
  const now = startOf(h.pid);
  return typeof now === "string" && now !== "" && now !== h.start;
};

/**
 * Take the lock beside `file` (`<file>.lock`). Returns the release (which
 * carries held(): whether this hold still owns the lock), or null when it
 * cannot be taken inside `waitMs`. `staleMs` applies only to a lock that
 * names no holder. `startOf` (pid -> start string or null) is how a pid's
 * start time is read, by the holder for itself and by a waiter for the pid a
 * lock names: every writer of one file passes the same one. `alive`, `now`:
 * tests only.
 */
export function lockBeside(file, { waitMs = 250, staleMs = 10_000, alive = pidAlive, startOf = processStartOf, now = () => Date.now() } = {}) {
  const lock = `${file}.lock`;
  const until = now() + waitMs;
  const token = randomBytes(9).toString("hex");
  const start = ownStartOf(startOf);
  const mine = { pid: process.pid, run: RUN, token, ...(start ? { start } : {}) };
  // A pid's start time is read once per wait: a holder judged alive is read
  // again only when its pid is gone (which needs no start time).
  const starts = new Map();
  const startOnce = (pid) => { if (!starts.has(pid)) starts.set(pid, startOf(pid)); return starts.get(pid); };
  const held = () => { const h = holderOf(lock); return Boolean(h && h.token === token && h.run === RUN && h.pid === process.pid); };
  const release = () => { if (held()) { try { unlinkSync(lock); } catch { /* gone */ } } };
  release.held = held;
  for (;;) {
    // Made whole: a temp file with the holder in it, linked to the lock's name.
    const tmp = stagingPathOf(lock);
    let linked = false;
    try {
      const fd = openSync(tmp, CREATE_NEW, 0o600);
      try { writeAll(fd, JSON.stringify(mine)); } finally { closeSync(fd); }
      try { linkSync(tmp, lock); linked = true; } catch (e) { if (e?.code !== "EEXIST") { try { unlinkSync(tmp); } catch { /* not there */ } return null; } }
    } catch { try { unlinkSync(tmp); } catch { /* not there */ } return null; }
    try { unlinkSync(tmp); } catch { /* not there */ }
    if (linked) return release;
    // A lock is there: judged by its holder, or by its age when none is named.
    let st = null;
    try { st = lstatSync(lock); } catch (e) { if (e?.code === "ENOENT") continue; return null; }
    let stale = false;
    if (st.isFile()) {
      const h = holderOf(lock);
      if (h) stale = holderStopped(h, alive, startOnce);
      else stale = now() - st.mtimeMs > staleMs || st.mtimeMs > now() + LOCK_FUTURE_SLACK_MS;
    }
    if (stale) {
      if (now() >= until) return null;
      // Moved aside under a unique name, then checked to be the lock judged.
      const aside = stagingPathOf(`${lock}.stale`);
      let moved = false;
      try { renameSync(lock, aside); moved = true; } catch (e) { if (e?.code !== "ENOENT") return null; }
      if (moved) {
        let same = false;
        try { const a = lstatSync(aside); same = a.ino === st.ino && a.dev === st.dev; } catch { same = false; }
        if (!same) { try { linkSync(aside, lock); } catch { /* another lock is there: its holder's held() says it lost */ } }
        try { unlinkSync(aside); } catch (e) { if (e?.code !== "ENOENT") return null; }
      }
      continue;
    }
    if (now() >= until) return null;
    sleepSync(1 + Math.floor(Math.random() * 8));
  }
}
