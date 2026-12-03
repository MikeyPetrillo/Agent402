// Filer-written EDGAR documents parsed off the serving thread: a 13F
// information table (the largest filers publish tables in the tens of
// megabytes) and the readable text of a primary document. Whoever files with
// the SEC chooses these bytes, so the parse runs where a slow or huge one
// cannot hold the event loop:
//
//  - a small pool of long-lived workers (at most EDGAR_PARSE_WORKERS_MAX,
//    started on first use, retired after EDGAR_PARSE_IDLE_MS idle), each under
//    a heap limit and the restricted thread environment;
//  - a deadline per job, EDGAR_PARSE_DEADLINE_MS counted from the call with
//    any wait for a worker included: a job still parsing at it ends with its
//    worker (terminated; the next job starts a fresh one) and is refused with
//    a 422 that says so, as is a job whose worker crashes or runs out of heap;
//  - the bytes go to the worker as a transfer (a copy made in slices between
//    event-loop turns when the buffer is shared), and 13F rows come back a
//    few thousand per message, so no single turn on the serving thread holds
//    a long copy or decode.
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { threadEnv } from "./child-env.js";

const PARSE_WORKER = fileURLToPath(new URL("./edgar-parse-worker.js", import.meta.url));
export const EDGAR_PARSE_WORKERS_MAX = 2;
export const EDGAR_PARSE_IDLE_MS = 60_000;
export const EDGAR_PARSE_DEADLINE_MS = Math.max(1_000, parseInt(process.env.EDGAR_PARSE_DEADLINE_MS || "8000", 10) || 8_000);
// More rows than the largest real information table lists: a table of empty
// blocks would otherwise hand the serving thread millions of rows to sort.
export const EDGAR_13F_MAX_ROWS = 200_000;
export const EDGAR_PARSE_COPY_SLICE = 2 * 1024 * 1024;
const HEAP_MB = 512;

function refused(message) {
  return Object.assign(new Error(message), { statusCode: 422, edgarParse: true });
}

let spawned = 0;
const slots = [];
const waiting = [];
let deadlineMs = EDGAR_PARSE_DEADLINE_MS;
let nextId = 1;
/** Workers started, alive, parsing and jobs waiting, for tests. */
export function edgarParseState() {
  return { spawned, live: slots.length, running: slots.filter((s) => s.job).length, waiting: waiting.length };
}
/** Tests: another deadline (null restores the default). */
export function __setEdgarParseDeadlineForTest(ms) { deadlineMs = ms ?? EDGAR_PARSE_DEADLINE_MS; }

function retire(slot) {
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
  clearTimeout(slot.idleTimer);
  slot.worker.terminate().catch(() => {});
}
function goIdle(slot) {
  slot.worker.unref();
  clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => retire(slot), EDGAR_PARSE_IDLE_MS);
  slot.idleTimer.unref();
}
function finishJob(slot, err, value) {
  const job = slot.job;
  if (!job) return;
  slot.job = null;
  job.done(err, value);
}
function spawnSlot() {
  spawned++;
  const worker = new Worker(PARSE_WORKER, {
    env: threadEnv([]),
    resourceLimits: { maxOldGenerationSizeMb: HEAP_MB, maxYoungGenerationSizeMb: 64 },
  });
  const slot = { worker, job: null, idleTimer: null };
  worker.on("message", (msg) => {
    const job = slot.job;
    if (!job || !msg || msg.id !== job.id) return;
    if (msg.error) { finishJob(slot, refused(`The SEC filing's document could not be parsed (${String(msg.error).slice(0, 120)})`)); goIdle(slot); pump(); return; }
    if (Array.isArray(msg.rows)) { for (const r of msg.rows) job.rows.push(r); return; }
    if (msg.done) {
      finishJob(slot, null, job.op === "infoTable" ? job.rows : String(msg.text ?? ""));
      goIdle(slot);
      pump();
    }
  });
  const die = () => {
    retire(slot);
    finishJob(slot, refused("The SEC filing's document could not be parsed: the parse ran out of memory or stopped"));
    pump();
  };
  worker.on("error", die);
  worker.on("exit", die);
  worker.unref();
  slots.push(slot);
  return slot;
}

function freeSlot() {
  const idle = slots.find((s) => !s.job);
  if (idle) return idle;
  if (slots.length >= EDGAR_PARSE_WORKERS_MAX) return null;
  try { return spawnSlot(); } catch { return null; }
}

function pump() {
  while (waiting.length) {
    const slot = freeSlot();
    if (!slot) return;
    waiting.shift().start(slot);
  }
}

/** An ArrayBuffer holding `bytes`, ready to transfer: the buffer itself when
 *  `bytes` owns all of it, else a copy made in slices between event-loop
 *  turns. null when `endAt` passes first. */
async function transferable(bytes, endAt) {
  const ab = bytes.buffer;
  if (bytes.byteOffset === 0 && ab instanceof ArrayBuffer && ab.byteLength === bytes.byteLength) return ab;
  const out = new ArrayBuffer(bytes.byteLength);
  const view = new Uint8Array(out);
  for (let at = 0; at < bytes.byteLength; at += EDGAR_PARSE_COPY_SLICE) {
    if (at > 0) {
      await new Promise((r) => setImmediate(r));
      if (Date.now() >= endAt) return null;
    }
    view.set(bytes.subarray(at, Math.min(bytes.byteLength, at + EDGAR_PARSE_COPY_SLICE)), at);
  }
  return out;
}

/** Runs `op` on `input` (a Buffer / Uint8Array, whose memory is handed to the
 *  worker, or a string) in the parse pool. Resolves the op's answer; rejects
 *  with a 422 when the parse fails, crashes or outlives the deadline. */
export function runEdgarParse(op, input, { reportDate, maxRows } = {}) {
  const endAt = Date.now() + deadlineMs;
  const seconds = Math.round(deadlineMs / 100) / 10;
  return new Promise((resolve, reject) => {
    let slot = null;
    let settled = false;
    const job = {
      id: nextId++, op, rows: [], posted: false,
      done: (err, value) => { if (settled) return; settled = true; clearTimeout(timer); if (err) reject(err); else resolve(value); },
    };
    const entry = {
      async start(s) {
        slot = s;
        clearTimeout(s.idleTimer);
        s.worker.ref();
        s.job = job;
        const msg = { id: job.id, op, reportDate, maxRows };
        const transfer = [];
        if (typeof input === "string") msg.text = input;
        else {
          let ab = null;
          try { ab = await transferable(input, endAt); } catch { ab = null; }
          if (s.job !== job) return;
          if (!ab) { s.job = null; goIdle(s); pump(); job.done(refused(`The SEC filing's document did not finish parsing within ${seconds} s`)); return; }
          msg.ab = ab;
          transfer.push(ab);
        }
        try {
          s.worker.postMessage(msg, transfer);
          job.posted = true;
        } catch {
          retire(s);
          finishJob(s, refused("The SEC filing's document could not be handed to the parser"));
          pump();
        }
      },
    };
    // Past the deadline: a waiting job leaves the line; a running parse ends
    // with its worker, and the next job gets a fresh one.
    const timer = setTimeout(() => {
      const i = waiting.indexOf(entry);
      if (i >= 0) waiting.splice(i, 1);
      if (slot && slot.job === job) {
        slot.job = null;
        if (job.posted) retire(slot); else goIdle(slot);
        pump();
      }
      job.done(refused(`The SEC filing's document did not finish parsing within ${seconds} s`));
    }, Math.max(1, endAt - Date.now()));
    const free = waiting.length ? null : freeSlot();
    if (free) entry.start(free); else waiting.push(entry);
  });
}

/** 13F information table rows (edgar-xml.js parse13fInformationTable). */
export function parse13fOffThread(input, reportDate) {
  return runEdgarParse("infoTable", input, { reportDate, maxRows: EDGAR_13F_MAX_ROWS });
}
/** dossier-kit's filingText, off the serving thread. */
export function filingTextOffThread(input) {
  return runEdgarParse("filingText", input);
}
/** filing-watch-kit's docToText, off the serving thread. */
export function docToTextOffThread(input) {
  return runEdgarParse("docToText", input);
}
