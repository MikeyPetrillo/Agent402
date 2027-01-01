// agent402-worker-functions: Agent402 as a worker and function set for use with
// the GAME framework (@virtuals-protocol/game).
//
// Gives a GAME agent the Agent402 catalog (500+ pay-per-call web tools) through
// four catalog functions (search, find, call, about) plus one function per
// flagship tool the server lists. Payment is handled by agent402-client: a few
// seconds of proof-of-work for the free tier, or an x402 USDC payment signed by
// a spending key the caller supplies for wallet-only tools, always under the
// client's spending ceilings.
//
//   import { GameAgent } from "@virtuals-protocol/game";
//   import { agent402Worker } from "agent402-worker-functions";
//
//   const worker = await agent402Worker();            // free tier only
//   const agent = new GameAgent(process.env.GAME_API_KEY, {
//     name: "Researcher", goal: "Answer with live data", description: "Uses Agent402 tools",
//     workers: [worker],
//   });
//
// `agent402FunctionSpecs()` returns the same functions as plain objects
// ({ name, description, args, executable }) for hosts that wrap them
// themselves; it needs no framework package.

import { Agent402, evmKeyOrNull, Agent402Error, WalletRequiredError, errorOfAnswer, agent402ErrorOf, isNetworkFailure, noteHost, toolErrorResult, creditsKeySetting, baseUrlSetting, maxPerCallSetting, creditsPayFor } from "agent402-client";
// The error family of agent402-client: every failure of a tool call is an
// Agent402Error with a stable `code`, the same classes the client throws.
export { Agent402Error, ERROR_CODES, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, WalletRequiredError, PaymentSetupRequiredError, SpendingLimitError, UnknownToolError, RequestFailedError, InsufficientFundsError, PaymentRefusedError, BadInputError, RateLimitedError, ServerError, NetworkError, CallFailedError, AsyncJobPendingError, toolErrorResult, creditsBalance } from "agent402-client";

// Keep in lockstep with package.json: the User-Agent product token that names
// this package on every call it sends.
const USER_AGENT = "agent402-worker-functions/0.4.0";

/** The hosted connector's flagship tools, by catalog slug (src/mcp-flagship.js
 *  FLAGSHIP_SLUGS; the package's test holds the two lists equal). A slug the
 *  server does not list is skipped at build time and named in `skipped`, and so
 *  is one a credits key does not pay for when a credits key is the only payment. */
export const FLAGSHIP_SLUGS = Object.freeze([
  "pdf-to-markdown",
  "us-macro-series",
  "weather-current",
  "render",
  "stock-quote",
  "transcribe",
  "memory-read",
  "memory-write",
  "decide",
  "decide-execute",
]);

/** Default per-call ceiling in USD: it covers every fixed price in the Agent402
 *  catalog, so it protects the wallet without refusing a listed tool. */
export const DEFAULT_MAX_PER_CALL_USD = 5;

/** Most rows agent402_search and agent402_find return in one answer. */
export const MAX_ROWS = 20;

// Discovery reads (catalog, find, pricing, a proof-of-work challenge) settle
// nothing, so a 503 the server sheds under load is safe to repeat. It is
// retried only when it names its own delay (a Retry-After header or a
// retryAfterSeconds body field), at most DISCOVERY_ATTEMPTS tries in all, each
// wait capped at DISCOVERY_MAX_WAIT_MS. A paid call never goes through here: a
// repeat of one could settle twice.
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
const DISCOVERY_TIMEOUT_MS = 15000;
// The catalog read agent402_search and agent402_about share, kept this long.
const PRICING_TTL_MS = 10 * 60 * 1000;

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
async function discoveryFetch(fetchImpl, label, url) {
  let r;
  let attempts = 0;
  for (;;) {
    attempts++;
    try { r = await fetchImpl(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) }); }
    catch (e) { throw isNetworkFailure(e) ? agent402ErrorOf(noteHost(e, url), { unpaid: true }) : e; }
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
// `error` text joins the message, and `.status` and `.body` are set, so a
// planner sees why the call failed (a refusal, a limit, a missing parameter).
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

/** The per-call ceiling agent402-client gets: the default when unset, null (no
 *  ceiling) for 0 or "off", the amount for a USD number. A value that does not
 *  parse (text, negative, NaN, empty) keeps the default and is named once on
 *  stderr, so a typo never removes the ceiling. */
export function resolveMaxPerCallUsd(v, warn = (m) => console.error(m)) {
  if (v === undefined || v === null) return DEFAULT_MAX_PER_CALL_USD;
  const raw = String(v).trim().toLowerCase();
  if (raw === "off") return null;
  const n = raw === "" ? NaN : Number(raw);
  if (Number.isFinite(n) && n >= 0) return n === 0 ? null : n;
  const shown = String(v).length <= 16 ? JSON.stringify(String(v)) : "(a long value, not shown)";
  warn(`[agent402-worker-functions] maxPerCallUsd=${shown} is not a USD amount, 0 or "off"; keeping the default $${DEFAULT_MAX_PER_CALL_USD} per-call ceiling`);
  return DEFAULT_MAX_PER_CALL_USD;
}

/** An opt-in ceiling (daily, per host): null when unset, else a USD number.
 *  A value that does not parse is refused at build time, so a typo never
 *  leaves the caller believing a ceiling holds. */
function optionalCeiling(name, v) {
  if (v === undefined || v === null) return null;
  const n = Number(v);
  if (typeof v === "boolean" || !Number.isFinite(n) || n < 0 || String(v).trim() === "") {
    throw new TypeError(`[agent402-worker-functions] ${name} must be a USD amount (a number at least 0)`);
  }
  return n;
}

/** A fresh x402 client and its paying fetch from a hex spending key. The peers
 *  (@x402/fetch, @x402/evm, viem) are the caller's; a key with a peer missing
 *  is an error that names the install, never a silent fall back to free. */
async function x402FromKey(walletKey, fetchImpl) {
  const pk = evmKeyOrNull(walletKey);
  if (!pk) throw new TypeError("[agent402-worker-functions] walletKey is not an EVM private key (0x followed by 64 hex characters); the value is not shown");
  let mods;
  try {
    mods = await Promise.all([import("@x402/fetch"), import("viem/accounts"), import("@x402/evm"), import("@x402/evm/exact/client")]);
  } catch {
    throw new Error("[agent402-worker-functions] walletKey needs @x402/fetch, @x402/evm and viem: npm install @x402/fetch @x402/evm viem");
  }
  const [{ wrapFetchWithPayment, x402Client }, { privateKeyToAccount }, { toClientEvmSigner }, { registerExactEvmScheme }] = mods;
  const client = new x402Client();
  // agent402-client's signing guard holds each payment to this package's
  // ceilings and prices it from known assets, so the library's default
  // control (its own default assets only, a fixed amount) is replaced.
  client.setSpendControls?.(false);
  registerExactEvmScheme(client, { signer: toClientEvmSigner(privateKeyToAccount(pk)) });
  return { client, payFetch: wrapFetchWithPayment(fetchImpl, client) };
}

// GAME hands every argument as the model wrote it, usually a string. Each value
// is read into the type the tool's input schema names; a value that does not
// read is an input error the planner can correct, never a guessed default.
export function coerceArg(value, prop = {}) {
  if (value === undefined || value === null) return undefined;
  const type = Array.isArray(prop.type) ? prop.type.find((t) => t !== "null") : prop.type;
  const text = typeof value === "string" ? value.trim() : null;
  if (type === "number" || type === "integer") {
    if (typeof value === "number") return value;
    const n = text === "" || text === null ? NaN : Number(text);
    if (!Number.isFinite(n) || (type === "integer" && !Number.isInteger(n))) throw inputError(`expected ${type === "integer" ? "an integer" : "a number"}`);
    return n;
  }
  if (type === "boolean") {
    if (typeof value === "boolean") return value;
    if (text === "true") return true;
    if (text === "false") return false;
    throw inputError('expected "true" or "false"');
  }
  if (type === "object" || type === "array") {
    if (typeof value === "object") return value;
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw inputError(`expected a JSON ${type}`); }
    if (type === "array" ? !Array.isArray(parsed) : (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))) throw inputError(`expected a JSON ${type}`);
    return parsed;
  }
  return typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
}

function inputError(message) {
  const e = new TypeError(message);
  e.inputError = true;
  return e;
}

const done = (feedback) => ({ status: "done", feedback });
const failed = (feedback) => ({ status: "failed", feedback });
const asText = (v) => (typeof v === "string" ? v : JSON.stringify(v));

/** The failure a planner reads: the client's own words, plus how to allow a
 *  refused payment. Nothing is signed on a ceiling refusal. */
function callFailure(slug, e) {
  const msg = String(e?.message || e);
  if (e?.name === "SpendingLimitError") {
    const perCall = e.limit === "maxPerCallUsd" || e.details?.limit === "maxPerCallUsd";
    return failed(`Agent402 refused to pay for ${slug}: ${msg}${perCall && !/set it to 0 or "off"/.test(msg) ? `; nothing was signed. Raise maxPerCallUsd (default $${DEFAULT_MAX_PER_CALL_USD}), or set it to 0 or "off", to allow it` : ""}`);
  }
  if (e?.name === "WalletRequiredError") {
    const walletOnly = msg.includes(WalletRequiredError.WALLET_ONLY_HINT);
    return failed(`Agent402 tool ${slug} is paid and this worker has no way to pay for it: nothing was signed or charged. Build the worker with ${walletOnly ? "" : "creditsKey (a prepaid credits key, bought by card), "}walletKey (a spending key), payFetch with x402Client or mppClient (MPP) to pay for it${walletOnly ? " (a credits key does not pay for this tool)" : ""}, or pick a free-tier tool from agent402_find.`);
  }
  if (e?.code === "INSUFFICIENT_FUNDS") {
    return failed(`Agent402 ${slug} was not paid for: the paying wallet does not hold enough (${msg}). Do not call it again until the wallet is funded; pick a free-tier tool from agent402_find meanwhile.`);
  }
  if (e?.code === "UNKNOWN_TOOL") return failed(`Agent402 ${slug} failed [UNKNOWN_TOOL]: no tool has this slug. Find one with agent402_find, then call it by the slug it returns.`);
  // A credits refusal says to top up, change a limit or use a wallet.
  const next = e?.credits === true && e.status === 402 ? ` ${toolErrorResult(e).error.nextStep}` : "";
  return failed(`Agent402 ${slug} failed${typeof e?.code === "string" ? ` [${e.code}]` : ""}: ${msg}${next}`);
}

const payWithOf = (row, free) => (free ? "proof-of-work (free)" : creditsPayFor(row) ? "a credits key (by card) or a wallet" : "a wallet");

const fnName = (slug) => `agent402_${String(slug).replace(/[^a-zA-Z0-9]+/g, "_")}`.slice(0, 64);

function shortDesc(text) {
  const d = String(text || "").split("\n\n")[0].trim();
  return d.length > 400 ? d.slice(0, 397) + "..." : d;
}

/** The JSON schema of a catalog route's input, from /openapi.json. */
function inputSchemaOf(method, op) {
  if (String(method).toLowerCase() === "get") {
    const params = op.parameters || [];
    return {
      type: "object",
      properties: Object.fromEntries(params.map((p) => [p.name, { type: p.schema?.type || "string", description: p.description }])),
      required: params.filter((p) => p.required).map((p) => p.name),
    };
  }
  return op.requestBody?.content?.["application/json"]?.schema || { type: "object", properties: {} };
}

/**
 * The catalog functions and the flagship functions as plain objects:
 * `{ name, description, args, executable(args, logger) }`, where `executable`
 * resolves to `{ status: "done" | "failed", feedback }` and never throws.
 *
 * @param {object} [opts]
 * @param {string} [opts.baseUrl]  the service address (default AGENT402_URL, else https://agent402.tools)
 * @param {typeof fetch} [opts.fetchImpl]   fetch for free discovery and as the base of the paying fetch
 * @param {typeof fetch} [opts.payFetch]    a fetch that pays over x402 (wrapped by @x402/fetch); pass x402Client with it so the ceilings hold on the payment that is signed
 * @param {object} [opts.x402Client]        the x402 client behind payFetch
 * @param {object} [opts.mppClient]        an mppx client (Mppx.create from mppx/client) or any signer with createCredential(response); MPP charges are paid with it while a ceiling is set; with every ceiling off and a wallet set, calls are paid through the x402 wallet alone
 * @param {string} [opts.walletKey]         a hex EVM spending key; the paying fetch is built from it (needs @x402/fetch, @x402/evm, viem)
 * @param {string} [opts.creditsKey]        a prepaid credits key (a402_...) for Agent402's own services; left out, AGENT402_CREDITS_KEY is read when no wallet option is passed (null reads neither)
 * @param {number|string} [opts.maxPerCallUsd=5]  ceiling on one paid call (USD); 0 or "off" turns it off
 * @param {number} [opts.dailyLimitUsd]     ceiling on rolling 24-hour paid spend (USD), opt-in
 * @param {number} [opts.maxPerHostUsd]     ceiling on rolling 24-hour paid spend to one seller host (USD), opt-in
 * @param {string[]} [opts.slugs]           catalog tools to expose as their own functions (default FLAGSHIP_SLUGS; [] for none)
 * @returns {Promise<{ specs: object[], client: Agent402, slugs: string[], skipped: string[] }>}
 */
export async function agent402FunctionSpecs({
  baseUrl: address, fetchImpl = globalThis.fetch, payFetch, x402Client, mppClient = null, walletKey, creditsKey: creditsOption,
  maxPerCallUsd: maxPerCallOption, dailyLimitUsd, maxPerHostUsd, slugs: slugsOption,
} = {}) {
  const slugs = slugsOption === undefined ? FLAGSHIP_SLUGS : slugsOption;
  const wallet = Boolean(walletKey != null || payFetch || x402Client || mppClient);
  const creditsKey = creditsKeySetting(creditsOption, { wallet, baseUrl: address });
  const baseUrl = baseUrlSetting(address);
  if (typeof baseUrl !== "string" || !/^https?:\/\//i.test(baseUrl)) throw new TypeError("[agent402-worker-functions] baseUrl must be an http(s) URL");
  if (slugs != null && (!Array.isArray(slugs) || slugs.some((s) => typeof s !== "string"))) throw new TypeError("[agent402-worker-functions] slugs must be an array of catalog slugs");
  if (walletKey != null && payFetch) throw new TypeError("[agent402-worker-functions] pass walletKey or payFetch, not both");
  let base = baseUrl;
  while (base.endsWith("/")) base = base.slice(0, -1);
  const maxPerCall = resolveMaxPerCallUsd(maxPerCallSetting(maxPerCallOption));
  const daily = dailyLimitUsd === undefined ? undefined : optionalCeiling("dailyLimitUsd", dailyLimitUsd);
  const perHost = optionalCeiling("maxPerHostUsd", maxPerHostUsd);
  const paying = walletKey != null && !creditsKey ? await x402FromKey(walletKey, fetchImpl) : null;
  // ONE client for the life of these functions: the rolling daily and per-host
  // ceilings live in its ledger, so every call counts against the same one.
  const client = new Agent402({
    userAgent: USER_AGENT, baseUrl: base, fetchImpl,
    fetch: paying?.payFetch ?? payFetch, x402Client: paying?.client ?? x402Client ?? null, mppClient,
    creditsKey, maxPerCallUsd: maxPerCall, dailyLimitUsd: daily, maxPerHostUsd: perHost,
  });

  let pricingAt = 0;
  let pricing = null;
  const readPricing = async () => {
    if (pricing && Date.now() - pricingAt < PRICING_TTL_MS) return pricing;
    const r = await discoveryFetch(fetchImpl, "Agent402 catalog read failed (GET /api/pricing)", `${base}/api/pricing`);
    pricing = await jsonOf(r);
    pricingAt = Date.now();
    return pricing;
  };
  const row = (e) => ({
    slug: e.slug, name: e.name, price: e.price, category: e.category,
    payWith: payWithOf(e, e.computePayable !== false), walletRequired: e.computePayable === false, modelBacked: e.modelBacked === true,
    description: shortDesc(e.description),
  });
  const rowsOf = (k) => {
    const n = Math.floor(Number(k));
    return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_ROWS) : null;
  };

  const search = {
    name: "agent402_search",
    description:
      "List Agent402 catalog tools whose name, slug, category or description contain every word of a query " +
      "(for example 'dns', 'pdf', 'crypto price'). Each row has slug, price, category and whether it is paid (by card with a credits key, or from a wallet). Free: no payment is made.",
    args: [
      { name: "query", description: "Words the tool's name or description should contain", type: "string" },
      { name: "limit", description: `How many rows to return (default 10, at most ${MAX_ROWS})`, type: "number", optional: true },
    ],
    executable: async (args = {}) => {
      try {
        const q = String(args.query ?? "").trim().toLowerCase();
        if (!q) return failed('agent402_search needs a "query": words the tool should match, for example "dns lookup"');
        const limit = args.limit == null || args.limit === "" ? 10 : rowsOf(coerceArg(args.limit, { type: "number" }));
        if (limit == null) return failed(`agent402_search "limit" must be a number from 1 to ${MAX_ROWS}`);
        const words = q.split(/\s+/).filter(Boolean).slice(0, 12);
        const endpoints = (await readPricing()).endpoints || [];
        const scored = [];
        for (const e of endpoints) {
          const head = `${e.slug || ""} ${e.name || ""} ${e.category || ""}`.toLowerCase();
          const hay = `${head} ${e.description || ""}`.toLowerCase();
          if (!words.every((w) => hay.includes(w))) continue;
          scored.push({ e, score: words.filter((w) => head.includes(w)).length });
        }
        scored.sort((a, b) => b.score - a.score || String(a.e.slug).localeCompare(String(b.e.slug)));
        const results = scored.slice(0, limit).map((s) => row(s.e));
        return done(JSON.stringify({ query: q, matched: scored.length, returned: results.length, complete: results.length === scored.length, truncated: results.length < scored.length, results }));
      } catch (e) {
        return failed(e?.inputError ? `agent402_search: ${e.message}` : `agent402_search failed: ${e?.message || e}`);
      }
    },
  };

  const find = {
    name: "agent402_find",
    description:
      "Resolve a task to the best-matching Agent402 tools (web pages, PDFs, OCR, market and crypto data, DNS and TLS checks and more), " +
      "each with slug, price, whether it is paid (by card with a credits key, or from a wallet), its input schema and a ready example. Run one with agent402_call. Free: no payment is made.",
    args: [
      { name: "task", description: "What you need done, in your own words, for example 'extract the article text from a URL'", type: "string" },
      { name: "k", description: `How many matches to return (default 5, at most ${MAX_ROWS})`, type: "number", optional: true },
    ],
    executable: async (args = {}) => {
      try {
        const task = String(args.task ?? "").trim();
        if (!task) return failed('agent402_find needs a "task": what you need done');
        const k = args.k == null || args.k === "" ? 5 : rowsOf(coerceArg(args.k, { type: "number" }));
        if (k == null) return failed(`agent402_find "k" must be a number from 1 to ${MAX_ROWS}`);
        const r = await discoveryFetch(fetchImpl, "agent402_find failed (GET /api/find)", `${base}/api/find?q=${encodeURIComponent(task)}&k=${k}`);
        const j = await jsonOf(r);
        const results = (j.results || []).map((t) => ({
          slug: t.slug, name: t.name, price: t.price, route: t.route,
          payWith: payWithOf(t, !(t.computePayable === false || t.walletOnly === true)), walletRequired: t.computePayable === false || t.walletOnly === true,
          description: shortDesc(t.description), inputSchema: t.inputSchema ?? null, example: t.example ?? t.input ?? null,
        }));
        const out = { task, results };
        for (const f of ["matched", "returned", "complete", "truncated"]) if (j[f] !== undefined) out[f] = j[f];
        return done(JSON.stringify(out));
      } catch (e) {
        return failed(e?.inputError ? `agent402_find: ${e.message}` : String(e?.message || e));
      }
    },
  };

  const call = {
    name: "agent402_call",
    description:
      "Run an Agent402 tool by slug (from agent402_find or agent402_search) with its input as a JSON object, and return the tool's JSON. " +
      "Free-tier tools are paid with a few seconds of proof-of-work; paid tools from this worker's prepaid credits key (bought by card) or its " +
      "wallet (USDC), under its per-call ceiling (and its daily ceiling when one is set).",
    args: [
      { name: "slug", description: "Tool slug, for example 'hash', 'extract' or 'dns-lookup'", type: "string" },
      { name: "params", description: "The tool's input as a JSON object, in the shape of the example agent402_find returned, for example {\"text\":\"hello\"}", type: "string", optional: true },
    ],
    executable: async (args = {}) => {
      const slug = String(args.slug ?? "").trim();
      if (!slug) return failed('agent402_call needs a "slug": find one with agent402_find');
      let params;
      try {
        params = args.params == null || args.params === "" ? {} : coerceArg(args.params, { type: "object" });
      } catch {
        return failed(`agent402_call "params" for ${slug} must be a JSON object, for example {"text":"hello"}; nothing was called`);
      }
      try {
        return done(asText(await client.call(slug, params)));
      } catch (e) {
        return callFailure(slug, e);
      }
    },
  };

  const about = {
    name: "agent402_about",
    description: "What Agent402 is, how it is paid, how many tools it serves right now, and this worker's spend so far. Free.",
    args: [],
    executable: async () => {
      try {
        const endpoints = (await readPricing()).endpoints || [];
        return done(JSON.stringify({
          name: "Agent402",
          baseUrl: base,
          tools: endpoints.length,
          freeTier: endpoints.filter((e) => e.computePayable).length,
          pay: "proof-of-work for free-tier tools; a prepaid credits key (bought by card where sold) for paid tools on Agent402's own services, or x402 (USDC) from this worker's spending key",
          spending: client.spendingSummary(),
          discover: `${base}/api/find?q=<task>`,
          docs: `${base}/llms.txt`,
        }));
      } catch (e) {
        return failed(String(e?.message || e));
      }
    },
  };

  const specs = [search, find, call, about];
  const wanted = [...new Set(slugs || [])];
  const listed = [];
  const skipped = [];
  if (wanted.length) {
    const r = await discoveryFetch(fetchImpl, `Could not load ${base}/openapi.json`, `${base}/openapi.json`);
    const spec = await jsonOf(r);
    const ops = new Map();
    for (const [, methods] of Object.entries(spec.paths || {})) {
      for (const [method, op] of Object.entries(methods || {})) {
        const slug = op?.operationId?.replace(/Get$/, "");
        if (slug && !ops.has(slug)) ops.set(slug, { method, op });
      }
    }
    const priced = new Map(((await readPricing()).endpoints || []).map((e) => [e.slug, e]));
    for (const slug of wanted) {
      const found = ops.get(slug);
      const entry = priced.get(slug);
      if (!found || !entry || (slugsOption === undefined && creditsKey && !wallet && !creditsPayFor(entry))) { skipped.push(slug); continue; }
      if (creditsKey && !wallet && !creditsPayFor(entry)) console.warn(`[agent402-worker-functions] slugs: "${slug}" takes a wallet payment, not a credits key (creditsPay: false in /api/pricing): every call to it will be refused with this key`);
      listed.push(slug);
      specs.push(slugSpec(slug, entry, inputSchemaOf(found.method, found.op), client));
    }
  }
  return { specs, client, slugs: listed, skipped };
}

/** One catalog tool as its own function: each top-level input field is a
 *  GAME argument, read back into the type the tool's schema names. */
function slugSpec(slug, entry, schema, client) {
  const props = schema?.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const args = Object.entries(props).map(([name, p]) => ({
    name,
    description: shortDesc(p?.description || name) + (["object", "array"].includes(p?.type) ? ` (a JSON ${p.type})` : ""),
    type: Array.isArray(p?.type) ? p.type.find((t) => t !== "null") || "string" : p?.type || "string",
    ...(required.has(name) ? {} : { optional: true }),
  }));
  const pay = entry.computePayable === false ? `Paid, ${entry.price} per call, ${creditsPayFor(entry) ? "from a prepaid credits key (by card) or a wallet" : "from a wallet"}.` : `Free tier (proof-of-work), listed at ${entry.price}.`;
  return {
    name: fnName(slug),
    description: `${shortDesc(entry.description)} ${pay}${entry.modelBacked ? " Model-backed." : ""}`.trim(),
    args,
    executable: async (input = {}) => {
      const params = {};
      for (const [name, p] of Object.entries(props)) {
        if (!(name in input)) continue;
        try {
          const v = coerceArg(input[name], p);
          if (v !== undefined) params[name] = v;
        } catch (e) {
          return failed(`${fnName(slug)} "${name}": ${e.message}; nothing was called`);
        }
      }
      const missing = [...required].filter((n) => params[n] === undefined || params[n] === "");
      if (missing.length) return failed(`${fnName(slug)} needs ${missing.map((n) => `"${n}"`).join(", ")}; nothing was called`);
      try {
        return done(asText(await client.call(slug, params)));
      } catch (e) {
        return callFailure(slug, e);
      }
    },
  };
}

async function loadGame() {
  try { return await import("@virtuals-protocol/game"); }
  catch { throw new Error("agent402-worker-functions requires '@virtuals-protocol/game': npm install @virtuals-protocol/game"); }
}

/** The functions as GameFunction instances (needs @virtuals-protocol/game).
 *  Takes the options agent402FunctionSpecs takes. */
export async function agent402Functions(opts = {}) {
  const game = opts.game || (await loadGame());
  const built = await agent402FunctionSpecs(opts);
  const status = (s) => (s === "done" ? game.ExecutableGameFunctionStatus.Done : game.ExecutableGameFunctionStatus.Failed);
  const functions = built.specs.map((s) => new game.GameFunction({
    name: s.name,
    description: s.description,
    args: s.args,
    executable: async (args, logger) => {
      const out = await s.executable(args || {}, logger);
      return new game.ExecutableGameFunctionResponse(status(out.status), out.feedback);
    },
  }));
  return { functions, client: built.client, slugs: built.slugs, skipped: built.skipped };
}

/** A GameWorker holding every function (needs @virtuals-protocol/game). Its
 *  environment carries this worker's spend, so the planner sees what was paid.
 *  Takes the options agent402FunctionSpecs takes, plus id, name and description. */
export async function agent402Worker(opts = {}) {
  const game = opts.game || (await loadGame());
  const { functions, client } = await agent402Functions({ ...opts, game });
  return new game.GameWorker({
    id: opts.id || "agent402_worker",
    name: opts.name || "Agent402 tools",
    description: opts.description ||
      "Finds and runs Agent402 web tools: search the catalog, find the tool for a task, call it by slug, and the flagship tools directly. " +
      "Free-tier tools run by proof-of-work; paid tools are paid from a prepaid credits key or a wallet, under a per-call ceiling.",
    functions,
    getEnvironment: async () => ({ agent402: { spending: client.spendingSummary() } }),
  });
}

export default agent402Worker;
