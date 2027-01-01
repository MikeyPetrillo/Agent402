// `npx agent402-mcp init`: one command from nothing to a working setup.
//
//   1. Wallet (only when asked): makes a FRESH spending key on this computer
//      (./wallet-new.js makeWallet: the OS credential store, else a 0600
//      file), prints its address and never the key. It never asks for, reads
//      out or replaces a key: one already stored is kept and only its address
//      is shown. Without a wallet the free proof-of-work tools still run.
//   2. Clients: adds this package, pinned to its own version, to Claude Code
//      (through `claude mcp add`, or, with no `claude` command on the PATH as
//      for Claude Code in the desktop app, the user-level entry in ~/.claude.json
//      when that file exists), Claude Desktop (claude_desktop_config.json in
//      its own folder), Codex (~/.codex/config.toml), Grok Build (formerly
//      Cursor; it still reads ~/.cursor/mcp.json, so `cursor` stays an alias
//      of `grok-build`) and OpenCode (~/.config/opencode/opencode.json).
//      Each change is shown exactly before it is made and needs a yes (or
//      --yes); a file it edits is backed up beside itself first. An agent402
//      entry already there is never rewritten, and a file it cannot read as
//      plain JSON is never touched.
//   3. Proof: one free proof-of-work tool call through this package's own
//      server over stdio, with no wallet (nothing can be paid).
//   4. Funding: how to put a small USDC balance on the wallet's address.
// The spend caps stay as the package sets them; init writes none.
//
// `npx agent402-mcp upgrade` (runUpgrade) moves an agent402 entry init would
// not rewrite to the running version: the user-level entry in ~/.claude.json
// (Claude Code's own file, including Claude Code in the desktop app; Claude
// Desktop's chat reads claude_desktop_config.json, which init adds to and
// upgrade never edits), its pin only. Its
// env (wallet key, caps) and every other setting are kept and never printed,
// the file is backed up and replaced atomically, and the new version is run
// once with --version so the first launch after the upgrade has nothing to
// download.
import { existsSync, statSync, lstatSync, realpathSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "./key-store.js";
import { writeFileStaged, readPlainFile } from "./staged-write.js";
import { makeWallet, storedWalletAddress, untrustedKeyText, EMPTY_WALLET_LINE } from "./wallet-new.js";
import { DAY_CAP_HOW } from "./spend-ledger.js";
import { entrySettings, ownServerUrl, shellWord, storeSettings, WALLET_KEY_ALIASES, packageVersion, pasteCommand, serverUrl } from "./settings.js";
import { openStdioSession, resultText } from "./stdio-call.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const VERSION = packageVersion();
export const CLIENTS = ["claude-code", "claude-desktop", "codex", "grok-build", "opencode"];
// A former name still given to --clients, read as the client it now names.
export const CLIENT_ALIASES = { cursor: "grok-build" };
const CLIENT_NAMES = { "claude-code": "Claude Code", "claude-desktop": "Claude Desktop", codex: "Codex", "grok-build": "Grok Build (formerly Cursor)", opencode: "OpenCode" };
export const SERVER_NAME = "agent402";
export const PROOF_SLUG = "hash";
export const PROOF_TEXT = "agent402";

export const INIT_USAGE = `Usage: npx -y agent402-mcp@${VERSION} init [options]

Sets up agent402-mcp for your MCP clients, then proves it with one free call.

  --wallet            make a new spending wallet on this computer (never replaces one already stored)
  --no-wallet         skip the wallet: free proof-of-work tools only
  --clients=<list>    any of ${CLIENTS.join(",")} (default: the ones found on this computer;
                      cursor still works, for grok-build)
  --yes, -y           make every change shown without asking
  --no-check          skip the free proof-of-work call
  --help, -h          print this and change nothing`;

/** Parse init's arguments. Returns { ok, opts } or { ok: false, error }. */
export function parseInitArgs(argv) {
  const opts = { wallet: null, clients: null, yes: false, check: true, help: false };
  for (const a of argv) {
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--wallet") opts.wallet = true;
    else if (a === "--no-wallet") opts.wallet = false;
    else if (a === "--no-check") opts.check = false;
    else if (a.startsWith("--clients=")) {
      const list = a.slice("--clients=".length).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).map((c) => CLIENT_ALIASES[c] || c);
      const bad = list.filter((c) => !CLIENTS.includes(c));
      if (bad.length || !list.length) return { ok: false, error: `--clients takes any of ${CLIENTS.join(", ")}${bad.length ? ` (not ${bad.join(", ")})` : ""}` };
      opts.clients = [...new Set(list)];
    } else return { ok: false, error: `unknown option ${a.slice(0, 40)}` };
  }
  return { ok: true, opts };
}

// --- each client's entry ----------------------------------------------------

/** The stdio entry every client runs: this package, pinned to this version. */
export function npxArgs(version = VERSION) { return ["-y", `agent402-mcp@${version}`]; }
// The settings the entries carry (`own`, ./settings.js entrySettings): the
// server, when init runs with one of its own, and where the keys are kept,
// when that is not the default place. Nothing else is ever written.
export { ownServerUrl };
const withOwn = (entry, own, key = "env") => (Object.keys(own).length ? { ...entry, [key]: { ...entry[key], ...own } } : entry);
export function claudeCodeArgs(version = VERSION, own = {}) { return ["mcp", "add", SERVER_NAME, "-s", "user", ...Object.entries(own).flatMap(([k, v]) => ["-e", `${k}=${v}`]), "--", "npx", ...npxArgs(version)]; }
/** The `claude mcp add` line as a person pastes it. */
const claudeCodeLine = (version, own, platform) => ["claude", ...claudeCodeArgs(version, own)].map((w) => shellWord(w, platform)).join(" ");
export function codexBlock(version = VERSION, own = {}) {
  const env = Object.entries(own).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ");
  return `[mcp_servers.${SERVER_NAME}]\ncommand = "npx"\nargs = [${npxArgs(version).map((a) => JSON.stringify(a)).join(", ")}]\n${env ? `env = { ${env} }\n` : ""}`;
}
export function cursorEntry(version = VERSION, own = {}) { return withOwn({ command: "npx", args: npxArgs(version) }, own); }
/** Claude Desktop's entry in claude_desktop_config.json; on Windows npx runs through `cmd /c`. */
export function claudeDesktopEntry(version = VERSION, platform = process.platform, own = {}) {
  return withOwn(platform === "win32" ? { command: "cmd", args: ["/c", "npx", ...npxArgs(version)] } : { command: "npx", args: npxArgs(version) }, own);
}
export function opencodeEntry(version = VERSION, own = {}) { return withOwn({ type: "local", command: ["npx", ...npxArgs(version)], enabled: true }, own, "environment"); }
/** Claude Code's user-level stdio entry in ~/.claude.json; on Windows npx runs through `cmd /c`. */
export function claudeJsonEntry(version = VERSION, platform = process.platform, own = {}) {
  return withOwn(platform === "win32" ? { type: "stdio", command: "cmd", args: ["/c", "npx", ...npxArgs(version)], env: {} } : { type: "stdio", command: "npx", args: npxArgs(version), env: {} }, own);
}
/** The command and arguments that run `npx -y agent402-mcp@<version> ...rest` here. */
export function npxCommand(version, rest = [], platform = process.platform) {
  return platform === "win32" ? ["cmd", ["/c", "npx", ...npxArgs(version), ...rest]] : ["npx", [...npxArgs(version), ...rest]];
}

/** Where each file-backed client keeps its config. */
export function clientPaths({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const desktopDir = platform === "darwin" ? join(home, "Library", "Application Support", "Claude")
    : platform === "win32" ? join(String(env.APPDATA || "").trim() || join(home, "AppData", "Roaming"), "Claude")
    : join(String(env.XDG_CONFIG_HOME || "").trim() || join(home, ".config"), "Claude");
  const codexHome = String(env.CODEX_HOME || "").trim() || join(home, ".codex");
  const xdg = String(env.XDG_CONFIG_HOME || "").trim() || join(home, ".config");
  return {
    claudeJson: join(home, ".claude.json"),
    claudeDesktopDir: desktopDir,
    claudeDesktop: join(desktopDir, "claude_desktop_config.json"),
    codexDir: codexHome,
    codex: join(codexHome, "config.toml"),
    cursorDir: join(home, ".cursor"),
    cursor: join(home, ".cursor", "mcp.json"),
    opencodeDir: join(xdg, "opencode"),
    opencode: join(xdg, "opencode", "opencode.json"),
    opencodeJsonc: join(xdg, "opencode", "opencode.jsonc"),
  };
}

/** Which clients look installed here. */
export function detectClients({ home = homedir(), env = process.env, run = runCommand, platform = process.platform } = {}) {
  const p = clientPaths({ home, env, platform });
  const found = [];
  if (!run("claude", ["--version"]).missing || existsSync(p.claudeJson)) found.push("claude-code");
  if (existsSync(p.claudeDesktopDir)) found.push("claude-desktop");
  if (existsSync(p.codexDir)) found.push("codex");
  if (existsSync(p.cursorDir)) found.push("grok-build");
  if (existsSync(p.opencodeDir) || !run("opencode", ["--version"]).missing) found.push("opencode");
  return found;
}

const readText = (path) => { try { return readPlainFile(path, { encoding: "utf8" }); } catch { return null; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** A JSON file's object, {} when absent, or null when it is not plain JSON holding an object. */
function readJsonObject(path) {
  const t = readText(path);
  if (t == null) return {};
  if (!t.trim()) return {};
  try { const v = JSON.parse(t); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}

/** The codex table for our server, as written, or null. */
function codexTable(text) {
  const lines = text.split(/\r?\n/);
  const head = lines.findIndex((l) => /^\s*\[\s*mcp_servers\s*\.\s*(?:agent402|"agent402")\s*\]\s*(?:#.*)?$/.test(l));
  if (head < 0) return /(^|\n)\s*mcp_servers\s*\.\s*(?:agent402|"agent402")\s*[.=]/.test(text) || /(^|\n)\s*\[\s*mcp_servers\s*\.\s*(?:agent402|"agent402")\s*\./.test(text) ? "" : null;
  const out = [lines[head].trim()];
  for (let i = head + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) if (lines[i].trim() && !lines[i].trim().startsWith("#")) out.push(lines[i].trim());
  return `${out.join("\n")}\n`;
}

/**
 * The change for one client: { client, kind, where, show, state, apply? }.
 * state: "add" (apply makes it), "same" (already set), "conflict" (an
 * agent402 entry that differs: left as is), "unreadable" (left as is),
 * "missing" (the client's command is not installed).
 */
export function planClient(client, { home = homedir(), env = process.env, run = runCommand, version = VERSION, platform = process.platform } = {}) {
  client = CLIENT_ALIASES[client] || client;
  const p = clientPaths({ home, env, platform });
  const own = entrySettings(env);
  if (client === "claude-desktop") {
    // Same rule as Grok Build's file: shown first, backed up, our one entry only.
    const path = p.claudeDesktop;
    const entry = claudeDesktopEntry(version, platform, own);
    const show = JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2);
    const obj = readJsonObject(path);
    if (obj == null || (obj.mcpServers != null && (typeof obj.mcpServers !== "object" || Array.isArray(obj.mcpServers)))) return { client, kind: "file", where: path, show, state: "unreadable" };
    if (obj.mcpServers && Object.prototype.hasOwnProperty.call(obj.mcpServers, SERVER_NAME)) return { client, kind: "file", where: path, show, state: same(obj.mcpServers[SERVER_NAME], entry) ? "same" : "conflict" };
    return { client, kind: "file", where: path, show, state: "add", apply: () => setJsonEntry(path, "mcpServers", entry) };
  }
  if (client === "claude-code") {
    const cmd = claudeCodeLine(version, own, platform);
    if (run("claude", ["--version"]).missing) {
      // No claude command (the desktop app puts none on the PATH): the
      // user-level entry in ~/.claude.json, when Claude has made that file.
      if (!existsSync(p.claudeJson)) return { client, kind: "command", where: "the claude command", show: cmd, state: "missing" };
      const path = p.claudeJson;
      const entry = claudeJsonEntry(version, platform, own);
      const show = JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2);
      const obj = readJsonObject(path);
      if (obj == null || (obj.mcpServers != null && (typeof obj.mcpServers !== "object" || Array.isArray(obj.mcpServers)))) return { client, kind: "file", where: path, show, state: "unreadable" };
      if (obj.mcpServers && Object.prototype.hasOwnProperty.call(obj.mcpServers, SERVER_NAME)) {
        const got = obj.mcpServers[SERVER_NAME];
        return { client, kind: "file", where: path, show, state: got && got.command === entry.command && same(got.args, entry.args) && Object.entries(own).every(([k, v]) => got.env?.[k] === v) ? "same" : "conflict", upgrade: true };
      }
      return { client, kind: "file", where: path, show, state: "add", apply: () => setJsonEntry(path, "mcpServers", entry) };
    }
    const got = run("claude", ["mcp", "get", SERVER_NAME]);
    if (got.status === 0) {
      const state = got.stdout.includes(`agent402-mcp@${version}`) && Object.entries(own).every(([k, v]) => got.stdout.includes(k) && got.stdout.includes(v)) ? "same" : "conflict";
      return { client, kind: "command", where: "Claude Code (user scope)", show: cmd, state, upgrade: true };
    }
    return { client, kind: "command", where: "Claude Code (user scope)", show: cmd, state: "add", apply: () => {
      const r = run("claude", claudeCodeArgs(version, own));
      if (r.status !== 0) throw new Error(`claude mcp add exited ${r.status ?? "without a status"}`);
    } };
  }
  if (client === "codex") {
    const path = p.codex;
    const text = readText(path);
    const block = codexBlock(version, own);
    const existing = text == null ? null : codexTable(text);
    if (existing != null) return { client, kind: "file", where: path, show: block.trimEnd(), state: existing === block ? "same" : "conflict" };
    // Read again at the write, so a change made to the file since is kept.
    return { client, kind: "file", where: path, show: block.trimEnd(), state: "add", apply: () => {
      const now = readText(path);
      if (now != null && codexTable(now) != null) throw new Error(`an "${SERVER_NAME}" table was added to ${path} since it was read`);
      const next = now == null || !now.trim() ? block : `${now}${now.endsWith("\n") ? "" : "\n"}\n${block}`;
      return writeConfig(path, next, now != null);
    } };
  }
  if (client === "grok-build" || client === "opencode") {
    const isGrokBuild = client === "grok-build";
    let path = isGrokBuild ? p.cursor : p.opencode;
    // OpenCode also reads opencode.jsonc; one with comments is never rewritten.
    if (!isGrokBuild && !existsSync(path) && existsSync(p.opencodeJsonc)) path = p.opencodeJsonc;
    const key = isGrokBuild ? "mcpServers" : "mcp";
    const entry = isGrokBuild ? cursorEntry(version, own) : opencodeEntry(version, own);
    const show = JSON.stringify({ [key]: { [SERVER_NAME]: entry } }, null, 2);
    const obj = readJsonObject(path);
    if (obj == null || (obj[key] != null && (typeof obj[key] !== "object" || Array.isArray(obj[key])))) return { client, kind: "file", where: path, show, state: "unreadable" };
    if (obj[key] && Object.prototype.hasOwnProperty.call(obj[key], SERVER_NAME)) return { client, kind: "file", where: path, show, state: same(obj[key][SERVER_NAME], entry) ? "same" : "conflict" };
    return { client, kind: "file", where: path, show, state: "add", apply: () => setJsonEntry(path, key, entry, { base: isGrokBuild ? {} : { $schema: "https://opencode.ai/config.json" } }) };
  }
  throw new Error(`unknown client ${client}`);
}

/** The one backup this command keeps of a file it edits: beside it, under
 *  one name, replaced by each later edit, so copies that may hold a wallet
 *  key never pile up. */
export const backupPathOf = (path) => `${path}.agent402-backup-last`;
/** A copy of `path` beside it (backupPathOf), replacing the previous one,
 *  with the file's own mode; returns its path. */
export function backupFile(path) {
  const dest = backupPathOf(path);
  let mode = 0o600;
  try { mode = statSync(path).mode & 0o777; } catch { /* the copy is private */ }
  writeFileStaged(dest, readPlainFile(path), { mode });
  return dest;
}

/** Write `text` to `path` through a temp file and a rename; a file that was
 *  there is backed up first. A `path` that is a symbolic link (a dotfile
 *  manager's) is written through: the temp file goes beside the file it
 *  names and replaces that file, so the link stays a link. */
function writeConfig(path, text, existed) {
  let target = path;
  try { if (lstatSync(path).isSymbolicLink()) target = realpathSync(path); } catch { target = path; }
  let backup = null;
  let mode = 0o600;
  if (existed) { backup = backupFile(target); try { mode = statSync(target).mode & 0o777; } catch { /* keep 0600 */ } }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileStaged(target, text, { mode });
  return backup;
}

/**
 * Set `key`.agent402 to `entry` in the JSON file at `path` as it is NOW. The
 * file is read again just before the write, so whatever another program wrote
 * to it since it was planned (Claude Code rewrites ~/.claude.json while it
 * runs) is kept: only our one entry is set. `expect(entryNow)` false refuses,
 * with nothing written, when our own entry changed in the meantime. Atomic,
 * with a backup of the file it replaces.
 */
function setJsonEntry(path, key, entry, { expect = (cur) => cur === undefined, base = {} } = {}) {
  const had = existsSync(path);
  const obj = readJsonObject(path);
  if (obj == null || (obj[key] != null && (typeof obj[key] !== "object" || Array.isArray(obj[key])))) throw new Error(`${path} changed and is no longer plain JSON this command can edit`);
  const now = obj[key] && Object.prototype.hasOwnProperty.call(obj[key], SERVER_NAME) ? obj[key][SERVER_NAME] : undefined;
  if (!expect(now)) throw new Error(`the "${SERVER_NAME}" entry in ${path} changed since it was read`);
  const next = { ...(had ? {} : base), ...obj, [key]: { ...(obj[key] || {}), [SERVER_NAME]: entry } };
  return writeConfig(path, `${JSON.stringify(next, null, 2)}\n`, had);
}

// --- the proof call ---------------------------------------------------------

/**
 * One free proof-of-work call through this package's own server: no wallet,
 * no credits key and no key store, so nothing can be paid. Resolves
 * { ok: true } or { ok: false, reason }.
 */
export async function proofCall({ env = process.env, timeoutMs = 90_000 } = {}) {
  const childEnv = { ...env, AGENT_KEY: "", SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_KEY_STORE: "off" };
  const s = openStdioSession(process.execPath, [join(HERE, "index.js")], { env: childEnv, timeoutMs, clientVersion: VERSION });
  try {
    await s.initialize();
    const r = await s.callTool("catalog.call", { slug: PROOF_SLUG, params: { text: PROOF_TEXT, algo: "sha256" } });
    const text = resultText(r);
    const want = createHash("sha256").update(PROOF_TEXT).digest("hex");
    if (!r?.isError && text.toLowerCase().includes(want)) return { ok: true };
    return { ok: false, reason: (text.split("\n").find((l) => l.trim()) || "the call returned no answer").slice(0, 240) };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e).slice(0, 240) };
  } finally { s.close(); }
}

// --- prompts ----------------------------------------------------------------

/** One visible line from `input`, or null at its end. Text after the line
 *  (answers typed ahead) is kept for the next read. */
const leftover = new WeakMap();
export function readLine(input) {
  return new Promise((resolve) => {
    let buf = leftover.get(input) || "";
    const take = () => {
      const i = buf.search(/\r\n|\r|\n/);
      if (i < 0) return buf.length > 256 ? (leftover.set(input, ""), buf.slice(0, 256)) : undefined;
      const line = buf.slice(0, i);
      leftover.set(input, buf.slice(i + (buf.startsWith("\r\n", i) ? 2 : 1)));
      return line;
    };
    const first = take();
    if (first !== undefined) return resolve(first);
    const done = (v) => { input.removeListener("data", onData); input.removeListener("end", onEnd); input.pause(); resolve(v); };
    const onData = (chunk) => { buf += String(chunk); const v = take(); if (v !== undefined) done(v); };
    const onEnd = () => { leftover.set(input, ""); done(buf.length ? buf : null); };
    input.setEncoding?.("utf8");
    input.on("data", onData); input.once("end", onEnd);
    input.resume();
  });
}

// --- the command ------------------------------------------------------------

/**
 * Run `init`. Returns the process exit code.
 * @param {{argv?: string[], input?: NodeJS.ReadStream, output?: NodeJS.WriteStream, env?: object, home?: string, run?: Function, platform?: string, proof?: Function, generate?: Function}} o
 */
export async function runInit({ argv = [], input = process.stdin, output = process.stdout, env = process.env, home = homedir(), run = runCommand, platform = process.platform, proof = proofCall, generate } = {}) {
  const say = (s = "") => output.write(`${s}\n`);
  const parsed = parseInitArgs(argv);
  if (!parsed.ok) { say(parsed.error); say(INIT_USAGE); return 1; }
  const o = parsed.opts;
  if (o.help) { say(INIT_USAGE); return 0; }
  const interactive = !!input.isTTY && !o.yes;
  const ask = async (q) => { if (o.yes) return true; if (!interactive) return false; output.write(`${q} [y/N] `); const a = await readLine(input); return /^\s*y(es)?\s*$/i.test(a || ""); };
  let failed = false;

  say(`Agent402 setup (agent402-mcp ${VERSION}).`);
  say("");

  // 1) Wallet.
  let wantWallet = o.wallet;
  // A key already stored here is named in place of the question: there is
  // nothing to make, and the server uses it.
  let existingAddress = wantWallet ? null : storedWalletAddress({ env, run, platform });
  if (wantWallet == null && !existingAddress) {
    if (interactive) wantWallet = await ask("Make a new spending wallet on this computer for paid tools? Without one, the free proof-of-work tools still run.");
    else wantWallet = false;
  }
  let address = null;
  if (wantWallet) {
    const w = makeWallet({ env, run, platform, ...(generate ? { generate } : {}) });
    for (const n of w.notes) say(n);
    if (w.made) {
      address = w.address;
      say(`New wallet made on this computer: ${address}`);
      say(`The key is stored in ${w.where} and is never shown.`);
      if (w.warning) say(`Warning: ${w.warning}.`);
    } else if (w.reason === "exists") {
      // Shown for reference, never as a funding address: this run did not make it.
      existingAddress = w.address;
      say(`A wallet key is already stored (wallet ${w.address}). It was kept as it is: a new key would replace it, and the funds in that wallet would be out of reach.`);
    } else if (w.reason === "untrusted") {
      say(untrustedKeyText(w.detail));
      failed = true;
    } else if (w.reason === "off") {
      say("AGENT402_KEY_STORE=off turns every key store off, so no wallet was made. Unset it and run init --wallet again.");
      failed = true;
    } else {
      say(`Could not store a new key: ${w.detail}. No wallet was made.`);
      failed = true;
    }
  } else if (existingAddress) {
    say(`Wallet: one is already stored on this computer (${existingAddress}). It was kept as it is.`);
  } else {
    say("Wallet: skipped. The free proof-of-work tools run without one.");
  }
  say("");

  // 2) Clients.
  const targets = o.clients || detectClients({ home, env, run, platform });
  if (!targets.length) {
    const own = entrySettings(env);
    say(`No MCP client was found here. Pick one with --clients=${CLIENTS.join(",")}, or add this by hand:`);
    say(`  Claude Code: ${claudeCodeLine(VERSION, own, platform)}`);
    say(`  Claude Desktop (${clientPaths({ home, env, platform }).claudeDesktop}): ${JSON.stringify({ mcpServers: { [SERVER_NAME]: claudeDesktopEntry(VERSION, platform, own) } })}`);
    say(`  Codex (~/.codex/config.toml):\n${codexBlock(VERSION, own).trimEnd().split("\n").map((l) => `    ${l}`).join("\n")}`);
    say(`  Grok Build, formerly Cursor (~/.cursor/mcp.json): ${JSON.stringify({ mcpServers: { [SERVER_NAME]: cursorEntry(VERSION, own) } })}`);
    say(`  OpenCode (~/.config/opencode/opencode.json): ${JSON.stringify({ mcp: { [SERVER_NAME]: opencodeEntry(VERSION, own) } })}`);
  }
  let pendingWrites = 0;
  let written = 0;
  let byHand = targets.length ? 0 : 1; // an entry printed for the person to add
  for (const c of targets) {
    const name = CLIENT_NAMES[c];
    let plan;
    try { plan = planClient(c, { home, env, run, platform }); } catch (e) { say(`${name}: could not read its config (${e?.code || e?.message}); nothing was changed.`); failed = true; continue; }
    const block = plan.show.split("\n").map((l) => `    ${l}`).join("\n");
    if (plan.state === "same") { say(`${name}: already set in ${plan.where}; nothing to change.`); continue; }
    if (plan.state === "missing") { say(`${name}: the claude command was not found. Once it is installed, run:\n    ${plan.show}`); byHand++; continue; }
    if (plan.state === "conflict") { say(`${name}: ${plan.where} already has an "${SERVER_NAME}" entry that differs from this one. It was left as it is; to use this setup, replace it with:\n${block}${plan.upgrade ? `\n  or move it to this version, keeping its settings: ${pasteCommand("upgrade", { env, platform })}` : ""}`); byHand++; continue; }
    if (plan.state === "unreadable") { say(`${name}: ${plan.where} is not plain JSON this setup can edit safely (comments, or an unexpected shape). It was left as it is; add this yourself:\n${block}`); byHand++; continue; }
    say(plan.kind === "command" ? `${name}: will run\n${block}` : `${name}: will add to ${plan.where}${existsSync(plan.where) ? " (a backup is made first; every other setting is kept)" : " (a new file)"}:\n${block}`);
    if (!(await ask(`Make this change for ${name}?`))) {
      say(interactive ? `${name}: skipped.` : `${name}: not changed (no terminal to ask; run again with --yes to make it).`);
      if (!interactive) pendingWrites++;
      continue;
    }
    try {
      const backup = plan.apply();
      written++;
      say(`${name}: done.${backup ? ` Backup: ${backup}` : ""}`);
    } catch (e) { say(`${name}: the change failed (${String(e?.message || e).slice(0, 160)}).`); failed = true; }
  }
  say("");

  // 3) Proof.
  if (o.check) {
    say("Checking the setup with one free proof-of-work call through the server (no wallet, nothing paid)...");
    const r = await proof({ env });
    if (r.ok) say(`Check passed: ${PROOF_SLUG} answered through agent402-mcp ${VERSION}.`);
    else { say(`Check failed: ${r.reason}`); failed = true; }
    say("");
  }

  // 4) Next steps.
  if (address) {
    say(`To use paid tools, send a small balance of USDC on the Base network to ${address}.`);
    say("A Base payment needs no ETH: you sign an authorization and the facilitator pays the network fee. Keep only what you mean to spend there; it is a spending wallet, not savings.");
    say("The per-call cap the package sets by default stays on (AGENT402_MAX_PER_CALL).");
    say(EMPTY_WALLET_LINE);
    say(FUNDING_OUTSIDE);
    say(DAY_CAP_HOW);
  } else if (existingAddress) {
    say(`This run did not make the stored wallet, so it gives no funding address. The server uses that wallet (${existingAddress}) whenever AGENT_KEY is not set; fund it only if it is a wallet you set up yourself.`);
  } else {
    say(`Paid tools are paid per call, by card or from a wallet. By card, with no wallet: get prepaid credits at ${serverUrl(env)}/credits (where packs are on sale), then run ${pasteCommand("login", { env, platform })} (it stores the key for you), or set AGENT402_CREDITS_KEY. From a wallet: ${pasteCommand("init --wallet", { env, platform })} makes one later.`);
  }
  if (pendingWrites) say(`${pendingWrites} change(s) were shown and not made. Run again with --yes to make them.`);
  if (written || address) say("Restart your MCP client to load the server.");
  else if (byHand || pendingWrites) say("Nothing was changed. Restart your MCP client once the entry is added.");
  else say("Nothing was changed, so there is nothing to restart.");
  return failed ? 1 : 0;
}

/** What the same wallet can do with other x402 sellers, printed with the funding step. */
export const FUNDING_OUTSIDE = "The same wallet can pay other x402 sellers through the pay.fetch tool, directly from this computer. It asks you first unless the seller is known and the price is under the auto-pay threshold (AGENT402_OUTSIDE_AUTO_USD), and outside payments have their own caps, on by default, per call, per day and per seller per day (AGENT402_OUTSIDE_MAX_PER_CALL, AGENT402_OUTSIDE_MAX_PER_DAY, AGENT402_OUTSIDE_MAX_PER_SELLER_DAY). You pay those sellers directly; Agent402 is not a party to those sales.";

// --- upgrade ----------------------------------------------------------------

export const UPGRADE_USAGE = `Usage: npx -y agent402-mcp@${VERSION} upgrade [options]

Moves the agent402 entry in ~/.claude.json (Claude Code's user-level file,
including Claude Code in the desktop app) to agent402-mcp ${VERSION}.
Claude Desktop's chat reads claude_desktop_config.json, which this never edits. Its other settings,
the wallet key and spend caps in its env among them, are kept and never shown.
Run with AGENT402_CONFIG_DIR or AGENT402_KEY_STORE set, it adds what is set to an entry that has
neither setting and no wallet key, so the server looks for the key in the same place.

  --yes, -y      make the change shown without asking
  --no-warm      skip running the new version once (it downloads it ahead of the first launch)
  --help, -h     print this and change nothing`;

const PACKAGE_ARG = /^agent402-mcp(?:@[^\s]+)?$/;
const launcherName = (c) => String(c ?? "").split(/[\\/]/).pop().toLowerCase().replace(/\.(cmd|exe|bat)$/, "");

/**
 * `entry` (an existing mcpServers.agent402) pinned to `version`: { entry } or
 * { why }. Only an entry that runs this package through npx (directly, or
 * through `cmd /c npx` on Windows) is changed; on Windows a bare npx is
 * wrapped in `cmd /c`. Every other key, env included, is kept as it is.
 */
export function repinClaudeEntry(entry, { version = VERSION, platform = process.platform } = {}) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { why: "it is not an object" };
  if (typeof entry.command !== "string" || !Array.isArray(entry.args) || !entry.args.every((a) => typeof a === "string")) return { why: "it does not run a command (a hosted or remote entry)" };
  let npxRest;
  const cmd = launcherName(entry.command);
  if (cmd === "npx") npxRest = entry.args;
  else if (cmd === "cmd" && entry.args.length >= 2 && entry.args[0].toLowerCase() === "/c" && launcherName(entry.args[1]) === "npx") npxRest = entry.args.slice(2);
  else return { why: `it runs ${entry.command.slice(0, 60)}, not npx` };
  const at = npxRest.findIndex((a) => PACKAGE_ARG.test(a));
  if (at < 0) return { why: "its npx arguments name no agent402-mcp package" };
  const rest = [...npxRest];
  rest[at] = `agent402-mcp@${version}`;
  if (!rest.slice(0, at).some((a) => a === "-y" || a === "--yes")) rest.splice(at, 0, "-y");
  const win = platform === "win32";
  const command = win ? (cmd === "cmd" ? entry.command : "cmd") : entry.command;
  const args = win ? ["/c", cmd === "cmd" ? entry.args[1] : "npx", ...rest] : rest;
  if (!win && cmd === "cmd") return { entry: { ...entry, args: [entry.args[0], entry.args[1], ...rest] } };
  return { entry: { ...entry, command, args } };
}

/**
 * Run `upgrade`. Returns the process exit code.
 * @param {{argv?: string[], input?: NodeJS.ReadStream, output?: NodeJS.WriteStream, env?: object, home?: string, run?: Function, platform?: string, version?: string}} o
 */
export async function runUpgrade({ argv = [], input = process.stdin, output = process.stdout, env = process.env, home = homedir(), run = runCommand, platform = process.platform, version = VERSION } = {}) {
  const say = (s = "") => output.write(`${s}\n`);
  const o = { yes: false, warm: true, help: false };
  for (const a of argv) {
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--yes" || a === "-y") o.yes = true;
    else if (a === "--no-warm") o.warm = false;
    else { say(`unknown option ${String(a).slice(0, 40)}`); say(UPGRADE_USAGE); return 1; }
  }
  if (o.help) { say(UPGRADE_USAGE); return 0; }
  const interactive = !!input.isTTY && !o.yes;
  const path = clientPaths({ home, env }).claudeJson;
  say(`Agent402 upgrade (agent402-mcp ${version}).`);
  if (!existsSync(path)) { say(`No Claude config was found at ${path}. Set the server up with: npx -y agent402-mcp@${version} init`); return 1; }
  const obj = readJsonObject(path);
  if (obj == null) { say(`${path} is not plain JSON this command can edit safely. It was left as it is.`); return 1; }
  const servers = obj.mcpServers;
  const current = servers && typeof servers === "object" && !Array.isArray(servers) && Object.prototype.hasOwnProperty.call(servers, SERVER_NAME) ? servers[SERVER_NAME] : undefined;
  if (current === undefined) { say(`${path} has no user-level "${SERVER_NAME}" entry. Set the server up with: npx -y agent402-mcp@${version} init`); return 1; }
  const r = repinClaudeEntry(current, { version, platform });
  // Where the keys are kept, when this run names a place of its own and the
  // entry names none and holds no wallet key itself: without it the server
  // reads the default place. What the entry already says is never changed.
  const has = (k) => String(current.env?.[k] ?? "").trim() !== "";
  const place = storeSettings(env);
  const add = !r.entry || ["AGENT_KEY", ...WALLET_KEY_ALIASES, "AGENT402_CONFIG_DIR", "AGENT402_KEY_STORE"].some(has) ? {} : place;
  const adds = Object.entries(add).map(([k, v]) => `${k}=${v}`);
  if (adds.length) r.entry = { ...r.entry, env: { ...(r.entry.env && typeof r.entry.env === "object" ? r.entry.env : {}), ...add } };
  if (!r.entry) { say(`The "${SERVER_NAME}" entry in ${path} was left as it is: ${r.why}.`); return 1; }
  // A project (local scope) entry of the same name wins in its project; it is never changed here.
  const shadows = obj.projects && typeof obj.projects === "object" ? Object.values(obj.projects).filter((pr) => pr && typeof pr === "object" && pr.mcpServers && typeof pr.mcpServers === "object" && Object.prototype.hasOwnProperty.call(pr.mcpServers, SERVER_NAME)).length : 0;
  const line = (e) => [e.command, ...e.args].join(" ");
  const kept = current.env && typeof current.env === "object" ? Object.keys(current.env) : [];
  const moved = line(current) !== line(r.entry);
  const changed = moved || adds.length > 0;
  if (changed) {
    say(`Claude (${path}, user level) will change:`);
    if (moved) { say(`    from: ${line(current)}`); say(`    to:   ${line(r.entry)}`); }
    if (adds.length) say(`    add to its env: ${adds.join(", ")}`);
    say(kept.length ? `Kept as they are (values not shown): ${kept.join(", ")}.` : adds.length ? "Nothing else changes." : "Its env is empty; nothing else changes.");
  } else say(`Claude (${path}, user level) already runs agent402-mcp@${version}; nothing to change.`);
  let failed = false;
  if (o.warm) {
    // The first launch after an upgrade would download the new version while
    // the client waits on it; one run here puts it in the npx cache first.
    const [cmd, args] = npxCommand(version, ["--version"], platform);
    say(`Downloading agent402-mcp@${version} ahead of the first launch (${[cmd, ...args].join(" ")})...`);
    const w = run(cmd, args, { timeoutMs: 180_000 });
    if (w.status === 0 && String(w.stdout).trim() === version) say(`Ready: agent402-mcp ${version} is in the npx cache.`);
    else { say(`That run did not finish (${w.missing ? "npx was not found" : `exit ${w.status ?? "none"}`}). Run it yourself before restarting the app: ${[cmd, ...args].join(" ")}`); failed = true; }
  }
  if (changed) {
    const yes = o.yes || (interactive && (output.write("Make this change? [y/N] "), /^\s*y(es)?\s*$/i.test((await readLine(input)) || "")));
    if (!yes) {
      say(interactive ? "Not changed." : "Not changed (no terminal to ask; run again with --yes to make it).");
      return 1;
    }
    try {
      // Read again now, after the warm-up and the question: Claude Code may
      // have written the file meanwhile, and only our entry is ours to set.
      const backup = setJsonEntry(path, "mcpServers", r.entry, { expect: (now) => same(now, current) });
      say(`Done.${backup ? ` Backup: ${backup}` : ""}`);
    } catch (e) { say(`The change failed (${String(e?.code || e?.message || e).slice(0, 160)}); ${path} was left as it is.`); return 1; }
  }
  if (shadows) say(`${shadows} project entr${shadows === 1 ? "y" : "ies"} named "${SERVER_NAME}" in ${path} ${shadows === 1 ? "was" : "were"} left as ${shadows === 1 ? "it is; it takes" : "they are; each takes"} precedence in its project.`);
  if (changed) say("Quit and restart Claude Code (or the desktop app it runs in) to load it.");
  return failed ? 1 : 0;
}
