// Where this package keeps its own small files (the spend ledger, the wallet
// key when no OS keychain is available): AGENT402_CONFIG_DIR when set, else
// the platform's per-user config folder.
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, openSync, fstatSync, fchmodSync, closeSync, constants as fsConstants } from "node:fs";

export function configDir({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  const own = String(env.AGENT402_CONFIG_DIR || "").trim();
  if (own) return own;
  if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "agent402");
  if (platform === "darwin") return join(home, "Library", "Application Support", "agent402");
  return join(String(env.XDG_CONFIG_HOME || "").trim() || join(home, ".config"), "agent402");
}

/** Make the folder (owner-only on POSIX when this call creates it) and return it.
 *  A folder that already exists keeps its own mode. The mode is set through
 *  the folder's own descriptor, opened without following a link. */
export function ensureConfigDir(dir) {
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (made && process.platform !== "win32") {
    let fd = null;
    try {
      fd = openSync(dir, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY || 0) | (fsConstants.O_NOFOLLOW || 0));
      if (fstatSync(fd).isDirectory()) fchmodSync(fd, 0o700);
    } catch { /* the umask already applied */ } finally { if (fd !== null) closeSync(fd); }
  }
  return dir;
}
