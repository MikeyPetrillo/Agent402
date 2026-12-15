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
// any settlement), and an image is at most JOB_IMAGE_MAX_SIDE pixels a side,
// whose uncompressed RGBA bitmap bounds any PNG, JPEG or WebP of that size.
//
// Memory: a large answer is held in memory while it is stored, so the runs
// whose ceiling is over the default reserve that ceiling from one process-wide
// budget (JOB_LARGE_RESULT_BUDGET_MB, default 384) before their job is made;
// a run that finds it spent is refused before any payment, with Retry-After.

/** The default record size, in bytes (TASK_MAX_RESULT_DEFAULT_BYTES). */
export const JOB_RESULT_DEFAULT_BYTES = 8 * 1024 * 1024;
/** The most bytes one generated video clip may be (720p, 10 s at most). */
export const VIDEO_CLIP_MAX_BYTES = 24 * 1024 * 1024;
/** The longest side of an image a job route answers inline, in pixels. */
export const JOB_IMAGE_MAX_SIDE = 2048;
/** An image's worst case: its uncompressed RGBA bitmap plus a container's overhead. */
export const JOB_IMAGE_MAX_BYTES = JOB_IMAGE_MAX_SIDE * JOB_IMAGE_MAX_SIDE * 4 + 1024 * 1024;
/** The answer's own fields around the media (model, usage, notes). */
export const ANSWER_FIELDS_BYTES = 64 * 1024;
/** What a stored record adds around the answer (status, kept headers, receipt). */
export const JOB_RECORD_ENVELOPE_BYTES = 256 * 1024;

/** Base64 length of n bytes. */
export const base64Bytes = (n) => 4 * Math.ceil(Number(n) / 3);

const VIDEO_SLUGS = Object.freeze(["v1-videos", "v1-videos-clip", "image-animate", "image-animate-clip"]);
const IMAGE_SLUGS = Object.freeze(["v1-images-fast", "v1-images-pro", "image-gen-premium"]);

/** The worst-case JSON answer, in bytes, of each job route that answers
 *  media inline: one clip or one image, base64, plus the answer's fields. */
export const JOB_ANSWER_MAX_BYTES = Object.freeze({
  ...Object.fromEntries(VIDEO_SLUGS.map((s) => [s, base64Bytes(VIDEO_CLIP_MAX_BYTES) + ANSWER_FIELDS_BYTES])),
  ...Object.fromEntries(IMAGE_SLUGS.map((s) => [s, base64Bytes(JOB_IMAGE_MAX_BYTES) + ANSWER_FIELDS_BYTES])),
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

const budgetBytes = () => {
  const mb = Number(process.env.JOB_LARGE_RESULT_BUDGET_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : 384) * 1024 * 1024;
};
let reserved = 0;
/**
 * Reserve the memory a run's answer may take before its job is made. A slug
 * at the default size reserves nothing (a no-op release). Answers a release
 * function (call it once, when the run ends; a second call does nothing), or
 * null when the budget cannot hold this run now: refuse it before payment.
 * One budget per process.
 */
export function reserveJobResult(slug) {
  const ceiling = jobResultCeilingBytes(slug, 0);
  if (!ceiling) return () => {};
  if (reserved > 0 && reserved + ceiling > budgetBytes()) return null;
  reserved += ceiling;
  let done = false;
  return () => { if (done) return; done = true; reserved = Math.max(0, reserved - ceiling); };
}
/** Bytes reserved now (operator view and tests). */
export const jobResultReserved = () => reserved;
/** The refusal a buyer reads when the budget is spent (seconds to wait). */
export const JOB_RESULT_BUSY_RETRY_SECONDS = 30;
