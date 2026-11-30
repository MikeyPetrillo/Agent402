// scripts/ci/run-test-job.js runs deploy.yml's `test` job locally. This holds
// its plan to the workflow, so it cannot drift: every run step of the job that
// calls a test is planned to RUN (never skipped by a rule), with the same test
// scripts the workflow names; every skip names a listed rule; and a step the
// runner cannot mirror stops the plan instead of vanishing from it.
//
//   node scripts/test-run-test-job.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { expandedDeployWorkflow, rawDeployWorkflow } from "./lib/ci-workflow.js";
import { evalIf, fillExpressions, rewritePort, testCalls } from "./ci/run-test-job.js";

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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
