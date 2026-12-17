#!/usr/bin/env node
// Runs one deploy.yml job's steps locally, in order, the way CI runs them.
//
//   node scripts/ci/run-test-job.js                 the `test` job, every step
//   node scripts/ci/run-test-job.js --list [--json] the plan: what runs, what is skipped and why
//   node scripts/ci/run-test-job.js --only <text>   only steps whose name holds <text> (the server still boots)
//   node scripts/ci/run-test-job.js --job <name>    another job (every matrix shard in turn; --shard N for one)
//   node scripts/ci/run-test-job.js --all-lanes     every test lane publish-gate waits on, shard by shard
//   node scripts/ci/run-test-job.js --keep-going    run every step after a failure too (and every lane after a failed one)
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
//   - a step that adds a pinned test package to node_modules (npm install --no-save
//     name@version) is not run, and the package is put in place when it is missing
//     (placePinned): its own tarball, unpacked, with no other package touched. A
//     node_modules that is a symlink is another checkout's and is never written:
//     the step fails there and names what is missing.
//   - origin/main is fetched before the first step: suites compare this tree with
//     it, and a checkout on a runner always has the current one.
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
//     and TARGET_URL names it for every step but one that boots a server of its
//     own on CI (ownBootStep). `sudo` becomes `sudo -n`.
//   - services: a job that lists redis or postgres gets the runner's own, started
//     once per run in a temp directory on free ports below 32768 (redis-server with
//     appendonly yes; initdb + pg_ctl with user postgres, trust auth, a socket
//     directory of its own), and every `127.0.0.1:6379` / `:5432` in the job's
//     steps and env is rewritten to them. Nothing else ever reads those servers.
//   - a matrix job runs once per `matrix.shard` value, each shard with its own
//     RUNNER_TEMP (the lane runner's shard counter lives there) and server port;
//     `${{ matrix.shard }}` and `matrix.shard == N` read that shard.
//   - GITHUB_ENV, GITHUB_OUTPUT, GITHUB_PATH and GITHUB_STEP_SUMMARY are files
//     under RUNNER_TEMP; what a step appends to GITHUB_ENV is in the env of every
//     later step of its job, as on a runner.
//   - `if:` is evaluated for success(), failure(), always() and cancelled();
//     a step after a failure runs only when its `if:` says so (or --keep-going).
//   - a step is skipped only by a rule in SKIP_RULES, listed with its reason by
//     --list. A step no rule covers and the runner cannot evaluate stops the plan.
// scripts/test-run-test-job.js holds --list to the workflow for EVERY lane job and
// shard: every run step that calls a test is planned to run, never skipped.
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, mkdirSync, openSync, closeSync, rmSync, existsSync, lstatSync, cpSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createServer, connect } from "node:net";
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
  {
    id: "live-purchase",
    reason: "a live purchase from the CI burner wallet (BURNER_KEY in its env): it runs on CI push runs only and never on a workstation",
    // A step that blanks BURNER_KEY (the secretless steps write BURNER_KEY: "")
    // holds no key and buys nothing: it runs here like any other step.
    match: (s) => Object.hasOwn(s.env || {}, "BURNER_KEY") && String(s.env.BURNER_KEY ?? "").trim() !== "",
  },
  {
    // The pins name Linux x86_64 wheels by sha256 (the runner's own platform),
    // so on another OS pip finds no wheel the hashes allow. The pins stay as
    // they are: the step runs on a Linux host, and elsewhere the suites that
    // read REAL_CLIENT_PYTHON use the host's python3 and name each client it
    // lacks (scripts/test-402-real-clients.js fails on a missing one only
    // under CI, which a Linux host sets).
    id: "linux-pinned-wheels",
    reason: "a pip install of wheels pinned by sha256 for Linux x86_64 (--require-hashes, --only-binary): run on a Linux host only; on another OS no pinned wheel matches the platform, and the host's python3 stands in",
    match: (s) => !CI_HOST && typeof s.run === "string" && /\bpip install\b[^\n]*--only-binary=:all:[^\n]*--require-hashes\b/.test(s.run),
  },
  {
    id: "system-packages",
    reason: "the runner image's system packages (scripts/ci-apt-install.sh: ffmpeg, Playwright Chromium): the host's own ffmpeg and Playwright browser stand in",
    match: (s) => typeof s.run === "string" && /^\s*bash scripts\/ci-apt-install\.sh\b/.test(s.run.trim()),
  },
];

/** The test lanes: every job publish-gate waits on, except the marker and tree gates. */
export function laneJobs(workflowText = rawDeployWorkflow()) {
  const wf = load(workflowText) || {};
  const needs = [].concat(wf.jobs?.["publish-gate"]?.needs || []);
  return needs.filter((n) => n !== "markers" && n !== "tree-gate");
}

/** The shards of a job: its `matrix.shard` values, or [null] for a job with no matrix. */
export function jobShards(jobName, workflowText = rawDeployWorkflow()) {
  const job = (load(workflowText) || {}).jobs?.[jobName];
  if (!job) throw new Error(`deploy.yml has no job "${jobName}"`);
  const m = job.strategy?.matrix;
  if (!m) return [null];
  const keys = Object.keys(m).filter((k) => k !== "include" && k !== "exclude");
  if (keys.length !== 1 || keys[0] !== "shard" || m.include || m.exclude) throw new Error(`job ${jobName} has a matrix other than one shard list (${keys.join(", ")}): this runner mirrors matrix.shard only`);
  return [...m.shard];
}

/** The service images this runner can stand in for, by name on any registry (CI reads them from a mirror, scripts/lib/ci-images.js). */
export const SERVICES = { redis: /^(?:[\w.-]+\/)*redis[:@]/, postgres: /^(?:[\w.-]+\/)*postgres[:@]/ };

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
export function evalIf(expr, failed, ctx = {}) {
  if (expr === undefined || expr === null) return !failed;
  const e = String(expr).replace(/^\$\{\{\s*|\s*\}\}$/g, "").trim();
  const known = { "success()": !failed, "failure()": failed, "always()": true, "!cancelled()": true, "cancelled()": false };
  if (e in known) return known[e];
  // `matrix.shard == N` (a step of one shard): read against the shard being run, and
  // like any bare condition on a runner it also needs nothing to have failed.
  const m = /^matrix\.shard\s*(==|!=)\s*'?(\d+)'?$/.exec(e);
  if (m && ctx.shard !== undefined && ctx.shard !== null) return !failed && ((String(ctx.shard) === m[2]) === (m[1] === "=="));
  // `github.ref == / != 'refs/heads/main'`: a local run is never a run on
  // main (it mirrors the dev branch's push run), so a step kept off main runs
  // here and a step for main only does not.
  const ref = /^github\.ref\s*(==|!=)\s*'refs\/heads\/main'$/.exec(e);
  if (ref) return !failed && ref[1] === "!=";
  return null;
}

/**
 * The contexts an expression may read. A run with secrets blank is the run CI
 * makes for a fork PR (no secret reaches it), so the fork flag reads true there
 * and false with --with-secrets. Every other context reads blank.
 */
function contextValue(path, withSecrets, shard) {
  if (path === "github.event.pull_request.head.repo.fork") return !withSecrets;
  if (path === "matrix.shard" && shard !== undefined && shard !== null) return String(shard);
  return "";
}

/** One `${{ }}` body: a context, a 'literal', or `a && 'x' || 'y'` over those. */
function evalExpression(inner, withSecrets, env, shard) {
  const sec = /^secrets\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(inner);
  if (sec) return withSecrets ? env[sec[1]] ?? "" : "";
  const term = (t) => { t = t.trim(); const lit = /^'([^']*)'$/.exec(t); return lit ? lit[1] : /^[\w.-]+$/.test(t) ? contextValue(t, withSecrets, shard) : ""; };
  const tern = /^(.+?)\s*&&\s*(.+?)\s*\|\|\s*(.+)$/.exec(inner);
  const v = tern ? (term(tern[1]) && term(tern[2])) || term(tern[3]) : term(inner);
  return v === true ? "true" : v === false ? "" : String(v);
}

/** Fill `${{ ... }}`: secrets from the shell with --with-secrets, the contexts above, the rest blank. */
export function fillExpressions(text, { withSecrets = false, env = process.env, shard = null } = {}) {
  return String(text).replace(/\$\{\{\s*([^}]*?)\s*\}\}/g, (_, inner) => evalExpression(inner, withSecrets, env, shard));
}

/** Point the CI service addresses (redis 6379, postgres 5432 on the runner's loopback) at the run's own. */
export function rewriteServices(text, services = {}) {
  let out = String(text);
  if (services.redisPort) out = out.replace(/\b(localhost|127\.0\.0\.1):6379\b/g, `127.0.0.1:${services.redisPort}`);
  if (services.postgresPort) out = out.replace(/\b(localhost|127\.0\.0\.1):5432\b/g, `127.0.0.1:${services.postgresPort}`);
  return out;
}

/** KEY=value and KEY<<DELIM ... DELIM lines a step appended to GITHUB_ENV. */
export function parseGithubEnv(text) {
  const out = {};
  const lines = String(text || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const heredoc = /^([A-Za-z_][A-Za-z0-9_]*)<<(.+)$/.exec(lines[i]);
    if (heredoc) {
      const body = [];
      while (++i < lines.length && lines[i] !== heredoc[2]) body.push(lines[i]);
      out[heredoc[1]] = body.join("\n");
      continue;
    }
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(lines[i]);
    if (kv) out[kv[1]] = kv[2];
  }
  return out;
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
 * The job's server step: it boots src/server.js in the background on the CI port
 * (PORT=3000, or no PORT at all) and leaves it running for the later steps. A step
 * that boots a server of its own on another port is an ordinary step (its servers
 * are stopped with the job's other step process groups when the job ends).
 */
export function isServerStep(run) {
  const text = String(run || "");
  if (!/(?:^|[\s;&|(])node(?:\s+--import\s+\S+)*\s+src\/server\.js\b[^\n]*&\s*$/m.test(text) || /\bkill\b/.test(text)) return false;
  const ports = [...text.matchAll(/\bPORT=(\d+)/g)].map((m) => m[1]);
  return ports.every((p) => p === String(CI_PORT));
}

/**
 * The plan for one job (one shard of a matrix job):
 * { job, shard, env, services, steps: [{ index, name, action, rule?, reason?, if?, run?, env?, tests }] }.
 * action is "run", "server" or "skip". Throws on a job or step this runner cannot mirror.
 */
export function planJob(jobName = "test", workflowText = rawDeployWorkflow(), root = new URL("../../", import.meta.url), { shard } = {}) {
  const wf = load(expandWorkflow(workflowText, root).text) || {};
  const job = wf.jobs?.[jobName];
  if (!job) throw new Error(`deploy.yml has no job "${jobName}"`);
  const serviceEnv = {};
  const services = Object.entries(job.services || {}).map(([name, svc]) => {
    const kind = Object.keys(SERVICES).find((k) => SERVICES[k].test(String(svc?.image || "")));
    if (!kind) throw new Error(`job ${jobName} needs service ${name} (${svc?.image}), which this runner cannot stand in for: add it to SERVICES`);
    // The image's own settings (the postgres image's user and database).
    serviceEnv[kind] = { ...(svc?.env || {}) };
    return kind;
  });
  const shards = jobShards(jobName, workflowText);
  if (shards[0] !== null) {
    if (shard === undefined || shard === null) shard = shards[0];
    if (!shards.map(String).includes(String(shard))) throw new Error(`job ${jobName} has shards ${shards.join(", ")}, not ${shard}`);
  } else shard = null;
  const ctx = { shard };
  let servers = 0;
  const steps = (job.steps || []).map((s, index) => {
    const name = s.name || s.uses || String(s.run || "").split("\n")[0];
    const base = { index, name, if: s.if, tests: testCalls(s.run) };
    const rule = SKIP_RULES.find((r) => r.match(s));
    // A setup-node step names the Node major the later steps run on (a lane
    // that tests the published packages on their floor switches to it and back).
    const nodeVersion = rule && /^actions\/setup-node@/.test(String(s.uses || "")) ? setupNodeVersion(s) : null;
    const pinned = rule?.id === "install" ? pinnedPackages(s.run) : [];
    if (rule) return { ...base, action: "skip", rule: rule.id, reason: rule.reason, ...(nodeVersion ? { nodeVersion } : {}), ...(pinned.length ? { pinned } : {}) };
    if (s.uses) throw new Error(`step ${index} (${name}) uses ${s.uses}, which no skip rule covers: add a rule with its reason to SKIP_RULES`);
    if (typeof s.run !== "string") throw new Error(`step ${index} (${name}) has neither run nor uses`);
    if (s.shell || s["working-directory"]) throw new Error(`step ${index} (${name}) sets shell or working-directory, which this runner does not mirror yet`);
    if (s.if !== undefined && evalIf(s.if, false, ctx) === null) throw new Error(`step ${index} (${name}) has if: ${s.if}, which this runner cannot evaluate`);
    const server = isServerStep(s.run);
    if (server && ++servers > 1) throw new Error(`job ${jobName} has more than one step that leaves a server running (step ${index}, ${name}): this runner keeps one`);
    return { ...base, action: server ? "server" : "run", run: s.run, env: s.env || {}, timeoutMinutes: s["timeout-minutes"] };
  });
  return { job: jobName, shard, env: job.env || {}, services: [...new Set(services)], serviceEnv, steps };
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
  const o = { job: "test", jobSet: false, shard: null, allLanes: false, only: [], list: false, json: false, keepGoing: false, withSecrets: false, workflow: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") o.list = true;
    else if (a === "--json") o.json = true;
    else if (a === "--keep-going") o.keepGoing = true;
    else if (a === "--with-secrets") o.withSecrets = true;
    else if (a === "--all-lanes") o.allLanes = true;
    else if (a === "--job" || a === "--lane") { o.job = argv[++i]; o.jobSet = true; }
    else if (a === "--shard") o.shard = argv[++i];
    else if (a === "--only") o.only.push(String(argv[++i] || "").toLowerCase());
    else if (a === "--workflow") o.workflow = argv[++i];
    else if (a === "-h" || a === "--help") { console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 10).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(0); }
    else throw new Error(`unknown argument ${a}`);
  }
  if (o.allLanes && o.jobSet) throw new Error("--all-lanes and --job are two different runs: pick one");
  if (o.shard !== null && o.allLanes) throw new Error("--shard names one shard of one --job");
  return o;
}

/** The (job, shard) runs a command line asks for, in workflow order. */
export function selectedRuns(o, workflowText = rawDeployWorkflow()) {
  const jobs = o.allLanes ? laneJobs(workflowText) : [o.job];
  const runs = [];
  for (const job of jobs) {
    const shards = jobShards(job, workflowText);
    for (const shard of shards) if (o.shard === null || o.shard === undefined || String(shard) === String(o.shard)) runs.push({ job, shard });
  }
  if (!runs.length) throw new Error(`job ${o.job} has no shard ${o.shard}`);
  return runs;
}

const runLabel = (plan) => `${plan.job}${plan.shard !== null && plan.shard !== undefined ? ` shard ${plan.shard}` : ""}`;

function printPlan(plan) {
  console.log(`job ${runLabel(plan)}: ${plan.steps.length} steps${plan.services.length ? ` (services: ${plan.services.join(", ")}, the runner's own)` : ""}`);
  for (const s of plan.steps) {
    const tag = s.action === "skip" ? `skip (${s.rule})` : s.action;
    console.log(`${String(s.index).padStart(3)}  ${tag.padEnd(24)} ${s.name}${s.if !== undefined ? `  [if: ${String(s.if).replace(/\s+/g, " ")}]` : ""}`);
    for (const t of s.tests) console.log(`${" ".repeat(30)}${t}`);
  }
}

/** The base environment of a job's steps. A runner starts every job with a
 *  /tmp of its own; a workstation's /tmp is shared by every job and every
 *  earlier run, so a server a step boots itself (with no store variables of
 *  its own) would open another job's or a stale run's SQLite files there (a
 *  WAL index left by another process reads as a disk I/O error). Each job
 *  gets its own data root under RUNNER_TEMP (AGENT402_DATA_DIR, src/data-root.js),
 *  marked as the job's in AGENT402_JOB_DATA_DIR so a suite's own-stats pin
 *  (scripts/lib/own-stats.js) still gives each suite a root of its own, as on
 *  a runner where the variable is unset. */
export function baseEnv(runnerTemp) {
  const keep = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SHELL", "TERM"];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.PATH = `${dirname(process.execPath)}:${env.PATH || "/usr/bin:/bin"}`;
  const dataDir = join(runnerTemp, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return { ...env, ...(CI_HOST ? { CI: "true" } : {}), RUNNER_TEMP: runnerTemp, GITHUB_WORKSPACE: ROOT, AGENT402_DATA_DIR: dataDir, AGENT402_JOB_DATA_DIR: dataDir };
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

/** The exact name@version packages an `npm install --no-save` step adds beside the lockfile's. */
export function pinnedPackages(run) {
  const out = [];
  for (const line of String(run || "").split("\n")) {
    if (!/^\s*npm\s+install\b.*\s--no-save\b/.test(line)) continue;
    for (const m of line.matchAll(/\s((?:@[\w.-]+\/)?[\w.-]+)@(\d+\.\d+\.\d+)(?=\s|$)/g)) out.push({ name: m[1], version: m[2] });
  }
  return out;
}

/**
 * Have one pinned test package in `root`/node_modules. Returns { ok, note }.
 * Only the package's own directory is written, and never through a symlink.
 */
export function placePinned({ name, version }, tmp, { root = ROOT, run = spawnSync } = {}) {
  const modules = join(root, "node_modules"), dir = join(modules, ...name.split("/"));
  let have = null;
  try { have = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version; } catch { /* not installed */ }
  if (have === version) return { ok: true, note: `${name}@${version} is installed` };
  const found = have ? `${name}@${have} is installed` : `${name} is not installed`;
  let own = false;
  try { own = lstatSync(modules).isDirectory(); } catch { /* no node_modules */ }
  if (!own) return { ok: false, note: `${found} and the step pins ${version}; node_modules is not this checkout's own directory, so it is left as it is` };
  const work = mkdtempSync(join(tmp, "pinned-"));
  const packed = run("npm", ["pack", `${name}@${version}`, "--ignore-scripts", "--silent"], { cwd: work, encoding: "utf8", timeout: 120_000 });
  const file = packed?.status === 0 ? readdirSync(work).find((f) => f.endsWith(".tgz")) : null;
  if (!file || run("tar", ["-xzf", file], { cwd: work }).status !== 0) return { ok: false, note: `${found} and ${name}@${version} could not be fetched` };
  rmSync(dir, { recursive: true, force: true });
  cpSync(join(work, "package"), dir, { recursive: true });
  return { ok: true, note: `${name}@${version} put in node_modules` };
}

/** Bring origin/main up to date; false when the remote could not be read.
 *  An origin that is another local checkout (a clone of a clone, as a gate's
 *  fresh clone is) may hold a main branch of its own that was never moved: its
 *  own origin/main is the current one, so when that is ahead it is taken. */
export function refreshMain({ root = ROOT, run = spawnSync } = {}) {
  const git = (args, o = {}) => run("git", args, { cwd: root, stdio: "ignore", timeout: 60_000, ...o });
  if (git(["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"])?.status !== 0) return false;
  const url = String(git(["remote", "get-url", "origin"], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" })?.stdout || "").trim();
  if (!/^(\/|\.|file:\/\/)/.test(url)) return true; // a network remote's main is its own
  if (git(["fetch", "--quiet", "--no-tags", "origin", "refs/remotes/origin/main"])?.status !== 0) return true; // that checkout tracks no remote main
  const ahead = git(["merge-base", "--is-ancestor", "refs/remotes/origin/main", "FETCH_HEAD"])?.status === 0;
  if (ahead) git(["update-ref", "refs/remotes/origin/main", "FETCH_HEAD"]);
  return true;
}

/**
 * Why a suite that compares this tree with origin/main may not read it here, or
 * null: outside GitHub Actions (whose checkout is current) the copy is fetched
 * first, and one that cannot be is refused rather than compared with stale.
 */
export function mainRefusal({ root = ROOT, env = process.env, run = spawnSync } = {}) {
  if (env.GITHUB_ACTIONS === "true") return null;
  if (run("git", ["remote", "get-url", "origin"], { cwd: root, stdio: "ignore" })?.status !== 0) return null; // no remote to be behind
  return refreshMain({ root, run }) ? null : "origin/main could not be fetched, so this checkout's copy may be stale";
}

/** True for a step that runs one script, names no TARGET_URL, and whose script
 *  boots a server of its own when TARGET_URL is unset (it reads the variable
 *  with no fallback and calls bootServer). On CI that step measures its own
 *  boot, with the switches it sets (the wrap check turns Lightning on), so the
 *  runner leaves TARGET_URL out of its environment, as CI does. */
export function ownBootStep(run, { root = ROOT, read = readFileSync } = {}) {
  const text = String(run || "").trim();
  if (/TARGET_URL/.test(text)) return false;
  const m = /^node (scripts\/[\w.-]+\.js)(?:\s+[^;&|\n]*)?$/.exec(text);
  if (!m) return false;
  let src;
  try { src = read(join(root, m[1]), "utf8"); } catch { return false; }
  return /bootServer\(/.test(src) && /=\s*process\.env\.TARGET_URL;/.test(src);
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

/**
 * The Node version a setup-node step asks for: its `node-version`, or the
 * contents of its `node-version-file` (CI reads .nvmrc, the version
 * production runs), read from the repository root. Null when it names
 * neither, or the file cannot be read.
 */
export function setupNodeVersion(step, { root = ROOT, read = readFileSync } = {}) {
  const w = step?.with || {};
  if (w["node-version"] !== undefined) return String(w["node-version"]);
  if (typeof w["node-version-file"] === "string" && w["node-version-file"]) {
    try { return String(read(join(root, w["node-version-file"]), "utf8")).trim().replace(/^v/, "") || null; } catch { return null; }
  }
  return null;
}

/**
 * The bin directory of a local Node whose major is `version` (a setup-node
 * step's node-version), from nvm's install tree or the running Node itself;
 * null when this machine has none. The newest patch of that major wins.
 */
export function localNodeBin(version, { nvmDir = join(process.env.HOME || "", ".nvm", "versions", "node"), current = process.version, execPath = process.execPath, list = readdirSync } = {}) {
  const major = String(version).trim().replace(/^v/, "").split(".")[0];
  if (!/^\d+$/.test(major)) return null;
  if (current.replace(/^v/, "").split(".")[0] === major) return dirname(execPath);
  let names = [];
  try { names = list(nvmDir).filter((n) => new RegExp(`^v${major}\\.\\d+\\.\\d+$`).test(n)); } catch { names = []; }
  if (!names.length) return null;
  const key = (n) => n.slice(1).split(".").map(Number);
  names.sort((a, b) => { const x = key(a), y = key(b); return x[1] - y[1] || x[2] - y[2]; });
  return join(nvmDir, names.at(-1), "bin");
}

/** True once something answers a TCP connect on 127.0.0.1:port. */
async function tcpUp(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const up = await new Promise((resolve) => {
      const c = connect({ host: "127.0.0.1", port });
      c.once("connect", () => { c.destroy(); resolve(true); });
      c.once("error", () => resolve(false));
    });
    if (up) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/**
 * The run's own Redis and Postgres for one job (CI gives every job fresh service
 * containers, so every job here gets fresh servers too). Each lives under `dir`, on
 * a free port below 32768; Redis with appendonly on, Postgres with user postgres and
 * trust auth (CI's password is then never read) and a socket directory of its own.
 * Returns { redisPort?, postgresPort?, stop() }.
 */
export async function startServices(kinds, dir, { spawnFn = spawn, run = spawnSync, serviceEnv = {} } = {}) {
  const out = { stops: [] };
  out.stop = () => { for (const f of out.stops.splice(0).reverse()) { try { f(); } catch {} } };
  try {
    if (kinds.includes("redis")) {
      const port = await freeLowPort();
      const rdir = join(dir, "redis");
      mkdirSync(rdir, { recursive: true });
      const child = spawnFn("redis-server", ["--port", String(port), "--bind", "127.0.0.1", "--appendonly", "yes", "--dir", rdir, "--save", ""], { stdio: "ignore", detached: true });
      out.stops.push(() => { try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} } });
      if (!(await tcpUp(port, 20_000))) throw new Error(`redis-server did not answer on port ${port} (is redis-server on PATH?)`);
      out.redisPort = port;
    }
    if (kinds.includes("postgres")) {
      const port = await freeLowPort();
      const data = join(dir, "pg");
      // A short socket directory: a Unix socket path has a ~100 byte limit.
      const sock = mkdtempSync(join(tmpdir(), "pgs-"));
      // The postgres image's settings: POSTGRES_USER (default postgres) is the
      // superuser, POSTGRES_DB (default the user's name) is created. Trust auth,
      // so a password in the job's URLs is accepted and never read.
      const pgUser = String(serviceEnv.postgres?.POSTGRES_USER || "postgres");
      const pgDb = String(serviceEnv.postgres?.POSTGRES_DB || pgUser);
      const init = run("initdb", ["-D", data, "-U", pgUser, "--auth=trust", "-E", "UTF8", "--no-instructions"], { encoding: "utf8" });
      if (!init || init.status !== 0) throw new Error(`initdb failed (is initdb on PATH?): ${String(init?.stderr || init?.error || "").slice(0, 300)}`);
      const started = run("pg_ctl", ["-D", data, "-l", join(dir, "pg.log"), "-w", "-o", `-p ${port} -k ${sock} -c listen_addresses=127.0.0.1 -c fsync=off`, "start"], { encoding: "utf8" });
      out.stops.push(() => { run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"], { stdio: "ignore" }); rmSync(sock, { recursive: true, force: true }); });
      if (!started || started.status !== 0) throw new Error(`pg_ctl start failed: ${String(started?.stderr || started?.error || "").slice(0, 300)}`);
      if (pgDb !== "postgres") {
        const made = run("createdb", ["-h", "127.0.0.1", "-p", String(port), "-U", pgUser, pgDb], { encoding: "utf8" });
        if (!made || made.status !== 0) throw new Error(`createdb ${pgDb} failed: ${String(made?.stderr || made?.error || "").slice(0, 300)}`);
      }
      out.postgresPort = port;
    }
  } catch (e) { out.stop(); throw e; }
  return out;
}

/**
 * Run one job (one shard) in order. Returns { label, results, failed }.
 * `o` carries keepGoing, withSecrets and only.
 */
async function runJob(plan, o) {
  const tmp = mkdtempSync(join(tmpdir(), "run-test-job-"));
  const port = await freeLowPort();
  const target = `http://127.0.0.1:${port}`;
  const label = runLabel(plan);
  const fill = (v) => fillExpressions(v, { withSecrets: o.withSecrets, shard: plan.shard });
  let services = { stop() {} };
  if (plan.services.length) services = await startServices(plan.services, join(tmp, "services"), { serviceEnv: plan.serviceEnv || {} });
  const rewrite = (v) => rewriteServices(rewritePort(fill(v), port), services);
  const ghFiles = { GITHUB_ENV: join(tmp, "github-env"), GITHUB_OUTPUT: join(tmp, "github-output"), GITHUB_PATH: join(tmp, "github-path"), GITHUB_STEP_SUMMARY: join(tmp, "step-summary") };
  for (const f of Object.values(ghFiles)) writeFileSync(f, "");
  const jobEnv = {};
  for (const [k, v] of Object.entries(plan.env)) jobEnv[k] = rewrite(v);
  let base = { ...baseEnv(tmp), ...ghFiles, ...jobEnv, TARGET_URL: target };
  const serverLog = join(tmp, "server.log");
  let serverPgid = null;
  // Every step's process group: a step may leave a server of its own running
  // (as on a runner, where the job's end stops it); the job's end stops them here.
  const groups = [];
  const stopGroups = () => {
    for (const pg of groups.splice(0)) { try { process.kill(-pg, "SIGTERM"); } catch {} setTimeout(() => { try { process.kill(-pg, "SIGKILL"); } catch {} }, 3000).unref(); }
    serverPgid = null;
  };
  CLEANUP.add(stopGroups);
  CLEANUP.add(services.stop);

  const selected = (s) => s.action === "server" || !o.only.length || o.only.some((t) => s.name.toLowerCase().includes(t));
  const results = [];
  let failed = false;
  console.log(`\n######## run-test-job: job ${label}, server port ${port}, RUNNER_TEMP ${tmp}${services.redisPort ? `, redis :${services.redisPort}` : ""}${services.postgresPort ? `, postgres :${services.postgresPort}` : ""}${o.withSecrets ? ", secrets from this shell" : ", secrets blank (the fork-PR run)"}${CI_HOST ? ", CI=true" : `, CI unset on ${process.platform} (CI_HOST)`}`);
  try {
    for (const s of plan.steps) {
      if (s.action === "skip") {
        if (s.nodeVersion) {
          // setup-node: later steps run on this major, from a local install.
          const bin = localNodeBin(s.nodeVersion);
          if (!bin) { results.push({ s, status: "failed", code: 1, secs: 0 }); failed = true; console.log(`\n==> [${label} ${s.index}] no local Node ${s.nodeVersion} (install it with nvm): the steps after it would not run on the version CI uses`); continue; }
          base = { ...base, PATH: `${bin}:${String(base.PATH || "").split(":").filter((d) => !/\/\.nvm\/versions\/node\//.test(d) && d !== dirname(process.execPath)).join(":")}` };
        }
        const placed = (s.pinned || []).map((p) => placePinned(p, tmp));
        for (const p of placed) console.log(`\n==> [${label} ${s.index}] ${p.note}`);
        if (placed.some((p) => !p.ok)) { results.push({ s, status: "failed", code: 1, secs: 0 }); failed = true; continue; }
        results.push({ s, status: "skipped", why: s.nodeVersion ? `${s.rule}, Node ${s.nodeVersion}` : s.rule });
        continue;
      }
      if (!selected(s)) { results.push({ s, status: "skipped", why: "--only" }); continue; }
      // --keep-going runs a step as if nothing had failed, and a failure() step once something has.
      const ctx = { shard: plan.shard };
      const go = o.keepGoing ? evalIf(s.if, false, ctx) || evalIf(s.if, failed, ctx) : evalIf(s.if, failed, ctx);
      if (!go) { results.push({ s, status: "skipped", why: failed ? "after a failure" : "if: false" }); continue; }
      const stepEnv = {};
      for (const [k, v] of Object.entries(s.env)) stepEnv[k] = rewrite(v);
      const env = s.action === "server" ? serverStepEnv(base, stepEnv) : { ...base, ...stepEnv };
      if (s.action !== "server" && !Object.hasOwn(stepEnv, "TARGET_URL") && !Object.hasOwn(plan.env, "TARGET_URL") && ownBootStep(s.run)) delete env.TARGET_URL;
      if (stepInstallsWithPip(s.run)) Object.assign(env, pipStepEnv(env, tmp));
      const script = join(tmp, `step-${s.index}.sh`);
      writeFileSync(script, rewrite(s.run));
      console.log(`\n==> [${label} ${s.index}] ${s.name}`);
      const t0 = Date.now();
      let code;
      if (s.action === "server") {
        const fd = openSync(serverLog, "a");
        const { child, done } = runBash(script, env, { logFd: fd });
        serverPgid = child.pid;
        groups.push(child.pid);
        code = await done;
        closeSync(fd);
        // CI's own wait is 20 s; a cold local boot can take longer, so the runner waits on.
        if (code === 0 && !(await waitHealthy(port, 120_000))) code = 1;
        console.log(code === 0 ? `server up on ${target} (log ${serverLog})` : `server did not come up: see ${serverLog}`);
      } else {
        const run = runBash(script, env, { timeoutMs: s.timeoutMinutes ? s.timeoutMinutes * 60_000 : 0 });
        STEP.pgid = run.child.pid;
        groups.push(run.child.pid);
        code = await run.done;
        STEP.pgid = null;
        if (run.state.timedOut) console.log(`step ${s.index} passed its ${s.timeoutMinutes} min timeout: its process group was killed`);
      }
      // What the step appended to GITHUB_ENV is in every later step's env, as on a runner.
      try { base = { ...base, ...parseGithubEnv(readFileSync(ghFiles.GITHUB_ENV, "utf8")) }; } catch {}
      const secs = Math.round((Date.now() - t0) / 1000);
      results.push({ s, status: code === 0 ? "ok" : "failed", code, secs });
      if (code !== 0) failed = true;
    }
  } finally {
    stopGroups();
    services.stop();
    CLEANUP.delete(stopGroups);
    CLEANUP.delete(services.stop);
  }

  const ran = results.filter((r) => r.status === "ok" || r.status === "failed");
  const bad = results.filter((r) => r.status === "failed");
  console.log(`\nrun-test-job summary (job ${label}): ${ran.length} ran, ${results.length - ran.length} skipped, ${bad.length} failed`);
  for (const r of results) {
    const head = r.status === "skipped" ? `skip  (${r.why})` : `${r.status === "ok" ? "ok  " : "FAIL"}  exit ${r.code}, ${r.secs}s`;
    console.log(`  [${String(r.s.index).padStart(2)}] ${head.padEnd(28)} ${r.s.name}`);
  }
  if (!bad.length) rmSync(tmp, { recursive: true, force: true });
  else console.log(`logs kept in ${tmp}`);
  return { label, ran: ran.length, failed: bad.map((r) => `[${r.s.index}] ${r.s.name.slice(0, 70)} (exit ${r.code})`), secs: results.reduce((n, r) => n + (r.secs || 0), 0) };
}

const CLEANUP = new Set();
const STEP = { pgid: null };

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const text = o.workflow ? readFileSync(o.workflow, "utf8") : rawDeployWorkflow();
  const runs = selectedRuns(o, text);
  const plans = runs.map(({ job, shard }) => planJob(job, text, undefined, { shard }));
  if (o.list) {
    const view = (plan) => ({ job: plan.job, shard: plan.shard, services: plan.services, skipRules: SKIP_RULES.map(({ id, reason }) => ({ id, reason })), steps: plan.steps.map(({ run, env, ...s }) => s) });
    if (o.json) console.log(JSON.stringify(o.allLanes || plans.length > 1 ? { runs: plans.map(view) } : view(plans[0]), null, 1));
    else {
      for (const plan of plans) { printPlan(plan); console.log(""); }
      console.log("skip rules:");
      for (const r of SKIP_RULES) console.log(`  ${r.id}: ${r.reason}`);
    }
    return 0;
  }
  // A step runs in its own process group, so a Ctrl-C at the terminal does not
  // reach it: the runner ends the running step's group, the servers and the services.
  const stopAll = () => { if (STEP.pgid !== null) { try { process.kill(-STEP.pgid, "SIGKILL"); } catch {} STEP.pgid = null; } for (const f of [...CLEANUP]) { try { f(); } catch {} } };
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopAll(); process.exit(130); });
  process.on("exit", stopAll);

  // Steps write into the checkout as on a runner (a screenshot, a QR code, a
  // card image): files the run made that git does not track are removed at the
  // end, so a local run leaves the worktree as it found it. Files already
  // there before the run are never touched.
  const untracked = () => { const r = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: ROOT, encoding: "utf8" }); return r.status === 0 ? new Set(r.stdout.split("\0").filter(Boolean)) : null; };
  const before = untracked();
  process.on("exit", () => {
    const after = before ? untracked() : null;
    if (!after) return;
    const made = [...after].filter((f) => !before.has(f));
    for (const f of made) { try { rmSync(join(ROOT, f), { force: true }); } catch { /* left for the person */ } }
    if (made.length) console.log(`run-test-job: removed ${made.length} untracked file(s) the steps wrote into the checkout (${made.slice(0, 8).join(", ")}${made.length > 8 ? ", ..." : ""})`);
  });
  if (!refreshMain()) console.log("run-test-job: origin/main could not be fetched: suites that compare with it read this checkout's last copy");
  const summary = [];
  for (const plan of plans) {
    let r;
    try { r = await runJob(plan, o); }
    catch (e) { r = { label: runLabel(plan), ran: 0, failed: [`could not start: ${e.message}`], secs: 0 }; }
    summary.push(r);
    if (r.failed.length && !o.keepGoing && plans.length > 1) { console.log(`\n${r.label} failed: stopping (--keep-going runs every lane)`); break; }
  }
  if (plans.length > 1) {
    console.log(`\nrun-test-job lanes (${summary.length} of ${plans.length} run):`);
    for (const r of summary) console.log(`  ${r.failed.length ? "FAIL" : "ok  "}  ${r.label.padEnd(24)} ${String(r.ran).padStart(3)} steps ${String(r.secs).padStart(5)}s${r.failed.length ? `  ${r.failed.join("; ")}` : ""}`);
    for (const plan of plans.slice(summary.length)) console.log(`  not run  ${runLabel(plan)}`);
  }
  return summary.some((r) => r.failed.length) || summary.length < plans.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Exit once stdout has drained: a large --list --json into a pipe is cut short by an immediate exit.
  main().then((code) => process.stdout.write("", () => process.exit(code)), (e) => { console.error(`run-test-job: ${e.message}`); process.exit(2); });
}
