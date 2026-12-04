// Runs the SQL guard's judgment (./sql-judge.js) in a process of its own: its
// parser is WebAssembly and synchronous, and a hostile text under the tool's
// size cap can hold it for seconds or exhaust its memory.
//
// One text per process at a time, at most POOL_MAX processes, waiting calls
// taken fairly across callers (../pool-admission.js), and at most one text over
// LARGE_CHARS at once, so long texts never hold every process. A long run of
// operator characters costs the parser the square of its length and is refused
// before it. A text not answered in
// DEADLINE_MS ends with its process, as does one that fails inside the parser;
// the caller gets a 503, which is never charged, and the next text starts a new
// process. --liftoff-only is why this is not a worker thread: V8's optimizing
// compile of the parser takes about 500 MB for a moment, and that flag, which
// turns it off, holds for a whole process.
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createPoolAdmission, poolCaller } from "../pool-admission.js";
import { childEnv } from "./child-env.js";

const CHILD = fileURLToPath(new URL("./sql-guard-child.js", import.meta.url));
const POOL_MAX = 2;
const DEADLINE_MS = 2_000;
const START_MS = 8_000; // a new process's own start, on a busy host
const LARGE_CHARS = 20_000;
const OPERATOR_RUNS = /[~!@#^&|`?+\-*/%<>=]+/g; // whole runs: one pass over the text
const IDLE_MS = 5 * 60_000;

const slots = new Set();
const queue = [];
// An ordinary text takes under a millisecond, and a waiting one is already held by
// its request, so the bound is far above any honest burst.
const admission = createPoolAdmission({ soft: 1_000, hard: 1_500 });
const unavailable = (message) => Object.assign(new Error(message), { statusCode: 503 });
const FAILED = "This SQL could not be read on our side, so there is no verdict";
const BUSY = "The SQL guard is busy, retry shortly";

function end(slot, message) {
  if (!slots.delete(slot)) return;
  clearTimeout(slot.timer);
  slot.child.kill("SIGKILL");
  slot.job?.reject(unavailable(message));
  pump();
}

// A running job's timer holds the event loop open; an idle process does not.
function limit(slot, ms, message) {
  clearTimeout(slot.timer);
  slot.timer = setTimeout(() => end(slot, message), ms);
}

function start() {
  const child = fork(CHILD, ["--sql-guard-child"], { env: childEnv(), execArgv: ["--liftoff-only", "--max-old-space-size=256"], stdio: ["ignore", "ignore", "ignore", "ipc"] });
  child.unref();
  child.channel?.unref();
  const slot = { child, job: null, timer: null, ready: false };
  child.on("message", ({ ready, analysis }) => {
    const job = slot.job;
    if (!job) return;
    if (ready) { slot.ready = true; run(slot); return; }
    if (!analysis) { end(slot, FAILED); return; }
    slot.job = null;
    limit(slot, IDLE_MS);
    slot.timer.unref();
    job.resolve(analysis);
    pump();
  });
  child.on("error", () => end(slot, FAILED));
  child.on("exit", () => end(slot, FAILED));
  slots.add(slot);
  limit(slot, START_MS, FAILED);
  return slot;
}

function run(slot) {
  limit(slot, DEADLINE_MS, "This SQL took too long to read, so there is no verdict");
  slot.child.send({ sql: slot.job.sql, opts: slot.job.opts }, (e) => { if (e) end(slot, FAILED); });
}

function pump() {
  for (;;) {
    const large = [...slots].some((s) => s.job?.sql.length > LARGE_CHARS);
    const at = admission.next(queue, (job) => !large || job.sql.length <= LARGE_CHARS);
    if (at < 0) return;
    const slot = [...slots].find((s) => !s.job) ?? (slots.size < POOL_MAX ? start() : null);
    if (!slot) return;
    slot.job = queue.splice(at, 1)[0];
    if (slot.ready) run(slot);
  }
}

/** analyzeSql (./sql-judge.js) off this process. Rejects with a 503 when there is no verdict, or a 400 for a text it does not read. */
export async function analyzeSqlOffProcess(sql, opts) {
  if (sql.match(OPERATOR_RUNS)?.some((run) => run.length > 2_000)) throw Object.assign(new Error('"sql" holds more than 2,000 operator or comment characters in a row (such as -, *, / or =), which this check does not read; shorten the run'), { statusCode: 400 });
  const who = poolCaller();
  const admitted = admission.admit(queue, who);
  if (admitted.refused) throw unavailable(BUSY);
  for (const job of admitted.evicted) job.reject(unavailable(BUSY));
  admission.hold(who);
  try {
    return await new Promise((resolve, reject) => { queue.push({ sql, opts, who, resolve, reject }); pump(); });
  } finally { admission.free(who); }
}

/** The live processes' pids, for tests. */
export const sqlGuardPids = () => [...slots].map((s) => s.child.pid);
