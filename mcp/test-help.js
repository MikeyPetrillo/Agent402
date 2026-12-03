// `agent402-mcp --help` (and -h) prints the usage, and --version (and -v)
// the version, and each exits 0 without
// starting the server: a stub host on port 0 stands in for the service and
// must see no request. Offline.
//
//   node mcp/test-help.js   (also run by mcp/test.js)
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

const run = (args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [INDEX, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, AGENT402_URL: url, AGENT402_KEY_STORE: "off" },
    stdio: ["pipe", "pipe", "pipe"],
  });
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
ok(hits === 0, `--help and --version reach no service (requests seen: ${hits})`);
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
stub.close();
console.log(`mcp --help: ${pass} checks passed`);
