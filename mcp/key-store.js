// The wallet key in the operating system's own credential store, so a client
// config needs no AGENT_KEY variable: `npx agent402-mcp setup` writes it once,
// and the server reads it at start when AGENT_KEY is not set.
//
//   macOS    the login Keychain, through /usr/bin/security
//   Windows  Credential Manager (a generic credential), through PowerShell
//   Linux    the Secret Service, through secret-tool, when it is installed
//   else     a file (wallet-key, mode 0600) in the package's config folder
//
// The key never rides on a command line (where other local users could read
// it in the process list): every store command takes it on stdin.
// AGENT402_KEY_STORE picks the store: auto (default), macos, windows,
// secret-tool, file, or off (never read one).
import { spawnSync } from "node:child_process";
import { unlinkSync, statSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { ensureConfigDir, configDirProblem, CONFIG_DIR_SHARED } from "./config-dir.js";
import { KEY_STORE_VALUES } from "./settings.js";
import { writeFileStaged, readOwnFile } from "./staged-write.js";

export const KEY_SERVICE = "agent402-mcp";
export const KEY_ACCOUNT = "AGENT_KEY";
export const KEY_LABEL = "Agent402 wallet key";
export const KEY_FILE_NAME = "wallet-key";
// The prepaid credits key `npx agent402-mcp login` stores: its own item in the
// same stores, so a wallet key and a credits key never overwrite each other.
export const CREDITS_SLOT = Object.freeze({ account: "AGENT402_CREDITS_KEY", label: "Agent402 credits key", fileName: "credits-key", winTarget: "agent402-mcp-credits" });
const WALLET_SLOT = Object.freeze({ account: KEY_ACCOUNT, label: KEY_LABEL, fileName: KEY_FILE_NAME, winTarget: KEY_SERVICE });
export const KEY_STORE_ENV = "AGENT402_KEY_STORE";
const STORES = new Set(KEY_STORE_VALUES);
const RUN_TIMEOUT_MS = 15_000;

/** Run a command with `input` on stdin; never throws. */
export function runCommand(cmd, args, { input = "", timeoutMs = RUN_TIMEOUT_MS } = {}) {
  const r = spawnSync(cmd, args, { input, encoding: "utf8", timeout: timeoutMs, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  return { status: r.error ? null : r.status, stdout: r.stdout || "", missing: r.error?.code === "ENOENT" };
}

/** Which store to use. */
export function keyStoreKind({ env = process.env, platform = process.platform, run = runCommand } = {}) {
  const asked = String(env[KEY_STORE_ENV] || "").trim().toLowerCase();
  if (STORES.has(asked)) return asked;
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return run("secret-tool", ["--version"]).missing ? "file" : "secret-tool";
}

// A generic credential through the Win32 API (CredWrite/CredRead), compiled
// once per call by Add-Type; it ships with Windows PowerShell 5.1.
const WIN_CRED_TYPE = `
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class A402Cred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWrite(ref CREDENTIAL c, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredRead(string target, int type, int flags, out IntPtr c);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr c);
  public static void Write(string target, string user, string secret) {
    byte[] b = Encoding.Unicode.GetBytes(secret);
    CREDENTIAL c = new CREDENTIAL(); c.Type = 1; c.TargetName = target; c.UserName = user; c.Persist = 2; c.CredentialBlobSize = b.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(b.Length); Marshal.Copy(b, 0, c.CredentialBlob, b.Length);
    try { if (!CredWrite(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static string Read(string target) {
    IntPtr p; if (!CredRead(target, 1, 0, out p)) return null;
    try { CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL)); return Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2); }
    finally { CredFree(p); }
  }
}
"@`;
const POWERSHELL = ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]];
const winWriteScript = (slot) => `$ErrorActionPreference = 'Stop'${WIN_CRED_TYPE}
[A402Cred]::Write('${slot.winTarget}', '${slot.account}', [Console]::In.ReadLine().Trim())`;
const winReadScript = (slot) => `$ErrorActionPreference = 'Stop'${WIN_CRED_TYPE}
$v = [A402Cred]::Read('${slot.winTarget}'); if ($v) { [Console]::Out.Write($v) } else { exit 44 }`;
export const WIN_WRITE_SCRIPT = winWriteScript(WALLET_SLOT);
export const WIN_READ_SCRIPT = winReadScript(WALLET_SLOT);

/** Why a key went to the plain file, as the warning about it says: the
 *  setting chose it, the keychain refused the key (`refused`), or this
 *  computer has no keychain. */
export function fileReason({ env = process.env, refused = false } = {}) {
  if (refused) return "since this computer's keychain did not take it";
  return String(env[KEY_STORE_ENV] || "").trim().toLowerCase() === "file" ? `since ${KEY_STORE_ENV}=file asks for that` : "since no OS keychain was available";
}

const keyFile = (dir, slot = WALLET_SLOT) => join(dir, slot.fileName);

/** Store `key`. Returns { stored: true, kind, where, warning? } or { stored: false, kind, reason }. */
// `stagingName` fixes the staging file name (tests only); unset, it is random.
// `slot` names which key (the wallet key unless CREDITS_SLOT is passed);
// `why` is the reason the file is used (fileReason), for its warning.
export function storeKey(key, { kind, dir, run = runCommand, stagingName = null, slot = WALLET_SLOT, why = "" } = {}) {
  const line = `${String(key).trim()}\n`;
  if (kind === "macos") {
    // Interactive mode reads the command on stdin, so the key is not an argument.
    const r = run("security", ["-i"], { input: `add-generic-password -U -s ${KEY_SERVICE} -a ${slot.account} -l "${slot.label}" -w ${String(key).trim()}\n` });
    const back = r.status === 0 ? run("security", ["find-generic-password", "-s", KEY_SERVICE, "-a", slot.account, "-w"]) : null;
    if (back && back.status === 0 && back.stdout.trim() === String(key).trim()) return { stored: true, kind, where: `the macOS Keychain (item "${KEY_SERVICE}", account ${slot.account})` };
    return { stored: false, kind, reason: "the macOS Keychain did not accept the key" };
  }
  if (kind === "windows") {
    const r = run(POWERSHELL[0], [...POWERSHELL[1], winWriteScript(slot)], { input: line });
    if (r.status === 0) return { stored: true, kind, where: `Windows Credential Manager (generic credential "${slot.winTarget}")` };
    return { stored: false, kind, reason: "Windows Credential Manager did not accept the key" };
  }
  if (kind === "secret-tool") {
    const r = run("secret-tool", ["store", `--label=${slot.label}`, "service", KEY_SERVICE, "account", slot.account], { input: String(key).trim() });
    if (r.status === 0) return { stored: true, kind, where: `the Secret Service keyring (service ${KEY_SERVICE}, account ${slot.account})` };
    return { stored: false, kind, reason: "the Secret Service keyring did not accept the key (is a keyring running?)" };
  }
  if (kind === "file") {
    // A folder other local users can write to lets them plant or swap the
    // file the key goes into, so the key is never kept there (the rule every
    // writer of the folder applies: ./config-dir.js configDirProblem).
    const shared = { stored: false, kind, reason: `other users can write to the config folder ${dir}, so the key is not kept there; make it yours and private (chmod 700) or set AGENT402_CONFIG_DIR to a folder only you can write` };
    try { ensureConfigDir(dir); } catch (e) { if (e?.code === CONFIG_DIR_SHARED) return shared; throw e; }
    if (configDirProblem(dir)) return shared;
    const path = keyFile(dir, slot);
    // Staged under a random name in the same folder, created exclusively
    // (never an existing file, never through a symlink) as 0600, then renamed
    // over the key's own name (a rename replaces a link, never follows it):
    // ./staged-write.js, the one staging helper of this package.
    try { writeFileStaged(path, line, { mode: 0o600, stagingName }); }
    catch (e) {
      if (e?.code === "EEXIST") return { stored: false, kind, reason: `a file already exists at ${e.path || join(dir, stagingName || "")}, so the key was not written through it` };
      return { stored: false, kind, reason: `could not write ${path} (${e?.code || e?.message})` };
    }
    return { stored: true, kind, where: path, warning: `the key is stored in a plain file readable by your user account (${path}, mode 0600)${why ? `, ${why}` : ""}; anyone who can read your files can read it` };
  }
  return { stored: false, kind, reason: `no key store (${KEY_STORE_ENV}=off)` };
}

const currentUid = () => (typeof process.getuid === "function" ? process.getuid() : null);

/**
 * Why the key file in `dir` is not trusted, or null (trusted, or no file).
 * The same rule storing applies, on the read side too: the config folder must
 * be this user's and closed to other users' writes, and the key file a plain
 * file (never a link) owned by this user that no other user can read or
 * write. A file another local user planted is never read, so its wallet is
 * never used or shown. `uid` and `platform` are for tests.
 */
export function keyFileProblem(dir, { uid = currentUid(), platform = process.platform, slot = WALLET_SLOT } = {}) {
  if (!dir) return null;
  const path = keyFile(dir, slot);
  let st;
  try { st = lstatSync(path); } catch (e) { return e?.code === "ENOENT" ? null : `the key file ${path} could not be checked (${e?.code || e?.message})`; }
  if (platform === "win32") return null;
  if (st.isSymbolicLink()) return `the key file ${path} is a link, not a file this package wrote`;
  if (!st.isFile()) return `${path} is not a plain file`;
  if (st.nlink !== 1) return `the key file ${path} has another name (a hard link), not a file this package wrote`;
  let d;
  try { d = statSync(dir); } catch (e) { return `the config folder ${dir} could not be checked (${e?.code || e?.message})`; }
  if ((uid !== null && d.uid !== uid) || (d.mode & 0o022) !== 0) return `other users can write to the config folder ${dir}`;
  if (uid !== null && st.uid !== uid) return `the key file ${path} belongs to another user`;
  if ((st.mode & 0o077) !== 0) return `the key file ${path} is open to other users (mode ${(st.mode & 0o777).toString(8)}, not 600)`;
  return null;
}

/** The stored key text, or null when none is stored, the store cannot be
 *  read, or the key file fails keyFileProblem (never read then). */
export function readStoredKey({ kind, dir, run = runCommand, uid = currentUid(), slot = WALLET_SLOT } = {}) {
  const fromFile = () => {
    if (keyFileProblem(dir, { uid, slot })) return null;
    try { return readOwnFile(keyFile(dir, slot), { maxBytes: 4096 }).trim() || null; } catch { return null; }
  };
  if (kind === "off") return null;
  if (kind === "file") return fromFile();
  let r = null;
  if (kind === "macos") r = run("security", ["find-generic-password", "-s", KEY_SERVICE, "-a", slot.account, "-w"]);
  else if (kind === "windows") r = run(POWERSHELL[0], [...POWERSHELL[1], winReadScript(slot)]);
  else if (kind === "secret-tool") r = run("secret-tool", ["lookup", "service", KEY_SERVICE, "account", slot.account]);
  const v = r && r.status === 0 ? r.stdout.trim() : "";
  // A key setup wrote to the file because the keychain refused it.
  return v || fromFile();
}

/** Remove the file copy (used after a keychain write succeeds, so one key has one home). */
export function removeKeyFile(dir, slot = WALLET_SLOT) { try { unlinkSync(keyFile(dir, slot)); return true; } catch { return false; } }
