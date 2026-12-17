#!/usr/bin/env node
// A sharded test lane must run every script it names exactly once.
//
//   node scripts/test-ci-shards.js
//
// A lane split across N runners (scripts/lib/ci-shards.js) can lose a script
// without any test going red: a step pinned to a shard that does not exist is
// skipped in every shard, a `t` filter that is off by one skips every Nth
// script everywhere, and a step left unpinned runs N times. Each of those
// reads as a green lane. This runs every shard of every sharded lane in
// deploy.yml as a dry run (each `t` step under bash with `node` stubbed to
// record the script it was handed, each single-script step by its `if:`), and
// requires the union over shards to equal the lane's script list with no
// script in two shards. The same check runs on mutated copies of the workflow
// below, each of which must fail.
import { pushAll } from "./lib/spread-safe.js";
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { load } from "js-yaml";
import { shardCount, shardJobName, laneJobNames, inShard, shardFromEnv, pickShard, runsSoloChecks } from "./lib/ci-shards.js";
import { expandedDeployWorkflow, rawDeployWorkflow, RUNNER } from "./lib/ci-workflow.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The lane lists live in scripts/ci/lanes; the expanded text puts each back in its step.
const WF_TEXT = expandedDeployWorkflow();
const wf = load(WF_TEXT);

// Scripts a step runs on every shard because the others need what they leave
// (OCR data, apt packages), and scripts that split their own work by the
// shard rule. Neither may carry a shard `if:`. ci/redis-appendonly.js turns
// Redis persistence on before the journal suites of every shard.
const SETUP = new Set(["fetch-tessdata.js", "ci/redis-appendonly.js"]);
const SELF_SHARDED = new Set(["test-redos-free-tier.js"]);

const live = (run) => String(run || "").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
// Token scan, not one regex: after each `node` word, skip its flag tokens (and a
// flag's value) and take the first scripts/<name>.js.
const scriptRefs = (run) => {
  const out = [];
  for (const line of live(run).split("\n")) {
    const tok = line.split(/\s+/).filter(Boolean).map((t) => t.slice(t.lastIndexOf("(") + 1).replace(/^["'`]+/, ""));
    for (let i = 0; i < tok.length; i++) {
      if (tok[i] !== "node") continue;
      let k = i + 1;
      while (k < tok.length && tok[k].startsWith("-")) k += tok[k].includes("=") || !tok[k + 1] || tok[k + 1].startsWith("scripts/") || tok[k + 1].startsWith("-") ? 1 : 2;
      const m = k < tok.length ? /^scripts\/([\w.-]+\.m?js)$/.exec(tok[k].replace(/[;&|)]+$/, "")) : null;
      if (m) out.push(m[1]);
    }
  }
  return out;
};
const definesT = (run) => /^\s*t\(\)\s*\{/m.test(String(run || ""));

const tmp = mkdtempSync(join(tmpdir(), "a402-shards-"));
const bin = join(tmp, "bin");
spawnSync("mkdir", ["-p", bin]);
// `node` records the script it was handed, and fails when that script is
// $FAIL_SCRIPT (unset: never); `docker` and `curl` do nothing.
writeFileSync(join(bin, "node"), '#!/bin/sh\nfor a in "$@"; do case "$a" in scripts/*) echo "${a#scripts/}" >> "$SHARD_REC"; [ -n "$FAIL_SCRIPT" ] && [ "${a#scripts/}" = "$FAIL_SCRIPT" ] && exit 1; break;; esac; done\nexit 0\n');
writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n");
chmodSync(join(bin, "node"), 0o755);
chmodSync(join(bin, "docker"), 0o755);

// A step's own env, expressions read as "x" (as in the step's script).
const stepEnv = (step) => Object.fromEntries(Object.entries(step.env || {}).map(([k, v]) => [k, String(v).replace(/\$\{\{[^}]*\}\}/g, "x")]));

let simCount = 0;
/** Problems with one workflow's sharded lanes (empty = sound). */
function analyze(w) {
  const problems = [];
  const sharded = Object.entries(w.jobs || {}).filter(([, j]) => j.strategy?.matrix?.shard !== undefined);
  for (const [key, job] of sharded) {
    const n = shardCount(job);
    const list = job.strategy.matrix.shard;
    if (!(n >= 2 && list.every((v, i) => v === i + 1))) problems.push(`${key}: matrix.shard is not [1..N] (${JSON.stringify(list)})`);
    if (Object.keys(job.strategy.matrix).length !== 1) problems.push(`${key}: the matrix has keys other than shard`);
    if (job.strategy["fail-fast"] !== false) problems.push(`${key}: fail-fast is not false, so one shard's failure would cancel the others`);
    if (job.name !== shardJobName(key, n)) problems.push(`${key}: name is not the shard name (${job.name})`);
    if (job.env?.CI_SHARD !== "${{ matrix.shard }}" || String(job.env?.CI_SHARDS) !== String(n)) problems.push(`${key}: CI_SHARD/CI_SHARDS do not carry the matrix (${job.env?.CI_SHARD}, ${job.env?.CI_SHARDS} for ${n})`);

    const expected = [];
    const ran = new Map();
    const note = (s, k) => { if (!ran.has(s)) ran.set(s, []); ran.get(s).push(k); };
    for (const step of job.steps || []) {
      const refs = scriptRefs(step.run);
      if (definesT(step.run)) pushAll(expected, refs.filter((r) => !SETUP.has(r)));
      else for (const r of refs) {
        if (SETUP.has(r) || SELF_SHARDED.has(r)) {
          if (step.if !== undefined) problems.push(`${key}: ${r} carries if: ${step.if}, but it runs in every shard`);
        } else {
          expected.push(r);
          if (step.if === undefined) continue; // counted below as running in every shard
          if (!/^matrix\.shard == \d+$/.test(String(step.if))) problems.push(`${key}: ${r} runs under if: ${step.if}, not a shard pin`);
        }
      }
    }
    for (let k = 1; k <= n; k++) {
      const runnerTemp = mkdtempSync(join(tmp, `${key}-${k}-`));
      const rec = join(runnerTemp, "rec");
      writeFileSync(rec, "");
      for (const step of job.steps || []) {
        const pin = /^matrix\.shard == (\d+)$/.exec(String(step.if ?? ""));
        const runsHere = step.if === undefined || (pin && Number(pin[1]) === k);
        if (definesT(step.run)) {
          if (step.if !== undefined) { problems.push(`${key}: a t step carries if: ${step.if}`); continue; }
          const script = String(step.run).replace(/\$\{\{[^}]*\}\}/g, "x");
          const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...stepEnv(step), PATH: `${bin}:${process.env.PATH}`, HOME: runnerTemp, RUNNER_TEMP: runnerTemp, CI_SHARD: String(job.env?.CI_SHARD === "${{ matrix.shard }}" ? k : job.env?.CI_SHARD), CI_SHARDS: String(job.env?.CI_SHARDS), SHARD_REC: rec } });
          simCount++;
          if (r.status !== 0) problems.push(`${key} shard ${k}: step "${step.name}" exits ${r.status} in the dry run (${(r.stderr || "").trim().slice(0, 160)})`);
          continue;
        }
        if (!runsHere) continue;
        for (const s of scriptRefs(step.run)) if (!SETUP.has(s) && !SELF_SHARDED.has(s)) note(s, k);
      }
      for (const s of readFileSync(rec, "utf8").split("\n").filter(Boolean)) if (!SETUP.has(s)) note(s, k);
    }
    const counts = new Map();
    for (const s of expected) counts.set(s, (counts.get(s) || 0) + 1);
    for (const [s, c] of counts) if (c > 1) problems.push(`${key}: ${s} is listed ${c} times`);
    for (const s of counts.keys()) {
      const where = ran.get(s) || [];
      if (where.length === 0) problems.push(`${key}: ${s} runs in no shard`);
      else if (where.length > 1) problems.push(`${key}: ${s} runs in shards ${where.join(",")}`);
    }
    for (const s of ran.keys()) if (!counts.has(s)) problems.push(`${key}: ${s} ran but is not in the lane's list`);
  }
  return { problems, sharded: sharded.map(([k]) => k) };
}

const clone = () => structuredClone(wf);
try {
  // The workflow as committed.
  const real = analyze(wf);
  for (const p of real.problems) console.error(`  ${p}`);
  ok(real.sharded.length >= 1, `sharded lanes found: ${real.sharded.join(", ")}`);
  ok(real.problems.length === 0, "every script a sharded lane names runs in exactly one of its shards");
  ok(simCount > 0, `the t steps ran as a dry run (${simCount} step runs)`);
  for (const key of real.sharded) {
    const j = wf.jobs[key];
    const names = laneJobNames(key, j);
    ok(names.length === shardCount(j) && names[0] === key && names.every((nm, i) => i === 0 || nm === `${key} (${i + 1}/${names.length})`),
      `${key}: the job names the tree gate requires are ${names.join(" | ")}`);
    for (const gate of ["deploy", "publish"]) {
      ok([].concat(wf.jobs[gate]?.needs || []).includes(key), `${gate} needs ${key} (the matrix result covers every shard)`);
    }
  }
  ok(laneJobNames("test-x", { steps: [] }).join() === "test-x", "an unsharded lane is required under its own name");

  // The expanded text is what the checks above read; the runner is what CI runs.
  // Run both for every shard of every lane that uses the runner and require the
  // same scripts in the same order: a runner that drifts from its expansion
  // fails here.
  const rawWf = load(rawDeployWorkflow());
  const runnerStep = (s) => new RegExp(`^bash ${RUNNER.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} \\S+ \\S+$`).test(String(s.run || "").trim());
  let compared = 0;
  for (const [key, job] of Object.entries(rawWf.jobs)) {
    const rSteps = (job.steps || []).filter(runnerStep);
    if (!rSteps.length) continue;
    const xSteps = (wf.jobs[key].steps || []).filter((s) => definesT(s.run));
    const n = shardCount(job);
    for (let k = 1; k <= n; k++) {
      const shardEnv = job.env?.CI_SHARDS !== undefined ? { CI_SHARD: String(k), CI_SHARDS: String(job.env.CI_SHARDS) } : {};
      const record = (steps, argsOf) => {
        const dir = mkdtempSync(join(tmp, `cmp-${key}-${k}-`));
        const rec = join(dir, "rec");
        writeFileSync(rec, "");
        const codes = steps.map((step) => spawnSync("bash", argsOf(step), { encoding: "utf8", env: { ...stepEnv(step), PATH: `${bin}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, SHARD_REC: rec, ...shardEnv } }).status);
        return { codes, list: readFileSync(rec, "utf8") };
      };
      const viaRunner = record(rSteps, (step) => String(step.run).trim().split(/\s+/).slice(1));
      const viaText = record(xSteps, (step) => ["-c", String(step.run).replace(/\$\{\{[^}]*\}\}/g, "x")]);
      compared++;
      ok(viaRunner.codes.every((c) => c === 0) && rSteps.length === xSteps.length && viaRunner.list === viaText.list && viaText.list.length > 0,
        `${key} shard ${k}/${n}: ${RUNNER} runs the same ${viaText.list.split("\n").filter(Boolean).length} scripts in the same order as the expanded steps`);
    }
  }
  ok(compared >= 20, `the runner was compared with its expansion on ${compared} lane shards`);

  // A failure moves no script out of its shard. A step that stopped at its
  // first failing script left its later `t` calls uncounted, so every later
  // step of a sharded lane moved one place in the round robin and a script ran
  // in no shard (or two) on a run that goes on past a failure (run-test-job.js
  // --keep-going, a step under `if: always()`). With a failure injected into
  // each sharded lane's first multi-script step, every step of every shard is
  // run through the runner, and each script must run in exactly one shard, the
  // failing step must end 1 in the shard that ran it and every other step 0.
  // The same check over the runner as it was (exit at the first failure) must
  // fail, so the check is not empty.
  const runnerDir = (mutate) => {
    const d = mkdtempSync(join(tmp, "runner-"));
    spawnSync("mkdir", ["-p", join(d, "ci")]);
    const src = readFileSync(new URL("./ci/run-step.sh", import.meta.url), "utf8");
    writeFileSync(join(d, "ci", "run-step.sh"), mutate(src));
    symlinkSync(fileURLToPath(new URL("./ci/lanes", import.meta.url)), join(d, "ci", "lanes"));
    return join(d, "ci", "run-step.sh");
  };
  const afterFailure = (runner) => {
    const problems = [];
    let lanes = 0;
    for (const [key, job] of Object.entries(rawWf.jobs)) {
      if (job.env?.CI_SHARDS === undefined) continue;
      const rSteps = (job.steps || []).filter(runnerStep);
      const xSteps = (wf.jobs[key].steps || []).filter((s) => definesT(s.run));
      const firstMulti = xSteps.findIndex((s) => scriptRefs(s.run).filter((r) => !SETUP.has(r)).length >= 2);
      if (firstMulti < 0 || rSteps.length !== xSteps.length) continue;
      const failing = scriptRefs(xSteps[firstMulti].run).filter((r) => !SETUP.has(r))[0];
      const expected = xSteps.flatMap((s) => scriptRefs(s.run).filter((r) => !SETUP.has(r)));
      const where = new Map(expected.map((r) => [r, []]));
      lanes++;
      const n = shardCount(job);
      for (let k = 1; k <= n; k++) {
        const dir = mkdtempSync(join(tmp, `fail-${key}-${k}-`));
        const rec = join(dir, "rec");
        writeFileSync(rec, "");
        const codes = rSteps.map((step) => {
          const [lane, id] = String(step.run).trim().split(/\s+/).slice(2);
          return spawnSync("bash", [runner, lane, id], { encoding: "utf8", env: { ...stepEnv(step), PATH: `${bin}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, SHARD_REC: rec, FAIL_SCRIPT: failing, CI_SHARD: String(k), CI_SHARDS: String(job.env.CI_SHARDS) } }).status;
        });
        const ran = readFileSync(rec, "utf8").split("\n").filter((x) => x && !SETUP.has(x));
        for (const r of ran) { if (where.has(r)) where.get(r).push(k); else problems.push(`${key}: ${r} ran but is not in the lane's list`); }
        const failedHere = ran.includes(failing);
        codes.forEach((c, i) => { if (c !== (failedHere && i === firstMulti ? 1 : 0)) problems.push(`${key} shard ${k}: step ${i + 1} ends ${c}${failedHere && i === firstMulti ? " (its script failed: 1 expected)" : ""}`); });
      }
      for (const [r, ks] of where) if (ks.length !== 1) problems.push(`${key}: after ${failing} failed, ${r} ran in ${ks.length ? `shards ${ks.join(",")}` : "no shard"}`);
    }
    return { problems, lanes };
  };
  const fixed = afterFailure(fileURLToPath(new URL("./ci/run-step.sh", import.meta.url)));
  for (const p of fixed.problems.slice(0, 10)) console.error(`  ${p}`);
  ok(fixed.lanes >= 1 && fixed.problems.length === 0, `with a failure injected into each of ${fixed.lanes} sharded lanes, every script still runs in exactly one shard and only the failing step ends 1`);
  const stopAtFailure = runnerDir((src) => src.split("trap 'exit 1' EXIT; return 0;").join("exit 1;"));
  const old = afterFailure(stopAtFailure);
  ok(old.problems.some((p) => /ran in (no shard|shards \d+,\d+)/.test(p)), `mutation caught: a runner that stops its step at the first failure (${old.problems.find((p) => /ran in/.test(p)) || "no problem reported"})`);

  // The round-robin rule over a list: every index in exactly one shard.
  for (const total of [1, 2, 3, 5]) {
    let bad = 0;
    for (let i = 0; i < 1000; i++) {
      const owners = Array.from({ length: total }, (_, k) => k + 1).filter((k) => inShard(i, k, total));
      if (owners.length !== 1) bad++;
    }
    ok(bad === 0, `inShard puts each of 1000 items in exactly one of ${total} shard(s)`);
  }
  ok(JSON.stringify(shardFromEnv({})) === JSON.stringify({ shard: 1, total: 1 }), "no shard variables: the whole run");
  ok(JSON.stringify(shardFromEnv({ CI_SHARD: "2", CI_SHARDS: "3" })) === JSON.stringify({ shard: 2, total: 3 }), "CI_SHARD=2 CI_SHARDS=3 reads as shard 2 of 3");
  for (const env of [{ CI_SHARD: "3", CI_SHARDS: "2" }, { CI_SHARD: "0", CI_SHARDS: "2" }, { CI_SHARD: "1" }, { CI_SHARD: "x", CI_SHARDS: "2" }]) {
    let threw = false; try { shardFromEnv(env); } catch { threw = true; }
    ok(threw, `shardFromEnv refuses ${JSON.stringify(env)}`);
  }
  const redos = readFileSync(new URL("./test-redos-free-tier.js", import.meta.url), "utf8");
  ok(/pickShard\(jobs, SHARD\)/.test(redos) && /const SHARD = shardFromEnv\(\)/.test(redos), "the event-loop guard splits its calls by the same rule");
  const gate = readFileSync(new URL("./ci-tree-gate.js", import.meta.url), "utf8");
  ok(/laneJobNames\(/.test(gate), "the tree gate requires every shard's job name");

  // Each mutation below must be caught. Without these, a check that finds
  // nothing proves nothing.
  const key = real.sharded.find((k) => (wf.jobs[k].steps || []).some((s) => /^matrix\.shard == \d+$/.test(String(s.if ?? ""))));
  const tKey = real.sharded.find((k) => (wf.jobs[k].steps || []).some((s) => definesT(s.run) && scriptRefs(s.run).length >= 2));
  ok(!!key && !!tKey, `mutation targets found (${key}, ${tKey})`);
  const pinned = (w) => w.jobs[key].steps.find((s) => /^matrix\.shard == \d+$/.test(String(s.if ?? "")));
  const tStep = (w) => w.jobs[tKey].steps.find((s) => definesT(s.run) && scriptRefs(s.run).length >= 2);
  const mutants = {
    "a step pinned to a shard that does not exist": (w) => { pinned(w).if = `matrix.shard == ${shardCount(w.jobs[key]) + 1}`; },
    "a single-script step with its pin removed (runs in every shard)": (w) => { delete pinned(w).if; },
    "a script listed twice in a t step": (w) => { const s = tStep(w); const line = s.run.split("\n").find((l) => /^\s*t node scripts\//.test(l)); s.run = s.run.replace(line, `${line}\n${line}`); },
    "a script dropped from every shard by an off-by-one t filter": (w) => { const s = tStep(w); s.run = s.run.replace("% CI_SHARDS + 1 )) -ne", "% CI_SHARDS + 2 )) -ne"); },
    "a t helper that runs every call in every shard": (w) => { const s = tStep(w); s.run = s.run.replace(/then echo "--  [^;]*; return 0; fi; /, "then :; fi; "); },
    "CI_SHARDS that disagrees with the matrix": (w) => { w.jobs[tKey].env.CI_SHARDS = String(shardCount(w.jobs[tKey]) + 1); },
    "a shard name that drops the lane's own name": (w) => { w.jobs[tKey].name = `${tKey} \${{ matrix.shard }}`; },
    "fail-fast left on": (w) => { delete w.jobs[tKey].strategy["fail-fast"]; },
  };
  for (const [label, mutate] of Object.entries(mutants)) {
    const w = clone();
    mutate(w);
    const got = analyze(w).problems;
    ok(got.length > 0, `mutation caught: ${label} (${got[0] || "no problem reported"})`);
  }
} finally {
  if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
}
// The event-loop guard splits its calls with pickShard and runs its once-per-lane
// timings with runsSoloChecks: every call in exactly one shard, the timings in one.
{
  const items = Array.from({ length: 23 }, (_, i) => `c${i}`);
  for (const total of [1, 2, 3]) {
    const parts = Array.from({ length: total }, (_, k) => pickShard(items, { shard: k + 1, total }));
    const flat = parts.flat();
    ok(flat.length === items.length && new Set(flat).size === items.length, `pickShard over ${total} shard(s) runs each of ${items.length} calls exactly once`);
    ok(Array.from({ length: total }, (_, k) => runsSoloChecks({ shard: k + 1, total })).filter(Boolean).length === 1, `runsSoloChecks picks exactly one of ${total} shard(s)`);
  }
  const redos = readFileSync(new URL("./test-redos-free-tier.js", import.meta.url), "utf8");
  ok((redos.match(/if \(runsSoloChecks\(SHARD\)\) \{/g) || []).length === 2 && /jobs\.splice\(0, jobs\.length, \.\.\.pickShard\(jobs, SHARD\)\)/.test(redos) && !/SHARD\.shard\s*[=!]==/.test(redos), "test-redos-free-tier splits through pickShard and runs its two timing sections through runsSoloChecks only");
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
