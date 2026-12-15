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

import { Agent402 } from "agent402-client";
import { CATALOG_TOOLS, catalogToolRunner, defaultSlugsOf, isCatalogTool } from "./catalog-tools.js";
export { CATALOG_TOOL_NAMES, FLAGSHIP_SLUGS } from "./catalog-tools.js";

const DEFAULT_BASE = "https://agent402.tools";
// Keep in lockstep with package.json: the User-Agent product token that names
// this package on every call it sends.
const USER_AGENT = "agent402-function-calling/0.6.2";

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
 * @param {boolean}  [opts.freeOnly]  Only compute-payable tools (no wallet needed). Defaults to true for `slugs` and `fullCatalog` lists; the default set keeps its flagships unless freeOnly: true is passed
 * @param {typeof fetch} [opts.fetch]      An x402-wrapped fetch (only needed for wallet-only tools)
 * @param {number} [opts.maxPerCallUsd]   Spending caps passed to agent402-client ($5 per call by default from 0.10.0):
 * @param {number} [opts.dailyLimitUsd]   a paid call over one is refused before anything is signed
 * @param {number} [opts.maxPerHostUsd]
 * @param {object} [opts.x402Client]      The @x402/core client your fetch wraps, so the caps hold at signing
 * @param {object} [opts.mppClient]       An mppx client (Mppx.create from mppx/client), so MPP charges are paid under the caps
 */
export async function agent402Tools({ baseUrl = DEFAULT_BASE, slugs, fullCatalog = false, freeOnly, fetch: payFetch, maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient } = {}) {
  const client = new Agent402({ userAgent: USER_AGENT, baseUrl, fetch: payFetch, ...capOptions({ maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient }) });
  // Bounded discovery fetch: caller picks baseUrl, so cap the wait. Node ≥18
  // exposes AbortSignal.timeout() (declared in package.json engines).
  const r = await discoveryFetch(globalThis.fetch, `Could not load ${baseUrl}/openapi.json`, `${baseUrl}/openapi.json`, () => ({ signal: AbortSignal.timeout(15000) }));
  const spec = await jsonOf(r);

  const wanted = slugs ? new Set(slugs) : null;
  const whole = !wanted && fullCatalog === true;
  const free = freeOnly ?? Boolean(wanted || whole);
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

  // Authoritative freeOnly filter: /openapi.json doesn't carry computePayable,
  // but /api/pricing does. One extra HTTP call, cached for the life of the result.
  if (free) {
    const pr = await discoveryFetch(globalThis.fetch, `Could not load ${baseUrl}/api/pricing`, `${baseUrl}/api/pricing`, () => ({ signal: AbortSignal.timeout(15000) }));
    const pricing = await jsonOf(pr);
    const payable = new Set((pricing.endpoints || []).filter((e) => e.computePayable).map((e) => e.slug));
    tools = tools.filter((t) => payable.has(slugByName.get(t.function.name)));
  }

  if (!wanted && !whole) tools = [...CATALOG_TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: structuredClone(t.schema) } })), ...tools];
  if (whole) warnWholeCatalog(tools.length);
  return { client, tools, execute: makeExecute(client, slugByName, runnerFor(baseUrl, client)) };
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
    getJSON: async (path) => jsonOf(await discoveryFetch(globalThis.fetch, `GET ${path}`, `${base}${path}`, () => ({ signal: AbortSignal.timeout(15000) }))),
    call: (slug, params) => client.call(slug, params),
  });
}

function makeExecute(client, slugByName, runCatalogTool) {
  return async function execute(name, args) {
    if (isCatalogTool(name)) return runCatalogTool(name, args ?? {});
    const slug = slugByName.get(name) || name;
    return client.call(slug, args ?? {});
  };
}

/**
 * Standalone executor for users who built their tool list a different way
 * (e.g. generated server-side, persisted in a database). Returns an
 * `execute(name, args)` that calls Agent402 with PoW or x402 payment, and
 * runs catalog_search, catalog_find and catalog_call.
 */
export function agent402Execute({ baseUrl = DEFAULT_BASE, fetch: payFetch, maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient } = {}) {
  const client = new Agent402({ userAgent: USER_AGENT, baseUrl, fetch: payFetch, ...capOptions({ maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient }) });
  return makeExecute(client, new Map(), runnerFor(baseUrl, client));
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

/** The opt-in spending caps a caller passed, as agent402-client options.
 *  None are set by default: a caller who sets none is never refused a
 *  purchase. */
function capOptions({ maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client, mppClient } = {}) {
  const out = {};
  for (const [k, v] of Object.entries({ maxPerCallUsd, dailyLimitUsd, maxPerHostUsd })) if (v != null) out[k] = v;
  if (x402Client) out.x402Client = x402Client;
  if (mppClient) out.mppClient = mppClient;
  return out;
}
