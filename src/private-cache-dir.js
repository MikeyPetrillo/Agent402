// A folder of this user's own in a shared temp directory.
//
// A fixed name in the system temp directory (for example the OCR engine's
// cache folder) can be made first by another user of the same host, or be a
// link to a folder elsewhere, and a process that then uses it writes where
// that user chose. The folder here carries the user's id in its name and is
// used only when it is a real folder (never a link), owned by this user, and
// open to nobody else (mode 0700). One that fails any of those is refused,
// left as it is, and a fresh private folder is made beside it under a random
// name (mkdtemp, which never takes an existing name or follows a link).
//
// `uid` and `platform` are for tests, the pattern mcp/key-store.js uses: a
// folder owned by another user is simulated by naming a different uid.
import { lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const currentUid = () => (typeof process.getuid === "function" ? process.getuid() : null);

/** This user's tag for a folder name: the uid, else (Windows) a safe user name. */
function userTag(uid) {
  if (uid !== null && uid !== undefined) return String(uid);
  let name = "";
  try { name = userInfo().username || ""; } catch { /* no user record */ }
  return name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64) || "user";
}

/** Why `path` may not be used as this user's private folder, or null when it may. */
export function privateDirProblem(path, { uid = currentUid(), platform = process.platform } = {}) {
  let st;
  try { st = lstatSync(path); } catch (e) { return e?.code === "ENOENT" ? "missing" : `could not be checked (${e?.code || e?.message})`; }
  if (st.isSymbolicLink()) return "is a link";
  if (!st.isDirectory()) return "is not a folder";
  if (platform === "win32") return null; // no POSIX owner or mode to read
  if (uid !== null && st.uid !== uid) return "belongs to another user";
  if ((st.mode & 0o077) !== 0) return "is open to other users";
  return null;
}

const decided = new Map();

/** This user's private folder `<base>/<prefix>-<uid>`: made 0700 when missing,
 *  used when it passes privateDirProblem, otherwise a fresh mkdtemp folder
 *  beside it. The choice is checked again on every call (a folder swapped
 *  after it was chosen is refused then). Returns the folder's path. */
export function privateCacheDir(prefix, { base = tmpdir(), uid = currentUid(), platform = process.platform, warn = console.warn } = {}) {
  const key = `${base}\0${prefix}\0${uid}`;
  const known = decided.get(key);
  if (known && privateDirProblem(known.path, { uid: known.owner, platform }) === null) return known.path;
  const path = join(base, `${prefix}-${userTag(uid)}`);
  let problem = privateDirProblem(path, { uid, platform });
  if (problem === "missing") {
    try { mkdirSync(path, { mode: 0o700 }); } catch (e) { if (e?.code !== "EEXIST") throw e; }
    problem = privateDirProblem(path, { uid, platform });
  }
  let chosen = { path, owner: uid };
  if (problem !== null) {
    // mkdtemp made it, so it is this process's own: checked against the
    // process's real uid (a test's simulated uid names only the other user).
    chosen = { path: mkdtempSync(join(base, `${prefix}-`)), owner: currentUid() };
    const fresh = privateDirProblem(chosen.path, { uid: chosen.owner, platform });
    if (fresh !== null) throw new Error(`a private folder for ${prefix} could not be made in ${base}: the new folder ${fresh}`);
    warn?.(`[private-dir] ${path} ${problem}; using ${chosen.path} instead`);
  }
  decided.set(key, chosen);
  return chosen.path;
}

/** Test seam: forget the folders already chosen. */
export function _resetPrivateCacheDirsForTest() { decided.clear(); }
