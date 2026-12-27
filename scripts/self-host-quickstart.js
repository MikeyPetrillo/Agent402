#!/usr/bin/env node
// Runs the free-mode quick start exactly as wiki/Self-Hosting.md writes it,
// so the page cannot drift from what works:
//   1. reads the commands from the page's own "Manual" section (the page is
//      the script: a step edited there is the step run here);
//   2. npm install (skipped when node_modules is already there; --install
//      forces it);
//   3. copies .env.example to a .env and starts the server with
//      `node --env-file=.env src/server.js`, in an environment that holds
//      nothing else, so the starter file alone has to boot it;
//   4. runs the page's two checks (GET /health, one free tool call) and reads
//      the boot log for the lines the page promises.
// The .env copy lives in a temp directory, never in the checkout, with two
// lines changed so a run cannot collide with anything: PORT=0 (the bound port
// is read back from the listening line) and a data directory of its own.
//
//   node scripts/self-host-quickstart.js            exit 0 when every step works
//   node scripts/self-host-quickstart.js --install  run npm install even with node_modules present
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const PAGE = join(ROOT, "wiki", "Self-Hosting.md");
/** The commands the page must carry, in order. */
export const DOCUMENTED_STEPS = Object.freeze(["cd Agent402", "npm install", "cp .env.example .env", "node --env-file=.env src/server.js"]);

/** The fenced bash blocks of the page's "### Manual" section, as lines. */
export function manualBlocks(text) {
  const start = text.indexOf("### Manual");
  if (start < 0) throw new Error('wiki/Self-Hosting.md has no "### Manual" section');
  const next = text.indexOf("\n### ", start + 5);
  const section = text.slice(start, next < 0 ? undefined : next);
  return [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
}

/** A documented `curl` line as { method, path, headers, body }. Only the
 *  flags the page uses are read; anything else is an error, so a new flag is
 *  a deliberate change here. */
export function parseCurl(line) {
  const parts = line.match(/'[^']*'|"[^"]*"|\S+/g) || [];
  if (parts[0] !== "curl") throw new Error(`not a curl line: ${line}`);
  const un = (s) => s.replace(/^(['"])(.*)\1$/s, "$2");
  const out = { method: "GET", url: "", headers: {}, body: undefined };
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (p === "-X") out.method = un(parts[++i]);
    else if (p === "-H") { const [k, ...v] = un(parts[++i]).split(":"); out.headers[k.trim()] = v.join(":").trim(); }
    else if (p === "-d") { out.body = un(parts[++i]); if (out.method === "GET") out.method = "POST"; }
    else if (p === "-i" || p === "-s") continue;
    else if (/^https?:\/\//.test(un(p))) out.url = un(p);
    else throw new Error(`a curl flag this script does not read: ${p}`);
  }
  const u = new URL(out.url);
  if (u.hostname !== "localhost" || u.port !== "3000") throw new Error(`the page's checks call localhost:3000 (got ${u.host})`);
  return { method: out.method, path: `${u.pathname}${u.search}`, headers: out.headers, body: out.body };
}

export async function runQuickstart({ install = false, log = console.log, timeoutMs = 180_000 } = {}) {
  const fails = [];
  const ok = (c, m) => { log(`${c ? "ok" : "FAIL"} - ${m}`); if (!c) fails.push(m); return c; };
  const blocks = manualBlocks(readFileSync(PAGE, "utf8"));
  const steps = blocks[0] || [], checks = blocks[1] || [];
  ok(JSON.stringify(steps) === JSON.stringify(DOCUMENTED_STEPS), `the page's quick start is the four steps this script runs (${steps.join(" && ")})`);
  ok(checks.length === 2 && checks.every((l) => l.startsWith("curl ")), `the page checks the server with two curl calls (${checks.length})`);
  if (fails.length) return { ok: false, fails };

  // npm install
  if (install || !existsSync(join(ROOT, "node_modules"))) {
    const r = spawnSync("npm", ["install"], { cwd: ROOT, stdio: "inherit" });
    ok(r.status === 0, "npm install finished");
    if (r.status !== 0) return { ok: false, fails };
  } else log("ok - npm install: node_modules is present (pass --install to run it)");

  // cp .env.example .env, into a directory of this run's own
  const dir = mkdtempSync(join(tmpdir(), "a402-quickstart-"));
  const example = readFileSync(join(ROOT, ".env.example"), "utf8");
  const live = example.split("\n").filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l));
  ok(live.join(",") === "FREE_MODE=true,PORT=3000", `.env.example sets FREE_MODE=true and PORT=3000 and nothing else (${live.join(", ")})`);
  const envFile = join(dir, ".env");
  writeFileSync(envFile, `${example.replace(/^PORT=3000$/m, "PORT=0")}\nAGENT402_DATA_DIR=${join(dir, "data")}\n`, { mode: 0o600 });

  // node --env-file=.env src/server.js, with nothing else in the environment
  const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "SystemRoot"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const child = spawn(process.execPath, [`--env-file=${envFile}`, "src/server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const exited = new Promise((res) => child.once("exit", (code) => res(code)));
  try {
    const port = await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`no listening line within ${timeoutMs} ms`)), timeoutMs);
      const look = () => { const m = /Agent402 listening on :(\d+) with (\d+) paid tools/.exec(out); if (m) { clearTimeout(t); res(Number(m[1])); } };
      child.stdout.on("data", look);
      exited.then((code) => { clearTimeout(t); rej(new Error(`the server exited with code ${code} before it listened`)); });
      look();
    }).catch((e) => { ok(false, `the server boots from the copied .env.example (${e.message}; log tail: ${out.slice(-600)})`); return null; });
    if (!port) return { ok: false, fails };
    ok(true, `the server boots from the copied .env.example and listens (port ${port})`);
    ok(/^\[state\] file stores live in /m.test(out), "the boot log says where state lives");
    ok(/^\[tools\] /m.test(out), "the boot log says which listed tools cannot run, or that every one can");
    ok(/^\[rails\] payment rails: 0 on, \d+ off \(FREE_MODE=true/m.test(out), "the boot log lists every payment rail as off in free mode");

    const call = async (line) => {
      const c = parseCurl(line);
      const r = await fetch(`http://127.0.0.1:${port}${c.path}`, { method: c.method, headers: c.headers, body: c.body, signal: AbortSignal.timeout(30_000) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const health = await call(checks[0]);
    ok(health.status === 200 && health.body?.ok === true, `${checks[0]} answers 200 with ok: true (${health.status})`);
    const free = await call(checks[1]);
    ok(free.status === 200 && JSON.stringify(free.body).includes("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"), `the free call answers the SHA-256 of "hello" with no payment asked (${free.status})`);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the system's cleanup */ }
  }
  return { ok: fails.length === 0, fails };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const r = await runQuickstart({ install: process.argv.includes("--install") });
  console.log(r.ok ? "\nquick start: every documented step works" : `\nquick start: ${r.fails.length} step(s) failed`);
  process.exit(r.ok ? 0 : 1);
}
