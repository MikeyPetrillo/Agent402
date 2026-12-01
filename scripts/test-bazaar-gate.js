// The deploy job grades its Bazaar validator runs per route
// (scripts/bazaar-gate.js), and its step is driven here as written: the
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

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
