// agent402-stream-tools (formerly agent402-ai-sdk): Agent402 tools for use with
// the AI SDK by Vercel, which the agent can pick up directly. Four meta tools, all free to discover:
//
//   agent402_find:    local catalog resolver  (GET /api/find)
//   agent402_route:   cross-seller x402 router  (POST /api/route)
//   agent402_call:    call a tool by slug, auto-pays (PoW free / x402 paid)
//   agent402_about:   service manifest  (GET /.well-known/x402)
//
// Why four and not "one tool per slug"? Frameworks balk at registering 500+
// tools at once and the LLM can't reason over that many entries. Routing-as-
// discovery means the LLM picks a task, the router picks the seller, and the
// caller handles payment.
//
//   import { agent402Tools } from "agent402-stream-tools";
//   const tools = await agent402Tools();              // free tier (PoW)
//   // or, for wallet-required tools, supply an x402 fetch and the x402
//   // client it wraps (the caps hold to the amount signed; with a cap set,
//   // the $5 default included, a paid call without it is refused):
//   const tools = await agent402Tools({ fetch: payFetch, x402Client: payClient });
//
//   const { text } = await generateText({ model, tools, prompt: "..." });
//
// `agent402ToolSpecs()` returns the same four entries as framework-agnostic
// specs (plain JSON Schemas, plain async `execute`). Useful if you don't want
// the `ai` dep, or if you're wrapping the tools yourself.
//
// Implementation note: we inline the proof-of-work solver + call orchestration
// (~30 LoC) instead of depending on agent402-client at runtime, so this package
// stays zero-dep beyond its (optional) framework peers. The known-asset table
// that prices a 402 ships beside it (known-assets.js, the same file
// agent402-client ships).
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { quoteOf, acceptUsd, knownAsset, guardSigning } from "./known-assets.js";
import { payMppChallenge, mppChallengesOf, isMppClient, TEMPO_DOLLAR_TOKENS, mppChallengeUsd } from "./mpp-guard.js";
export { TEMPO_DOLLAR_TOKENS, mppChallengeUsd };

const DEFAULT_BASE = "https://agent402.tools";
// Keep in lockstep with package.json: the User-Agent product token that names
// this package on every call it sends.
const USER_AGENT = "agent402-stream-tools/0.5.2";

// Discovery reads (catalog, find, route, manifest, a proof-of-work challenge)
// settle nothing, so a 503 the server sheds under load is safe to repeat. It
// is retried only when it names its own delay (a Retry-After header or a
// retryAfterSeconds body field), at most DISCOVERY_ATTEMPTS tries in all,
// each wait capped at DISCOVERY_MAX_WAIT_MS. A paid call never goes through
// here: a repeat of one could settle twice.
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
/** A delivered answer as the tool's output: the parsed JSON for a JSON
 *  answer (or one with no content type, as before); for any other answer (an
 *  image, audio, a zip) its bytes as { contentType, encoding: "base64", data,
 *  size }, and for a textual one (a CSV) { contentType, text }, so a paid
 *  binary answer is never lost to a JSON parse after it was paid for. */
/** The most bytes an answer is read to, JSON or not, the ceiling
 *  agent402-client reads an answer under (its DEFAULT_MAX_RESPONSE_BYTES,
 *  96 MB): a larger answer is refused as it arrives, never held whole. */
export const MAX_ANSWER_BYTES = READ_MAX_BYTES;
async function answerBytesOf(r) {
  const b = await boundedBytesOf(r);
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
}
async function answerOf(r) {
  const type = String(r?.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!type || type === "application/json" || type.endsWith("+json") || typeof r?.arrayBuffer !== "function") return jsonOf(r);
  const bytes = await answerBytesOf(r);
  if (/^(text\/|application\/(xml|javascript|x-ndjson|yaml|x-yaml)$)|\+xml$/.test(type)) {
    // A textual answer that is JSON (a server or proxy that labels JSON as
    // text) is the parsed object, as it was before bytes were kept.
    const text = bytes.toString("utf8");
    try { return JSON.parse(text); } catch { return { contentType: type, text }; }
  }
  return { contentType: type, encoding: "base64", data: bytes.toString("base64"), size: bytes.length };
}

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

const leadingZeroBits = (buf) => {
  let n = 0;
  for (const b of buf) {
    if (b === 0) { n += 8; continue; }
    n += Math.clz32(b) - 24;
    break;
  }
  return n;
};

// A challenge the server sends is checked before any work: a difficulty above
// MAX_POW_DIFFICULTY bits (the most an Agent402 server asks, and what
// agent402-client accepts) is refused, so a server cannot hold this process
// in a search with no end, and the search stops after MAX_POW_TRIES_FACTOR
// times the expected count of hashes. It yields to the event loop between
// slices, so the host process keeps answering while it solves.
export const MAX_POW_DIFFICULTY = 28;
const MAX_POW_TRIES_FACTOR = 64;
const POW_SLICE = 4096;

// Solve a proof-of-work challenge (from /api/pow/challenge) into the
// X-Pow-Solution header value the paywall expects.
async function solvePow(pow) {
  const { challenge, difficulty, token } = pow || {};
  if (typeof challenge !== "string" || challenge.length === 0 || challenge.length > 512) throw new Error("proof-of-work challenge must be a string of 1 to 512 characters");
  if (typeof difficulty !== "number" || !Number.isInteger(difficulty) || difficulty < 0 || difficulty > MAX_POW_DIFFICULTY) {
    throw new Error(`proof-of-work difficulty ${JSON.stringify(difficulty)} is refused: this package solves a whole number of bits from 0 to ${MAX_POW_DIFFICULTY}`);
  }
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) throw new Error("proof-of-work token must be a string of 1 to 4096 characters");
  const maxTries = MAX_POW_TRIES_FACTOR * 2 ** difficulty;
  for (let nonce = 0; nonce < maxTries; nonce++) {
    if (leadingZeroBits(createHash("sha256").update(`${challenge}:${nonce}`).digest()) >= difficulty) return `${token}:${nonce}`;
    if (nonce % POW_SLICE === POW_SLICE - 1) await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`proof-of-work search stopped after ${maxTries} hashes without a ${difficulty}-bit solution: the challenge is not solvable as stated`);
}

// Spending caps for the payment fetch. The per-call ceiling is on by default
// at DEFAULT_MAX_PER_CALL_USD (agent402-client's default, which covers every
// fixed price in the catalog); 0, "off" or null turns it off. dailyLimitUsd
// is opt-in: a rolling 24-hour total for this set of tools.
//
// Under a cap (or with no payment fetch) this package pays itself, over its
// own fetch, with the signers it is given, and the payment fetch is never
// handed such a call: its own request draws its own 402, and an MPP push
// payment is broadcast before any header leaves.
//   x402Client  the @x402/core client: the 402 that is priced is the one that
//               is paid. A guard on the client holds every accept it may sign
//               to what the caps leave, refuses one it cannot price (from the
//               known-asset table in known-assets.js, never a decimals hint in
//               the challenge) and records what was signed.
//   mppClient   an mppx client (Mppx.create from mppx/client) or any signer with
//               createCredential(response): the 402's MPP charge is priced
//               (./mpp-guard.js) and checked against what the caps leave before
//               the signer is handed that one challenge, so a push-mode signer
//               is never called over a cap; a credential that names another
//               challenge or amount is not sent.
// A capped 402 with no signer for it is refused before any payment is sent,
// naming exactly what to pass (x402Client and/or mppClient) or the caps off.
// An unpaid 2xx answer (a free-mode server) is still used. With the caps off,
// the payment fetch pays as is. Every payment a call signs counts, and the
// ledger keeps one entry per call.
export const DEFAULT_MAX_PER_CALL_USD = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

function perCallCeilingOf(value, warn = (m) => console.warn(m)) {
  if (value === undefined) return DEFAULT_MAX_PER_CALL_USD;
  if (value === null) return null;
  const raw = typeof value === "string" ? value.trim().toLowerCase() : value;
  if (raw === "off" || raw === 0 || raw === "0") return null;
  const n = typeof raw === "number" ? raw : (typeof raw === "string" && raw !== "" ? Number(raw) : NaN);
  if (Number.isFinite(n) && n >= 0) return n;
  const shown = typeof value === "string" && value.length <= 16 ? JSON.stringify(value) : typeof value;
  warn(`[agent402-stream-tools] maxPerCallUsd ${shown} is not a USD amount, 0 or "off"; keeping the default ($${DEFAULT_MAX_PER_CALL_USD} per call)`);
  return DEFAULT_MAX_PER_CALL_USD;
}

function dailyLimitOf(value) {
  if (value === undefined || value === null || value === "off") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (Number.isFinite(n) && n >= 0) return n;
  // A typo never removes a limit the caller meant to set: nothing is paid
  // until it is fixed.
  return 0;
}

/** A refusal made before anything is paid, with the limit it hit. */
function spendingLimitError(message, fields) {
  const err = new Error(message);
  err.name = "SpendingLimitError";
  err.code = "SPENDING_LIMIT";
  Object.assign(err, fields);
  return err;
}

/**
 * Framework-agnostic tool specs. `execute(input)` returns the JSON result
 * (or throws on HTTP error).
 */
export function agent402ToolSpecs({ baseUrl = DEFAULT_BASE, fetch: payFetch, fetchImpl = globalThis.fetch, maxPerCallUsd, dailyLimitUsd, x402Client, mppClient } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("No fetch available: pass { fetchImpl } on Node < 18");
  // One ledger per set of tools: what its paid calls have committed in the
  // last 24 hours. signCtx tells the signing guard which call is signing.
  if (mppClient != null && !isMppClient(mppClient)) throw new TypeError("mppClient must be an mppx client (Mppx.create from mppx/client) or a signer with createCredential(response)");
  const spend = { maxPerCall: perCallCeilingOf(maxPerCallUsd), daily: dailyLimitOf(dailyLimitUsd), paid: [], signCtx: new AsyncLocalStorage(), client: null, mppClient: mppClient || null };
  // Registered once per set of tools, and only while a cap is set.
  if (x402Client != null && capsSet(spend)) { guardClient(spend, x402Client); spend.client = x402Client; }
  else if (payFetch && capsSet(spend) && !spend.mppClient) noClientNotice();
  const base = String(baseUrl).replace(/\/$/, "");
  const getJSON = async (path) => {
    const r = await discoveryFetch(fetchImpl, `GET ${path}`, `${base}${path}`);
    return jsonOf(r);
  };
  const postJSON = async (path, body) => {
    const r = await discoveryFetch(fetchImpl, `POST ${path}`, `${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return jsonOf(r);
  };
  return [
    {
      name: "agent402_find",
      description:
        "Resolve a task description to the best Agent402 tool: returns slug, route, price, input schema, and a ready example so you skip the explore step. Local catalog only; for cross-seller use agent402_route.",
      parametersJsonSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: 'What you want to do, e.g. "extract the article from this URL"' },
          limit: { type: "number", description: "Max results (default 5)" },
        },
        required: ["task"],
      },
      execute: ({ task, limit }) => getJSON(`/api/find?q=${encodeURIComponent(task)}&k=${limit || 5}`),
    },
    {
      name: "agent402_route",
      description:
        "Cross-seller x402 router: rank matching tools across every x402 seller (Agent402's catalog + other sellers auto-discovered from the Coinbase CDP Bazaar). Filters out unhealthy sellers and chooses among the sellers listed for the task. include='external' excludes Agent402 itself. Use it as a neutral discovery API over the rest of the ecosystem.",
      parametersJsonSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: 'Task description, e.g. "ocr image to text"' },
          top: { type: "number", description: "Max results (default 5)" },
          include: { type: "string", enum: ["all", "external", "local"], description: "all (default) | external (exclude Agent402) | local (Agent402 only)" },
        },
        required: ["query"],
      },
      execute: ({ query, top, include }) => postJSON(`/api/route`, { query, top: top || 5, include: include || "all" }),
    },
    {
      name: "agent402_call",
      description:
        "Call an Agent402 tool by slug. Pays automatically: pure-CPU tools settle via built-in proof-of-work (no wallet), wallet-only tools settle via the payment-wrapped fetch you configured, on whichever chain its signer pays. Returns the parsed JSON result.",
      parametersJsonSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: 'Tool slug, e.g. "hash" or "extract"' },
          params: { type: "object", description: "Tool input, matching the tool's inputSchema (use agent402_find to discover)" },
        },
        required: ["slug"],
      },
      execute: async ({ slug, params }) => callTool({ base, slug, params: params || {}, payFetch, fetchImpl, spend }),
      // A copy of the rolling 24-hour ledger (one entry per paid call), for tests.
      [Symbol.for("agent402.spendLedger")]: () => spend.paid.map((p) => ({ ...p })),
    },
    {
      name: "agent402_about",
      description:
        "Return the Agent402 service manifest (/.well-known/x402): identity, payment options (x402 networks + proof-of-work), capability map, MCP connector, the neutral cross-seller discovery surface, and trust signals.",
      parametersJsonSchema: { type: "object", properties: {} },
      execute: () => getJSON(`/.well-known/x402`),
    },
  ];
}

const capsSet = (spend) => spend.maxPerCall != null || spend.daily != null;
const usd9 = (n) => Number(n.toFixed(9));

/** What the caps leave for the next payment of a call: the per-call ceiling
 *  less what the call already signed, or what is left of the rolling 24 hours
 *  (the other calls' entries, less what this call already signed), whichever
 *  is smaller (Infinity with no cap); the limit that sets it; and the 24-hour
 *  total. `ctx` is the call being signed (null outside a call). */
function allowanceOf(spend, ctx = null) {
  const now = Date.now();
  const own = ctx?.entry || null;
  spend.paid = spend.paid.filter((p) => p === own || now - p.at < DAY_MS);
  const others = usd9(spend.paid.reduce((a, p) => (p === own ? a : a + p.usd), 0));
  const signed = ctx ? ctx.signedUsd : 0;
  const perCall = spend.maxPerCall != null ? Math.max(0, usd9(spend.maxPerCall - signed)) : Infinity;
  const left = spend.daily != null ? Math.max(0, usd9(spend.daily - others - signed)) : Infinity;
  return { cap: Math.min(perCall, left), limit: left < perCall ? "dailyLimitUsd" : "maxPerCallUsd", spent: usd9(others + signed) };
}

/** The call's one ledger entry, set to what it signed plus what it is signing
 *  now (so a call running beside it sees that amount as spent), else to the
 *  quote its payment fetch was let run at; dropped while it holds nothing. */
function setEntry(spend, ctx) {
  const usd = usd9(ctx.signedUsd + ctx.pendingUsd || ctx.quotedUsd);
  if (usd > 0) {
    if (!ctx.entry) { ctx.entry = { at: Date.now(), usd }; spend.paid.push(ctx.entry); }
    ctx.entry.usd = usd;
    ctx.entry.at = Date.now();
  } else if (ctx.entry) {
    const drop = ctx.entry;
    spend.paid = spend.paid.filter((p) => p !== drop);
    ctx.entry = null;
  }
}

/** Hold the caps on what the x402Client signs (guardSigning in
 *  known-assets.js): an accept that cannot be priced or asks more than the
 *  caps leave is dropped before selection, the selected one is checked again
 *  before its payload is built, and the signed payload is checked before it is
 *  sent. A payment held before signing counts as pending, and as signed only
 *  in the hook registered after guardSigning's own check of the signed
 *  payload, which runs only when that check passed. */
function guardClient(spend, client) {
  const ctxOf = () => spend.signCtx.getStore() || null;
  guardSigning(client, {
    allowance: () => allowanceOf(spend, ctxOf()).cap,
    onSign: (usd) => {
      const ctx = ctxOf();
      if (!ctx) return;
      ctx.pendingUsd = usd;
      setEntry(spend, ctx);
    },
    onRefuse: (detail) => {
      const ctx = ctxOf();
      if (!ctx) return;
      ctx.pendingUsd = 0;
      setEntry(spend, ctx);
      ctx.refusal = { ...detail, limit: allowanceOf(spend, ctx).limit, signedUsd: ctx.signedUsd };
    },
  });
  // Runs after the guard's own policy: an accept is left to sign.
  client.registerPolicy((_version, accepts) => {
    const ctx = ctxOf();
    if (ctx && accepts.length) ctx.selectable = true;
    return accepts;
  });
  client.onAfterPaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
    const ctx = ctxOf();
    if (!ctx) {
      // Signed outside a tool call (the caller's own use of the client).
      const usd = acceptUsd(selectedRequirements, paymentRequired?.x402Version);
      if (usd != null) spend.paid.push({ at: Date.now(), usd });
      return;
    }
    ctx.signedUsd = usd9(ctx.signedUsd + ctx.pendingUsd);
    ctx.pendingUsd = 0;
    setEntry(spend, ctx);
  });
}

/** A refusal the signing guard made, as a SpendingLimitError. */
function signingRefusal(slug, refusal, cause) {
  const { reason, priceUsd, allowanceUsd, limit, detail, signedUsd } = refusal;
  const why = reason === "over-allowance" && priceUsd != null
    ? `the payment option it would sign asks $${priceUsd}, over the $${allowanceUsd} that ${limit} leaves`
    : reason === "unknown-asset" ? "no payment option it would sign can be priced from a known asset" : (detail || String(reason));
  const before = signedUsd > 0 ? ` This call had already signed $${signedUsd}, which counts toward the caps.` : "";
  const err = spendingLimitError(`refusing to pay for "${slug}" at signing: ${why}. Nothing ${signedUsd > 0 ? "more " : ""}was paid.${before}`, { limit, slug, ...(priceUsd != null ? { priceUsd } : {}), cap: allowanceUsd, signedUsd: signedUsd || 0 });
  if (cause) err.cause = cause;
  return err;
}

// Printed once per process: with a cap set and no signer, paid calls are
// refused; passing x402Client and/or mppClient holds the caps to the amount signed.
let noClientNoticed = false;
function noClientNotice() {
  if (noClientNoticed) return;
  noClientNoticed = true;
  console.warn(`[agent402-stream-tools] a spending cap is set and neither an x402Client nor an mppClient was passed: nothing here sees what the payment fetch signs, so a paid call (x402 or MPP) is refused before any payment is sent. Pass { x402Client } (the @x402/core client, for x402) and/or { mppClient } (an mppx client, for MPP) so the caps are enforced on the amount signed, or turn the caps off (maxPerCallUsd: "off" and no dailyLimitUsd).`);
}

/** The object that holds the accepts array: the one given, or one under the
 *  envelope keys sellers wrap it in. */
function envelopeOf(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj.accepts) && obj.accepts.length) return obj;
  for (const k of ["payment", "x402", "paymentRequired", "payment_required"]) {
    const nested = obj[k];
    if (nested && typeof nested === "object" && Array.isArray(nested.accepts) && nested.accepts.length) return { x402Version: obj.x402Version, ...nested };
  }
  return null;
}

/** The payment requirements a 402 names (`env`, null when it cannot be read or
 *  names no accepts) and their USD values (`q`, quoteOf), read from the
 *  PAYMENT-REQUIRED header first, then the body. */
async function read402(res) {
  let env = null;
  const header = res?.headers?.get?.("payment-required");
  if (typeof header === "string" && header.trim()) {
    try { env = envelopeOf(JSON.parse(Buffer.from(header.trim(), "base64").toString("utf8"))); } catch { env = null; }
  }
  if (!env) {
    try { env = envelopeOf(await jsonOf(res)); } catch { env = null; }
  }
  const version = env?.x402Version;
  return { env, q: quoteOf(env?.accepts, version === 1 || version === 2 ? version : undefined) };
}

/** What a capped paid call needs, named from its 402: x402Client for an x402
 *  offer, mppClient for an MPP charge, both when it names both (or neither
 *  readably). */
async function clientsNeeded(res) {
  const x = Boolean((await read402(res)).env), m = mppChallengesOf(res).length > 0;
  if (x && !m) return "{ x402Client } (the @x402/core client, for its x402 offer)";
  if (m && !x) return "{ mppClient } (an mppx client, for its MPP offer)";
  return "{ x402Client } (for x402) and/or { mppClient } (for MPP)";
}

/** A capped paid call this package was given no signer for: refused before
 *  any payment is sent, naming exactly what to pass. The payment fetch is
 *  never handed a capped call (its own request draws its own 402, and an MPP
 *  push payment is broadcast before any header leaves). */
function noClientRefusal(slug, spend, need = "{ x402Client } (for x402) and/or { mppClient } (for MPP)") {
  const limit = spend.maxPerCall != null ? "maxPerCallUsd" : "dailyLimitUsd";
  const reason = /x402Client/.test(need) && !/mppClient/.test(need) ? "x402-client-required" : /mppClient/.test(need) && !/x402Client/.test(need) ? "mpp-client-required" : "payment-client-required";
  return spendingLimitError(`refusing to pay for "${slug}": a spending cap is set (${limit}) and no signer was passed that the cap can hold for this payment. Nothing was paid. Pass ${need} so the cap is enforced on the signed amount, or turn the caps off (maxPerCallUsd: "off" and no dailyLimitUsd).`, { limit, slug, reason });
}

/** A created payment payload as the request header its x402 version uses. */
function paymentHeader(payload) {
  const name = { 1: "X-PAYMENT", 2: "PAYMENT-SIGNATURE" }[payload?.x402Version];
  if (!name) throw new Error(`Unsupported x402 version: ${payload?.x402Version}`);
  return { [name]: Buffer.from(JSON.stringify(payload), "utf8").toString("base64") };
}

const decodedHeader = (r, ...names) => {
  for (const n of names) {
    try { const v = r.headers.get(n); if (v) return JSON.parse(Buffer.from(v, "base64").toString("utf8")); } catch { /* not readable */ }
  }
  return undefined;
};

/** Pay the 402 that was read (`env`) with the guarded x402Client and send the
 *  request with the payment, the steps @x402/fetch takes: the client
 *  extensions' own 402 hooks, one signed payment, and one fresh payment when a
 *  payment-response hook reports recovery. Resolves with the response, or with
 *  null when the client had nothing to sign and `fallBack` is set. */
async function payWithClient({ slug, env, url, send, spend, fallBack }) {
  const client = spend.client;
  const ctx = { signedUsd: 0, pendingUsd: 0, quotedUsd: 0, entry: null, refusal: null, selectable: false };
  const pay = async () => {
    const payload = await client.createPaymentPayload(env);
    return { payload, r: await send(paymentHeader(payload), undefined, { direct: true }) };
  };
  const recovered = async ({ payload, r }) => {
    if (payload.x402Version !== 2 || typeof client.handlePaymentResponse !== "function") return false;
    const settleResponse = decodedHeader(r, "PAYMENT-RESPONSE", "X-PAYMENT-RESPONSE");
    const paymentRequired = !settleResponse && r.status === 402 ? decodedHeader(r, "PAYMENT-REQUIRED") : undefined;
    const out = await client.handlePaymentResponse({ paymentPayload: payload, requirements: payload.accepted, ...(settleResponse ? { settleResponse } : {}), ...(paymentRequired ? { paymentRequired } : {}) });
    return out?.recovered === true;
  };
  try {
    return await spend.signCtx.run(ctx, async () => {
      for (const ext of env.extensions && typeof client.getExtensions === "function" ? client.getExtensions() : []) {
        const hook = ext.transportHooks?.http?.onPaymentRequired;
        if (!hook || !(ext.key in env.extensions)) continue;
        const out = await hook(env.extensions[ext.key], { paymentRequired: env, requestUrl: url });
        if (!out?.headers) continue;
        const r = await send(out.headers, undefined, { direct: true });
        if (r.status !== 402) return r;
        break;
      }
      let sent = await pay();
      if (await recovered(sent)) { sent = await pay(); await recovered(sent); }
      return sent.r;
    });
  } catch (e) {
    if (fallBack && !ctx.selectable && ctx.signedUsd === 0) return null;
    if (ctx.refusal) throw signingRefusal(slug, ctx.refusal, e);
    throw e;
  } finally {
    // A payment held but never signed (its signer failed) counts for nothing.
    ctx.pendingUsd = 0;
    setEntry(spend, ctx);
  }
}

// One-shot tool invocation: resolve the slug → call the route, auto-paying via
// proof-of-work (free tier) or the user's x402 fetch (wallet-required tools).
// Mirrors agent402-client.call() behavior so this package stays zero-dep.
async function callTool({ base, slug, params, payFetch, fetchImpl, spend }) {
  const pricingRes = await discoveryFetch(fetchImpl, "could not load catalog (GET /api/pricing)", `${base}/api/pricing`);
  const pricing = await jsonOf(pricingRes);
  const entry = (pricing.endpoints || []).find((e) => e.slug === slug);
  if (!entry) throw new Error(`unknown tool "${slug}": use agent402_find or agent402_route to discover one`);

  const idem = `a402aisdk-${createHash("sha256").update(`${slug}:${JSON.stringify(params)}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 24)}`;
  // `unpaid` marks the read that prices a 402 before the payment fetch runs:
  // it carries no Idempotency-Key. `direct` marks a request of a call the
  // x402Client pays here. Like a paid send, neither follows a redirect.
  const send = async (extraHeaders = {}, useFetch = fetchImpl, { unpaid = false, direct = false } = {}) => {
    const headers = unpaid ? { "User-Agent": USER_AGENT, ...extraHeaders } : { "User-Agent": USER_AGENT, "Idempotency-Key": idem, ...extraHeaders };
    let url = `${base}${entry.path}`;
    // A request through the payment fetch never follows a redirect: followed,
    // it would pay another origin's 402 or carry a signature to another host.
    const paid = unpaid || direct || (Boolean(payFetch) && useFetch === payFetch);
    const init = paid ? { method: entry.method, headers, redirect: "manual" } : { method: entry.method, headers };
    if (entry.method === "GET") {
      const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v) : String(v)])).toString();
      if (qs) url += `?${qs}`;
    } else {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(params);
    }
    const r = await useFetch(url, init);
    if (paid && (r?.type === "opaqueredirect" || (r?.status >= 300 && r?.status < 400))) {
      const loc = r.headers?.get?.("location");
      const to = loc ? new URL(loc, url).href : null;
      throw new Error(`refusing to follow a redirect on a paid call to "${slug}": ${url} answered HTTP ${r.status || "redirect"}${to ? ` pointing to ${to}` : ""}. Paid requests never follow redirects${to ? `; if that is the address you meant, use ${new URL(to).origin} as the base URL` : ""}.`);
    }
    return r;
  };

  // Wallet-only tool: route through the user's x402 fetch, inside the caps.
  if (!entry.computePayable) {
    if (!payFetch && !spend.client && !spend.mppClient) {
      const r = await send();
      if (!r.ok) throw new Error(`call "${slug}" needs a wallet: construct with { fetch: payFetch, x402Client } (an @x402/fetch-wrapped fetch and the @x402/core client it wraps) or { mppClient } (an mppx client)`);
      return answerOf(r);
    }
    if (!capsSet(spend) && payFetch) {
      const r = await send({}, payFetch);
      if (!r.ok) throw await responseError(`call "${slug}" failed: HTTP ${r.status}`, r);
      return answerOf(r);
    }
    // A cap is set (or there is no payment fetch): this package pays itself,
    // over its own fetch, with the signers it was given. The payment fetch is
    // never handed such a call: its own request draws its own 402 (any amount,
    // x402 or MPP), and an MPP push payment is broadcast before any header
    // leaves. The request goes out first without a payment; a 2xx is the answer.
    const xOwn = typeof spend.client?.createPaymentPayload === "function";
    const mOwn = isMppClient(spend.mppClient);
    const pre = await send({}, fetchImpl, xOwn || mOwn ? { direct: true } : { unpaid: true });
    if (pre.ok) return answerOf(pre);
    if (pre.status !== 402) throw await responseError(`call "${slug}" failed: HTTP ${pre.status}`, pre);
    if (!xOwn && !mOwn) throw noClientRefusal(slug, spend, await clientsNeeded(pre.clone ? pre.clone() : pre));
    const { env, q } = await read402(pre.clone ? pre.clone() : pre);
    const a = allowanceOf(spend);
    const limit = spend.maxPerCall != null ? "maxPerCallUsd" : "dailyLimitUsd";
    const readable = Boolean(q) && (env.x402Version === 1 || env.x402Version === 2);
    const hasMpp = mppChallengesOf(pre).length > 0;
    const refuse = (why, fields) => { throw spendingLimitError(`refusing to pay for "${slug}": ${why}. Nothing was paid.`, { limit, slug, ...fields }); };
    // The x402 offer, through the guarded x402Client, when it fits (or when
    // there is no MPP signer for the charge beside it).
    const x402Fits = readable && q.min != null && q.min <= a.cap + 1e-9;
    if (mOwn && hasMpp && !(xOwn && x402Fits)) {
      // The MPP charge, through the mppClient: priced and checked against
      // what the caps leave before the signer runs (a push-mode signer
      // broadcasts inside it), held to that one challenge.
      const ctx = { signedUsd: 0, pendingUsd: 0, quotedUsd: 0, entry: null, refusal: null };
      let paid;
      try {
        paid = await payMppChallenge({
          res: pre, mppClient: spend.mppClient, allowance: () => allowanceOf(spend, ctx),
          reserve: (usd) => { ctx.signedUsd = usd9(usd); setEntry(spend, ctx); return () => { ctx.signedUsd = 0; setEntry(spend, ctx); }; },
        });
      } catch (e) {
        const d = e?.mppRefusal;
        if (!d) throw e;
        if (d.reason === "over-cap") refuse(`its cheapest MPP charge asks $${d.priceUsd}, over the $${d.allowanceUsd} that ${d.limit} leaves`, { limit: d.limit, priceUsd: d.priceUsd, cap: d.allowanceUsd });
        refuse(d.detail, {});
      }
      const r = await send(paid.headers, undefined, { direct: true });
      if (!r.ok) throw await responseError(`call "${slug}" failed: HTTP ${r.status}`, r);
      return answerOf(r);
    }
    if (!xOwn) throw noClientRefusal(slug, spend, "{ x402Client } (the @x402/core client, for its x402 offer)");
    if (!readable && hasMpp) throw noClientRefusal(slug, spend, "{ mppClient } (an mppx client, for its MPP offer)");
    if (!readable || q.min == null) refuse(`its 402 names no payment option that can be ${readable ? "priced from a known asset" : "read"} for the x402Client, and a spending cap is set${hasMpp ? " (pass { mppClient } to pay its MPP charge under the cap)" : ""}`);
    if (q.min > a.cap + 1e-9) refuse(`its cheapest payment option asks $${q.min}, over the $${a.cap} that ${a.limit} leaves`, { limit: a.limit, priceUsd: q.min, spent: a.spent, cap: a.cap });
    const r = await payWithClient({ slug, env, url: pre.url || `${base}${entry.path}`, send, spend, fallBack: false });
    if (!r.ok) throw await responseError(`call "${slug}" failed: HTTP ${r.status}`, r);
    return answerOf(r);
  }

  // Compute-payable tool: try unpaywalled first (FREE_MODE instance), fall back
  // to proof-of-work using the server-issued challenge.
  let r = await send();
  if (!r.ok) {
    const challengeRes = await discoveryFetch(fetchImpl, `proof-of-work challenge for "${slug}" failed (GET /api/pow/challenge)`, `${base}/api/pow/challenge?slug=${encodeURIComponent(slug)}`);
    const chal = await jsonOf(challengeRes);
    r = await send({ "X-Pow-Solution": await solvePow(chal) });
  }
  if (!r.ok) throw await responseError(`call "${slug}" failed after proof-of-work: HTTP ${r.status}`, r);
  return answerOf(r);
}

/**
 * Framework-native Vercel AI SDK tools. Dynamically imports `ai` and `zod`
 * (both peer dependencies) so the spec path works without them.
 *
 * Returns an object keyed by tool name, the shape `generateText({ tools })`
 * expects.
 */
export async function agent402Tools(opts) {
  const [{ tool }, { z }] = await Promise.all([
    import("ai"),
    import("zod"),
  ]);
  const specs = agent402ToolSpecs(opts);
  const out = {};
  for (const s of specs) {
    // AI SDK 5 renamed `parameters` to `inputSchema` and reads nothing else;
    // 3 and 4 read `parameters`. Both are passed, so the model gets the schema
    // on every major (on ai 5-7 a `parameters`-only tool has NO schema: found
    // 2026-09-15 by constructing against ai@7.0.100).
    const schema = jsonSchemaToZod(s.parametersJsonSchema, z);
    out[s.name] = tool({
      description: s.description,
      inputSchema: schema,
      parameters: schema,
      execute: s.execute,
    });
  }
  return out;
}

// Minimal JSON-Schema → Zod converter for the shapes we emit. Not a general
// solution: it covers `object` with primitive/enum/object properties and the
// `required` list. Keeps a zero-fat dep on zod's surface.
function jsonSchemaToZod(schema, z) {
  if (!schema || schema.type !== "object") return z.object({});
  const shape = {};
  const required = new Set(schema.required || []);
  for (const [k, prop] of Object.entries(schema.properties || {})) {
    let s;
    if (prop.enum) s = z.enum(prop.enum);
    else if (prop.type === "string") s = z.string();
    else if (prop.type === "number") s = z.number();
    else if (prop.type === "boolean") s = z.boolean();
    else if (prop.type === "object") s = z.record(z.any());
    else s = z.any();
    if (prop.description) s = s.describe(prop.description);
    if (!required.has(k)) s = s.optional();
    shape[k] = s;
  }
  return z.object(shape);
}

export default agent402Tools;
