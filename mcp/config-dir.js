// Where this package keeps its own small files (the spend ledger, the wallet
// key when no OS keychain is available): AGENT402_CONFIG_DIR when set, else
// the platform's per-user config folder.
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, openSync, fstatSync, fchmodSync, closeSync, statSync, constants as fsConstants } from "node:fs";

export function configDir({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  const own = String(env.AGENT402_CONFIG_DIR || "").trim();
  if (own) return own;
  if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "agent402");
  if (platform === "darwin") return join(home, "Library", "Application Support", "agent402");
  return join(String(env.XDG_CONFIG_HOME || "").trim() || join(home, ".config"), "agent402");
}

const currentUid = () => (typeof process.getuid === "function" ? process.getuid() : null);
/** The `code` of the error a folder other users can write to raises. */
export const CONFIG_DIR_SHARED = "EAGENT402_CONFIG_DIR_SHARED";

/**
 * Why `dir` is not a folder this package keeps anything in, or null (it is,
 * or it does not exist yet). On POSIX the folder must be this user's and
 * closed to other users' writes (no group or other write bit, sticky or not):
 * in a folder another user can write to, they can remove or rename the spend
 * file (resetting the caps to nothing spent), the held payments and the
 * sessions, or plant a file under a name this package is about to use. The
 * key store applies the same rule (./key-store.js). `uid` and `platform` are
 * for tests.
 */
export function configDirProblem(dir, { uid = currentUid(), platform = process.platform } = {}) {
  if (!dir || platform === "win32") return null;
  let st;
  try { st = statSync(dir); } catch (e) { return e?.code === "ENOENT" ? null : `the config folder ${dir} could not be checked (${e?.code || e?.message})`; }
  if (!st.isDirectory()) return `${dir} is not a folder`;
  if (uid !== null && st.uid !== uid) return `the config folder ${dir} belongs to another user`;
  if ((st.mode & 0o022) !== 0) return `other users can write to the config folder ${dir} (mode ${(st.mode & 0o777).toString(8)})`;
  return null;
}

/** Throws (code CONFIG_DIR_SHARED) when configDirProblem names a problem. */
export function assertPrivateConfigDir(dir, opts) {
  const problem = configDirProblem(dir, opts);
  if (!problem) return dir;
  const e = new Error(`${problem}, so agent402-mcp keeps nothing there; make it yours and private (chmod 700) or set AGENT402_CONFIG_DIR to a folder only you can write`);
  e.code = CONFIG_DIR_SHARED;
  e.path = dir;
  throw e;
}

/** Make the folder (owner-only on POSIX when this call creates it) and return it.
 *  A folder that already exists keeps its own mode. The mode is set through
 *  the folder's own descriptor, opened without following a link. Throws
 *  (assertPrivateConfigDir) when the folder is not this user's or other
 *  users can write to it, so no writer keeps a file there. */
export function ensureConfigDir(dir) {
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (made && process.platform !== "win32") {
    let fd = null;
    try {
      fd = openSync(dir, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY || 0) | (fsConstants.O_NOFOLLOW || 0));
      if (fstatSync(fd).isDirectory()) fchmodSync(fd, 0o700);
    } catch { /* the umask already applied */ } finally { if (fd !== null) closeSync(fd); }
  }
  return assertPrivateConfigDir(dir);
}
