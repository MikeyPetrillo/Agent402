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
// nothing is written through it. The refusal's code is ENOTOWNFILE.

import { openSync, writeSync, fsyncSync, fchmodSync, fstatSync, readFileSync, closeSync, renameSync, unlinkSync, constants as fsConstants } from "node:fs";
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
