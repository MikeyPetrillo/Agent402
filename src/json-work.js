// Long JSON work in a worker thread: serializing a result of tens of
// megabytes for its record (src/mcp-tasks.js), and parsing a certificate log's
// list (src/tools/network-kit2.js). Either held the event loop for tens to
// hundreds of milliseconds. A string crosses to the thread as one copy of its
// bytes (a few milliseconds at 64 MB) and a buffer crosses with none.
//
// At most JSON_WORK_THREADS threads, started on first use and retired when
// idle; a job waits its turn. A job that fails, or takes longer than its
// limit, rejects, and the caller decides what that means.
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { threadEnv } from "./tools/child-env.js";
import { trackWorker } from "./memory-stores.js";

/** Below this many bytes the work is a millisecond or two: done in place. */
export const JSON_WORK_MIN_BYTES = 1024 * 1024;
export const JSON_WORK_THREADS = 2;
const HEAP_MB = 1024;
const IDLE_MS = 60_000;
const TIMEOUT_MS = 30_000;
const WORKER = fileURLToPath(new URL("./json-work-worker.js", import.meta.url));
const slots = [], queue = [];
let nextId = 0;

function retire(slot) {
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
  clearTimeout(slot.idle);
  slot.worker.terminate().catch(() => {});
}
function finish(slot, key, value) {
  const job = slot.job;
  if (!job) return;
  slot.job = null;
  clearTimeout(job.timer);
  job[key](value);
}
function spawn() {
  const worker = trackWorker("json-work", new Worker(WORKER, { env: threadEnv(), resourceLimits: { maxOldGenerationSizeMb: HEAP_MB, maxYoungGenerationSizeMb: 32 } }));
  const slot = { worker, job: null, idle: null };
  const died = (e) => { finish(slot, "reject", e instanceof Error ? e : new Error("the JSON worker stopped")); retire(slot); pump(); };
  worker.on("message", (m) => {
    if (!slot.job || m.id !== slot.job.id) return;
    if (m.error) finish(slot, "reject", new Error(m.error)); else finish(slot, "resolve", m.out);
    worker.unref(); // an idle thread never holds the process open
    slot.idle = setTimeout(() => retire(slot), IDLE_MS);
    slot.idle.unref();
    pump();
  });
  worker.on("error", died);
  worker.on("exit", () => { if (slots.includes(slot)) died(); });
  slots.push(slot);
  return slot;
}
function pump() {
  while (queue.length) {
    let slot = slots.find((s) => !s.job);
    if (!slot) {
      if (slots.length >= JSON_WORK_THREADS) return;
      try { slot = spawn(); } catch (e) { queue.shift().reject(e); continue; }
    }
    const job = queue.shift();
    clearTimeout(slot.idle);
    slot.job = job;
    slot.worker.ref();
    job.timer = setTimeout(() => { finish(slot, "reject", new Error(`JSON work passed ${TIMEOUT_MS / 1000} s`)); retire(slot); pump(); }, TIMEOUT_MS);
    try { slot.worker.postMessage({ id: job.id, op: job.op, input: job.input }, job.transfer); } catch (e) { finish(slot, "reject", e); }
    job.input = null; // the thread holds its own copy
  }
}
/** Run `op` (src/json-work-worker.js OPS) on `input`; `transfer` as postMessage takes it. */
export function jsonWork(op, input, transfer = []) {
  return new Promise((resolve, reject) => { queue.push({ id: ++nextId, op, input, transfer, resolve, reject, timer: null }); pump(); });
}
/** Threads alive and jobs waiting, for tests and status. */
export const jsonWorkState = () => ({ threads: slots.length, running: slots.filter((s) => s.job).length, waiting: queue.length, done: nextId });
