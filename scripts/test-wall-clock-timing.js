#!/usr/bin/env node
// No suite in scripts/ judges its own work on the wall clock.
//
//   node scripts/test-wall-clock-timing.js
//
// Wall time measures the machine, not the code: a host running other suites
// stretches a 40 ms read to 400 ms and an "under N ms" check, or an event-loop
// turn bound, fails with nothing of ours in the gap. A span of our own work is
// timed on the ours clock (scripts/lib/ours-clock.js oursMs: wall time less
// run-queue wait on Linux, thread CPU plus off-CPU time while cores sat idle
// elsewhere), which a loaded host does not inflate and which still reads a
// blocking wait inside the span as held.
//
// 1. The finder (scripts/lib/wall-clock-timing.js) finds each shape it names
//    and none of its controls.
// 2. The ours clock reads a busy span and a blocking wait as held (the blocking
//    wait wherever it can be told from a run-queue wait: always on Linux with
//    schedstat, which CI requires; elsewhere while the host has idle cores).
// 3. Every suite and helper in scripts/ holds no finding outside ALLOWED, a
//    short list of readings where wall time is the thing measured, each with
//    its reason; an entry that matches nothing fails, so the list only shrinks.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { findWallClockTimings } from "./lib/wall-clock-timing.js";
import { oursMs, OURS_READING, blockingWaitVisible, schedstatRequired } from "./lib/ours-clock.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const kinds = (src) => findWallClockTimings(src).map((f) => f.kind).join(",");

// ---- 1. the finder ---------------------------------------------------------------
{
  const found = {
    "an under-N check on performance.now()": ["const t0 = performance.now(); parse(s);\nok(performance.now() - t0 < 50, 'bounded');", "span"],
    "an under-N check on Date.now()": ["const t0 = Date.now();\nconst r = parse(s);\nok(Date.now() - t0 < 500, `bounded`);", "span"],
    "a named reading judged later": ["const t0 = performance.now(); parse(s); const ms = performance.now() - t0;\nok(ms < 50, 'x');", "span"],
    "a best-of loop": ["for (let i = 0; i < 3; i++) { const t = performance.now(); fn(); best = Math.min(best, performance.now() - t); }", "span"],
    "process.hrtime.bigint()": ["const t0 = process.hrtime.bigint(); fn(); const ms = Number(process.hrtime.bigint() - t0) / 1e6;", "span"],
    "a reassigned start": ["let t0 = performance.now(); a(); const x = performance.now() - t0; t0 = performance.now(); b(); const y = performance.now() - t0;", "span,span"],
    "a wall gap meter": ["let last = performance.now(), worst = 0;\nconst iv = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; }, 5);", "gap"],
    "a loop-delay histogram": ["const h = monitorEventLoopDelay({ resolution: 5 }); h.enable();", "histogram"],
  };
  for (const [name, [src, want]] of Object.entries(found)) ok(kinds(src) === want, `finds ${name} (${kinds(src) || "nothing"})`);
  const controls = {
    "an awaited span (a deadline)": "const t0 = Date.now(); const r = await call(); ok(Date.now() - t0 < 1000, 'ends at its timeout');",
    "a span across .then": "const t0 = Date.now(); p.then(() => { ok(Date.now() - t0 < 1000); });",
    "a timer callback": "const t0 = performance.now(); setTimeout(() => { fired = performance.now() - t0; }, 200);",
    "a callback that runs later": "const t0 = performance.now(); store.onFlush(() => { took = performance.now() - t0; });",
    "a spin": "const t = performance.now(); while (performance.now() - t < 200) { /* hold */ }",
    "a deadline loop": "for (const t0 = Date.now(); Date.now() - t0 < 5000 && !done;) { done = check(); }",
    "a deadline loop with a condition first": "const t0 = Date.now(); while (rows.length < n && Date.now() - t0 < 10_000) step();",
    "a reading printed in a message": "const t0 = Date.now(); build(); console.log(`built in ${Date.now() - t0} ms`);",
    "the ours clock": "const t0 = oursMs(); parse(s); ok(oursMs() - t0 < 50, 'bounded');",
    "a gap meter paired with the ours clock": "let last = performance.now(), lastOurs = oursMs();\nconst iv = setInterval(() => { const n = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(n - last, c - lastOurs)); last = n; lastOurs = c; }, 2);",
    "a clock in a comment or a string": "// const t0 = performance.now(); ok(performance.now() - t0 < 5)\nconst s = 'const t = Date.now(); ok(Date.now() - t < 5)';",
    "a TTL stamp": "const startedAt = Date.now(); cache.set(k, { at: startedAt });",
  };
  for (const [name, src] of Object.entries(controls)) ok(kinds(src) === "", `control: does not find ${name} (${kinds(src) || "nothing"})`);
}

// ---- 2. the clock this guard sends suites to -------------------------------------
{
  const busy = (ms) => { const t = performance.now(); while (performance.now() - t < ms) { /* on the CPU */ } };
  let t = oursMs(); busy(60); const spun = oursMs() - t;
  ok(spun >= 45, `the ours clock reads a 60 ms busy span as held (${spun.toFixed(1)} ms, ${OURS_READING})`);
  if (schedstatRequired()) ok(blockingWaitVisible(), "under CI on Linux the ours clock reads a blocking wait (schedstat)");
  if (blockingWaitVisible()) {
    t = oursMs(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); const waited = oursMs() - t;
    ok(waited >= 100, `the ours clock reads a 200 ms Atomics.wait as held (${waited.toFixed(1)} ms, ${OURS_READING})`);
  } else console.log("# the host's cores are saturated: a blocking wait cannot be told from a run-queue wait now, so that control does not run");
}

// ---- 3. scripts/ ------------------------------------------------------------------
// Where wall time is the thing measured. `text` is a piece of the finding's
// line; each entry must match a finding (one line may hold two readings).
const ALLOWED = [
  { file: "scripts/test-dns-pool-starvation.js", text: "const perIter = Math.max((performance.now() - t1)", reason: "sizes pbkdf2 work to hold the thread pool for 4 s of wall time; a calibration, not a bound" },
  { file: "scripts/test-free-tool-bounds.js", text: "while (performance.now() - t < ORDINARY_BUDGET_MS + 200)", reason: "a deliberate hold that spins past a wall-clock budget and records its own length: the control's input" },
  { file: "scripts/test-free-tool-bounds.js", text: "while (performance.now() - t < RENDER_DEADLINE_MS + 300)", reason: "a deliberate hold that spins past a wall-clock deadline and records its own length: the control's input" },
  { file: "scripts/test-funnel.js", text: "monitorEventLoopDelay({ resolution: 5 })", reason: "printed beside the ours-clock turn meter for diagnosis; never judged" },
  { file: "scripts/test-perf-budget.js", text: "monitorEventLoopDelay({ resolution: 10 })", reason: "the load client's own loop delay, printed for attribution; never judged" },
  { file: "scripts/test-image-heic.js", text: "let held = 0, last = performance.now();", reason: "integrates the decode pool's running workers over wall time (the pool's occupancy), not a turn of this thread" },
  { file: "scripts/test-image.js", text: "const ms = Date.now() - t0;", reason: "a decoder child's deadline: a wait on another process, which wall time measures" },
  { file: "scripts/test-phone-ux.js", text: "const ms = Math.round(performance.now() - t0);", reason: "runs inside the browser page (page.evaluate), where only the page's clock exists" },
  { file: "scripts/test-phone-ux.js", text: "const call = await p.evaluate(", reason: "runs inside the browser page (page.evaluate), where only the page's clock exists" },
  { file: "scripts/test-seller-free-preview.js", text: "const busy = scanClock() - b0, wall = performance.now() - w0;", reason: "checks the scan's own CPU clock against the wall clock, which must have run at least as far: a lower bound, so a busy host cannot fail it" },
  { file: "scripts/test-stats-concurrent-open.js", text: "Date.now() - t0 >= 100 && Date.now() - t0 < 2000", reason: "a synchronous busy retry's wait, bounded below and above: the wait is the thing measured" },
];

const files = [];
const walk = (d) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (n === "node_modules" || n === "fixtures") continue;
    if (statSync(p).isDirectory()) { if (relative(ROOT, p).startsWith("scripts/lib") || relative(ROOT, p) === "scripts/ci") walk(p); continue; }
    const rel = relative(ROOT, p);
    if (/^scripts\/test-[^/]+\.m?js$/.test(rel) || /^scripts\/lib\/.+\.m?js$/.test(rel)) files.push(rel);
  }
};
walk(join(ROOT, "scripts"));
ok(files.length > 500, `${files.length} suites and helpers read`);
const unexplained = [];
const used = new Map(ALLOWED.map((a) => [a, 0]));
for (const rel of files) {
  for (const f of findWallClockTimings(readFileSync(join(ROOT, rel), "utf8"))) {
    const a = ALLOWED.find((x) => x.file === rel && f.text.includes(x.text));
    if (a) { used.set(a, used.get(a) + 1); continue; }
    unexplained.push(`${rel}:${f.line} (${f.kind}) ${f.text.slice(0, 140)}`);
  }
}
for (const u of unexplained) console.error(`  wall clock: ${u}`);
ok(unexplained.length === 0, `no suite judges its own work on the wall clock (${unexplained.length} found; time a span with oursMs from scripts/lib/ours-clock.js, a turn with its gapMeter, or add an entry to ALLOWED where wall time is the thing measured)`);
const stale = [...used].filter(([, n]) => n === 0).map(([a]) => `${a.file} "${a.text}" matches nothing`);
ok(stale.length === 0 && ALLOWED.every((a) => a.reason && a.reason.length > 20), `every ALLOWED entry matches a reading and gives its reason (${stale.join("; ") || ALLOWED.length + " entries"})`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
