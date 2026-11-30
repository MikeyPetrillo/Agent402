#!/usr/bin/env node
// Offline: the model-drift alarm holds a stale-high cost row for one run and
// pages every other failure at once.
//   1. the guard's exit code: 3 only when every failing assertion is rule 4b's
//      stale-high one, 1 when any other failure is in the run (a row under
//      the live price included), 0 when clean; the live guard tags exactly the
//      rule 4b assertion and exits through the classifier;
//   2. scripts/model-drift-page.js, run as the workflow runs it, on stubbed
//      saved state: stale-only after stale-only pages, after clean warns,
//      after missing, malformed or old state pages; exit 1 pages; exit 0
//      closes; it writes this run's word for the next run;
//   3. the workflow's issue step, run in bash with stub gh and node: warn
//      neither comments nor closes, page comments on the open issue (or opens
//      one), close closes, and a step with no decision falls back to the exit.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync, mkdtempSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { load as yamlLoad } from "js-yaml";
import { childJson } from "./lib/child-json.js";
import { guardExitCode, resultWord, previousWord, pageDecision, STALE_HIGH_ONLY_EXIT, STALE_HIGH_ONLY_MARKER, PREVIOUS_MAX_AGE_MS } from "./lib/model-drift-result.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// 1. The exit-code classifier.
ok(STALE_HIGH_ONLY_EXIT === 3, "the stale-high-only exit code is 3");
ok(guardExitCode({ failed: 0, staleHighFailed: 0 }) === 0, "a clean run exits 0");
ok(guardExitCode({ failed: 1, staleHighFailed: 1 }) === 3, "a run whose only failure is stale high exits 3");
ok(guardExitCode({ failed: 2, staleHighFailed: 1 }) === 1, "a run with an under-priced row beside a stale-high one exits 1");
ok(guardExitCode({ failed: 1, staleHighFailed: 0 }) === 1, "a run with only an under-priced row exits 1");
ok(guardExitCode({ failed: 1 }) === 1 && guardExitCode({ failed: NaN, staleHighFailed: 1 }) === 1 && guardExitCode({ failed: 1, staleHighFailed: 2 }) === 1, "a count it cannot read exits 1");
ok(!/[0-9]/.test(STALE_HIGH_ONLY_MARKER) && STALE_HIGH_ONLY_MARKER === "guard-result=stale-high-only", "the marker line carries no digit");

const guard = readFileSync(join(ROOT, "scripts/test-gateway-model-ids.js"), "utf8");
const tagged = [...guard.matchAll(/\bok\((.*), "stale-high"\);/g)];
ok(tagged.length === 1 && /high\.length === 0/.test(tagged[0][1]) && /describeStaleHigh/.test(tagged[0][1]), "the live guard tags exactly the rule 4b stale-high assertion");
ok(/if \(kind === "stale-high"\) staleHighFail\+\+/.test(guard), "the guard counts the tagged failures");
ok(/const exitCode = guardExitCode\(\{ failed: fail, staleHighFailed: staleHighFail \}\);/.test(guard) && /process\.exit\(exitCode\);\s*$/.test(guard) && !/process\.exit\(fail \? 1 : 0\)/.test(guard), "the guard exits through the classifier");
ok(/if \(exitCode === STALE_HIGH_ONLY_EXIT\) console\.log\(STALE_HIGH_ONLY_MARKER\)/.test(guard), "the guard prints the marker on exit 3");
ok(/catalog[^\n]*refusing to report green`\);\n\s*process\.exit\(1\)/.test(guard), "a catalog that cannot be read still exits 1");

// Pure decision rules.
ok(resultWord("0") === "clean" && resultWord("3") === "stale-high-only" && resultWord("1") === "failed" && resultWord("") === "failed" && resultWord(undefined) === "failed", "result words");
const NOW = 1_800_000_000_000;
ok(previousWord({ result: "stale-high-only", at: NOW - 6 * 3600_000 }, { now: NOW }) === "stale-high-only", "a six-hour-old word is read");
ok(previousWord({ result: "stale-high-only", at: NOW - PREVIOUS_MAX_AGE_MS - 1 }, { now: NOW }) === "unreadable", "a word older than two intervals is unreadable");
ok(previousWord({ result: "stale-high-only", at: NOW + 3600_000 }, { now: NOW }) === "unreadable", "a word from the future is unreadable");
ok(previousWord({ result: "maybe", at: NOW }, { now: NOW }) === "unreadable" && previousWord(null) === "unreadable" && previousWord({ result: "clean" }) === "unreadable", "a malformed state is unreadable");
ok(pageDecision({ exit: "3", previous: "stale-high-only" }) === "page", "stale after stale pages");
ok(pageDecision({ exit: "3", previous: "clean" }) === "warn", "stale after clean warns");
ok(pageDecision({ exit: "3", previous: "failed" }) === "warn", "stale after another failure warns (that failure already paged)");
ok(pageDecision({ exit: "3", previous: "unreadable" }) === "page", "stale after an unreadable result pages");
ok(pageDecision({ exit: "1", previous: "clean" }) === "page" && pageDecision({ exit: "", previous: "clean" }) === "page", "exit 1 or no exit pages");
ok(pageDecision({ exit: "0", previous: "stale-high-only" }) === "close", "exit 0 closes");

// 2. The decision script, run as the workflow runs it.
const dir = mkdtempSync(join(tmpdir(), "model-drift-hold-"));
const runPage = (result, state) => {
  const file = join(dir, `state-${Math.random().toString(36).slice(2)}.json`);
  if (state !== undefined) writeFileSync(file, typeof state === "string" ? state : JSON.stringify(state));
  const out = join(dir, `out-${Math.random().toString(36).slice(2)}`);
  writeFileSync(out, "");
  const env = { ...process.env, RESULT: result, MODEL_DRIFT_STATE: file, MODEL_DRIFT_NOW: String(NOW), GITHUB_OUTPUT: out };
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/model-drift-page.js")], { env, encoding: "utf8" });
  const json = r.status === 0 ? childJson(r.stdout) : null;
  let saved = null;
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { saved = null; }
  return { status: r.status, json, output: readFileSync(out, "utf8"), saved };
};
const prev = (result, ageH = 6) => ({ result, at: NOW - ageH * 3600_000 });
const cases = [
  ["3", prev("stale-high-only"), "page", "stale-only with previous stale-only pages"],
  ["3", prev("clean"), "warn", "stale-only with previous clean warns only"],
  ["3", undefined, "page", "stale-only with no saved result pages"],
  ["3", "not json", "page", "stale-only with an unreadable saved result pages"],
  ["3", prev("stale-high-only", 30), "page", "stale-only with a saved result older than two intervals pages"],
  ["1", prev("clean"), "page", "exit 1 pages"],
  ["1", prev("stale-high-only"), "page", "exit 1 after stale pages"],
  ["0", prev("stale-high-only"), "close", "exit 0 closes"],
];
for (const [result, state, want, label] of cases) {
  const r = runPage(result, state);
  ok(r.status === 0 && r.json?.decision === want && r.output === `decision=${want}\n`, `${label} (got ${r.json?.decision}, status ${r.status})`);
}
{
  const r = runPage("3", prev("clean"));
  ok(r.saved?.result === "stale-high-only" && r.saved?.at === NOW, "the script saves this run's word for the next run");
  const r2 = runPage("", prev("clean"));
  ok(r2.saved?.result === "failed" && r2.json?.decision === "page", "a guard that wrote no exit saves failed and pages");
}

// 3. The workflow wiring, and its issue step run with stubs.
const wfText = readFileSync(join(ROOT, ".github/workflows/model-drift.yml"), "utf8");
const wf = yamlLoad(wfText);
ok(JSON.stringify(wf.permissions) === JSON.stringify({ contents: "read", issues: "write" }), "the workflow's permissions are read the tree and write issues");
const steps = wf.jobs["model-drift"].steps;
const idx = (pred) => steps.findIndex(pred);
const guardAt = idx((s) => s.id === "guard");
const restoreAt = idx((s) => String(s.uses || "").startsWith("actions/cache/restore@") && s.with?.path === ".model-drift-result.json");
const decideAt = idx((s) => s.id === "decide");
const saveAt = idx((s) => String(s.uses || "").startsWith("actions/cache/save@") && s.with?.path === ".model-drift-result.json");
const pageAt = idx((s) => /^Page \(/.test(s.name || ""));
ok(guardAt >= 0 && restoreAt > guardAt && decideAt > restoreAt && saveAt > decideAt && pageAt > saveAt, "guard, restore, decide, save, page run in that order");
ok(steps[restoreAt]?.with?.["restore-keys"] === "model-drift-result-" && /^model-drift-result-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}$/.test(steps[restoreAt]?.with?.key || "") && steps[saveAt]?.with?.key === steps[restoreAt]?.with?.key, "the result is saved under a per-run key and restored by its prefix");
ok(steps[restoreAt]?.if === "always()" && steps[decideAt]?.if === "always()" && steps[saveAt]?.if === "always()" && steps[pageAt]?.if === "always()", "the hold's steps run whatever the guard did");
ok(steps[decideAt]?.run?.trim() === "node scripts/model-drift-page.js" && steps[decideAt]?.env?.RESULT === "${{ steps.guard.outputs.exit }}" && steps[decideAt]?.env?.MODEL_DRIFT_STATE === ".model-drift-result.json", "the decision step runs the script on the guard's exit");
ok(steps[pageAt]?.env?.DECISION === "${{ steps.decide.outputs.decision }}", "the issue step reads the decision");
ok(/actions\/cache\/(restore|save)@[0-9a-f]{40} /.test(wfText) && !/actions\/cache\/(restore|save)@v/.test(wfText), "the cache actions are pinned by commit");

const stub = mkdtempSync(join(tmpdir(), "model-drift-stub-"));
const log = join(stub, "calls.log");
writeFileSync(join(stub, "gh"), `#!/bin/bash\necho "gh $*" >> "${log}"\nif [ "$1 $2" = "issue list" ]; then [ -n "$STUB_OPEN" ] && case "$*" in *model-catalog*) echo "$STUB_OPEN";; esac; fi\nexit 0\n`);
writeFileSync(join(stub, "node"), `#!/bin/bash\necho "node $*" >> "${log}"\nexit 0\n`);
chmodSync(join(stub, "gh"), 0o755); chmodSync(join(stub, "node"), 0o755);
const script = steps[pageAt].run.replace(/\$\{\{ github\.[a-z_]+ \}\}/g, "x");
const runIssueStep = ({ result, decision, open }) => {
  writeFileSync(log, "");
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: `${stub}:/usr/bin:/bin`, RESULT: result, DECISION: decision, STUB_OPEN: open || "", GITHUB_REPOSITORY: "o/r", GITHUB_SERVER_URL: "https://h", GITHUB_RUN_ID: "1" } });
  const calls = readFileSync(log, "utf8").split("\n").filter((l) => l && !l.startsWith("gh issue list"));
  return { status: r.status, stdout: r.stdout, calls };
};
{
  const w = runIssueStep({ result: "3", decision: "warn", open: "42" });
  ok(w.status === 0 && w.calls.length === 0 && /^::warning::/m.test(w.stdout) && !/[0-9]/.test(w.stdout.split("\n").find((l) => l.startsWith("::warning::")) || "0"), "warn with an open issue writes a warning and neither comments nor closes");
  const w2 = runIssueStep({ result: "3", decision: "warn" });
  ok(w2.calls.length === 0, "warn with no open issue opens none");
  const p = runIssueStep({ result: "3", decision: "page", open: "42" });
  ok(p.calls.length === 1 && /^gh issue comment 42 /.test(p.calls[0]), "page with an open issue comments on it");
  const p2 = runIssueStep({ result: "1", decision: "page" });
  ok(p2.calls.length === 1 && /^node scripts\/check-issue\.js --title "?Scheduled check needs review: model-catalog/.test(p2.calls[0]), "page with no open issue opens one through the opener");
  const c = runIssueStep({ result: "0", decision: "close", open: "42" });
  ok(c.calls.length === 1 && /^gh issue close 42 /.test(c.calls[0]), "close closes the open issue");
  const c2 = runIssueStep({ result: "1", decision: "close", open: "42" });
  ok(c2.calls.length === 1 && /^gh issue comment 42 /.test(c2.calls[0]), "a close decision beside a failing exit pages instead");
  const n = runIssueStep({ result: "3", decision: "", open: "42" });
  ok(n.calls.length === 1 && /^gh issue comment 42 /.test(n.calls[0]), "no decision on a failing exit pages");
  const n0 = runIssueStep({ result: "0", decision: "", open: "42" });
  ok(n0.calls.length === 1 && /^gh issue close 42 /.test(n0.calls[0]), "no decision on a clean exit closes");
}

console.log(`\ntest-model-drift-hold: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
