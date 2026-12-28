// Local proxy: OpenClaw (or any client) talks to http://127.0.0.1:<port>, the
// proxy pays Agent402 and forwards. Two wires:
//   OpenAI     POST /v1/chat/completions -> the tier the model id names
//   Anthropic  POST /v1/messages         -> the gateway's metered Messages
//              route (/v1/metered/messages), so Claude Code and the Anthropic
//              SDK pay from a wallet too (ANTHROPIC_BASE_URL=http://127.0.0.1:<port>).
//   Responses  POST /v1/responses        -> the Responses route of the model's
//              tier (the metered one for explicit models by default), for
//              clients that speak only the OpenAI Responses wire. Custom
//              (freeform) tools are served as one-string function tools and
//              their calls come back as custom_tool_call items; any other
//              non-function tool type is answered a 400 that names it, before
//              any payment (./responses-tools.js).
// The model id "default" names the gateway's own metered default model when it
// holds a coding agent's prompt, else the cheapest listed model that does
// (defaultPrimary), read from the same catalog at start.
//
// Two ways to pay, chosen at start:
//   creditsKey  - a prepaid credits key (a402_...) sent as a Bearer; the
//                 gateway authorizes against the balance before the handler and
//                 debits only on a final 200. No wallet, no chain.
//   payFetch    - an x402-paying fetch (e.g. @x402/fetch wrapped around a
//                 wallet signer) used for the upstream call; the gateway's 402
//                 is settled per call in USDC. The proxy never sees a key.
// With neither, paid calls answer a 402-shaped JSON that says how to set up.
//
// Spending caps (wallet payment only; credits keys carry their own): a
// per-call cap (default $5) and an optional daily cap, both enforced on the
// amount the wallet SIGNS, inside the x402 client (./spend.js). With a cap
// set, a payFetch whose x402 client is not handed over (`x402Client`, or the
// `x402Client` property resolvePayFetch puts on its fetch) is refused before
// any payment: nothing here could read what it signs. Caps off ("off" or 0
// for both) pays through it as is.
//
// Routing: the model id decides the upstream tier endpoint, read from the
// gateway's own GET /v1/models at start (never a hand-typed table). "auto"
// goes to the routed tier with the model field omitted.
//
// Idempotency: a client-supplied Idempotency-Key is passed through so an
// x402 retry with the same key replays the paid answer server-side; without
// one each forwarded call gets a fresh key (a safety for the fetch layer's
// own 402->pay retry), which does NOT make two client calls one payment.
// Streams pass through byte for byte.
//
// Lost answers: an answer that is not a stream is read to its last byte before
// any of it is passed on. When the connection breaks first, the same request is
// sent once more with the same payment (or under the same key, for credits);
// when that fails too, what paid for it is kept ten minutes, so the same
// request from the client collects the answer it paid for instead of paying
// again, and the error says so. A stream cannot be asked for again: one that is
// cut on the way breaks the client's connection, never ends as if it were whole.
//
// Refusals: a refused paid call's 402 from an x402 v2 seller carries the whole
// payment offer in its JSON body (Agent402 mirrors its PAYMENT-REQUIRED header
// there) beside the refusal's own reason, hint and retry. OpenClaw's model
// client builds its error message from `error.message`, else from the whole
// body, so relaying that body put kilobytes of accepts and schemas into the
// agent's error text in place of the one sentence that says what to fix. Such
// a body is answered in the OpenAI error shape instead (refusalAsOpenAIError);
// every other upstream body passes through byte for byte.
//
// Loopback only, and browser-hostile on purpose: any web page can POST to
// 127.0.0.1 with a "simple" no-cors request, and this proxy spends the
// user's key, so a request carrying an Origin header (browsers always send
// one on cross-origin POSTs; native clients send none) or a Host that is
// not loopback is refused before anything is forwarded.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { AUTO_ID, routesFromCatalog, stripTrailingSlashes, defaultPrimary } from "./models.js";
import { DEFAULT_MAX_PER_CALL_USD, capValue, capsSet, createSpendBook, guardSpend } from "./spend.js";
import { wholeAnswer, OwedAnswers } from "./whole-answer.js";
import { translateResponsesRequest, translateResponsesAnswer, createResponsesStreamTranslator } from "./responses-tools.js";

export const DEFAULT_UPSTREAM = "https://agent402.tools";
/** The names the gateway address is set under, in the order they are read:
 *  the same in every Agent402 package. */
export const URL_NAMES = Object.freeze(["AGENT402_URL", "AGENT402_BASE_URL", "AGENT402_UPSTREAM"]);
/** The gateway address: `option` (a flag or the plugin config), else the first
 *  of URL_NAMES that is set, else the hosted service. `from` says which one it
 *  was; `conflict` is the sentence to print when another name holds a
 *  different address, else "". */
export function resolveUpstream(option, { from = "", env = process.env } = {}) {
  const bare = (v) => stripTrailingSlashes(String(v ?? "").trim());
  if (bare(option)) return { upstream: bare(option), from, conflict: "" };
  const set = URL_NAMES.map((name) => [name, bare(env[name])]).filter(([, v]) => v);
  if (!set.length) return { upstream: DEFAULT_UPSTREAM, from: "the default", conflict: "" };
  const others = set.slice(1).filter(([, v]) => v !== set[0][1]).map(([n]) => n);
  return { upstream: set[0][1], from: set[0][0], conflict: others.length ? `${set[0][0]} and ${others.join(" and ")} name different addresses; using ${set[0][0]} (${set[0][1]})` : "" };
}
/** Whether a key from the environment or a stored file may be used at
 *  `upstream`, an address from a flag or the plugin config (none is always
 *  yes): only at the hosted service, or at an address the environment names. */
export function envKeysGoTo(upstream, { env = process.env } = {}) {
  if (!String(upstream ?? "").trim()) return true;
  const originOf = (v) => { try { const u = new URL(String(v).trim()); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; } };
  const to = originOf(upstream);
  return to != null && [DEFAULT_UPSTREAM, ...URL_NAMES.map((name) => env[name])].some((v) => v && originOf(v) === to);
}
export const PKG_VERSION = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
// The User-Agent product token that names this package on every request.
const USER_AGENT = `agent402-model-provider/${PKG_VERSION}`;
const MAX_BODY = 2 * 1024 * 1024;

// The model catalog read (GET /v1/models) settles nothing, so a 503 the
// server sheds under load is safe to repeat. It is retried only when it names
// its own delay (a Retry-After header or a retryAfterSeconds body field), at
// most DISCOVERY_ATTEMPTS tries in all, each wait capped at
// DISCOVERY_MAX_WAIT_MS. A paid call never goes through here: a repeat of
// one could settle twice.
const DISCOVERY_ATTEMPTS = 3;
const DISCOVERY_MAX_WAIT_MS = 5000;

// The most bytes a response from the server is read to, the ceiling
// agent402-client reads an answer under (its DEFAULT_MAX_RESPONSE_BYTES,
// 96 MB): a larger one is refused as it arrives, never held whole. Every read
// of a body goes through boundedBytesOf, a shed 503's retry hint included.
const READ_MAX_BYTES = 96 * 1024 * 1024;
async function boundedBytesOf(r) {
  const tooLarge = (n) => Object.assign(new Error(`The answer is larger than ${READ_MAX_BYTES} bytes (${n} bytes read or declared), so it was not read.`), { code: "RESPONSE_TOO_LARGE", status: r?.status });
  const declared = Number(r?.headers?.get?.("content-length"));
  // A cancel is not awaited: on a clone (a tee) it settles only once the
  // other branch is read or canceled too, and the refusal must not wait.
  const drop = (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* already gone */ } };
  if (Number.isFinite(declared) && declared > READ_MAX_BYTES) {
    try { drop(r.body?.cancel?.()); } catch { /* already gone */ }
    throw tooLarge(declared);
  }
  const reader = r?.body && typeof r.body.getReader === "function" ? r.body.getReader() : null;
  if (!reader) {
    const whole = new Uint8Array(await r.arrayBuffer());
    if (whole.length > READ_MAX_BYTES) throw tooLarge(whole.length);
    return whole;
  }
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    if (received > READ_MAX_BYTES) {
      try { drop(reader.cancel()); } catch { /* already gone */ }
      throw tooLarge(received);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(received);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return all;
}
// A JSON body parsed after a read under READ_MAX_BYTES (a response with no
// body stream and no arrayBuffer, a stub, is read with its own json()).
async function jsonOf(r) {
  if (!(r?.body && typeof r.body.getReader === "function") && typeof r?.arrayBuffer !== "function") return r.json();
  return JSON.parse(new TextDecoder().decode(await boundedBytesOf(r)));
}
// A text body (a failed answer's) read under READ_MAX_BYTES the same way (a
// stub with no body stream and no arrayBuffer is read with its own text()).
async function bodyTextOf(r) {
  if (!(r?.body && typeof r.body.getReader === "function") && typeof r?.arrayBuffer !== "function") return typeof r?.text === "function" ? String(await r.text()) : "";
  return new TextDecoder().decode(await boundedBytesOf(r));
}

async function shedRetryWaitMs(r) {
  if (!r || r.status !== 503) return null;
  const header = r.headers && typeof r.headers.get === "function" ? r.headers.get("retry-after") : null;
  let seconds = header != null && String(header).trim() !== "" ? Number(header) : NaN;
  if (!Number.isFinite(seconds)) {
    try {
      const body = await jsonOf(typeof r.clone === "function" ? r.clone() : r);
      seconds = Number(body && body.retryAfterSeconds);
    } catch { seconds = NaN; }
  }
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, DISCOVERY_MAX_WAIT_MS);
}

// Resolves with the 2xx response, or throws `${label}: HTTP <status>` (plus
// "after N attempts" when it retried, and the server's `error` text) with
// `.status`, `.body` and `.attempts` set.
// `init` may be a function, so each attempt gets its own timeout signal.
async function discoveryFetch(fetchImpl, label, url, init) {
  let r;
  let attempts = 0;
  for (;;) {
    attempts++;
    const i = (typeof init === "function" ? init() : init) || {};
    r = await fetchImpl(url, { ...i, headers: { "User-Agent": USER_AGENT, ...(i.headers || {}) } });
    if (r.ok) return r;
    if (attempts >= DISCOVERY_ATTEMPTS) break;
    const wait = await shedRetryWaitMs(r);
    if (wait == null) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  const err = await responseError(`${label}: HTTP ${r.status}${attempts > 1 ? ` after ${attempts} attempts` : ""}`, r);
  err.attempts = attempts;
  throw err;
}

// The server's own answer to a failed request, on the thrown error: its
// `error` text joins the message, and `.status` and `.body` (the parsed JSON,
// else the text, at most ERROR_BODY_MAX characters) are set, so a caller sees
// why the call failed (a refusal, a limit, a missing parameter).
const ERROR_BODY_MAX = 4000;
async function responseError(message, r) {
  let text = "";
  try { text = await bodyTextOf(r); } catch { text = ""; }
  text = text.slice(0, ERROR_BODY_MAX);
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  const said = body && typeof body === "object" && typeof body.error === "string" ? body.error.slice(0, 500) : (!body ? text.trim().slice(0, 300) : "");
  const err = new Error(said ? `${message}: ${said}` : message);
  err.status = r?.status;
  err.body = body ?? (text || null);
  return err;
}

/** A request that got no answer, in words: the address, why, and what to do next. */
export function noAnswerError(e, upstream) {
  const why = e?.name === "TimeoutError" ? "timed out" : e?.cause?.code || e?.cause?.message || e?.message || String(e);
  return new Error(`no answer from ${upstream} (${String(why).slice(0, 160)}). Check the address (--upstream, or ${URL_NAMES[0]}) and this computer's connection`, { cause: e });
}

export async function loadRoutes(upstream, fetchImpl = fetch, { pricing = "metered" } = {}) {
  let r;
  try { r = await discoveryFetch(fetchImpl, "GET /v1/models", `${upstream}/v1/models`, () => ({ headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) })); } catch (e) { throw e?.status ? e : noAnswerError(e, upstream); }
  return routesFromCatalog(await jsonOf(r), { pricing });
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n > limit) { reject(new Error("body too large")); req.destroy(); return; } chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// The x402 offer keys a refusal body may carry beside its own fields.
const OFFER_KEYS = ["x402Version", "resource", "accepts", "extensions"];
const text = (v) => (typeof v === "string" && v.trim() ? v : null);

// A write that waits for a slow client: the next read of the upstream starts
// only once the socket has drained (or closed), so nothing piles up here.
function writeOut(res, data) {
  if (res.destroyed || res.write(data) !== false) return undefined;
  return new Promise((resolve) => {
    const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
    res.once("drain", done);
    res.once("close", done);
  });
}

/** An upstream error body that carries an x402 offer (a numeric x402Version),
 *  as an OpenAI-shaped error: the explanation (a problem's detail, else the
 *  hint, else the error sentence) as error.message, the retry class or reason as
 *  error.code, the refusal's own fields beside it, and no offer. Null for any
 *  other body, which the caller relays unchanged. */
export function refusalAsOpenAIError(status, doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || typeof doc.x402Version !== "number") return null;
  const ours = { ...doc };
  for (const k of OFFER_KEYS) delete ours[k];
  const { error, ...fields } = ours;
  const message = text(fields.detail) || text(fields.hint) || text(error) || text(fields.title) || `Agent402 answered HTTP ${status}`;
  return {
    error: { message, type: status === 402 ? "payment_required" : "upstream_error", code: text(fields.retry) || text(fields.reason) || null },
    ...fields,
  };
}

/** The same refusal in the Anthropic error shape ({type:"error", error:{type,
 *  message}}), which Anthropic clients read their error text from. Null for any
 *  other body, which the caller relays unchanged. */
export function refusalAsAnthropicError(status, doc) {
  const o = refusalAsOpenAIError(status, doc);
  if (!o) return null;
  const { error, ...fields } = o;
  return { type: "error", error: { type: status === 402 ? "payment_required" : "api_error", message: error.message }, ...fields };
}

// The gateway's metered Anthropic Messages route: quoted per request from the
// body, any model id the gateway lists (dated Claude ids resolve to the live one).
export const MESSAGES_UPSTREAM_PATH = "/v1/metered/messages";

// The gateway's Responses route per tier (src/tools/llm-responses-kit.js
// RESPONSES_PATH_BY_TIER); a route whose tier is not here has no Responses route.
export const RESPONSES_PATH_BY_TIER = Object.freeze({
  "v1-chat-nano": "/v1/nano/responses",
  "v1-chat-auto": "/v1/auto/responses",
  "v1-chat": "/v1/responses",
  "v1-chat-pro": "/v1/pro/responses",
  "v1-chat-premium": "/v1/premium/responses",
  "v1-chat-metered": "/v1/metered/responses",
});

/** The alias a coding harness can name in place of a model id. */
export const DEFAULT_MODEL_ALIAS = "default";

// What a coding agent sends before its first word: a long system prompt and
// tool schemas (the same measure the OpenClaw primary uses).
const CODING_MIN_INPUT_CHARS = 80_000;

/** The route "default" names: the cheapest listed model that fits a coding
 *  agent's prompt (defaultPrimary), or null when none does. */
export function defaultRoute(table) {
  return defaultPrimary(table, { minInputChars: CODING_MIN_INPUT_CHARS });
}

// What paid for a request whose answer did not arrive, kept this long: the
// server keeps an answer for ten minutes under the payment that bought it.
const UNREAD_MS = 10 * 60 * 1000;
const UNREAD_MAX = 200;
const BROKEN = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_RES_CONTENT_LENGTH_MISMATCH"]);
const connectionBroke = (e) => { for (let i = 0, x = e; i < 5 && x; i++, x = x.cause) if (BROKEN.has(x.code)) return true; return false; };
/** The header that carries a signed payment as it was signed. */
const paymentHeader = (p) => ({ [p.x402Version === 1 ? "X-PAYMENT" : "PAYMENT-SIGNATURE"]: Buffer.from(JSON.stringify(p)).toString("base64") });
/** Whether a failed answer says how the payment ended: not charged, or used. */
async function saysSettled(r) {
  try {
    const b = JSON.parse(await bodyTextOf(r.clone()));
    return b?.charged === false || b?.error?.charged === false || (r.status === 409 && b?.reason === "consumed");
  } catch { return false; }
}
/** Whether a 402 asks for the payment already sent, once more: its transfer may still land. */
async function asksSamePayment(r) {
  try {
    const b = JSON.parse(await bodyTextOf(r.clone())), said = b?.error && typeof b.error === "object" ? { ...b, ...b.error } : b;
    return said?.retry === "same-payment" || /^settlement-(?:unconfirmed|pending)$/.test(String(said?.reason || ""));
  } catch { return false; }
}
/** What a request is told that was paid for, or may have been, and got no answer. */
function lostText({ credits, sent, stream, until }) {
  const by = new Date(until).toISOString();
  if (credits && stream) return "The credits key was sent, so the call may have been charged: your balance page shows it. A streamed answer is not kept, so it cannot be sent again: sending the request again is a new call.";
  if (credits) return `The credits key was sent, so the call may have been charged. Send the same request again before ${by}: it is charged once at most, and an answer already paid for is returned if it was kept.`;
  if (sent) return `A payment was sent, so it may have been taken. Send the same request again before ${by}: it carries the same payment, never a second one${stream ? "; a streamed answer that was already paid for is not kept, and is then refused as used, not charged again" : ", and an answer already paid for is returned if it was kept"}.`;
  return `The payment fetch may have paid. Send the same request again before ${by}: it carries the same Idempotency-Key, which returns an answer already paid for with a plain wallet's USDC signature on an EVM network; on another network it may pay a second time.`;
}

// A refusal this package's own payment step made (a cap, an accept it will not
// sign): every such message starts with the package name or the guard's own.
const OWN_REFUSAL = /^(?:agent402-model-provider: |spending guard: )/;
function ownRefusal(e) {
  for (let x = e, i = 0; x && i < 4; x = x.cause, i++) {
    const m = String(x?.message || "");
    const at = m.search(/agent402-model-provider: |spending guard: /);
    if (at >= 0 && OWN_REFUSAL.test(m.slice(at))) return m.slice(at);
  }
  return null;
}

// Each client wire's own error shapes: mapRefusal turns an upstream refusal
// that carries an offer into the wire's error; error(type, message) is an
// error the proxy makes itself (a refused redirect, an unreachable upstream).
const OPENAI_WIRE = { mapRefusal: refusalAsOpenAIError, error: (type, message, code) => ({ error: { message, type, ...(code ? { code } : {}) } }) };
const ANTHROPIC_WIRE = { mapRefusal: refusalAsAnthropicError, error: (type, message) => ({ type: "error", error: { type, message } }) };

/** A credits key as people paste it: the spaces and quotes around it and a leading "Bearer" are dropped. */
export const cleanCreditsKey = (raw) => {
  const v = String(raw ?? "");
  if (v.length > 512) return v;
  const bare = (t) => t.replace(/^[\s"'`\u201c\u201d\u2018\u2019]+|[\s"'`\u201c\u201d\u2018\u2019]+$/g, "");
  return bare(bare(v).replace(/^bearer\s+/i, ""));
};
/** Whether a value has a credits key's form (what `setup` accepts). */
export const isCreditsKeyForm = (key) => /^a402_[A-Za-z0-9_-]{16,80}$/.test(String(key ?? ""));
/** ": it has a space ..." for a pasted key with one inside it, else "". */
export const keySpaceNote = (key) => (/\s/.test(String(key ?? "")) ? ": it has a space or a line break inside it" : "");
const UNCONFIGURED = "No payment method configured. Set AGENT402_CREDITS_KEY to a prepaid credits key (bought by card), or run `agent402-model-provider start` (it generates a spending wallet on first run and prints the address to fund), or set AGENT402_WALLET_KEY.";
const badKeyText = (key) => `The credits key set here is not one (a402_ and the characters after it)${keySpaceNote(key)}, so nothing was sent or paid. Copy the whole key again into AGENT402_CREDITS_KEY, or run \`agent402-model-provider setup --credits-key -\`.`;
const SIGNER_MISSING = "Refused before any payment: a spending cap is set and the proxy was given a payment fetch without its x402 client, so the cap cannot be enforced on the signed amount. Nothing was paid.";

const json = (res, status, obj, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(obj));
};

/**
 * @param {object} o
 * @param {string} [o.upstream]      gateway origin (default https://agent402.tools)
 * @param {string} [o.creditsKey]    prepaid credits key (a402_...)
 * @param {Function} [o.payFetch]    x402-paying fetch for wallet payment
 * @param {Function} [o.fetch]       plain fetch (tests inject one)
 * @param {number} [o.port]          0 = ephemeral
 * @param {string} [o.host]          default 127.0.0.1 (loopback only: anyone who can reach the port spends your key)
 * @param {Map} [o.routes]           pre-loaded routes (tests); else loaded from upstream
 * @param {"metered"|"flat"} [o.pricing]  metered (default): explicit models pay per-request quotes; flat: home tiers
 * @param {(msg:string)=>void} [o.log]
 */
export async function startProxy({ upstream = DEFAULT_UPSTREAM, creditsKey = null, payFetch = null, x402Client = null, maxPerCallUsd = DEFAULT_MAX_PER_CALL_USD, dailyLimitUsd = null, spendFile = null, fetch: fetchImpl = fetch, port = 0, host = "127.0.0.1", routes = null, pricing = "metered", log = () => {} } = {}) {
  upstream = stripTrailingSlashes(upstream);
  pricing = pricing === "flat" ? "flat" : "metered";
  const cleaned = typeof creditsKey === "string" ? cleanCreditsKey(creditsKey) : "";
  const key = isCreditsKeyForm(cleaned) ? cleaned : null;
  // A key was set and is not one: calls say so, never "no payment method".
  const unpaidReason = cleaned && !key ? badKeyText(cleaned) : UNCONFIGURED;
  const paid = key ? fetchImpl : payFetch;
  const mode = key ? "credits" : payFetch ? "x402" : "unpaid";
  // Caps on what the wallet signs (x402 only).
  const caps = { perCallUsd: capValue(maxPerCallUsd), dailyUsd: capValue(dailyLimitUsd) };
  const signer = x402Client || (payFetch && payFetch.x402Client) || null;
  const book = createSpendBook({ file: spendFile });
  let signerMissing = false;
  if (mode === "x402" && capsSet(caps)) {
    if (signer) guardSpend(signer, { ...caps, book });
    else signerMissing = true;
  }
  if (signerMissing) log("[agent402-model-provider] a spending cap is set and the payment fetch came without its x402 client, so paid calls are refused before any payment. Pass { x402Client } beside { payFetch }, or set both caps to \"off\".");
  // The payment each request signs, seen as it is signed, so a request whose
  // answer is lost can send it again as it was.
  const signing = new AsyncLocalStorage();
  signer?.onAfterPaymentCreation?.(async ({ paymentPayload } = {}) => { const c = signing.getStore(); if (c) c.payment = paymentPayload || null; });
  const unread = new OwedAnswers(UNREAD_MAX); // by the request, hashed: { payment, idem, until }
  let table = routes || await loadRoutes(upstream, fetchImpl, { pricing });
  const resolveModel = (id) => (id === DEFAULT_MODEL_ALIAS && !table.has(id) ? defaultRoute(table) : table.get(id)) || null;
  const stats = { requests: 0, forwarded: 0, errors: 0, startedAt: new Date().toISOString() };

  // Pays and forwards one call. Streams pass through byte for byte; a refused
  // paid call's offer-carrying JSON body is answered in the client wire's own
  // error shape (wire.mapRefusal); every other upstream body is relayed as sent.
  // `customNames` (Responses only): the custom tools sent up as functions,
  // whose calls are turned back into custom_tool_call items on a 200.
  async function forward(req, res, endpoint, outbound, extraHeaders, wire, customNames = null) {
    const clientIdem = typeof req.headers["idempotency-key"] === "string" && /^[\w.:-]{8,128}$/.test(req.headers["idempotency-key"]) ? req.headers["idempotency-key"] : null;
    const payload = JSON.stringify(outbound), stream = outbound.stream === true;
    const askKey = createHash("sha256").update(`${endpoint}\n${clientIdem || ""}\n${payload}`).digest("hex");
    // A client's own key names one purchase; without one, each lost answer is
    // collected by one repeat.
    const owed = clientIdem ? unread.peek(askKey) : unread.take(askKey);
    if (owed) res.once("close", () => unread.release(owed));
    const ctx = { payment: owed?.payment || null };
    const idem = owed?.idem || clientIdem || randomUUID();
    // From here to the last byte handed to the client, what paid is kept.
    const sentAt = Date.now(); // the ten minutes are counted from the first send, never from the failure
    const keep = () => {
      if (key ? stream : !ctx.payment && signer) return null; // a credits stream is not kept there; no payment left
      return unread.keep(askKey, { payment: ctx.payment, idem, until: owed?.until ?? sentAt + UNREAD_MS });
    };
    const headers = { "content-type": "application/json", accept: req.headers.accept || "application/json", "idempotency-key": idem, "user-agent": USER_AGENT, ...extraHeaders };
    if (key) headers.authorization = `Bearer ${key}`;
    // A paid request never follows a redirect: followed, it would pay another
    // origin's 402 or carry a signature (or the credits key) to another host.
    const init = (extra = {}) => ({ method: "POST", headers: { ...headers, ...extra }, body: payload, redirect: "manual", signal: AbortSignal.timeout(300_000) });
    // A client that hangs up before a whole answer is still owed it.
    let answered = false;
    if (!stream) res.once("close", () => { if (!answered && !res.writableFinished) keep(); });
    let up;
    for (let again = false; ; again = true) {
      try {
        up = ctx.payment ? await fetchImpl(`${upstream}${endpoint}`, init(paymentHeader(ctx.payment))) : await signing.run(ctx, () => paid(`${upstream}${endpoint}`, init()));
        if (!stream) up = await wholeAnswer(up, { cap: READ_MAX_BYTES });
        break;
      } catch (e) {
        if (ownRefusal(e)) throw e;
        if (!key && signer && !ctx.payment) {
          if (!connectionBroke(e) && e?.name !== "TimeoutError" && !/^fetch failed$/i.test(String(e?.message))) throw e;
          throw Object.assign(new Error(`${noAnswerError(e, upstream).message}. No payment was sent, so nothing was paid.`, { cause: e }), { lost: true });
        }
        if (!again && connectionBroke(e) && (key ? !stream : ctx.payment)) continue;
        const row = keep();
        throw Object.assign(new Error(`${noAnswerError(e, upstream).message}. ${lostText({ credits: Boolean(key), sent: Boolean(ctx.payment), stream, until: row?.until ?? Date.now() })}`, { cause: e }), { lost: true });
      }
    }
    // Its outcome is still open on a fault of the server's that does not say,
    // while the first copy runs, or while its transfer may still land; any other answer settles it.
    const open = !up.ok && (up.status >= 500 || up.status === 409 || (up.status === 402 && await asksSamePayment(up))) && !(await saysSettled(up));
    if (open) keep(); else if (stream || !res.destroyed) unread.end(askKey, idem); else if (unread.has(askKey, idem)) keep();
    answered = !up.ok;
    // A payment kept from before that no longer pays and was not taken: the
    // request is made anew, with one of its own.
    if (owed?.payment && up.status === 402 && !open) return forward(req, res, endpoint, outbound, extraHeaders, wire, customNames);
    if (up.type === "opaqueredirect" || (up.status >= 300 && up.status < 400)) {
      stats.errors++;
      const loc = up.headers.get("location");
      const to = loc ? new URL(loc, `${upstream}${endpoint}`).href : null;
      return json(res, 502, wire.error("upstream_redirect_refused", `refused to follow a redirect on a paid call: ${upstream}${endpoint} answered HTTP ${up.status || "redirect"}${to ? ` pointing to ${to}` : ""}. Paid requests never follow redirects${to ? `; if that is the address you meant, set the upstream to ${new URL(to).origin}` : ""}.`));
    }
    stats.forwarded++;
    const passthrough = {};
    // payment-response / x-payment-response carry the x402 settlement receipt
    // (v2 / v1); payment-receipt is MPP's. The client sees what it paid.
    for (const h of ["content-type", "x-credits-balance", "payment-response", "x-payment-response", "payment-receipt", "x-cache", "cache-control"]) { const v = up.headers.get(h); if (v) passthrough[h] = v; }
    if (!up.ok && /json/i.test(passthrough["content-type"] || "")) {
      const raw = await bodyTextOf(up);
      let doc = null;
      try { doc = JSON.parse(raw); } catch { /* not JSON after all: relayed as sent */ }
      const mapped = wire.mapRefusal(up.status, doc);
      if (mapped) {
        const { "content-type": _ct, ...rest } = passthrough;
        return json(res, up.status, mapped, rest);
      }
      res.writeHead(up.status, passthrough);
      return res.end(raw);
    }
    if (customNames && customNames.size && up.ok && up.body) {
      if (/text\/event-stream/i.test(passthrough["content-type"] || "")) {
        res.writeHead(up.status, passthrough);
        const tr = createResponsesStreamTranslator(customNames);
        const dec = new TextDecoder();
        const reader = up.body.getReader();
        req.on("close", () => { reader.cancel().catch(() => {}); });
        // An event with no end in sight stops the read and breaks the client's
        // stream (its headers are gone): a cut answer never reads as a whole one.
        try {
          for (;;) { const { done, value } = await reader.read(); if (done) break; const out = tr.push(dec.decode(value, { stream: true })); if (out) await writeOut(res, out); }
          const tail = tr.push(dec.decode()) + tr.end();
          if (tail) await writeOut(res, tail);
        } catch (e) {
          reader.cancel().catch(() => {});
          if (e?.code !== "STREAM_EVENT_TOO_LARGE") throw e;
          stats.errors++;
          log(`[agent402-model-provider] ${endpoint}: ${e.message}`);
          return res.destroy();
        }
        return res.end();
      }
      if (/json/i.test(passthrough["content-type"] || "")) {
        const raw = await bodyTextOf(up);
        let doc = null;
        try { doc = JSON.parse(raw); } catch { /* relayed as sent */ }
        res.writeHead(up.status, passthrough);
        return res.end(doc ? JSON.stringify(translateResponsesAnswer(doc, customNames)) : raw);
      }
    }
    res.writeHead(up.status, passthrough);
    if (!up.body) return res.end();
    const reader = up.body.getReader();
    req.on("close", () => { reader.cancel().catch(() => {}); });
    // Its headers are gone: a stream cut on the way breaks the client's
    // connection (the catch around forward), so it never reads as whole.
    for (;;) { const { done, value } = await reader.read(); if (done) break; await writeOut(res, Buffer.from(value)); }
    return res.end();
  }

  // forward() is awaited inside the try below, so a payment fetch that throws
  // (an unreachable upstream, a refused signature) answers a 502 in the wire's
  // own shape instead of escaping as an unhandled rejection.
  const server = createServer(async (req, res) => {
    stats.requests++;
    const url = new URL(req.url, "http://localhost");
    try {
      if (req.headers.origin !== undefined) {
        return json(res, 403, { error: { message: "Browser-origin requests are refused: this proxy spends a payment key and answers native clients only.", type: "forbidden" } });
      }
      const hostName = String(req.headers.host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
      if (hostName && !["127.0.0.1", "localhost", "::1"].includes(hostName)) {
        return json(res, 403, { error: { message: `Host "${hostName.slice(0, 64)}" is not loopback; refused.`, type: "forbidden" } });
      }
      if (req.method === "GET" && url.pathname === "/health") {
        return json(res, 200, { ok: true, upstream, mode, pricing, models: table.size, stats, ...(mode === "x402" ? { caps: { perCallUsd: Number.isFinite(caps.perCallUsd) ? caps.perCallUsd : "off", dailyUsd: Number.isFinite(caps.dailyUsd) ? caps.dailyUsd : "off", signedTodayUsd: book.spentToday(), ...(signerMissing ? { refusing: "x402_client_required" } : {}) } } : {}) });
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        const d = defaultRoute(table);
        const rows = [...table.values()].filter((r) => !r.stealth).map((r) => ({ id: r.id, object: "model", owned_by: "agent402", agent402: { endpoint: r.endpoint, priceUsd: r.priceUsd, tier: r.tier, metered: !!r.metered } }));
        if (d) rows.unshift({ id: DEFAULT_MODEL_ALIAS, object: "model", owned_by: "agent402", agent402: { alias: d.id, endpoint: d.endpoint, priceUsd: d.priceUsd, tier: d.tier, metered: !!d.metered } });
        return json(res, 200, { object: "list", data: rows });
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const raw = await readBody(req);
        let body;
        try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { return json(res, 400, { error: { message: "Request body must be JSON", type: "invalid_request_error" } }); }
        const requested = typeof body.model === "string" && body.model.trim() ? body.model.trim().replace(/^agent402\//, "") : AUTO_ID;
        const route = resolveModel(requested);
        if (!route) {
          return json(res, 400, { error: { message: `Unknown model "${requested}". Use "${DEFAULT_MODEL_ALIAS}", "auto" or an id from GET /v1/models (${table.size} available).`, type: "invalid_request_error", code: "model_not_found" } });
        }
        if (!paid) {
          return json(res, 402, { error: { message: unpaidReason, type: "payment_required", code: "agent402_unconfigured" }, topup: `${upstream}/credits`, priceUsd: route.priceUsd });
        }
        if (signerMissing) return json(res, 402, OPENAI_WIRE.error("payment_required", SIGNER_MISSING, "x402_client_required"));
        const outbound = { ...body };
        if (route.id === AUTO_ID) delete outbound.model; else outbound.model = route.id;
        return await forward(req, res, route.endpoint, outbound, {}, OPENAI_WIRE);
      }
      if (req.method === "POST" && url.pathname === "/v1/responses") {
        const raw = await readBody(req);
        let body;
        try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { return json(res, 400, { error: { message: "Request body must be JSON", type: "invalid_request_error" } }); }
        const requested = typeof body.model === "string" && body.model.trim() ? body.model.trim().replace(/^agent402\//, "") : DEFAULT_MODEL_ALIAS;
        const route = resolveModel(requested);
        const path = route && (route.responsesEndpoint || RESPONSES_PATH_BY_TIER[route.tier]);
        if (!route || !path) {
          return json(res, 400, { error: { message: `Unknown model "${requested}". Use "${DEFAULT_MODEL_ALIAS}" or an id from GET /v1/models (${table.size} available).`, type: "invalid_request_error", code: "model_not_found" } });
        }
        let translated;
        try { translated = translateResponsesRequest(body); } catch (e) {
          if (e?.statusCode === 400) return json(res, 400, { error: { message: e.message, type: "invalid_request_error", code: "unsupported_tool_type" } });
          throw e;
        }
        body = translated.body;
        if (!paid) return json(res, 402, { error: { message: unpaidReason, type: "payment_required", code: "agent402_unconfigured" }, topup: `${upstream}/credits`, priceUsd: route.priceUsd });
        if (signerMissing) return json(res, 402, OPENAI_WIRE.error("payment_required", SIGNER_MISSING, "x402_client_required"));
        const outbound = { ...body };
        if (route.id === AUTO_ID) delete outbound.model; else outbound.model = route.id;
        return await forward(req, res, path, outbound, {}, OPENAI_WIRE, translated.customNames);
      }
      if (req.method === "POST" && url.pathname === "/v1/messages") {
        const raw = await readBody(req);
        let body;
        try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { return json(res, 400, { type: "error", error: { type: "invalid_request_error", message: "Request body must be JSON" } }); }
        if (typeof body.model !== "string" || !body.model.trim()) {
          return json(res, 400, { type: "error", error: { type: "invalid_request_error", message: "\"model\" is required (any id from GET /v1/models, or a Claude id such as claude-sonnet-5)" } });
        }
        if (!paid) {
          return json(res, 402, { type: "error", error: { type: "payment_required", message: unpaidReason } });
        }
        if (signerMissing) return json(res, 402, ANTHROPIC_WIRE.error("payment_required", SIGNER_MISSING));
        const outbound = { ...body, model: body.model.trim().replace(/^agent402\//, "") };
        const extra = {};
        for (const h of ["anthropic-version", "anthropic-beta"]) { const v = req.headers[h]; if (typeof v === "string" && v.length <= 512) extra[h] = v; }
        return await forward(req, res, MESSAGES_UPSTREAM_PATH, outbound, extra, ANTHROPIC_WIRE);
      }
      return json(res, 404, { error: { message: `No route for ${req.method} ${url.pathname}`, type: "invalid_request_error" } });
    } catch (e) {
      stats.errors++;
      // A thrown message is the payment fetch's or the network's own text,
      // so the credits key is cut out of it before it is logged or answered.
      const msg = key ? String(e?.message || e).split(key).join("[redacted]") : String(e?.message || e);
      log(`[agent402-model-provider] ${req.method} ${url.pathname}: ${msg}`);
      const wire = url.pathname === "/v1/messages" ? ANTHROPIC_WIRE : OPENAI_WIRE;
      // A payment this package refused to sign or send (a cap): a 402 that
      // says so, never an upstream error. Nothing was paid.
      const own = ownRefusal(e);
      if (own && !res.headersSent) return json(res, 402, wire.error("payment_required", `${own.slice(0, 400)}`, "spending_cap"));
      if (!res.headersSent && e?.lost) return json(res, 502, wire.error("upstream_error", `Upstream error: ${msg}`));
      if (!res.headersSent) return json(res, 502, wire.error("upstream_error", /^fetch failed$/i.test(msg) || e?.name === "TimeoutError" ? `Upstream error: ${key ? noAnswerError(e, upstream).message.split(key).join("[redacted]") : noAnswerError(e, upstream).message}` : `Upstream error: ${msg.slice(0, 200)}`));
      res.destroy();
    }
  });

  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const actualPort = server.address().port;
  const baseUrl = `http://${host}:${actualPort}`;
  log(`[agent402-model-provider] proxy on ${baseUrl}/v1 -> ${upstream} (${mode}, ${pricing} pricing, ${table.size} models)`);
  return {
    baseUrl, port: actualPort, mode, upstream, pricing,
    caps: { ...caps }, refusingPaid: signerMissing, signedTodayUsd: () => book.spentToday(),
    defaultModel: () => defaultRoute(table)?.id || null,
    stats: () => ({ ...stats }),
    refreshModels: async () => { table = await loadRoutes(upstream, fetchImpl, { pricing }); return table.size; },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
