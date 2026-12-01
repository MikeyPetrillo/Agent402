#!/usr/bin/env node
// Runs one deploy.yml job's steps locally, in order, the way CI runs them.
//
//   node scripts/ci/run-test-job.js                 the `test` job, every step
//   node scripts/ci/run-test-job.js --list [--json] the plan: what runs, what is skipped and why
//   node scripts/ci/run-test-job.js --only <text>   only steps whose name holds <text> (the server still boots)
//   node scripts/ci/run-test-job.js --job <name>    another job without services or a matrix
//   node scripts/ci/run-test-job.js --keep-going    run every step after a failure too
//   node scripts/ci/run-test-job.js --with-secrets  fill `${{ secrets.X }}` from this shell's X
//
// Why: the lane files (scripts/ci/lanes) are not the whole of CI. The `test`
// job runs suites in steps of its own (the kit suites, the booted-server checks),
// and a loop over its `node scripts/test-*.js` lines fails a third of them only
// because it starts no server. This reads the job from deploy.yml through the
// same reader the workflow guards use (expandedDeployWorkflow), so a step added
// there runs here with no edit.
//
// How each step is treated:
//   - env: a clean base (PATH, HOME, a temp RUNNER_TEMP, and CI=true on Linux
//     only: see CI_HOST), then the job's
//     env, then the step's. Secrets read blank, so the run is the one CI makes
//     for a fork PR (`github.event.pull_request.head.repo.fork` reads true, and
//     the cost table is optional); --with-secrets reads `${{ secrets.X }}` from
//     this shell's X (export UPSTREAM_COSTS_JSON to run as a push does).
//   - a step that installs with pip gets a Python virtual environment of the
//     run's own first on PATH (pipStepEnv): a system Python marked externally
//     managed refuses the install the step makes on a CI runner.
//   - every step runs in a process group of its own, and a step past its
//     timeout-minutes is killed as a group, so a server or helper it started
//     in the background goes with it.
//   - the free-mode server step (its run boots `node src/server.js &`) runs in
//     the background on a free port below 32768, with every file store in a
//     temp directory of its own (scripts/lib/own-stores.js), so it never shares
//     a /tmp store with another local boot; every `localhost:3000`,
//     `127.0.0.1:3000` and `PORT=3000` in every step is rewritten to that port,
//     and TARGET_URL names it for every step. `sudo` becomes `sudo -n`.
//   - `if:` is evaluated for success(), failure(), always() and cancelled();
//     a step after a failure runs only when its `if:` says so (or --keep-going).
//   - a step is skipped only by a rule in SKIP_RULES, listed with its reason by
//     --list. A step no rule covers and the runner cannot evaluate stops the plan.
// scripts/test-run-test-job.js holds --list to the workflow: every run step that
// calls a test is planned to run, never skipped.
import { readFileSync, writeFileSync, mkdtempSync, openSync, closeSync, rmSync, existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { expandWorkflow, rawDeployWorkflow } from "../lib/ci-workflow.js";
import { ownStoreEnv } from "../lib/own-stores.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CI_PORT = 3000;
const PORT_FLOOR = 20000; // below Linux's ephemeral range (32768+) and macOS's (49152+)
const PORT_CEIL = 32767;

/** Steps that cannot run locally, each with the rule that says so. Order matters: first match wins. */
export const SKIP_RULES = [
  {
    id: "action",
    reason: "a GitHub action (checkout, setup-node, cache, artifact upload or download): the local checkout and node stand in",
    match: (s) => typeof s.uses === "string" && /^actions\/(checkout|setup-node|cache|upload-artifact|download-artifact)@/.test(s.uses),
  },
  {
    id: "install",
    reason: "dependency install (npm ci, apt-get): node_modules is the shared install and is never reinstalled through",
    match: (s) => typeof s.run === "string" && s.run.trim().split("\n").every((l) => /^\s*(#.*)?$/.test(l) || /^\s*(sudo\s+)?(npm\s+(ci|install)|apt-get\s+(update|install))\b/.test(l)),
  },
];

/**
 * CI=true only on the runner's OS. Under CI a suite requires what the Linux
 * runner has (the thread's /proc schedstat, scripts/lib/ours-clock.js); on
 * another OS the suites run as a local run does, reading the thread CPU clock.
 */
export const CI_HOST = process.platform === "linux";

/** The CI shell for a run step with no `shell:` (GitHub's documented default on Linux). */
const BASH = ["bash", ["--noprofile", "--norc", "-e"]];

const TEST_CALL = /scripts\/test-[\w.-]+\.(?:m?js|sh)/g;
/** The test scripts one step's run text calls. */
export function testCalls(run) {
  return [...new Set(String(run || "").match(TEST_CALL) || [])];
}

const SERVER_STEP = /node src\/server\.js\s*&/;

/** Evaluate a step's `if:` against the job's state; null when it is not one this runner knows. */
export function evalIf(expr, failed) {
  if (expr === undefined || expr === null) return !failed;
  const e = String(expr).replace(/^\$\{\{\s*|\s*\}\}$/g, "").trim();
  const known = { "success()": !failed, "failure()": failed, "always()": true, "!cancelled()": true, "cancelled()": false };
  return e in known ? known[e] : null;
}

/**
 * The contexts an expression may read. A run with secrets blank is the run CI
 * makes for a fork PR (no secret reaches it), so the fork flag reads true there
 * and false with --with-secrets. Every other context reads blank.
 */
function contextValue(path, withSecrets) {
  if (path === "github.event.pull_request.head.repo.fork") return !withSecrets;
  return "";
}

/** One `${{ }}` body: a context, a 'literal', or `a && 'x' || 'y'` over those. */
function evalExpression(inner, withSecrets, env) {
  const sec = /^secrets\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(inner);
  if (sec) return withSecrets ? env[sec[1]] ?? "" : "";
  const term = (t) => { t = t.trim(); const lit = /^'([^']*)'$/.exec(t); return lit ? lit[1] : /^[\w.-]+$/.test(t) ? contextValue(t, withSecrets) : ""; };
  const tern = /^(.+?)\s*&&\s*(.+?)\s*\|\|\s*(.+)$/.exec(inner);
  const v = tern ? (term(tern[1]) && term(tern[2])) || term(tern[3]) : term(inner);
  return v === true ? "true" : v === false ? "" : String(v);
}

/** Fill `${{ ... }}`: secrets from the shell with --with-secrets, the contexts above, the rest blank. */
export function fillExpressions(text, { withSecrets = false, env = process.env } = {}) {
  return String(text).replace(/\$\{\{\s*([^}]*?)\s*\}\}/g, (_, inner) => evalExpression(inner, withSecrets, env));
}

/**
 * Rewrite the CI port in run text or an env value, and make every `sudo`
 * non-interactive (`sudo -n`): the runner's passwordless sudo is a prompt on a
 * workstation, and a diagnostic step's `|| true` then reads the refusal.
 */
export function rewritePort(text, port) {
  return String(text)
    .replace(/(^|[\s;&|(])sudo\s+(?!-n\b)/gm, "$1sudo -n ")
    .replace(new RegExp(`\\b(localhost|127\\.0\\.0\\.1):${CI_PORT}\\b`, "g"), `$1:${port}`)
    .replace(new RegExp(`\\bPORT=${CI_PORT}\\b`, "g"), `PORT=${port}`);
}

/**
 * The plan for one job: { job, env, steps: [{ index, name, action, rule?, reason?, if?, run?, env?, tests }] }.
 * action is "run", "server" or "skip". Throws on a job or step this runner cannot mirror.
 */
export function planJob(jobName = "test", workflowText = rawDeployWorkflow(), root = new URL("../../", import.meta.url)) {
  const wf = load(expandWorkflow(workflowText, root).text) || {};
  const job = wf.jobs?.[jobName];
  if (!job) throw new Error(`deploy.yml has no job "${jobName}"`);
  if (job.services) throw new Error(`job ${jobName} needs services (${Object.keys(job.services).join(", ")}): run its lane with bash scripts/ci/run-step.sh and your own Redis/Postgres`);
  if (job.strategy?.matrix) throw new Error(`job ${jobName} is a matrix (shards): run its lane with bash scripts/ci/run-step.sh`);
  const steps = (job.steps || []).map((s, index) => {
    const name = s.name || s.uses || String(s.run || "").split("\n")[0];
    const base = { index, name, if: s.if, tests: testCalls(s.run) };
    const rule = SKIP_RULES.find((r) => r.match(s));
    if (rule) return { ...base, action: "skip", rule: rule.id, reason: rule.reason };
    if (s.uses) throw new Error(`step ${index} (${name}) uses ${s.uses}, which no skip rule covers: add a rule with its reason to SKIP_RULES`);
    if (typeof s.run !== "string") throw new Error(`step ${index} (${name}) has neither run nor uses`);
    if (s.shell || s["working-directory"]) throw new Error(`step ${index} (${name}) sets shell or working-directory, which this runner does not mirror yet`);
    if (s.if !== undefined && evalIf(s.if, false) === null) throw new Error(`step ${index} (${name}) has if: ${s.if}, which this runner cannot evaluate`);
    return { ...base, action: SERVER_STEP.test(s.run) ? "server" : "run", run: s.run, env: s.env || {}, timeoutMinutes: s["timeout-minutes"] };
  });
  return { job: jobName, env: job.env || {}, steps };
}

async function portFree(port) {
  for (const host of ["127.0.0.1", "::"]) {
    const ok = await new Promise((resolve) => {
      const srv = createServer();
      srv.once("error", () => resolve(false));
      srv.listen(port, host, () => srv.close(() => resolve(true)));
    });
    if (!ok) return false;
  }
  return true;
}

/** A port below 32768 that nothing holds on either address family. */
async function freeLowPort() {
  const start = PORT_FLOOR + Math.floor(Math.random() * (PORT_CEIL - PORT_FLOOR));
  for (let i = 0; i <= PORT_CEIL - PORT_FLOOR; i++) {
    const p = PORT_FLOOR + ((start - PORT_FLOOR + i) % (PORT_CEIL - PORT_FLOOR + 1));
    if (await portFree(p)) return p;
  }
  throw new Error(`no free port in ${PORT_FLOOR}-${PORT_CEIL}`);
}

function parseArgs(argv) {
  const o = { job: "test", only: [], list: false, json: false, keepGoing: false, withSecrets: false, workflow: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") o.list = true;
    else if (a === "--json") o.json = true;
    else if (a === "--keep-going") o.keepGoing = true;
    else if (a === "--with-secrets") o.withSecrets = true;
    else if (a === "--job" || a === "--lane") o.job = argv[++i];
    else if (a === "--only") o.only.push(String(argv[++i] || "").toLowerCase());
    else if (a === "--workflow") o.workflow = argv[++i];
    else if (a === "-h" || a === "--help") { console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 9).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(0); }
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

function printPlan(plan) {
  console.log(`job ${plan.job}: ${plan.steps.length} steps`);
  for (const s of plan.steps) {
    const tag = s.action === "skip" ? `skip (${s.rule})` : s.action;
    console.log(`${String(s.index).padStart(3)}  ${tag.padEnd(15)} ${s.name}${s.if !== undefined ? `  [if: ${String(s.if).replace(/\s+/g, " ")}]` : ""}`);
    for (const t of s.tests) console.log(`${" ".repeat(21)}${t}`);
  }
  console.log("\nskip rules:");
  for (const r of SKIP_RULES) console.log(`  ${r.id}: ${r.reason}`);
}

function baseEnv(runnerTemp) {
  const keep = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SHELL", "TERM"];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.PATH = `${dirname(process.execPath)}:${env.PATH || "/usr/bin:/bin"}`;
  return { ...env, ...(CI_HOST ? { CI: "true" } : {}), RUNNER_TEMP: runnerTemp, GITHUB_WORKSPACE: ROOT };
}

/** True for a step whose script installs a Python package with pip. */
export const stepInstallsWithPip = (run) => /\bpython3 -m pip install\b/.test(String(run || ""));

/**
 * A Python environment of the run's own for a step that installs with pip.
 * A system Python marked externally managed (PEP 668: Homebrew's, a recent
 * Debian's) refuses `pip install`, so the step's python3 is a virtual
 * environment under RUNNER_TEMP, first on PATH; the step's own script is run
 * as written. Returns the env to merge ({} when python3 has no venv module:
 * the step then runs against the system Python, as on a CI runner).
 */
export function pipStepEnv(env, runnerTemp, { run = spawnSync } = {}) {
  const dir = join(runnerTemp, "python-venv");
  if (!existsSync(join(dir, "bin", "python3"))) {
    const made = run("python3", ["-m", "venv", dir], { env, stdio: "ignore", timeout: 120_000 });
    if (!made || made.status !== 0) return {};
  }
  return { PATH: `${join(dir, "bin")}:${env.PATH || ""}`, VIRTUAL_ENV: dir };
}

/** The server step's environment: the job's, then a store directory of its
 *  own (after the base, so no inherited store path is shared), then the step's. */
export function serverStepEnv(base, stepEnv = {}, stores = ownStoreEnv("run-test-job")) {
  return { ...base, ...stores, ...stepEnv };
}

/** Run one step's script in a process group of its own (detached), so a
 *  timeout kills the group: the shell and everything it started. `timedOut`
 *  reads true once the timeout fired. */
export function runBash(script, env, { logFd = null, timeoutMs = 0, cwd = ROOT } = {}) {
  const child = spawn(BASH[0], [...BASH[1], script], { cwd, env, detached: true, stdio: logFd === null ? ["ignore", "inherit", "inherit"] : ["ignore", logFd, logFd] });
  const state = { timedOut: false };
  const done = new Promise((resolve) => {
    let timer = null;
    if (timeoutMs) timer = setTimeout(() => { state.timedOut = true; try { process.kill(-child.pid, "SIGKILL"); } catch {} }, timeoutMs);
    child.on("exit", (code, signal) => { if (timer) clearTimeout(timer); resolve(code ?? (signal ? 128 : 1)); });
  });
  return { child, done, state };
}

async function waitHealthy(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const plan = planJob(o.job, o.workflow ? readFileSync(o.workflow, "utf8") : rawDeployWorkflow());
  if (o.list) {
    if (o.json) console.log(JSON.stringify({ job: plan.job, skipRules: SKIP_RULES.map(({ id, reason }) => ({ id, reason })), steps: plan.steps.map(({ run, env, ...s }) => s) }, null, 1));
    else printPlan(plan);
    return 0;
  }

  const tmp = mkdtempSync(join(tmpdir(), "run-test-job-"));
  const port = await freeLowPort();
  const target = `http://127.0.0.1:${port}`;
  const jobEnv = {};
  for (const [k, v] of Object.entries(plan.env)) jobEnv[k] = rewritePort(fillExpressions(v, o), port);
  const base = { ...baseEnv(tmp), ...jobEnv, TARGET_URL: target };
  const serverLog = join(tmp, "server.log");
  let serverPgid = null;
  const stopServer = () => {
    if (serverPgid === null) return;
    try { process.kill(-serverPgid, "SIGTERM"); } catch {}
    const pg = serverPgid;
    serverPgid = null;
    setTimeout(() => { try { process.kill(-pg, "SIGKILL"); } catch {} }, 3000).unref();
  };
  // A step runs in its own process group, so a Ctrl-C at the terminal does not
  // reach it: the runner ends the running step's group with its own.
  let stepPgid = null;
  const stopStep = () => { if (stepPgid !== null) { try { process.kill(-stepPgid, "SIGKILL"); } catch {} stepPgid = null; } };
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopStep(); stopServer(); process.exit(130); });
  process.on("exit", () => { stopStep(); stopServer(); });

  const selected = (s) => s.action === "server" || !o.only.length || o.only.some((t) => s.name.toLowerCase().includes(t));
  const results = [];
  let failed = false;
  console.log(`run-test-job: job ${plan.job}, server port ${port}, RUNNER_TEMP ${tmp}${o.withSecrets ? ", secrets from this shell" : ", secrets blank (the fork-PR run)"}${CI_HOST ? ", CI=true" : `, CI unset on ${process.platform} (CI_HOST)`}`);
  for (const s of plan.steps) {
    if (s.action === "skip") { results.push({ s, status: "skipped", why: s.rule }); continue; }
    if (!selected(s)) { results.push({ s, status: "skipped", why: "--only" }); continue; }
    // --keep-going runs a step as if nothing had failed, and a failure() step once something has.
    const go = o.keepGoing ? evalIf(s.if, false) || evalIf(s.if, failed) : evalIf(s.if, failed);
    if (!go) { results.push({ s, status: "skipped", why: failed ? "after a failure" : "if: false" }); continue; }
    const stepEnv = {};
    for (const [k, v] of Object.entries(s.env)) stepEnv[k] = rewritePort(fillExpressions(v, o), port);
    const env = s.action === "server" ? serverStepEnv(base, stepEnv) : { ...base, ...stepEnv };
    if (stepInstallsWithPip(s.run)) Object.assign(env, pipStepEnv(env, tmp));
    const script = join(tmp, `step-${s.index}.sh`);
    writeFileSync(script, rewritePort(fillExpressions(s.run, o), port));
    console.log(`\n==> [${s.index}] ${s.name}`);
    const t0 = Date.now();
    let code;
    if (s.action === "server") {
      const fd = openSync(serverLog, "a");
      const { child, done } = runBash(script, env, { logFd: fd });
      serverPgid = child.pid;
      code = await done;
      closeSync(fd);
      // CI's own wait is 20 s; a cold local boot can take longer, so the runner waits on.
      if (code === 0 && !(await waitHealthy(port, 120_000))) code = 1;
      console.log(code === 0 ? `server up on ${target} (log ${serverLog})` : `server did not come up: see ${serverLog}`);
    } else {
      const run = runBash(script, env, { timeoutMs: s.timeoutMinutes ? s.timeoutMinutes * 60_000 : 0 });
      stepPgid = run.child.pid;
      code = await run.done;
      stepPgid = null;
      if (run.state.timedOut) console.log(`step ${s.index} passed its ${s.timeoutMinutes} min timeout: its process group was killed`);
    }
    const secs = Math.round((Date.now() - t0) / 1000);
    results.push({ s, status: code === 0 ? "ok" : "failed", code, secs });
    if (code !== 0) failed = true;
  }
  stopServer();

  const ran = results.filter((r) => r.status === "ok" || r.status === "failed");
  const bad = results.filter((r) => r.status === "failed");
  console.log(`\nrun-test-job summary (job ${plan.job}): ${ran.length} ran, ${results.length - ran.length} skipped, ${bad.length} failed`);
  for (const r of results) {
    const head = r.status === "skipped" ? `skip  (${r.why})` : `${r.status === "ok" ? "ok  " : "FAIL"}  exit ${r.code}, ${r.secs}s`;
    console.log(`  [${String(r.s.index).padStart(2)}] ${head.padEnd(28)} ${r.s.name}`);
  }
  if (!bad.length) rmSync(tmp, { recursive: true, force: true });
  else console.log(`logs kept in ${tmp}`);
  return bad.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => process.exit(code), (e) => { console.error(`run-test-job: ${e.message}`); process.exit(2); });
}
