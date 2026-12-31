// The A2A (Agent2Agent protocol) 1.0 endpoint, POST /a2a: one JSON-RPC
// transport over the same catalog, limits and payment path as the hosted MCP
// connector (src/mcp-http.js). Served only while A2A_ENDPOINT=on
// (src/a2a-switch.js); otherwise the address is the ordinary 404.
//
// What it does, all of it without a language model:
//   - a text message is a tool search (src/find.js): the answer is a Message
//     with the matching tools, their price, input schema and a call to send.
//     Nothing is stored;
//   - a data part { "tool": <slug>, "input": {...} } runs that tool: the answer
//     is a Task whose artifact is the tool's result.
//
// Money. This module takes none itself. A priced call is replayed to the
// tool's own HTTP route over the loopback the MCP connector uses
// (src/mcp-mpp.js), so that route's gates quote, screen, verify, run, settle
// only a good answer, book the sale and any refund, and refuse a replay. Two
// ways to pay ride on it: a prepaid credits key in the request's Authorization
// header, and an x402 payment in the message's metadata (the published x402
// extension for A2A). A call that carries neither gets the route's own quote
// as a task waiting for input, with the ordinary HTTP request beside it.
//
// Everything in a message is untrusted data: a tool name is looked up, an input
// goes to the tool's own validation, and text is only ever a search query.
import { A2A_PATH, A2A_VERSION, A2A_X402_EXTENSION, A2A_TASK_MINUTES, A2A_KEPT_ANSWER_MB, a2aEnabled } from "./a2a-switch.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createA2aStore, newContextId, newTaskId, listableContext, StoreBusy, WAITING, WORKING } from "./a2a-store.js";
import { CONNECTOR_LIMITERS, connectorLimitKey, connectorCutoffText, mcpAnswerText, paymentRefused, paymentInUseText, withSignedReceipt, MCP_SIGNED_RECEIPT_META, MCP_RECEIPT_URL_META } from "./mcp-http.js";
import { MAX_CALLS_PER_BURST, MAX_CALLS_PER_WINDOW } from "./rate-limit.js";
import { X402_PAYMENT_META, SETTLEMENT_PENDING_META, readPaymentFromMeta, paymentSignatureHeader, paymentRequiredFromHeader, settleResponseFromHeader, isSettlementUndecided, buildSettlementPendingResult, buildSettlementUnprovenResult, buildPaidRouteFailedResult } from "./mcp-x402.js";
import { PAID_LOOPBACK_TIMEOUT_MS, isLongConnectorCall } from "./mcp-paid-wait.js";
import { openLoopbackCall, closeLoopbackCall, cutLoopbackCall, loopbackCallAccepted, noteDelivered, onceCallerDone } from "./mcp-loopback.js";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { withoutPaymentRequired } from "./payment-required-body.js";
import { FLAGSHIP_MCP_NAMES } from "./mcp-flagship.js";
import { findTools, closeNames } from "./find.js";
import { BOARD_POST_TOOL, BOARD_MINE_TOOL, BOARD_DATA_LEAD } from "./request-board-mcp.js";
import { BOARD_TOKEN_HEADER } from "./request-board-switch.js";
import { searchSummary } from "./search-summary.js";
import { retiredEntryForSlug } from "./retired-tools.js";
import { isIdentityBoundRoute } from "./payments.js";
import { paysThirdParty } from "./third-party-routes.js";
import { hasLastingEffect } from "./hangup-forgiveness.js";
import { IDEM_TTL_MS } from "./idempotency-store.js";
import { creditsSalesEnabled, creditsPayShort } from "./credits-sales.js";
import { creditsUrlFrom } from "./sale-source.js";
import { inputDepthRefusal } from "./handler-input.js";
import { applyInputAliases, applyShapeAliases, shapeRefusal } from "./input-aliases.js";
import { overlongUrlRefusal } from "./url-input-cap.js";
import { runAsRouteCall } from "./not-charged.js";
import { runAsCallerOf } from "./dispatch-caller.js";
import { attributionOf, notCallersInput, faultAdvice, toolErrorFields } from "./tool-error-fields.js";
import { noteConnectorAnswer } from "./blocking-domains.js";
import { boundAnswer, withAnswerBound } from "./mcp-answer-bound.js";
import { withSellerProvidedNote } from "./listing-text.js";
import { browserCrossSite, OWN_ORIGIN_ONLY_ERROR } from "./own-origin-only.js";
import { responseOn } from "./response-events.js";
import { quotedCallerText } from "./hidden-chars.js";
import { waitInWords } from "./wait-words.js";
import { creditsKeyDigest, paidMarks } from "./a2a-credits-key.js";
import { canonicalJson } from "./body-digest.js";
import { secretEqual } from "./secret-equal.js";
import { A2A_SALE_PATH } from "./sale-path.js";

const JSON_MIME = "application/json";
const TEXT_MIME = "text/plain";
const COMPLETED = "TASK_STATE_COMPLETED", FAILED = "TASK_STATE_FAILED", CANCELED = "TASK_STATE_CANCELED", REJECTED = "TASK_STATE_REJECTED";
/** By number, as the protocol's TaskState numbers them. */
const TASK_STATES = ["TASK_STATE_UNSPECIFIED", "TASK_STATE_SUBMITTED", WORKING, COMPLETED, FAILED, CANCELED, WAITING, REJECTED, "TASK_STATE_AUTH_REQUIRED"];
const MAX_PARTS = 20;
const RESEND_ID_CHARS_MIN = 16;
const ID_CHARS_MAX = 200;
const SEARCH_ROWS = 5;
const LIST_MAX = 100;
// A result read back is up to the kept size: this many bytes of reads at once.
const READ_BYTES = A2A_KEPT_ANSWER_MB * 1024 * 1024;
const READS_MAX_BYTES = 128 * 1024 * 1024; // results going out at once
const LARGE_READ_BYTES = 1024 * 1024;
const LARGE_READS_MAX_BYTES = 96 * 1024 * 1024; // of those, what results over LARGE_READ_BYTES may take: the rest is for ordinary ones
const LOADS_MAX = 16; // results being fetched from the store, whose size is not known yet
const READS_PER_CALLER = 4;
const READ_MAX_MS = 120_000; // the longest one read may take, however slowly its caller takes it
const MAX_CONCURRENT = Number(process.env.AGENT402_MCP_MAX_CONCURRENT) || 64;
const MAX_PAYING = MAX_CONCURRENT * 8;
/** A run still marked working this long after it began has no process left. */
const RUN_BOUND_MS = PAID_LOOPBACK_TIMEOUT_MS + 60_000;

const PAY_STATUS = "x402.payment.status", PAY_REQUIRED = "x402.payment.required", PAY_PAYLOAD = "x402.payment.payload", PAY_RECEIPTS = "x402.payment.receipts", PAY_ERROR = "x402.payment.error";

const CORS = Object.freeze([
  ["Access-Control-Allow-Origin", "*"],
  ["Access-Control-Allow-Methods", "POST, OPTIONS"],
  ["Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, A2A-Version, A2A-Extensions, X-A2A-Extensions, Idempotency-Key"],
  ["Access-Control-Expose-Headers", "A2A-Version, A2A-Extensions, Retry-After"],
]);
export function setA2aCors(res) { for (const [k, v] of CORS) res.setHeader(k, v); }

// ---- Errors --------------------------------------------------------------------
class RpcError extends Error {
  constructor(code, message, { data = null, http = 200, retryAfter = null } = {}) { super(message); this.code = code; this.data = data; this.http = http; this.retryAfter = retryAfter; }
}
const info = (reason, metadata = {}) => [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "a2a-protocol.org", metadata }];
const a2aError = (code, reason, message, metadata) => new RpcError(code, message, { data: info(reason, metadata) });
const badParams = (fields) => new RpcError(-32602, `Invalid parameters: ${fields.map(([f, d]) => `${f} ${d}`).join("; ")}`.slice(0, 1200), {
  data: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: fields.map(([field, description]) => ({ field, description })) }],
});
/** The void of a debt booked while the database refused the task (runPriced). */
const READ_AFTER_NOTE = "the finished task was read by its buyer after all";
const OWED_READS_MAX = 5_000;
const LATE_WRITE_NOTE = "the task with its answer was written after all";
const notFound = () => a2aError(-32001, "TASK_NOT_FOUND", `Task not found. A task is kept for ${A2A_TASK_MINUTES} minutes, and is read with the exact id it was answered with${creditsSalesEnabled() ? " (and, when a credits key paid for it, that same key)" : ""}.`);
const unsupported = (message) => a2aError(-32004, "UNSUPPORTED_OPERATION", message);
const badContent = (message) => a2aError(-32005, "CONTENT_TYPE_NOT_SUPPORTED", message);
const errorBody = (id, e) => ({ jsonrpc: "2.0", id, error: { code: e.code, message: e.message, ...(e.data ? { data: e.data } : {}) } });

/** The JSON-RPC answer for a body the parser refused before this module ran. */
export function a2aBodyRefusal(status) {
  return status === 413
    ? errorBody(null, new RpcError(-32600, "The request body is over the 100 KB limit of this endpoint. Nothing was run or charged. A tool that takes more is called at its HTTP route."))
    : errorBody(null, new RpcError(-32700, "Parse error: the body is not valid JSON, sent uncompressed or gzipped as application/json."));
}

// ---- Reading a message -----------------------------------------------------------
const CLAIMED = /not charged|nothing was charged/i;
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (o, k) => Object.hasOwn(o, k) && o[k] !== undefined && o[k] !== null;
const isId = (v) => typeof v === "string" && v.length > 0 && v.length <= ID_CHARS_MAX;
const bareMime = (v) => String(v || "").split(";")[0].trim().toLowerCase();

/** A call written as a JSON object: { tool, input }, or null when it is no call. */
function callIn(value) {
  if (!isObj(value)) return null;
  const name = has(value, "tool") ? value.tool : has(value, "slug") ? value.slug : undefined;
  if (typeof name !== "string" || !name.trim()) return null;
  const given = has(value, "input") ? value.input : has(value, "params") ? value.params : undefined;
  return { tool: name.trim().slice(0, 200), input: given ?? {}, given: given !== undefined };
}
const CALL_SHAPE = '{"tool": "<slug>", "input": {...}}';

/** What a message asks for: { kind: "call", tool, input } or { kind: "search", query }. */
/** The data part that pays a waiting task from a credits key. */
const CONFIRM = '{"pay": true}';
const isConfirm = (p) => isObj(p) && isObj(p.data) && p.data.pay === true && Object.keys(p.data).length === 1;
/** A message that orders its task's payment in so many words: that part, or the
 *  whole call (tool and input) as a data part, as a first message orders one. */
const ordersPayment = (message) => message.parts.some((p) => isConfirm(p) || (isObj(p) && callIn(p.data)?.given === true));
function askOf(message) {
  const bad = [], texts = [], calls = [];
  message.parts.forEach((p, i) => {
    const at = `message.parts[${i}]`;
    if (!isObj(p)) return bad.push([at, "must be an object"]);
    const kinds = ["text", "raw", "url", "data"].filter((k) => Object.hasOwn(p, k) && p[k] !== undefined);
    if (kinds.length !== 1) return bad.push([at, "must have exactly one of text, raw, url or data"]);
    if (has(p, "metadata") && !isObj(p.metadata)) return bad.push([`${at}.metadata`, "must be an object"]);
    const mime = has(p, "mediaType") ? bareMime(p.mediaType) : "";
    if (kinds[0] === "raw" || kinds[0] === "url") throw badContent(`This agent reads text parts and JSON data parts, not a ${kinds[0]} part. Give a tool its file as an address or base64 in the call's input, where that tool's input schema takes one.`);
    if (kinds[0] === "text") {
      if (typeof p.text !== "string") return bad.push([`${at}.text`, "must be a string"]);
      if (mime && !mime.startsWith("text/") && mime !== JSON_MIME) throw badContent(`A text part of type ${quotedCallerText(mime, 60)} is not read here; send text/plain or application/json.`);
      texts.push(p.text);
      const s = p.text.trim();
      if (s.startsWith("{") && s.endsWith("}")) { try { const c = callIn(JSON.parse(s)); if (c) calls.push([at, c]); } catch { /* ordinary text */ } }
      return undefined;
    }
    if (mime && mime !== JSON_MIME) throw badContent(`A data part of type ${quotedCallerText(mime, 60)} is not read here; send application/json.`);
    const c = callIn(p.data);
    if (!c) return bad.push([`${at}.data`, `must be ${CALL_SHAPE}; to search for a tool, send what you need as a text part`]);
    calls.push([at, c]);
    return undefined;
  });
  if (calls.length > 1) bad.push(["message.parts", "name one tool a message; send one message for each call"]);
  if (calls.length === 1 && !isObj(calls[0][1].input)) bad.push([`${calls[0][0]}.data.input`, "must be an object: the tool's input fields"]);
  if (bad.length) throw badParams(bad.slice(0, 20));
  if (calls.length) return { kind: "call", ...calls[0][1] };
  const query = texts.join("\n").trim();
  if (!query) throw badParams([["message.parts", `are empty: say what you need as text, or call a tool with a data part ${CALL_SHAPE}`]]);
  return { kind: "search", query };
}

/** The checked parts of a SendMessage request. Throws RpcError. */
function readSend(params) {
  if (!isObj(params)) throw badParams([["params", "must be an object with a message"]]);
  const m = params.message;
  if (!isObj(m)) throw badParams([["message", "is required"]]);
  const bad = [];
  if (!isId(m.messageId)) bad.push(["message.messageId", `is required: a string of 1 to ${ID_CHARS_MAX} characters`]);
  if (m.role !== "ROLE_USER" && m.role !== 1) bad.push(["message.role", "must be ROLE_USER"]);
  if (!Array.isArray(m.parts) || !m.parts.length || m.parts.length > MAX_PARTS) bad.push(["message.parts", `must hold 1 to ${MAX_PARTS} parts`]);
  for (const k of ["taskId", "contextId"]) if (has(m, k) && m[k] !== "" && !isId(m[k])) bad.push([`message.${k}`, `must be a string of at most ${ID_CHARS_MAX} characters`]);
  if (has(m, "metadata") && !isObj(m.metadata)) bad.push(["message.metadata", "must be an object"]);
  const c = has(params, "configuration") ? params.configuration : {};
  if (!isObj(c)) bad.push(["configuration", "must be an object"]);
  else {
    if (has(c, "acceptedOutputModes") && !(Array.isArray(c.acceptedOutputModes) && c.acceptedOutputModes.length <= 50 && c.acceptedOutputModes.every((x) => typeof x === "string"))) bad.push(["configuration.acceptedOutputModes", "must be a list of media types"]);
    if (has(c, "historyLength") && !(Number.isInteger(c.historyLength) && c.historyLength >= 0)) bad.push(["configuration.historyLength", "must be a whole number, 0 or more"]);
    if (has(c, "returnImmediately") && typeof c.returnImmediately !== "boolean") bad.push(["configuration.returnImmediately", "must be true or false"]);
  }
  if (bad.length) throw badParams(bad);
  if (has(c, "taskPushNotificationConfig")) throw noPush();
  return { message: m, taskId: m.taskId || null, contextId: m.contextId || null, meta: isObj(m.metadata) ? m.metadata : {}, modes: outputModes(c.acceptedOutputModes), background: c.returnImmediately === true };
}
const noPush = () => a2aError(-32003, "PUSH_NOTIFICATION_NOT_SUPPORTED", "This agent sends no push notifications. Send the message and wait for the answer, or set configuration.returnImmediately and read the task with GetTask.");

/** How a JSON answer is written for this caller: as data, or as text. */
function outputModes(list) {
  const modes = (Array.isArray(list) ? list : []).map(bareMime).filter(Boolean);
  if (!modes.length || modes.some((m) => m === "*/*" || m === JSON_MIME || m === "application/*")) return { json: true, text: true, other: true };
  const text = modes.some((m) => m === TEXT_MIME || m === "text/*");
  return { json: false, text, other: !text };
}
const jsonPart = (value, modes) => (modes?.json === false ? { text: JSON.stringify(value), mediaType: TEXT_MIME } : { data: value, mediaType: JSON_MIME });

const VERIFY_CODES = [[/insufficient|balance|funds/i, "INSUFFICIENT_FUNDS"], [/nonce|already used|replay|duplicate/i, "DUPLICATE_NONCE"], [/expired|valid_?before|validity|too early|valid_?after/i, "EXPIRED_PAYMENT"], [/network|chain/i, "NETWORK_MISMATCH"], [/amount|value|underpa/i, "INVALID_AMOUNT"], [/signature|signer/i, "INVALID_SIGNATURE"]];
const verifyCode = (why) => VERIFY_CODES.find(([re]) => re.test(String(why || "")))?.[1] || "INVALID_PAYMENT";

/**
 * Mounts POST /a2a. `loopback`: createMcpMppLoopback's payCall (src/mcp-mpp.js).
 * `isFree(def)`: the tools MCP runs with no payment. `freeMode`: a server with
 * no paywall, where every route answers without one. `sharedBodies`:
 * sharedTaskBodies (src/a2a-store.js) when a database is shared by replicas.
 */
export function mountA2a(app, catalog, { baseUrl, isFree, loopback, freeMode = false, onServed = () => {}, onPaidCutoff = () => {}, isOwnTraffic = () => false, onSearch = () => {}, requestBoard = null, sharedBodies = null, store = createA2aStore({ shared: sharedBodies }), readStallMs = 15_000 }) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const ORIGIN = (() => { try { return new URL(base).origin; } catch { return ""; } })();
  const byName = new Map();
  for (const def of Object.values(catalog)) if (def?.slug && def.route && !byName.has(def.slug)) byName.set(def.slug, def);
  for (const [slug, name] of Object.entries(FLAGSHIP_MCP_NAMES)) if (byName.has(slug) && !byName.has(name)) byName.set(name, byName.get(slug));
  const freeSlugs = new Set([...byName.values()].filter((d) => isFree(d)).map((d) => d.slug));
  const takesCredits = (def) => !(def.identityBound || isIdentityBoundRoute(def) || paysThirdParty(def));
  const creditsPay = (def) => creditsSalesEnabled() && takesCredits(def);
  const priceOf = (def) => String(def.price || "");
  /** Whether the route answers one wallet payment sent again with the answer it
   *  kept (implicitReplayAllowed, src/idempotency.js): never one payer's own
   *  data, nor a call whose effect outlives the answer. */
  const keepsAnswer = (def) => !(isIdentityBoundRoute(def) || hasLastingEffect(def.slug));
  const NO_KEPT_ANSWER = "This tool keeps no answer for the same payment sent again in a new message, unless both messages carry the same Idempotency-Key header.";
  const READ_TASK = ` Read the task that was paid with GetTask, for ${A2A_TASK_MINUTES} minutes.`;

  // ---- What is in flight --------------------------------------------------------
  let inFlight = 0, payingInFlight = 0, readBytes = 0, largeReadBytes = 0, loads = 0;
  const reading = new Map(); // caller -> results being read
  const unproven = new Map(); // limiter key -> calls carrying a payment no gate has taken yet
  const bump = (key, by) => { const n = (unproven.get(key) || 0) + by; if (n > 0) unproven.set(key, n); else unproven.delete(key); };
  const busy = (message, retryAfter = 5) => new RpcError(-32000, message, { http: 503, retryAfter });
  const limited = (message, retryAfter) => new RpcError(-32000, message, { http: 429, retryAfter });

  /** Counts one request the way the MCP connector does (its own buckets, so an
   *  address has one budget across both): a call that carries a payment is
   *  counted only when no gate takes it. Answers the slot to release. */
  function admitRequest(limitKey, paying) {
    if (!paying) {
      const r = CONNECTOR_LIMITERS.request.check(limitKey);
      if (r.limited) throw limited(`Too many requests from this address; the limit resets in ${waitInWords(r.retryAfterSeconds)}.`, r.retryAfterSeconds);
      if (inFlight >= MAX_CONCURRENT) throw busy("This endpoint is at capacity. Nothing was run or charged; retry shortly.");
      inFlight++;
      return { took() {}, end() { inFlight--; } };
    }
    const r = CONNECTOR_LIMITERS.refusedPayment.peek(limitKey);
    if (r.limited) throw limited(`Too many calls from this address whose payment was refused; the limit resets in ${waitInWords(r.retryAfterSeconds)}. A call whose payment is taken is not counted.`, r.retryAfterSeconds);
    if (payingInFlight >= MAX_PAYING || (unproven.get(limitKey) || 0) + 1 > r.remaining) throw busy("Many calls that carry a payment are in progress from this address right now. Nothing was refused or charged; send this one again shortly.");
    payingInFlight++; bump(limitKey, 1);
    let proven = false;
    const took = () => { if (!proven) { proven = true; bump(limitKey, -1); } };
    return { took, end() { payingInFlight--; if (!proven) { took(); CONNECTOR_LIMITERS.refusedPayment.check(limitKey); } } };
  }

  // ---- Words --------------------------------------------------------------------
  const wires = () => !freeMode;
  /** A tool's HTTP route, without an input. */
  const routeOf = (def) => { const [method, path] = String(def.route).split(" "); return { method, url: `${base}${path}`, ...(method === "GET" ? {} : { headers: { "Content-Type": JSON_MIME } }) }; };
  function httpRequestOf(def, input) {
    const [method, path] = String(def.route).split(" ");
    if (method === "GET") {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(input || {})) if (v != null) qs.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      const q = qs.toString();
      return { method, url: `${base}${path}${q ? `?${q}` : ""}` };
    }
    return { method, url: `${base}${path}`, headers: { "Content-Type": JSON_MIME }, body: input || {} };
  }
  /** How a priced tool is paid here, a card first and a wallet as one more way. */
  function howToPay(def, { here = true, key = false } = {}) {
    const ways = [];
    // A key bought before sales stopped still pays.
    if (key && takesCredits(def)) ways.push(`From your credits key: send the data part ${CONFIRM} in a message with this taskId and the same Authorization header.`);
    else if (creditsPay(def)) ways.push(`By ${creditsPayShort()}, with no wallet: a person buys a prepaid credits key at ${creditsUrlFrom(base, null)}; send it as the header Authorization: Bearer a402_<key>, with this call in a new message, or with the data part ${CONFIRM} in a message with this taskId.`);
    if (here) ways.push(`${ways.length ? "Or from a wallet" : "From a wallet"}, inside this task: sign one of the x402 offers and send it in a message with this taskId (the x402 extension; ask for it with the header A2A-Extensions: ${A2A_X402_EXTENSION}).`);
    ways.push(`Or make the ordinary HTTP request in the data part, which answers HTTP 402 with every way to pay.`, "To decline, call CancelTask.");
    return ways.join(" ");
  }

  // ---- Shapes on the wire ---------------------------------------------------------
  const stamp = (ms) => new Date(ms).toISOString();
  function statusMessage(rec, parts, metadata = null, extensions = null) {
    return { messageId: `${rec.id.slice(32)}-${rec.state.toLowerCase().replace("task_state_", "")}`, contextId: rec.contextId, taskId: rec.id, role: "ROLE_AGENT", parts, ...(metadata ? { metadata } : {}), ...(extensions ? { extensions } : {}) };
  }
  /** What a paid call that ended with no answer here says of the money: its
   *  charge, if one was taken, is booked as owed (cutLoopbackCall). */
  const cutWords = (def, pay, error) => {
    const text = connectorCutoffText({ label: `Agent402 (${def.slug})`, seconds: Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000), paid: Boolean(pay.payment || pay.creditsKey), route: def.route, error });
    // A credits debit has no settlement transaction to look up.
    if (pay.creditsKey) return text.replace(/Check any payment by its settlement transaction.*?our refund transaction\./, "Your credits balance shows whether it was taken.");
    // One signed payment settles once, and brings the kept answer (src/idempotency.js).
    return text.replace("Do not retry blindly: a retry is a new paid call.", keepsAnswer(def)
      ? `To ask for the answer again, send this call in a new message with this same payment within ${Math.round(IDEM_TTL_MS / 60_000)} minutes: one payment is taken once at most, and it brings the answer if one was kept. A newly signed payment is a new paid call.`
      : `${NO_KEPT_ANSWER} A newly signed payment is a new paid call.`);
  };
  /** A record as the Task a caller is answered with. */
  function taskOf(rec, { artifacts = true } = {}) {
    // A run whose outcome was never written (its process ended, or the database
    // did not take it): said, never left as working. Nothing here knows of a
    // debt either, so none is promised.
    if (rec.state === WORKING && Date.now() - rec.at > RUN_BOUND_MS) {
      rec = { ...rec, state: FAILED };
      rec.message = statusMessage(rec, [{ text: rec.presented === true
        ? `Agent402 (${rec.tool}): the outcome of this run was not written. The call may still have completed and been charged. Read this task again, and check ${rec.keyDigest ? "your credits balance" : "the paying wallet"} before paying for this call again.`
        : connectorCutoffText({ label: `Agent402 (${rec.tool})`, seconds: Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000), paid: false, route: byName.get(rec.tool)?.route }) }]);
    }
    return {
      id: rec.id, contextId: rec.contextId,
      status: { state: rec.state, ...(rec.message ? { message: rec.message } : {}), timestamp: stamp(rec.at) },
      ...(artifacts && rec.artifacts?.length ? { artifacts: rec.artifacts } : {}),
      metadata: { tool: rec.tool, expiresAt: stamp(rec.expiresAt), ...(rec.notKept ? { resultNotKept: true } : {}) },
    };
  }

  // ---- The request board (src/request-board-routes.js) ----------------------------
  // The same two tools the hosted MCP connector lists, called the way any tool
  // is called here: a data part {"tool": "board.post", "input": {...}} or
  // {"tool": "board.mine", "input": {"boardToken": ...}}. Offered only while the
  // server hands this mount a board (REQUEST_BOARD=on). Free, so the answer is
  // a Message, never a Task, and nothing is paid. What comes back holds a
  // text a stranger wrote and sellers' addresses: it is data, under the line that says so.
  const boardOf = () => { try { return typeof requestBoard === "function" ? requestBoard() || null : null; } catch { return null; } };
  const isBoardTool = (name) => name === BOARD_POST_TOOL || name === BOARD_MINE_TOOL;
  async function boardAnswer(board, ask, modes, contextId, ctx) {
    let out, failed = false, refused = false;
    try { out = ask.tool === BOARD_POST_TOOL ? await board.post(ask.input, { ip: ctx.ip, headers: ctx.headers }) : await board.mine(ask.input, { ip: ctx.ip, headers: ctx.headers }); } catch (e) {
      failed = true;
      // A refusal (4xx) wrote nothing. A failure of ours may have saved the request before it failed, so it does not say otherwise.
      refused = Number(e?.statusCode) >= 400 && Number(e.statusCode) < 500;
      out = { error: refused ? mcpAnswerText(e) : "The request board cannot be reached right now. Try again shortly.", charged: false };
    }
    const text = failed ? `${ask.tool}: ${out.error} ${refused ? "Nothing was posted or charged." : "If you were posting, check board.mine before you try again."}` : `${BOARD_DATA_LEAD}\n${JSON.stringify(out)}`;
    return { message: { messageId: newContextId(), contextId, role: "ROLE_AGENT", parts: modes.json || !modes.text ? [{ text: failed ? text : BOARD_DATA_LEAD }, { data: out }] : [{ text }] } };
  }

  // ---- Search ---------------------------------------------------------------------
  function search(query, modes, contextId, boardField = null) {
    if (!modes.json && !modes.text) throw badContent("A tool search answers text/plain and application/json; acceptedOutputModes names neither.");
    const r = findTools(catalog, query, { k: SEARCH_ROWS, baseUrl: base, powSlugs: freeSlugs });
    const weak = !r.count || r.rarestTermCovered === false;
    const rows = r.results.map((t) => {
      const def = byName.get(t.slug);
      const free = freeSlugs.has(t.slug);
      const long = Boolean(def) && !freeMode && isLongConnectorCall(def);
      return {
        tool: t.slug, name: t.name, description: searchSummary(t.description), price: t.price, freeHere: freeMode || free,
        ...(t.fromUsd != null ? { fromUsd: t.fromUsd } : {}),
        ...(freeMode || free ? {} : { payWith: [...(def && creditsPay(def) ? ["credits key"] : []), ...(def?.creditsOnly === true ? [] : ["x402"])] }),
        ...(long ? { runsHere: false } : {}),
        inputSchema: t.inputSchema, required: t.required,
        call: { tool: t.slug, input: t.example || {} },
        http: def ? httpRequestOf(def, t.example) : undefined, docs: t.docs,
      };
    });
    const line = (t) => `- ${t.tool} (${t.name}): ${t.freeHere ? "free here, with a rate limit" : `${t.price} per call`}. ${t.description}`;
    const text = rows.length
      ? `${weak ? "No tool matches that closely. The nearest ones, which may not do it:" : "Tools that match:"}\n${rows.map(line).join("\n")}\n\nTo run one, send a message with a data part ${CALL_SHAPE}. Each tool's input schema and an example call are in the data part.${rows.some((t) => !t.freeHere) ? ` A priced tool answers with its price and how to pay before anything runs${creditsSalesEnabled() ? "; a prepaid credits key bought by card pays with one header" : ""}.` : ""}`
      : `No tool here matches that. Say the task in a few plain words (for example "convert csv to json"), or see ${base}/tools.`;
    try { onSearch(); } catch { /* a count never breaks an answer */ }
    return { message: { messageId: newContextId(), contextId, role: "ROLE_AGENT", parts: modes.json ? [{ text }, { data: { query: r.query, weakMatches: weak, tools: rows, ...(boardField || {}) } }] : [{ text }] } };
  }

  // ---- Running a tool --------------------------------------------------------------
  const outcome = (state, text, { data = null, artifacts = null, metadata = null, extensions = null, charged = false, balance = null } = {}) => ({ state, parts: [...(text ? [{ text }] : []), ...(data ? [{ data }] : [])], artifacts, metadata, extensions, charged, balance });
  const artifactOf = (def, parts) => [{ artifactId: "result", name: def.slug, description: `The answer of ${def.name || def.slug}`, parts }];
  function binaryPart(def, bytes, contentType) {
    return { raw: Buffer.from(bytes).toString("base64"), mediaType: bareMime(contentType) || "application/octet-stream", filename: def.slug };
  }

  /** What a caller whose input was wrong needs to send a right one. */
  const inputHelp = (def) => ({ inputSchema: def.discovery?.inputSchema || {}, example: { tool: def.slug, input: def.discovery?.input || {} } });
  /** The required fields a call left out, by the names the tool's own route
   *  takes for them (src/input-aliases.js); [] when the route would decide otherwise. */
  function missingFields(def, input) {
    const given = { ...input };
    applyInputAliases(given, def); applyShapeAliases(given, def);
    if (shapeRefusal(given, def)) return []; // the route refuses it in better words
    const required = def.discovery?.inputSchema?.required;
    return (Array.isArray(required) ? required : []).filter((k) => typeof k === "string" && (given[k] === undefined || given[k] === null));
  }
  /** A free tool, run in this process exactly as the MCP connector runs one:
   *  the same per-address limiter, input checks, caller scope and counts. */
  async function runFree(def, input, ctx) {
    const budget = CONNECTOR_LIMITERS.freeTool.check(ctx.limitKey);
    if (budget.limited) {
      return outcome(REJECTED, `The free limit is reached (${MAX_CALLS_PER_BURST} calls a minute, ${MAX_CALLS_PER_WINDOW} an hour from one address, shared with the MCP connector); it resets in ${waitInWords(budget.retryAfterSeconds)}. Nothing was run.`, { data: { error: "rate_limited", retryAfterSeconds: budget.retryAfterSeconds } });
    }
    const startedAt = Date.now();
    let result;
    try {
      const refusal = inputDepthRefusal(input) || overlongUrlRefusal(input);
      if (refusal) throw Object.assign(new Error(refusal), { statusCode: 400 });
      const callReq = { headers: {}, query: input, body: input, ip: ctx.ip, signal: ctx.signal };
      result = await runAsCallerOf(callReq, () => runAsRouteCall(() => def.handler(input, callReq)));
      if (!ctx.own) noteConnectorAnswer({ slug: def.slug, input, status: 200, body: result, limitKey: ctx.limitKey });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      if (!ctx.own) noteConnectorAnswer({ slug: def.slug, input, status, body: toolErrorFields(err), limitKey: ctx.limitKey });
      onServed(def.slug, { latencyMs: Date.now() - startedAt, errored: true, statusCode: status, errorMessage: err?.message, inputKeys: Object.keys(input) });
      const attribution = attributionOf(err);
      const theirs = !notCallersInput(err, status);
      const error = mcpAnswerText(err);
      return outcome(FAILED, `${def.slug}: ${error}`, {
        data: {
          error, tool: def.slug, status, ...(attribution ? { attribution } : {}),
          ...(theirs ? inputHelp(def) : faultAdvice(err, status)),
        },
      });
    }
    onServed(def.slug, { latencyMs: Date.now() - startedAt, errored: false });
    if (result?.__binary) return outcome(COMPLETED, null, { artifacts: artifactOf(def, [binaryPart(def, result.__binary, result.contentType)]) });
    const { value, bound } = boundAnswer(withSellerProvidedNote(result));
    return outcome(COMPLETED, null, { artifacts: artifactOf(def, [jsonPart(bound ? withAnswerBound(value, bound) : value, ctx.modes)]) });
  }

  /** An MCP result's words, with its field names as this wire spells them. */
  const inA2aWords = (text) => String(text || "")
    .replaceAll(`Resend this call with the same _meta["${X402_PAYMENT_META}"]`, `Send the call again in a new message (the same tool and input) with the same metadata["${PAY_PAYLOAD}"]`)
    .replaceAll(`this result's _meta["${SETTLEMENT_PENDING_META}"]`, `this message's metadata["${SETTLEMENT_PENDING_META}"]`);
  const failedReceipt = (settle, network, reason) => ({ ...(isObj(settle) ? settle : {}), success: false, transaction: typeof settle?.transaction === "string" ? settle.transaction : "", network: String(settle?.network || network || ""), errorReason: String(settle?.errorReason || reason).slice(0, 200) });

  /** A priced tool: its own HTTP route decides everything. `pay`: { payment }
   *  (an x402 payload), { creditsKey }, or {} for a call with no payment. */
  async function runPriced(def, input, pay, ctx) {
    if (!freeMode && isLongConnectorCall(def)) {
      const max = Number(def.asyncProfile?.maxSeconds);
      return outcome(REJECTED, `${def.slug} can run up to ${max} s, longer than a call is held open here (${Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000)} s), so it is not run over A2A. Send the HTTP request in the data part with the same input: it answers with a job link. Nothing was run or charged${pay.payment || pay.creditsKey ? ", and the payment was not presented" : ""}.`, {
        data: { error: "respond_async_required", tool: def.slug, price: priceOf(def), http: withHeader(routeOf(def), "Prefer", "respond-async") }, // the task keeps no input
      });
    }
    const presented = Boolean(pay.payment || pay.creditsKey);
    // No price for a call that could only fail once it is paid for. One that
    // carries its payment goes to the route, which decides and charges nothing.
    const missing = presented || freeMode ? [] : missingFields(def, input);
    if (missing.length) {
      const error = `the input is missing ${missing.map((k) => `"${k}"`).join(", ")}, which this tool requires`;
      return outcome(FAILED, `${def.slug}: ${error}. Nothing was run or charged. Send the call again in a new message with ${missing.length === 1 ? "it" : "them"}; the input schema and an example are in the data part.`, { data: { error, tool: def.slug, status: 400, missing, price: priceOf(def), ...inputHelp(def) } });
    }
    if (ctx.twin) return stillRunning(def);
    const network = pay.payment?.accepted?.network || "";
    const startedAt = Date.now();
    const callId = openLoopbackCall(ctx.took, { via: A2A_SALE_PATH });
    let r;
    try {
      r = await loopback({
        def, params: input, ip: ctx.ip, signal: ctx.signal, timeoutMs: PAID_LOOPBACK_TIMEOUT_MS, heartbeatToken: ctx.heartbeatToken, callId, idempotencyKey: ctx.idempotencyKey,
        ...(pay.payment ? { paymentSignature: paymentSignatureHeader(pay.payment) } : pay.creditsKey ? { credentialHeader: `Bearer ${pay.creditsKey}` } : {}),
      });
    } catch (err) {
      const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
      if (presented) ctx.took(); // no answer: the payment was presented and may have settled
      const { routeCounted } = cutLoopbackCall(callId);
      console.warn(`[a2a] call failed class=${timedOut ? "paid-timeout" : "paid-loopback-error"} tool=${def.slug} after=${Date.now() - startedAt}ms`);
      onPaidCutoff(def.slug, { statusCode: timedOut ? 504 : 502, errorMessage: timedOut ? "paid loopback timed out" : "paid loopback failed", heartbeatToken: ctx.heartbeatToken, routeCounted });
      return outcome(FAILED, cutWords(def, pay, timedOut ? null : err), {
        ...(pay.payment ? { metadata: { [PAY_STATUS]: "payment-submitted", [PAY_RECEIPTS]: [] }, extensions: [A2A_X402_EXTENSION] } : {}),
      });
    }
    if (presented && !paymentRefused(r, loopbackCallAccepted(callId))) ctx.took();
    // A charged answer whose caller left, and that no task it can read holds, is owed.
    if (!presented) closeLoopbackCall(callId);
    let unread = false;
    if (presented) ctx.whenDone((reached, late) => {
      if (reached && !unread && !late) { closeLoopbackCall(callId); return; }
      // An answer only this process holds is owed until the database has it: the
      // debt is on disk at once, so it outlives a process that dies first.
      const onBooked = reached && !unread && late ? (debt) => { late.then((landed) => landed && debt?.voidDebt?.(LATE_WRITE_NOTE)).catch(() => {}); }
        : !reached && !unread ? ctx.owes() : null;
      cutLoopbackCall(callId, { onBooked });
    });
    try { return read(def, input, pay, r, network); } catch (err) {
      if (!presented) throw err;
      // Charged or not, no caller will ever have this answer.
      unread = true;
      console.warn(`[a2a] answer not read tool=${def.slug}: ${mcpAnswerText(err, 200)}`);
      return outcome(FAILED, cutWords(def, pay, new Error("its answer could not be read here")), pay.payment ? { metadata: { [PAY_STATUS]: "payment-submitted", [PAY_RECEIPTS]: [] }, extensions: [A2A_X402_EXTENSION] } : {});
    }
  }
  const withHeader = (req, k, v) => ({ ...req, headers: { ...req.headers, [k]: v } });

  /** What the route itself said of the charge, never assumed: a call that
   *  settles before it runs is charged when it fails (src/settle-first-body.js). */
  const chargeWords = (body, said) => {
    if (body.charged === false) return CLAIMED.test(said) ? "" : " This call was not charged.";
    return body.charged === true && typeof body.payment === "string" ? ` ${body.payment.slice(0, 600)}` : "";
  };
  /** Why an offer that was sent back matches none of the route's own, with the
   *  amount it expects: the paywall says only that none matches. */
  function mismatchWords(pay, offer) {
    const sent = pay.payment?.accepted, accepts = Array.isArray(offer?.accepts) ? offer.accepts : [];
    const same = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
    const here = accepts.filter((a) => same(a.network, sent?.network));
    if (!sent || !accepts.length) return "";
    if (!here.length) return `this call is not offered on ${quotedCallerText(String(sent.network || "that network"), 60)}; it takes ${[...new Set(accepts.map((a) => a.network))].slice(0, 12).join(", ")}`;
    const like = here.find((a) => same(a.asset, sent.asset) && a.scheme === sent.scheme) || here[0];
    if (String(sent.amount ?? "") !== String(like.amount)) return `the payment names the amount ${quotedCallerText(String(sent.amount ?? "none"), 40)} and this call expects ${like.amount} on ${like.network}, in the smallest unit of ${like.asset}`;
    return `the offer sent back is not one this call made; it expects ${like.amount} on ${like.network}, in the smallest unit of ${like.asset}, and every field of the offer as it was given`;
  }
  /** A 402 on a payment that was taken for an earlier run: the route's own words. */
  const alreadyCharged = (def, body, data, x402) => outcome(FAILED, `${def.slug}: ${String(body.hint || body.error || "this payment was already charged for an earlier run").slice(0, 900)}`, { data, ...(x402 ? x402({ [PAY_STATUS]: "payment-submitted", [PAY_RECEIPTS]: [] }) : {}) });
  /** The route's answer as an outcome. */
  function read(def, input, pay, r, network) {
    const x402 = (metadata) => ({ metadata, extensions: [A2A_X402_EXTENSION] });
    const body = isObj(r.json) ? r.json : {};
    const again = r.headers.get("x-replayed-answer") === "1" || r.headers.get("x-idempotent-replay") === "true"; // a kept answer, not a new charge
    const bodyData = r.json !== undefined ? { status: r.status, answer: withoutPaymentRequired(r.json) } : { status: r.status, answer: String(r.text || "").slice(0, 1000) };
    if (r.status === 402 && !pay.payment) {
      if (pay.creditsKey && body.charged === true) return alreadyCharged(def, body, bodyData, null);
      if (pay.creditsKey) return outcome(FAILED, `${def.slug}: ${body.error || "this call could not be paid from that credits key; nothing was charged."}`, { data: bodyData });
      const offer = paymentRequiredFromHeader(r.headers.get("payment-required"));
      return { ...outcome(WAITING, `${def.name || def.slug} costs ${priceOf(def)} per call. Nothing has been run or charged. ${howToPay(def, { here: Boolean(offer) })}`, {
        data: { tool: def.slug, price: priceOf(def), payWith: [...(creditsPay(def) ? ["credits key"] : []), ...(offer ? ["x402"] : [])], http: httpRequestOf(def, input) },
      }), offer };
    }
    if (r.status === 402) {
      let settle = null;
      try { const h = r.headers.get("payment-response"); settle = h ? decodePaymentResponseHeader(String(h).trim()) : null; } catch { settle = null; }
      const label = `Agent402 (${def.slug})`;
      const undecided = isSettlementUndecided(body, settle);
      const failedSettle = settle?.success === false || (!settle && !r.headers.get("payment-required") && body.error === "settlement_failed");
      if (undecided || failedSettle) {
        // Never a fresh offer here: a second signature could be a second payment.
        const said = undecided
          ? buildSettlementPendingResult({ label, refusal: body, retryAfterSeconds: r.headers.get("retry-after"), settleResponse: settle })
          : buildSettlementUnprovenResult({ label, refusal: body, settleResponse: settle });
        return outcome(FAILED, inA2aWords(said.content[0].text), x402({
          [PAY_STATUS]: undecided ? "payment-submitted" : "payment-failed", ...(undecided ? {} : { [PAY_ERROR]: "SETTLEMENT_FAILED" }),
          [PAY_RECEIPTS]: undecided && !settle ? [] : [failedReceipt(settle, network, "settlement_failed")],
          [SETTLEMENT_PENDING_META]: said._meta?.[SETTLEMENT_PENDING_META],
        }));
      }
      if (body.charged === true) return alreadyCharged(def, body, bodyData, x402);
      const offer = paymentRequiredFromHeader(r.headers.get("payment-required"));
      let why = [offer?.error, body.error, body.hint].find((v) => typeof v === "string" && v.trim() && !/^payment required$/i.test(v.trim())) || "payment verification failed";
      if (/no matching payment requirements/i.test(why)) why = mismatchWords(pay, offer) || why;
      return outcome(FAILED, `${def.slug}: the payment was refused (${String(why).slice(0, 400)}). Nothing was run or charged. To try again, send the call in a new message.`, x402({
        [PAY_STATUS]: "payment-failed", [PAY_ERROR]: verifyCode(why), [PAY_RECEIPTS]: [failedReceipt(null, network, why)],
      }));
    }
    if (r.status >= 400) {
      const chargedBody = body.charged === true;
      // A 409 at the paywall: this payment is on another run, or was used by one, and may have settled there.
      if (pay.creditsKey && r.status === 409 && body.error === "idempotent_request_in_flight") return stillRunning(def); // on another server
      const inUse = pay.payment || pay.creditsKey ? paymentInUseText(r, pay.creditsKey ? "the key's balance" : "the paying wallet") : "";
      // A 5xx may follow a settlement, unless the route says that it took nothing.
      const untakenHere = body.charged === false && !settleResponseFromHeader(r.headers.get("payment-response"));
      const open = chargedBody || (r.status >= 500 && !untakenHere) || Boolean(inUse);
      const failedPay = pay.payment ? x402({ [PAY_STATUS]: open ? "payment-submitted" : "payment-failed", ...(open ? {} : { [PAY_ERROR]: "CALL_FAILED" }), [PAY_RECEIPTS]: open ? [] : [failedReceipt(null, network, "not settled: the call failed")] }) : {};
      if (r.status >= 500 && pay.payment && open) return outcome(FAILED, buildPaidRouteFailedResult({ label: `Agent402 (${def.slug})`, status: r.status, detail: String(body.error || ""), refusal: body }).content[0].text, { data: bodyData, ...failedPay });
      // The route's own words on a used payment offer a kept answer, which these tools have not.
      const said = inUse && pay.payment && !keepsAnswer(def) ? "this payment is already on an earlier call" : String(body.error || r.text || "the call failed").slice(0, 600).trim();
      // A wallet's payment settles only on a good answer, so a refused call whose
      // route names no charge and carries no settlement took none.
      const settled = settleResponseFromHeader(r.headers.get("payment-response"));
      // A credits key is debited only for an answer under 400 (src/credits.js).
      const untaken = body.charged === undefined && (pay.creditsKey ? !inUse : pay.payment && !open && !settled);
      const charge = untaken ? { charged: false } : body;
      const theirInput = [400, 422].includes(r.status) && !chargedBody && !inUse && (!body.attribution || body.attribution === "caller");
      return outcome(FAILED, `${def.slug}: HTTP ${r.status}: ${said}${/[.!?]$/.test(said) ? "" : "."}${inUse ? ` W${inUse.slice(1)}.${pay.payment && !keepsAnswer(def) ? ` ${NO_KEPT_ANSWER}${READ_TASK}` : ""}` : chargeWords(charge, said)}`, { data: theirInput ? { ...bodyData, ...inputHelp(def) } : bodyData, charged: chargedBody && !again, ...failedPay });
    }
    const parts = r.bytes ? [binaryPart(def, r.bytes, r.contentType)] : r.json !== undefined ? [jsonPart(r.json, pay.modes)] : [{ text: String(r.text ?? ""), mediaType: bareMime(r.contentType) || TEXT_MIME }];
    const receipt = settleResponseFromHeader(r.headers.get("payment-response"));
    const signed = withSignedReceipt({}, r)._meta || {};
    const metadata = {
      ...(pay.payment ? { [PAY_STATUS]: "payment-completed", [PAY_RECEIPTS]: receipt ? [receipt] : [] } : {}),
      ...(signed[MCP_SIGNED_RECEIPT_META] ? { [MCP_SIGNED_RECEIPT_META]: signed[MCP_SIGNED_RECEIPT_META] } : {}),
      ...(signed[MCP_RECEIPT_URL_META] ? { [MCP_RECEIPT_URL_META]: signed[MCP_RECEIPT_URL_META] } : {}),
    };
    const text = again ? "This is the kept answer of the call this payment already paid for. It was not charged again."
      : pay.payment ? (receipt ? `Paid and done. The settlement receipt is in this message's metadata.${keepsAnswer(def) ? "" : ` ${NO_KEPT_ANSWER}${READ_TASK}`}` : "Done.")
        : pay.creditsKey ? "Done, paid from your credits key." : null;
    return outcome(COMPLETED, text, { artifacts: artifactOf(def, parts), metadata: Object.keys(metadata).length ? metadata : null, extensions: pay.payment ? [A2A_X402_EXTENSION] : null, charged: Boolean(pay.payment ? receipt : pay.creditsKey) && !again, balance: pay.creditsKey && !again ? r.headers.get("x-credits-balance") : null });
  }

  // ---- Tasks -----------------------------------------------------------------------
  const recordOf = (def, contextId) => { const at = Date.now(); return { id: newTaskId(contextId), contextId, tool: def.slug, state: WORKING, at, expiresAt: at + store.ttlMs }; };
  function finished(rec, out, ctx, input, paidBy = null) {
    const { input: _input, offer: _offer, ...rest } = rec;
    const next = { ...rest, state: out.state, at: Date.now() };
    let metadata = out.metadata;
    let extensions = out.extensions;
    if (out.charged) next.paid = true;
    if (paidBy) next.paidBy = paidBy;
    if (out.state === WAITING) {
      next.input = input;
      next.price = priceOf(byName.get(rec.tool));
      const asks = out.parts.find((p) => p.data)?.data;
      if (asks && creditsPay(byName.get(rec.tool))) asks.confirm = confirmRequest(next);
      if (out.offer) next.offer = out.offer;
      if (out.offer && ctx.x402) { metadata = { [PAY_STATUS]: "payment-required", [PAY_REQUIRED]: out.offer }; extensions = [A2A_X402_EXTENSION]; }
    }
    if (out.parts.length || metadata) next.message = statusMessage(next, out.parts.length ? out.parts : [{ text: "Done." }], metadata, extensions);
    if (out.artifacts) next.artifacts = out.artifacts;
    return next;
  }

  // A charge booked as owed because its caller had left, while its task is still
  // kept: the caller that reads the finished task after all has its answer, and
  // the debt ends. In this process only; elsewhere, or after a restart, the
  // debt stands and is looked at by hand before it is paid.
  const owedReads = new Map(); // task id -> { debt, read }, from when the caller was found gone
  const endDebt = (debt) => { try { Promise.resolve(debt.voidDebt(READ_AFTER_NOTE)).catch(() => {}); } catch { /* the debt stands */ } };
  /** What takes the debt once it is booked: now, or when the route ends. */
  function owesTask(id) {
    const e = { debt: null, read: false };
    owedReads.set(id, e);
    if (owedReads.size > OWED_READS_MAX) owedReads.delete(owedReads.keys().next().value);
    return (debt) => {
      if (typeof debt?.voidDebt !== "function") owedReads.delete(id);
      else if (e.read) endDebt(debt); else e.debt = debt;
    };
  }
  function answerRead(id) {
    const e = owedReads.get(id);
    if (!e) return;
    e.read = true;
    if (e.debt) { owedReads.delete(id); endDebt(e.debt); }
  }

  /** Runs `job` to an outcome and answers its Task: at the end, or at once for
   *  returnImmediately (the run then goes on without this request). `known`:
   *  the caller already holds an id that reads this task. */
  async function runTask(rec, def, input, pay, ctx, { known, release, alias = null }) {
    const free = freeSlugs.has(def.slug) && !pay.payment;
    const done = [];
    const run = { ...ctx, whenDone: (fn) => done.push(fn), owes: () => owesTask(rec.id) };
    if (ctx.background) { run.signal = undefined; rec.presented = Boolean(pay.payment || pay.creditsKey); await store.put(rec, { who: ctx.limitKey }); }
    if (alias) await store.put(alias, { who: ctx.limitKey, paid: true });
    // Before the run: a mark that cannot be made never costs a paid answer.
    let marks = null;
    try { if (pay.payment || pay.creditsKey) marks = paidMarks(pay, input); } catch { /* a resend then says the task is finished */ }
    const work = (async () => {
      let out;
      try { out = await (free ? runFree(def, input, run) : runPriced(def, input, { ...pay, modes: ctx.modes }, run)); } catch (err) {
        console.warn(`[a2a] run failed tool=${def.slug}: ${mcpAnswerText(err, 200)}`);
        out = outcome(FAILED, `${def.slug}: this endpoint hit an internal error. ${pay.payment || pay.creditsKey ? "Check the payment before paying for this call again." : "Nothing was charged; retry shortly."}`);
      }
      const next = finished(rec, out, ctx, input, marks);
      // Only a confirmed charge makes a task a paid one: a payment that was merely presented proves nothing.
      // A write that fails never decides the answer or the charge.
      const kept = await store.put(next, { who: ctx.limitKey, paid: out.charged }).catch((err) => { console.warn(`[a2a] task not written tool=${def.slug}: ${mcpAnswerText(err, 200)}`); return false; });
      if (alias) {
        if (kept && (next.paid || next.state === COMPLETED)) await store.put({ ...alias, state: next.state }, { who: ctx.limitKey, paid: true }).catch(() => {});
        else await store.drop(alias.id);
      }
      if (!kept) notKeptWords(next);
      // True of this moment only, so it is never on the kept task.
      if (out.balance && !ctx.background) next.message = { ...next.message, parts: next.message.parts.map((p, i) => (i === 0 ? { ...p, text: p.text.replace("credits key.", `credits key (balance now $${out.balance}).`) } : p)) };
      // Whether the caller has, or can still read, the answer it paid for, and
      // the later write that reading hangs on when the database refused the first.
      const late = kept ? store.lateWrite(next.id) : null;
      for (const fn of done) {
        // A background run is read later, by an id this answer carries: a caller
        // that left before it was sent has none, unless it names the context.
        if (ctx.background) onceCallerDone(ctx.signal, (delivered) => fn(kept && (known || delivered), late));
        else onceCallerDone(ctx.signal, (delivered) => fn(delivered || (known && kept), delivered ? null : late));
      }
      return next;
    })().finally(release);
    if (!ctx.background) return work;
    ctx.keep(work);
    return rec;
  }

  function payOf(meta, creditsKey) {
    const read = readPaymentFromMeta(has(meta, PAY_PAYLOAD) ? { [X402_PAYMENT_META]: meta[PAY_PAYLOAD] } : {});
    if (!read.ok) throw badParams([[`message.metadata["${PAY_PAYLOAD}"]`, `cannot be used: ${String(read.message).replaceAll(X402_PAYMENT_META, "it")}. Nothing was presented or charged`]]);
    return read.payment ? { payment: read.payment } : creditsKey ? { creditsKey } : {};
  }

  /** The tool a call names, or the reason there is none. */
  function defOf(name) {
    const def = byName.get(name) || byName.get(name.toLowerCase());
    if (def) return def;
    const near = closeNames(name, byName.keys()).filter((s) => byName.get(s).slug === s).slice(0, 3);
    if (!near.length) { // no name like it: a tool that does what the name says
      const found = findTools(catalog, name.replace(/[-_.]+/g, " "), { k: 2, baseUrl: base, powSlugs: freeSlugs });
      if (found.count && found.rarestTermCovered !== false) for (const t of found.results) near.push(t.slug);
    }
    const gone = retiredEntryForSlug(name);
    if (gone) {
      const now = gone.replacement ? byName.get(gone.replacement) : null;
      throw badParams([["tool", `${gone.slug} was retired on ${gone.retiredAt}. ${now ? `Use ${now.slug} instead` : "There is no direct replacement; send what you need as text to search"}`]]);
    }
    throw badParams([["tool", `${quotedCallerText(name)} is not a tool here. ${near.length ? `Did you mean ${near.join(", ")}? Or send` : "Send"} what you need as a text part to search for one`]]);
  }

  const mine = (rec, ctx) => !rec.keyDigest || (ctx.creditsKey && secretEqual(creditsKeyDigest(ctx.creditsKey), rec.keyDigest));
  async function taskFor(id, ctx) {
    const rec = await store.get(id);
    if (!rec || rec.of || !mine(rec, ctx)) throw notFound();
    return rec;
  }

  async function sendMessage(params, ctx) {
    const send = readSend(params);
    ctx.modes = send.modes; ctx.background = send.background;
    if (send.taskId) return { task: await followUp(send, ctx) };
    const ask = askOf(send.message);
    const contextId = send.contextId || newContextId();
    const board = boardOf();
    if (board && ask.kind === "call" && isBoardTool(ask.tool)) { ctx.admit(false); return boardAnswer(board, ask, send.modes, contextId, ctx); }
    // A search that sends a request's read token carries the answers to it (boardAnswers), as GET /api/find does.
    if (ask.kind === "search") { ctx.admit(false); return search(ask.query, send.modes, contextId, board ? board.field({ token: typeof ctx.headers?.[BOARD_TOKEN_HEADER] === "string" ? ctx.headers[BOARD_TOKEN_HEADER] : null }) : null); }
    const rejects = send.meta[PAY_STATUS] === "payment-rejected";
    const pay = rejects ? {} : payOf(send.meta, ctx.creditsKey);
    let def;
    try { def = defOf(ask.tool); } catch (e) { ctx.admit(false); throw e; }
    const free = freeSlugs.has(def.slug);
    if (def.ownOriginOnly === true && ctx.crossSite) { ctx.admit(false); throw new RpcError(-32000, OWN_ORIGIN_ONLY_ERROR, { http: 403 }); }
    if (free) delete pay.creditsKey; // a free tool is never charged to a key that happens to ride along
    if (!wires()) { delete pay.payment; delete pay.creditsKey; }
    ctx.admit(Boolean(pay.payment || pay.creditsKey));
    if (!send.modes.json && !send.modes.text && (!def.mimeType || /json/i.test(def.mimeType))) throw badContent(`${def.slug} answers application/json; acceptedOutputModes names neither that nor text/plain.`);
    // The same message again reads its first task, before a balance is asked for or a payment presented.
    const digest = pay.creditsKey && !freeMode ? creditsKeyDigest(pay.creditsKey) : null;
    const names = digest ? resendNames(send.message.messageId, ctx.idempotencyKey, digest, def, ask.input) : [];
    const first = !names.some((k) => sending.has(k)), done = () => { if (first) for (const k of names) sending.delete(k); };
    if (first) for (const k of names) sending.add(k);
    try {
      const context = send.contextId || (names.length ? contextOfResend(names[0]) : contextId);
      const kept = names.length ? await taskOfResend(names, send.contextId, ctx) : null;
      if (kept?.id) { done(); return { task: await readAgain(kept, ctx) }; }
      const rec = recordOf(def, context);
      if (digest) rec.keyDigest = digest;
      let alias = null;
      if (names.length) {
        rec.sentAs = names; ctx.twin = !first || kept?.running === true;
        // One name for the route however the header comes and goes.
        if (send.message.messageId.length >= RESEND_ID_CHARS_MIN) ctx.idempotencyKey = `a2a-${names[0]}`;
        if (names.length > 1 && !ctx.twin) alias = { ...recordOf(def, contextOfResend(names[1])), keyDigest: digest, sentAs: [names[1]], of: rec.id };
      }
      return await runNew(rec, def, ask.input, pay, ctx, Boolean(send.contextId) && listableContext(send.contextId), done, alias);
    } catch (e) { done(); throw e; }
  }
  async function runNew(rec, def, input, pay, ctx, known, done, alias) {
    const release = await room(ctx, def, rec.id, pay);
    return { task: taskOf(await runTask(rec, def, input, pay, ctx, { known, alias, release: () => { release(); done(); } })) };
  }

  /** What names a call paid from credits, so the same message sent again (its
   *  first answer was lost) reads its first task and is not charged twice, for
   *  as long as that task can be read. A name holds the key, the tool and the
   *  input (whatever the order of its fields) beside an id: a reused id with
   *  another input, or from another buyer, is another call. The message id names
   *  it whatever Idempotency-Key header comes with it; an id under 16
   *  characters ("1", "msg-2") is one a client counts, and may use again for a
   *  new call, so it names none. A caller's own Idempotency-Key names it too,
   *  under any message id. The route gets the first name as its Idempotency-Key:
   *  that answers a repeat this store cannot (a result it had no room for, two
   *  copies on two servers). */
  const resendNames = (id, header, digest, def, input) => [...(id.length < RESEND_ID_CHARS_MIN ? [] : [[false, id]]), ...(header ? [[true, header]] : [])]
    .map(([theirs, name]) => createHash("sha256").update(JSON.stringify([theirs, name, digest, def.slug, canonicalJson(input)])).digest("hex"));
  const sending = new Set(); // the names running in this process
  /** The context a first task gets when its message names none: made from its
   *  first name, which holds the credits key's digest, so nobody else can work
   *  it out, and written as the random UUID it stands for. */
  const contextOfResend = (k) => `${k.slice(0, 8)}-${k.slice(8, 12)}-4${k.slice(13, 16)}-8${k.slice(17, 20)}-${k.slice(20, 32)}`;
  /** The kept task the same message made: finished with its answer, or running.
   *  A call with two names has its task in the context of the first, and under
   *  the second a record that says which task it is (`of`), written before the
   *  run: { running: true } while it runs at another replica. */
  async function taskOfResend(names, contextId, ctx) {
    try {
      const rows = await store.sentAs([...(contextId ? [contextId] : []), ...names.map(contextOfResend)], names);
      const live = rows.filter((r) => mine(r, ctx) && (r.state === WORKING || r.state === COMPLETED || r.paid));
      for (const k of names) {
        const made = live.filter((r) => r.sentAs.includes(k)), r = made.find((x) => !x.of) || made[0];
        if (!r) continue;
        const rec = r.of ? await store.get(r.of) : r;
        if (rec) return rec;
        if (r.state === WORKING && Date.now() - r.at <= RUN_BOUND_MS) return { running: true };
      }
      return null;
    } catch (err) {
      console.warn(`[a2a] tasks not read for a resend: ${mcpAnswerText(err, 200)}`);
      throw busy("Whether this message was sent before could not be checked just now. Nothing was run or charged; send the same message again shortly.", 5);
    }
  }
  /** A finished or running task read by the message that made it: counted as
   *  GetTask is and not as a payment, for none is presented. */
  function readAgain(rec, ctx) {
    const r = CONNECTOR_LIMITERS.request.check(ctx.limitKey);
    ctx.took();
    if (r.limited) throw limited(`Too many requests from this address; the limit resets in ${waitInWords(r.retryAfterSeconds)}. That task was already paid for: do not pay again for it.`, r.retryAfterSeconds);
    return METHODS.GetTask({ id: rec.id }, ctx);
  }
  /** The second of two copies sent at once. */
  const stillRunning = (def) => outcome(FAILED, `${def.slug}: an earlier copy of this message is still running. This copy ran nothing and took no payment; the earlier one is charged once, if it succeeds. Send the same message again to read the answer.`, { data: { error: "same_message_running", tool: def.slug, retry: "send the same message again" } });

  /** Said in an answer whose task the store has no room for. */
  function notKeptWords(rec) {
    rec.notKept = true;
    const text = rec.state === WAITING ? "This endpoint is full right now, so this task is not kept and takes no message. To go on, send the call again in a new message with its payment."
      : "This answer is not kept: GetTask cannot read it again.";
    rec.message = rec.message ? { ...rec.message, parts: [...rec.message.parts.map((p) => (p.text?.endsWith(READ_TASK) ? { ...p, text: p.text.slice(0, -READ_TASK.length) } : p)), { text }] } : statusMessage(rec, [{ text }]);
    if (rec.state === WAITING) rec.message.parts = rec.message.parts.map((p) => { if (!p.data?.confirm) return p; const { confirm: _c, ...data } = p.data; return { ...p, data }; });
  }
  /** Room for a task before it runs or its payment is presented. A paid result
   *  is never dropped to make it. */
  async function room(ctx, def, id, pay) {
    const pays = Boolean(pay.payment || pay.creditsKey);
    try { return store.admit(ctx.limitKey, { id, paying: pays }); } catch (e) {
      if (!(e instanceof StoreBusy)) throw e;
      // What other callers hold never turns a caller away: its answer goes out in
      // the reply, kept if there is room by then (runTask says so when not). A
      // paid call that asked to be answered at once is answered with its result.
      if (e.reason === "server" && (pays || !ctx.background)) { ctx.background = false; return () => {}; }
      const why = e.reason === "paid" ? `This address has as many paid results as are kept for one address, each for ${A2A_TASK_MINUTES} minutes. There is room for the next in ${waitInWords(e.retryAfter)}`
        : e.reason === "caller" ? "Too many tasks from this address are still running; send this one again when one has finished" : "This endpoint holds as many tasks as it can right now; retry shortly";
      const { method, url } = routeOf(def);
      throw (e.reason === "server" ? busy : limited)(`${why}. Nothing was run or charged. You can also make this call now over HTTP, with the same input: ${method} ${url}`, e.retryAfter);
    }
  }

  /** A message on a task that exists: a payment, a refusal to pay, or a read. */
  /** The request that pays a waiting task from a credits key, ready to send. */
  const confirmRequest = (rec) => ({ method: "SendMessage", params: { message: { messageId: randomUUID(), role: "ROLE_USER", taskId: rec.id, contextId: rec.contextId, parts: [{ data: { pay: true } }] } } });
  /** A message on a waiting task that pays nothing: the same question, and how to
   *  go on. A credits key rides along with every message its client sends, so
   *  the key alone, or beside plain words ("never mind"), is no order to pay. */
  function askAgain(rec, def, ctx) {
    const view = waitingView(rec, ctx);
    const text = `This message did not confirm a payment. Nothing was run or charged, and the task still waits. ${def.name || def.slug} costs ${priceOf(def)} per call. ${howToPay(def, { here: Boolean(rec.offer), key: Boolean(ctx.creditsKey) })}`;
    return taskOf({ ...view, message: { ...view.message, parts: view.message.parts.map((p) => (typeof p.text === "string" ? { ...p, text } : ctx.creditsKey && takesCredits(def) && isObj(p.data) ? { ...p, data: { ...p.data, confirm: p.data.confirm || confirmRequest(rec) } } : p)) } });
  }
  async function followUp(send, ctx) {
    const pay = payOf(send.meta, ctx.creditsKey);
    if (pay.creditsKey && !ordersPayment(send.message)) delete pay.creditsKey;
    const pays = Boolean(pay.payment || pay.creditsKey);
    ctx.admit(pays);
    if (!pays) return onTask(send, pay, ctx);
    const unpin = store.pin(send.taskId); // before the first wait: another call must not take its room
    try { return await onTask(send, pay, ctx); } finally { unpin(); }
  }
  async function onTask(send, pay, ctx) {
    const rec = await taskFor(send.taskId, ctx);
    if (send.contextId && send.contextId !== rec.contextId) throw badParams([["message.contextId", "is not the context of that task"]]);
    if (rec.state !== WAITING && rec.state !== WORKING && samePaidMessage(send, rec, pay)) {
      return readAgain(rec, ctx);
    }
    if (rec.state !== WAITING) throw unsupported(rec.state === WORKING ? "That task is running and takes no further message. Read it with GetTask; do not pay again for it." : "That task is finished. Read it with GetTask; do not pay again for it. Another call goes in a new message without a taskId.");
    const def = byName.get(rec.tool);
    if (!def) throw notFound();
    if (send.meta[PAY_STATUS] === "payment-rejected") {
      const at = Date.now();
      const next = { ...rec, state: FAILED, at };
      delete next.input; delete next.offer;
      next.message = statusMessage(next, [{ text: "The payment was declined. Nothing was run or charged." }], { [PAY_STATUS]: "payment-rejected", [PAY_RECEIPTS]: [] }, [A2A_X402_EXTENSION]);
      if (!await store.leaveWaiting(rec.id, { state: FAILED, at, message: next.message })) throw unsupported("That task has already moved on. Read it with GetTask.");
      return taskOf(next);
    }
    if (def.ownOriginOnly === true && ctx.crossSite) throw new RpcError(-32000, OWN_ORIGIN_ONLY_ERROR, { http: 403 });
    sameCall(send.message, rec, def);
    if (!pay.payment && !pay.creditsKey) return askAgain(rec, def, ctx);
    // An x402 payment is signed for its offer's amount; a key would pay whatever the price is now.
    if (pay.creditsKey && rec.price !== priceOf(def)) throw unsupported(`The price of ${def.slug} was ${rec.price} when this task was made and is ${priceOf(def)} now. Nothing was run or charged; send the call again in a new message.`);
    const release = await room(ctx, def, rec.id, pay);
    const at = Date.now();
    const keyDigest = pay.creditsKey ? creditsKeyDigest(pay.creditsKey) : null;
    const was = await store.leaveWaiting(rec.id, { state: WORKING, at, expiresAt: at + store.ttlMs, presented: true, message: null, offer: null, ...(keyDigest ? { keyDigest } : {}) }).catch((e) => { release(); throw e; });
    if (!was) release();
    if (!was) throw unsupported("That task has already moved on: a payment for it is being processed, or it was canceled. Read it with GetTask; do not pay again for it.");
    const next = { id: was.id, contextId: was.contextId, tool: was.tool, state: WORKING, at, expiresAt: at + store.ttlMs, presented: true, ...(keyDigest ? { keyDigest } : {}) };
    return taskOf(await runTask(next, def, was.input || {}, pay, ctx, { known: true, release }));
  }
  /** Whether this message is the one that paid for a finished task: the same
   *  payment (or the same key's order), and no other call beside it. */
  function samePaidMessage(send, rec, pay) {
    if (!rec.paidBy || (!pay.payment && !pay.creditsKey)) return false;
    let call = null;
    try { const ask = askOf({ ...send.message, parts: send.message.parts.filter((p) => !isConfirm(p)) }); if (ask.kind === "call") call = ask; } catch { /* only the confirm, or no call at all */ }
    const marks = paidMarks(pay, call?.input);
    if (!secretEqual(marks.by, rec.paidBy.by)) return false;
    return !call || ((byName.get(call.tool) || byName.get(call.tool.toLowerCase()))?.slug === rec.tool && (!call.given || secretEqual(marks.input, rec.paidBy.input)));
  }
  /** A message on a task may repeat its call. One that names another tool or
   *  input is refused: the task runs only the call it was made for. */
  function sameCall(message, rec, def) {
    let ask = null;
    const parts = message.parts.filter((p) => !isConfirm(p));
    if (!parts.length) return;
    try { ask = askOf({ ...message, parts }); } catch (e) {
      if (message.parts.some((p) => !isObj(p) || typeof p.text !== "string")) throw e; // a data part that is no call
    }
    if (ask?.kind !== "call") return;
    const other = (byName.get(ask.tool) || byName.get(ask.tool.toLowerCase())) !== def ? "another tool" : ask.given && !isDeepStrictEqual(ask.input, rec.input || {}) ? "another input" : null;
    if (other) throw badParams([["message.parts", `name ${other} than this task's. Nothing was run or charged; send it as a new message without a taskId`]]);
  }
  /** A waiting task as this request reads it: the x402 offer only when the
   *  caller asked for the extension. */
  function waitingView(rec, ctx) {
    if (rec.state !== WAITING || !rec.message || !rec.offer) return rec;
    const { metadata: _m, extensions: _e, ...message } = rec.message;
    return { ...rec, message: ctx.x402 ? { ...message, metadata: { [PAY_STATUS]: "payment-required", [PAY_REQUIRED]: rec.offer }, extensions: [A2A_X402_EXTENSION] } : message };
  }

  const historyOk = (p) => { if (has(p, "historyLength") && !(Number.isInteger(p.historyLength) && p.historyLength >= 0)) throw badParams([["historyLength", "must be a whole number, 0 or more"]]); };
  const idParam = (params) => { if (!isObj(params) || !isId(params.id)) throw badParams([["id", "is required: the task's id"]]); historyOk(params); return params.id; };

  async function listTasks(params, ctx) {
    const p = isObj(params) ? params : {};
    historyOk(p);
    const bad = [];
    if (has(p, "pageSize") && !(Number.isInteger(p.pageSize) && p.pageSize >= 1 && p.pageSize <= LIST_MAX)) bad.push(["pageSize", `must be 1 to ${LIST_MAX}`]);
    if (has(p, "contextId") && typeof p.contextId !== "string") bad.push(["contextId", "must be a string"]);
    // An enum may come as its name or its number; the zero value, and what the
    // official client writes for a filter left out, are no filter.
    const status = !has(p, "status") || ["", 0, "TASK_STATE_UNSPECIFIED", "UNRECOGNIZED"].includes(p.status) ? null : typeof p.status === "number" ? TASK_STATES[p.status] : p.status;
    if (status !== null && !TASK_STATES.includes(status)) bad.push(["status", "must be a task state, such as TASK_STATE_COMPLETED"]);
    const after = has(p, "statusTimestampAfter") ? Date.parse(p.statusTimestampAfter) : null;
    if (after !== null && !Number.isFinite(after)) bad.push(["statusTimestampAfter", "must be an ISO 8601 time"]);
    let cursor = null;
    if (has(p, "pageToken") && p.pageToken !== "") {
      const m = /^(\d{1,15})\.([0-9a-f]{64})$/.exec(typeof p.pageToken === "string" ? p.pageToken : "");
      if (m) cursor = { at: Number(m[1]), id: m[2] }; else bad.push(["pageToken", "is not one this agent answered"]);
    }
    if (bad.length) throw badParams(bad);
    const pageSize = p.pageSize || 50;
    // Without a sign-in no request proves which tasks are its own, so tasks are
    // listed only under a context id that is itself unguessable.
    const rows = (p.contextId ? await store.list(p.contextId) : [])
      .filter((r) => !r.of && mine(r, ctx) && (status === null || r.state === status) && (after === null || r.at >= after))
      .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
    const rest = cursor ? rows.filter((r) => r.at < cursor.at || (r.at === cursor.at && r.id < cursor.id)) : rows;
    const page = rest.slice(0, pageSize);
    const last = page[page.length - 1];
    let tasks = page.map((r) => taskOf(waitingView(r, ctx), { artifacts: false }));
    if (p.includeArtifacts === true) {
      // Results are read back one at a time and only while they fit one answer.
      const read = startRead(ctx);
      let room = READ_BYTES;
      tasks = [];
      for (const r of page) {
        const full = room > 0 ? await store.get(r.id) : null;
        const size = full?.artifacts ? JSON.stringify(full.artifacts).length : 0;
        tasks.push(taskOf(waitingView(full && size <= room ? full : r, ctx), { artifacts: size <= room }));
        if (size && size <= room && full.paid && full.state === COMPLETED) ctx.onSent(() => answerRead(r.id));
        room -= Math.min(size, room);
      }
      read.sized(READ_BYTES - room);
    }
    return { tasks, nextPageToken: rest.length > page.length && last ? `${last.at}.${last.id}` : "", pageSize, totalSize: rows.length };
  }

  /** Counts one result being read, from before the store is asked until the
   *  answer is out: many reads sent at once each count. `sized(bytes)`, once the
   *  result is here, counts it at its real size, so a small one does not wait for
   *  the place of a large one; `done()` gives the place back early. */
  function startRead(ctx) {
    const who = ctx.limitKey, mine = reading.get(who) || 0;
    if (mine >= READS_PER_CALLER) throw limited(`${READS_PER_CALLER} results are being read from this address right now; read this one again when one has arrived.`, 5);
    const full = () => busy("Many results are being read right now; read this one again shortly.");
    if (loads >= LOADS_MAX) throw full();
    loads++; reading.set(who, mine + 1);
    let open = true, loading = true, size = 0, large = 0;
    const loaded = () => { if (loading) { loading = false; loads--; } };
    const sized = (bytes) => {
      loaded();
      if (!open) return;
      const big = bytes > LARGE_READ_BYTES ? bytes : 0;
      if (readBytes + bytes > READS_MAX_BYTES || (big && largeReadBytes + big > LARGE_READS_MAX_BYTES)) { done(); throw full(); }
      size = bytes; large = big; readBytes += size; largeReadBytes += large;
    };
    const late = setTimeout(() => ctx.hangUp(), READ_MAX_MS); late.unref?.();
    const done = () => {
      if (!open) return;
      open = false; clearTimeout(late); loaded(); readBytes -= size; largeReadBytes -= large;
      const n = reading.get(who) - 1;
      if (n > 0) reading.set(who, n); else reading.delete(who);
    };
    ctx.onClose(done);
    ctx.hangUpWhenStalled(readStallMs); // a caller that stops taking the answer gives its place back
    return { sized, done };
  }

  const none = (message) => () => { throw unsupported(message); };
  const push = () => { throw noPush(); };
  const METHODS = {
    SendMessage: sendMessage,
    async GetTask(params, ctx) {
      const id = idParam(params);
      const read = startRead(ctx);
      const rec = await taskFor(id, ctx);
      if (rec.artifacts) read.sized(Buffer.byteLength(JSON.stringify(rec.artifacts))); else read.done();
      if (rec.paid && rec.state === COMPLETED && rec.artifacts) ctx.onSent(() => answerRead(rec.id)); // a task without its answer ends no debt
      return taskOf(waitingView(rec, ctx));
    },
    ListTasks: listTasks,
    async CancelTask(params, ctx) {
      const rec = await taskFor(idParam(params), ctx);
      const cannot = (why) => a2aError(-32002, "TASK_NOT_CANCELABLE", why);
      if (rec.state !== WAITING) throw cannot(rec.state === WORKING ? "That task is running, and a tool call in progress is not stopped. Read it with GetTask." : "That task is already finished.");
      const at = Date.now();
      const next = { ...rec, state: CANCELED, at };
      delete next.offer; delete next.input;
      next.message = statusMessage(next, [{ text: "Canceled before any payment. Nothing was run or charged." }]);
      if (!await store.leaveWaiting(rec.id, { state: CANCELED, at, message: next.message, offer: null })) throw cannot("That task has already moved on. Read it with GetTask.");
      return taskOf(next);
    },
    SendStreamingMessage: none("This agent does not stream. Send SendMessage: it answers when the tool has finished."),
    SubscribeToTask: none("This agent does not stream. Read the task with GetTask."),
    GetExtendedAgentCard: none("This agent has one card, at /.well-known/agent-card.json."),
    CreateTaskPushNotificationConfig: push, GetTaskPushNotificationConfig: push, ListTaskPushNotificationConfigs: push, DeleteTaskPushNotificationConfig: push,
  };
  const OLD_METHODS = /^(message|tasks|agent)\//;

  function versionOf(req) {
    const h = req.headers["a2a-version"];
    const q = Object.entries(req.query || {}).find(([k]) => k.toLowerCase() === "a2a-version")?.[1];
    return String((typeof h === "string" && h.trim() ? h : typeof q === "string" ? q : "") || "").trim();
  }

  async function answer(req, res) {
    setA2aCors(res);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("A2A-Version", A2A_VERSION);
    const body = req.body;
    const id = isObj(body) && (typeof body.id === "string" || (typeof body.id === "number" && Number.isFinite(body.id))) ? body.id : null;
    const closers = [];
    let slot = null, background = false, released = false, closed = false, refused = false;
    const release = () => { if (released) return; released = true; slot?.end(); };
    try {
      const auth = String(req.headers.authorization || "");
      const ip = String(req.ip || req.socket?.remoteAddress || "?").trim();
      const asked = String(req.headers["a2a-extensions"] || req.headers["x-a2a-extensions"] || "").split(",").map((s) => s.trim());
      const ac = new AbortController();
      let own = true;
      try { own = Boolean(isOwnTraffic(req)); } catch { own = true; }
      const ctx = {
        ip, limitKey: connectorLimitKey(ip), own, signal: ac.signal, headers: req.headers,
        creditsKey: /^Bearer a402_\S/i.test(auth) ? auth.slice(7).trim() : null,
        x402: asked.includes(A2A_X402_EXTENSION),
        crossSite: browserCrossSite(req, ORIGIN),
        heartbeatToken: typeof req.headers["x-heartbeat-token"] === "string" ? req.headers["x-heartbeat-token"] : null,
        idempotencyKey: typeof req.headers["idempotency-key"] === "string" && req.headers["idempotency-key"].trim() ? req.headers["idempotency-key"].trim() : undefined,
        admit(paying) { slot ??= admitRequest(ctx.limitKey, paying); },
        took: () => slot?.took(),
        hangUp: () => res.destroy(),
        // Closes the answer once no bytes have left for `ms`. The runtime's timer
        // tells that no bytes left since it was last set, but its first turn after
        // a write only notes how much is queued, which makes one long wait twice
        // as long. So it is asked in fifths, and the turns in a row are added up.
        hangUpWhenStalled: (ms) => {
          const step = Math.ceil(ms / 5);
          let since = 0, last = 0;
          res.setTimeout(step, () => {
            const t = Date.now();
            if (t - last > step * 1.5) since = t - step; // bytes left since the turn before, or this is the first
            last = t;
            if (t - since >= ms) res.destroy(); else res.setTimeout(step);
          });
        },
        onClose: (fn) => { if (closed) fn(); else closers.push(fn); },
        // Once the whole answer has gone out to the caller.
        onSent: (fn) => ctx.onClose(() => { if (res.writableFinished) fn(); }),
        // A run that outlives its request keeps the request's slot until it ends.
        keep(work) { background = true; work.finally(release); },
      };
      responseOn(res, "close", () => { if (res.headersSent && !refused) noteDelivered(ac.signal); ac.abort(); closed = true; for (const fn of closers.splice(0)) fn(); });
      if (ctx.x402) res.setHeader("A2A-Extensions", A2A_X402_EXTENSION);
      const reject = (e) => { ctx.admit(false); throw e; };
      // Sent as another type, the body was never read by the JSON parser.
      const type = String(req.headers["content-type"] || "");
      if (type && !/^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i.test(type)) reject(badContent("Send the request as Content-Type: application/json."));
      if (Array.isArray(body)) reject(new RpcError(-32600, "Batches are not taken: send one JSON-RPC request in each POST."));
      if (!isObj(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") reject(new RpcError(-32600, 'Invalid request: send one JSON-RPC 2.0 object with jsonrpc "2.0", an id and a method, as Content-Type: application/json.'));
      if (id === null) reject(new RpcError(-32600, "Invalid request: id is required, a string or a number."));
      const version = versionOf(req);
      if (!/^1\.0(\.\d+)?$/.test(version)) {
        reject(a2aError(-32009, "VERSION_NOT_SUPPORTED", `This agent speaks A2A ${A2A_VERSION}${version ? `, not ${quotedCallerText(version, 20)}` : `; a request that names no version is read as 0.3`}. Send the header A2A-Version: ${A2A_VERSION}.`, { supportedVersions: A2A_VERSION }));
      }
      const method = Object.hasOwn(METHODS, body.method) ? METHODS[body.method] : null;
      if (!method) reject(new RpcError(-32601, `Method not found: ${quotedCallerText(body.method, 60)}.${OLD_METHODS.test(body.method) ? ` That is the 0.3 spelling; A2A ${A2A_VERSION} names it SendMessage, GetTask, ListTasks or CancelTask.` : ""}`));
      if (method !== sendMessage) ctx.admit(false);
      let result;
      try { result = await method(body.params, ctx); } catch (e) { ctx.admit(false); throw e; }
      if (!res.destroyed && !res.headersSent) res.status(200).json({ jsonrpc: "2.0", id, result });
    } catch (e) {
      refused = true; // an error answer delivers no result a call before it paid for
      const err = e instanceof RpcError ? e : new RpcError(-32603, "Internal error. Read the task again before sending a paid call again.");
      if (err !== e) console.warn(`[a2a] internal error: ${mcpAnswerText(e, 200)}`);
      if (res.destroyed || res.headersSent) return;
      if (err.retryAfter) res.setHeader("Retry-After", String(err.retryAfter));
      res.status(err.http).json(errorBody(id, err));
    } finally { if (!background) release(); }
  }

  app.options(A2A_PATH, (_req, res, next) => { if (!a2aEnabled()) return next(); setA2aCors(res); return res.status(204).end(); });
  app.post(A2A_PATH, (req, res, next) => (a2aEnabled() ? answer(req, res) : next()));
  app.all(A2A_PATH, (_req, res, next) => {
    if (!a2aEnabled()) return next();
    setA2aCors(res);
    return res.status(405).set({ Allow: "POST, OPTIONS", "Cache-Control": "no-store" }).json({ error: "This is an A2A JSON-RPC endpoint: send a POST.", agentCard: `${base}/.well-known/agent-card.json` });
  });
  return { store };
}
