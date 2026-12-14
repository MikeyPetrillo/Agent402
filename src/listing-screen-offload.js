// The listing screen (./listing-screen.js) off the serving thread, for text
// long enough that reading it would hold the event loop.
//
// The screen is synchronous and linear: its costliest honest shape reads
// about 0.9 ms of CPU per 1,000 characters, so a 100,000-character buyer
// sentence (email-guard) or a board of many wishes held the loop for about
// 80 ms. screenTexts(fn, texts) runs one named screen function over a list of
// texts and resolves the list of its results, the same values the function
// returns inline:
//   - work of at most SCREEN_INLINE_MAX_CHARS characters runs inline, so every
//     field the request path caps (2,000 and 120 characters) and every single
//     looksLikeListingInjection or listingInjectionFinding call (each answers a
//     text over 8,000 characters at once, as oversized) stays on this thread
//     with no worker in its way. A text the screen answers at once counts
//     nothing toward the total;
//   - longer work is one job in a small worker pool (./listing-screen-worker.js):
//     POOL_MAX threads, each under a heap limit, a job ended with its thread
//     at JOB_TIMEOUT_MS. Waiting jobs are admitted per caller
//     (./pool-admission.js): past QUEUE_MAX a caller that already waits is
//     answered busy, past QUEUE_HARD_MAX (or QUEUE_HARD_CHARS held by the
//     waiting jobs) nobody new is queued. Busy, a timeout and a dead thread
//     are a 503 with Retry-After: the caller has no verdict, so it serves
//     nothing on one (a 503 is never charged);
//   - off the main thread (a worker that imports a caller) it runs inline.
import { Worker, isMainThread } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import * as listingScreen from "./listing-screen.js";
import { servedFieldsReadAsInstruction, rowTextsInstruct, rowFieldsInstruct, rowFieldsVerdict } from "./listing-text.js";
import { screenMppSellerText, mppSellerScreenWork, MPP_SCREEN_WORK_MAX } from "./mpp-seller-screen.js";
import { createPoolAdmission, poolCaller } from "./pool-admission.js";
import { threadEnv } from "./tools/child-env.js";
import { trackWorker } from "./memory-stores.js"; // the memory read asks each pool thread for its heap
import { timeSpan } from "./active-jobs.js";

/** Characters of screen work read inline; more goes to the worker pool. */
export const SCREEN_INLINE_MAX_CHARS = 8192;
// The functions offered: each takes one text (servedFieldsReadAsInstruction: one
// list of fields) and answers plain data. The worker offers the same table.
const screen = { ...listingScreen, servedFieldsReadAsInstruction, rowTextsInstruct, rowFieldsInstruct, rowFieldsVerdict, mppSellerScreen: screenMppSellerText };
const NAMES = new Set(["looksLikeListingInjection", "matchesInjectionPhrase", "listingInjectionFinding", "servedFieldsReadAsInstruction", "rowTextsInstruct", "rowFieldsInstruct", "rowFieldsVerdict", "readsAsRoutingDirective", "mppSellerScreen"]);
// The screen's own oversized rule: these answer a longer text at once.
const OVERSIZED_AT_ONCE = new Set(["looksLikeListingInjection", "listingInjectionFinding"]);
const OVERSIZED = 8000;

const WORKER = fileURLToPath(new URL("./listing-screen-worker.js", import.meta.url));
const POOL_MAX = 2;
const QUEUE_MAX = 32;
const QUEUE_HARD_MAX = 48;
// Characters the waiting jobs hold past QUEUE_MAX: email-guard's largest
// message is a few MB of text, so a handful of them.
const QUEUE_HARD_CHARS = 32 * 1024 * 1024;
// Far above the honest worst case (a few MB at about 1 ms per 1,000
// characters on a loaded host) and far below a stall that matters.
const JOB_TIMEOUT_MS = 15_000;
const HEAP_MB = 256;
const IDLE_MS = 30_000;
const RETRY_AFTER_S = 2;

let inlineMax = SCREEN_INLINE_MAX_CHARS;
/** Tests: the inline bound (null restores SCREEN_INLINE_MAX_CHARS; -1 sends every call to the pool). */
export function __setScreenInlineMaxForTest(n) { inlineMax = n == null ? SCREEN_INLINE_MAX_CHARS : n; }

const slots = [];
const queue = [];
let nextJobId = 1;
let jobsRun = 0;
const admission = createPoolAdmission({ soft: QUEUE_MAX, hard: QUEUE_HARD_MAX, hardBytes: QUEUE_HARD_CHARS });

function unavailable(message) {
  return Object.assign(new Error(message), { statusCode: 503, retryAfter: RETRY_AFTER_S });
}

// rowFieldsInstruct reads a row's fields as about five texts of their length
// (listingFieldsTexts, src/listing-text.js: the fields joined, as clauses,
// beside each other, and seam by seam, which holds most fields twice), then
// its description's sentences joined and its envelope as served
// (servedListingVerdict: about a third more, measured over the real listing
// corpus), so its work is counted seven times over.
export const ROW_FIELD_READINGS = 7;
/** The characters of work `fn` does on `text`. */
function costOf(fn, text) {
  // One MPP seller's fields (src/mpp-seller-screen.js): its own work count;
  // past its budget the screen answers oversized at once and counts nothing.
  if (fn === "mppSellerScreen") { const w = mppSellerScreenWork(text); return w > MPP_SCREEN_WORK_MAX ? 0 : w; }
  if (Array.isArray(text)) return text.reduce((n, f) => n + String(f ?? "").length, 0) * (fn === "rowFieldsInstruct" || fn === "rowFieldsVerdict" ? ROW_FIELD_READINGS : 1);
  const n = String(text || "").length;
  return OVERSIZED_AT_ONCE.has(fn) && n > OVERSIZED ? 0 : n;
}

function settle(slot, fn, arg) {
  const job = slot.job;
  if (!job) return;
  slot.job = null;
  clearTimeout(job.timer);
  fn(arg);
}

function retire(slot) {
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
  clearTimeout(slot.idleTimer);
  slot.worker.terminate();
}

function goIdle(slot) {
  // An idle thread never holds the process open.
  slot.worker.unref();
  clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => retire(slot), IDLE_MS);
  slot.idleTimer.unref();
}

function spawnSlot() {
  const slot = { worker: trackWorker("listing-screen", new Worker(WORKER, { env: threadEnv(), resourceLimits: { maxOldGenerationSizeMb: HEAP_MB, maxYoungGenerationSizeMb: 32 } })), job: null, idleTimer: null };
  // A pool answer's turn (its settle, the next job's message) is named, so a
  // long one says what it was (src/active-jobs.js).
  slot.worker.on("message", (msg) => timeSpan("listing-screen-pool", () => {
    if (!slot.job || msg.id !== slot.job.id) return;
    if (msg.error) settle(slot, slot.job.reject, unavailable("The listing screen could not read this text on our side, so there is no verdict"));
    else settle(slot, slot.job.resolve, msg.results);
    goIdle(slot);
    pump();
  }));
  const die = (message) => {
    settle(slot, slot.job?.reject, unavailable(message));
    retire(slot);
    pump();
  };
  slot.worker.on("error", () => die("The listing screen stopped on our side, so there is no verdict"));
  slot.worker.on("exit", () => { if (slot.job) die("The listing screen stopped on our side, so there is no verdict"); });
  slots.push(slot);
  return slot;
}

function assign(slot, job) {
  slot.job = job;
  jobsRun++;
  clearTimeout(slot.idleTimer);
  slot.worker.ref();
  job.timer = setTimeout(() => {
    settle(slot, job.reject, unavailable(`The listing screen took longer than ${Math.round(JOB_TIMEOUT_MS / 1000)} s and was stopped, so there is no verdict`));
    retire(slot);
    pump();
  }, JOB_TIMEOUT_MS);
  slot.worker.postMessage({ id: job.id, fn: job.fn, texts: job.texts });
}

function pump() {
  for (;;) {
    const i = admission.next(queue);
    if (i < 0) return;
    const slot = slots.find((s) => !s.job) || (slots.length < POOL_MAX ? spawnSlot() : null);
    if (!slot) return;
    assign(slot, queue.splice(i, 1)[0]);
  }
}

/**
 * Run the named screen function over each text; resolves the list of its
 * results, in order. Rejects with a 503 (busy, timed out or failed) only when
 * the work went to the pool; inline work answers exactly as the function does.
 */
export async function screenTexts(fn, texts) {
  if (!NAMES.has(fn)) throw new Error(`screenTexts: unknown screen function ${fn}`);
  const list = Array.from(texts);
  let chars = 0;
  for (const t of list) chars += costOf(fn, t);
  // A list of fields holding a value that is not text is read here, as it is
  // (the worker would receive a copy, not the value).
  // An MPP seller (mppSellerScreen) is one plain record, sent as it is.
  const record = fn === "mppSellerScreen";
  const plainFields = record || list.every((t) => !Array.isArray(t) || t.every((f) => f == null || typeof f === "string"));
  // An MPP seller is screened in the pool whatever its length (its serving
  // paths never screen, src/mpp-index.js), save one past its budget, which
  // the screen answers oversized at once (counted 0).
  const inline = record ? chars === 0 : chars <= inlineMax;
  if (!isMainThread || inline || list.length === 0 || !plainFields) return timeSpan("listing-screen-inline", () => list.map((t) => screen[fn](t)));
  // The screen reads String(text || ""), so the worker gets that string.
  const sent = list.map((t) => (record || Array.isArray(t) ? t : String(t || "")));
  const who = poolCaller();
  const admitted = admission.admit(queue, who, chars * 2);
  if (admitted.refused) throw unavailable(admitted.refused === "own" ? "The listing screen is busy with this caller's earlier texts; send this one once one of them is answered" : "The listing screen is busy, retry shortly");
  for (const v of admitted.evicted) v.reject(unavailable("The listing screen is busy, retry shortly"));
  admission.hold(who);
  return new Promise((resolve, reject) => {
    let held = true;
    const done = (f) => (v) => { if (held) { held = false; admission.free(who); } f(v); };
    queue.push({ id: nextJobId++, fn, texts: sent, bytes: chars * 2, who, resolve: done(resolve), reject: done(reject), timer: null });
    timeSpan("listing-screen-pool", pump);
  });
}

/** One text: screenTexts for a single value. */
export async function screenText(fn, text) {
  return (await screenTexts(fn, [text]))[0];
}

/** Pool state for tests. */
export function listingScreenPoolState() {
  return { workers: slots.length, jobsRun, busy: slots.filter((s) => s.job).length, queued: queue.length, timeoutMs: JOB_TIMEOUT_MS, callers: admission.callers() };
}
