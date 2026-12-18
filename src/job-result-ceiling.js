// The largest result a job or task record keeps, per route.
//
// An async job (src/async-jobs.js), a connector task (src/mcp-http.js) and a
// credits job (src/credits-jobs.js) keep a finished run's answer in one task
// record (src/mcp-tasks.js) until the buyer collects it. A settled 200 whose
// answer is larger than the record may hold is charged and never delivered,
// so every route that can run as a job must fit its largest answer here
// (scripts/test-job-result-ceiling.js compares each one).
//
// Most job routes answer JSON well under the default record size
// (TASK_MAX_RESULT_DEFAULT_BYTES in src/mcp-tasks.js). The routes that answer
// media inline (base64 in the JSON) are sized from the most bytes the media
// itself may be: a video clip is held to VIDEO_CLIP_MAX_BYTES by its download
// (src/tools/llm-images-fast-kit.js, refused before the answer and so before
// any settlement; a 10 s clip with sound is about 25 MB), and an image is at
// most IMAGE_UPSCALE_MAX_SIDE pixels a side once `upscale` resamples it
// (src/tools/image-output-options.js; a png x4 measured 29.3 MB of JSON), or
// JOB_IMAGE_MAX_SIDE for a tier that draws at its model's size only. An
// image's uncompressed RGBA bitmap bounds any PNG, JPEG or WebP of that size.
//
// Memory: a large answer is held in memory while it is stored, so a run whose
// answer may be larger than the default reserves what its own input can make
// (reserveJobResult: an image tier's `upscale` reserves the resampled size,
// one without it the model's size) from one process-wide budget
// (JOB_LARGE_RESULT_BUDGET_MB, default 1024) before its job is made; a run
// that finds it spent is refused before any payment, with Retry-After. The
// record's ceiling is always the route's worst case, whatever was reserved.
//
// A finished answer is in memory more than once while it is stored: the
// loopback's text, the parsed payload the record holds, the string its size
// is measured from and the string the row is written from (src/async-jobs.js,
// src/mcp-tasks.js putRow). Measured: a 91 MB record (an x4 upscale) took
// 364 MB of heap at its peak (4x); the text is unreachable once parsed, so
// three copies are live at once. So a run reserves JOB_RESULT_HEAP_MULTIPLE
// times its record, and the budget bounds the heap those copies take.
//
// The arithmetic against the heap ceiling (NODE_OPTIONS
// --max-old-space-size=6144): the steady heap measured 3.36 GB (3441 MB).
// Large job results add at most the budget, 1024 MB, counted at three copies
// per record; at the measured 4x peak that is 1024 * 4 / 3 = 1365 MB. The
// replay store's large reads and writes add at most IDEM_LARGE_MEMORY_MAX_MB
// (96 MB, src/idempotency-large.js) at three copies (the file's text, the
// parsed answer, the response string): 288 MB. Reads of finished results hold
// at most the read budget's hard bound (512 MB and half as much again, 768 MB:
// src/job-read-budget.js) at one copy each, plus the text of the one record
// being parsed (a parse is one turn; the largest record is 88 MB).
// 3441 + 1365 + 288 + 768 + 88 = 5950 MB, under 6144. Before (one copy reserved, a 256 MB replay bound): 3441 +
// 4 * 1024 + 3 * 256 = 8305 MB, past it (scripts/test-job-result-ceiling.js).

import { IMAGE_UPSCALE_MAX_SIDE } from "./tools/image-output-options.js";

/** The default record size, in bytes (TASK_MAX_RESULT_DEFAULT_BYTES). */
export const JOB_RESULT_DEFAULT_BYTES = 8 * 1024 * 1024;
/** The most bytes one generated video clip may be (720p, 10 s at most; about
 *  25 MB measured with sound, so this leaves room for a busy scene). */
export const VIDEO_CLIP_MAX_BYTES = 48 * 1024 * 1024;
/** The longest side of an image a model draws for a job route, in pixels. */
export const JOB_IMAGE_MAX_SIDE = 2048;
/** The longest side after `upscale` (IMAGE_UPSCALE_MAX_SIDE, the image pool's MAX_DIM). */
export const JOB_UPSCALED_IMAGE_MAX_SIDE = IMAGE_UPSCALE_MAX_SIDE;
const bitmapBytes = (side) => side * side * 4 + 1024 * 1024;
/** An image's worst case: its uncompressed RGBA bitmap plus a container's overhead. */
export const JOB_IMAGE_MAX_BYTES = bitmapBytes(JOB_IMAGE_MAX_SIDE);
export const JOB_UPSCALED_IMAGE_MAX_BYTES = bitmapBytes(JOB_UPSCALED_IMAGE_MAX_SIDE);
/** The answer's own fields around the media (model, usage, notes). */
export const ANSWER_FIELDS_BYTES = 64 * 1024;
/** What a stored record adds around the answer (status, kept headers, receipt). */
export const JOB_RECORD_ENVELOPE_BYTES = 256 * 1024;

/** The pictures of one `linkedin-article` answer (its cover in four sizes and
 *  one in-article size) and the most one is (LINKEDIN_SIZES and
 *  LINKEDIN_LIMITS.imageMaxBytes in src/tools/linkedin-article-kit.js: a
 *  picture past it is written again at a lower quality, which even pure noise
 *  at the largest size keeps under it). */
export const JOB_ARTICLE_IMAGES = 5;
export const JOB_ARTICLE_IMAGE_MAX_BYTES = 3 * 1024 * 1024;

/** Base64 length of n bytes. */
export const base64Bytes = (n) => 4 * Math.ceil(Number(n) / 3);

const VIDEO_SLUGS = Object.freeze(["v1-videos", "v1-videos-clip", "v1-videos-clip-lite", "image-animate", "image-animate-clip"]);
// Image tiers that take `upscale` (src/tools/image-output-options.js), and one
// that draws at its model's size only (image-gen-premium: 1536 px at most).
// (The two edit tiers run as connector tasks only: src/mcp-http.js.)
const UPSCALING_IMAGE_SLUGS = Object.freeze(["v1-images-fast", "v1-images-pro", "v1-images-edit", "v1-images-edit-pro"]);
const IMAGE_SLUGS = Object.freeze([...UPSCALING_IMAGE_SLUGS, "image-gen-premium"]);
const answerOf = (mediaBytes) => base64Bytes(mediaBytes) + ANSWER_FIELDS_BYTES;

/** The worst-case JSON answer, in bytes, of each job route that answers
 *  media inline: one clip or one image, base64 (an article's five), plus the answer's fields. */
export const JOB_ANSWER_MAX_BYTES = Object.freeze({
  ...Object.fromEntries(VIDEO_SLUGS.map((s) => [s, answerOf(VIDEO_CLIP_MAX_BYTES)])),
  ...Object.fromEntries(UPSCALING_IMAGE_SLUGS.map((s) => [s, answerOf(JOB_UPSCALED_IMAGE_MAX_BYTES)])),
  "image-gen-premium": answerOf(JOB_IMAGE_MAX_BYTES),
  // The article's own text and sources: a megabyte beside its pictures.
  "linkedin-article": JOB_ARTICLE_IMAGES * base64Bytes(JOB_ARTICLE_IMAGE_MAX_BYTES) + 1024 * 1024,
});

/** What a record for this slug may hold: the default, or the route's
 *  worst-case answer plus the record's envelope when that is larger. */
export function jobResultCeilingBytes(slug, base = JOB_RESULT_DEFAULT_BYTES) {
  const answer = typeof slug === "string" && Object.hasOwn(JOB_ANSWER_MAX_BYTES, slug) ? JOB_ANSWER_MAX_BYTES[slug] : 0;
  return Math.max(Number(base) || 0, answer ? answer + JOB_RECORD_ENVELOPE_BYTES : 0);
}

/** What the media of a slug's answer is called in a buyer's status. */
export function producedNoun(slug) {
  if (VIDEO_SLUGS.includes(slug)) return "video";
  if (IMAGE_SLUGS.includes(slug)) return "image";
  return "result";
}

export const JOB_LARGE_RESULT_BUDGET_DEFAULT_MB = 1024;
/** How many copies of a finished record the heap holds at once (above). */
export const JOB_RESULT_HEAP_MULTIPLE = 3;
const budgetBytes = () => {
  const mb = Number(process.env.JOB_LARGE_RESULT_BUDGET_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : JOB_LARGE_RESULT_BUDGET_DEFAULT_MB) * 1024 * 1024;
};
/** The `upscale` the handler reads: a top-level field, else the one inside a
 *  `params`, `input` or `args` envelope, unwrapped in the order the
 *  dispatcher unwraps them (handlerInputOf, src/handler-input.js). */
function upscaleAsked(input) {
  if (!input || typeof input !== "object") return undefined;
  const read = { upscale: input.upscale, params: input.params, input: input.input, args: input.args };
  for (const wrap of ["params", "input", "args"]) {
    const inner = read[wrap];
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) continue;
    for (const k of Object.keys(read)) if (read[k] === undefined && Object.hasOwn(inner, k)) read[k] = inner[k];
  }
  return read.upscale;
}
/** What a run of this slug with this input may make, in record bytes, or 0
 *  for a slug at the default size: an upscaling image tier reserves the
 *  resampled worst case only when its input asks for `upscale`. */
export function jobResultReserveBytes(slug, input = null) {
  if (typeof slug !== "string" || !Object.hasOwn(JOB_ANSWER_MAX_BYTES, slug)) return 0;
  if (UPSCALING_IMAGE_SLUGS.includes(slug)) {
    const up = upscaleAsked(input);
    const asks = up !== undefined && up !== null && up !== "" && up !== false && Number(up) !== 1;
    return (asks ? answerOf(JOB_UPSCALED_IMAGE_MAX_BYTES) : answerOf(JOB_IMAGE_MAX_BYTES)) + JOB_RECORD_ENVELOPE_BYTES;
  }
  return JOB_ANSWER_MAX_BYTES[slug] + JOB_RECORD_ENVELOPE_BYTES;
}
/** What a run reserves from the budget: JOB_RESULT_HEAP_MULTIPLE copies of
 *  the record its input can make (jobResultReserveBytes), or 0. */
export const jobResultHeapBytes = (slug, input = null) => JOB_RESULT_HEAP_MULTIPLE * jobResultReserveBytes(slug, input);
let reserved = 0;
/**
 * Reserve the memory a run's answer may take before its job is made (from
 * its input: jobResultHeapBytes, the copies the heap holds). A slug at the
 * default size reserves nothing (a no-op release). Answers a release function (call it once, when
 * the run ends; a second call does nothing), or null when the budget cannot
 * hold this run now: refuse it before payment. One budget per process; the
 * first run is always admitted, so no run is refused for its size alone.
 */
export function reserveJobResult(slug, input = null) {
  const ceiling = jobResultHeapBytes(slug, input);
  if (!ceiling) return () => {};
  if (reserved > 0 && reserved + ceiling > budgetBytes()) return null;
  reserved += ceiling;
  let done = false;
  return () => { if (done) return; done = true; reserved = Math.max(0, reserved - ceiling); };
}
/**
 * The same budget for a run whose payment is verified only once its paid
 * route starts (an HTTP async job, a connector task): the call is refused
 * here, uncharged, while the budget is spent (null), but nothing is reserved
 * until `start()` (the route is about to run its handler: its payment or
 * proof of work was verified, src/job-progress.js admitJobRunStart). A
 * request whose payment is refused therefore holds nothing. `start()` checks
 * the budget again, as reserveJobResult does, and reserves: it answers false,
 * reserving nothing, when the runs already started hold the budget, and the
 * route then refuses the run with 503 and Retry-After before its handler and
 * its settle point (src/server.js), so nothing runs and nothing settles. Runs
 * whose payments were verified together are therefore held to the budget as
 * a burst of reserveJobResult calls is. `release()` gives back what `start()`
 * took (once; a ticket never started gives back nothing).
 */
export function jobResultTicket(slug, input = null) {
  const ceiling = jobResultHeapBytes(slug, input);
  if (ceiling && reserved > 0 && reserved + ceiling > budgetBytes()) return null;
  let state = "new";
  return {
    start() {
      if (state === "held") return true;
      if (state !== "new") return false;
      if (ceiling && reserved > 0 && reserved + ceiling > budgetBytes()) { state = "refused"; return false; }
      state = "held"; reserved += ceiling;
      return true;
    },
    release() { if (state === "held") reserved = Math.max(0, reserved - ceiling); state = "done"; },
    get held() { return state === "held"; },
  };
}
/** Bytes reserved now (operator view and tests). */
export const jobResultReserved = () => reserved;
/** The refusal a buyer reads when the budget is spent (seconds to wait). */
export const JOB_RESULT_BUSY_RETRY_SECONDS = 30;
