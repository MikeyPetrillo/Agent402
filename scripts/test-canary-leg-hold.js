#!/usr/bin/env node
// When the paid canary stops starting new paid legs
// (scripts/lib/canary-leg-hold.js), offline:
//   (a) no leg starts with less than 90 s of the job's time limit left, and
//       the limit the script is told is the job's own timeout-minutes;
//   (b) no leg starts while the deploy job of deploy.yml runs on main, read by
//       the gate job (with the run's read-only token) before any paying job,
//       and without a token before each leg;
//   (c) a build that changes mid-run holds the legs after it;
//   (d) a read that fails holds nothing, and a hold is final for the run;
//   (e) the script checks before every paid leg, and a held run is graded,
//       recorded and paged as nothing.
// Every network call is a stub: nothing reaches GitHub, a chain or production,
// and no wallet key is read.
//
//   node scripts/test-canary-leg-hold.js
import { readFileSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import {
  LEG_RESERVE_MS, DEPLOY_CHECK_TTL_MS, HELD_EXIT_CODE, DEPLOY_WORKFLOW_FILE, DEPLOY_JOB_NAME, DEPLOY_BRANCH,
  jobTimeLeftMs, timeLimitHold, readDeployInProgress, readServedBuild, createLegHold,
} from "./lib/canary-leg-hold.js";

let passed = 0, failed = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (c) passed++; else failed++; };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const REPO = "owner/repo";
const T0 = 1_800_000_000; // the job's start, epoch seconds
const envAt = (extra = {}) => ({ CANARY_JOB_STARTED_AT: String(T0), CANARY_JOB_TIMEOUT_MINUTES: "10", ...extra });

// ------------------------------------------------------------- (a) the time limit
{
  ok(LEG_RESERVE_MS === 90_000, "the reserve is 90 s");
  ok(jobTimeLeftMs(envAt(), T0 * 1000) === 600_000 && jobTimeLeftMs(envAt(), (T0 + 520) * 1000) === 80_000, "time left is the job's start plus its limit, less now");
  ok(timeLimitHold(envAt(), (T0 + 509) * 1000) === null && timeLimitHold(envAt(), (T0 + 510) * 1000) === null && /^89 s of the job's time limit remain/.test(timeLimitHold(envAt(), (T0 + 511) * 1000) || ""), "a leg may start with 90 s left and not with 89");
  ok(/^0 s of/.test(timeLimitHold(envAt(), (T0 + 700) * 1000) || ""), "past the limit it holds too");
  ok(jobTimeLeftMs({}, 1) === null && timeLimitHold({}, 1) === null && timeLimitHold({ CANARY_JOB_STARTED_AT: String(T0) }, (T0 + 9999) * 1000) === null && timeLimitHold({ CANARY_JOB_STARTED_AT: "x", CANARY_JOB_TIMEOUT_MINUTES: "10" }, 1) === null, "a run that states no limit (a local or hand run) has none to keep clear of");
}

// ------------------------------------------------------------- (b) the deploy read
// A GitHub that answers the runs list and each run's jobs.
function github({ runs = [], jobs = {}, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, auth: init.headers?.Authorization || null });
    if (u.endsWith("/health")) return json(200, { ok: true, meta: { build: fetchImpl.build } });
    if (status !== 200) return json(status, { message: "rate limited" });
    if (u.includes(`/actions/workflows/${DEPLOY_WORKFLOW_FILE}/runs?`)) return json(200, { workflow_runs: runs });
    const m = /\/actions\/runs\/(\d+)\/jobs\?.*page=(\d+)/.exec(u);
    if (m) return json(200, { jobs: (jobs[m[1]] || [])[Number(m[2]) - 1] || [] });
    return json(404, {});
  };
  fetchImpl.build = "abc1234";
  return { fetchImpl, calls };
}
const run = (id, head_branch = DEPLOY_BRANCH) => ({ id, head_branch, status: "in_progress" });
const job = (name, status) => ({ name, status });
{
  const idle = github();
  const a = await readDeployInProgress({ repo: REPO, token: "tok", fetchImpl: idle.fetchImpl });
  ok(a.inProgress === false && !a.unknown && idle.calls.length === 1 && idle.calls[0].url.includes(`/repos/${REPO}/actions/workflows/deploy.yml/runs?branch=main&status=in_progress`) && idle.calls[0].auth === "Bearer tok", "no deploy run in progress: one read, of deploy.yml's runs on main, with the token it was given");
  const testing = github({ runs: [run(7)], jobs: { 7: [[job("test", "in_progress"), job(DEPLOY_JOB_NAME, "queued"), job("deploy-docs", "in_progress")]] } });
  ok((await readDeployInProgress({ repo: REPO, fetchImpl: testing.fetchImpl })).inProgress === false && testing.calls.every((c) => c.auth === null), "a deploy.yml run still in its tests, its deploy job not started, is no deploy in progress (and no token is sent when none is given)");
  const deploying = github({ runs: [run(7), run(8)], jobs: { 7: [[job("test", "completed")]], 8: [[job("test", "completed"), job(DEPLOY_JOB_NAME, "in_progress")]] } });
  const d = await readDeployInProgress({ repo: REPO, fetchImpl: deploying.fetchImpl });
  ok(d.inProgress === true && d.runId === 8, "a run whose deploy job is running is a deploy in progress, and it is named");
  const page2 = github({ runs: [run(9)], jobs: { 9: [Array.from({ length: 100 }, (_, i) => job(`lane-${i}`, "completed")), [job(DEPLOY_JOB_NAME, "in_progress")]] } });
  ok((await readDeployInProgress({ repo: REPO, fetchImpl: page2.fetchImpl })).inProgress === true, "the deploy job is found on a second page of a run's jobs");
  const other = github({ runs: [run(5, "some-branch")], jobs: { 5: [[job(DEPLOY_JOB_NAME, "in_progress")]] } });
  ok((await readDeployInProgress({ repo: REPO, fetchImpl: other.fetchImpl })).inProgress === false, "a run on another branch is not a production deploy");
  const limited = github({ status: 403 });
  const u = await readDeployInProgress({ repo: REPO, fetchImpl: limited.fetchImpl });
  ok(u.inProgress === false && u.unknown === "HTTP 403", "a refused read is no hold, and says it could not read");
  const thrown = await readDeployInProgress({ repo: REPO, fetchImpl: async () => { throw new Error("socket hang up"); } });
  ok(thrown.inProgress === false && /socket hang up/.test(thrown.unknown), "a read that throws is no hold");
  let asked = 0;
  const bad = await readDeployInProgress({ repo: "not a repo/../x", fetchImpl: async () => { asked++; return json(200, {}); } });
  ok(bad.inProgress === false && asked === 0, "a repository name that is not one is never put in a URL");
}

// ------------------------------------------------------------- (b) (c) (d) the run's hold
{
  // Time moves only when the test says.
  let nowMs = T0 * 1000;
  const lines = [];
  const g = github();
  const hold = createLegHold({ env: envAt({ CANARY_DEPLOY_WATCH_REPO: REPO }), target: "http://t", now: () => nowMs, fetchImpl: g.fetchImpl, log: (l) => lines.push(l), warn: (l) => lines.push(l) });
  ok((await hold.check()) === null && g.calls.length === 2 && g.calls.every((c) => c.auth === null), "a leg starts with time left and no deploy: one build read and one deploy read, neither with a token");
  for (let i = 0; i < 5; i++) await hold.check();
  ok(g.calls.length === 2, `the answer is kept for ${DEPLOY_CHECK_TTL_MS / 1000} s: five more legs ask nothing`);
  nowMs += DEPLOY_CHECK_TTL_MS;
  ok((await hold.check()) === null && g.calls.length === 4, "past that, the next leg asks again");
  // A deploy starts mid-run.
  nowMs += DEPLOY_CHECK_TTL_MS;
  const calls0 = g.calls.length;
  const d = github({ runs: [run(8)], jobs: { 8: [[job(DEPLOY_JOB_NAME, "in_progress")]] } });
  const mid = createLegHold({ env: envAt({ CANARY_DEPLOY_WATCH_REPO: REPO }), now: () => nowMs, fetchImpl: d.fetchImpl, log: (l) => lines.push(l) });
  const why = await mid.check();
  ok(/a production deploy is in progress \(the deploy job of deploy\.yml run 8 on main\)/.test(why || "") && mid.kind === "deploy" && lines.filter((l) => /HELD/.test(l)).length === 1, `a deploy in progress holds the leg, with one line that says why (${why})`);
  const n = d.calls.length;
  nowMs += 10 * DEPLOY_CHECK_TTL_MS;
  d.fetchImpl.build = "abc1234";
  ok((await mid.check()) === why && (await mid.check()) === why && d.calls.length === n && mid.notStarted === 3, "a hold is final for the run: later legs are not started and nothing is asked again");
  ok(g.calls.length === calls0, "the first run's hold was not touched");
}
{
  // The build the server reports changes mid-run.
  let nowMs = T0 * 1000;
  const g = github();
  const hold = createLegHold({ env: envAt(), target: "http://t", now: () => nowMs, fetchImpl: g.fetchImpl, log: () => {} });
  ok((await hold.check()) === null && g.calls.length === 1 && g.calls[0].url === "http://t/health", "with no repository named, only the server's build is read");
  nowMs += DEPLOY_CHECK_TTL_MS;
  ok((await hold.check()) === null, "the same build is no hold");
  g.fetchImpl.build = "def5678";
  nowMs += DEPLOY_CHECK_TTL_MS;
  const why = await hold.check();
  ok(/production changed build mid-run \(abc1234 to def5678\)/.test(why || "") && hold.kind === "deploy", `a new build mid-run holds the legs after it (${why})`);
  ok((await readServedBuild({ target: "http://t", fetchImpl: async () => json(200, { ok: true, meta: { build: "unknown" } }) })) === null && (await readServedBuild({ target: "http://t", fetchImpl: async () => { throw new Error("down"); } })) === null && (await readServedBuild({ target: null })) === null, "a server that names no build, or cannot be read, gives none to compare");
  // A build that could not be read once is not a change.
  let n = 0;
  const flaky = createLegHold({ env: {}, target: "http://t", now: () => (nowMs += DEPLOY_CHECK_TTL_MS), fetchImpl: async () => (++n === 2 ? json(503, {}) : json(200, { meta: { build: "abc1234" } })), log: () => {} });
  ok((await flaky.check()) === null && (await flaky.check()) === null && (await flaky.check()) === null, "a build read that fails once is no change");
}
{
  // The time limit, through the hold: it needs no read at all.
  let nowMs = (T0 + 505) * 1000;
  const g = github();
  const lines = [];
  const hold = createLegHold({ env: envAt({ CANARY_DEPLOY_WATCH_REPO: REPO }), target: "http://t", now: () => nowMs, fetchImpl: g.fetchImpl, log: (l) => lines.push(l) });
  ok((await hold.check()) === null, "95 s before the limit a leg still starts");
  nowMs = (T0 + 515) * 1000;
  const why = await hold.check();
  ok(/85 s of the job's time limit remain/.test(why || "") && hold.kind === "time-limit" && hold.notStarted === 1 && lines.length === 1, `85 s before it none does (${why})`);
  // A deploy read that cannot answer: legs run, and it is said once.
  const warns = [];
  let t = T0 * 1000;
  const blind = createLegHold({ env: envAt({ CANARY_DEPLOY_WATCH_REPO: REPO }), now: () => (t += DEPLOY_CHECK_TTL_MS), fetchImpl: github({ status: 403 }).fetchImpl, log: () => {}, warn: (l) => warns.push(l) });
  ok((await blind.check()) === null && (await blind.check()) === null && warns.length === 1 && /could not read \(HTTP 403\)/.test(warns[0]), "a deploy read that is refused holds nothing and warns once");
  const none = createLegHold({ env: {}, fetchImpl: async () => { throw new Error("never asked"); } });
  ok((await none.check()) === null && none.reason === null, "a local run with no limit, repository or target is never held");
}

// ------------------------------------------------------------- (e) the script and the workflow
{
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  const main = src.slice(src.indexOf("async function main()"));
  const opens = main.split("\n").filter((l) => /^ {2}(else )?await \(async \(\) => \{$/.test(l));
  const legs = main.split("\n").filter((l) => l === "  await paidLeg(async () => {");
  ok(legs.length >= 14 && opens.length === 1 && opens[0].startsWith("  else await"), `every leg group in main() starts through the hold (${legs.length}); the one bare block is the unpaid options audit, run only when nothing was held`);
  ok(/const paidLeg = async \(run\) => \{ if \(await legHold\.check\(\)\) return undefined; return run\(\); \};/.test(main), "paidLeg runs a leg only when the hold says a leg may start");
  const toolsLoop = main.slice(main.indexOf("for (const t of TOOLS) {"), main.indexOf("// Held before the tool legs finished"));
  ok(/if \(await legHold\.check\(\)\) \{ toolLegsHeld = true; break; \}\n\s+const url = /.test(toolsLoop), "the tool loop asks before each tool it would buy");
  const pinned = main.slice(main.indexOf("].filter((leg) => RAIL_PLAN.due(leg.key))) {"));
  ok(/^\]\.filter\(\(leg\) => RAIL_PLAN\.due\(leg\.key\)\)\) \{\n\s+if \(await legHold\.check\(\)\) break;/.test(pinned), "the pinned EVM legs ask before each chain");
  ok(/if \(toolLegsHeld\) \{\n[^\n]*\n\s+process\.exit\(HELD_EXIT_CODE\);/.test(main) && HELD_EXIT_CODE === 6 && main.indexOf("process.exit(HELD_EXIT_CODE)") < main.indexOf("decideCanary(results)"), "a run held before its tool legs finished exits 6 before anything is graded");
  ok(/createLegHold\(\{ env: process\.env, target: TARGET, targetFetch: synthFetch \}\)/.test(main) && !/CANARY_DEPLOY_WATCH_TOKEN|GH_TOKEN|GITHUB_TOKEN/.test(src), "the script's hold reads the target's build with the canary's marked fetch and holds no GitHub token");
  // The marker never leaves for GitHub: the two reads use the fetch each was given.
  {
    const seen = { target: [], github: [] };
    const hold = createLegHold({ env: { CANARY_DEPLOY_WATCH_REPO: REPO }, target: "http://t", targetFetch: async (u) => { seen.target.push(String(u)); return json(200, { meta: { build: "abc1234" } }); }, fetchImpl: async (u) => { seen.github.push(String(u)); return json(200, { workflow_runs: [] }); }, log: () => {} });
    await hold.check();
    ok(seen.target.join() === "http://t/health" && seen.github.length === 1 && seen.github[0].startsWith("https://api.github.com/"), "the build is read with the target's fetch and GitHub with the plain one");
  }

  const wfText = readFileSync(new URL("../.github/workflows/paid-canary.yml", import.meta.url), "utf8");
  const wf = load(wfText);
  const C = wf.jobs.canary, G = wf.jobs.gate, L = wf.jobs["lightning-leg"];
  const buy = C.steps.find((st) => st.id === "canary");
  ok(/CANARY_JOB_STARTED_AT=\$\(date \+%s\)" >> "\$GITHUB_ENV"/.test(String(C.steps[0].run || "")), "the buy job's first step records the job's start");
  ok(Number(buy.env.CANARY_JOB_TIMEOUT_MINUTES) === Number(C["timeout-minutes"]) && Number(C["timeout-minutes"]) * 60_000 > 2 * LEG_RESERVE_MS && !("timeout-minutes" in buy), `the limit the buy step is told is the job's own timeout-minutes (${buy.env.CANARY_JOB_TIMEOUT_MINUTES} of ${C["timeout-minutes"]}), and no shorter step limit cuts it first`);
  ok(/^\$\{\{\s*github\.repository\s*\}\}$/.test(String(buy.env.CANARY_DEPLOY_WATCH_REPO || "")), "the buy step names the repository whose deploy runs it watches");
  ok(/"\$CODE" = "6" \]; then\s+echo "result=held"/.test(buy.run), "exit 6 is the result `held`");
  const record = C.steps.find((st) => /^Record settlement/.test(st.name || ""));
  ok(/\n\s+held\) [^\n]*exit 0 ;;/.test(record.run) && !/held\)[^\n]*OK=/.test(record.run), "a held run records no observation on /status");
  const page = wf.jobs.page.steps.find((st) => /^Alert on failure/.test(st.name || ""));
  ok(/case "\$CANARY_RESULT" in ok\|ok-low\|fail\|underfunded\|partial-rail\|noconfig\) RESULT="\$CANARY_RESULT" ;; \*\) RESULT="" ;; esac/.test(page.run), "and the page job reads `held` as no result: no issue is opened or closed on it");
  // The gate's read, before any paying job.
  const dep = G.steps.find((st) => st.id === "deploy");
  const depAt = G.steps.indexOf(dep);
  ok(dep && !dep.if && /node scripts\/canary-deploy-watch\.js/.test(dep.run) && /github\.token/.test(String(dep.env?.GH_TOKEN || "")) && Object.keys(dep.env).join() === "GH_TOKEN" && dep["continue-on-error"] === true, "the gate asks GitHub on every event, with the run's token and nothing else, in a step that cannot fail the job");
  ok(G.permissions?.actions === "read" && G.permissions?.contents === "read" && Object.keys(G.permissions).length === 2, "the gate job's token reads actions and contents only");
  ok(G.steps.every((st) => !/npm |npx /.test(String(st.run || ""))) && G.steps.filter((st) => st.uses).every((st) => /^actions\/checkout@[0-9a-f]{40}$/.test(st.uses) && st.with?.["persist-credentials"] === false) && !/secrets\./.test(JSON.stringify(G)), "the gate job installs nothing, names no secret, and its checkout keeps no credentials");
  ok(/^\$\{\{\s*steps\.deploy\.outputs\.skip\s*\|\|\s*steps\.fresh\.outputs\.skip\s*\}\}$/.test(String(G.outputs.skip)) && depAt >= 0, "a deploy in progress is the gate's skip, which every paying job reads");
  const paying = ["lightning-tokens", "lightning-leg", "canary"].map((id) => wf.jobs[id]);
  ok(paying.every((j) => /needs\.gate\.outputs\.skip != 'true'/.test(String(j.if))), "the paying jobs do not start on a skip");
  const legStep = L.steps.find((st) => /canary-lightning-child\.js/.test(st.run || ""));
  const secs = Number((/timeout -s KILL (\d+) /.exec(legStep.run) || [])[1]);
  const mins = Number((/CANARY_JOB_TIMEOUT_MINUTES=(\d+) /.exec(legStep.run) || [])[1]);
  ok(secs > 0 && mins * 60 === secs && /CANARY_JOB_STARTED_AT="\$\(date \+%s\)" /.test(legStep.run) && /CANARY_DEPLOY_WATCH_REPO="\$GITHUB_REPOSITORY"/.test(legStep.run), `the Lightning leg is told its own deadline (${mins} min, the ${secs} s it is stopped at) and the repository to watch`);
  const child = readFileSync(new URL("./canary-lightning-child.js", import.meta.url), "utf8");
  ok((child.match(/await legHold\.check\(\)/g) || []).length === 2 && /held \? notStarted\(held\) : await runLightningLeg/.test(child) && /if \(why\) \{ out\.legs\[name\] = notStarted\(why\);/.test(child), "the Lightning child asks before each of its legs, and a leg not started is a skip that says why");

  // The gate's script, run for real against a stub GitHub is not possible
  // offline (it calls api.github.com); with no repository it must still end 0
  // and write no skip.
  const dir = mkdtempSync(join(tmpdir(), "canary-hold-"));
  const out = join(dir, "out");
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./canary-deploy-watch.js", import.meta.url))], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "" }, encoding: "utf8", timeout: 30_000 });
  let wrote = "";
  try { wrote = readFileSync(out, "utf8"); } catch { wrote = ""; }
  ok(r.status === 0 && wrote === "" && /could not be read \(no repository named\) - proceeding/.test(r.stdout), "the gate's script ends 0 and writes no skip when it cannot read");
}

console.log(`\ntest-canary-leg-hold: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
