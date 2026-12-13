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

import { openSync, writeSync, fsyncSync, fchmodSync, closeSync, renameSync, unlinkSync, constants as fsConstants } from "node:fs";
import { dirname, basename, join } from "node:path";
import { randomBytes } from "node:crypto";

const CREATE_NEW = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);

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
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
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
