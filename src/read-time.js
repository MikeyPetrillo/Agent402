// When a live answer's data was read from its source: one field, `fetchedAt`.
//
// The front door says live data is read from the source when you ask, with the
// time it was read (src/positioning.js LEAD_FRESH). This module is what makes
// that true for every live-data tool at once, whatever kit it lives in:
//
//   - The catalog wraps each live-data tool's handler once (src/server.js,
//     withReadTime), so the HTTP route, the connector and the skill packs
//     answer alike. A JSON answer without a top-level `fetchedAt` gets one:
//     the time the run started, never later than the read it made.
//   - A kit that keeps what it reads (an in-process cache, a background
//     refresh, a shared store) reports each read it answers from with
//     noteSourceRead(at): when it reads, and again when it answers from the
//     kept copy. The answer's `fetchedAt` is the OLDEST read it was built from
//     (a kit's own later stamp is moved back to it), and when that read is
//     older than the call the answer says `cached: true` unless the kit set
//     `cached` itself. The time a kept answer is served is never its read time.
//   - The response cache (src/cache.js) keeps the read time beside the body
//     and a hit carries the original `fetchedAt`, `cached: true` and an `Age`
//     header (src/server.js).
//
// Names follow the dominant convention in the kits: `fetchedAt` (ISO 8601) and
// `cached` (boolean, crypto-markets-kit and coingecko-cache).
import { AsyncLocalStorage } from "node:async_hooks";

export const READ_TIME_FIELD = "fetchedAt";
export const CACHED_FIELD = "cached";
/** Other names kits use for the same read time (us-macro-series' retrievedAt). */
export const READ_TIME_SYNONYMS = Object.freeze(["retrievedAt", "readAt"]);

const clockScope = new AsyncLocalStorage();

/** Milliseconds since the epoch for a read time given as ms, a Date or an ISO
 *  string; null for anything else. */
export function readTimeMs(at) {
  if (at instanceof Date) at = at.getTime();
  if (typeof at === "number") return Number.isFinite(at) && at > 0 ? at : null;
  if (typeof at === "string" && at) { const ms = Date.parse(at); return Number.isFinite(ms) && ms > 0 ? ms : null; }
  return null;
}

/** A kit reports that the data it is answering with was read at `at` (ms, Date
 *  or ISO): a read it made now, or one it kept. Recorded on the running call
 *  and every call it runs inside (a skill pack's step reports to the pack).
 *  A no-op outside a call. */
export function noteSourceRead(at) {
  const ms = readTimeMs(at);
  if (ms == null) return;
  for (let c = clockScope.getStore(); c; c = c.parent) if (c.read == null || ms < c.read) c.read = ms;
}

function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * The answer with its read time: a copy of a plain-object `result` whose
 * `fetchedAt` is the oldest of its own value, its other read-time fields, the
 * oldest reported read (`read`) and, when there is none, the run's start
 * (`startedAt`), with `cached: true` when that time is before the start.
 * Anything that is not a plain JSON object (an array, a binary or streamed
 * answer) is returned as it is.
 */
export function stampReadTime(result, { startedAt, read = null } = {}) {
  if (!isPlainObject(result) || result.__binary || typeof result.__sse === "function") return result;
  const start = readTimeMs(startedAt);
  let at = readTimeMs(read);
  // A kit that names its read time another way (retrievedAt, readAt).
  for (const k of READ_TIME_SYNONYMS) {
    const ms = readTimeMs(result[k]);
    if (ms != null && (at == null || ms < at)) at = ms;
  }
  const own = readTimeMs(result[READ_TIME_FIELD]);
  if (own != null && (at == null || own < at)) at = own;
  if (at == null) at = start ?? Date.now();
  const sameTime = own != null && own === at;
  const addCached = start != null && at < start && !Object.hasOwn(result, CACHED_FIELD);
  if (sameTime && !addCached) return result;
  // A copy, so a kit that hands out the object it keeps never has it changed.
  const out = Object.create(Object.getPrototypeOf(result), Object.getOwnPropertyDescriptors(result));
  if (!sameTime) Object.defineProperty(out, READ_TIME_FIELD, { value: new Date(at).toISOString(), enumerable: true, writable: true, configurable: true });
  if (addCached) Object.defineProperty(out, CACHED_FIELD, { value: true, enumerable: true, writable: true, configurable: true });
  return out;
}

/** Run `fn` as one call with its own read clock; its answer gets its read time. */
export async function runWithReadTime(fn) {
  const clock = { startedAt: Date.now(), read: null, parent: clockScope.getStore() || null };
  const result = await clockScope.run(clock, fn);
  return stampReadTime(result, clock);
}

/** A handler whose answers carry their read time (see runWithReadTime). */
export function withReadTime(handler) {
  if (typeof handler !== "function" || handler.__readTimed) return handler;
  const wrapped = function readTimedHandler(...args) { return runWithReadTime(() => handler.apply(this, args)); };
  Object.defineProperty(wrapped, "__readTimed", { value: true });
  return wrapped;
}

/** Whole seconds since `fetchedAt` in `body` (the `Age` header of a kept
 *  answer), or null when the body carries no read time. */
export function ageSecondsOf(body, now = Date.now()) {
  const ms = isPlainObject(body) ? readTimeMs(body[READ_TIME_FIELD]) : null;
  return ms == null ? null : Math.max(0, Math.floor((now - ms) / 1000));
}

// Paid tools that reach the network but read no outside source for their
// answer: they act on the caller's own input (an upload) or on this server's
// own records, so a read time would claim a read that never happened. A
// registration whose later checks read a source (coin-alert) answers with
// what it kept, read from nothing.
export const NOT_SOURCE_READ_SLUGS = new Set([
  "coin-alert",
  "memory-write", "memory-read", "memory-list", "memory-delete", "memory-incr", "memory-cas", "memory-grant", "memory-revoke",
  "memory-grants", "memory-log", "memory-remember", "memory-recall", "memory-forget",
  "my-usage", "receipts", "feedback", "attest", "audit-report", "testnet-fund", "onramp-link", "transfer-authorization",
  "sql-guard", "action-gate", "captcha-verify", "browser-session",
  "pdf-merge", "pdf-rotate", "pdf-extract-pages", "images-to-pdf", "audio-convert", "audio-normalize", "media-info",
  "image-crop", "image-exif", "image-dominant-color", "image-ocr", "pdf-info", "pdf-to-markdown",
  // Paid reads of this server's own records (the sales ledger, the seller
  // index and leaderboard, the demand board, our reputation measurements):
  // wallet-only to be charged for, not because they read a source.
  "bestsellers", "seller-reputation", "x402-trending", "demand-radar", "seller-dossier",
]);

// Model-backed tools whose answer is built from a live read of a source the
// caller names or searches (a page, a document, the web): they carry the read
// time too. Every other model-backed tool (chat, images, speech, embeddings,
// the report products with their own generatedAt) is not a source read.
export const LIVE_MODEL_SLUGS = new Set(["answer", "summarize", "pdf-summarize", "skill-search-and-cite", "skill-article-digest"]);

/**
 * Whether a catalog tool's answer is live data read from an outside source:
 * a paid tool that reaches the network (`egress`: on the wallet-only egress
 * list, or declaring its upstream hosts or DNS zones), not model-backed
 * (unless listed above), and not one that reads no source.
 */
export function isLiveDataTool(def, { egress = false } = {}) {
  if (!def || typeof def.slug !== "string") return false;
  if (NOT_SOURCE_READ_SLUGS.has(def.slug)) return false;
  if (def.modelBacked === true && !LIVE_MODEL_SLUGS.has(def.slug)) return false;
  return Boolean(egress || Array.isArray(def.upstreamHosts) || Array.isArray(def.upstreamDns));
}

/** The output fields a live tool declares (discovery.output.optional), typed
 *  for /openapi.json and the 402's output schema. */
export const READ_TIME_OUTPUT_FIELDS = Object.freeze({
  [READ_TIME_FIELD]: { type: "string", description: "When this answer's data was read from its source (ISO 8601); a kept answer keeps its original read time" },
  [CACHED_FIELD]: { type: "boolean", description: "true when the data was read earlier and kept" },
});

/** `optional` without the read-time fields this module added (the same
 *  objects): the 402's listing leaves them to /openapi.json, as it does the
 *  answer-only license and credit fields, so they never take room from the
 *  listing's description or its sample (src/payments.js). */
export function withoutReadTimeOutput(optional) {
  if (!optional || typeof optional !== "object" || Array.isArray(optional)) return optional;
  const out = {};
  for (const [k, v] of Object.entries(optional)) if (READ_TIME_OUTPUT_FIELDS[k] !== v) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}
