// The markdown pool's spares (src/tools/markdown-pool.js), with a stub worker
// whose load time the test sets. A document past the ordinary budget moves
// out of the ordinary lane, and that lane takes a spare at once. When a load
// takes longer than the budget, moves can come one budget apart, faster than
// one spare at a time loads; the pool keeps a spare for each budget a recent
// load took, so after the first slow load is seen, the render after every
// move runs on a worker that had loaded before the move.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { runMarkdown, markdownPoolEvents, markdownPoolState, sparesWanted, __setMarkdownWorkerForTest, ORDINARY_BUDGET_MS, SPARES_MAX, RENDER_DEADLINE_MS } from "../src/tools/markdown-pool.js";
import { childJson } from "./lib/child-json.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// A worker that sleeps `load` ms before it says ready. "slow" renders for 1.5
// budgets (so it moves, then finishes in the other lane); anything else at once.
const stub = (load) => new URL("data:text/javascript," + encodeURIComponent(`
import { parentPort } from "node:worker_threads";
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
nap(${load});
parentPort.on("message", (job) => {
  parentPort.postMessage({ id: job.id, started: true });
  if (job.text === "slow") { const t = Date.now(); while (Date.now() - t < ${1.5 * ORDINARY_BUDGET_MS}) {} }
  parentPort.postMessage({ id: job.id, result: { html: "<p>" + job.text + "</p>" } });
});
parentPort.postMessage({ ready: true });`));

const events = [];
for (const type of ["spawned", "ready", "started", "moved"]) markdownPoolEvents.on(type, (e) => events.push(e));

// Moves out of the ordinary lane in a run of slow documents, each with the
// worker the next render there ran on: loaded before the move or not, and
// started before it or not.
async function run(load, docs) {
  __setMarkdownWorkerForTest(stub(load));
  const mark = events.length;
  let spareMost = 0;
  const watch = setInterval(() => { spareMost = Math.max(spareMost, markdownPoolState().spares); }, 20);
  await Promise.all(Array.from({ length: docs }, () => runMarkdown("slow", { costly: false, caller: "a" }).catch(() => null)));
  clearInterval(watch);
  const ev = events.slice(mark);
  const moves = [];
  ev.forEach((e, k) => {
    if (e.type !== "moved" || e.lane !== 0) return;
    const next = ev.slice(k).find((x) => x.type === "started" && x.lane === 0);
    if (!next) return;
    const at = (type) => ev.find((x) => x.type === type && x.worker === next.worker)?.at ?? Infinity;
    moves.push({ loaded: at("ready") < e.at, before: at("spawned") < e.at });
  });
  return { moves, spareMost };
}

// Each case runs in a process of its own, so it starts with no worker, no
// spare and no load seen.
const CASE = process.env.MARKDOWN_SPARES_CASE;
if (CASE) {
  const got = await run(Number(CASE), 9);
  __setMarkdownWorkerForTest(null);
  console.log(JSON.stringify(got));
  process.exit(0);
}
const { execFileSync } = await import("node:child_process");
const { fileURLToPath } = await import("node:url");
const inChild = (load) => childJson(execFileSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, MARKDOWN_SPARES_CASE: String(load) }, encoding: "utf8" }));
ok(sparesWanted(0) === 1 && sparesWanted(ORDINARY_BUDGET_MS - 1) === 1, "one spare while a worker loads inside the budget");
ok(sparesWanted(ORDINARY_BUDGET_MS) === 2 && sparesWanted(2.5 * ORDINARY_BUDGET_MS) === 3, "one more spare for each budget a load takes");
ok(sparesWanted(100 * ORDINARY_BUDGET_MS) === SPARES_MAX, "at most " + SPARES_MAX + " spares");

{
  const quick = inChild(0);
  ok(quick.moves.length >= 6 && quick.moves.every((m) => m.loaded), "a worker that loads at once: the render after each of " + quick.moves.length + " moves ran on a worker loaded before the move");
  ok(quick.spareMost === 1, "a worker that loads at once: one spare is kept (" + quick.spareMost + ")");
}
{
  // Loads take 1.3 budgets, and moves come a budget apart: a spare started
  // at one move has not loaded by the next. The first load the pool sees is
  // that slow (every worker is), so it keeps two spares, each started two
  // moves before a move takes it.
  const slow = inChild(1.3 * ORDINARY_BUDGET_MS);
  ok(slow.moves.length >= 6 && slow.moves.every((m) => m.before), "loads of 1.3 budgets: every render after a move ran on a worker started before the move, never one started for it");
  ok(slow.moves.length >= 6 && slow.moves.every((m) => m.loaded), "loads of 1.3 budgets: the render after each of " + slow.moves.length + " moves ran on a worker loaded before the move (" + slow.moves.map((m) => (m.loaded ? "loaded" : "loading")).join(",") + ")");
  ok(slow.spareMost >= 2 && slow.spareMost <= SPARES_MAX, "loads of 1.3 budgets: the pool kept " + slow.spareMost + " spares");
}
// The deadline is wall time. A costly render it stops is read by its
// worker's own CPU time ("stopped", cpuMs, while someone listens), so a
// test can tell a render that used its time from one a busy host held off a
// core: a worker that spins reads about the deadline, one that waits off the
// CPU for the whole deadline reads almost none.
{
  __setMarkdownWorkerForTest(new URL("data:text/javascript," + encodeURIComponent(`
import { parentPort } from "node:worker_threads";
parentPort.on("message", (job) => {
  parentPort.postMessage({ id: job.id, started: true });
  if (job.text === "spin") { for (;;) {} }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${3 * RENDER_DEADLINE_MS});
});
parentPort.postMessage({ ready: true });`)));
  const stopped = [];
  const onStopped = (e) => stopped.push(e);
  markdownPoolEvents.on("stopped", onStopped);
  const read = async (text) => {
    const mark = stopped.length;
    const err = await runMarkdown(text, { costly: true, caller: "c" }).then(() => null, (e) => e);
    for (const until = performance.now() + 2000; stopped.length <= mark && performance.now() < until;) await new Promise((r) => setTimeout(r, 10));
    return { err, cpuMs: stopped[mark]?.cpuMs };
  };
  const spin = await read("spin");
  const wait = await read("wait");
  markdownPoolEvents.off("stopped", onStopped);
  __setMarkdownWorkerForTest(null);
  ok(spin.err?.statusCode === 400 && wait.err?.statusCode === 400, "both renders end at the deadline with the 400 that names it");
  ok(typeof spin.cpuMs === "number" && spin.cpuMs >= 0.5 * RENDER_DEADLINE_MS, "a worker that spun to the deadline reads its CPU time at the stop (" + spin.cpuMs + " ms)");
  ok(typeof wait.cpuMs === "number" && wait.cpuMs < 0.1 * RENDER_DEADLINE_MS, "a worker held off the CPU to the deadline reads almost none (" + wait.cpuMs + " ms)");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
