// agent402-function-calling (formerly agent402-openai-tools): Agent402 tools as
// function-calling definitions for use with the OpenAI API.
//
// Turn the Agent402 catalog (500+ pay-per-call web tools) into OpenAI tool
// definitions the model can invoke, with payment handled for you under the
// hood by agent402-client (proof-of-work for the free tier, x402+USDC for
// wallet-only tools when you pass a payFetch).
//
//   import OpenAI from "openai";
//   import { agent402Toolkit, agent402Execute } from "agent402-function-calling";
//
//   const openai = new OpenAI();
//   const { tools, execute } = await agent402Toolkit({ slugs: ["extract","hash","render"] });
//
//   const res = await openai.chat.completions.create({
//     model: "gpt-4o-mini",
//     messages: [{ role: "user", content: "Get the title of https://example.com/article" }],
//     tools,
//   });
//   // when the model returns a tool call:
//   //   const out = await execute(call.function.name, JSON.parse(call.function.arguments));
//
// Works with chat.completions, the Assistants v2 API, and the Responses API,
// they all consume the same OpenAI function-calling JSON shape.

import { Agent402, Agent402Error, WalletRequiredError, UnknownToolError, errorOfAnswer, agent402ErrorOf, isNetworkFailure, noteHost, toolErrorResult, creditsKeySetting, baseUrlSetting, creditsPayFor } from "agent402-client";
// The error family of agent402-client: every failure of a tool call is an
// Agent402Error with a stable `code`, the same classes the client throws.
export { Agent402Error, ERROR_CODES, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, WalletRequiredError, PaymentSetupRequiredError, SpendingLimitError, UnknownToolError, RequestFailedError, InsufficientFundsError, PaymentRefusedError, BadInputError, RateLimitedError, ServerError, NetworkError, CallFailedError, AsyncJobPendingError, toolErrorResult, creditsBalance } from "agent402-client";
import { CATALOG_TOOLS, catalogToolRunner, defaultSlugsOf, isCatalogTool } from "./catalog-tools.js";
export { CATALOG_TOOL_NAMES, FLAGSHIP_SLUGS } from "./catalog-tools.js";

// Keep in lockstep with package.json: the User-Agent product token that names
// this package on every call it sends.
const USER_AGENT = "agent402-function-calling/0.7.0";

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

// OpenAI's function-calling spec requires names matching ^[a-zA-Z0-9_-]{1,64}$.
// Agent402 slugs already conform, but be defensive in case of self-hosted catalogs.
const sanitizeName = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

/**
 * Fetch the Agent402 catalog and return:
 *   - `tools`:    OpenAI function-calling tool definitions (array)
 *   - `execute`:  async (name, args) => result, pays under the hood
 *   - `client`:   the underlying Agent402 client (use for find()/clearCache())
 *
 * By default `tools` is the small default set: catalog_search, catalog_find
 * and catalog_call, plus the hosted connector's flagship tools the catalog
 * lists (well under 128 definitions). `slugs` lists exactly those tools;
 * `fullCatalog: true` lists every catalog tool.
 *
 * @param {object} [opts]
 * @param {string}   [opts.baseUrl="https://agent402.tools"]
 * @param {string[]} [opts.slugs]    Exactly these catalog tools instead of the default set
 * @param {boolean}  [opts.fullCatalog=false]  Every catalog tool instead of the default set (opt-in: a long list)
 * @param {boolean}  [opts.freeOnly]  Only compute-payable tools (they run free). Left out: false for a `slugs` list with a credits key or a wallet set, true for one with neither, true for `fullCatalog`; the default set keeps its flagships unless true is passed
 * @param {typeof fetch} [opts.fetch]      An x402-wrapped fetch (only needed for wallet-only tools)
 * @param {boolean} [opts.withReceipt=false] Resolve each tool call to { result, receipt, paymentResponse } (the signed receipt and settlement beside the answer)
 * @param {string} [opts.creditsKey]       A prepaid credits key (a402_...) that pays wallet-only tools on Agent402's own services; read from AGENT402_CREDITS_KEY when no wallet option is passed
 * @param {number} [opts.maxPerCallUsd]   Spending caps passed to agent402-client ($5 per call by default from 0.10.0):
 * @param {number} [opts.dailyLimitUsd]   a paid call over one is refused before anything is signed
 * @param {number} [opts.maxPerHostUsd]
 * @param {object} [opts.x402Client]      The @x402/core client your fetch wraps, so the caps hold at signing
 * @param {object} [opts.mppClient]       An mppx client (Mppx.create from mppx/client), so MPP charges are paid under the caps
 */
export async function agent402Tools({ baseUrl: address, slugs, fullCatalog = false, freeOnly, fetch: payFetch, maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient, creditsKey, withReceipt = false, returnErrors = false, onDroppedSlug = "warn" } = {}) {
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
  let tools = [];
  const slugByName = new Map();

  for (const [path, methods] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(methods)) {
      const slug = op.operationId?.replace(/Get$/, "");
      if (!slug) continue;
      if (wanted && !wanted.has(slug)) continue;

      const parameters = method.toLowerCase() === "get"
        ? {
            type: "object",
            properties: Object.fromEntries((op.parameters || []).map((p) => [p.name, { type: p.schema?.type || "string", description: p.description }])),
            required: (op.parameters || []).filter((p) => p.required).map((p) => p.name),
          }
        : op.requestBody?.content?.["application/json"]?.schema || { type: "object", properties: {} };

      const computePayable = !!op["x-compute-payable"] || op.summary?.includes("FREE");
      // If freeOnly and we can't tell, fall back to /api/pricing for the truth.
      // We do that lookup once below.
      const name = sanitizeName(slug);
      slugByName.set(name, slug);
      tools.push({
        type: "function",
        function: {
          name,
          description: shortDesc(op.summary, op.description),
          parameters,
        },
      });
    }
  }

  // The default set: the connector's flagships the catalog lists, in its order.
  if (!wanted && !whole) {
    const order = defaultSlugsOf(tools.map((t) => slugByName.get(t.function.name)));
    tools = order.map((slug) => tools.find((t) => slugByName.get(t.function.name) === slug));
  }

  // A named slug that will not be in the list is said, never dropped in
  // silence: one the catalog does not have, one that is paid while there is
  // no way to pay, and one the credits key set here does not pay for.
  const dropped = [];
  const known = new Set(slugByName.values());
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
    if (free) tools = tools.filter((t) => payable.has(slugByName.get(t.function.name)));
    if (creditsOnly) {
      const outside = new Set((pricing.endpoints || []).filter((e) => !creditsPayFor(e)).map((e) => e.slug));
      const refused = (wanted ? [...wanted] : []).filter((slug) => known.has(slug) && outside.has(slug));
      const walletOnly = (slug) => `"${slug}" takes a wallet payment, not a credits key (creditsPay: false in /api/pricing)`;
      if (freeOnly === undefined) for (const slug of refused) dropped.push({ slug, reason: "wallet-required", detail: `${walletOnly(slug)}, so it was left out: pass { fetch, x402Client } or { mppClient } to include it` });
      else if (freeOnly === false && refused.length && onDroppedSlug !== "ignore") console.warn(`[agent402-function-calling] ${refused.map(walletOnly).join("; ")}: every call to it will be refused with this key`);
      if (freeOnly !== false || !wanted) tools = tools.filter((t) => !outside.has(slugByName.get(t.function.name)));
    }
  }

  if (!wanted && !whole) tools = [...CATALOG_TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: structuredClone(t.schema) } })), ...tools];
  if (whole) warnWholeCatalog(tools.length);
  reportDropped(dropped, onDroppedSlug);
  const execute = makeExecute(client, slugByName, runnerFor(baseUrl, client), returnErrors === true);
  return { client, tools, execute, dropped, ...loopHelpers(execute, tools) };
}

/** The tool count above which a fullCatalog list is named on stderr: a
 *  model picks worse from a long list, and a chat API refuses a request
 *  carrying more tool definitions than it accepts. */
export const WHOLE_CATALOG_WARN_AT = 64;
function warnWholeCatalog(count) {
  if (count <= WHOLE_CATALOG_WARN_AT) return;
  console.warn(`[agent402-function-calling] fullCatalog: returned ${count} tool definitions. The default set (catalog_search, catalog_find, catalog_call and the flagship tools) or { slugs: [...] } keeps the list short: a model picks better from a short list, and a request carrying this many definitions may be refused.`);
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

function makeExecute(client, slugByName, runCatalogTool, returnErrors = false) {
  const run = async (name, args) => {
    if (isCatalogTool(name)) return runCatalogTool(name, args ?? {});
    const slug = slugByName.get(name) || name;
    return client.call(slug, args ?? {});
  };
  // Every failure leaves as a member of the Agent402Error family; with
  // `returnErrors` it is the tool's result (toolErrorResult) instead.
  const execute = async function execute(name, args) {
    try { return await run(name, args); } catch (e) {
      const err = agent402ErrorOf(e, { slug: typeof name === "string" ? name : null });
      if (returnErrors && err instanceof Agent402Error) return toolErrorResult(err);
      throw err;
    }
  };
  // The same call for the loop helpers, which hand a failure to the model
  // whatever `returnErrors` says.
  execute[SETTLED] = async (name, args) => {
    try { return { ok: true, value: await run(name, args) }; } catch (e) { return { ok: false, value: toolErrorResult(e, { slug: typeof name === "string" ? name : undefined }) }; }
  };
  return execute;
}
const SETTLED = Symbol("agent402.settled");

/**
 * Standalone executor for users who built their tool list a different way
 * (e.g. generated server-side, persisted in a database). Returns an
 * `execute(name, args)` that calls Agent402 with PoW or x402 payment, and
 * runs catalog_search, catalog_find and catalog_call.
 */
export function agent402Execute({ baseUrl: address, fetch: payFetch, maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient, creditsKey, withReceipt = false, returnErrors = false } = {}) {
  const baseUrl = baseUrlSetting(address);
  const client = receiptClient(new Agent402({ userAgent: USER_AGENT, baseUrl, fetch: payFetch, creditsKey: creditsKeySetting(creditsKey, { wallet: Boolean(payFetch || x402Client || mppClient), baseUrl: address }), ...capOptions({ maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient }) }), withReceipt);
  return makeExecute(client, new Map(), runnerFor(baseUrl, client), returnErrors === true);
}

function shortDesc(summary, description) {
  // OpenAI tool descriptions should be concise, long descriptions hurt
  // tool-selection. Take the first sentence of the description.
  const d = (description || summary || "").split("\n\n")[0].trim();
  return d.length > 280 ? d.slice(0, 277) + "..." : d;
}

/** The same function under the name of what it returns: a toolkit of
 *  `{ tools, execute, client }` (the definitions, the executor that runs a
 *  tool call, and the client behind it). `agent402Tools` stays exported. */
export const agent402Toolkit = agent402Tools;

export default agent402Tools;

const asContent = (v) => (typeof v === "string" ? v : JSON.stringify(v ?? null));
const argsOf = (text) => {
  if (text == null || text === "") return {};
  if (typeof text !== "string") return text;
  return JSON.parse(text);
};

/** Chat Completions function tools as Responses API function tools: the
 *  definition moves up one level (`{ type: "function", name, description,
 *  parameters, strict }`), since `responses.create({ tools })` does not take
 *  the nested Chat Completions shape. `strict` is false: the catalog's
 *  schemas are plain JSON Schema, not the strict subset. */
export function toResponsesTools(tools) {
  return (tools || []).map((t) => {
    const f = t && t.type === "function" && t.function ? t.function : t;
    return { type: "function", name: f.name, description: f.description ?? null, parameters: f.parameters ?? { type: "object", properties: {} }, strict: false };
  });
}

/** The helpers an OpenAI tool loop uses, bound to one `execute`.
 *
 *  Chat Completions: `toolMessage(call)` runs one function tool call and
 *  resolves to the `{ role: "tool", tool_call_id, content }` message that
 *  answers it; `toolMessages(message)` does that for every function tool
 *  call of an assistant message, in order.
 *
 *  Responses API: `functionCallOutput(item)` runs one `function_call` output
 *  item and resolves to its `{ type: "function_call_output", call_id, output }`
 *  input item; `functionCallOutputs(response)` does that for every
 *  `function_call` item of a response (or of its `output` array).
 *
 *  None throws for a call that fails, or for arguments that are not JSON: the
 *  failure is the content, as toolErrorResult(error), so the model reads what
 *  went wrong and what to do and the loop goes on. */
export function loopHelpers(execute, tools) {
  const settled = typeof execute?.[SETTLED] === "function" ? execute[SETTLED]
    : async (name, args) => { try { return { ok: true, value: await execute(name, args) }; } catch (e) { return { ok: false, value: toolErrorResult(e, { slug: typeof name === "string" ? name : undefined }) }; } };
  const run = async (name, argumentsText) => {
    let args;
    try { args = argsOf(argumentsText); } catch { return toolErrorResult(Object.assign(new SyntaxError(`the arguments for "${name}" are not valid JSON; nothing was called`), { status: 400 }), { slug: typeof name === "string" ? name : undefined }); }
    return (await settled(name, args)).value;
  };
  const toolMessage = async (call) => ({ role: "tool", tool_call_id: call?.id, content: asContent(await run(call?.function?.name, call?.function?.arguments)) });
  const toolMessages = async (message) => {
    const out = [];
    for (const call of message?.tool_calls || []) if (call && call.type === "function" && call.function) out.push(await toolMessage(call));
    return out;
  };
  const functionCallOutput = async (item) => ({ type: "function_call_output", call_id: item?.call_id, output: asContent(await run(item?.name, item?.arguments)) });
  const functionCallOutputs = async (response) => {
    const items = Array.isArray(response) ? response : Array.isArray(response?.output) ? response.output : [];
    const out = [];
    for (const item of items) if (item && item.type === "function_call") out.push(await functionCallOutput(item));
    return out;
  };
  return { toolMessage, toolMessages, functionCallOutput, functionCallOutputs, ...(tools ? { responsesTools: toResponsesTools(tools) } : {}) };
}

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
  console.warn(`[agent402-function-calling] slugs: ${text}. (onDroppedSlug: "throw" makes this an error, "ignore" says nothing.)`);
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
