// Reading a finished job's large result: a memory budget and a streamed answer.
//
// A job or task record can hold a generated video or image in base64, tens of
// megabytes (src/job-result-ceiling.js). A poll of such a record used to build
// its answer whole: the record read, then the JSON text of the answer, then the
// bytes sent, about twice the result each time, with nothing bounding how many
// polls did it at once. Some tens of polls of one video could pass the heap.
//
// Two parts here, used by GET /api/jobs/:id (src/async-jobs.js) and the
// connector's tasks/get (src/mcp-http.js):
//  - a read budget: a read of a large result reserves its size from one
//    process-wide budget (JOB_READ_MEMORY_MAX_MB, default 512) until its answer
//    is written, and a read that finds the budget spent answers 503 with
//    Retry-After (the result stays where it is; nothing is run or charged
//    again), as a large replay answer's read does (src/idempotency-large.js).
//    The first read is always admitted, so no result is too large to read.
//  - a streamed answer (sendJson): a long string in the answer is written in
//    slices, so the answer is never built as one text; an answer with no long
//    string is sent exactly as res.json sends it.
//
// JsonTextOf marks a text that is the pretty JSON of a value the record already
// holds (a task result's text block beside its structuredContent,
// src/mcp-tasks.js storedResultView): the record keeps the value once, and the
// text is written from it, in slices, when it is read.
import { randomBytes } from "node:crypto";
import { responseOnce, responseOff } from "./response-events.js";

const MB = 1024 * 1024;
/** A result at or over this many bytes is read under the budget. */
export const JOB_READ_LARGE_BYTES = MB;
/** What a busy read tells the caller to wait, in seconds. */
export const JOB_READ_BUSY_RETRY_SECONDS = 5;
export const JOB_READ_MEMORY_DEFAULT_MB = 512;
/** A string this long or longer is written in slices. */
const LONG_STRING_CHARS = 256 * 1024;
/** The size of one slice, and of a batch of small pieces, in characters. */
const SLICE_CHARS = 256 * 1024;

const maxBytesFromEnv = () => {
  const mb = Number(process.env.JOB_READ_MEMORY_MAX_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : JOB_READ_MEMORY_DEFAULT_MB) * MB;
};

/**
 * One memory budget for reads. `take(n)` answers a release function (call it
 * once; a second call does nothing) or null when the budget cannot hold `n`
 * more now. The first read is always admitted.
 */
export function createReadBudget({ maxBytes = maxBytesFromEnv() } = {}) {
  let held = 0, peak = 0;
  const counts = { admitted: 0, busy: 0 };
  return {
    take(n) {
      const bytes = Math.max(0, Math.ceil(Number(n) || 0));
      if (held > 0 && held + bytes > maxBytes) { counts.busy++; return null; }
      held += bytes;
      peak = Math.max(peak, held);
      counts.admitted++;
      let done = false;
      return () => { if (done) return; done = true; held = Math.max(0, held - bytes); };
    },
    view: () => ({ heldBytes: held, peakBytes: peak, maxBytes, ...counts }),
  };
}

/** The process's one read budget, shared by job reads and connector task reads. */
export const jobReadBudget = createReadBudget();

/** A text that is the pretty JSON (two spaces) of `value`, written from it when read. */
export class JsonTextOf {
  constructor(value) { this.value = value; }
  toJSON() { return JSON.stringify(this.value, null, 2); }
}

/**
 * About how many bytes `value` takes as JSON, without building it: the
 * length of every string plus a few bytes per value. A JsonTextOf counts its
 * value once more (its text is written from it).
 */
export function jsonBytesOf(value) {
  let n = 0;
  const walk = (v) => {
    if (typeof v === "string") { n += v.length + 2; return; }
    if (v instanceof JsonTextOf) { walk(v.value); walk(v.value); return; }
    if (!v || typeof v !== "object") { n += 8; return; }
    if (Array.isArray(v)) { n += 2; for (const x of v) { n += 1; walk(x); } return; }
    n += 2;
    for (const k of Object.keys(v)) { n += k.length + 4; walk(v[k]); }
  };
  walk(value);
  return n;
}

/** The 503 a read answers while the budget is spent. */
export function sendReadBusy(res, body) {
  return res.status(503).set({ "Retry-After": String(JOB_READ_BUSY_RETRY_SECONDS), "Cache-Control": "no-store" }).json(body);
}

/**
 * One read's hold on `budget`: `grow(bytes)` raises the hold to `bytes` when
 * that is at least JOB_READ_LARGE_BYTES (a smaller read holds nothing) and
 * answers false, holding nothing more, when the budget is spent; `release()`
 * gives back all of it (once).
 */
export function readHold(budget = jobReadBudget) {
  let held = 0;
  const releases = [];
  return {
    grow(bytes) {
      const n = Math.max(0, Math.ceil(Number(bytes) || 0));
      if (n < JOB_READ_LARGE_BYTES || n <= held) return true;
      const r = budget.take(n - held);
      if (!r) return false;
      releases.push(r);
      held = n;
      return true;
    },
    get bytes() { return held; },
    release() { while (releases.length) releases.pop()(); },
  };
}

// ---- the streamed answer --------------------------------------------------------

/**
 * Replace every long string and every JsonTextOf in `value` by a placeholder,
 * copying only the objects on the way to one. `held` collects them in order.
 */
function planOf(value, mark, held) {
  if (typeof value === "string") return value.length >= LONG_STRING_CHARS ? mark(held.push({ s: value }) - 1) : value;
  if (value instanceof JsonTextOf) return mark(held.push({ text: value.value }) - 1);
  if (!value || typeof value !== "object" || typeof value.toJSON === "function") return value;
  if (Array.isArray(value)) {
    let out = null;
    for (let i = 0; i < value.length; i++) {
      const v = planOf(value[i], mark, held);
      if (v !== value[i]) { out ||= value.slice(); out[i] = v; }
    }
    return out || value;
  }
  let out = null;
  for (const k of Object.keys(value)) {
    const v = planOf(value[k], mark, held);
    if (v !== value[k]) { out ||= { ...value }; out[k] = v; }
  }
  return out || value;
}

const escapeJson = (s) => JSON.stringify(s).slice(1, -1);
/** Slices of `s`, never splitting a surrogate pair. */
function* slicesOf(s) {
  for (let i = 0; i < s.length;) {
    let end = Math.min(s.length, i + SLICE_CHARS);
    if (end < s.length) { const c = s.charCodeAt(end - 1); if (c >= 0xd800 && c <= 0xdbff) end--; }
    yield s.slice(i, end);
    i = end;
  }
}

/** The pieces of JSON.stringify(value, null, space), with long strings in slices. */
function* jsonPieces(value, space) {
  const nonce = randomBytes(8).toString("hex");
  const held = [];
  const mark = (i) => `\u0000agent402-long-${nonce}-${i}\u0000`;
  const plan = planOf(value, mark, held);
  const text = space ? JSON.stringify(plan, null, space) : JSON.stringify(plan);
  if (text === undefined) return;
  if (!held.length) { yield text; return; }
  const re = new RegExp(`"\\\\u0000agent402-long-${nonce}-(\\d+)\\\\u0000"`, "g");
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > at) yield text.slice(at, m.index);
    at = m.index + m[0].length;
    const h = held[Number(m[1])];
    yield "\"";
    if (h.text !== undefined) {
      // The value's pretty JSON, escaped as the content of a string.
      for (const piece of jsonPieces(h.text, 2)) yield escapeJson(piece);
    } else {
      for (const slice of slicesOf(h.s)) yield escapeJson(slice);
    }
    yield "\"";
  }
  if (at < text.length) yield text.slice(at);
}

/** True when `value` holds a long string or a JsonTextOf (it is then streamed). */
function holdsLong(value) {
  if (typeof value === "string") return value.length >= LONG_STRING_CHARS;
  if (value instanceof JsonTextOf) return true;
  if (!value || typeof value !== "object" || typeof value.toJSON === "function") return false;
  if (Array.isArray(value)) return value.some(holdsLong);
  return Object.keys(value).some((k) => holdsLong(value[k]));
}

/**
 * Send `value` as JSON on `res`. Without a long string it is res.json(value);
 * with one, the answer is written in slices with the same text, waiting for
 * the socket between them, and stops when the caller hangs up. Resolves once
 * the answer is written or the caller is gone.
 */
export async function sendJson(res, value) {
  if (!holdsLong(value)) { res.json(value); return; }
  if (!res.getHeader("Content-Type")) res.setHeader("Content-Type", "application/json; charset=utf-8");
  let gone = false;
  let wake = null;
  const onClose = () => { gone = true; if (wake) wake(); };
  responseOnce(res, "close", onClose);
  const write = async (s) => {
    if (gone || !s) return;
    let more = true;
    try { more = res.write(s); } catch { gone = true; return; }
    if (!more && !gone) {
      await new Promise((resolve) => {
        wake = () => { wake = null; resolve(); };
        res.once("drain", () => wake?.());
      });
    }
  };
  try {
    let batch = "";
    let n = 0;
    for (const piece of jsonPieces(value, 0)) {
      if (gone) break;
      batch += piece;
      if (batch.length >= SLICE_CHARS) { await write(batch); batch = ""; }
      // Let other requests run between slices.
      if (++n % 16 === 0) await new Promise((r) => setImmediate(r));
    }
    if (batch) await write(batch);
  } finally {
    responseOff(res, "close", onClose);
    if (!gone) { try { res.end(); } catch { /* gone */ } }
  }
}
