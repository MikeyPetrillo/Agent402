// A failure answer that passes through the CDN reaches the caller as we wrote it.
//
// The CDN in front of this server replaces every origin answer whose status
// is 502 or 504 with a page of its own, so the caller loses our JSON body
// (the error, its attribution, a charged failure's `charged`, `retry`,
// `transaction` and `refundStatusUrl`) and our headers (the receipt and the
// payment response among them). It passes a 503 through untouched. So an
// answer with a final status of 502 or 504 is sent as 503, and keeps what it
// meant: its JSON body gains `originalStatus` (502 or 504) and every such
// answer carries `X-Agent402-Original-Status`. Nothing else changes: every
// other status, every header and every other body field is sent as before.
//
// Where: on a request that came through the CDN (the resolver's proof,
// req.viaCdn, or the CDN's own request marker, CF-Ray, which only changes the
// status of the caller's own answer), never on our own loopback replays (the
// connector's and the async jobs' calls, which read the status in process).
// CDN_STATUS_REMAP=all remaps every answer, =off none; unset or anything else
// is the CDN-only default.
//
// Internal readers are unchanged: the status is swapped only for the head
// written to the socket and set back right after, so every module that reads
// res.statusCode at the end of the response (the charged-failure and hang-up
// recorders, the failure monitors, the settle breaker, idempotency, credits,
// the tool-call log) reads 502 or 504 exactly as before.
//
// Mounted first in src/server.js, so its writeHead wrapper is the innermost:
// every later hook reads the status the handler set, and only the wire sees
// 503. The body is changed above every buffering layer (res.send, which
// res.json calls), and at res.end only for a whole uncompressed body
// (scripts/test-cdn-status-remap.js).
import { STATUS_CODES } from "node:http";
import { isOwnReplay } from "./own-replay.js";

export const REMAPPED_STATUSES = Object.freeze([502, 504]);
export const WIRE_STATUS = 503;
export const ORIGINAL_STATUS_HEADER = "X-Agent402-Original-Status";
export const ORIGINAL_STATUS_FIELD = "originalStatus";
const BODY_MAX_BYTES = 256 * 1024;
const JSON_TYPE_RE = /^\s*application\/(?:[\w.-]+\+)?json\b/i;

/** "cdn" (default), "all" or "off", from CDN_STATUS_REMAP. */
export function cdnStatusRemapMode(env = process.env) {
  const v = String(env.CDN_STATUS_REMAP ?? "").trim().toLowerCase();
  return v === "all" || v === "off" ? v : "cdn";
}

// Our own loopback replay: the connector's marker (its verdict is kept on the
// request), or an async job's token, which its middleware removes from the
// headers once read and marks on the request instead.
function ownReplay(req) {
  if (req.asyncJobLoopback === true) return true;
  try { return isOwnReplay(req); } catch { return true; }
}

/** Whether `req`'s answer passes through the CDN (and is not our own replay). */
export function viaCdnRequest(req) {
  if (!req || typeof req !== "object" || ownReplay(req)) return false;
  return req.viaCdn === true || typeof req.headers?.["cf-ray"] === "string";
}

const remapped = (status) => REMAPPED_STATUSES.includes(status);

/** `text` (a JSON object body) with `originalStatus` added, or null to leave it. */
export function withOriginalStatus(text, status) {
  if (typeof text !== "string" || !text || text.length > BODY_MAX_BYTES) return null;
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  // A JSON-RPC answer keeps its exact members; the header still says it.
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || "jsonrpc" in doc) return null;
  if (doc[ORIGINAL_STATUS_FIELD] === status) return null;
  return JSON.stringify({ ...doc, [ORIGINAL_STATUS_FIELD]: status });
}

function deciderFor(mode) {
  if (mode === "off") return () => false;
  return mode === "all" ? (req) => !!req && typeof req === "object" && !ownReplay(req) : viaCdnRequest;
}

/** Whether an answer to `req` is sent remapped under the mode `env` sets. */
export function remapAppliesTo(req, env = process.env) {
  return deciderFor(cdnStatusRemapMode(env))(req);
}

/** A failed run's record ({ httpStatus, body?, headers?, message? }) as the
 *  same call answered synchronously through the CDN reads: a 502 or 504 is
 *  httpStatus 503 with `originalStatus`, the header, and `originalStatus` in a
 *  JSON object body (never in a kept binary payload or a JSON-RPC body).
 *  Anything else is returned as it is. An async job's record uses it
 *  (src/async-jobs.js), so a job and a synchronous call agree. */
export function presentedFailure(part) {
  const status = Number(part?.httpStatus);
  if (!remapped(status)) return part;
  const b = part.body;
  const jsonObject = !!b && typeof b === "object" && !Array.isArray(b) && !("jsonrpc" in b) && !(b.encoding === "base64" && typeof b.data === "string");
  return {
    ...part,
    httpStatus: WIRE_STATUS,
    [ORIGINAL_STATUS_FIELD]: status,
    headers: { ...(part.headers && typeof part.headers === "object" ? part.headers : {}), [ORIGINAL_STATUS_HEADER.toLowerCase()]: String(status) },
    ...(jsonObject ? { body: { ...b, [ORIGINAL_STATUS_FIELD]: status } } : {}),
  };
}

/** The middleware. `applies(req)` decides per request, read when the head is written. */
export function cdnStatusRemap({ env = process.env, applies = null } = {}) {
  const mode = cdnStatusRemapMode(env);
  const decide = applies || deciderFor(mode);
  return function cdnStatusRemapMiddleware(req, res, next) {
    if (mode === "off") return next();
    let verdict = null;
    const on = () => (verdict === null ? (verdict = Boolean(decide(req))) : verdict);
    const isJson = () => JSON_TYPE_RE.test(String(res.getHeader("content-type") || ""));

    const origWriteHead = res.writeHead;
    res.writeHead = function cdnStatusRemapWriteHead(statusCode, ...rest) {
      const status = typeof statusCode === "number" ? statusCode : res.statusCode;
      if (!remapped(status) || res.headersSent || !on()) return origWriteHead.call(this, statusCode, ...rest);
      try { res.setHeader(ORIGINAL_STATUS_HEADER, String(status)); } catch { /* the status still changes */ }
      // A reason phrase given for the old status is not sent with the new one.
      if (typeof rest[0] === "string") rest[0] = STATUS_CODES[WIRE_STATUS];
      if (res.statusMessage && res.statusMessage === STATUS_CODES[status]) res.statusMessage = "";
      res.cdnStatusRemappedFrom = status;
      try {
        return origWriteHead.call(this, WIRE_STATUS, ...rest);
      } finally {
        // The head is on the socket: every reader in this process keeps the status it set.
        res.statusCode = status;
      }
    };

    const origSend = res.send;
    if (typeof origSend === "function") {
      res.send = function cdnStatusRemapSend(body, ...rest) {
        try {
          if (remapped(res.statusCode) && !res.headersSent && on()) {
            if (typeof body === "string" && isJson()) {
              const next = withOriginalStatus(body, res.statusCode);
              if (next !== null) body = next;
            } else if (Buffer.isBuffer(body) && isJson()) {
              const next = withOriginalStatus(body.toString("utf8"), res.statusCode);
              if (next !== null) body = Buffer.from(next, "utf8");
            }
          }
        } catch { /* sent as written */ }
        return origSend.call(this, body, ...rest);
      };
    }

    const origEnd = res.end;
    res.end = function cdnStatusRemapEnd(chunk, ...rest) {
      try {
        if (remapped(res.statusCode) && !res.headersSent && (typeof chunk === "string" || Buffer.isBuffer(chunk))
          && !res.getHeader("content-encoding") && isJson() && on()) {
          const enc = typeof rest[0] === "string" ? rest[0] : "utf8";
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          const next = typeof chunk === "string" && enc !== "utf8" && enc !== "utf-8" ? null : withOriginalStatus(text, res.statusCode);
          if (next !== null) {
            chunk = typeof chunk === "string" ? next : Buffer.from(next, "utf8");
            if (res.hasHeader("content-length")) res.setHeader("Content-Length", String(Buffer.byteLength(next, "utf8")));
            res.removeHeader("ETag");
          }
        }
      } catch { /* sent as written */ }
      return origEnd.call(this, chunk, ...rest);
    };
    next();
  };
}
