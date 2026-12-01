// scripts/ci/run-test-job.js runs deploy.yml's `test` job locally. This holds
// its plan to the workflow, so it cannot drift: every run step of the job that
// calls a test is planned to RUN (never skipped by a rule), with the same test
// scripts the workflow names; every skip names a listed rule; and a step the
// runner cannot mirror stops the plan instead of vanishing from it.
//
//   node scripts/test-run-test-job.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { expandedDeployWorkflow, rawDeployWorkflow } from "./lib/ci-workflow.js";
import { evalIf, fillExpressions, rewritePort, testCalls, runBash, serverStepEnv } from "./ci/run-test-job.js";
import { waitUntil } from "./lib/wait-until.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = join(ROOT, "scripts", "ci", "run-test-job.js");
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

const list = (args = []) => spawnSync(process.execPath, [RUNNER, "--list", "--json", ...args], { cwd: ROOT, encoding: "utf8" });

// The workflow read on its own, not through the runner.
const job = (load(expandedDeployWorkflow()) || {}).jobs?.test;
ok(!!job && Array.isArray(job.steps), "deploy.yml has a test job with steps");
const testSteps = job.steps.map((s, i) => ({ i, name: s.name, tests: testCalls(s.run) })).filter((s) => s.tests.length);
ok(testSteps.length >= 20, `the test job has ${testSteps.length} run steps that call a test (the scan sees them)`);

const r = list();
ok(r.status === 0, `--list --json exits 0${r.status ? `: ${r.stderr}` : ""}`);
let plan = { steps: [], skipRules: [] };
try { plan = JSON.parse(r.stdout); } catch { ok(false, "--list --json prints JSON"); }
ok(plan.job === "test", "the plan is the test job's");
ok(plan.steps.length === job.steps.length, `the plan lists every step of the job (${plan.steps.length} of ${job.steps.length})`);

const missing = [], skipped = [], drifted = [];
for (const w of testSteps) {
  const p = plan.steps.find((s) => s.index === w.i);
  if (!p) { missing.push(`[${w.i}] ${w.name}`); continue; }
  if (p.action === "skip") skipped.push(`[${w.i}] ${w.name} (rule ${p.rule})`);
  const a = [...w.tests].sort().join(","), b = [...(p.tests || [])].sort().join(",");
  if (a !== b) drifted.push(`[${w.i}] ${w.name}`);
}
ok(!missing.length, `every test-calling step is in the plan${missing.length ? `: ${missing.join("; ")}` : ""}`);
ok(!skipped.length, `no test-calling step is skipped${skipped.length ? `: ${skipped.join("; ")}` : ""}`);
ok(!drifted.length, `each planned step names the same test scripts as the workflow${drifted.length ? `: ${drifted.join("; ")}` : ""}`);
const wfScripts = new Set(testSteps.flatMap((s) => s.tests));
const planScripts = new Set(plan.steps.filter((s) => s.action !== "skip").flatMap((s) => s.tests || []));
ok(wfScripts.size === planScripts.size && [...wfScripts].every((t) => planScripts.has(t)), `the plan runs all ${wfScripts.size} test scripts the job calls`);

const ruleIds = new Set((plan.skipRules || []).map((x) => x.id));
const badSkip = plan.steps.filter((s) => s.action === "skip" && (!ruleIds.has(s.rule) || !s.reason));
ok(!badSkip.length && ruleIds.size > 0, "every skipped step names a listed rule with its reason");
ok(plan.steps.filter((s) => s.action === "server").length === 1, "exactly one step boots the free-mode server in the background");
const serverAt = plan.steps.findIndex((s) => s.action === "server");
const needsServer = plan.steps.filter((s) => s.action !== "server" && /TARGET_URL=http:\/\/127\.0\.0\.1:3000|localhost:3000/.test(String(job.steps[s.index]?.run || "")));
ok(needsServer.length > 0 && needsServer.every((s) => s.index > serverAt), "every step that reads the booted server runs after the server step");

// Controls: the same reader refuses what it cannot mirror, on a planted workflow.
const tmp = mkdtempSync(join(tmpdir(), "run-test-job-guard-"));
try {
  const raw = rawDeployWorkflow();
  const plant = (from, to, label) => {
    ok(raw.includes(from), `control setup: the workflow holds the text the ${label} plant replaces`);
    const p = join(tmp, `${label.replace(/\W+/g, "-")}.yml`);
    writeFileSync(p, raw.replace(from, to));
    return list(["--workflow", p]);
  };
  const ifPlant = plant("        run: TARGET_URL=http://127.0.0.1:3000 node scripts/test-gates.js", "        if: steps.nm-cache.outputs.cache-hit == 'true'\n        run: TARGET_URL=http://127.0.0.1:3000 node scripts/test-gates.js", "unknown if");
  ok(ifPlant.status !== 0 && /cannot evaluate/.test(ifPlant.stderr), "control: a test step with an if: the runner cannot evaluate stops the plan");
  const usesPlant = plant("        run: TARGET_URL=http://127.0.0.1:3000 node scripts/test-gates.js", "        uses: some-org/some-action@v1", "unknown action");
  ok(usesPlant.status !== 0 && /no skip rule covers/.test(usesPlant.stderr), "control: an action no rule lists stops the plan");
  const added = plant("        run: TARGET_URL=http://127.0.0.1:3000 node scripts/test-gates.js", "        run: TARGET_URL=http://127.0.0.1:3000 node scripts/test-gates.js\n      - name: Planted step\n        run: node scripts/test-planted-guard.js", "added step");
  let addedPlan = {};
  try { addedPlan = JSON.parse(added.stdout); } catch {}
  ok((addedPlan.steps || []).some((s) => s.action === "run" && (s.tests || []).includes("scripts/test-planted-guard.js")), "control: a step added to the workflow is planned to run with no runner edit");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// Unit checks of the pieces the runner applies to each step.
ok(evalIf(undefined, false) === true && evalIf(undefined, true) === false, "a step with no if: runs only while nothing has failed");
ok(evalIf("failure()", true) === true && evalIf("failure()", false) === false && evalIf("${{ always() }}", true) === true, "failure() and always() read the job state");
ok(evalIf("steps.x.outputs.y == 'true'", false) === null, "an if: the runner does not know reads null, not true");
ok(fillExpressions("${{ secrets.A_KEY }}", { env: { A_KEY: "v" } }) === "" && fillExpressions("${{ secrets.A_KEY }}", { withSecrets: true, env: { A_KEY: "v" } }) === "v", "a secret reads blank unless --with-secrets");
ok(fillExpressions("${{ github.event.pull_request.head.repo.fork && '1' || '' }}") === "1" && fillExpressions("${{ github.event.pull_request.head.repo.fork && '1' || '' }}", { withSecrets: true }) === "", "a secretless run is the fork-PR run; --with-secrets is the push run");
ok(fillExpressions("${{ runner.os }}-${{ github.sha }}") === "-", "every other expression reads blank");
ok(rewritePort("TARGET_URL=http://127.0.0.1:3000 x; curl localhost:3000/a; PORT=3000 node s; PORT=30001", 23456) === "TARGET_URL=http://127.0.0.1:23456 x; curl localhost:23456/a; PORT=23456 node s; PORT=30001", "the CI port is rewritten in every spelling, and only that port");
ok(rewritePort("sudo dmesg | x || true\n  sudo -n ls", 1) === "sudo -n dmesg | x || true\n  sudo -n ls", "sudo never prompts");

// A step past its timeout is killed as a process group: the shell and what
// it started in the background, not the shell alone.
{
  const dir = mkdtempSync(join(tmpdir(), "run-test-job-pgid-"));
  try {
    const pidFile = join(dir, "bg.pid");
    const script = join(dir, "step.sh");
    writeFileSync(script, `sleep 300 &\necho $! > ${JSON.stringify(pidFile)}\nsleep 300\n`);
    const t0 = Date.now();
    const run = runBash(script, { PATH: process.env.PATH }, { timeoutMs: 800, cwd: dir, logFd: "ignore" });
    const code = await run.done;
    ok(run.state.timedOut && code !== 0 && Date.now() - t0 < 30_000, `a step past its timeout ends, failed (exit ${code})`);
    const bg = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
    let gone = false;
    gone = await waitUntil(() => bg > 0 && !alive(bg), { stepMs: 100 });
    ok(bg > 0 && gone, `the step's background child dies with it inside the 60 s deadline (pid ${bg})`);
    if (bg > 0 && alive(bg)) try { process.kill(bg, "SIGKILL"); } catch {}
    writeFileSync(join(dir, "quick.sh"), "exit 0\n");
    const quick = runBash(join(dir, "quick.sh"), { PATH: process.env.PATH }, { cwd: dir, logFd: "ignore" });
    ok(typeof (await quick.done) === "number" && quick.state.timedOut === false, "a step with no timeout runs to its own end");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// The server step boots on store files of its own, never the /tmp defaults
// another local boot uses: each run a fresh directory, over any inherited
// store path, with the step's own env still last.
{
  const a = serverStepEnv({ PATH: "/bin", STATS_DB_DIR: "/tmp/shared" });
  const b = serverStepEnv({ PATH: "/bin" });
  ok(typeof a.STATS_DB_DIR === "string" && a.STATS_DB_DIR !== "/tmp/shared" && a.STATS_DB_DIR.startsWith(tmpdir()), `an inherited store path is replaced by the run's own (${a.STATS_DB_DIR})`);
  ok(a.STATS_DB_DIR !== b.STATS_DB_DIR, "two runs get two store directories");
  ok(a.STATE_DATABASE_URL === "" && a.PATH === "/bin", "the state database is off and the base env is kept");
  const c = serverStepEnv({}, { STATS_DB_DIR: "/x" });
  ok(c.STATS_DB_DIR === "/x", "the step's own env wins");
  for (const d of [a.STATS_DB_DIR, b.STATS_DB_DIR, dirname(c.TRAFFIC_DIR)]) if (d && d.startsWith(tmpdir())) rmSync(d, { recursive: true, force: true });
  const src = readFileSync(RUNNER, "utf8");
  ok(/s\.action === "server" \? serverStepEnv\(base, stepEnv\)/.test(src), "the runner boots the server step with serverStepEnv");
}

// A step that installs with pip runs against a Python environment of the
// run's own: a system Python marked externally managed refuses the install.
{
  const { stepInstallsWithPip, pipStepEnv } = await import("./ci/run-test-job.js");
  const pipSteps = Object.values((load(expandedDeployWorkflow()) || {}).jobs || {}).flatMap((j) => j.steps || []).filter((s) => stepInstallsWithPip(s.run));
  ok(pipSteps.length >= 1 && stepInstallsWithPip("  python3 -m pip install --quiet requests\n") && !stepInstallsWithPip("node scripts/test-x.js\n# pip is not used here"), `the runner sees the steps that install with pip (${pipSteps.length} in the workflow's jobs)`);
  const tmp = mkdtempSync(join(tmpdir(), "rtj-pip-"));
  try {
    const calls = [];
    const made = pipStepEnv({ PATH: "/usr/bin:/bin" }, tmp, { run: (cmd, args) => { calls.push([cmd, ...args].join(" ")); mkdirSync(join(tmp, "python-venv", "bin"), { recursive: true }); writeFileSync(join(tmp, "python-venv", "bin", "python3"), ""); return { status: 0 }; } });
    ok(calls.length === 1 && calls[0] === `python3 -m venv ${join(tmp, "python-venv")}` && made.PATH === `${join(tmp, "python-venv", "bin")}:/usr/bin:/bin` && made.VIRTUAL_ENV === join(tmp, "python-venv"), `the environment is made under the run's temp directory and put first on PATH (${calls[0]})`);
    const again = pipStepEnv({ PATH: "/usr/bin:/bin" }, tmp, { run: () => { calls.push("again"); return { status: 0 }; } });
    ok(calls.length === 1 && again.PATH === made.PATH, "a second pip step of the run uses the same environment");
    const none = pipStepEnv({ PATH: "/usr/bin:/bin" }, join(tmp, "other"), { run: () => ({ status: 1 }) });
    ok(Object.keys(none).length === 0, "a python3 that cannot make one leaves the step's environment as it was");
    const src = readFileSync(RUNNER, "utf8");
    ok(/if \(stepInstallsWithPip\(s\.run\)\) Object\.assign\(env, pipStepEnv\(env, tmp\)\);/.test(src), "the runner gives every such step that environment");
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// The timing clock (scripts/lib/ours-clock.js) requires the scheduler's own
// reading under CI on Linux only: a local run of the gate with CI set on a
// host with no such file reads thread CPU instead of throwing at import.
{
  const { schedstatRequired, OURS_READING } = await import("./lib/ours-clock.js");
  ok(schedstatRequired({ ci: "true", platform: "linux" }) && !schedstatRequired({ ci: "true", platform: "darwin" }) && !schedstatRequired({ ci: "", platform: "linux" }) && !schedstatRequired({ ci: undefined, platform: "darwin" }), "the clock requires schedstat under CI on Linux, and nowhere else");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(new URL("./lib/ours-clock.js", import.meta.url).href)}); console.log(m.OURS_READING);`], { env: { ...process.env, CI: "true" }, encoding: "utf8" });
  ok(r.status === 0 && r.stdout.trim() === OURS_READING, `with CI set the clock loads on this host (${process.platform}) and reads ${r.stdout.trim() || r.stderr.slice(0, 120)}`);
  const users = ["test-stall-routes.js", "test-route-query-async.js"].filter((f) => { const s = readFileSync(join(ROOT, "scripts", f), "utf8"); return /if \(schedstatRequired\(\)\) assert\.ok\(SCHEDSTAT/.test(s) && !/if \(process\.env\.CI\) assert\.ok\(SCHEDSTAT/.test(s); });
  ok(users.length === 2, `the suites that read schedstat themselves follow the same rule (${users.join(", ")})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
