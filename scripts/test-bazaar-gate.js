// The deploy job and the heartbeat grade their Bazaar validator runs per route
// (scripts/bazaar-gate.js), and both steps are driven here as written: the
// step's own shell is run with a stand-in validator that prints canned runs,
// so the exit code asserted is the one the deploy job would have.
//
//   node scripts/test-bazaar-gate.js
import { readFileSync, mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { parseRun, gradeRuns } from "./bazaar-gate.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.log(`FAIL - ${m}`); } };

// A run's output, in the validator's own row shapes.
const run = (rows) => rows.map(([route, s]) => (s === "valid" ? `ok   ${route} - valid · indexed (crawled ?)` : s === "invalid" ? `FAIL ${route} - bazaar extension missing` : `??  ${route} - validator HTTP 429`)).join("\n") + "\n\nsummary: {}\n";
const A = "POST /api/search", B = "GET /api/hash", C = "POST /api/extract";

// The rows are the validator's: its three row prefixes are read from its source.
{
  const src = readFileSync(join(ROOT, "scripts/bazaar-validate.js"), "utf8");
  ok(src.includes("console.log(`??  ${tag} - ") && src.includes("console.log(`FAIL ${tag} - ") && src.includes("console.log(`ok   ${tag} - valid"), "the validator prints the three row shapes the gate reads");
  const rows = parseRun(run([[A, "valid"], [B, "invalid"], [C, "unreadable"]]));
  ok(rows.get(A) === "valid" && rows.get(B) === "invalid" && rows.get(C) === "unreadable" && rows.size === 3, "one run's rows are read by route");
  ok(parseRun("bazaar-validate crashed: boom\nFAILED something\nok then").size === 0, "a line that is not a route row is not a row");
}

const grade = (...runs) => gradeRuns(runs.map(run));
{
  let g = grade([[A, "valid"], [B, "valid"]]);
  ok(g.code === 0 && g.valid.length === 2, "every route valid in one run: clean");
  g = grade([[A, "invalid"], [B, "valid"]], [[A, "valid"], [B, "unreadable"]]);
  ok(g.code === 0 && g.invalid.length === 0 && g.unreadable.length === 0, "no single run is clean, yet each route is valid on some run: clean");
  g = grade([[A, "invalid"], [B, "valid"]], [[A, "unreadable"], [B, "unreadable"]], [[A, "unreadable"], [B, "unreadable"]]);
  ok(g.code === 1 && g.invalid.join() === A, "a route INVALID on the only run that read it fails, whatever the later unreadable runs say");
  g = grade([[A, "unreadable"], [B, "valid"]], [[A, "invalid"], [B, "valid"]], [[A, "unreadable"], [B, "valid"]]);
  ok(g.code === 1 && g.invalid.join() === A, "an INVALID reading is kept past a later unreadable one");
  g = grade([[A, "valid"], [B, "unreadable"]], [[A, "valid"], [B, "unreadable"]]);
  ok(g.code === 2 && g.unreadable.join() === B, "a route no run could read: unreadable, not a failure");
  g = grade([[A, "valid"], [B, "valid"]], [[A, "invalid"], [B, "valid"]]);
  ok(g.code === 0, "a route valid on an earlier run stays valid");
  ok(gradeRuns(["", "bazaar-validate crashed: x"]).code === 2, "runs that printed no row: unreadable, never clean");
  g = grade([[A, "invalid"], [B, "unreadable"]]);
  ok(g.code === 1 && g.unreadable.join() === B, "an invalid route outranks an unreadable one");
}

// The step itself, as deploy.yml writes it.
const wf = load(readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8"));
const step = Object.values(wf.jobs).flatMap((j) => j.steps || []).find((s) => s.name === "Bazaar listing validation on the new build");
ok(step && /node scripts\/bazaar-gate\.js \$RUNS/.test(step.run) && !/\bBEST\b/.test(step.run), "the deploy step grades its runs with scripts/bazaar-gate.js and keeps no best-run code");

function driveStep(runs) {
  const dir = mkdtempSync(join(tmpdir(), "bazaar-gate-"));
  try {
    const bin = join(dir, "bin");
    spawnSync("mkdir", ["-p", bin]);
    runs.forEach((r, i) => { writeFileSync(join(dir, `canned-${i + 1}.txt`), run(r.rows)); writeFileSync(join(dir, `canned-${i + 1}.code`), String(r.code)); });
    // `node scripts/bazaar-validate.js` prints the next canned run; every other `node` call is the real one.
    writeFileSync(join(bin, "node"), `#!/bin/bash
if [ "$1" = "scripts/bazaar-validate.js" ]; then
  n=$(( $(cat "${dir}/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${dir}/count"
  cat "${dir}/canned-$n.txt"; exit "$(cat "${dir}/canned-$n.code")"
fi
exec "${process.execPath}" "$@"
`);
    writeFileSync(join(bin, "sleep"), "#!/bin/bash\nexit 0\n");
    chmodSync(join(bin, "node"), 0o755); chmodSync(join(bin, "sleep"), 0o755);
    const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", step.run], { cwd: ROOT, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, HOME: dir } });
    let count = 0; try { count = Number(readFileSync(join(dir, "count"), "utf8")); } catch { /* never ran */ }
    return { code: r.status, out: `${r.stdout}${r.stderr}`, runs: count };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
if (step) {
  let r = driveStep([{ code: 0, rows: [[A, "valid"], [B, "valid"]] }]);
  ok(r.code === 0 && r.runs === 1 && /Every checked route validates/.test(r.out), `step: a clean first run passes after one run (exit ${r.code}, ${r.runs} run)`);
  r = driveStep([{ code: 1, rows: [[A, "invalid"], [B, "valid"]] }, { code: 2, rows: [[A, "valid"], [B, "unreadable"]] }, { code: 0, rows: [[A, "valid"], [B, "valid"]] }]);
  ok(r.code === 0 && r.runs === 2, `step: each route valid on some run passes without a clean run, and stops there (exit ${r.code}, ${r.runs} runs)`);
  r = driveStep([{ code: 1, rows: [[A, "invalid"], [B, "valid"]] }, { code: 2, rows: [[A, "unreadable"], [B, "unreadable"]] }, { code: 2, rows: [[A, "unreadable"], [B, "unreadable"]] }]);
  ok(r.code === 1 && r.runs === 3 && r.out.includes(`INVALID on every run that read it: ${A}`) && /::error::/.test(r.out), `step: a route INVALID once and never valid fails the job after three runs, named (exit ${r.code})`);
  r = driveStep([{ code: 2, rows: [[A, "valid"], [B, "unreadable"]] }, { code: 2, rows: [[A, "valid"], [B, "unreadable"]] }, { code: 2, rows: [[A, "unreadable"], [B, "unreadable"]] }]);
  ok(r.code === 0 && r.runs === 3 && /::warning::The Bazaar validator could not read/.test(r.out) && !/::error::/.test(r.out), `step: a route no run could read is a warning, not a failure (exit ${r.code})`);
  r = driveStep([{ code: 2, rows: [] }, { code: 2, rows: [] }, { code: 2, rows: [] }]);
  ok(r.code === 0 && /::warning::/.test(r.out), `step: three runs that read nothing warn (exit ${r.code})`);
}

// The heartbeat's validation step, as heartbeat.yml writes it: one pass, and
// before it pages on a route read INVALID, up to two more passes over only the
// routes still invalid, graded per route by scripts/bazaar-gate.js. Driven with
// a stand-in validator (canned passes), gh and the issue filer recorded.
const hb = load(readFileSync(join(ROOT, ".github/workflows/heartbeat.yml"), "utf8"));
const hbStep = Object.values(hb.jobs).flatMap((j) => j.steps || []).find((st) => st.id === "bazaar_validate");
ok(hbStep && /node scripts\/bazaar-gate\.js \$RUNS/.test(hbStep.run) && /--routes "\$FAILING"/.test(hbStep.run), "the heartbeat step grades its passes with scripts/bazaar-gate.js and re-reads only the failing routes");
function driveHeartbeat(passes) {
  const dir = mkdtempSync(join(tmpdir(), "bazaar-hb-"));
  try {
    const bin = join(dir, "bin");
    spawnSync("mkdir", ["-p", bin]);
    passes.forEach((r, i) => { writeFileSync(join(dir, `canned-${i + 1}.txt`), run(r.rows)); writeFileSync(join(dir, `canned-${i + 1}.code`), String(r.code)); });
    writeFileSync(join(bin, "node"), `#!/bin/bash
if [ "$1" = "scripts/bazaar-validate.js" ]; then
  n=$(( $(cat "${dir}/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${dir}/count"
  echo "$*" >> "${dir}/validate-args"
  cat "${dir}/canned-$n.txt"; exit "$(cat "${dir}/canned-$n.code")"
fi
if [ "$1" = "scripts/check-issue.js" ]; then echo "$*" >> "${dir}/filed"; exit 0; fi
exec "${process.execPath}" "$@"
`);
    writeFileSync(join(bin, "gh"), `#!/bin/bash
echo "$*" >> "${dir}/gh"
exit 0
`);
    writeFileSync(join(bin, "sleep"), "#!/bin/bash\nexit 0\n");
    for (const n of ["node", "gh", "sleep"]) chmodSync(join(bin, n), 0o755);
    const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", hbStep.run], { cwd: ROOT, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, HOME: dir, PROD: "https://prod.example.test", GITHUB_OUTPUT: join(dir, "out"), GITHUB_STEP_SUMMARY: join(dir, "summary"), GITHUB_REPOSITORY: "o/r", GITHUB_SERVER_URL: "https://github.example.test", GITHUB_RUN_ID: "1" } });
    const read = (n) => { try { return readFileSync(join(dir, n), "utf8"); } catch { return ""; } };
    return { status: r.status, out: `${r.stdout}${r.stderr}`, passes: Number(read("count") || 0), args: read("validate-args").trim().split("\n").filter(Boolean), filed: read("filed").trim(), code: (/^code=(\d+)$/m.exec(read("out")) || [])[1] };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
if (hbStep) {
  let r = driveHeartbeat([{ code: 0, rows: [[A, "valid"], [B, "valid"]] }]);
  ok(r.code === "0" && r.passes === 1 && !r.filed, `heartbeat: a clean pass reads once and files nothing (code ${r.code}, ${r.passes} pass)`);
  r = driveHeartbeat([{ code: 1, rows: [[A, "invalid"], [B, "valid"], [C, "valid"]] }, { code: 0, rows: [[A, "valid"]] }]);
  ok(r.code === "0" && r.passes === 2 && !r.filed && r.args[1] === "scripts/bazaar-validate.js --routes /api/search", `heartbeat: a route INVALID on one pass and valid on the next re-reads only that route and files nothing (code ${r.code}, args ${JSON.stringify(r.args)})`);
  r = driveHeartbeat([{ code: 1, rows: [[A, "invalid"], [B, "invalid"], [C, "valid"]] }, { code: 1, rows: [[A, "valid"], [B, "invalid"]] }, { code: 1, rows: [[B, "invalid"]] }]);
  ok(r.code === "1" && r.passes === 3 && /--title Scheduled check needs review: listing-validation --trust-owner/.test(r.filed) && r.args[1] === "scripts/bazaar-validate.js --routes /api/hash,/api/search" && r.args[2] === "scripts/bazaar-validate.js --routes /api/hash", `heartbeat: a route INVALID on all three passes files the issue, each re-read narrowed to the routes still invalid (code ${r.code}, args ${JSON.stringify(r.args)})`);
  r = driveHeartbeat([{ code: 1, rows: [[A, "invalid"], [B, "valid"]] }, { code: 2, rows: [[A, "unreadable"]] }, { code: 2, rows: [[A, "unreadable"]] }]);
  ok(r.code === "1" && r.passes === 3 && r.filed, "heartbeat: INVALID on the only pass that read it still files, whatever the unreadable re-reads say");
  r = driveHeartbeat([{ code: 2, rows: [[A, "valid"], [B, "unreadable"]] }]);
  ok(r.code === "2" && r.passes === 1 && !r.filed && /::warning::CDP validate endpoint UNREADABLE/.test(r.out), `heartbeat: an unreadable pass is not re-read, warns and hands exit 2 to the streak step (code ${r.code})`);
  r = driveHeartbeat([{ code: 1, rows: [[A, "invalid"], [B, "unreadable"]] }, { code: 0, rows: [[A, "valid"]] }]);
  ok(r.code === "2" && r.passes === 2 && !r.filed, `heartbeat: once the invalid route reads valid, a route no pass could read leaves exit 2, not a page (code ${r.code})`);
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
