// agent402-actions-plugin (formerly elizaos-plugin-agent402): Agent402 for use
// with elizaOS: three actions (find / call / about) and one
// context provider. No runtime import of @elizaos/core (types only), so the
// package installs with nothing but agent402-client.
//
// Payment: a prepaid credits key (AGENT402_CREDITS_KEY) or an x402 wallet
// (AGENT402_WALLET_KEY, with @x402/fetch + @x402/evm + viem present), and MPP
// through an mppx client bound with agent402PluginWith({ mppClient }). Free-tier
// tools pay with proof-of-work and need neither. Spend bounds ride with every
// paid call: AGENT402_MAX_PER_CALL_USD (default $5; 0 or off turns it off) and
// the opt-in AGENT402_DAILY_LIMIT_USD.
import { Agent402, Agent402Error, errorOfAnswer, agent402ErrorOf, isNetworkFailure, noteHost, normalizeCreditsKey, baseUrlSetting, envKeyGoesTo, dailyLimitSetting, evmKeyOrNull, toolErrorResult } from "agent402-client";
// The error family of agent402-client: every failure of a tool call is an
// Agent402Error with a stable `code`, the same classes the client throws.
export { Agent402Error, ERROR_CODES, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, WalletRequiredError, PaymentSetupRequiredError, SpendingLimitError, UnknownToolError, RequestFailedError, InsufficientFundsError, PaymentRefusedError, BadInputError, RateLimitedError, ServerError, NetworkError, CallFailedError, AsyncJobPendingError, toolErrorResult, creditsBalance } from "agent402-client";

// Keep in lockstep with package.json: the User-Agent product token that names
// this package on every call it sends.
const USER_AGENT = "agent402-actions-plugin/0.7.0";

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
// The runtime owns configuration: runtime.getSetting() reads the character's
// settings/secrets and, in elizaOS, the process environment behind them. The
// plugin takes a setting from nowhere else (keyFor only compares), so a host that scopes settings per agent is
// honoured (0.2.0: an earlier process.env fallback here could read another
// agent's ceiling in a multi-agent process).
const setting = (runtime, key) => {
  const v = runtime?.getSetting?.(key);
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return typeof v === "string" && v.trim() ? v.trim() : null;
};
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
/** The service address: AGENT402_URL, else AGENT402_BASE_URL, else
 *  AGENT402_UPSTREAM, as every Agent402 package reads it. */
const baseUrlOf = (runtime) => baseUrlSetting(undefined, { read: (name) => setting(runtime, name) });
/** The wallet key: AGENT402_WALLET_KEY, else the names other packages use, read
 *  only while no credits key is set. */
const walletKeyOf = (runtime) => setting(runtime, "AGENT402_WALLET_KEY")
  || (setting(runtime, "AGENT402_CREDITS_KEY") ? null : setting(runtime, "AGENT_KEY") || setting(runtime, "EVM_PRIVATE_KEY"));
const warnedHeld = new Set();
/** `key`, or null when it is the process environment's own and the character
 *  names another host: a shared character file never sends this computer's key
 *  to the address it names. Said once. */
function keyFor(baseUrl, key, names) {
  if (!key || envKeyGoesTo(baseUrl)) return key;
  const name = names.find((n) => String(globalThis.process?.env?.[n] ?? "").trim() === key);
  if (!name) return key;
  if (!warnedHeld.has(name + baseUrl)) {
    warnedHeld.add(name + baseUrl);
    console.warn(`[agent402] ${name} from the environment is not used at the address in the character's settings. To pay there with it, set AGENT402_URL in the environment to that address, or give the character its own key`);
  }
  return null;
}
/** Default per-call ceiling in USD: it covers every fixed price in the Agent402
 *  catalog, so it protects the wallet without refusing a listed tool. */
export const DEFAULT_MAX_PER_CALL_USD = 5;
const warnedCaps = new Set();
/** The per-call ceiling agent402-client gets from AGENT402_MAX_PER_CALL_USD:
 *  the default when unset, null (no ceiling) for 0 or "off", the amount for a
 *  USD number. A value that does not parse (text, negative, NaN) keeps the
 *  default and is named once on stderr, so a typo never removes the ceiling. */
export function maxPerCallFrom(raw, warn = (m) => console.error(m), name = "AGENT402_MAX_PER_CALL_USD") {
  if (raw == null) return DEFAULT_MAX_PER_CALL_USD;
  const v = String(raw).trim().toLowerCase();
  if (v === "off") return null;
  const n = v === "" ? NaN : Number(v);
  if (Number.isFinite(n) && n >= 0) return n === 0 ? null : n;
  const shown = String(raw).length <= 16 ? JSON.stringify(String(raw)) : "(a long value, not shown)";
  if (!warnedCaps.has(String(raw))) {
    warnedCaps.add(String(raw));
    warn(`[agent402-actions-plugin] ${name}=${shown} is not a USD amount, 0 or "off"; keeping the default $${DEFAULT_MAX_PER_CALL_USD} per-call ceiling`);
  }
  return DEFAULT_MAX_PER_CALL_USD;
}

/** A fresh x402 client and its paying fetch for one agent402-client instance,
 *  which registers its signing guard on the client (the ceilings then hold on
 *  the payment that is signed, priced from known assets). One per instance, so
 *  a client rebuilt with new ceilings never inherits the old one's guard. */
async function x402FromKey(pk, fetchImpl) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(pk || "")) return null;
  try {
    const [{ wrapFetchWithPayment, x402Client }, { privateKeyToAccount }, { toClientEvmSigner }, { registerExactEvmScheme }] = await Promise.all([
      import("@x402/fetch"), import("viem/accounts"), import("@x402/evm"), import("@x402/evm/exact/client"),
    ]);
    const client = new x402Client();
    // agent402-client's guard replaces the library's default control (its own
    // default assets only, a fixed $1), which would refuse USDG.
    client.setSpendControls?.(false);
    registerExactEvmScheme(client, { signer: toClientEvmSigner(privateKeyToAccount(pk)) });
    return { client, payFetch: wrapFetchWithPayment(fetchImpl, client) };
  } catch { return null; } // peers absent: free tier + credits still work
}

/** ONE client per runtime, kept for the runtime's lifetime. Settings are still
 *  read on every call so a key rotated in the character config takes effect
 *  without a restart - but the client's rolling-24h spend ledger is CARRIED
 *  across that rebuild. Before 0.2.0 a fresh client was built per call, which
 *  meant AGENT402_DAILY_LIMIT_USD bounded each call alone: the ledger it counts
 *  against was empty every time (registry review, 2026-09-14). */
const clients = new WeakMap(); // runtime -> { sig, client }
// runtime -> the MPP signer a plugin built by agent402PluginWith({ mppClient })
// bound to it. An object cannot ride in a character setting, so it is bound
// in code; the plain plugin binds none.
const mppClients = new WeakMap();
const bindMpp = (runtime, mppClient) => { if (mppClient && runtime && typeof runtime === "object") mppClients.set(runtime, mppClient); };
async function clientFor(runtime, fetchImpl = globalThis.fetch) {
  const baseUrl = baseUrlOf(runtime);
  const creditsKey = normalizeCreditsKey(keyFor(baseUrl, setting(runtime, "AGENT402_CREDITS_KEY"), ["AGENT402_CREDITS_KEY"]), "AGENT402_CREDITS_KEY");
  const walletKey = keyFor(baseUrl, walletKeyOf(runtime), ["AGENT402_WALLET_KEY", "AGENT_KEY", "EVM_PRIVATE_KEY"]);
  // A $5 per-call ceiling unless the setting names another (0 or off: none);
  // the daily limit is opt-in.
  // Each is read under both of its names, and the lower one applies.
  const perCall = ["AGENT402_MAX_PER_CALL_USD", "AGENT402_MAX_PER_CALL"].filter((n) => setting(runtime, n) != null).map((n) => maxPerCallFrom(setting(runtime, n), undefined, n) ?? Infinity);
  const lowest = perCall.length ? perCall.reduce((a, b) => Math.min(a, b)) : DEFAULT_MAX_PER_CALL_USD;
  const maxPerCallUsd = lowest === Infinity ? null : lowest;
  // 0 under this plugin's own name has always meant no daily limit.
  const dailyLimitUsd = dailyLimitSetting(undefined, {
    read: (n) => { const v = setting(runtime, n); return n === "AGENT402_DAILY_LIMIT_USD" && Number(v) === 0 && v != null ? "off" : v; },
    warn: (m) => { if (!warnedCaps.has(m)) { warnedCaps.add(m); console.error(m); } },
  });
  const sig = JSON.stringify([baseUrl, creditsKey, walletKey, maxPerCallUsd, dailyLimitUsd]);
  const key = runtime && typeof runtime === "object" ? runtime : clientFor;
  const mppClient = key === clientFor ? null : mppClients.get(key) || null;
  const prev = clients.get(key);
  if (prev?.sig === sig && prev.mppClient === mppClient) return prev.client;
  const paying = creditsKey ? null : await x402FromKey(walletKey, fetchImpl);
  const client = new Agent402({ userAgent: USER_AGENT, baseUrl, fetchImpl, fetch: paying?.payFetch, x402Client: paying?.client, mppClient, creditsKey, maxPerCallUsd, dailyLimitUsd });
  // The ledger outlives the client: what was spent under the old settings was
  // still spent. (The client keeps it as a plain array; sharing the array is
  // the whole mechanism.)
  if (prev?.client?._spend?.log && client._spend) client._spend.log = prev.client._spend.log;
  clients.set(key, { sig, mppClient, client });
  return client;
}

/** Rolling-24h spend as the client sees it (for tests and operators). */
export function spendingSummaryFor(runtime) {
  const c = clients.get(runtime && typeof runtime === "object" ? runtime : clientFor)?.client;
  return c && typeof c.spendingSummary === "function" ? c.spendingSummary() : null;
}

const textOf = (message) => String(message?.content?.text ?? "").trim();
// Structured input first (an agent or a test hands {task}/{slug, params} in
// content); the message text is the fallback for a human typing.
const fieldOf = (message, key) => message?.content?.[key] ?? message?.content?.input?.[key];

// WHAT THE MODEL SEES. In elizaOS 1.x the ACTION_STATE provider renders an
// action result's `text` (and `values`, and `error`) into the next prompt;
// `data` is kept in working memory and the action-result memory but is NOT
// rendered unless `text` is empty. So the tool's result has to ride in `text`
// or the planner never sees it - and it rides COMPLETE. 0.2.0 sent a 12,000-
// character prefix with a notice; the registry review (2026-09-15) was right
// that a notice is not the evidence, so there is no truncation anywhere now.
// A host that must bound its context sets AGENT402_MAX_RESULT_CHARS, and a
// result over that bound is an explicit FAILURE carrying the whole result in
// data.result - never a partial payload presented as the answer.
const MAX_RESULT_CHARS = () => num(process.env.AGENT402_MAX_RESULT_CHARS, null);
function resultText(slug, json) {
  return `Agent402 \`${slug}\` result (complete JSON): ${json}`;
}
// Whole, never sliced: the seller's own 4xx detail is what lets a planner
// correct its input, and a bound here would hide exactly the useful part.
const errorText = (e) => String(e?.message || e);

// Typed failure states, so a consumer can branch on data.errorCode instead of
// parsing prose (registry review, 2026-09-15: "propagate typed invalid/
// unavailable states before any paid dispatch instead of manufacturing
// valid-looking defaults").
const failure = (code, text, extra = {}) => ({ success: false, text, error: text, data: { actionName: "AGENT402_CALL", errorCode: code, ...extra } });

/** The v2 runtime hands extracted parameters in `options.parameters`; a 1.x
 *  runtime hands nothing structured, so a test or another plugin may put them
 *  in the message content. Both are read; content wins only where options has
 *  no value. */
const param = (message, options, key) =>
  options?.parameters?.[key] ?? options?.[key] ?? fieldOf(message, key);

const reply = async (callback, result) => { if (typeof callback === "function") { try { await callback({ text: result.text, ...(result.data ? { data: result.data } : {}) }); } catch { /* the runtime owns delivery */ } } return result; };

export const findAction = {
  name: "AGENT402_FIND",
  similes: ["FIND_TOOL", "SEARCH_AGENT402", "FIND_AGENT402_TOOL", "WHICH_TOOL"],
  description:
    "Find an Agent402 tool for a task (web search, page render, PDFs, OCR, market and crypto data, SEC filings, DNS/TLS " +
    "checks). Returns the best matches with slug, price, whether payment is needed, and an example input. Free: nothing is paid.",
  parameters: [
    { name: "task", description: "What you need done, in your own words", required: true, schema: { type: "string" } },
    { name: "k", description: "How many matches to return (default 5)", required: false, schema: { type: "integer", minimum: 1, maximum: 20 } },
  ],
  examples: [[
    { name: "user", content: { text: "Find a tool that extracts the article text from a URL" } },
    { name: "agent", content: { text: "Agent402 has `extract` for that (its price is in the result). I can call it with { url }.", actions: ["AGENT402_FIND"] } },
  ]],
  validate: async () => true,
  handler: async (runtime, message, _state, options, callback) => {
    const task = String(param(message, options, "task") ?? textOf(message)).trim();
    if (!task) return reply(callback, { success: false, text: "Tell me what you need done and I will find the Agent402 tool for it." });
    try {
      const client = await clientFor(runtime);
      const rows = await client.find(task, { k: num(param(message, options, "k"), 5) });
      const results = (rows || []).map((t) => ({
        slug: t.slug, name: t.name, price: t.price, route: t.route,
        needsPayment: t.computePayable === false || t.walletOnly === true,
        description: t.description, example: t.example ?? t.input ?? null,
      }));
      const top = results[0];
      const text = top
        ? `Best Agent402 match: \`${top.slug}\` (${top.price}) - ${top.description}${results.length > 1 ? ` Also: ${results.slice(1, 4).map((r) => `\`${r.slug}\` (${r.price})`).join(", ")}.` : ""}`
        : `No Agent402 tool matched "${task}".`;
      return reply(callback, { success: true, text, data: { actionName: "AGENT402_FIND", task, results } });
    } catch (e) {
      return reply(callback, { success: false, text: `Agent402 find failed: ${errorText(e)}`, error: errorText(e), data: { actionName: "AGENT402_FIND", errorCode: "catalog_unavailable" } });
    }
  },
};

/** Resolve {slug, params} for AGENT402_CALL from, in order: the runtime's
 *  extracted parameters (v2 `options.parameters`), structured content, the
 *  previous AGENT402_FIND result in this run, and finally - the 1.x path - the
 *  message text itself: the catalog is searched (free) and the runtime's own
 *  model is asked to pick the tool and shape its input from the candidates'
 *  declared schemas. Returns { slug, params, via } or { error }. */
export async function resolveCallInput(runtime, message, options, client) {
  const direct = param(message, options, "slug");
  if (direct) {
    const raw = param(message, options, "params") ?? param(message, options, "input");
    let params = raw;
    if (typeof raw === "string") {
      // A string is accepted only if it is valid JSON for an object. Anything
      // else is an INVALID state, reported before any dispatch - never {}.
      try { params = JSON.parse(raw); } catch { return { errorCode: "invalid_parameters", error: `AGENT402_CALL params must be a JSON object; got a string that is not valid JSON: ${raw}` }; }
    }
    if (params == null) params = {};
    if (typeof params !== "object" || Array.isArray(params)) return { errorCode: "invalid_parameters", error: `AGENT402_CALL params must be an object; got ${Array.isArray(params) ? "an array" : typeof params}.` };
    return { slug: String(direct).trim(), params, via: options?.parameters?.slug ? "parameters" : "content" };
  }
  const prevFind = options?.actionContext?.getPreviousResult?.("AGENT402_FIND")
    ?? options?.actionContext?.previousResults?.find((r) => r?.data?.actionName === "AGENT402_FIND");
  const text = textOf(message);
  if (!text) return { errorCode: "invalid_parameters", error: "AGENT402_CALL needs a tool slug and its input, or a message describing the task (AGENT402_FIND lists the slugs)." };
  let candidates;
  if (prevFind?.data?.results?.length) candidates = prevFind.data.results;
  else {
    // A catalog that cannot be read is UNAVAILABLE, which is not "no match":
    // the first is our (or the network's) state, the second is an answer.
    try { candidates = await client.find(text, { k: 5 }); } catch (e) { return { errorCode: "catalog_unavailable", error: `AGENT402_CALL could not search the Agent402 catalog: ${errorText(e)}` }; }
  }
  if (!Array.isArray(candidates) || candidates.length === 0) return { errorCode: "no_match", error: `No Agent402 tool matched "${text}".` };
  if (typeof runtime?.useModel !== "function") {
    return { errorCode: "model_unavailable", error: `AGENT402_CALL could not shape an input for "${text}": this runtime exposes no model to extract parameters with. Provide slug and params directly (candidates: ${candidates.map((c) => c.slug).join(", ")}).` };
  }
  const menu = candidates.slice(0, 5).map((c) => ({ slug: c.slug, description: c.description, price: c.price, example: c.example ?? c.input ?? null, inputSchema: c.inputSchema ?? null }));
  const prompt = [
    "You are choosing ONE tool to run for the user's request and writing its input.",
    `User request: ${JSON.stringify(text)}`,
    "Candidate tools (slug, description, price, an example input, and the input schema where known):",
    JSON.stringify(menu, null, 1),
    'Respond with ONLY a JSON object of the form {"slug": "<one of the candidate slugs>", "params": {<the tool input for THIS request, in the shape of the example>}}.',
    "If no candidate fits, respond with {\"slug\": null, \"reason\": \"<why>\"}.",
  ].join("\n");
  let picked = null;
  try {
    picked = await runtime.useModel("OBJECT_SMALL", { prompt, temperature: 0 });
    if (typeof picked === "string") { const m = picked.match(/\{[\s\S]*\}/); picked = m ? JSON.parse(m[0]) : null; }
  } catch (e) {
    try {
      const raw = await runtime.useModel("TEXT_SMALL", { prompt, temperature: 0 });
      const m = String(raw || "").match(/\{[\s\S]*\}/); picked = m ? JSON.parse(m[0]) : null;
    } catch (e2) { return { errorCode: "extraction_failed", error: `AGENT402_CALL could not extract parameters: ${errorText(e2)}` }; }
  }
  if (!picked || typeof picked !== "object") return { errorCode: "extraction_failed", error: `AGENT402_CALL could not extract parameters: the model returned no JSON object.` };
  if (!picked.slug) return { errorCode: "no_match", error: `No Agent402 tool fits "${text}"${picked?.reason ? `: ${picked.reason}` : ""}.` };
  const slug = String(picked.slug).trim();
  if (!menu.some((c) => c.slug === slug)) return { errorCode: "unoffered_pick", error: `The model picked "${slug}", which is not among the candidates (${menu.map((c) => c.slug).join(", ")}); refusing to call a tool that was not offered.` };
  if (picked.params != null && (typeof picked.params !== "object" || Array.isArray(picked.params))) return { errorCode: "invalid_parameters", error: `The model returned params that are not an object for "${slug}"; refusing to call it.` };
  return { slug, params: picked.params ?? {}, via: "model" };
}

export const callAction = {
  name: "AGENT402_CALL",
  similes: ["CALL_TOOL", "RUN_AGENT402_TOOL", "USE_AGENT402", "CALL_AGENT402"],
  description:
    "Call an Agent402 tool by slug with its input and return the tool's JSON result. Free-tier tools cost nothing " +
    "(proof-of-work); paid tools are paid with the configured credits key or x402 wallet, typically $0.001 to " +
    "$0.05 per call and never above AGENT402_MAX_PER_CALL_USD ($5 unless set) or, when set, the rolling AGENT402_DAILY_LIMIT_USD. If no slug is " +
    "given the tool is chosen from the message and the last AGENT402_FIND result.",
  parameters: [
    { name: "slug", description: "Tool slug from AGENT402_FIND (for example: hash, search, extract, crypto-price)", required: false, schema: { type: "string" } },
    { name: "params", description: "The tool's input object, in the shape of the example AGENT402_FIND returned", required: false, schema: { type: "object", additionalProperties: true } },
  ],
  examples: [[
    { name: "user", content: { text: "Hash 'hello world' with sha256" } },
    { name: "agent", content: { text: "Calling Agent402's hash tool.", actions: ["AGENT402_CALL"] } },
  ]],
  // The planner can only pick an action the ACTIONS provider listed, and that
  // provider lists what validate() admits - so a validate that demands a slug
  // field on the user's message hides this action from every real
  // conversation (registry review, 2026-09-14). Admit it; the handler decides.
  validate: async () => true,
  handler: async (runtime, message, _state, options, callback) => {
    let client;
    try { client = await clientFor(runtime); } catch (e) { return reply(callback, failure("client_error", `Agent402 client failed: ${errorText(e)}`)); }
    const resolved = await resolveCallInput(runtime, message, options, client);
    if (resolved.error) return reply(callback, failure(resolved.errorCode, resolved.error));
    const { slug, params, via } = resolved;
    let out;
    try {
      out = await client.call(slug, params);
    } catch (e) {
      // The agent holds AGENT402_FIND, not the client.
      const msg = e?.code === "UNKNOWN_TOOL" ? `unknown tool "${slug}": use AGENT402_FIND to discover one` : errorText(e);
      const code = e?.name === "SpendingLimitError" || /exceeds maxPerCallUsd|dailyLimitUsd|maxPerHostUsd/.test(msg) ? "spend_limit"
        : e?.code === "INSUFFICIENT_FUNDS" ? "insufficient_funds"
        : e?.code === "BAD_INPUT" ? "invalid_parameters"
        : e?.code === "PAYMENT_SETUP_REQUIRED" || e?.code === "WALLET_REQUIRED" || e?.status === 402 || /HTTP 402\b|refused by credits/.test(msg) ? "payment_required" : "upstream_error";
      const hint = code === "insufficient_funds" ? " The paying wallet does not hold enough: fund it, or use a tool that runs free, before calling this one again."
        : e?.credits === true ? ` ${toolErrorResult(e).error.nextStep}`
        : code === "payment_required" ? " Set AGENT402_CREDITS_KEY (a prepaid credits key, bought by card) or AGENT402_WALLET_KEY to pay for this tool."
        : code === "spend_limit" && (e?.limit === "maxPerCallUsd" || /maxPerCallUsd/.test(msg)) ? `; nothing was signed. Raise AGENT402_MAX_PER_CALL_USD (default $${DEFAULT_MAX_PER_CALL_USD}), or set it to 0 or off, to allow it.` : "";
      // agent402Code is the client's own code for the failure (INSUFFICIENT_FUNDS, BAD_INPUT, SERVER_ERROR and so on), status the server's.
      return reply(callback, failure(code, `Agent402 \`${slug}\` failed: ${msg}${hint}`, { slug, params, resolvedVia: via, ...(typeof e?.code === "string" ? { agent402Code: e.code } : {}), ...(Number.isInteger(e?.status) ? { status: e.status } : {}) }));
    }
    const data = out && typeof out === "object" ? out : { result: out };
    const json = JSON.stringify(data);
    const cap = MAX_RESULT_CHARS();
    if (cap != null && json.length > cap) {
      // The host asked for a bound. The answer is whole in data.result; the
      // text says it was NOT delivered rather than delivering part of it.
      return reply(callback, failure("result_too_large", `Agent402 \`${slug}\` returned ${json.length} characters of JSON, over this host's AGENT402_MAX_RESULT_CHARS of ${cap}; the complete result is in this action's data.result and was not placed in the model context.`, { slug, params, resolvedVia: via, result: data, resultChars: json.length }));
    }
    return reply(callback, {
      success: true,
      text: resultText(slug, json),
      values: { agent402LastSlug: slug },
      data: { actionName: "AGENT402_CALL", slug, params, resolvedVia: via, result: data },
    });
  },
};

export const aboutAction = {
  name: "AGENT402_ABOUT",
  similes: ["WHAT_IS_AGENT402", "AGENT402_INFO"],
  description: "What Agent402 is, how it is paid, and how many tools it serves right now. Free.",
  examples: [[
    { name: "user", content: { text: "What is Agent402?" } },
    { name: "agent", content: { text: "Agent402 is a catalog of pay-per-call web tools, paid in USDC over x402 or with a prepaid credits key.", actions: ["AGENT402_ABOUT"] } },
  ]],
  validate: async () => true,
  handler: async (runtime, _message, _state, _options, callback) => {
    const baseUrl = baseUrlOf(runtime);
    try {
      const r = await discoveryFetch(namedFetch(globalThis.fetch), "GET /api/pricing", `${baseUrl}/api/pricing`);
      const p = await jsonOf(r);
      const endpoints = p.endpoints || [];
      const data = {
        name: "Agent402", baseUrl, tools: endpoints.length, freeTier: endpoints.filter((e) => e.computePayable).length,
        pay: "a prepaid credits key for Agent402's own services (AGENT402_CREDITS_KEY) or USDC over x402 from a wallet (AGENT402_WALLET_KEY); free-tier tools pay with proof-of-work",
        discover: `${baseUrl}/api/find?q=<task>`, docs: `${baseUrl}/llms.txt`, why: `${baseUrl}/docs#why`,
      };
      return reply(callback, { success: true, text: `Agent402 serves ${data.tools} pay-per-call tools right now (${data.freeTier} on the free tier), paid in USDC over x402 or with a prepaid credits key. Docs: ${data.docs}`, data });
    } catch (e) {
      return reply(callback, { success: false, text: `Agent402 is unreachable at ${baseUrl}: ${errorText(e)}`, error: errorText(e) });
    }
  },
};

/** Context the agent sees on every turn: that the catalog exists and how to use it. */
export const agent402Provider = {
  name: "AGENT402",
  description: "Agent402 pay-per-call tool catalog: how to find and call a tool.",
  get: async (runtime) => {
    const baseUrl = baseUrlOf(runtime);
    const wallet = Boolean(evmKeyOrNull(walletKeyOf(runtime)));
    const mpp = runtime && typeof runtime === "object" && mppClients.has(runtime);
    const paid = setting(runtime, "AGENT402_CREDITS_KEY") ? "credits key" : wallet && mpp ? "x402 wallet and MPP client" : wallet ? "x402 wallet" : mpp ? "MPP client" : "free tier only (no credits key or wallet configured)";
    const text = `Agent402 (${baseUrl}) is a catalog of pay-per-call web tools. Use AGENT402_FIND with a task description to get a slug and example input, then AGENT402_CALL with that slug and params. Payment mode: ${paid}.`;
    return { text, values: { agent402BaseUrl: baseUrl, agent402PaymentMode: paid }, data: {} };
  },
};

export const agent402Plugin = {
  name: "agent402",
  description: "Find and call Agent402's pay-per-call web tools (search, render, PDFs, market and SEC data), paid by a prepaid credits key or USDC over x402; free tier via proof-of-work.",
  actions: [findAction, callAction, aboutAction],
  providers: [agent402Provider],
  init: async (config, runtime) => {
    const hasKey = Boolean(setting(runtime, "AGENT402_CREDITS_KEY") || config?.AGENT402_CREDITS_KEY);
    const hasWallet = Boolean(evmKeyOrNull(walletKeyOf(runtime) || config?.AGENT402_WALLET_KEY));
    if (!hasKey && !hasWallet) console.warn("[agent402] no AGENT402_CREDITS_KEY or AGENT402_WALLET_KEY: free-tier tools only (set a prepaid credits key, bought by card, or a wallet key to pay per call)");
  },
};

/**
 * The plugin with an MPP signer bound to it: an mppx client (Mppx.create from
 * mppx/client) or any signer with createCredential(response). MPP charges are
 * paid with it while a ceiling is set (AGENT402_MAX_PER_CALL_USD, $5 by default,
 * or AGENT402_DAILY_LIMIT_USD); with every ceiling off and a wallet set, calls
 * are paid through the x402 wallet alone. Register it in place of agent402Plugin.
 */
export function agent402PluginWith({ mppClient = null } = {}) {
  if (mppClient != null && typeof mppClient?.createCredential !== "function") throw new TypeError("[agent402-actions-plugin] mppClient must be an mppx client (Mppx.create from mppx/client) or a signer with createCredential(response)");
  const bound = (fn) => (runtime, ...rest) => { bindMpp(runtime, mppClient); return fn(runtime, ...rest); };
  const action = (a) => ({ ...a, handler: bound(a.handler) });
  return {
    ...agent402Plugin,
    actions: agent402Plugin.actions.map(action),
    providers: [{ ...agent402Provider, get: bound(agent402Provider.get) }],
    init: async (config, runtime) => {
      bindMpp(runtime, mppClient);
      if (!mppClient) return agent402Plugin.init(config, runtime);
    },
  };
}

export default agent402Plugin;
