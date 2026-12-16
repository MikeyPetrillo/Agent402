#!/usr/bin/env node
// Every suite of the CI lanes that needs no shared store, run as if today
// were later.
//
//   node scripts/date-rot-sweep.js [--shift 40|year-start] [--concurrency 3] [--shard 1/4] [--only <regex>] [--json out.json]
//
// Each suite runs `--shift` days ahead under scripts/lib/clock-shift-preload.js
// (scripts/lib/date-rot.js says how); a suite that fails shifted runs again
// unshifted, and, when that passes, shifted once more. One that passes today
// and fails both shifted runs is date rot, and the sweep exits 1 naming it;
// one that fails unshifted too is listed and left to the push run that owns
// it (here it may lack a key, a store or a browser).
//
// Left out: the paid lanes (test-paid, test-paid2: their suites boot paid
// servers against each other and are timed for their own runner), any step
// whose env names a shared store (REDIS_URL, STATE_DATABASE_URL), any line
// that is not a plain `node <script>` (a container image, a booted target,
// the corpus), the suites in TODAY (they read today on purpose) and
// UNSHIFTABLE (the preload cannot shift them faithfully: a clock outside node,
// a child's exact environment), both in scripts/lib/date-rot.js, and
// scripts/test-date-rot.js (the harness, which sets each run's clock itself).
//
// scripts/test-date-rot.js runs a named set the same way on every push; this
// is the weekly whole (.github/workflows/date-rot.yml).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { TODAY, UNSHIFTABLE, laneCommands, runSuite, daysToYearStart } from "./lib/date-rot.js";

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
const STORE_KEY = /^(REDIS_URL|STATE_DATABASE_URL|ANALYTICS_DATABASE_URL)/;
const literal = (env) => Object.fromEntries(Object.entries(env || {}).filter(([, v]) => !/\$\{\{/.test(String(v))).map(([k, v]) => [k, String(v)]));

/** The lane steps of deploy.yml: "lane step" -> { env, store }. */
function laneSteps() {
  const wf = load(readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8"));
  const out = new Map();
  for (const job of Object.values(wf.jobs || {})) {
    for (const st of job.steps || []) {
      const m = /run-step\.sh (\S+) (\S+)/.exec(String(st.run || ""));
      if (!m) continue;
      const names = Object.keys({ ...(job.env || {}), ...(st.env || {}) });
      out.set(`${m[1]} ${m[2]}`, { env: { ...literal(job.env), ...literal(st.env) }, store: names.some((k) => STORE_KEY.test(k)) });
    }
  }
  return out;
}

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
  const key = `${lane}#${step} ${cmd}`;
  if (seen.has(cmd) || (ONLY && !new RegExp(ONLY).test(key))) continue;
  seen.add(cmd);
  const pre = Object.fromEntries((m[1] || "").trim().split(/\s+/).filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  items.push({ key, argv: ["node", m[2], ...(m[3] || "").trim().split(/\s+/).filter(Boolean)], env: { ...s.env, ...pre } });
}
const mine = items.filter((_, i) => i % shardN === shardK - 1);
console.log(`# ${mine.length} of ${items.length} suites (shard ${shardK}/${shardN}), ${SHIFT} days ahead, ${CONCURRENCY} at a time`);

const baseEnv = { ...process.env };
for (const k of ["REDIS_URL", "STATE_DATABASE_URL", "STATE_DATABASE_URL_FOR_TEST", "ANALYTICS_DATABASE_URL", "LEDGER_JOURNAL_REDIS"]) delete baseEnv[k];
const results = [];
const queue = [...mine];
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (queue.length) {
    const it = queue.shift();
    const env = { ...baseEnv, ...it.env };
    const shifted = await runSuite(it.argv, { shift: SHIFT, cwd: ROOT, env, timeoutMs: TIMEOUT_MS });
    if (shifted.code === 0) { results.push({ key: it.key, verdict: "pass", ms: Math.round(shifted.ms) }); console.log(`ok   ${(shifted.ms / 1000).toFixed(1)}s ${it.key}`); continue; }
    const plain = await runSuite(it.argv, { shift: 0, cwd: ROOT, env, timeoutMs: TIMEOUT_MS });
    // A difference is rot only when the shifted run fails again: a suite with
    // a bound a loaded runner can miss (a lock wait, a pace) is named in the
    // log and left to its own lane rather than paged as date rot.
    const again = plain.code === 0 ? await runSuite(it.argv, { shift: SHIFT, cwd: ROOT, env, timeoutMs: TIMEOUT_MS }) : null;
    const verdict = plain.code !== 0 ? "fails-unshifted" : again.code !== 0 ? "rot" : "not-reproduced";
    const lines = shifted.tail.split("\n").filter((l) => /FAIL|not ok|Error/.test(l)).slice(0, 8).map((l) => l.slice(0, 240));
    results.push({ key: it.key, verdict, ms: Math.round(shifted.ms), lines });
    console.log(`${{ rot: "ROT ", "fails-unshifted": "both", "not-reproduced": "once" }[verdict]} ${(shifted.ms / 1000).toFixed(1)}s ${it.key}`);
    if (verdict === "rot") for (const l of lines) console.log(`       ${l}`);
  }
}));

const rot = results.filter((r) => r.verdict === "rot");
const both = results.filter((r) => r.verdict === "fails-unshifted");
const once = results.filter((r) => r.verdict === "not-reproduced");
const totalS = results.reduce((a, r) => a + r.ms, 0) / 1000;
console.log(`\n# ${results.length} suites, ${rot.length} date rot, ${both.length} failing unshifted too (not judged here), ${once.length} failing one shifted run of two, ${totalS.toFixed(0)} s of suite time`);
for (const r of both) console.log(`  not judged (fails today too): ${r.key}`);
for (const r of once) console.log(`  one shifted run of two failed (not date rot; read its log): ${r.key}\n${r.lines.map((l) => `       ${l}`).join("\n")}`);
for (const r of rot) console.error(`::error::date rot ${SHIFT} days ahead: ${r.key}`);
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ shift: SHIFT, shard: `${shardK}/${shardN}`, results }, null, 2));
process.exit(rot.length ? 1 : 0);
