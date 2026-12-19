// Main-thread side of the PDF worker: one worker thread per call (pdf-worker.js)
// with a heap limit and a wall-clock deadline. pdf-lib parses and decodes
// synchronously, so the only lever on a document that overruns is terminating
// its thread; a fresh thread per call also means each job's decoded-byte count
// starts at zero. Spawning costs tens of milliseconds, small against a fetch.
//
// Refusals here are 422: the input could not be processed within the limits.
// Like every response at or above 400, they cancel x402 settlement.
//
// At most PDF_WORKERS_MAX workers run at once (each may hold its heap limit),
// with up to PDF_QUEUE_MAX calls waiting for a slot, bounded per caller
// (src/pool-admission.js): past it a caller already holding a place answers
// 503 with nothing charged, and a caller holding nothing is queued over it up
// to PDF_QUEUE_HARD_MAX calls whose documents hold PDF_QUEUE_HARD_BYTES at
// most together, where it takes the newest place of the party holding the
// most. A free slot goes to the waiting call whose caller holds the fewest
// places. A call's deadline starts when its worker does.
//
// Text extraction (runPdfText, pdf-text-worker.js: pdf.js through pdf-parse)
// has a pool and an admission budget of its own, below: pdf.js lays text out
// synchronously, so a crafted document can hold a thread for many seconds,
// and only a worker whose deadline terminates it keeps that off the server's
// event loop. Its workers are long-lived (started on first use, pdf-parse
// loaded once each), so an ordinary document costs one message each way.
import { Worker } from "node:worker_threads";
import { threadEnv } from "./child-env.js";
import { fileURLToPath } from "node:url";
import { capByCeiling, ceilingLeftMs, ceilingPassed, ceilingCutError, assertBeforeCeiling } from "../run-ceiling.js";
import { createPoolAdmission, poolCaller } from "../pool-admission.js";
import { notChargedHere } from "../not-charged.js";
import { PDF_DECODE_CAP_BYTES } from "./pdf-decode-cap.js";

const PDF_WORKER = fileURLToPath(new URL("./pdf-worker.js", import.meta.url));
const PDF_TEXT_WORKER = fileURLToPath(new URL("./pdf-text-worker.js", import.meta.url));
// What the worker's import graph reads (lazy-deps.js).
const PDF_WORKER_ENV = ["LAZY_DEPS_WARM_GAP_MS"];
export const PDF_JOB_TIMEOUT_MS = 20_000;
/** A text extraction's deadline, from the moment its worker takes it. */
export const PDF_TEXT_TIMEOUT_MS = 30_000;
// Decoded stream bytes one job may allocate, in either pool: the transforms'
// object and cross-reference streams (pdf-lib), and every stream text
// extraction decodes (pdf.js: content streams, fonts). One cap, enforced at
// one point in both workers (pdf-decode-cap.js); past it the job is refused
// 422 like any document the pool cannot process.
export { PDF_DECODE_CAP_BYTES };
const HEAP_MB = 1024;
const intEnv = (v, d) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : d; };
export const PDF_WORKERS_MAX = intEnv(process.env.PDF_WORKERS_MAX, 2);
export const PDF_QUEUE_MAX = intEnv(process.env.PDF_QUEUE_MAX, 16);
/** Past PDF_QUEUE_MAX a caller holding nothing is queued up to half again as
 *  many calls, while the documents of every waiting call, its own included,
 *  hold at most 320 MB (sixteen single documents at the 20 MB fetch cap). */
export const PDF_QUEUE_HARD_MAX = Math.ceil(1.5 * PDF_QUEUE_MAX);
export const PDF_QUEUE_HARD_BYTES = 320 * 1024 * 1024;
let running = 0;
const waiting = [];
const admission = createPoolAdmission({ soft: PDF_QUEUE_MAX, hard: PDF_QUEUE_HARD_MAX, hardBytes: PDF_QUEUE_HARD_BYTES });
const shed = (message) => Object.assign(new Error(message), { statusCode: 503, retryAfter: 5, shed: true });
const busy = () => shed(`PDF processing is busy; retry in a few seconds.${notChargedHere()}`);
const busyOwn = () => shed(`PDF processing is busy, with this caller's earlier documents already waiting; send this one once one of them is answered.${notChargedHere()}`);
function acquire(who, bytes) {
  if (running < PDF_WORKERS_MAX && waiting.length === 0) { running++; admission.hold(who); return Promise.resolve(); }
  const admitted = admission.admit(waiting, who, bytes);
  if (admitted.refused) return Promise.reject(admitted.refused === "own" ? busyOwn() : busy());
  for (const v of admitted.evicted) { admission.free(v.who); v.reject(busy()); }
  admission.hold(who);
  return new Promise((resolve, reject) => waiting.push({ who, bytes, resolve, reject }));
}
function release(who) {
  admission.free(who);
  const at = admission.next(waiting);
  if (at >= 0) waiting.splice(at, 1)[0].resolve(); else running--;
}
/** Workers running and calls waiting, for tests and status. */
export function pdfPoolState() { return { running, waiting: waiting.length, callers: admission.callers() }; }
// The inputs of a call that reads several documents (a merge, images to one
// PDF) are held on this thread from its first read to its answer, before and
// while its worker runs, so they are counted from the first read: one call
// holds at most PDF_INPUTS_MAX_BYTES (413), one caller's calls at most half of
// PDF_INPUTS_HELD_MAX_BYTES and every call together at most all of it (503,
// nothing charged). Each read counts its largest size until it is in, so a
// read that finds no room waits up to PDF_INPUTS_WAIT_MS for one. A call holds
// what it has read while it waits for the next, so calls that each held a part
// could fill a share and none finish. The oldest call still reading therefore
// always has room to reach its own bound: a later call takes room only where
// that much is left over, in the total and under every key the two share.
export const PDF_INPUTS_MAX_BYTES = 100 * 1024 * 1024;
export const PDF_INPUTS_HELD_MAX_BYTES = 400 * 1024 * 1024;
export const PDF_INPUTS_WAIT_MS = 10_000;
let inputsHeld = 0;
const inputsWaiting = new Set(); // functions that look for room again
const inputsMoved = () => { for (const f of [...inputsWaiting]) f(); };
/** Resolves true once `fits()` holds, or false after `ms`. */
const roomFor = (fits, ms) => (fits() ? Promise.resolve(true) : new Promise((resolve) => {
  const end = (v) => { clearTimeout(timer); inputsWaiting.delete(look); resolve(v); };
  const look = () => { if (fits()) end(true); };
  const timer = setTimeout(() => end(false), ms);
  inputsWaiting.add(look);
}));
const inputsByCaller = new Map();
const inputsReading = new Set(); // calls still reading, oldest first
/** Bytes of multi-document inputs held now, for tests and status. */
export const pdfInputsHeld = () => inputsHeld;
/** Run `fn(read)`, `read(load, maxBytes)` reading one input under the bounds above; what it held is given back when `fn` ends. */
export async function withPdfInputs(fn, { waitMs = PDF_INPUTS_WAIT_MS } = {}) {
  const who = poolCaller(); // every key the caller carries: its wallet and its address each hold a share
  const call = { who, mine: 0 };
  const move = (d) => {
    call.mine += d; inputsHeld += d;
    for (const k of who) { const n = (inputsByCaller.get(k) || 0) + d; if (n > 0) inputsByCaller.set(k, n); else inputsByCaller.delete(k); }
    if (d < 0) inputsMoved();
  };
  const tooLarge = () => Object.assign(new Error(`The documents together are over ${PDF_INPUTS_MAX_BYTES / 1048576} MB, the most one call reads; send fewer or smaller ones`), { statusCode: 413 });
  const roomOf = async (most) => {
    // What the oldest reading call before this one (under key `k`, or of all) may still need.
    const kept = (k) => { for (const c of inputsReading) { if (c === call) return 0; if (k === undefined || c.who.includes(k)) return Math.max(0, PDF_INPUTS_MAX_BYTES - c.mine); } return 0; };
    const all = () => inputsHeld + most + kept() <= PDF_INPUTS_HELD_MAX_BYTES, own = () => who.every((k) => (inputsByCaller.get(k) || 0) + most + kept(k) <= PDF_INPUTS_HELD_MAX_BYTES / 2);
    // The room is taken in the turn it is found (`take` runs inside the look).
    let took = false;
    if (!(await roomFor(() => { if (took) return true; if (!all() || !own()) return false; took = true; move(most); return true; }, waitMs))) throw own() ? busy() : busyOwn();
  };
  const read = async (load, maxBytes) => {
    const room = PDF_INPUTS_MAX_BYTES - call.mine;
    if (room <= 0) throw tooLarge();
    const most = Math.min(maxBytes, room);
    await roomOf(most);
    let buffer = null;
    try { buffer = await load(); } finally { move((buffer?.length || 0) - most); }
    if (call.mine > PDF_INPUTS_MAX_BYTES) throw tooLarge();
    return buffer;
  };
  /** Count bytes the call holds already (an inline image), or `bytes` more or fewer once an input was decoded. */
  read.hold = async (bytes) => {
    if (call.mine + bytes > PDF_INPUTS_MAX_BYTES) throw tooLarge();
    if (bytes > 0) await roomOf(bytes); else if (bytes < 0) move(bytes);
  };
  /** The last input is in: the call keeps what it holds, and no room is kept for it any more. */
  read.done = () => { if (inputsReading.delete(call)) inputsMoved(); };
  inputsReading.add(call);
  try { return await fn(read); } finally { inputsReading.delete(call); move(-call.mine); inputsMoved(); }
}
// pdf-lib decodes a PNG page (four bytes a pixel) outside the worker's heap
// limit, one page at a time (pdf-ops.js imagesToPdf), and a call's time grows
// with its PNG pixels. A call of one picture's worth (PDF_PIXELS_SMALL) takes
// a worker in its turn like any transform. The pixels of every larger call
// running or waiting for a worker are held to PDF_PIXELS_HELD_MAX together:
// one call at the per-call bound (pdf-ops.js IMAGES_TO_PDF_MAX_PNG_PIXELS),
// or several smaller ones. Room goes by caller: first to one holding none, the
// longest unserved first, then in the order the calls came, so one caller's
// run of large calls never keeps another's out. A caller that holds room takes
// no more while one that holds none waits; and a call that still does not fit
// after half its wait is passed by nobody. A call that finds no room in its
// wait answers 503.
export const PDF_PIXELS_HELD_MAX = 320_000_000;
export const PDF_PIXELS_SMALL = 40_000_000;
let pixelsHeld = 0, pixelTurns = 0;
const pixelsWaiting = []; // { n, who, at, ms, start }, oldest first
const pixelsByKey = new Map(); // caller key -> { held, turn }: what it holds, and when it was last given room
export const pdfPixelsHeld = () => pixelsHeld;
const pixelsOf = (who) => who.reduce((m, k) => { const e = pixelsByKey.get(k); return { held: Math.max(m.held, e?.held || 0), turn: Math.max(m.turn, e?.turn || 0) }; }, { held: 0, turn: 0 });
function pixelsMove(who, d) {
  pixelsHeld += d;
  for (const k of who) {
    const e = pixelsByKey.get(k) || { held: 0, turn: 0 };
    e.held += d;
    if (d > 0) e.turn = ++pixelTurns;
    pixelsByKey.set(k, e);
  }
}
function pixelsPump() {
  for (;;) {
    const order = pixelsWaiting.map((w) => ({ w, ...pixelsOf(w.who) }))
      .sort((a, b) => (a.held > 0) - (b.held > 0) || (a.held > 0 ? 0 : a.turn - b.turn) || a.w.at - b.w.at);
    let next = null, waitingNone = false;
    for (const o of order) {
      if (o.held > 0 && waitingNone) break;
      if (pixelsHeld === 0 || pixelsHeld + o.w.n <= PDF_PIXELS_HELD_MAX) { next = o.w; break; }
      if (performance.now() - o.w.at >= o.w.ms / 2) break;
      if (o.held === 0) waitingNone = true;
    }
    if (!next) break;
    pixelsWaiting.splice(pixelsWaiting.indexOf(next), 1);
    pixelsMove(next.who, next.n);
    next.start();
  }
  // A caller with nothing held and nothing waiting is forgotten.
  for (const [k, e] of pixelsByKey) if (e.held <= 0 && !pixelsWaiting.some((w) => w.who.includes(k))) pixelsByKey.delete(k);
}
export async function withPdfPixels(pixels, fn, { waitMs = PDF_JOB_TIMEOUT_MS } = {}) {
  const n = Math.max(0, Number(pixels) || 0);
  if (n <= PDF_PIXELS_SMALL) return fn();
  const who = poolCaller();
  await new Promise((resolve, reject) => {
    const me = { n, who, at: performance.now(), ms: waitMs, start: null };
    const timer = setTimeout(() => { pixelsWaiting.splice(pixelsWaiting.indexOf(me), 1); reject(busy()); pixelsPump(); }, waitMs);
    me.start = () => { clearTimeout(timer); resolve(); };
    pixelsWaiting.push(me);
    pixelsPump();
  });
  try { return await fn(); } finally { pixelsMove(who, -n); pixelsPump(); }
}
let workerPath = PDF_WORKER;
/** Tests: run jobs on another worker script (null restores the PDF worker). */
export function __setPdfWorkerForTest(path) { workerPath = path || PDF_WORKER; }

function refused(message) {
  return Object.assign(new Error(message), { statusCode: 422 });
}

/** Run one PDF transform (pdf-ops.js PDF_OPS) off the main thread. Resolves
 *  with the transform's answer; rejects with its statusCode and message. */
export async function runPdfOp(op, buffers, args = [], opts = {}) {
  const who = poolCaller();
  const bytes = (Array.isArray(buffers) ? buffers : []).reduce((n, b) => n + (Number(b?.length) || 0), 0);
  await acquire(who, bytes);
  try {
    assertBeforeCeiling(); // the wait for a worker may have used the run's time
    const { timeoutMs = PDF_JOB_TIMEOUT_MS, decodeCapBytes = PDF_DECODE_CAP_BYTES } = opts;
    return await runPdfWorker(workerPath, { op, buffers, args, decodeCapBytes }, {
      timeoutMs,
      timeoutMessage: `PDF processing took longer than ${timeoutMs / 1000}s`,
      oomMessage: "PDF is too large to process",
    });
  } finally { release(who); }
}

// ---- text extraction: long-lived workers, an admission budget of their own ----
// At most PDF_TEXT_WORKERS_MAX workers (each under the heap limit) parse at
// once; a call that finds every worker busy waits, PDF_TEXT_QUEUE_MAX calls
// at the soft bound, PDF_TEXT_QUEUE_HARD_MAX and PDF_TEXT_QUEUE_HARD_BYTES at
// the hard one, by the same per-caller rule as the transforms
// (src/pool-admission.js). The bounds sit far above what the in-process parse
// ever served at once, so a burst of ordinary documents is queued, not
// refused. A worker idle for PDF_TEXT_IDLE_MS is retired, except the last
// one, which stays warm. A job past its deadline, a worker past its heap
// limit and a worker that crashes are answered and that worker terminated;
// the next job starts a fresh one.
export const PDF_TEXT_WORKERS_MAX = intEnv(process.env.PDF_TEXT_WORKERS_MAX, 4);
export const PDF_TEXT_QUEUE_MAX = 64;
export const PDF_TEXT_QUEUE_HARD_MAX = 128;
export const PDF_TEXT_QUEUE_HARD_BYTES = 640 * 1024 * 1024;
export const PDF_TEXT_IDLE_MS = 60_000;
const textSlots = [];
const textWaiting = [];
const textAdmission = createPoolAdmission({ soft: PDF_TEXT_QUEUE_MAX, hard: PDF_TEXT_QUEUE_HARD_MAX, hardBytes: PDF_TEXT_QUEUE_HARD_BYTES });
let textSpawned = 0;
let textJobId = 0;
let textTimeoutMs = PDF_TEXT_TIMEOUT_MS;
/** Tests: a shorter text deadline (null restores PDF_TEXT_TIMEOUT_MS). */
export function __setPdfTextTimeoutForTest(ms) { textTimeoutMs = ms || PDF_TEXT_TIMEOUT_MS; }
/** Text workers started, alive and parsing, and calls waiting, for tests and status. */
export function pdfTextPoolState() {
  return { spawned: textSpawned, live: textSlots.length, running: textSlots.filter((s) => s.job).length, waiting: textWaiting.length, callers: textAdmission.callers() };
}
function textRetire(slot) {
  const i = textSlots.indexOf(slot);
  if (i >= 0) textSlots.splice(i, 1);
  clearTimeout(slot.idleTimer);
  slot.worker.terminate().catch(() => {});
}
function textIdle(slot) {
  // unref: an idle worker never holds the process open.
  slot.worker.unref();
  clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => {
    if (!slot.job && textSlots.length > 1) textRetire(slot);
  }, PDF_TEXT_IDLE_MS);
  slot.idleTimer.unref();
}
/** Answer the slot's job (once) and give its place back. */
function textFinish(slot, fn, v) {
  const job = slot.job;
  if (!job) return;
  slot.job = null;
  clearTimeout(job.timer);
  textAdmission.free(job.who);
  fn === "resolve" ? job.resolve(v) : job.reject(v);
}
function textSpawn() {
  textSpawned++;
  const worker = new Worker(PDF_TEXT_WORKER, {
    env: threadEnv(PDF_WORKER_ENV),
    resourceLimits: { maxOldGenerationSizeMb: HEAP_MB, maxYoungGenerationSizeMb: 64 },
  });
  const slot = { worker, job: null, idleTimer: null };
  worker.on("message", (msg) => {
    if (!slot.job || !msg || msg.id !== slot.job.id) return;
    if (msg.error) textFinish(slot, "reject", Object.assign(new Error(msg.error), { statusCode: msg.statusCode || 500 }));
    else textFinish(slot, "resolve", msg.result);
    textIdle(slot);
    textPump();
  });
  worker.on("error", (e) => {
    textRetire(slot);
    // ERR_WORKER_OUT_OF_MEMORY: the document outgrew the worker's heap.
    if (e?.code === "ERR_WORKER_OUT_OF_MEMORY") textFinish(slot, "reject", refused("Could not parse PDF: PDF is too large to process"));
    else textFinish(slot, "reject", Object.assign(new Error(`PDF worker error: ${e?.message || e}`), { statusCode: 500 }));
    textPump();
  });
  worker.on("exit", () => {
    textRetire(slot);
    textFinish(slot, "reject", Object.assign(new Error("PDF worker stopped unexpectedly"), { statusCode: 500 }));
    textPump();
  });
  worker.unref();
  textSlots.push(slot);
  return slot;
}
function textFreeSlot() {
  const idle = textSlots.find((s) => !s.job);
  if (idle) return idle;
  return textSlots.length < PDF_TEXT_WORKERS_MAX ? textSpawn() : null;
}
function textStart(slot, job) {
  clearTimeout(slot.idleTimer);
  slot.worker.ref();
  slot.job = job;
  // The run's own ceiling, read when the job was sent (this may run in another
  // caller's turn), ends it as a 504, never as a refusal of the document.
  const left = job.endsAt - Date.now();
  const cut = left < job.timeoutMs;
  job.timer = setTimeout(() => {
    if (slot.job !== job) return;
    textRetire(slot);
    textFinish(slot, "reject", cut ? ceilingCutError() : refused(`Could not parse PDF: PDF text extraction timed out (${job.timeoutMs / 1000} s)`));
    textPump();
  }, cut ? Math.max(1, left) : job.timeoutMs);
  try {
    slot.worker.postMessage({ id: job.id, ab: job.ab, decodeCapBytes: job.decodeCapBytes, markdown: job.markdown }, [job.ab]);
  } catch (e) {
    textRetire(slot);
    textFinish(slot, "reject", Object.assign(new Error(`PDF worker error: ${e?.message || e}`), { statusCode: 500 }));
    textPump();
  }
}
function textPump() {
  while (textWaiting.length) {
    const at = textAdmission.next(textWaiting);
    if (at < 0) return;
    let slot;
    try { slot = textFreeSlot(); } catch { slot = null; }
    if (!slot) return;
    textStart(slot, textWaiting.splice(at, 1)[0]);
  }
}

/** Extract a PDF's text off the main thread: { pages, info, wordCount, text,
 *  truncated }. Every refusal of the document is a 422 whose message starts
 *  "Could not parse PDF: ", the deadline's, the heap limit's and the decoded
 *  stream cap's included; a full line is the pool's 503 busy refusal. */
export function runPdfText(buffer, { timeoutMs = textTimeoutMs, decodeCapBytes = PDF_DECODE_CAP_BYTES, markdown = false } = {}) {
  const who = poolCaller();
  const bytes = Number(buffer?.length) || 0;
  return new Promise((resolve, reject) => {
    const job = { id: ++textJobId, who, bytes, timeoutMs, endsAt: Date.now() + ceilingLeftMs(), decodeCapBytes, markdown: markdown === true, ab: null, timer: null, resolve, reject };
    let slot = null;
    if (textWaiting.length === 0) { try { slot = textFreeSlot(); } catch { slot = null; } }
    if (!slot) {
      const admitted = textAdmission.admit(textWaiting, who, bytes);
      if (admitted.refused) { reject(admitted.refused === "own" ? busyOwn() : busy()); return; }
      for (const v of admitted.evicted) { textAdmission.free(v.who); v.reject(busy()); }
    }
    // A copy of its own, transferred to the worker (one copy, not a clone's two).
    job.ab = new Uint8Array(buffer).buffer;
    textAdmission.hold(who);
    if (slot) textStart(slot, job); else textWaiting.push(job);
  });
}

function runPdfWorker(script, workerData, { timeoutMs, timeoutMessage, oomMessage }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(script, {
      env: threadEnv(PDF_WORKER_ENV),
      workerData,
      resourceLimits: { maxOldGenerationSizeMb: HEAP_MB, maxYoungGenerationSizeMb: 64 },
    });
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate();
      fn(v);
    };
    // The run's ceiling (src/run-ceiling.js) ends the job too: a 504, never
    // a refusal of the document.
    const timer = setTimeout(() => finish(reject, ceilingPassed() ? ceilingCutError() : refused(timeoutMessage)), capByCeiling(timeoutMs));
    worker.on("message", (msg) => {
      if (msg.error) finish(reject, Object.assign(new Error(msg.error), { statusCode: msg.statusCode || 500 }));
      else finish(resolve, msg.result);
    });
    worker.on("error", (e) => {
      // ERR_WORKER_OUT_OF_MEMORY: the document outgrew the worker's heap.
      if (e?.code === "ERR_WORKER_OUT_OF_MEMORY") finish(reject, refused(oomMessage));
      else finish(reject, Object.assign(new Error(`PDF worker error: ${e?.message || e}`), { statusCode: 500 }));
    });
    worker.on("exit", () => finish(reject, Object.assign(new Error("PDF worker stopped unexpectedly"), { statusCode: 500 })));
  });
}
