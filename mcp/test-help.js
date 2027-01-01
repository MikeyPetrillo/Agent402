// `agent402-mcp --help` (and -h) prints the usage, and --version (and -v)
// the version, and each exits 0 without
// starting the server: a stub host on port 0 stands in for the service and
// must see no request. Offline.
//
//   node mcp/test-help.js   (also run by mcp/test.js)
import { randomBytes } from "node:crypto";
import { shownArgument } from "./settings.js";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = join(HERE, "index.js");
let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };

let hits = 0;
const stub = createServer((_req, res) => { hits++; res.writeHead(500).end(); });
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${stub.address().port}`;

const run = (args, { env = {}, input = null } = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [INDEX, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, AGENT402_URL: url, AGENT402_KEY_STORE: "off", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (input !== null) child.stdin.end(input);
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const timer = setTimeout(() => { child.kill("SIGKILL"); resolve({ code: "timeout", out, err }); }, 15_000);
  child.on("exit", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
});

for (const flag of ["--help", "-h"]) {
  const r = await run([flag]);
  ok(r.code === 0, `${flag} exits 0 (got ${r.code}; stderr: ${r.err.slice(0, 200)})`);
  ok(/^Usage: npx -y agent402-mcp@\d+\.\d+\.\d+/.test(r.out), `${flag} prints the usage on stdout`);
  for (const word of ["init", "setup", "wallet new", "AGENT_KEY", "AGENT402_MAX_PER_CALL"]) ok(r.out.includes(word), `${flag} usage names ${word}`);
}
{
  const { readFileSync } = await import("node:fs");
  const version = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).version;
  for (const flag of ["--version", "-v"]) {
    const r = await run([flag]);
    ok(r.code === 0, `${flag} exits 0 (got ${r.code}; stderr: ${r.err.slice(0, 200)})`);
    ok(r.out === `${version}\n`, `${flag} prints the package version ${version} and nothing else (got ${JSON.stringify(r.out.slice(0, 80))})`);
  }
}
// An argument a command does not know is named with its usage and exits 1,
// and nothing is stored, read or printed in its place.
{
  const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const d = mkdtempSync(join(tmpdir(), "agent402-cli-args-"));
  const env = { HOME: d, AGENT402_CONFIG_DIR: join(d, "agent402"), AGENT402_KEY_STORE: "file" };
  for (const [args, named] of [
    [["receipts", "--bogus"], "unknown option --bogus"], [["receipts", "foo"], "unexpected argument (not shown)"],
    [["receipts", "--limit", "abc"], "--limit needs a whole number"], [["receipts", "--limit"], "--limit needs a whole number"], [["receipts", "--limit=0"], "--limit needs a whole number"],
    [["setup", "--bogus"], "unknown option --bogus"], [["wallet", "new", "--bogus"], "unknown option --bogus"], [["wallet", "export", "--bogus"], "unknown option --bogus"],
    [["init", "--bogus"], "unknown option --bogus"], [["upgrade", "--bogus"], "unknown option --bogus"], [["login", "--bogus"], "unknown option --bogus"],
  ]) {
    const r = await run(args, { env, input: `0x${"11".repeat(32)}\n` });
    ok(r.code === 1 && `${r.out}${r.err}`.includes(named) && /Usage:/.test(`${r.out}${r.err}`), `${args.join(" ")}: named with the usage, exit 1 (got ${r.code}: ${`${r.out}${r.err}`.slice(0, 200)})`);
  }
  // An argument typed by mistake can be a key: no part of one is printed.
  const key = `0x${randomBytes(32).toString("hex")}`, credits = `a402_${randomBytes(16).toString("hex")}`;
  for (const cmd of [["setup"], ["wallet", "new"], ["wallet", "export"], ["wallet"], ["receipts"], ["init"], ["upgrade"], ["login"], []]) {
    for (const arg of [key, key.slice(2), credits, `--key=${key}`, `--${key}`, `-${credits}`]) {
      const r = await run([...cmd, arg], { env, input: "" });
      const out = `${r.out}${r.err}`;
      ok(r.code === 1 && !out.includes(key.slice(2, 12)) && !out.includes(credits.slice(0, 13)) && /unexpected argument \(not shown\)|unknown option (--key|\(not shown\))/.test(out), `${cmd.join(" ") || "(no command)"} with a key typed as an argument: nothing of it is printed (exit ${r.code}: ${out.slice(0, 120)})`);
    }
  }
  const clients = await run(["init", `--clients=${key}`], { env });
  ok(clients.code === 1 && !clients.out.includes(key.slice(2, 12)) && /--clients takes any of/.test(clients.out), "init --clients with a key prints the choices and not the key");
  ok(shownArgument("--bogus") === "unknown option --bogus" && shownArgument("--bogus=1") === "unknown option --bogus" && shownArgument(`--${"b".repeat(39)}`) === "unknown option (not shown)" && shownArgument("stup") === "unexpected argument (not shown)", "a mistyped option is named without its value, and nothing longer than 40 characters is");
  ok(!existsSync(join(d, "agent402")), "none of them stored or made anything");
  for (const args of [["receipts"], ["receipts", "--limit", "5"], ["receipts", "--limit=5"]]) ok((await run(args, { env })).code === 0, `control: ${args.join(" ")} runs`);
  rmSync(d, { recursive: true, force: true });
}
// What a command prints is plain text for a terminal: no HTML entity in any of
// it, on stdout or stderr. Each command runs as its own process, the way npx
// runs it, with its config folder and home in a temp directory and the key
// in a file there (never this computer's credential store). The line that
// says how to set a daily cap carries no angle bracket either: a view that
// shows one as an entity had it reading "=&lt;USD per UTC day&gt;".
{
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { generatePrivateKey } = await import("viem/accounts");
  const { DAY_CAP_HOW } = await import("./spend-ledger.js");
  const ENTITY = /&(?:lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/i;
  ok(ENTITY.test("=&lt;USD") && ENTITY.test("a &gt; b") && ENTITY.test("a &amp; b") && ENTITY.test("&#60;") && !ENTITY.test("--clients=<list> a & b; c"), "control: the entity check finds &lt; &gt; &amp; and passes plain angle brackets and ampersands");
  ok(!/[<>]/.test(DAY_CAP_HOW) && /AGENT402_MAX_USD_PER_DAY=AMOUNT\b/.test(DAY_CAP_HOW) && !/\d/.test(DAY_CAP_HOW.replace(/AGENT402_\w+/g, "")), `the daily-cap line has no angle bracket and suggests no number: ${DAY_CAP_HOW}`);
  const dirs = [];
  const fresh = () => { const d = mkdtempSync(join(tmpdir(), "agent402-cli-text-")); dirs.push(d); return { HOME: d, AGENT402_CONFIG_DIR: join(d, "agent402"), AGENT402_KEY_STORE: "file" }; };
  const wallet = fresh(), setup = fresh();
  const runs = [
    ["--help", ["--help"], {}],
    ["wallet --help", ["wallet", "--help"], {}],
    ["wallet (no subcommand)", ["wallet"], {}],
    ["wallet new", ["wallet", "new"], { env: wallet }],
    ["wallet new (a key is already stored)", ["wallet", "new"], { env: wallet }],
    ["wallet new (key store off)", ["wallet", "new"], {}],
    ["setup (a key on stdin)", ["setup"], { env: setup, input: `${generatePrivateKey()}\n` }],
    ["setup (not a key)", ["setup"], { env: fresh(), input: "not-a-key\n" }],
    ["init --help", ["init", "--help"], { env: fresh() }],
    ["upgrade --help", ["upgrade", "--help"], { env: fresh() }],
    ["receipts", ["receipts"], { env: fresh() }],
  ];
  const seen = {};
  try {
    for (const [name, args, o] of runs) {
      const r = await run(args, o);
      seen[name] = r;
      ok(r.code !== "timeout" && (r.out + r.err).length > 0, `${name} prints something and exits (code ${r.code})`);
      const hit = ENTITY.exec(r.out + r.err);
      ok(!hit, `${name} prints no HTML entity (found ${hit?.[0]} in: ${(r.out + r.err).slice(Math.max(0, (hit?.index || 0) - 60), (hit?.index || 0) + 40)})`);
    }
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
  for (const name of ["wallet new", "setup (a key on stdin)"]) {
    ok(seen[name].code === 0 && seen[name].out.trimEnd().endsWith(DAY_CAP_HOW), `${name} ends on the daily-cap line, as written (code ${seen[name].code}; last line: ${seen[name].out.trimEnd().split("\n").pop()})`);
  }
  ok(seen["wallet new (a key is already stored)"].code === 1 && /already stored/.test(seen["wallet new (a key is already stored)"].out), "the second wallet new found the first one's key (the store branch was reached)");
}
ok(hits === 0, `--help, --version and the setup commands reach no service (requests seen: ${hits})`);
// The control: the same start without --help does reach the stub host, so the
// zero above is the flag's doing and not a host the server never calls.
{
  const child = spawn(process.execPath, [INDEX], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, AGENT402_URL: url, AGENT402_KEY_STORE: "off" },
    stdio: ["pipe", "ignore", "ignore"],
  });
  const deadline = Date.now() + 15_000;
  while (hits === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  child.kill("SIGKILL");
  ok(hits > 0, "without --help the server starts and calls the service (the control)");
}

// Every command the usage names answers --help and -h: its own usage on
// stdout, exit 0, no request, nothing asked for and nothing written. Run in
// an empty temp folder as HOME and config folder, with the file key store, so
// a command that did run would leave a file there or stop at its prompt.
{
  const { mkdtempSync, readdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const usage = (await run(["--help"])).out;
  const listed = usage.split("Commands:")[1].split("\n\n")[0].split("\n").map((l) => /^ {2}([a-z]+)/.exec(l)?.[1]).filter(Boolean);
  const commands = [...new Set(listed)];
  ok(["init", "upgrade", "setup", "wallet", "receipts"].every((c) => commands.includes(c)) && commands.length >= 5, `the usage names the commands (${commands.join(", ")})`);
  const home = mkdtempSync(join(tmpdir(), "a402-help-"));
  const runIn = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [INDEX, ...args], {
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, AGENT402_CONFIG_DIR: join(home, "cfg"), AGENT402_URL: url, AGENT402_KEY_STORE: "file" },
      cwd: home,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.stdin.end(); // nothing to read: a prompt would see the end of input
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve({ code: "timeout", out, err }); }, 15_000);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
  try {
    const before = hits;
    for (const cmd of commands) {
      const tails = cmd === "wallet" ? [[], ["new"]] : cmd === "init" ? [[], ["--yes"]] : [[]];
      for (const flag of ["--help", "-h"]) for (const tail of tails) {
        const args = [cmd, ...tail, flag];
        const r = await runIn(args);
        ok(r.code === 0, `${args.join(" ")} exits 0 (got ${r.code}; ${(r.err || r.out).slice(0, 160)})`);
        ok(/^Usage: (?:AGENT402_(?:URL|CONFIG_DIR|KEY_STORE)=\S+ )*npx (-y )?agent402-mcp(@\d+\.\d+\.\d+)? /.test(r.out) && r.out.split("\n")[0].includes(` ${cmd}`), `${args.join(" ")} prints that command's usage (${JSON.stringify(r.out.slice(0, 70))})`);
        ok(!/Paste the private key|Agent402 setup:|Address: 0x|Wrote |No outside-seller payments/.test(r.out + r.err), `${args.join(" ")} asks for nothing and runs nothing`);
        ok(readdirSync(home).length === 0, `${args.join(" ")} writes nothing (${readdirSync(home).join(", ")})`);
      }
    }
    ok(hits === before, `no command's --help reaches the service (requests seen: ${hits - before})`);
    // Controls: without the flag the same commands do run, so the answers
    // above are the flag's doing.
    const setup = await runIn(["setup"]);
    ok(setup.code === 1 && /Paste the private key/.test(setup.out) && /No key was entered; nothing was stored\./.test(setup.out), `control: setup without --help opens the key prompt (${JSON.stringify(setup.out.slice(-80))})`);
    const receipts = await runIn(["receipts"]);
    ok(receipts.code === 0 && /No outside-seller payments are recorded/.test(receipts.out), "control: receipts without --help reads the log");
  } finally { rmSync(home, { recursive: true, force: true }); }
}
stub.close();
console.log(`mcp --help: ${pass} checks passed`);
