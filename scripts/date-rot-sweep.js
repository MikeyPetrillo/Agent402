#!/usr/bin/env node
// Every suite of the CI lanes that needs no shared store, run as if today
// were later.
//
//   node scripts/date-rot-sweep.js [--shift 40|year-start] [--concurrency 3] [--shard 1/4] [--only <regex>] [--json out.json]
//
// Each suite runs `--shift` days ahead under scripts/lib/clock-shift-preload.js
// (scripts/lib/date-rot.js says how), several at a time. A suite that fails is
// judged after the others have ended, ALONE on the runner, as its own lane
// runs it: shifted, then unshifted, then shifted once more (sweepSuites). One
// that passes today and fails every shifted run is date rot, and the sweep
// exits 1 naming it; one that fails unshifted too is listed and left to the
// push run that owns it (here it may lack a key, a store or a browser). Judged
// beside other suites, a bound on CPU time a row read 1.0 to 1.15 times its
// limit in the runs of 2026-12-21, and was filed as date rot twice.
//
// Left out: the paid lanes (test-paid, test-paid2: their suites boot paid
// servers against each other and are timed for their own runner), any step
// whose env names a shared store (REDIS_URL, STATE_DATABASE_URL), any line
// that is not a plain `node <script>` (a container image, a booted target,
// the corpus) or that names a booted target (`env TARGET_URL=...`), the
// suites in TODAY (they read today on purpose) and
// UNSHIFTABLE (the preload cannot shift them faithfully: a clock outside node,
// a child's exact environment), both in scripts/lib/date-rot.js, and
// scripts/test-date-rot.js (the harness, which sets each run's clock itself).
//
// scripts/test-date-rot.js runs a named set the same way on every push; this
// is the weekly whole (.github/workflows/date-rot.yml).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TODAY, UNSHIFTABLE, STORE_ENV, laneCommands, laneSteps, runSuite, sweepSuites, daysToYearStart } from "./lib/date-rot.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
// A number of days, or "year-start": 3 January next (scripts/lib/date-rot.js).
const SHIFT_ARG = arg("--shift", "40");
const SHIFT = SHIFT_ARG === "year-start" ? daysToYearStart() : Number(SHIFT_ARG);
const CONCURRENCY = Math.max(1, Number(arg("--concurrency", "3")) || 3);
const [shardK, shardN] = String(arg("--shard", "1/1")).split("/").map(Number);
const ONLY = arg("--only", null);
const JSON_OUT = arg("--json", null);
const TIMEOUT_MS = Number(arg("--timeout", "600")) * 1000;
if (!Number.isFinite(SHIFT) || SHIFT === 0) { console.error("--shift takes a nonzero number of days"); process.exit(2); }
if (!(shardN >= 1 && shardK >= 1 && shardK <= shardN)) { console.error("--shard takes k/n with 1 <= k <= n"); process.exit(2); }

const SKIP_LANES = new Set(["test-paid", "test-paid2"]);
// The harness itself: it sets each run's clock, so it is never run shifted.
const HARNESS = new Set(["scripts/test-date-rot.js"]);
const steps = laneSteps();
const items = [];
const seen = new Set();
for (const { lane, step, cmd } of laneCommands()) {
  if (SKIP_LANES.has(lane)) continue;
  const s = steps.get(`${lane} ${step}`);
  if (!s || s.store) continue;
  // `node <script> [args]`, optionally after `env K=V ...`.
  const m = /^(?:env((?: [A-Z][A-Z0-9_]*=\S*)+) )?node (scripts\/[\w./-]+\.m?js|[\w-]+\/[\w./-]+\.m?js)((?: [^\s;&|<>`$()]+)*)$/.exec(cmd);
  if (!m || /test-corpus\.js$/.test(m[2])) continue;
  if (TODAY[m[2]] || UNSHIFTABLE[m[2]] || HARNESS.has(m[2])) continue;
  // A suite pointed at a booted target (`env TARGET_URL=...`) reads the
  // server its lane starts beside it; none runs here, so it is left out.
  if (/(?:^| )TARGET_URL=/.test(m[1] || "")) continue;
  const key = `${lane}#${step} ${cmd}`;
  if (seen.has(cmd) || (ONLY && !new RegExp(ONLY).test(key))) continue;
  seen.add(cmd);
  const pre = Object.fromEntries((m[1] || "").trim().split(/\s+/).filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  items.push({ key, argv: ["node", m[2], ...(m[3] || "").trim().split(/\s+/).filter(Boolean)], env: { ...s.env, ...pre } });
}
const mine = items.filter((_, i) => i % shardN === shardK - 1);
console.log(`# ${mine.length} of ${items.length} suites (shard ${shardK}/${shardN}), ${SHIFT} days ahead, ${CONCURRENCY} at a time`);

const baseEnv = { ...process.env };
for (const k of STORE_ENV) delete baseEnv[k];
const LABEL = { rot: "ROT ", "fails-unshifted": "both", "not-reproduced": "load" };
const results = await sweepSuites(mine, {
  concurrency: CONCURRENCY,
  run: (it, shift) => runSuite(it.argv, { shift, cwd: ROOT, env: { ...baseEnv, ...it.env }, timeoutMs: TIMEOUT_MS }),
  shift: SHIFT,
  onPass: (it, r) => console.log(`ok   ${(r.ms / 1000).toFixed(1)}s ${it.key}`),
  onHeld: (it, r) => console.log(`held ${(r.ms / 1000).toFixed(1)}s ${it.key} (failed beside other suites; judged alone at the end)`),
  onJudged: (r) => {
    console.log(`${LABEL[r.verdict]} ${(r.ms / 1000).toFixed(1)}s ${r.key}`);
    if (r.verdict !== "not-reproduced") for (const l of r.lines) console.log(`       ${l}`);
  },
});

const rot = results.filter((r) => r.verdict === "rot");
const both = results.filter((r) => r.verdict === "fails-unshifted");
const once = results.filter((r) => r.verdict === "not-reproduced");
const totalS = results.reduce((a, r) => a + r.ms, 0) / 1000;
console.log(`\n# ${results.length} suites, ${rot.length} date rot, ${both.length} failing unshifted too (not judged here), ${once.length} failing only beside other suites, ${totalS.toFixed(0)} s of suite time`);
for (const r of both) console.log(`  not judged (fails today too): ${r.key}`);
for (const r of once) console.log(`  failed beside other suites or in one run alone, then passed (not date rot; read its log): ${r.key}\n${r.lines.map((l) => `       ${l}`).join("\n")}`);
for (const r of rot) console.error(`::error::date rot ${SHIFT} days ahead: ${r.key}`);
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ shift: SHIFT, shard: `${shardK}/${shardN}`, results }, null, 2));
process.exit(rot.length ? 1 : 0);
