// agent402-function-tools (formerly agent402-llamaindex): Agent402 tools as
// FunctionTool instances for use with LlamaIndex TS.
//
// Turn the Agent402 catalog (500+ pay-per-call web tools) into LlamaIndex
// `FunctionTool` instances any agent can invoke, with payment handled for you
// under the hood by agent402-client (proof-of-work for the free tier,
// x402+USDC for wallet-only tools when you pass a payFetch).
//
//   import { agent } from "@llamaindex/workflow";
//   import { openai } from "@llamaindex/openai";
//   import { agent402Tools } from "agent402-function-tools";
//
//   const { tools } = await agent402Tools({ slugs: ["hash","uuid"] });
//   const a = agent({ llm: openai({ model: "gpt-4o-mini" }), tools });
//   const res = await a.run("Hash 'hello world' with SHA-256");
//
// The returned tools are FunctionTool instances, usable by any LlamaIndex
// agent that accepts them.

import { Agent402, Agent402Error, WalletRequiredError, UnknownToolError, errorOfAnswer, agent402ErrorOf, isNetworkFailure, noteHost, toolErrorResult, creditsKeySetting, baseUrlSetting, creditsPayFor } from "agent402-client";
// The error family of agent402-client: every failure of a tool call is an
// Agent402Error with a stable `code`, the same classes the client throws.
export { Agent402Error, ERROR_CODES, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, WalletRequiredError, PaymentSetupRequiredError, SpendingLimitError, UnknownToolError, RequestFailedError, InsufficientFundsError, PaymentRefusedError, BadInputError, RateLimitedError, ServerError, NetworkError, CallFailedError, AsyncJobPendingError, toolErrorResult, creditsBalance } from "agent402-client";
import { CATALOG_TOOLS, catalogToolRunner, defaultSlugsOf, isCatalogTool } from "./catalog-tools.js";
export { CATALOG_TOOL_NAMES, FLAGSHIP_SLUGS } from "./catalog-tools.js";

// Keep in lockstep with package.json: the User-Agent product token that names
// this package on every call it sends.
const USER_AGENT = "agent402-function-tools/0.7.0";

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

/** `f`, with a request that reached no server failing by the host it tried. */
const namedFetch = (f) => async (url, init) => {
  try { return await f(url, init); } catch (e) { throw isNetworkFailure(e) ? agent402ErrorOf(noteHost(e, url), { unpaid: true }) : e; }
};

// The server's own answer to a failed request, on the thrown error: its
// `error` text joins the message, and `.status` and `.body` (the parsed JSON,
// else the text, at most ERROR_BODY_MAX characters) are set, so a caller sees
// why the call failed (a refusal, a limit, a missing parameter).
const ERROR_BODY_MAX = 4000;
async function responseError(message, r) {
  let text = "";
  try { text = await bodyTextOf(r); } catch { text = ""; }
  // Parsed whole (a 402's body, with its accepts, is longer than the text
  // kept); a body that is not JSON is kept as its first characters.
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  text = text.slice(0, ERROR_BODY_MAX);
  const said = body && typeof body === "object" && typeof body.error === "string" ? body.error.slice(0, 500) : (!body ? text.trim().slice(0, 300) : "");
  const err = errorOfAnswer(said ? `${message}: ${said}` : message, { status: r?.status, body: body && typeof body === "object" ? body : null });
  if (err.body == null) err.body = body ?? (text || null);
  return err;
}

const sanitizeName = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

/**
 * Fetch the Agent402 catalog and return:
 *   - `tools`:    FunctionTool[] ready to pass to a LlamaIndex agent
 *   - `execute`:  async (name, args) => result, pays under the hood
 *   - `client`:   the underlying Agent402 client (use for find()/clearCache())
 *
 * By default `tools` is the small default set: catalog_search, catalog_find
 * and catalog_call, plus the hosted connector's flagship tools the catalog
 * lists (well under 128 tools). `slugs` lists exactly those tools;
 * `fullCatalog: true` lists every catalog tool. `freeOnly` (only
 * compute-payable tools) defaults to true for `slugs` and `fullCatalog`
 * lists; the default set keeps its flagships unless freeOnly: true is passed.
 */
export async function agent402Tools({ baseUrl: address, slugs, fullCatalog = false, freeOnly, fetch: payFetch, maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient, creditsKey, withReceipt = false, returnErrors = false, onDroppedSlug = "warn" } = {}) {
  const llama = await loadLlamaIndex();
  const baseUrl = baseUrlSetting(address);
  const client = receiptClient(new Agent402({ userAgent: USER_AGENT, baseUrl, fetch: payFetch, creditsKey: creditsKeySetting(creditsKey, { wallet: Boolean(payFetch || x402Client || mppClient), baseUrl: address }), ...capOptions({ maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient }) }), withReceipt);
  // Bounded discovery fetch: caller picks baseUrl, so cap the wait. Node ≥18
  // exposes AbortSignal.timeout() (declared in package.json engines).
  const r = await discoveryFetch(namedFetch(globalThis.fetch), `Could not load ${baseUrl}/openapi.json`, `${baseUrl}/openapi.json`, () => ({ signal: AbortSignal.timeout(15000) }));
  const spec = await jsonOf(r);

  const wanted = slugs ? new Set(slugs) : null;
  const whole = !wanted && fullCatalog === true;
  // Named slugs with a way to pay keep their paid tools: naming one is asking
  // for it. Named slugs with none, and the whole catalog, keep free tools only.
  const canPay = Boolean(client.creditsKey || payFetch || x402Client || mppClient);
  const free = freeOnly ?? Boolean(whole || (wanted && !canPay));
  let meta = [];

  for (const [, methods] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(methods)) {
      const slug = op.operationId?.replace(/Get$/, "");
      if (!slug) continue;
      if (wanted && !wanted.has(slug)) continue;

      const schema = method.toLowerCase() === "get"
        ? {
            type: "object",
            properties: Object.fromEntries((op.parameters || []).map((p) => [p.name, { type: p.schema?.type || "string", description: p.description }])),
            required: (op.parameters || []).filter((p) => p.required).map((p) => p.name),
          }
        : op.requestBody?.content?.["application/json"]?.schema || { type: "object", properties: {} };
      if (schema && !schema.type) schema.type = "object";

      meta.push({ name: sanitizeName(slug), slug, schema, description: shortDesc(op.summary, op.description) });
    }
  }

  // The default set: the connector's flagships the catalog lists, in its order.
  if (!wanted && !whole) {
    const order = defaultSlugsOf(meta.map((m) => m.slug));
    meta = order.map((slug) => meta.find((m) => m.slug === slug));
  }

  // A named slug that will not be in the list is said, never dropped in
  // silence: one the catalog does not have, one that is paid while there is
  // no way to pay, and one the credits key set here does not pay for.
  const dropped = [];
  const known = new Set(meta.map((m) => m.slug));
  if (wanted) for (const slug of wanted) if (!known.has(slug)) dropped.push({ slug, reason: "unknown", detail: `"${slug}" was left out: the catalog at ${baseUrl} has no tool with that slug` });

  // /openapi.json doesn't carry computePayable, but /api/pricing does. It also
  // says which tools a credits key does not pay for (creditsPay: false): with a
  // credits key as the only payment, the default set leaves those out, and a
  // named one is said (left out too, unless freeOnly: false asks for it).
  const creditsOnly = !whole && client.creditsKey && !(payFetch || x402Client || mppClient);
  if (free || creditsOnly) {
    const pr = await discoveryFetch(namedFetch(globalThis.fetch), `Could not load ${baseUrl}/api/pricing`, `${baseUrl}/api/pricing`, () => ({ signal: AbortSignal.timeout(15000) }));
    const pricing = await jsonOf(pr);
    const payable = new Set((pricing.endpoints || []).filter((e) => e.computePayable).map((e) => e.slug));
    if (wanted && free && freeOnly === undefined) for (const slug of wanted) if (known.has(slug) && !payable.has(slug)) dropped.push({ slug, reason: "wallet-required", detail: `"${slug}" was left out: it is paid and no way to pay is set. Set AGENT402_CREDITS_KEY or pass { creditsKey } (a prepaid credits key, bought by card), or pay from a wallet ({ fetch, x402Client } or { mppClient })` });
    if (free) meta = meta.filter((m) => payable.has(m.slug));
    if (creditsOnly) {
      const outside = new Set((pricing.endpoints || []).filter((e) => !creditsPayFor(e)).map((e) => e.slug));
      const refused = (wanted ? [...wanted] : []).filter((slug) => known.has(slug) && outside.has(slug));
      const walletOnly = (slug) => `"${slug}" takes a wallet payment, not a credits key (creditsPay: false in /api/pricing)`;
      if (freeOnly === undefined) for (const slug of refused) dropped.push({ slug, reason: "wallet-required", detail: `${walletOnly(slug)}, so it was left out: pass { fetch, x402Client } or { mppClient } to include it` });
      else if (freeOnly === false && refused.length && onDroppedSlug !== "ignore") console.warn(`[agent402-function-tools] ${refused.map(walletOnly).join("; ")}: every call to it will be refused with this key`);
      if (freeOnly !== false || !wanted) meta = meta.filter((m) => !outside.has(m.slug));
    }
  }

  const runCatalogTool = runnerFor(baseUrl, client);
  for (const m of meta) m.run = (input) => client.call(m.slug, input ?? {});
  reportDropped(dropped, onDroppedSlug);
  if (!wanted && !whole) {
    meta = [...CATALOG_TOOLS.map((t) => ({ name: t.name, slug: null, schema: structuredClone(t.schema), description: t.description, run: (input) => runCatalogTool(t.name, input ?? {}) })), ...meta];
  }
  if (whole) warnWholeCatalog(meta.length);

  // LlamaIndex's FunctionTool.from() accepts a raw JSON Schema in `parameters`.
  // Use the modern `tool()` helper when available (newer llamaindex), falling
  // back to FunctionTool.from() for older versions.
  const make = typeof llama.tool === "function"
    ? (fn, metadata) => llama.tool(fn, metadata)
    : (fn, metadata) => llama.FunctionTool.from(fn, metadata);

  // The framework refuses an answer that holds a null anywhere, and many
  // answers do. It writes the answer out for the model itself, as JSON with
  // the double quotes taken off, so JSON text arrives garbled ({\verdict\:) and a
  // null handed over as the word "null" arrives as null. `execute` and
  // `client` always hand back the answer itself.
  const accepted = (run) => async (input) => JSON.parse(JSON.stringify((await run(input)) ?? null), (_k, v) => (v === null ? "null" : v));
  const tools = meta.map((m) => make(
    accepted(inFamily((input) => m.run(input), m.slug || m.name, returnErrors === true)),
    { name: m.name, description: m.description, parameters: m.schema },
  ));

  return { client, tools, execute: makeExecute(client, meta, runCatalogTool, returnErrors === true), dropped };
}

async function loadLlamaIndex() {
  try {
    return await import("llamaindex");
  } catch {
    throw new Error("agent402-function-tools requires the 'llamaindex' package. Install it with: npm install llamaindex");
  }
}

/** The tool count above which a fullCatalog list is named on stderr: a
 *  model picks worse from a long list, and a chat API refuses a request
 *  carrying more tool definitions than it accepts. */
export const WHOLE_CATALOG_WARN_AT = 64;
function warnWholeCatalog(count) {
  if (count <= WHOLE_CATALOG_WARN_AT) return;
  console.warn(`[agent402-function-tools] fullCatalog: returned ${count} tools. The default set (catalog_search, catalog_find, catalog_call and the flagship tools) or { slugs: [...] } keeps the list short: a model picks better from a short list, and a request carrying this many tools may be refused.`);
}

/** The catalog tools' runner: discovery reads through the bounded fetch,
 *  calls through the client (so its caps hold). */
function runnerFor(baseUrl, client) {
  // Linear trailing-slash strip (a regex anchored on repeated slashes is the
  // polynomial-backtracking shape on caller input).
  let base = String(baseUrl);
  while (base.endsWith("/")) base = base.slice(0, -1);
  return catalogToolRunner({
    getJSON: async (path) => jsonOf(await discoveryFetch(namedFetch(globalThis.fetch), `GET ${path}`, `${base}${path}`, () => ({ signal: AbortSignal.timeout(15000) }))),
    call: (slug, params) => client.call(slug, params),
    creditsPayFor,
  });
}

function makeExecute(client, meta, runCatalogTool, returnErrors = false) {
  const nameToSlug = new Map(meta.filter((m) => m.slug).map((m) => [m.name, m.slug]));
  return async function execute(name, args) {
    return inFamily(async () => {
      if (isCatalogTool(name)) return runCatalogTool(name, args ?? {});
      const slug = nameToSlug.get(name) || name;
      return client.call(slug, args ?? {});
    }, typeof name === "string" ? name : null, returnErrors)();
  };
}

/** `fn`, throwing only members of the Agent402Error family (a wrong argument
 *  stays a TypeError); with `returnErrors`, a failure resolves to
 *  toolErrorResult(error) in place of throwing. */
function inFamily(fn, slug, returnErrors) {
  return async (...args) => {
    try { return await fn(...args); } catch (e) {
      const err = agent402ErrorOf(e, { slug });
      if (returnErrors && err instanceof Agent402Error) return toolErrorResult(err);
      throw err;
    }
  };
}

/**
 * Standalone executor for users who built their tool list a different way.
 * Returns an `execute(name, args)` that calls Agent402 with PoW or x402
 * payment, and runs catalog_search, catalog_find and catalog_call.
 */
export function agent402Execute({ baseUrl: address, fetch: payFetch, maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient, creditsKey, withReceipt = false, returnErrors = false } = {}) {
  const baseUrl = baseUrlSetting(address);
  const client = receiptClient(new Agent402({ userAgent: USER_AGENT, baseUrl, fetch: payFetch, creditsKey: creditsKeySetting(creditsKey, { wallet: Boolean(payFetch || x402Client || mppClient), baseUrl: address }), ...capOptions({ maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient }) }), withReceipt);
  return makeExecute(client, [], runnerFor(baseUrl, client), returnErrors === true);
}

function shortDesc(summary, description) {
  const d = (description || summary || "").split("\n\n")[0].trim();
  return d.length > 280 ? d.slice(0, 277) + "..." : d;
}

export default agent402Tools;

/** Say which named slugs were left out and why: a warning by default,
 *  an error with "throw", nothing with "ignore". */
function reportDropped(dropped, mode) {
  if (!dropped.length || mode === "ignore") return;
  const text = dropped.map((x) => x.detail).join("; ");
  if (mode === "throw") {
    const first = dropped[0];
    const err = first.reason === "unknown" ? new UnknownToolError(first.slug, `slugs: ${text}`) : new WalletRequiredError(first.slug, `slugs: ${text}`);
    err.dropped = dropped;
    throw err;
  }
  console.warn(`[agent402-function-tools] slugs: ${text}. (onDroppedSlug: "throw" makes this an error, "ignore" says nothing.)`);
}

/** With `withReceipt`, every tool call resolves to { result, receipt,
 *  paymentResponse }: the answer, the Agent402-Receipt header of the delivered
 *  answer (null when the server signed none) and the decoded x402 settlement
 *  (null on another rail). Off by default: a call resolves to the answer. */
function receiptClient(client, withReceipt) {
  if (!withReceipt) return client;
  if (typeof client.callWithReceipt !== "function") throw new TypeError("withReceipt needs an agent402-client release that has callWithReceipt: update agent402-client");
  const wrapped = Object.create(client);
  wrapped.callWithReceipt = client.callWithReceipt.bind(client);
  wrapped.call = async (slug, params, opts) => {
    const { result, receipt, paymentResponse } = await client.callWithReceipt(slug, params, opts);
    return { result, receipt, paymentResponse };
  };
  return wrapped;
}

/** The opt-in spending caps a caller passed, as agent402-client options.
 *  One left out is read from the environment by the client (AGENT402_MAX_PER_CALL,
 *  AGENT402_MAX_USD_PER_DAY and their other names), else keeps its default. */
function capOptions({ maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient } = {}) {
  const out = {};
  for (const [k, v] of Object.entries({ maxPerCallUsd, dailyLimitUsd, maxPerHostUsd })) if (v != null) out[k] = v;
  if (x402Client) out.x402Client = x402Client;
  if (mppClient) out.mppClient = mppClient;
  return out;
}
