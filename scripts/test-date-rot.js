#!/usr/bin/env node
// No suite rots with the calendar.
//
//   node scripts/test-date-rot.js
//   DATE_ROT_ALL=1 node scripts/test-date-rot.js        # every dated suite, not only the named and changed ones
//
// A suite that fixes its rows at a date and then reads them through a module
// whose clock defaults to Date.now() passes on the day it is written and fails
// once real time moves past the module's window (scripts/test-x-reply-watch.js
// fixed its rows at 2026-12-14, drove the run at the test's clock and read the
// view at the real one; CI went red on 2026-12-16 with no change). The fix is
// always the same: the suite passes its own clock, or builds its fixture from
// the clock; a product that reads Date.now() where it should take the
// caller's time takes a `now` parameter.
//
// This suite runs suites as if today were 40 days later, 400 days later and
// 3 January next, through scripts/lib/clock-shift-preload.js (Date.now(),
// `new Date()`, `Date()` and performance.timeOrigin move; a Date built from a
// value, performance.now() and timers do not), loaded with
// NODE_OPTIONS=--require so a booted server, a child script and a worker
// thread read the same shifted clock as the suite:
//   1. the preload moves what it names, and only that, in the suite, its
//      children and its workers;
//   2. a control suite that compares a fixed date with the clock passes
//      unshifted and fails shifted (what the guard is for), and one that
//      takes its clock passes both ways;
//   3. RUNS (suites that once rotted), plus every lane suite whose lines
//      this branch adds or changes with a literal ISO date against the merge
//      base with main (a new suite's every line is added), pass 40 and 400
//      days ahead and on 3 January next. A shifted failure is run again unshifted and named "date
//      rot" when only the shifted run fails;
//   4. TODAY: suites that read today on purpose (a committed date compared
//      with the calendar), and UNSHIFTABLE: suites the preload cannot shift
//      faithfully (a clock outside node, a child's exact environment); each
//      with its reason, never run shifted, and an entry whose file is gone
//      fails, so the lists only shrink.
//
// The full sweep (every offline suite of the CI lanes under +3, +40 and +400
// days) is scripts/date-rot-sweep.js, run weekly by date-rot.yml.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TODAY, UNSHIFTABLE, RUNS, PRELOAD, DATED_RE, shiftedEnv, runSuite, laneSuites, daysToYearStart } from "./lib/date-rot.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SHIFT_DAYS = 40;
const DAY_MS = 86_400_000;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- 1. the preload ----------------------------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "date-rot-"));
  try {
    const probe = join(dir, "probe.mjs");
    writeFileSync(probe, `
import { Worker } from "node:worker_threads";
import { execFileSync } from "node:child_process";
const read = () => ({ now: Date.now(), bare: new Date().getTime(), str: Date.parse(Date()), fixed: new Date(0).getTime(), parsed: Date.parse("2026-01-01T00:00:00Z"), utc: Date.UTC(2026, 0, 1), sub: (() => { class D extends Date {} const d = new D(); return d instanceof Date && d instanceof D ? d.getTime() : -1; })(), perf: performance.now(), origin: performance.timeOrigin, age: Date.now() - performance.timeOrigin });
const worker = await new Promise((res, rej) => { const w = new Worker("require('node:worker_threads').parentPort.postMessage(Date.now())", { eval: true }); w.once("message", res); w.once("error", rej); });
const childAt = (env) => Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(Date.now()))"], { encoding: "utf8", env }));
const child = childAt(undefined), own = childAt({ PATH: process.env.PATH }), zero = childAt({ PATH: process.env.PATH, CLOCK_SHIFT_DAYS: "0" });
process.stdout.write(JSON.stringify({ ...read(), worker, child, own, zero }));
`);
    const readAt = (env) => JSON.parse(execFileSync(process.execPath, [probe], { env, encoding: "utf8" }));
    const base = { ...process.env };
    const t0 = Date.now();
    const plain = readAt(shiftedEnv(base, 0));
    const moved = readAt(shiftedEnv(base, SHIFT_DAYS));
    const near = (v, want) => Math.abs(v - want) < 120_000;
    const want = t0 + SHIFT_DAYS * DAY_MS;
    ok(near(plain.now, t0) && near(plain.bare, t0) && near(plain.worker, t0) && near(plain.child, t0), "with no shift the clock is the real one (suite, worker, child)");
    ok(near(moved.now, want), `Date.now() reads ${SHIFT_DAYS} days ahead`);
    ok(near(moved.bare, want) && near(moved.sub, want), "new Date() with no argument, and a subclass of Date, read the shifted clock");
    ok(Math.abs(moved.str - want) < 120_000 + 1000, "Date() called as a function reads the shifted clock");
    ok(near(moved.worker, want), "a worker thread reads the shifted clock");
    ok(near(moved.child, want), "a child node process reads the shifted clock (NODE_OPTIONS carries the preload)");
    ok(near(moved.own, want), "a child given an env of its own (PATH alone) reads the shifted clock too");
    ok(near(moved.zero, t0) && near(plain.own, t0) && near(plain.zero, t0), "a child env that names CLOCK_SHIFT_DAYS=0 reads the real clock, and nothing moves with no shift");
    ok(moved.fixed === 0 && moved.parsed === Date.parse("2026-01-01T00:00:00Z") && moved.utc === Date.UTC(2026, 0, 1), "a Date built from a value, Date.parse and Date.UTC are untouched");
    ok(moved.perf < 60_000 && moved.age >= 0 && moved.age < 60_000 && near(moved.origin, want), "performance.now() is untouched (spans and timers keep their length), and performance.timeOrigin moves with the calendar, so a process's age reads the same");
    const twice = shiftedEnv(shiftedEnv(base, SHIFT_DAYS), 3);
    ok(existsSync(PRELOAD) && shiftedEnv(base, SHIFT_DAYS).NODE_OPTIONS.endsWith(`--require ${PRELOAD}`) && twice.NODE_OPTIONS.split(PRELOAD).length === 2 && twice.CLOCK_SHIFT_DAYS === "3" && shiftedEnv(twice, 0).CLOCK_SHIFT_DAYS === "0" && !String(shiftedEnv(twice, 0).NODE_OPTIONS || "").includes(PRELOAD), "NODE_OPTIONS carries the preload once, a nested shift replaces the outer one, and no shift carries none");

    // ---- 2. a control the guard must catch ---------------------------------------
    const dated = new Date(t0).toISOString(); // a fixture written today
    const rot = join(dir, "rot.mjs");
    writeFileSync(rot, `// a row dated ${dated}, kept 48 h by a module that reads Date.now()\nconst kept = (at, now = Date.now()) => now - Date.parse(at) < 48 * 3600_000;\nif (!kept(${JSON.stringify(dated)})) { console.error("FAIL - the row is gone"); process.exit(1); }\nconsole.log("ok - the row is kept");\n`);
    const fixed = join(dir, "fixed.mjs");
    writeFileSync(fixed, `const kept = (at, now = Date.now()) => now - Date.parse(at) < 48 * 3600_000;\nconst t0 = Date.parse(${JSON.stringify(dated)});\nif (!kept(${JSON.stringify(dated)}, t0 + 3600_000)) process.exit(1);\n`);
    const [r0, r1, f1] = await Promise.all([runSuite(["node", rot], { shift: 0, cwd: dir }), runSuite(["node", rot], { shift: SHIFT_DAYS, cwd: dir }), runSuite(["node", fixed], { shift: SHIFT_DAYS, cwd: dir })]);
    ok(r0.code === 0 && r1.code !== 0, `control: a suite that compares today's fixture with the real clock passes unshifted and fails shifted (exits ${r0.code}, ${r1.code})`);
    ok(f1.code === 0, "control: the same suite passing its own clock passes shifted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- the year-start shift lands on 3 January --------------------------------------
{
  const at = (iso) => new Date(Date.parse(iso) + daysToYearStart(Date.parse(iso)) * DAY_MS).toISOString().slice(0, 10);
  ok(at("2026-12-16T13:00:00Z") === "2027-01-03" && at("2027-06-01T00:00:00Z") === "2028-01-03" && at("2027-01-03T23:00:00Z") === "2028-01-03" && at("2027-01-02T00:00:00Z") === "2028-01-03", "the year-start shift lands on 3 January of the next year from any day");
}

// ---- 3. the lists ----------------------------------------------------------------
const inLanes = laneSuites();
for (const r of RUNS) {
  ok(existsSync(join(ROOT, r.file)), `RUNS: ${r.file} exists`);
  ok(inLanes.has(r.file), `RUNS: ${r.file} runs unshifted in a CI lane too`);
  ok(typeof r.why === "string" && r.why.length > 10, `RUNS: ${r.file} says why it is here`);
}
for (const [name, list] of [["TODAY", TODAY], ["UNSHIFTABLE", UNSHIFTABLE]]) {
  for (const [file, why] of Object.entries(list)) {
    ok(existsSync(join(ROOT, file)), `${name}: ${file} exists (the list only shrinks)`);
    ok(why.length > 20, `${name}: ${file} names its reason`);
    ok(!RUNS.some((r) => r.file === file), `${name}: ${file} is not also in RUNS`);
  }
}

// ---- 4. the shifted runs ---------------------------------------------------------
// The suites this branch adds or changes with a literal ISO date, against the
// merge base with main (HEAD's first parent on main), run shifted too, so a
// new suite that would rot fails in the change that adds it.
const git = (...a) => execFileSync("git", ["-c", "core.quotepath=off", ...a], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (...a) => { try { return git(...a); } catch { return ""; } };
function baseRef() {
  if (process.env.DATE_ROT_BASE) return git("rev-parse", "--verify", "--quiet", "--end-of-options", `${process.env.DATE_ROT_BASE}^{commit}`);
  const head = tryGit("rev-parse", "HEAD");
  if (!head) return null;
  for (const main of ["refs/remotes/origin/main", "refs/heads/main"]) {
    const m = tryGit("rev-parse", "--verify", "--quiet", main);
    if (!m) continue;
    try { execFileSync("git", ["merge-base", "--is-ancestor", head, m], { cwd: ROOT, stdio: "ignore" }); return tryGit("rev-parse", "HEAD^1") || null; } catch { /* not on main */ }
    return tryGit("merge-base", head, m) || null;
  }
  return null;
}
const base = baseRef();
if (process.env.CI && !base) ok(false, "under CI the merge base with main can be read (the lane checks out with full history)");
// A lane suite whose added lines carry a literal date (a new suite's every line is added).
function changedDated() {
  if (!base) return [];
  const out = new Set();
  let file = null;
  for (const line of git("diff", "-U0", "--diff-filter=AM", base, "HEAD", "--", "scripts").split("\n")) {
    if (line.startsWith("+++ ")) { file = line.startsWith("+++ b/") ? line.slice(6) : null; continue; }
    if (file && line.startsWith("+") && DATED_RE.test(line)) out.add(file);
  }
  return [...out].filter((f) => inLanes.has(f));
}
const isDated = (file) => { try { return DATED_RE.test(readFileSync(join(ROOT, file), "utf8")); } catch { return false; } };
const all = process.env.DATE_ROT_ALL === "1";
const targets = new Map(RUNS.map((r) => [r.file, r.why]));
// This guard never runs itself shifted: a copy would start its own shifted
// runs, each starting more, until the host runs out of memory.
const SELF = "scripts/test-date-rot.js";
for (const f of (all ? [...inLanes].filter(isDated) : changedDated())) if (f !== SELF && !TODAY[f] && !UNSHIFTABLE[f] && !targets.has(f)) targets.set(f, all ? "a dated suite" : `adds a literal date against ${base.slice(0, 9)}`);
// Each suite runs 40 days ahead (the next month or two), 400 days ahead (a
// fixture's year, a fiscal year, a yearly window) and on 3 January next (the
// year's first days, where a window counted back from today needs two earlier
// years). Each run is one job.
const AHEAD = [...new Set([SHIFT_DAYS, 400, daysToYearStart()])];
console.log(`# ${targets.size} suites shifted ${AHEAD.map((d) => `+${d}`).join(", ")} days (${RUNS.length} named, ${targets.size - RUNS.length} ${all ? "dated" : "changed and dated"}; base ${base ? base.slice(0, 9) : "none"})`);

ok(!targets.has(SELF), "the guard is never one of its own shifted runs");
const CONCURRENCY = Math.max(1, Number(process.env.DATE_ROT_CONCURRENCY) || 3);
const queue = [...targets].flatMap(([file, why]) => AHEAD.map((days) => ({ file, why, days })));
const results = [];
const plainOf = new Map(); // one unshifted run per suite, only when a shifted one fails
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (queue.length) {
    const { file, why, days } = queue.shift();
    const cmd = ["node", file];
    const shifted = await runSuite(cmd, { shift: days, cwd: ROOT });
    if (shifted.code === 0) { results.push({ file, days, ok: true, ms: shifted.ms }); continue; }
    if (!plainOf.has(file)) plainOf.set(file, runSuite(cmd, { shift: 0, cwd: ROOT }));
    const plain = await plainOf.get(file);
    results.push({ file, days, ok: false, why, rot: plain.code === 0, shifted, plain });
  }
}));
for (const r of results.sort((a, b) => a.file.localeCompare(b.file) || a.days - b.days)) {
  if (r.ok) { ok(true, `${r.file} passes ${r.days} days ahead (${(r.ms / 1000).toFixed(1)} s)`); continue; }
  ok(false, r.rot
    ? `${r.file} is date rot: it passes today and fails ${r.days} days ahead (a date it fixes meets the real clock: pass the suite's own clock, build the fixture from the clock, or pick data with no date ahead of it)`
    : `${r.file} fails ${r.days} days ahead and also today (exit ${r.plain.code}): fix the suite first`);
  console.error(r.shifted.tail.split("\n").filter((l) => /FAIL|not ok|Error/.test(l)).slice(0, 8).map((l) => `    ${l.slice(0, 240)}`).join("\n"));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
