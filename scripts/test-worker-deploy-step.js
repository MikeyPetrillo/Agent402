// A deploy uploads the render/media worker when a push changes its code. Checks
// the path selector (the worker's import closure plus its image inputs) on real
// repository files, that the deploy job runs it after the main app's rollout is
// confirmed, and the upload itself, a job of its own: tried again only for the
// host's "failed to fetch snapshot", failing the run when it does not land, and
// needed by no job that depends on the main app alone.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { load } from "js-yaml";
import { workerDeployPaths, touchesWorker, lastDeployedBase } from "./worker-deploy-paths.js";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const paths = workerDeployPaths();
for (const f of ["worker/server.js", "Dockerfile.worker", "docker-entrypoint.sh", "src/tools/render.js", "src/tools/browser-measure-kit.js", "src/tools/media-kit.js", "src/tools/fetch-guard.js"]) {
  ok(paths.includes(f), `${f} is watched`);
}
ok(!paths.includes("src/server.js"), "the main app's server is not in the worker's closure");
ok(!paths.some((f) => /^railway\./.test(f)), "no retired Railway config file is watched");
ok(touchesWorker(["README.md", "src/tools/render.js"]), "a change to render.js selects the worker");
ok(touchesWorker(["worker/new-helper.js"]), "a new file under worker/ selects the worker");
ok(touchesWorker(["src/tools/fetch-guard.js"]), "a change to an import of an import selects the worker");
ok(touchesWorker(["src/tools/html-worker.js"]) && paths.includes("src/tools/html-parse-ops.js"), "a worker thread the closure starts by file URL (and what it imports) selects the worker");
ok(!touchesWorker(["src/server.js", "README.md", "scripts/test-all.js"]), "a change outside the worker leaves it alone");
ok(!touchesWorker([""]), "an empty diff leaves it alone");

const cli = (input) => spawnSync(process.execPath, [fileURLToPath(new URL("./worker-deploy-paths.js", import.meta.url)), "--check"], { input, encoding: "utf8" }).stdout.trim();
ok(cli("src/server.js\nsrc/tools/media-kit.js\n") === "yes" && cli("src/server.js\n") === "no", "the --check CLI answers yes/no from stdin");

// The diff base is the last SUCCESSFUL deploy run's head, never the push's
// `before`: a deploy that failed before the worker step left its worker change
// unshipped, and the next push must still see that change in its diff.
const sha = (c) => c.repeat(40);
const RUNS = [
  { databaseId: 300, headSha: sha("c"), conclusion: "success" }, // the current run (skipped)
  { databaseId: 200, headSha: sha("b"), conclusion: "failure" }, // failed before the worker step
  { databaseId: 100, headSha: sha("a"), conclusion: "success" },
];
ok(lastDeployedBase(RUNS, 300) === sha("a"), "after a failed deploy the base is the last successful run's head, so the failed push's worker change is in the diff");
ok(lastDeployedBase(RUNS, "300") === sha("a"), "the current run id matches as a string too");
ok(lastDeployedBase([{ databaseId: 1, headSha: "not-a-sha", conclusion: "success" }], 9) === "", "a malformed head is no base (fail-open)");
ok(lastDeployedBase(null, 1) === "" && lastDeployedBase([], 1) === "", "no runs is no base (fail-open)");
const baseCli = (input, id) => spawnSync(process.execPath, [fileURLToPath(new URL("./worker-deploy-paths.js", import.meta.url)), "--base", String(id)], { input, encoding: "utf8" }).stdout.trim();
ok(baseCli(JSON.stringify(RUNS), 300) === sha("a") && baseCli("not json", 300) === "", "the --base CLI reads gh run list JSON and prints nothing on bad input");
const changedSince = (base) => (base === sha("a") ? ["README.md", "worker/server.js"] : ["README.md"]);
ok(touchesWorker(changedSince(lastDeployedBase(RUNS, 300))), "a worker change in the failed push still selects the worker on the next push");

// Two parts: a SELECTOR step in the deploy job that runs the repository script
// with every job secret shadowed (it needs only the workflow token to read runs
// and the diff) and writes `run` to its outputs, and the render-worker job,
// gated on that output, that holds the Railway token and runs no repository code.
const wf = load(expandedDeployWorkflow());
const steps = wf.jobs.deploy.steps;
const CLI_RE = /railway" up --service agent402-worker --environment production --project "\$RAILWAY_PROJECT_ID" --ci/;
const job = wf.jobs["render-worker"] || {};
const step = (job.steps || []).find((s) => CLI_RE.test(String(s.run || ""))) || {};
const run = String(step.run || "");
ok(Boolean(run), "the render-worker job has the worker upload step");
ok(!steps.some((s) => CLI_RE.test(String(s.run || ""))), "the deploy job does not upload the worker itself, so its result is the main app's");
const selIdx = steps.findIndex((s) => /node scripts\/worker-deploy-paths\.js --check/.test(String(s.run || "")));
ok(selIdx >= 0, "a selector step runs worker-deploy-paths.js");
const sel = steps[selIdx] || {};
const selRun = String(sel.run || "");
ok(typeof sel.id === "string" && sel.id && wf.jobs.deploy.outputs?.render_worker === `\${{ steps.${sel.id}.outputs.run }}` && /^\$\{\{ !cancelled\(\) && needs\.deploy\.outputs\.render_worker == 'yes' \}\}$/.test(String(job.if || "")) && [].concat(job.needs || []).join() === "deploy", `the upload job runs only on the selector's run=yes output (if: ${job.if})`);
ok(/echo "run=\$RUN" >> "\$GITHUB_OUTPUT"/.test(selRun) && /RUN=yes/.test(selRun) && /RUN=no/.test(selRun), "the selector writes run=yes|no to its step output, yes by default (fail-open)");
ok(!/github\.event\.before/.test(JSON.stringify(sel)) && !/github\.event\.before/.test(JSON.stringify(step)), "neither step diffs from the push's before");
ok(/gh run list [^\n]*--workflow deploy\.yml[^\n]*--branch main[^\n]*--status success/.test(selRun) && /worker-deploy-paths\.js --base "\$GITHUB_RUN_ID"/.test(selRun), "the selector takes its base from the last successful deploy run on main");
ok(/gh api "repos\/\$GITHUB_REPOSITORY\/compare\/\$DIFF_BASE\.\.\.\$GITHUB_SHA"/.test(selRun) && /worker-deploy-paths\.js --check 2>\/dev\/null \|\| echo yes\)" != "no"/.test(selRun), "the selector diffs base...head through the API and asks the script whether the worker is touched");
// Every job-level secret is shadowed with "" in the selector's env (it runs
// repository code), and the token it does hold is the workflow's own.
const jobSecrets = Object.entries(wf.jobs.deploy.env || {}).filter(([, v]) => /secrets\./.test(String(v))).map(([k]) => k);
ok(jobSecrets.length >= 3 && jobSecrets.includes("RAILWAY_API_TOKEN"), `the deploy job carries secrets at job level (${jobSecrets.join(", ")})`);
const unshadowed = jobSecrets.filter((k) => sel.env?.[k] !== "");
ok(unshadowed.length === 0, `the selector shadows every job secret with "" (${unshadowed.length ? `missing: ${unshadowed.join(", ")}` : "all shadowed"})`);
ok(String(sel.env?.GH_TOKEN || "") === "${{ github.token }}" && !Object.values(sel.env || {}).some((v) => /secrets\./.test(String(v))), "the selector holds the workflow token only, no repository secret");
ok(!/npm (i|install|ci)\b/.test(selRun) && !/railway/.test(selRun), "the selector installs nothing and never runs the Railway CLI");
ok(wf.jobs.deploy.permissions?.actions === "read" && wf.jobs.deploy.permissions?.contents === "read" && Object.keys(wf.jobs.deploy.permissions).length === 2, "the deploy job can read runs (actions: read) and nothing more than contents: read besides");
ok(/sha256sum -c -/.test(run) && /^[0-9a-f]{64}$/.test(String(step.env?.RAILWAY_CLI_SHA256 || "")) && /^\d+\.\d+\.\d+$/.test(String(step.env?.RAILWAY_CLI_VERSION || "")), "the CLI is a pinned version checked against its sha256");
ok(!/npm (i|install|ci)\b/.test(run) && !/\bnode\b/.test(run), "no package install and no repository code in the CLI step");
ok(String(step.env?.RAILWAY_API_TOKEN || "").includes("secrets.RAILWAY_TOKEN") && job.environment === wf.jobs.deploy.environment && !/secrets\./.test(JSON.stringify(job.env || {})), "the upload step alone holds the Railway token, in the deploy job's protected environment");
ok(Object.keys(job.permissions || {}).join() === "contents" && job.permissions.contents === "read", "the upload job's own token reads the repository and nothing more");
const waitIdx = steps.findIndex((s) => /Wait for the NEW deployment/.test(String(s.name || "")));
ok(waitIdx >= 0 && selIdx > waitIdx, "the selector runs after the main app's rollout is confirmed");
ok(!step["continue-on-error"] && !job["continue-on-error"] && !sel["continue-on-error"], "a failed selector or worker upload fails the run");
ok(!sel.if, "the selector runs only when every step before it succeeded, the main app's verification among them");
const waiting = Object.entries(wf.jobs).filter(([, j]) => [].concat(j.needs || []).includes("render-worker")).map(([n]) => n);
ok(waiting.length === 0, `no job waits on the worker upload (${waiting.join(", ") || "none"})`);
for (const n of ["github-release", "publish-registry", "bazaar-register", "bazaar-sweep"]) ok([].concat(wf.jobs[n]?.needs || []).includes("deploy") && /needs\.deploy\.result == 'success'/.test(String(wf.jobs[n]?.if)), `${n} depends on the deploy job, which a failed worker upload does not touch`);
// The step itself, run with a stand-in CLI: which answers are tried again, how often, and what the job ends as.
{
  const dir = mkdtempSync(join(tmpdir(), "a402-worker-upload-"));
  try {
    writeFileSync(join(dir, "railway"), [
      "#!/bin/sh",
      `n=$(($(cat "${dir}/n") + 1)); echo $n > "${dir}/n"`,
      `case "$(echo "$ANSWERS" | cut -d' ' -f$n)" in`,
      `  ok) echo "Deploy complete"; exit 0;;`,
      `  snap) echo "Build failed: Failed to fetch snapshot" >&2; exit 1;;`,
      `  *) echo "Build failed: npm ci exited 1" >&2; exit 1;;`,
      "esac", ""].join("\n"), { mode: 0o755 });
    // The download and its checksum are left out; every other line is the step's own.
    const body = run.split("\n").filter((l) => !/curl -fsSL|sha256sum -c|tar -xzf/.test(l)).join("\n").replace("CLI_DIR=$(mktemp -d)", `CLI_DIR="${dir}"`);
    const drive = (answers) => {
      writeFileSync(join(dir, "n"), "0");
      const r = spawnSync("bash", ["-c", `sleep() { echo "slept $1"; }\ntimeout() { shift; "$@"; }\n${body}`], { encoding: "utf8", env: { ...process.env, ANSWERS: answers, RAILWAY_API_TOKEN: "t", RAILWAY_PROJECT_ID: "p" } });
      return { code: r.status, tries: Number(readFileSync(join(dir, "n"), "utf8")), out: r.stdout };
    };
    let r = drive("ok");
    ok(r.code === 0 && r.tries === 1, `an upload that lands is made once (exit ${r.code}, ${r.tries} tries)`);
    r = drive("snap snap ok");
    ok(r.code === 0 && r.tries === 3 && /slept 30[\s\S]*slept 60/.test(r.out), `"failed to fetch snapshot" is tried again after a wait, and the job then passes (exit ${r.code}, ${r.tries} tries)`);
    r = drive("snap snap snap ok");
    ok(r.code === 1 && r.tries === 3 && /::error::The render worker was not updated/.test(r.out), `three such answers end it, and the job fails (exit ${r.code}, ${r.tries} tries)`);
    r = drive("build ok");
    ok(r.code === 1 && r.tries === 1, `a build that failed is not tried again (exit ${r.code}, ${r.tries} tries)`);
    r = drive("snap build ok");
    ok(r.code === 1 && r.tries === 2, `...nor after a snapshot answer: only the last try's words are read (exit ${r.code}, ${r.tries} tries)`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const setupNodeIdx = steps.findIndex((s) => /actions\/setup-node/.test(String(s.uses || "")));
ok(setupNodeIdx >= 0 && setupNodeIdx < selIdx, "node is set up before the selector runs the script");

ok(/NFILES" -ge 300/.test(selRun) && /fail-open/.test(selRun), "a diff list long enough to be capped redeploys (fail-open)");

ok(/--check 2>\/dev\/null \|\| echo yes\)" != "no"/.test(selRun), "a selector check that fails or prints anything but no redeploys (fail-open)");

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
