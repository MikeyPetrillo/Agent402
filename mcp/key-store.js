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
import { readFileSync, renameSync, unlinkSync, openSync, writeSync, fsyncSync, fchmodSync, closeSync, statSync, lstatSync, constants as fsConstants } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { ensureConfigDir } from "./config-dir.js";

export const KEY_SERVICE = "agent402-mcp";
export const KEY_ACCOUNT = "AGENT_KEY";
export const KEY_LABEL = "Agent402 wallet key";
export const KEY_FILE_NAME = "wallet-key";
export const KEY_STORE_ENV = "AGENT402_KEY_STORE";
const STORES = new Set(["macos", "windows", "secret-tool", "file", "off"]);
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
export const WIN_WRITE_SCRIPT = `$ErrorActionPreference = 'Stop'${WIN_CRED_TYPE}
[A402Cred]::Write('${KEY_SERVICE}', '${KEY_ACCOUNT}', [Console]::In.ReadLine().Trim())`;
export const WIN_READ_SCRIPT = `$ErrorActionPreference = 'Stop'${WIN_CRED_TYPE}
$v = [A402Cred]::Read('${KEY_SERVICE}'); if ($v) { [Console]::Out.Write($v) } else { exit 44 }`;

const keyFile = (dir) => join(dir, KEY_FILE_NAME);

/** Store `key`. Returns { stored: true, kind, where, warning? } or { stored: false, kind, reason }. */
// `stagingName` fixes the staging file name (tests only); unset, it is random.
export function storeKey(key, { kind, dir, run = runCommand, stagingName = null } = {}) {
  const line = `${String(key).trim()}\n`;
  if (kind === "macos") {
    // Interactive mode reads the command on stdin, so the key is not an argument.
    const r = run("security", ["-i"], { input: `add-generic-password -U -s ${KEY_SERVICE} -a ${KEY_ACCOUNT} -l "${KEY_LABEL}" -w ${String(key).trim()}\n` });
    const back = r.status === 0 ? run("security", ["find-generic-password", "-s", KEY_SERVICE, "-a", KEY_ACCOUNT, "-w"]) : null;
    if (back && back.status === 0 && back.stdout.trim() === String(key).trim()) return { stored: true, kind, where: `the macOS Keychain (item "${KEY_SERVICE}", account ${KEY_ACCOUNT})` };
    return { stored: false, kind, reason: "the macOS Keychain did not accept the key" };
  }
  if (kind === "windows") {
    const r = run(POWERSHELL[0], [...POWERSHELL[1], WIN_WRITE_SCRIPT], { input: line });
    if (r.status === 0) return { stored: true, kind, where: `Windows Credential Manager (generic credential "${KEY_SERVICE}")` };
    return { stored: false, kind, reason: "Windows Credential Manager did not accept the key" };
  }
  if (kind === "secret-tool") {
    const r = run("secret-tool", ["store", `--label=${KEY_LABEL}`, "service", KEY_SERVICE, "account", KEY_ACCOUNT], { input: String(key).trim() });
    if (r.status === 0) return { stored: true, kind, where: `the Secret Service keyring (service ${KEY_SERVICE}, account ${KEY_ACCOUNT})` };
    return { stored: false, kind, reason: "the Secret Service keyring did not accept the key (is a keyring running?)" };
  }
  if (kind === "file") {
    ensureConfigDir(dir);
    // A folder other local users can write to lets them plant or swap the
    // file the key goes into, so the key is never kept there.
    if (process.platform !== "win32") {
      const st = statSync(dir);
      const notMine = typeof process.getuid === "function" && st.uid !== process.getuid();
      if (notMine || (st.mode & 0o022) !== 0) return { stored: false, kind, reason: `other users can write to the config folder ${dir}, so the key is not kept there; make it yours and private (chmod 700) or set AGENT402_CONFIG_DIR to a folder only you can write` };
    }
    const path = keyFile(dir);
    // Staged under a random name in the same folder, created exclusively
    // (never an existing file, never through a symlink) as 0600, then renamed
    // over the key's own name (a rename replaces a link, never follows it).
    const tmp = join(dir, stagingName || `.${KEY_FILE_NAME}.${randomBytes(12).toString("hex")}.tmp`);
    let fd;
    try { fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600); }
    catch (e) { return { stored: false, kind, reason: e?.code === "EEXIST" ? `a file already exists at ${tmp}, so the key was not written through it` : `could not create ${tmp} (${e?.code || e?.message})` }; }
    try {
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      writeSync(fd, line);
      fsyncSync(fd);
      closeSync(fd); fd = null;
      renameSync(tmp, path);
    } catch (e) {
      if (fd != null) { try { closeSync(fd); } catch { /* already closed */ } }
      try { unlinkSync(tmp); } catch { /* not created */ }
      return { stored: false, kind, reason: `could not write ${path} (${e?.code || e?.message})` };
    }
    return { stored: true, kind, where: path, warning: `the key is stored in a plain file readable by your user account (${path}, mode 0600), since no OS keychain was available; anyone who can read your files can read it` };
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
export function keyFileProblem(dir, { uid = currentUid(), platform = process.platform } = {}) {
  if (!dir) return null;
  const path = keyFile(dir);
  let st;
  try { st = lstatSync(path); } catch (e) { return e?.code === "ENOENT" ? null : `the key file ${path} could not be checked (${e?.code || e?.message})`; }
  if (platform === "win32") return null;
  if (st.isSymbolicLink()) return `the key file ${path} is a link, not a file this package wrote`;
  if (!st.isFile()) return `${path} is not a plain file`;
  let d;
  try { d = statSync(dir); } catch (e) { return `the config folder ${dir} could not be checked (${e?.code || e?.message})`; }
  if ((uid !== null && d.uid !== uid) || (d.mode & 0o022) !== 0) return `other users can write to the config folder ${dir}`;
  if (uid !== null && st.uid !== uid) return `the key file ${path} belongs to another user`;
  if ((st.mode & 0o077) !== 0) return `the key file ${path} is open to other users (mode ${(st.mode & 0o777).toString(8)}, not 600)`;
  return null;
}

/** The stored key text, or null when none is stored, the store cannot be
 *  read, or the key file fails keyFileProblem (never read then). */
export function readStoredKey({ kind, dir, run = runCommand, uid = currentUid() } = {}) {
  const fromFile = () => {
    if (keyFileProblem(dir, { uid })) return null;
    try { return readFileSync(keyFile(dir), "utf8").trim() || null; } catch { return null; }
  };
  if (kind === "off") return null;
  if (kind === "file") return fromFile();
  let r = null;
  if (kind === "macos") r = run("security", ["find-generic-password", "-s", KEY_SERVICE, "-a", KEY_ACCOUNT, "-w"]);
  else if (kind === "windows") r = run(POWERSHELL[0], [...POWERSHELL[1], WIN_READ_SCRIPT]);
  else if (kind === "secret-tool") r = run("secret-tool", ["lookup", "service", KEY_SERVICE, "account", KEY_ACCOUNT]);
  const v = r && r.status === 0 ? r.stdout.trim() : "";
  // A key setup wrote to the file because the keychain refused it.
  return v || fromFile();
}

/** Remove the file copy (used after a keychain write succeeds, so one key has one home). */
export function removeKeyFile(dir) { try { unlinkSync(keyFile(dir)); return true; } catch { return false; } }
