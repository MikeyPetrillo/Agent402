#!/usr/bin/env node
// No number a caller sends holds the process: every free tool, every numeric field.
//
//   node scripts/test-free-tier-endless.js
//
// A handler that moves a loop by a caller's number never ends when that number
// is zero (cron-next did, on a step of 0), and one free call then stops the
// server for everyone. Each free tool runs here on its own example with each
// number replaced, in the example's fields, in the schema's fields and inside
// text ("*/15" becomes "*/0"), in worker threads this thread can end. A call
// past LIMIT_MS is run again alone before it counts, so a busy host is not a finding.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { availableParallelism } from "node:os";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { kitTools } from "./lib/input-caps.js";
const toolList = async () => [...(await kitTools()).values()].map((t) => t.def || t);

const LIMIT_MS = 1500;
const NUMBERS = [0, -1, 0.5, 1e-9, 1e9, 1e308, -1e308, "0", "00", "-1", "NaN", "Infinity", "1e400"];
const TEXT_NUMBERS = ["0", "00", "-1", "999999999", "1e308"];

/** Every input to try for one tool: { path, input }. */
function inputsOf(tool) {
  const base = tool.discovery?.input || {}, props = tool.discovery?.inputSchema?.properties || {}, out = [];
  const put = (path, value) => {
    const input = structuredClone(base); let at = input;
    for (const k of path.slice(0, -1)) at = at[k] ??= {};
    at[path.at(-1)] = value; out.push({ path: path.join("."), input });
  };
  const walk = (v, path, depth = 0) => {
    if (typeof v === "number") for (const n of NUMBERS) put(path, n);
    else if (typeof v === "string") { const runs = [...v.matchAll(/\d+/g)].slice(0, 8); for (const r of runs) for (const n of TEXT_NUMBERS) put(path, v.slice(0, r.index) + n + v.slice(r.index + r[0].length)); }
    else if (v && typeof v === "object" && depth < 4) for (const k of Object.keys(v).slice(0, 12)) walk(v[k], [...path, k], depth + 1);
  };
  for (const [k, v] of Object.entries(base)) walk(v, [k]);
  for (const [k, p] of Object.entries(props)) if (!(k in base) && [p?.type].flat().some((t) => t === "number" || t === "integer")) for (const n of NUMBERS) put([k], n);
  return out;
}

if (!isMainThread) {
  const tools = new Map((await toolList()).map((t) => [t.slug, t]));
  parentPort.on("message", async ({ slug, input }) => {
    const t0 = performance.now();
    try { const t = tools.get(slug); await t.validateInput?.(input); await t.handler(input); } catch { /* a refusal is an answer */ }
    parentPort.postMessage({ ms: performance.now() - t0 });
  });
  parentPort.postMessage({ ready: true });
} else {
  let passed = 0, failed = 0;
  const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
  const start = () => new Promise((resolve, reject) => { const w = new Worker(new URL(import.meta.url), { workerData }); w.once("message", () => resolve(w)); w.once("error", reject); });
  /** One call: its time, or null when it was ended at `limit`. */
  const call = (w, job, limit) => new Promise((resolve) => {
    let timer = null;
    const done = (ms) => { clearTimeout(timer); w.removeAllListeners("message"); w.removeAllListeners("error"); resolve(ms); };
    timer = setTimeout(() => done(null), limit);
    w.once("message", (m) => done(m.ms)); w.once("error", () => done(null));
    w.postMessage({ slug: job.slug, input: job.input });
  });
  const free = (await toolList()).filter((t) => FREE_TIER_SLUGS.has(t.slug) && typeof t.handler === "function");
  const jobs = free.flatMap((t) => inputsOf(t).map((i) => ({ slug: t.slug, ...i })));
  ok(free.length > 150 && jobs.length > 1000, `${free.length} free tools, ${jobs.length} inputs`);
  const slow = [], todo = [...jobs], held = new Set();
  await Promise.all(Array.from({ length: Math.min(4, Math.max(2, availableParallelism() - 1)) }, async () => {
    let w = await start();
    for (let job; (job = todo.shift());) {
      if (held.has(job.slug)) continue; // one is enough to name the tool
      const ms = await call(w, job, LIMIT_MS * 2);
      if (ms === null || ms > LIMIT_MS) { slow.push(job); held.add(job.slug); }
      if (ms === null) { await w.terminate(); w = await start(); }
    }
    await w.terminate();
  }));
  const endless = [];
  for (const job of slow) { const w = await start(); const ms = await call(w, job, 10_000); if (ms === null || ms > LIMIT_MS) endless.push(`${job.slug} ${job.path}: ${JSON.stringify(job.input).slice(0, 160)} (${ms === null ? "ended at 10 s" : `${Math.round(ms)} ms`})`); await w.terminate(); }
  ok(!endless.length, `every call ends within ${LIMIT_MS} ms${endless.length ? `:\n  ${endless.join("\n  ")}` : ""}`);
  // Control: a call that never ends is seen, and its thread can be ended.
  const w = new Worker("require('node:worker_threads').parentPort.once('message', () => { for (;;); });", { eval: true });
  ok(await call(w, { slug: "x", input: {} }, 500) === null, "control: an endless call is seen"); await w.terminate();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
