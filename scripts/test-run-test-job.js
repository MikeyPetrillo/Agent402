// scripts/ci/run-test-job.js runs deploy.yml's `test` job locally. This holds
// its plan to the workflow, so it cannot drift: every run step of the job that
// calls a test is planned to RUN (never skipped by a rule), with the same test
// scripts the workflow names; every skip names a listed rule; and a step the
// runner cannot mirror stops the plan instead of vanishing from it.
//
//   node scripts/test-run-test-job.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { expandedDeployWorkflow, rawDeployWorkflow } from "./lib/ci-workflow.js";
import { evalIf, fillExpressions, rewritePort, testCalls, runBash, serverStepEnv, ownBootStep, laneJobs, jobShards, rewriteServices, parseGithubEnv, isServerStep, startServices, selectedRuns, localNodeBin, setupNodeVersion, planJob, SKIP_RULES, CI_HOST } from "./ci/run-test-job.js";
import { waitUntil } from "./lib/wait-until.js";
import { imageName } from "./lib/ci-images.js";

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


// EVERY lane, every shard: --all-lanes --list plans each job publish-gate waits on
// (read here from the workflow itself), once per matrix shard, and in each one every
// run step that calls a test is planned to run with the workflow's own scripts.
{
  const wf = load(expandedDeployWorkflow()) || {};
  const rawWf = load(rawDeployWorkflow()) || {};
  const wantJobs = [].concat(rawWf.jobs["publish-gate"].needs).filter((n) => !["markers", "tree-gate"].includes(n));
  ok(wantJobs.length >= 15 && JSON.stringify(laneJobs()) === JSON.stringify(wantJobs), `the lanes are publish-gate's test jobs (${wantJobs.length})`);
  const r = spawnSync(process.execPath, [RUNNER, "--all-lanes", "--list", "--json"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
  ok(r.status === 0, `--all-lanes --list --json exits 0${r.status ? `: ${r.stderr.slice(0, 300)}` : ""}`);
  let all = { runs: [] };
  try { all = JSON.parse(r.stdout); } catch { ok(false, "--all-lanes --list --json prints JSON"); }
  const want = wantJobs.flatMap((j) => (rawWf.jobs[j].strategy?.matrix?.shard || [null]).map((shard) => `${j}#${shard}`));
  const got = all.runs.map((p) => `${p.job}#${p.shard}`);
  ok(JSON.stringify(got) === JSON.stringify(want), `every lane job is planned once per shard (${got.length} runs)`);
  const bad = [];
  for (const p of all.runs) {
    const job = wf.jobs[p.job];
    if (p.steps.length !== job.steps.length) bad.push(`${p.job}#${p.shard}: ${p.steps.length} of ${job.steps.length} steps`);
    const wantSvc = Object.values(job.services || {}).map((x) => imageName(x.image)).sort().join(",");
    if ([...p.services].sort().join(",") !== wantSvc) bad.push(`${p.job}#${p.shard}: services ${p.services} vs ${wantSvc}`);
    job.steps.forEach((ws, i) => {
      const tests = testCalls(ws.run);
      if (!tests.length) return;
      const ps = p.steps.find((x) => x.index === i);
      if (!ps || ps.action === "skip") bad.push(`${p.job}#${p.shard} [${i}] ${ws.name} is not planned to run`);
      else if ([...tests].sort().join() !== [...ps.tests].sort().join()) bad.push(`${p.job}#${p.shard} [${i}] names other scripts`);
    });
    if (p.steps.filter((x) => x.action === "server").length > 1) bad.push(`${p.job}#${p.shard}: more than one server step`);
  }
  ok(!bad.length, `in every lane and shard, every test-calling step is planned to run with the workflow's scripts${bad.length ? `: ${bad.slice(0, 6).join("; ")}` : ""}`);
  const skipIds = new Set(all.runs.flatMap((p) => p.steps.filter((x) => x.action === "skip").map((x) => x.rule)));
  // linux-pinned-wheels applies off Linux only (CI_HOST): the hash-pinned wheels are the runner's platform's.
  ok([...skipIds].every((id) => ["action", "install", "system-packages", "live-purchase", ...(CI_HOST ? [] : ["linux-pinned-wheels"])].includes(id)), `the lanes skip only actions, installs, system packages, the burner's live purchase and, off Linux, the Linux-pinned wheels (${[...skipIds].join(", ")})`);
  { const rule = SKIP_RULES.find((r) => r.id === "linux-pinned-wheels");
    const pinned = { run: 'python3 -m venv v\n"v/bin/python" -m pip install --quiet --no-deps --only-binary=:all: --require-hashes -r /dev/stdin' };
    ok(!!rule && rule.match(pinned) === !CI_HOST && rule.match({ run: "python3 -m pip install --quiet requests" }) === false, "the Linux-pinned wheel step is skipped off Linux only, and an unpinned pip install never");
  }
  ok(!/job\.services\.[\w-]+\.id/.test(rawDeployWorkflow()), "no lane step needs a service container id (a local run has none): Redis is reached through REDIS_URL");
  ok(JSON.stringify(selectedRuns({ allLanes: false, job: "test-unit-a2", shard: null })) === JSON.stringify([1, 2, 3].map((shard) => ({ job: "test-unit-a2", shard }))) && selectedRuns({ allLanes: false, job: "test-unit-a2", shard: "2" }).length === 1, "--job runs every shard of a matrix job; --shard narrows it to one");
  ok(JSON.stringify(jobShards("test")) === "[null]", "a job with no matrix is one run");
}

// The pieces each lane run applies: shard conditions, service addresses, GITHUB_ENV, the server step.
ok(evalIf("matrix.shard == 1", false, { shard: 1 }) === true && evalIf("matrix.shard == 1", false, { shard: 2 }) === false && evalIf("matrix.shard == 1", true, { shard: 1 }) === false && evalIf("matrix.shard == 1", false) === null, "matrix.shard == N reads the shard being run (and nothing failed); with no shard it is unknown");
ok(fillExpressions("${{ matrix.shard }}", { shard: 3 }) === "3" && fillExpressions("${{ matrix.shard }}") === "", "${{ matrix.shard }} fills with the shard");
ok(rewriteServices("redis://127.0.0.1:6379 postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable localhost:63790", { redisPort: 21001, postgresPort: 21002 }) === "redis://127.0.0.1:21001 postgres://postgres:postgres@127.0.0.1:21002/postgres?sslmode=disable localhost:63790", "service addresses point at the run's own, and only those ports");
ok(rewriteServices("redis://127.0.0.1:6379", {}) === "redis://127.0.0.1:6379", "with no services nothing is rewritten");
{
  const e = parseGithubEnv("A=1\nB=x=y\nMULTI<<EOF\nl1\nl2\nEOF\n# not a var\nC=");
  ok(e.A === "1" && e.B === "x=y" && e.MULTI === "l1\nl2" && e.C === "" && Object.keys(e).length === 4, "GITHUB_ENV lines (KEY=value and KEY<<DELIM) are read as a runner reads them");
}
ok(isServerStep("node src/server.js &\nsleep 1") && isServerStep("PORT=3000 node --import ./a.js --import ./b.js src/server.js > log 2>&1 &\nfor i in 1; do :; done") && !isServerStep("PORT=3001 node src/server.js &\ncurl x") && !isServerStep("PORT=3000 node src/server.js > l 2>&1 &\nPID=$!\nnode t.js; kill $PID") && !isServerStep("node scripts/x.js src/server.js"), "the server step is a background boot on the CI port left running; a boot on its own port, or one the step kills, is an ordinary step");
{
  const tmp = mkdtempSync(join(tmpdir(), "rtj-svc-plant-"));
  try {
    const raw = rawDeployWorkflow();
    const p = join(tmp, "svc.yml");
    const redisImage = /image: \S*redis:7-alpine\S*/;
    writeFileSync(p, raw.replace(redisImage, "image: mirror.gcr.io/library/mysql:8@sha256:" + "0".repeat(64)));
    const x = spawnSync(process.execPath, [RUNNER, "--all-lanes", "--list", "--json", "--workflow", p], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
    ok(redisImage.test(raw) && x.status !== 0 && /cannot stand in for/.test(x.stderr), "control: a service the runner cannot stand in for stops the plan");
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
// startServices with the binaries stubbed: Redis with appendonly on, Postgres with
// trust auth on loopback and a socket directory of its own, both stopped by stop().
{
  const { createServer } = await import("node:net");
  const dir = mkdtempSync(join(tmpdir(), "rtj-svc-"));
  const listeners = [], calls = [];
  const listen = (port) => new Promise((res) => { const s = createServer(() => {}); s.listen(port, "127.0.0.1", res); listeners.push(s); });
  try {
    const spawnFn = (cmd, args) => { calls.push([cmd, ...args].join(" ")); listen(Number(args[args.indexOf("--port") + 1])); return { pid: 2 ** 22 + 1, kill() {} }; };
    const run = (cmd, args) => { calls.push([cmd, ...args].join(" ")); return { status: 0, stderr: "" }; };
    const svc = await startServices(["redis", "postgres"], dir, { spawnFn, run });
    ok(svc.redisPort > 0 && svc.redisPort < 32768 && svc.postgresPort > 0 && svc.postgresPort < 32768, `both services on ports below 32768 (${svc.redisPort}, ${svc.postgresPort})`);
    ok(calls.some((c) => /^redis-server .*--appendonly yes/.test(c) && /--bind 127\.0\.0\.1/.test(c)), "Redis starts on loopback with appendonly on");
    ok(calls.some((c) => /^initdb .*-U postgres --auth=trust/.test(c)) && calls.some((c) => /^pg_ctl .*-c listen_addresses=127\.0\.0\.1/.test(c) && / -k \S+/.test(c)), "Postgres is a fresh cluster with user postgres, trust auth, loopback and its own socket directory");
    svc.stop();
    ok(calls.some((c) => /^pg_ctl .* stop$/.test(c)), "stop() stops Postgres");
    calls.length = 0;
    const svc2 = await startServices(["postgres"], dir, { spawnFn, run, serviceEnv: { postgres: { POSTGRES_USER: "decide", POSTGRES_DB: "decide_test" } } });
    ok(calls.some((c) => /^initdb .*-U decide --auth=trust/.test(c)) && calls.some((c) => /^createdb -h 127\.0\.0\.1 -p \d+ -U decide decide_test$/.test(c)), "the image's POSTGRES_USER and POSTGRES_DB are made as the job names them");
    svc2.stop();
    const b4 = planJob("test-unit-b4", undefined, undefined, { shard: 1 });
    ok(b4.serviceEnv?.postgres?.POSTGRES_USER === "decide" && b4.serviceEnv.postgres.POSTGRES_DB === "decide_test", "the plan carries a job's service settings");
  } finally { for (const s of listeners) s.close(); rmSync(dir, { recursive: true, force: true }); }
}

// A setup-node step's version is carried, and the later steps run on a local
// Node of that major (the package floor step checks `node --version`).
{
  const floors = planJob("test-unit-a").steps.filter((x) => x.nodeVersion);
  const rawUa = (load(rawDeployWorkflow()) || {}).jobs["test-unit-a"].steps;
  const nvmrc = readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
  const want = rawUa.map((x, i) => [i, x]).filter(([, x]) => /^actions\/setup-node@/.test(String(x.uses || ""))).map(([i, x]) => `${i}:${x.with?.["node-version"] ?? (x.with?.["node-version-file"] === ".nvmrc" ? nvmrc : "none")}`);
  ok(JSON.stringify(floors.map((x) => `${x.index}:${x.nodeVersion}`)) === JSON.stringify(want) && want.some((w) => w.endsWith(":22")) && want.some((w) => w.endsWith(`:${nvmrc}`)), `every setup-node step's version is in the plan, .nvmrc read as ${nvmrc} (${want.join(" ")})`);
  ok(setupNodeVersion({ with: { "node-version-file": ".nvmrc" } }, { read: () => "v24.24.0\n" }) === "24.24.0" && setupNodeVersion({ with: { "node-version": 22 } }) === "22" && setupNodeVersion({ with: { "node-version-file": "missing" } }, { read: () => { throw new Error("no"); } }) === null && setupNodeVersion({}) === null, "a setup-node step's version: node-version, else its version file's contents, else none");
  const list = () => ["v22.1.0", "v22.10.2", "v22.9.9", "v20.0.0", "junk"];
  ok(localNodeBin("22", { nvmDir: "/n", current: "v24.0.0", execPath: "/x/bin/node", list }) === "/n/v22.10.2/bin", "the newest local patch of the asked major is chosen");
  ok(localNodeBin(24, { nvmDir: "/n", current: "v24.1.0", execPath: "/x/bin/node", list }) === "/x/bin", "the running Node's own major is the running Node");
  ok(localNodeBin("18", { nvmDir: "/n", current: "v24.0.0", execPath: "/x/bin/node", list }) === null && localNodeBin("lts/*", { list }) === null, "a major with no local install, or no number, is null (the step then fails, naming it)");
  ok(/no local Node \$\{s\.nodeVersion\}/.test(readFileSync(RUNNER, "utf8")), "the runner fails the setup-node step it cannot mirror rather than run the floor step on another Node");
}

ok(/const before = untracked\(\);/.test(readFileSync(RUNNER, "utf8")) && /filter\(\(f\) => !before\.has\(f\)\)/.test(readFileSync(RUNNER, "utf8")), "a run removes only the untracked files its steps wrote, never one that was there before");
// Unit checks of the pieces the runner applies to each step.
ok(evalIf(undefined, false) === true && evalIf(undefined, true) === false, "a step with no if: runs only while nothing has failed");
ok(evalIf("failure()", true) === true && evalIf("failure()", false) === false && evalIf("${{ always() }}", true) === true, "failure() and always() read the job state");
ok(evalIf("steps.x.outputs.y == 'true'", false) === null, "an if: the runner does not know reads null, not true");
ok(evalIf("github.ref != 'refs/heads/main'", false) === true && evalIf("github.ref != 'refs/heads/main'", true) === false && evalIf("github.ref == 'refs/heads/main'", false) === false,
  "a step kept off main runs locally (a local run is never main), one for main only does not, and neither runs after a failure");
{ const rule = SKIP_RULES.find((r) => r.id === "live-purchase");
  ok(!!rule && rule.match({ env: { BURNER_KEY: "${{ secrets.BURNER_KEY }}" } }) && !rule.match({ env: { BURNER_KEY: "" } }) && !rule.match({ env: {} }),
    "the live-purchase rule skips a step that maps the burner's key, never one that blanks it"); }
ok(fillExpressions("${{ secrets.A_KEY }}", { env: { A_KEY: "v" } }) === "" && fillExpressions("${{ secrets.A_KEY }}", { withSecrets: true, env: { A_KEY: "v" } }) === "v", "a secret reads blank unless --with-secrets");
ok(fillExpressions("${{ github.event.pull_request.head.repo.fork && '1' || '' }}") === "1" && fillExpressions("${{ github.event.pull_request.head.repo.fork && '1' || '' }}", { withSecrets: true }) === "", "a secretless run is the fork-PR run; --with-secrets is the push run");
ok(fillExpressions("${{ runner.os }}-${{ github.sha }}") === "-", "every other expression reads blank");
ok(rewritePort("TARGET_URL=http://127.0.0.1:3000 x; curl localhost:3000/a; PORT=3000 node s; PORT=30001", 23456) === "TARGET_URL=http://127.0.0.1:23456 x; curl localhost:23456/a; PORT=23456 node s; PORT=30001", "the CI port is rewritten in every spelling, and only that port");
// A step whose script boots its own server when TARGET_URL is unset gets no
// TARGET_URL, as on CI; a script with a fallback, a run naming the URL, or a
// lane step keeps it.
ok(ownBootStep("node scripts/test-wrap-quality.js") === true, "the wrap check runs without TARGET_URL (it boots its own server with Lightning on, as on CI)");
ok(ownBootStep("node scripts/test-sticky-chrome.js") === true, "the sticky chrome check boots its own server too");
ok(ownBootStep("TARGET_URL=http://127.0.0.1:3000 node scripts/test-rendered-tokens.js") === false, "a run that names TARGET_URL keeps it");
ok(ownBootStep("node scripts/test-mcp-http.js") === false, "a script that falls back to the CI port keeps TARGET_URL");
ok(ownBootStep("bash scripts/ci/run-step.sh test-unit-d 3") === false, "a lane step keeps TARGET_URL");
ok(ownBootStep("node scripts/x.js", { read: () => "let BASE = process.env.TARGET_URL;\nbootServer({})" }) === true && ownBootStep("node scripts/x.js", { read: () => "let BASE = process.env.TARGET_URL;" }) === false, "the rule reads the script: no TARGET_URL fallback and a bootServer call");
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

// A step that adds a pinned test package: the package is put in place when it is
// missing, its directory only, and never through a symlinked node_modules.
{
  const { pinnedPackages, placePinned, refreshMain, mainRefusal } = await import("./ci/run-test-job.js");
  const pins = laneJobs().flatMap((job) => jobShards(job).flatMap((shard) => planJob(job, undefined, undefined, { shard }).steps.flatMap((s) => s.pinned || [])));
  ok(pins.some((p) => p.name === "@x402/mcp" && /^\d+\.\d+\.\d+$/.test(p.version)), `the plan carries the packages a lane installs beside the lockfile's (${pins.map((p) => `${p.name}@${p.version}`).join(", ")})`);
  ok(pinnedPackages("npm ci --ignore-scripts").length === 0 && pinnedPackages("npm install --no-save --ignore-scripts a@1.2.3 @b/c@4.5.6").length === 2, "npm ci names none, and each pinned package of a --no-save install is read");
  const tmp = mkdtempSync(join(tmpdir(), "rtj-pin-"));
  try {
    const calls = [];
    const run = (cmd, args, o) => {
      calls.push(cmd);
      if (cmd === "npm") writeFileSync(join(o.cwd, "x.tgz"), "");
      else { mkdirSync(join(o.cwd, "package")); writeFileSync(join(o.cwd, "package", "package.json"), '{"version":"1.0.1"}'); }
      return { status: 0 };
    };
    const own = join(tmp, "own"), linked = join(tmp, "linked"), pin = { name: "@x/y", version: "1.0.1" };
    mkdirSync(join(own, "node_modules", "other"), { recursive: true });
    mkdirSync(linked);
    symlinkSync(join(own, "node_modules"), join(linked, "node_modules"));
    const refused = placePinned(pin, tmp, { root: linked, run });
    ok(!refused.ok && calls.length === 0 && !existsSync(join(own, "node_modules", "@x")), `a symlinked node_modules is not written (${refused.note})`);
    const put = placePinned(pin, tmp, { root: own, run });
    ok(put.ok && calls.length === 2 && existsSync(join(own, "node_modules", "@x", "y", "package.json")) && existsSync(join(own, "node_modules", "other")), "a missing package is put in place and the others stay");
    ok(placePinned(pin, tmp, { root: linked, run }).ok && calls.length === 2, "one already there at the pinned version is used as it is");
    ok(!placePinned({ ...pin, version: "1.0.2" }, tmp, { root: own, run: () => ({ status: 1 }) }).ok && existsSync(join(own, "node_modules", "@x", "y", "package.json")), "a package that cannot be fetched fails the step and leaves what was there");
    // origin/main: a checkout whose copy is behind its remote reads the current one.
    const g = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).stdout.trim();
    const up = join(tmp, "up"), co = join(tmp, "co");
    g(tmp, "init", "-q", "-b", "main", up); g(up, "commit", "-q", "--allow-empty", "-m", "a");
    g(tmp, "clone", "-q", up, co); g(up, "commit", "-q", "--allow-empty", "-m", "b");
    const stale = g(co, "rev-parse", "origin/main");
    ok(refreshMain({ root: co }) && stale !== g(up, "rev-parse", "main") && g(co, "rev-parse", "origin/main") === g(up, "rev-parse", "main"), "a stale origin/main is brought up to date");
    ok(refreshMain({ root: up }) === false, "a remote that cannot be read is reported");
    g(up, "commit", "-q", "--allow-empty", "-m", "c");
    ok(mainRefusal({ root: co, env: {} }) === null && g(co, "rev-parse", "origin/main") === g(up, "rev-parse", "main"), "a suite that compares with origin/main brings its copy up to date first");
    ok(mainRefusal({ root: up, env: {} }) === null, "a checkout with no remote compares with its own main");
    // A clone of a clone: the middle checkout's own main branch was never moved,
    // and its origin/main is current, so the outer copy reads the current one.
    {
      const mid = join(tmp, "mid"), outer = join(tmp, "outer");
      g(tmp, "clone", "-q", up, mid);
      g(mid, "branch", "-f", "main", g(up, "rev-parse", "main~1"));
      g(tmp, "clone", "-q", "--no-checkout", mid, outer);
      g(up, "commit", "-q", "--allow-empty", "-m", "d");
      g(mid, "fetch", "-q", "origin");
      ok(refreshMain({ root: outer }) && g(outer, "rev-parse", "origin/main") === g(up, "rev-parse", "main"), "a copy whose origin is a local checkout with a stale main branch reads that checkout's current origin/main");
      g(mid, "update-ref", "refs/remotes/origin/main", g(up, "rev-parse", "main~3"));
      ok(refreshMain({ root: outer }) && g(outer, "rev-parse", "origin/main") === g(mid, "rev-parse", "main"), "control: a local checkout's main branch ahead of its origin/main is the one read");
    }
    g(co, "remote", "set-url", "origin", join(tmp, "gone"));
    ok(/stale/.test(mainRefusal({ root: co, env: {} }) || "") && mainRefusal({ root: co, env: { GITHUB_ACTIONS: "true" } }) === null, "a copy that cannot be brought up to date is refused, except on a runner's own checkout");
    ok(/mainRefusal\(\)/.test(readFileSync(new URL("./test-bazaar-listing-parity.js", import.meta.url), "utf8")), "the listing parity suite asks before it reads origin/main");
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
  const users = ["test-stall-routes.js", "test-route-query-async.js"].filter((f) => { const s = readFileSync(join(ROOT, "scripts", f), "utf8"); return /if \(schedstatRequired\(\)\) assert\.ok\((?:SCHEDSTAT|OURS_READING === "wall time less run-queue wait")/.test(s) && !/if \(process\.env\.CI\) assert\.ok\(SCHEDSTAT/.test(s); });
  ok(users.length === 2, `the suites that read schedstat themselves follow the same rule (${users.join(", ")})`);
}

// Each job's steps get a data root of their own under RUNNER_TEMP, as a
// runner's own /tmp: a server a step boots itself never opens the shared
// /tmp's SQLite files (another job's, or a stale run's WAL index).
{
  const { baseEnv } = await import("./ci/run-test-job.js");
  const { dataRoot } = await import("../src/data-root.js");
  const a = mkdtempSync(join(tmpdir(), "rtj-a-")), b = mkdtempSync(join(tmpdir(), "rtj-b-"));
  const ea = baseEnv(a), eb = baseEnv(b);
  ok(ea.AGENT402_DATA_DIR === join(a, "data") && eb.AGENT402_DATA_DIR === join(b, "data") && existsSync(ea.AGENT402_DATA_DIR) && dataRoot(ea) === ea.AGENT402_DATA_DIR && dataRoot(ea) !== dataRoot(eb) && dataRoot(ea) !== "/tmp" && ea.AGENT402_JOB_DATA_DIR === ea.AGENT402_DATA_DIR,
    `each job's steps read a data root of their own (${dataRoot(ea)})`);
  rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true });
}

// A step's own boot never takes a fixed port or the shared stores: the
// tool-count sync (a step that boots its own server) uses the port-0 boot
// with file stores of its own, and stops it before it exits.
{
  const src = readFileSync(new URL("./sync-count.js", import.meta.url), "utf8");
  ok(/await bootServer\(\{ env: \{ FREE_MODE: "true" \} \}\)/.test(src) && !/PORT = \d+|spawn\(process\.execPath, \["src\/server\.js"\]/.test(src) && !/process\.exit\(\d\);/.test(src.slice(src.indexOf("const BASE = srv.url;"), src.indexOf("await srv.stop();"))),
    "the tool-count sync boots on port 0 with stores of its own and stops its server before exiting");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
