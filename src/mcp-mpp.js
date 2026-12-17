// Native MPP on the hosted MCP connector (/mcp) - mppx's MCP wire, our
// settlement authority.
//
// Wire (mppx/dist/mcp/server/Transport.js + mcp/client/McpClient.js):
//   - the client sends a credential in tools/call `_meta["org.paymentauth/
//     credential"]` as the DESERIALIZED {challenge, payload} object;
//   - a server asks for payment with JSON-RPC error -32042 whose `data` is
//     {httpStatus: 402, challenges: [Challenge...], problem?} (the client also
//     accepts a tool RESULT carrying `_meta["org.paymentauth/payment-required"]`);
//   - a paid result carries `_meta["org.paymentauth/receipt"]` = the receipt
//     object (+ challengeId).
//
// Settlement authority is UNCHANGED: the MCP handler never verifies or settles
// anything itself. It replays the call as a LOOPBACK HTTP request to this
// process's own paid route with `Authorization: Payment <credential>` and lets
// the real gates decide - the evm shim + @x402/express for USDC on Base/Celo,
// the tempo gate + Tempo relay for native Tempo - then translates: 402 ->
// -32042 with the fresh challenges from that 402's WWW-Authenticate header
// (and its RFC 9457 body as `problem`); 200 + Payment-Receipt -> result +
// receipt meta; any other status -> an isError text result. Every paywall
// invariant (HMAC challenge binding, replay guard, payer attribution,
// settle-after-handler, Idempotency-Key) therefore applies verbatim, and a
// paid MCP call lands in /api/stats as what it is: a paid call over the MPP
// wire. The buyer's IP rides X-Forwarded-For so per-IP limits see the buyer,
// not 127.0.0.1: read by trust proxy with one hop trusted, and by
// replayClientIpMiddleware (src/trust-proxy.js) with none.
import { Challenge, Credential, Receipt } from "mppx";
import { readCredential } from "./mpp-credential.js";
import { PROGRESS_HEADER } from "./job-progress.js";
import { mcpLoopbackHeaders } from "./mcp-loopback.js";
import { tempoSenderOf } from "./mpp-tempo.js";
import { loopbackFetch } from "./loopback-dispatcher.js";
import { isTextualContentType } from "./answer-content-type.js";

export const MCP_PAYMENT_REQUIRED_CODE = -32042;
// mppx 0.9.1+ ("Fixed MCP payment errors to use the specification-defined
// JSON-RPC codes"): a PRESENTED credential that is refused is -32043, not a
// fresh -32042. Both codes carry the same data shape ({httpStatus, challenges,
// problem}); the 0.9.x client reads challenges from either, an 0.8.x client
// reads only -32042 and so stops re-paying a refused credential on its own -
// which is the spec's intent for a refusal (a tampered credential should not
// be silently retried with money).
export const MCP_PAYMENT_VERIFICATION_FAILED_CODE = -32043;
export const MCP_CREDENTIAL_META = "org.paymentauth/credential";
export const MCP_RECEIPT_META = "org.paymentauth/receipt";
export const MCP_PAYMENT_REQUIRED_META = "org.paymentauth/payment-required";

/** `Authorization: Payment ...` header value from the object the mppx MCP
 *  client puts in _meta. null when absent/unusable (then the call is unpaid). */
export function credentialHeaderFromMeta(meta) {
  const cred = meta && typeof meta === "object" ? meta[MCP_CREDENTIAL_META] : null;
  if (!cred) return null;
  if (typeof cred === "string") return /^payment\s/i.test(cred) ? cred : `Payment ${cred}`;
  if (typeof cred !== "object" || !cred.challenge || !cred.payload) return null;
  try { return Credential.serialize(cred); } catch { return null; }
}

/** Plain challenge objects from a 402's WWW-Authenticate header (mppx codec). */
export function challengesFromHeader(wwwAuth) {
  if (!wwwAuth) return [];
  try {
    return Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": String(wwwAuth) })).map((c) => JSON.parse(JSON.stringify(c)));
  } catch { return []; }
}

/** Receipt object from a Payment-Receipt header (mppx codec); null if unreadable. */
export function receiptFromHeader(h) {
  if (!h) return null;
  try { return JSON.parse(JSON.stringify(Receipt.deserialize(String(h)))); } catch { return null; }
}

/** The x402 settle receipt ({success, transaction, network, payer}) the paid
 *  route's 200 carries beside the MPP receipt (the shim mirrors PAYMENT-RESPONSE
 *  and leaves it in place); null when absent or unreadable. It is the ledger's
 *  proof of a charge, and names the chain and the payer a debt is repaid on. */
export function settleReceiptFromHeader(h) {
  if (typeof h !== "string" || !h) return null;
  try {
    const r = JSON.parse(Buffer.from(h, "base64").toString("utf8"));
    return r && typeof r === "object" && !Array.isArray(r) ? r : null;
  } catch { return null; }
}

/** A Tempo receipt ({method:"tempo", status:"success", reference}) restated
 *  as the proof row the refund ledger demands (receiptProvesCharge): success,
 *  the chain, the transfer hash, and the sender when the credential's own
 *  signature proves one (a push credential or a keychain sender names
 *  nobody; a manual refund reads the payer off the transaction). null for
 *  anything else, so an unreadable receipt still records nothing. */
export function tempoSettleProof(receipt, credentialHeader) {
  if (!receipt || receipt.method !== "tempo" || receipt.status !== "success") return null;
  const tx = String(receipt.reference || "").toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(tx)) return null;
  return { success: true, network: "tempo", transaction: tx, payer: credentialHeader ? tempoSenderOf(credentialHeader) : null };
}

/** What an evm/charge credential signed for (its EIP-3009 value, in the
 *  challenge's token units) and the chain its challenge names; null when
 *  unreadable. The signed value is the quote the task's 402 minted on that
 *  chain (list or per-request quote, premium and floor included), which is
 *  what a lost result is owed at. */
export function credentialSignedUsd(credentialHeader) {
  if (!credentialHeader) return null;
  try {
    const c = readCredential(String(credentialHeader));
    const request = c?.challenge?.request || {};
    const details = request.methodDetails || {};
    const raw = String(c?.payload?.value ?? request.amount ?? "");
    if (!/^[0-9]{1,30}$/.test(raw)) return null;
    const decimals = Number.isInteger(details.decimals) ? details.decimals : 6;
    const usd = Number(BigInt(raw)) / 10 ** decimals;
    if (!Number.isFinite(usd) || usd <= 0) return null;
    const chainId = Number(details.chainId);
    return { usd, caip2: Number.isInteger(chainId) && chainId > 0 ? `eip155:${chainId}` : null, payer: typeof c?.payload?.from === "string" ? c.payload.from : null };
  } catch { return null; }
}

/** challengeId of the credential the client sent (for the receipt meta). */
export function challengeIdFromMeta(meta) {
  const cred = meta && typeof meta === "object" ? meta[MCP_CREDENTIAL_META] : null;
  const id = cred && typeof cred === "object" ? cred.challenge?.id : null;
  return typeof id === "string" ? id : undefined;
}

/** Build the loopback caller. `port`/`host` are this process's own listener;
 *  `fetchImpl` is injectable for tests. */
/** A tool's own answer headers that ride into the MCP result (both paths). */
export const MCP_ANSWER_HEADERS = ["X-Dub-Translation"];

/** The dub's translated text from its X-Dub-Translation header (base64 JSON),
 *  so an app can show what is spoken: { translation, targetLanguage } or null
 *  for a header that does not read. The text is the tool's own (capped at the
 *  dub's character cap); read here, bounded again. */
const DUB_TEXT_MAX_CHARS = 8_000;
export function dubTranslationOf(headerValue) {
  if (typeof headerValue !== "string" || !headerValue || headerValue.length > 64_000) return null;
  try {
    const j = JSON.parse(Buffer.from(headerValue, "base64").toString("utf8"));
    if (!j || typeof j.translation !== "string" || !j.translation) return null;
    return { translation: j.translation.slice(0, DUB_TEXT_MAX_CHARS), targetLanguage: typeof j.targetLanguage === "string" ? j.targetLanguage.slice(0, 35) : null };
  } catch { return null; }
}

// A file name ending for the embedded resource's address, so a client that
// saves it picks a sensible name; unknown types get none.
const RESOURCE_EXTENSIONS = Object.freeze({
  "application/zip": ".zip", "application/x-zip-compressed": ".zip", "application/pdf": ".pdf",
  "application/gzip": ".gz", "application/x-tar": ".tar", "video/mp4": ".mp4", "video/webm": ".webm",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
  "image/bmp": ".bmp", "image/x-icon": ".ico", "image/vnd.microsoft.icon": ".ico", "image/svg+xml": ".svg",
});
/** The image types a host renders as an image block (the types a model
 *  request takes); any other image is an embedded resource. */
export const INLINE_IMAGE_TYPES = Object.freeze(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** The most bytes an image block carries: its base64 stays within 5 MB, the
 *  most one image in a model request may be. A larger image is an embedded
 *  resource, delivered whole. */
export const INLINE_IMAGE_MAX_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);
const extensionOf = (mimeType) => RESOURCE_EXTENSIONS[mimeType] || "";

/** The MCP result for a binary tool answer, on the direct and the paid
 *  loopback path alike: a png, jpeg, gif or webp image within
 *  INLINE_IMAGE_MAX_BYTES is an image block, audio bytes an audio block, and
 *  anything else (another image type, a larger image, a zip, a video, a PDF,
 *  octet-stream) an
 *  embedded resource whose `blob` is the base64 of the bytes, with its own
 *  mimeType, so a client never reads a zip as a picture. A named answer
 *  header is kept in structuredContent. A dub's translation is also a text
 *  block after the audio and the `translation` field beside `headers`, so
 *  the app can show the words. `headers` is a plain object or a fetch Headers. */
export function mcpBinaryResult({ slug, bytes, contentType, headers }) {
  const mimeType = String(contentType || "").split(";")[0].trim().toLowerCase() || "application/octet-stream";
  const size = Buffer.byteLength(Buffer.from(bytes));
  const kind = /^audio\//.test(mimeType) ? "audio" : INLINE_IMAGE_TYPES.includes(mimeType) && size <= INLINE_IMAGE_MAX_BYTES ? "image" : "resource";
  const data = Buffer.from(bytes).toString("base64");
  const block = kind === "resource"
    ? { type: "resource", resource: { uri: `agent402://answer/${encodeURIComponent(String(slug || "tool"))}${extensionOf(mimeType)}`, mimeType, blob: data } }
    : { type: kind, data, mimeType };
  const read = (name) => {
    if (!headers) return null;
    if (typeof headers.get === "function") return headers.get(name);
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? headers[key] : null;
  };
  const kept = {};
  for (const name of MCP_ANSWER_HEADERS) { const v = read(name); if (v) kept[name] = String(v); }
  const dub = kept["X-Dub-Translation"] ? dubTranslationOf(kept["X-Dub-Translation"]) : null;
  return {
    content: [
      block,
      ...(dub ? [{ type: "text", text: `Translation${dub.targetLanguage ? ` (${dub.targetLanguage})` : ""}: ${dub.translation}` }] : []),
    ],
    structuredContent: { slug, result: { contentType: mimeType, encoding: "base64", size, note: `Binary payload is in the ${kind} content block`, ...(Object.keys(kept).length ? { headers: kept } : {}), ...(dub ? { translation: dub.translation } : {}) } },
  };
}

export function createMcpMppLoopback({ port, host = "127.0.0.1", fetchImpl = loopbackFetch, timeoutMs = 60_000 } = {}) {
  if (!port) throw new Error("createMcpMppLoopback: port is required");
  // `port` may be a function: the listener's bound port, read per call (a
  // boot on PORT=0 learns it only once it listens).
  const baseOf = () => `http://${host}:${typeof port === "function" ? port() : port}`;
  // `timeoutMs` may be overridden PER CALL: a task-shaped composite run outlives
  // the default 60s bound (30s to 4 min), and the loopback is the paid request,
  // so cutting it short would abort work the buyer is waiting for.
  return async function payCall({ def, params, credentialHeader, paymentSignature, ip, signal, idempotencyKey, timeoutMs: callTimeoutMs, heartbeatToken, progressKey, callId = null, runKey = null, grantHandle = null } = {}) {
    const [method, path] = String(def.route || "POST /").split(" ");
    const m = (method || "POST").toUpperCase();
    let url = baseOf() + path;
    // The connector's marker, with this process's secret (src/mcp-loopback.js):
    // the route reads it as our own replay only with the secret on a local socket.
    // A paid replay also names its call (`callId`, openLoopbackCall), so a
    // settled answer the connector stopped waiting for is booked as owed. A
    // task run names its key (`runKey`), which the route books on its sale.
    // The moment this replay stops being waited for (effectiveTimeout from
    // now) rides beside the marker: the route ends its run's window by it
    // (src/mcp-loopback.js MCP_DEADLINE_HEADER), so a run the connector would
    // drop ends uncharged instead of settling an answer nobody receives.
    const effectiveTimeout = Number(callTimeoutMs) > 0 ? Number(callTimeoutMs) : timeoutMs;
    const deadlineAtMs = Date.now() + Math.floor(effectiveTimeout);
    const headers = { Accept: "application/json, */*", "X-Forwarded-For": String(ip || "127.0.0.1"), ...mcpLoopbackHeaders({ callId, runKey, grantHandle, deadlineAtMs }) };
    // Our own signed probe marker, forwarded verbatim from the MCP request so a
    // synthetic check over the connector is booked as internal, exactly as it
    // is on a direct HTTP call. The paid route verifies it (isSyntheticRequest);
    // forwarding grants nothing a caller could not already send directly.
    if (typeof heartbeatToken === "string" && heartbeatToken && heartbeatToken.length <= 64) headers["X-Heartbeat-Token"] = heartbeatToken;
    if (credentialHeader) headers.Authorization = credentialHeader;
    // An x402 payment the connector read from _meta["x402/payment"] and
    // re-encoded (src/mcp-x402.js paymentSignatureHeader): the header
    // @x402/express reads, so the route's own paywall verifies and settles it.
    if (typeof paymentSignature === "string" && paymentSignature) headers["PAYMENT-SIGNATURE"] = paymentSignature;
    if (idempotencyKey) headers["Idempotency-Key"] = String(idempotencyKey);
    // An MCP task's progress key (src/job-progress.js): this process's own
    // in-memory sink for the task, never a value a buyer sent.
    if (typeof progressKey === "string" && progressKey) headers[PROGRESS_HEADER] = progressKey;
    let body;
    if (m === "GET" || m === "HEAD") {
      const qp = new URLSearchParams();
      for (const [k, v] of Object.entries(params || {})) { if (v == null) continue; qp.set(k, typeof v === "object" ? JSON.stringify(v) : String(v)); }
      const qs = qp.toString();
      if (qs) url += (url.includes("?") ? "&" : "?") + qs;
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(params || {});
    }
    const signals = [AbortSignal.timeout(Math.max(1, deadlineAtMs - Date.now()))];
    if (signal) signals.push(signal);
    const res = await fetchImpl(url, { method: m, headers, body, signal: AbortSignal.any(signals), redirect: "manual" });
    const contentType = res.headers.get("content-type") || "";
    const out = { status: res.status, headers: res.headers, contentType, json: undefined, text: undefined, bytes: undefined };
    if (/application\/(problem\+)?json/i.test(contentType)) {
      const t = await res.text();
      try { out.json = JSON.parse(t); } catch { out.text = t; }
    } else if (!isTextualContentType(contentType)) {
      // Any answer that is not text (an image, audio, video, a zip, a PDF,
      // octet-stream) is read as bytes: decoding a zip as UTF-8 garbles it.
      out.bytes = Buffer.from(await res.arrayBuffer());
    } else {
      out.text = await res.text();
    }
    return out;
  };
}
