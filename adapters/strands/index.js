// agent402-agent-loop-tools: Agent402 tools for use with Strands Agents (TypeScript).
// Formerly agent402-strands.
//
// Turn the Agent402 catalog (500+ pay-per-call web tools) into Strands
// `tool({...})` instances the agent can invoke, with payment handled for you
// under the hood by agent402-client (proof-of-work for the free tier,
// x402+USDC for wallet-only tools when you pass a payFetch).
//
//   import { Agent } from "@strands-agents/sdk";
//   import { agent402Tools } from "agent402-agent-loop-tools";
//
//   const { tools } = await agent402Tools({ slugs: ["extract","hash","render"] });
//   const agent = new Agent({ tools });
//   const out = await agent.invoke("Hash 'hello world' with sha256");
//
// Works with Strands Agents wherever it runs, including on Amazon Bedrock AgentCore.

import { Agent402, Agent402Error, WalletRequiredError, UnknownToolError, errorOfAnswer, agent402ErrorOf, isNetworkFailure, noteHost, toolErrorResult, creditsKeySetting, baseUrlSetting, creditsPayFor } from "agent402-client";
// The error family of agent402-client: every failure of a tool call is an
// Agent402Error with a stable `code`, the same classes the client throws.
export { Agent402Error, ERROR_CODES, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, WalletRequiredError, PaymentSetupRequiredError, SpendingLimitError, UnknownToolError, RequestFailedError, InsufficientFundsError, PaymentRefusedError, BadInputError, RateLimitedError, ServerError, NetworkError, CallFailedError, AsyncJobPendingError, toolErrorResult, creditsBalance } from "agent402-client";
import { CATALOG_TOOLS, catalogToolRunner, defaultSlugsOf, isCatalogTool } from "./catalog-tools.js";
export { CATALOG_TOOL_NAMES, FLAGSHIP_SLUGS } from "./catalog-tools.js";

// Keep in lockstep with package.json: the User-Agent product token that names
// this package on every call it sends.
const USER_AGENT = "agent402-agent-loop-tools/0.7.0";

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

// Strands tool names, function-name shape, conservative.
const sanitizeName = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

/**
 * Fetch the Agent402 catalog and return:
 *   - `tools`:    Strands Tool[] ready to pass to `new Agent({ tools })`
 *   - `execute`:  async (name, args) => result, pays under the hood
 *   - `client`:   the underlying Agent402 client (use for find()/clearCache())
 *
 * By default `tools` is the small default set: catalog_search, catalog_find
 * and catalog_call, plus the hosted connector's flagship tools the catalog
 * lists (well under 128 tools). `slugs` lists exactly those tools;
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
  const [strands, zodMod] = await Promise.all([loadStrands(), loadZod()]);
  const z = zodMod.z || zodMod.default?.z || zodMod;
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
      else if (freeOnly === false && refused.length && onDroppedSlug !== "ignore") console.warn(`[agent402-agent-loop-tools] ${refused.map(walletOnly).join("; ")}: every call to it will be refused with this key`);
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

  // Strands `tool({...})` accepts a Zod schema directly. Convert from the
  // simple JSON Schema shapes Agent402 emits, keeps users off needing their
  // own conversion step. Strands callbacks can return any JSON-serializable
  // value directly, so no string-wrapping step is needed here.
  const tools = meta.map((m) => strands.tool({
    name: m.name,
    description: m.description,
    inputSchema: jsonSchemaToZod(m.schema, z),
    callback: inFamily((input) => m.run(input), m.slug || m.name, returnErrors === true),
  }));

  return { client, tools, execute: makeExecute(client, meta, runCatalogTool, returnErrors === true), dropped };
}

async function loadStrands() {
  try {
    return await import("@strands-agents/sdk");
  } catch {
    throw new Error("agent402-agent-loop-tools requires '@strands-agents/sdk'. Install it with: npm install @strands-agents/sdk");
  }
}

async function loadZod() {
  try {
    return await import("zod");
  } catch {
    throw new Error("agent402-agent-loop-tools requires 'zod'. Install it with: npm install zod");
  }
}

/** The tool count above which a fullCatalog list is named on stderr: a
 *  model picks worse from a long list, and a chat API refuses a request
 *  carrying more tool definitions than it accepts. */
export const WHOLE_CATALOG_WARN_AT = 64;
function warnWholeCatalog(count) {
  if (count <= WHOLE_CATALOG_WARN_AT) return;
  console.warn(`[agent402-agent-loop-tools] fullCatalog: returned ${count} tools. The default set (catalog_search, catalog_find, catalog_call and the flagship tools) or { slugs: [...] } keeps the list short: a model picks better from a short list, and a request carrying this many tools may be refused.`);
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

// Minimal JSON Schema → Zod converter for the shapes Agent402 emits. Object
// schemas with primitive/array/object properties cover every tool in the
// catalog; anything we don't recognize falls back to z.any().
function jsonSchemaToZod(schema, z) {
  if (!schema || schema.type !== "object" || !schema.properties) return z.object({}).passthrough();
  const shape = {};
  const required = new Set(schema.required || []);
  for (const [key, prop] of Object.entries(schema.properties)) {
    let s;
    switch (prop?.type) {
      case "string": s = z.string(); break;
      case "number": case "integer": s = z.number(); break;
      case "boolean": s = z.boolean(); break;
      case "array": s = z.array(z.any()); break;
      case "object": s = z.record(z.any()); break;
      default: s = z.any();
    }
    if (prop?.description) s = s.describe(prop.description);
    if (!required.has(key)) s = s.optional();
    shape[key] = s;
  }
  // passthrough() lets extra fields the model invents pass through to the
  // tool: Agent402 ignores unknowns anyway, and over-strict schemas confuse
  // agents.
  return z.object(shape).passthrough();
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
  console.warn(`[agent402-agent-loop-tools] slugs: ${text}. (onDroppedSlug: "throw" makes this an error, "ignore" says nothing.)`);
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
