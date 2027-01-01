// `npx agent402-mcp init` offline: a temp HOME per case, a stub `claude`
// command, a stub proof call (mcp/test.js makes the real one against its own
// API instance) and the file key store in a temp folder. Nothing is written
// to a real keychain, a real client config or the network.
//
//   node mcp/test-init.js   (also run by mcp/test.js)
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { privateKeyToAccount } from "viem/accounts";
import { ownServerUrl, claudeDesktopEntry as desktopEntry, runInit, runUpgrade, repinClaudeEntry, claudeJsonEntry, parseInitArgs, VERSION, codexBlock, cursorEntry, opencodeEntry, claudeCodeArgs } from "./init.js";
import { pasteCommand, entrySettings } from "./settings.js";
import { configSnippets } from "./setup.js";

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };
const POSIX = process.platform !== "win32";
const HEX = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
const ADDRESS = privateKeyToAccount(`0x${HEX}`).address;
const PIN = `agent402-mcp@${VERSION}`;

const home = () => mkdtempSync(join(tmpdir(), "a402-init-"));
const sink = () => { const s = new PassThrough(); s.text = ""; s.on("data", (d) => { s.text += d; }); return s; };
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const backups = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.includes(".agent402-backup-")) : []);
const envFor = (h, extra = {}) => ({ PATH: process.env.PATH, HOME: h, AGENT402_KEY_STORE: "file", AGENT402_CONFIG_DIR: join(h, "cfg"), ...extra });

// What every entry of a run with envFor carries: where that run keeps its key.
const ownOf = (h) => ({ AGENT402_CONFIG_DIR: join(h, "cfg"), AGENT402_KEY_STORE: "file" });

// A stub runner: `claude` present (or not), `mcp get` answers from what `mcp add` recorded.
function stubRun({ claude = true, opencode = false } = {}) {
  const calls = [];
  let added = null;
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "claude") {
      if (!claude) return { status: null, stdout: "", missing: true };
      if (args[0] === "--version") return { status: 0, stdout: "2.0.0 (Claude Code)\n", missing: false };
      if (args[0] === "mcp" && args[1] === "get") return added ? { status: 0, stdout: `agent402:\n  Command: npx\n  Args: ${added.slice(-2).join(" ")}\n  Environment:\n${added.filter((_, i) => added[i - 1] === "-e").map((e) => `    ${e}\n`).join("")}`, missing: false } : { status: 1, stdout: "", missing: false };
      if (args[0] === "mcp" && args[1] === "add") { added = args; return { status: 0, stdout: "", missing: false }; }
    }
    if (cmd === "opencode") return opencode ? { status: 0, stdout: "1.0.0\n", missing: false } : { status: null, stdout: "", missing: true };
    return { status: null, stdout: "", missing: true };
  };
  return { run, calls, addCalls: () => calls.filter((c) => c[0] === "claude" && c[1] === "mcp" && c[2] === "add") };
}
const okProof = () => { const f = async () => { f.n++; return { ok: true }; }; f.n = 0; return f; };
const init = (h, argv, { run = stubRun().run, proof = okProof(), input, env = envFor(h), generate } = {}) => {
  const output = sink();
  const inp = input || Object.assign(new PassThrough(), { isTTY: false });
  return runInit({ argv, input: inp, output, env, home: h, run, platform: "linux", proof, ...(generate ? { generate } : {}) }).then((code) => ({ code, out: output.text }));
};
const noKeyText = (out, key) => !out.includes(key) && !out.includes(key.replace(/^0x/, "")) && !/[0-9a-fA-F]{64}/.test(out);

// 1) Arguments.
{
  ok(parseInitArgs(["--bogus"]).ok === false, "an unknown option is refused");
  ok(parseInitArgs(["--clients=codex,vim"]).ok === false, "an unknown client is refused");
  const p = parseInitArgs(["--clients=Codex,grok-build,codex", "--yes", "--no-wallet", "--no-check"]);
  ok(p.ok && p.opts.clients.join(",") === "codex,grok-build" && p.opts.yes && p.opts.wallet === false && !p.opts.check, "options parse (clients deduplicated, case-blind)");
  const alias = parseInitArgs(["--clients=Cursor,grok-build"]);
  ok(alias.ok && alias.opts.clients.join(",") === "grok-build", "cursor, the former name, still names Grok Build (deduplicated with it)");
  const h = home();
  const r = await init(h, ["--help", "--wallet", "--yes", "--clients=codex"]);
  ok(r.code === 0 && r.out.includes("Usage:") && !existsSync(join(h, ".codex")) && !existsSync(join(h, "cfg")), "--help prints the usage and changes nothing");
  const cli = spawnSync(process.execPath, [join(HERE, "index.js"), "init", "--help"], { env: envFor(h), encoding: "utf8", timeout: 30_000 });
  ok(cli.status === 0 && cli.stdout.includes("init [options]") && !existsSync(join(h, ".codex")), "the CLI dispatches `init` (--help) before the server starts");
  const bad = spawnSync(process.execPath, [join(HERE, "index.js"), "init", "--nope"], { env: envFor(h), encoding: "utf8", timeout: 30_000 });
  ok(bad.status === 1 && bad.stdout.includes("unknown option"), "the CLI refuses an unknown init option with exit 1");
}

// 1b) init run against a self-hosted server writes that server's address.
{
  const own = "https://tools.example.org";
  ok(ownServerUrl({ AGENT402_URL: `${own}/` }) === own && [undefined, "", "https://agent402.tools/", "javascript:1", "https://u:p@tools.example.org"].every((v) => ownServerUrl({ AGENT402_URL: v }) === ""), "only an address of one's own, with no sign-in in it, is written");
  const h = home(), s = stubRun();
  const args = ["--yes", "--clients=claude-code,claude-desktop,codex,grok-build,opencode"];
  const r = await init(h, args, { run: s.run, proof: okProof(), env: { ...envFor(h), AGENT402_URL: own } });
  ok(r.code === 0 && s.addCalls()[0].join(" ").includes(`-e AGENT402_URL=${own} -e AGENT402_CONFIG_DIR=${join(h, "cfg")} -e AGENT402_KEY_STORE=file -- npx`), `Claude Code's command names it (${JSON.stringify(s.addCalls()[0])})`);
  ok(readFileSync(join(h, ".codex", "config.toml"), "utf8").includes(`env = { AGENT402_URL = "${own}", AGENT402_CONFIG_DIR = "${join(h, "cfg")}", AGENT402_KEY_STORE = "file" }`), "Codex's table names it");
  ok(readJson(join(h, ".cursor", "mcp.json")).mcpServers.agent402.env.AGENT402_URL === own && readJson(join(h, ".config", "opencode", "opencode.json")).mcp.agent402.environment.AGENT402_URL === own, "Grok Build's and OpenCode's files name it, each under the key it reads");
  ok(r.out.includes(`${own}/credits`) && r.out.includes(`AGENT402_URL=${own} AGENT402_CONFIG_DIR=${join(h, "cfg")} AGENT402_KEY_STORE=file npx -y agent402-mcp@`) && !/agent402\.tools/.test(r.out), "the closing lines name that server, in a command that reaches it when pasted");
  const V = "1.2.3";
  ok(pasteCommand("login", { env: {}, version: V }) === `npx -y agent402-mcp@${V} login` && pasteCommand("login", { env: { AGENT402_URL: `${own}/a$(x)'` }, version: V, platform: "linux" }) === `AGENT402_URL='${own}/a$(x)%27' npx -y agent402-mcp@${V} login`, "with the default server the command is plain, and an odd address is quoted");
  ok(pasteCommand("login", { env: { AGENT402_URL: own }, version: V, platform: "win32" }) === `cmd /c "set AGENT402_URL=${own}&& npx -y agent402-mcp@${V} login"`, "Windows gets a form its shells take");
  ok(pasteCommand("login", { env: { AGENT402_CONFIG_DIR: "/a b/it's", AGENT402_KEY_STORE: "File" }, version: V, platform: "linux" }) === `AGENT402_CONFIG_DIR='/a b/it'\\''s' AGENT402_KEY_STORE=file npx -y agent402-mcp@${V} login`, "a pasted command stores the key where this run does, its folder quoted");
  ok(!JSON.stringify([cursorEntry(), opencodeEntry(), claudeCodeArgs(), codexBlock()]).includes("AGENT402_URL"), "control: without one, no entry carries an address");
}

// 2) A fresh machine, every client, a new wallet, --yes.
{
  const h = home();
  const s = stubRun();
  const proof = okProof();
  const r = await init(h, ["--wallet", "--yes", "--clients=claude-code,codex,grok-build,opencode"], { run: s.run, proof });
  ok(r.code === 0, `a full init exits 0 (${r.code}): ${r.out.slice(-400)}`);
  const keyFile = join(h, "cfg", "wallet-key");
  ok(existsSync(keyFile), "the new key is stored in the key store");
  if (POSIX) ok((statSync(keyFile).mode & 0o777) === 0o600, "the key file is mode 0600");
  const key = readFileSync(keyFile, "utf8").trim();
  const addr = privateKeyToAccount(key).address;
  ok(r.out.includes(addr), "the wallet address is printed");
  ok(noKeyText(r.out, key), "no key material is printed");
  ok(/send a small balance of USDC on the Base network/.test(r.out) && !/\$\s?\d/.test(r.out), "funding is explained with no dollar figure");
  const adds = s.addCalls();
  ok(adds.length === 1 && adds[0].slice(1).join(" ") === claudeCodeArgs(VERSION, ownOf(h)).join(" "), `Claude Code gets one \`claude mcp add\` pinned to ${PIN} (${JSON.stringify(adds)})`);
  ok(r.out.includes(`claude ${claudeCodeArgs(VERSION, ownOf(h)).join(" ")}`), "the exact Claude Code command is shown");
  const codex = readFileSync(join(h, ".codex", "config.toml"), "utf8");
  ok(codex === codexBlock(VERSION, ownOf(h)), `Codex config.toml holds exactly the agent402 table:\n${codex}`);
  ok(JSON.stringify(readJson(join(h, ".cursor", "mcp.json"))) === JSON.stringify({ mcpServers: { agent402: cursorEntry(VERSION, ownOf(h)) } }), "Grok Build's mcp.json holds the pinned entry");
  const oc = readJson(join(h, ".config", "opencode", "opencode.json"));
  ok(oc.$schema === "https://opencode.ai/config.json" && JSON.stringify(oc.mcp) === JSON.stringify({ agent402: opencodeEntry(VERSION, ownOf(h)) }) && oc.mcp.agent402.type === "local" && oc.mcp.agent402.command.join(" ") === `npx -y ${PIN}`, "OpenCode opencode.json holds a local entry running the pinned package");
  ok(proof.n === 1 && /Check passed/.test(r.out), "the proof call runs once and its pass is reported");
  ok(!/AGENT402_MAX_PER_CALL=|AGENT402_BUDGET=/.test(codex + readFileSync(join(h, ".cursor", "mcp.json"), "utf8")), "no spend cap is written into a client config");

  // 3) Again: idempotent.
  const before = { codex, cursor: readFileSync(join(h, ".cursor", "mcp.json"), "utf8"), oc: readFileSync(join(h, ".config", "opencode", "opencode.json"), "utf8"), key };
  const r2 = await init(h, ["--wallet", "--yes", "--clients=claude-code,codex,cursor,opencode"], { run: s.run });
  ok(r2.code === 0 && (r2.out.match(/already set/g) || []).length === 4, `a second run finds every client already set:\n${r2.out}`);
  ok(readFileSync(join(h, ".codex", "config.toml"), "utf8") === before.codex && readFileSync(join(h, ".cursor", "mcp.json"), "utf8") === before.cursor && readFileSync(join(h, ".config", "opencode", "opencode.json"), "utf8") === before.oc, "a second run leaves every file byte for byte");
  ok(s.addCalls().length === 1, "a second run runs no second `claude mcp add`");
  ok(backups(join(h, ".cursor")).length === 0 && backups(join(h, ".codex")).length === 0, "nothing to change makes no backup");
  ok(readFileSync(keyFile, "utf8").trim() === before.key && r2.out.includes(addr) && /already stored/.test(r2.out) && noKeyText(r2.out, key), "a second --wallet keeps the stored key and shows only its address");
}

// 4) Existing files: kept, backed up, appended.
{
  const h = home();
  mkdirSync(join(h, ".cursor"), { recursive: true });
  const cursorBefore = '{\n  "mcpServers": { "other": { "url": "https://example.com/mcp" } },\n  "theme": "dark"\n}\n';
  writeFileSync(join(h, ".cursor", "mcp.json"), cursorBefore);
  mkdirSync(join(h, ".codex"), { recursive: true });
  const codexBefore = 'model = "o4"\n\n[mcp_servers.other]\ncommand = "other"\n';
  writeFileSync(join(h, ".codex", "config.toml"), codexBefore);
  const r = await init(h, ["--no-wallet", "--yes", "--clients=codex,grok-build"]);
  ok(r.code === 0, `init over existing files exits 0: ${r.out.slice(-300)}`);
  const cur = readJson(join(h, ".cursor", "mcp.json"));
  ok(cur.theme === "dark" && cur.mcpServers.other.url === "https://example.com/mcp" && JSON.stringify(cur.mcpServers.agent402) === JSON.stringify(cursorEntry(VERSION, ownOf(h))), "Grok Build: other settings and servers are kept, agent402 is added");
  const cb = backups(join(h, ".cursor"));
  ok(cb.length === 1 && readFileSync(join(h, ".cursor", cb[0]), "utf8") === cursorBefore, "Grok Build: the original file is backed up byte for byte");
  const codex = readFileSync(join(h, ".codex", "config.toml"), "utf8");
  ok(codex.startsWith(codexBefore) && codex.endsWith(codexBlock(VERSION, ownOf(h))), "Codex: the table is appended after the existing settings");
  const xb = backups(join(h, ".codex"));
  ok(xb.length === 1 && readFileSync(join(h, ".codex", xb[0]), "utf8") === codexBefore, "Codex: the original file is backed up byte for byte");
  ok(!existsSync(join(h, "cfg", "wallet-key")) && /Wallet: skipped/.test(r.out), "--no-wallet makes no key");
}

// 5) An agent402 entry that differs, a file with comments, a dotted Codex key: left as they are.
{
  const h = home();
  mkdirSync(join(h, ".cursor"), { recursive: true });
  // An older pin, spelled so the repo's pin scan does not read it as an install line.
  const older = ["agent402-mcp", "0.1.0"].join("@");
  const mine = `{"mcpServers":{"agent402":{"command":"npx","args":["-y","${older}"],"env":{"AGENT_KEY":"0x${"ab".repeat(32)}"}}}}`;
  writeFileSync(join(h, ".cursor", "mcp.json"), mine);
  mkdirSync(join(h, ".config", "opencode"), { recursive: true });
  const commented = '{\n  // my settings\n  "theme": "x"\n}\n';
  writeFileSync(join(h, ".config", "opencode", "opencode.json"), commented);
  mkdirSync(join(h, ".codex"), { recursive: true });
  const dotted = 'mcp_servers.agent402.command = "mine"\n';
  writeFileSync(join(h, ".codex", "config.toml"), dotted);
  const r = await init(h, ["--no-wallet", "--yes", "--clients=codex,cursor,opencode"]);
  ok(readFileSync(join(h, ".cursor", "mcp.json"), "utf8") === mine && /already has an "agent402" entry that differs/.test(r.out), "Grok Build: an agent402 entry that differs is never rewritten");
  ok(!r.out.includes("ab".repeat(32)), "a key inside an existing config is never echoed");
  ok(readFileSync(join(h, ".config", "opencode", "opencode.json"), "utf8") === commented && /not plain JSON/.test(r.out), "OpenCode: a file with comments is never rewritten");
  ok(readFileSync(join(h, ".codex", "config.toml"), "utf8") === dotted, "Codex: a dotted agent402 key counts as an entry and is left as it is");
  ok(backups(join(h, ".cursor")).length + backups(join(h, ".codex")).length + backups(join(h, ".config", "opencode")).length === 0, "nothing left as it is gets a backup");
}

// 6) A stored key is never replaced.
{
  const h = home();
  mkdirSync(join(h, "cfg"), { recursive: true, mode: 0o700 });
  writeFileSync(join(h, "cfg", "wallet-key"), `0x${HEX}\n`, { mode: 0o600 });
  const r = await init(h, ["--wallet", "--yes", "--clients=codex"], { generate: () => fail("a new key was generated while one is stored") });
  ok(readFileSync(join(h, "cfg", "wallet-key"), "utf8") === `0x${HEX}\n`, "the stored key file is untouched");
  ok(r.out.includes(ADDRESS) && noKeyText(r.out, HEX) && /kept as it is/.test(r.out), "the stored wallet's address is shown, never its key");
  ok(!/send a small balance of USDC on the Base network to/.test(r.out) && /did not make the stored wallet, so it gives no funding address/.test(r.out), "a key this run did not make is never given as a funding address");
}

// 6b) A key file in a folder or with a mode other users could write is never
// read: no address, no funding line, nothing replaced, exit 1.
if (POSIX) {
  const { chmodSync } = await import("node:fs");
  for (const [label, dirMode, fileMode] of [["a group-writable folder", 0o770, 0o600], ["a world-writable folder", 0o777, 0o600], ["a key file open to others", 0o700, 0o644], ["a group-writable key file", 0o700, 0o620]]) {
    const h = home();
    mkdirSync(join(h, "cfg"), { recursive: true });
    writeFileSync(join(h, "cfg", "wallet-key"), `0x${HEX}\n`);
    chmodSync(join(h, "cfg", "wallet-key"), fileMode);
    chmodSync(join(h, "cfg"), dirMode);
    const r = await init(h, ["--wallet", "--yes", "--clients=codex"], { generate: () => fail("a new key was generated over an untrusted key file") });
    ok(r.code === 1 && !r.out.includes(ADDRESS) && noKeyText(r.out, HEX), `${label}: the planted key's address is never shown (${r.out.split("\n").find((l) => /wallet-key/.test(l)) || r.out.slice(0, 200)})`);
    ok(/was not read and no wallet address is shown/.test(r.out) && !/send a small balance of USDC/.test(r.out), `${label}: init says why and prints no funding line`);
    ok(readFileSync(join(h, "cfg", "wallet-key"), "utf8") === `0x${HEX}\n`, `${label}: the file is left for the person to remove`);
    chmodSync(join(h, "cfg"), 0o700);
  }
  // A link at the key's name is never followed.
  const { symlinkSync } = await import("node:fs");
  const h = home();
  mkdirSync(join(h, "cfg"), { recursive: true, mode: 0o700 });
  const elsewhere = join(home(), "k");
  writeFileSync(elsewhere, `0x${HEX}\n`, { mode: 0o600 });
  symlinkSync(elsewhere, join(h, "cfg", "wallet-key"));
  const r = await init(h, ["--wallet", "--yes", "--clients=codex"], { generate: () => fail("a new key was generated over a linked key file") });
  ok(r.code === 1 && !r.out.includes(ADDRESS) && /is a link/.test(r.out), "a key file that is a link is never read and its address never shown");
  // Another owner, simulated through the check's uid.
  const { keyFileProblem, readStoredKey } = await import("./key-store.js");
  const h2 = home();
  mkdirSync(join(h2, "cfg"), { recursive: true, mode: 0o700 });
  writeFileSync(join(h2, "cfg", "wallet-key"), `0x${HEX}\n`, { mode: 0o600 });
  const me = process.getuid();
  ok(keyFileProblem(join(h2, "cfg"), { uid: me }) === null && readStoredKey({ kind: "file", dir: join(h2, "cfg"), uid: me }) === `0x${HEX}`, "control: this user's private folder and 0600 file are read");
  ok(/other users can write/.test(keyFileProblem(join(h2, "cfg"), { uid: me + 1 }) || "") && readStoredKey({ kind: "file", dir: join(h2, "cfg"), uid: me + 1 }) === null, "a folder owned by another user is refused on read");
  ok(readStoredKey({ kind: "macos", dir: join(h2, "cfg"), uid: me + 1, run: () => ({ status: 44, stdout: "" }) }) === null, "the keychain's file fallback applies the same check");
}

// 7) No terminal and no --yes: shown, not made. A terminal: asked per change.
{
  const h = home();
  mkdirSync(join(h, ".cursor"), { recursive: true });
  const r = await init(h, ["--clients=codex,cursor"]);
  ok(r.code === 0 && !existsSync(join(h, ".codex", "config.toml")) && !existsSync(join(h, ".cursor", "mcp.json")), "without a terminal or --yes nothing is written");
  ok(r.out.includes(codexBlock().split("\n")[0]) && /run again with --yes/i.test(r.out) && !existsSync(join(h, "cfg", "wallet-key")), "the change is shown, the --yes hint given, and no wallet made");
  const h2 = home();
  const input = Object.assign(new PassThrough(), { isTTY: true });
  // Answers typed ahead arrive as one chunk: each prompt reads one line of it.
  input.write("n\ny\r\nn\n");
  const r2 = await init(h2, ["--clients=codex,cursor"], { input });
  ok(!existsSync(join(h2, "cfg", "wallet-key")) && /Make a new spending wallet/.test(r2.out), "a terminal is asked about the wallet, and no means none");
  ok(existsSync(join(h2, ".codex", "config.toml")) && !existsSync(join(h2, ".cursor", "mcp.json")) && /Grok Build \(formerly Cursor\): skipped/.test(r2.out), "a terminal is asked per client: yes writes, no skips");
}

// 8) Detection, a refused key store, a failed proof.
{
  const h = home();
  mkdirSync(join(h, ".cursor"), { recursive: true });
  const r = await init(h, ["--no-wallet", "--yes"], { run: stubRun({ claude: false }).run });
  ok(existsSync(join(h, ".cursor", "mcp.json")) && !existsSync(join(h, ".codex")) && !existsSync(join(h, ".config", "opencode")), "with no --clients only the clients found are set up");
  const h2 = home();
  const r2 = await init(h2, ["--no-wallet", "--yes"], { run: stubRun({ claude: false }).run });
  ok(/No MCP client was found/.test(r2.out) && r2.out.includes(`npx -y ${PIN}`.split(" ").pop()), "no client found: every entry is printed to add by hand");
  const h3 = home();
  const r3 = await init(h3, ["--wallet", "--yes", "--clients=codex"], { env: envFor(h3, { AGENT402_KEY_STORE: "off" }) });
  ok(r3.code === 1 && !existsSync(join(h3, "cfg", "wallet-key")) && /AGENT402_KEY_STORE=off/.test(r3.out), "a key store turned off makes no wallet and exits 1");
  const h4 = home();
  const r4 = await init(h4, ["--no-wallet", "--yes", "--clients=codex"], { proof: async () => ({ ok: false, reason: "no answer to tools/call within 90s" }) });
  ok(r4.code === 1 && /Check failed: no answer/.test(r4.out), "a failed proof call is reported and exits 1");
  const r5 = await init(home(), ["--no-wallet", "--yes", "--clients=claude-code", "--no-check"], { run: stubRun({ claude: false }).run });
  ok(r5.code === 0 && /claude command was not found/.test(r5.out) && r5.out.includes(`-- npx -y ${PIN}`), "Claude Code not installed: the command to run is printed");
  void r;
}

// 8b) A wallet stored in a place of its own is found by the client: every entry
// written or printed names that place, and no other setting of this run.
{
  const KEY = `0x${HEX}`;
  const h = home();
  const dir = join(h, "my keys");
  const env = { PATH: process.env.PATH, HOME: h, AGENT402_KEY_STORE: "FILE", AGENT402_CONFIG_DIR: dir, AGENT402_CREDITS_KEY: "a402_secretsecretsecretsecretsecret00", SOLANA_AGENT_KEY: "sol-secret", AGENT402_MAX_PER_CALL: "0.5" };
  const want = { AGENT402_CONFIG_DIR: dir, AGENT402_KEY_STORE: "file" };
  const all = ["--yes", "--clients=claude-code,claude-desktop,codex,grok-build,opencode"];
  const s = stubRun();
  const r = await init(h, ["--wallet", ...all], { run: s.run, env, generate: () => KEY });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  ok(r.code === 0 && existsSync(join(dir, "wallet-key")), `the wallet is stored in the folder named (${r.out.slice(0, 300)})`);
  ok(same(s.addCalls()[0], ["claude", "mcp", "add", "agent402", "-s", "user", "-e", `AGENT402_CONFIG_DIR=${dir}`, "-e", "AGENT402_KEY_STORE=file", "--", "npx", "-y", PIN]), `Claude Code's command carries both settings (${JSON.stringify(s.addCalls()[0])})`);
  ok(r.out.includes(`'AGENT402_CONFIG_DIR=${dir}'`), "the command shown quotes a folder with a space");
  ok(readFileSync(join(h, ".codex", "config.toml"), "utf8").includes(`env = { AGENT402_CONFIG_DIR = ${JSON.stringify(dir)}, AGENT402_KEY_STORE = "file" }`), "Codex's table carries them");
  ok(same(readJson(join(h, ".cursor", "mcp.json")).mcpServers.agent402.env, want) && same(readJson(join(h, ".config", "opencode", "opencode.json")).mcp.agent402.environment, want) && same(readJson(join(h, ".config", "Claude", "claude_desktop_config.json")).mcpServers.agent402.env, want), "Grok Build's, OpenCode's and Claude Desktop's entries carry exactly the two");
  const written = [join(h, ".codex", "config.toml"), join(h, ".cursor", "mcp.json"), join(h, ".config", "opencode", "opencode.json"), join(h, ".config", "Claude", "claude_desktop_config.json")].map((f) => readFileSync(f, "utf8")).join("\n") + JSON.stringify(s.calls) + r.out;
  ok(noKeyText(written, KEY) && !/a402_secret|sol-secret|MAX_PER_CALL":/.test(written), "no key and no other setting is written or printed");
  const again = await init(h, all, { run: s.run, env });
  ok((again.out.match(/already set/g) || []).length === 5 && s.addCalls().length === 1, `a second run finds every entry set (${again.out.slice(0, 600)})`);
  // The server, started the way the written entry says, finds the wallet.
  const e = readJson(join(h, ".cursor", "mcp.json")).mcpServers.agent402.env;
  const { storedWalletAddress } = await import("./wallet-new.js");
  ok(storedWalletAddress({ env: e, platform: "linux" }) === ADDRESS, "the entry's own settings lead to the wallet that was made");
  // ~/.claude.json, and no client found: printed by hand with them.
  const hc = home();
  writeFileSync(join(hc, ".claude.json"), "{}");
  await init(hc, ["--no-wallet", "--yes"], { run: stubRun({ claude: false }).run });
  ok(same(readJson(join(hc, ".claude.json")).mcpServers.agent402.env, ownOf(hc)), "the ~/.claude.json entry carries them");
  const hn = home();
  const none = await init(hn, ["--no-wallet", "--yes"], { run: stubRun({ claude: false }).run });
  ok(none.out.split(`${join(hn, "cfg")}`).length - 1 >= 5 && none.out.split("AGENT402_KEY_STORE").length - 1 >= 5, `with no client found all five entries printed name them (${none.out})`);
  ok(same(entrySettings({ AGENT402_KEY_STORE: "auto" }), {}) && same(entrySettings({ AGENT402_KEY_STORE: "nonsense", AGENT_KEY: KEY }), {}) && entrySettings({ AGENT402_CONFIG_DIR: "rel" }).AGENT402_CONFIG_DIR === join(process.cwd(), "rel"), "a default or unknown store is left out, and a relative folder is made absolute");
  // setup's and wallet new's printed config.
  const sn = configSnippets(VERSION, { env, platform: "linux" });
  ok(same(JSON.parse(sn.claudeDesktop).mcpServers.agent402.env, want) && sn.claudeCode.includes(`-e 'AGENT402_CONFIG_DIR=${dir}' -e AGENT402_KEY_STORE=file -- npx`), `the printed config carries them (${sn.claudeCode})`);
  const hw = home();
  const wnew = spawnSync(process.execPath, [join(HERE, "index.js"), "wallet", "new"], { env: envFor(hw), encoding: "utf8", timeout: 30_000 });
  ok(wnew.status === 0 && wnew.stdout.includes(`"AGENT402_CONFIG_DIR": "${join(hw, "cfg")}"`) && wnew.stdout.includes(`AGENT402_KEY_STORE=file npx -y ${PIN} wallet export`), `wallet new prints them in the config and in its export line (${wnew.stdout})`);
  ok(/since AGENT402_KEY_STORE=file asks for that/.test(wnew.stdout) && !/no OS keychain/.test(wnew.stdout), "a file store that was chosen is not put down to a missing keychain");
  const { fileReason } = await import("./key-store.js");
  ok(/keychain did not take it/.test(fileReason({ env: {}, refused: true })) && /no OS keychain was available/.test(fileReason({ env: {} })), "a refused keychain and a missing one are each said as what they are");

  // A wallet already stored: no question, its address instead.
  const input = Object.assign(new PassThrough(), { isTTY: true });
  input.write("n\nn\nn\n");
  const asked = await init(h, ["--clients=codex"], { input, env });
  ok(asked.out.includes(ADDRESS) && !/Make a new spending wallet/.test(asked.out) && !/Wallet: skipped/.test(asked.out) && noKeyText(asked.out, KEY), `a stored wallet is named in place of the question (${asked.out})`);
  const no = await init(h, ["--no-wallet", "--clients=codex"], { env });
  ok(no.out.includes(ADDRESS) && !/Wallet: skipped/.test(no.out), "--no-wallet names it too: the server uses it");
  // Restart only when something changed.
  ok(/nothing to restart/.test(no.out) && !/Restart your MCP client/.test(no.out), `a run that changed nothing asks for no restart (${no.out.slice(-200)})`);
  ok(/Restart your MCP client to load the server/.test(r.out) && /Restart your MCP client once the entry is added/.test(none.out), "a run that changed an entry, or printed one to add, still does");
}

// 9) The desktop app (no claude command on the PATH): init writes the
// user-level entry in ~/.claude.json; `upgrade` moves an existing one to this
// version, keeping its env, never printing it, with a backup and a warm-up run.
{
  const KEY = `0x${HEX}`;
  // An older pin, built so the install-pin scan does not read it as an install line.
  const oldPin = (v) => ["agent402-mcp", v].join("@");
  const claudeJson = (h) => join(h, ".claude.json");
  const seed = (h, obj) => writeFileSync(claudeJson(h), `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  // A runner with no claude command whose npx answers --version.
  const npxRun = ({ answers = VERSION } = {}) => {
    const calls = [];
    const run = (cmd, args, opts) => { calls.push([cmd, ...args, opts?.timeoutMs]); if (cmd === "claude") return { status: null, stdout: "", missing: true }; if ((cmd === "npx" || cmd === "cmd") && args.includes("--version")) return answers ? { status: 0, stdout: `${answers}\n`, missing: false } : { status: 1, stdout: "", missing: false }; return { status: null, stdout: "", missing: true }; };
    return { run, calls };
  };
  const upgrade = (h, argv, { run = npxRun().run, platform = "linux", input } = {}) => {
    const output = sink();
    return runUpgrade({ argv, input: input || Object.assign(new PassThrough(), { isTTY: false }), output, env: envFor(h), home: h, run, platform }).then((code) => ({ code, out: output.text }));
  };

  // init with no claude command and a ~/.claude.json: the entry is added there, others kept.
  const h = home();
  seed(h, { numStartups: 3, mcpServers: { other: { command: "x" } } });
  const r = await init(h, ["--no-wallet", "--yes", "--no-check"], { run: stubRun({ claude: false }).run });
  const j = readJson(claudeJson(h));
  ok(r.code === 0 && JSON.stringify(j.mcpServers.agent402) === JSON.stringify(claudeJsonEntry(VERSION, "linux", ownOf(h))) && j.numStartups === 3 && j.mcpServers.other.command === "x" && backups(h).length === 1, `no claude command: init adds the user-level entry to ~/.claude.json, keeps the rest and backs it up (${r.out.slice(0, 300)})`);
  ok(JSON.stringify(claudeJsonEntry(VERSION, "win32").args) === JSON.stringify(["/c", "npx", "-y", PIN]) && claudeJsonEntry(VERSION, "win32").command === "cmd", "on Windows the entry runs npx through cmd /c");
  const again = await init(h, ["--no-wallet", "--yes", "--no-check"], { run: stubRun({ claude: false }).run });
  ok(/already set/.test(again.out) && backups(h).length === 1, "init again: the entry is already set, nothing is written");
  // An older entry is never rewritten by init; it names upgrade.
  const h2 = home();
  const old = { type: "stdio", command: "npx", args: ["-y", oldPin("0.21.1")], env: { AGENT_KEY: KEY, AGENT402_MAX_PER_CALL: "0.5" } };
  seed(h2, { mcpServers: { agent402: old }, projects: { "/p": { mcpServers: { agent402: { command: "npx", args: [oldPin("0.1.0")] } } } } });
  const conflict = await init(h2, ["--no-wallet", "--yes", "--no-check", "--clients=claude-code"], { run: stubRun({ claude: false }).run });
  ok(/differs/.test(conflict.out) && conflict.out.includes(`agent402-mcp@${VERSION} upgrade`) && readJson(claudeJson(h2)).mcpServers.agent402.args[1] === oldPin("0.21.1") && noKeyText(conflict.out, KEY), "init leaves an older entry as it is and names upgrade");

  // upgrade on Linux: the pin moves, env and every other setting are kept, the key is never printed.
  const nr = npxRun();
  const up = await upgrade(h2, ["--yes"], { run: nr.run });
  const after = readJson(claudeJson(h2));
  ok(up.code === 0 && JSON.stringify(after.mcpServers.agent402) === JSON.stringify({ ...old, args: ["-y", PIN] }), `upgrade pins the entry to ${VERSION} and keeps its env (${up.out})`);
  ok(noKeyText(up.out, KEY) && up.out.includes("AGENT_KEY, AGENT402_MAX_PER_CALL") && !up.out.includes("0.5"), "upgrade names the env it keeps, never a value");
  ok(after.projects["/p"].mcpServers.agent402.args[0] === oldPin("0.1.0") && /1 project entry named "agent402"/.test(up.out), "a project entry is left as it is and named");
  const bk = backups(h2);
  ok(bk.length === 1 && readJson(join(h2, bk[0])).mcpServers.agent402.args[1] === oldPin("0.21.1") && (!POSIX || (statSync(join(h2, bk[0])).mode & 0o777) === 0o600) && (!POSIX || (statSync(claudeJson(h2)).mode & 0o777) === 0o600), "the file is backed up first; the backup and the new file keep mode 0600");
  ok(!readdirSync(h2).some((f) => f.endsWith(".tmp")), "the write goes through a temp file that is renamed into place");
  const warm = nr.calls.find((c) => c.includes("--version"));
  ok(warm && warm[0] === "npx" && warm.includes(PIN) && warm[warm.length - 1] >= 60_000 && /Ready: agent402-mcp/.test(up.out), `the new version runs once with --version to fill the npx cache (${JSON.stringify(warm)})`);
  ok(/restart Claude Code/.test(up.out) && !/Claude desktop app/.test(up.out), "upgrade says to restart Claude Code");
  const same = await upgrade(h2, ["--yes"]);
  ok(same.code === 0 && /nothing to change/.test(same.out) && backups(h2).length === 1, "upgrade again: nothing to change, nothing written");
  ok(!/restart/i.test(same.out), "an upgrade that changed nothing asks for no restart");
  ok(!("AGENT402_CONFIG_DIR" in after.mcpServers.agent402.env), "an entry with its own wallet key keeps its env as it is: its spend record stays where it is");
  // An entry with no key and no place of its own gets the place this run uses.
  {
    const ha = home();
    seed(ha, { mcpServers: { agent402: { type: "stdio", command: "npx", args: ["-y", PIN], env: { AGENT402_BUDGET: "77" } } } });
    const shown = await upgrade(ha, []);
    ok(shown.code === 1 && shown.out.includes(`add to its env: AGENT402_CONFIG_DIR=${join(ha, "cfg")}, AGENT402_KEY_STORE=file`) && !shown.out.includes("77"), `upgrade shows the two settings it would add, and no other value (${shown.out})`);
    const done = await upgrade(ha, ["--yes"]);
    const env = readJson(claudeJson(ha)).mcpServers.agent402.env;
    ok(done.code === 0 && JSON.stringify(env) === JSON.stringify({ AGENT402_BUDGET: "77", ...ownOf(ha) }) && /restart Claude Code/.test(done.out), `upgrade adds them, keeping the rest (${JSON.stringify(env)})`);
    const hk = home();
    seed(hk, { mcpServers: { agent402: { command: "npx", args: ["-y", oldPin("0.1.0")], env: { AGENT402_CONFIG_DIR: "/mine" } } } });
    await upgrade(hk, ["--yes"]);
    ok(JSON.stringify(readJson(claudeJson(hk)).mcpServers.agent402.env) === JSON.stringify({ AGENT402_CONFIG_DIR: "/mine" }), "a place the entry already names is never changed");
  }
  // One rolling backup: a second edit replaces the first backup, so copies
  // that may hold the wallet key never pile up beside the file.
  {
    const hb = home();
    seed(hb, { mcpServers: { agent402: { ...old } } });
    await upgrade(hb, ["--yes"], { run: npxRun().run });
    seed(hb, { marker: "second", mcpServers: { agent402: { ...old, env: { AGENT_KEY: KEY } } } });
    await upgrade(hb, ["--yes"], { run: npxRun().run });
    const kept = backups(hb);
    ok(kept.length === 1 && kept[0] === ".claude.json.agent402-backup-last" && readJson(join(hb, kept[0])).marker === "second" && !readdirSync(hb).some((f) => f.endsWith(".tmp")) && (!POSIX || (statSync(join(hb, kept[0])).mode & 0o777) === 0o600),
      `two edits keep one backup, the file as it was before the latest edit, with its mode (${kept.join(", ")})`);
  }
  // A ~/.claude.json that is a symbolic link (a dotfile manager's) stays a
  // link: the file it names is edited and backed up beside itself.
  if (POSIX) {
    const hs = home();
    const { symlinkSync, lstatSync: lst, readlinkSync } = await import("node:fs");
    mkdirSync(join(hs, "dotfiles"), { recursive: true });
    const real = join(hs, "dotfiles", "claude.json");
    writeFileSync(real, `${JSON.stringify({ mcpServers: { agent402: { ...old } } }, null, 2)}\n`, { mode: 0o600 });
    symlinkSync(real, claudeJson(hs));
    const ups = await upgrade(hs, ["--yes"], { run: npxRun().run });
    ok(ups.code === 0 && lst(claudeJson(hs)).isSymbolicLink() && readlinkSync(claudeJson(hs)) === real && readJson(real).mcpServers.agent402.args[1] === PIN && backups(join(hs, "dotfiles")).length === 1 && backups(hs).length === 0,
      `a symlinked ~/.claude.json stays a link; the file it names is updated and backed up beside itself (${ups.out.slice(0, 160)})`);
  }

  // Windows: a bare npx entry is wrapped in cmd /c, the warm-up runs through cmd /c.
  const h3 = home();
  seed(h3, { mcpServers: { agent402: { command: "npx", args: [oldPin("0.20.0")], env: { AGENT402_BUDGET: "2" } } } });
  const wr = npxRun();
  const upw = await upgrade(h3, ["--yes"], { run: wr.run, platform: "win32" });
  const e3 = readJson(claudeJson(h3)).mcpServers.agent402;
  ok(upw.code === 0 && e3.command === "cmd" && JSON.stringify(e3.args) === JSON.stringify(["/c", "npx", "-y", PIN]) && e3.env.AGENT402_BUDGET === "2" && e3.env.AGENT402_KEY_STORE === "file", `Windows: the entry runs cmd /c npx -y ${PIN} and keeps its env (${JSON.stringify(e3)})`);
  ok(wr.calls.some((c) => c[0] === "cmd" && c[1] === "/c" && c.includes(PIN) && c.includes("--version")), "Windows: the warm-up runs through cmd /c");
  ok(JSON.stringify(repinClaudeEntry({ command: "cmd", args: ["/c", "npx", "-y", oldPin("0.1.0")] }, { platform: "win32" }).entry.args) === JSON.stringify(["/c", "npx", "-y", PIN]), "Windows: an entry already wrapped stays wrapped once");

  // Refusals: no terminal and no --yes, no file, no entry, an entry that is not npx.
  const h4 = home();
  seed(h4, { mcpServers: { agent402: { ...old } } });
  const noYes = await upgrade(h4, []);
  ok(noYes.code === 1 && /run again with --yes/.test(noYes.out) && readJson(claudeJson(h4)).mcpServers.agent402.args[1] === oldPin("0.21.1") && backups(h4).length === 0, "without a terminal or --yes the change is shown and not made");
  const failWarm = await upgrade(h4, ["--yes"], { run: npxRun({ answers: null }).run });
  ok(failWarm.code === 1 && readJson(claudeJson(h4)).mcpServers.agent402.args[1] === PIN && /Run it yourself/.test(failWarm.out), "a warm-up that fails is reported (exit 1) and the entry is still moved");
  ok(/No Claude config/.test((await upgrade(home(), ["--yes"])).out), "no ~/.claude.json: upgrade points at init");
  const h5 = home(); seed(h5, { mcpServers: {} });
  ok(/no user-level "agent402" entry/.test((await upgrade(h5, ["--yes"])).out), "no entry: upgrade points at init");
  const h6 = home(); seed(h6, { mcpServers: { agent402: { type: "http", url: "https://agent402.tools/mcp" } } });
  const http = await upgrade(h6, ["--yes"]);
  ok(http.code === 1 && /left as it is/.test(http.out) && readJson(claudeJson(h6)).mcpServers.agent402.url && backups(h6).length === 0, "a hosted entry is left as it is");
  const h7 = home(); writeFileSync(claudeJson(h7), "{ not json");
  ok(/not plain JSON/.test((await upgrade(h7, ["--yes"])).out) && readFileSync(claudeJson(h7), "utf8") === "{ not json", "a file that is not plain JSON is never touched");
  // A change Claude Code makes to ~/.claude.json during the warm-up (it writes
  // the file while it runs) survives: the file is read again just before the
  // write, and only the agent402 entry is set.
  const h8 = home();
  seed(h8, { numStartups: 1, mcpServers: { agent402: { ...old } } });
  const midRun = (cmd, args, opts) => {
    const r = npxRun().run(cmd, args, opts);
    if (args.includes("--version")) { const now = readJson(claudeJson(h8)); seed(h8, { ...now, numStartups: 2, tipsHistory: { a: 1 }, mcpServers: { ...now.mcpServers, other: { command: "y" } } }); }
    return r;
  };
  const up8 = await upgrade(h8, ["--yes"], { run: midRun });
  const j8 = readJson(claudeJson(h8));
  ok(up8.code === 0 && j8.numStartups === 2 && j8.tipsHistory?.a === 1 && j8.mcpServers.other?.command === "y" && j8.mcpServers.agent402.args[1] === PIN && JSON.stringify(j8.mcpServers.agent402.env) === JSON.stringify(old.env), `a change made to the file during the warm-up survives the upgrade, and the entry still moves (${up8.out.slice(-200)})`);
  ok(backups(h8).length === 1 && readJson(join(h8, backups(h8)[0])).numStartups === 2, "the backup is of the file as it was just before the write");
  // Our own entry changed meanwhile: nothing is written, and it says so.
  const h9 = home();
  seed(h9, { mcpServers: { agent402: { ...old } } });
  const moved = (cmd, args, opts) => { const r = npxRun().run(cmd, args, opts); if (args.includes("--version")) seed(h9, { mcpServers: { agent402: { ...old, args: ["-y", oldPin("0.22.0")] } } }); return r; };
  const up9 = await upgrade(h9, ["--yes"], { run: moved });
  ok(up9.code === 1 && /changed since it was read/.test(up9.out) && readJson(claudeJson(h9)).mcpServers.agent402.args[1] === oldPin("0.22.0") && backups(h9).length === 0, "an agent402 entry another program changed during the warm-up is left as it is (exit 1)");
  // init's add: a change made between the plan and the write survives too.
  const h10 = home();
  seed(h10, { numStartups: 1, mcpServers: {} });
  const planned = await import("./init.js").then((m) => m.planClient("claude-code", { home: h10, env: envFor(h10), run: stubRun({ claude: false }).run, platform: "linux" }));
  seed(h10, { numStartups: 5, mcpServers: { other: { command: "z" } } });
  planned.apply();
  const j10 = readJson(claudeJson(h10));
  ok(planned.state === "add" && j10.numStartups === 5 && j10.mcpServers.other?.command === "z" && j10.mcpServers.agent402?.args?.includes(PIN), "init's write keeps a change made to ~/.claude.json after it was planned");
  // The entry point dispatches it: upgrade --help prints its usage and changes nothing.
  const helpRun = spawnSync(process.execPath, [join(HERE, "index.js"), "upgrade", "--help"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home() } });
  ok(helpRun.status === 0 && /Usage: npx -y agent402-mcp@.* upgrade/.test(helpRun.stdout), "npx agent402-mcp upgrade --help prints its usage");
}

// 9) Claude Desktop: claude_desktop_config.json in its own folder, the Grok Build rule.
{
  const { claudeDesktopEntry, clientPaths, FUNDING_OUTSIDE } = await import("./init.js");
  const h = home();
  const dir = join(h, ".config", "Claude");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "claude_desktop_config.json");
  const before = '{\n  "mcpServers": { "other": { "command": "x" } },\n  "globalShortcut": "Ctrl+Space"\n}\n';
  writeFileSync(file, before);
  ok(clientPaths({ home: h, env: {}, platform: "linux" }).claudeDesktop === file && clientPaths({ home: h, env: {}, platform: "darwin" }).claudeDesktop === join(h, "Library", "Application Support", "Claude", "claude_desktop_config.json"), "Claude Desktop's config path per platform");
  const shown = await init(h, ["--no-wallet", "--clients=claude-desktop"]);
  ok(readFileSync(file, "utf8") === before && /Claude Desktop: will add to/.test(shown.out), "Claude Desktop: shown first, nothing written without a yes");
  const r = await init(h, ["--no-wallet", "--yes"], { run: stubRun({ claude: false }).run });
  const j = readJson(file);
  ok(r.code === 0 && j.globalShortcut === "Ctrl+Space" && j.mcpServers.other.command === "x" && JSON.stringify(j.mcpServers.agent402) === JSON.stringify(claudeDesktopEntry(VERSION, "linux", ownOf(h))), "Claude Desktop is found and its entry added, other settings kept");
  const bk = backups(dir);
  ok(bk.length === 1 && readFileSync(join(dir, bk[0]), "utf8") === before, "Claude Desktop: the original file is backed up byte for byte");
  const again = await init(h, ["--no-wallet", "--yes", "--clients=claude-desktop"]);
  ok(/Claude Desktop: already set/.test(again.out), "a second run changes nothing");
  ok(JSON.stringify(claudeDesktopEntry(VERSION, "win32").args.slice(0, 2)) === '["/c","npx"]', "on Windows npx runs through cmd /c");
  const h2 = home();
  const w = await init(h2, ["--wallet", "--yes", "--clients=codex"], { generate: () => `0x${HEX}` });
  ok(w.out.includes(FUNDING_OUTSIDE) && /AGENT402_OUTSIDE_MAX_PER_CALL, AGENT402_OUTSIDE_MAX_PER_DAY, AGENT402_OUTSIDE_MAX_PER_SELLER_DAY/.test(FUNDING_OUTSIDE) && /not a party/.test(FUNDING_OUTSIDE), "the funding step names pay.fetch, its caps and that Agent402 is not a party");
}

console.log(`init: wallet only when asked, never replaced, key never printed; Codex/Grok Build (cursor alias)/OpenCode/Claude Code written once, shown first, backed up, idempotent (${pass} checks) ✓`);
