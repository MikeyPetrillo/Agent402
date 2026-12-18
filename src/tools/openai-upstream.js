// One call to an OpenAI model, for the kits that sell OpenAI's own models by
// name (the LLM proxy, embeddings, transcription, GPT Image). The request goes
// over OpenRouter, pinned to OpenAI's own endpoint of the same model, and to
// api.openai.com when OpenRouter cannot take it and OPENAI_API_KEY is set.
// Either way the kit gets OpenAI's wire back: the same answer fields and the
// same error object, so one set of checks and messages reads both.
//
// WHAT GOES OVER OPENROUTER is a list of ids (OVER_OPENROUTER), each read there
// with the same model, inputs and answer. Any other id a kit admits keeps to
// api.openai.com: an id missing there, or one that names a dearer model there
// than it does on OpenAI ("-pro" variants).
//
// WHEN THE DIRECT ENDPOINT IS TRIED. Only after an answer that billed nothing:
// a refusal of our key or balance, a rate limit, a 5xx, a connection that never
// opened, or a refusal OpenRouter itself made (its own validation, no route).
// OpenAI's own refusal of the request is final, and so is any content check's:
// neither is ever sent to the other endpoint. A timeout, or a connection lost
// after the request went out, may have been billed and is final too. Both
// attempts share the one timeout the caller names.
//
// WHEN OPENROUTER HANGS. A hang cannot be retried inside one call, so BREAKER_FAILS
// calls in a row that timed out or lost their connection send every call to
// api.openai.com for BREAKER_OPEN_MS, then one call at a time tries OpenRouter
// again. Per process, and only while OPENAI_API_KEY is set.
//
// OPENAI_OVER_OPENROUTER=off sends every call to api.openai.com.

import { capByCeiling, endedByCeiling } from "../run-ceiling.js";
import { OPENROUTER_ATTRIBUTION } from "../openrouter-attribution.js";
import { readUpstreamBody } from "../upstream-deadline.js";
import { settleBeforeUpstreamHolding } from "../settle-first.js";
import { takeHardCap, releaseHardCap, releaseHardCapRefused, hardCapError, hardCapHold, neverReachedUpstream } from "../upstream-hard-caps.js";
import { currentDispatchCaller } from "../dispatch-caller.js";
import { stripBilling, upstreamUserId } from "./llm-gateway-kit.js";
import { providerContentFiltered } from "./content-filter.js";
import { assertModelHere } from "../provider-regions.js";

const openAiKey = () => (process.env.OPENAI_API_KEY || "").trim();
const openRouterKey = () => (process.env.OPENROUTER_API_KEY || "").trim();
/** OPENAI_OVER_OPENROUTER is not "off" and the OpenRouter key is set. */
export const openAiOverOpenRouter = () => !!openRouterKey() && String(process.env.OPENAI_OVER_OPENROUTER || "").trim().toLowerCase() !== "off";

export const OVER_OPENROUTER = Object.freeze([
  "gpt-6-luna", "gpt-6.1-sol", "gpt-5.6-terra",
  "gpt-4o", "gpt-4o-2024-08-06", "gpt-4o-2024-11-20", "gpt-4o-mini", "gpt-4o-mini-2024-07-18",
  "gpt-4.1", "gpt-4.1-2025-04-14", "gpt-4.1-mini", "gpt-4.1-mini-2025-04-14",
  "text-embedding-3-small", "text-embedding-3-large",
  "gpt-transcribe",
  "gpt-image-2.6-flare", "gpt-image-2.6-sunburst",
]);

// Ids served as themselves until their retirement date (llm-kit's RETIRING):
// over OpenRouter like the list above until then; from that date a call naming
// one is sent as its successor, which the list names.
const OVER_OPENROUTER_UNTIL = Object.freeze({
  "o3": { until: "2026-12-11" },
  "o3-2025-04-16": { until: "2026-12-11" },
});
/** True when `model` goes over OpenRouter at `now`: listed, or a retiring id before its date. */
export function overOpenRouterModel(model, now = Date.now()) {
  if (OVER_OPENROUTER.includes(model)) return true;
  const r = Object.hasOwn(OVER_OPENROUTER_UNTIL, String(model)) ? OVER_OPENROUTER_UNTIL[model] : null;
  return !!r && now < Date.parse(`${r.until}T00:00:00Z`);
}

/** The routes that can serve `model` on this server, in the order tried. */
export function openAiRoutes(model, { directOnly = false, now = Date.now() } = {}) {
  return [
    ...(!directOnly && openAiOverOpenRouter() && overOpenRouterModel(model, now) ? ["openrouter"] : []),
    ...(openAiKey() ? ["openai"] : []),
  ];
}

const DIRECT_URL = "https://api.openai.com/v1/";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/";
// OpenAI's path under /v1 -> OpenRouter's, where it differs.
const OPENROUTER_PATHS = { "images/generations": "images" };
// A second attempt starts only with this much of the shared timeout left.
const MIN_FALLBACK_MS = 3_000;
// An image takes most of its own timeout, so a late second attempt would be
// billed and then abandoned.
const minFallbackMs = (path, timeoutMs) => (path === "images/generations" ? timeoutMs * 0.6 : Math.min(MIN_FALLBACK_MS, timeoutMs / 2));

const BREAKER_FAILS = 3;
const BREAKER_OPEN_MS = 5 * 60_000;
let hung = 0, openUntil = 0, clock = Date.now;
const blankCounts = () => ({ overOpenRouter: 0, fellBack: 0, direct: 0, directFailed: 0, hung: 0, lastDirectRefusal: null });
let counts = blankCounts();
/** True when this call skips OpenRouter. The first call after the wait is the
 *  trial: the others stay direct until it answers or the wait passes again. */
function skipOpenRouter() {
  if (!openUntil || !openAiKey()) return false;
  if (clock() < openUntil) return true;
  openUntil = clock() + BREAKER_OPEN_MS;
  return false;
}
function noteOpenRouter(didHang) {
  if (!didHang) { hung = 0; openUntil = 0; return; }
  counts.hung++;
  if (++hung < BREAKER_FAILS) return;
  openUntil = clock() + BREAKER_OPEN_MS;
  if (hung === BREAKER_FAILS) console.warn("[openai-upstream] the aggregator is not answering; calls go to the direct endpoint");
}
/** The operator view: this process's calls by route, since boot. */
export function openAiUpstreamReport() {
  return { overOpenRouterFirst: openAiOverOpenRouter(), directKeySet: !!openAiKey(), skippingOpenRouterUntil: openUntil > clock() ? new Date(openUntil).toISOString() : null, calls: { ...counts } };
}
export function _resetOpenAiUpstreamForTest(now = Date.now) { hung = 0; openUntil = 0; clock = now; counts = blankCounts(); }
// OpenAI's own endpoint of the model, never another host of it, and never one
// that trains on or publishes the request.
const PROVIDER = Object.freeze({ only: ["openai"], data_collection: "deny" });

/** The OpenRouter body for one OpenAI request (JSON object or FormData). */
function openRouterBody(path, model, body, user) {
  const id = `openai/${model}`;
  if (body instanceof FormData) {
    const form = new FormData();
    for (const [k, v] of body) if (k !== "model") form.append(k, v);
    form.append("model", id);
    form.append("provider", JSON.stringify(PROVIDER));
    if (user) form.append("user", user);
    return form;
  }
  if (path !== "images/generations") return { ...body, model: id, provider: PROVIDER, ...(user ? { user } : {}) };
  // OpenAI's own image fields travel as its provider options; the digest is `user`.
  const options = {};
  for (const k of ["moderation", "complexity"]) if (k in body) options[k] = body[k];
  const { prompt, n, size, quality } = body;
  return { model: id, prompt, n, size, quality, response_format: "b64_json", output_format: "png", provider: { ...PROVIDER, options: { openai: options } }, ...(user ? { user } : {}) };
}

/** An OpenRouter success as OpenAI answers it. The bill is noted for the run
 *  and removed; image usage goes back to the images API's own field names. */
function asOpenAiAnswer(path, model, j) {
  const usage = j.usage && typeof j.usage === "object" ? { ...j.usage } : undefined;
  if (usage) {
    stripBilling(usage);
    if (path === "images/generations" && usage.prompt_tokens !== undefined) Object.assign(usage, { input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens });
  }
  const { provider: _provider, id: _id, ...rest } = j;
  return { ...rest, ...(typeof j.model === "string" ? { model } : {}), ...(usage ? { usage } : {}) };
}

const CODE_OF_TEXT = [[/^Unknown parameter\b/i, "unknown_parameter"], [/^Unsupported parameter\b/i, "unsupported_parameter"], [/^Invalid value\b/i, "invalid_value"]];
/** An OpenRouter error as OpenAI's error object. `final`: OpenAI itself (or a
 *  content check) refused this request, so no other endpoint is asked. The
 *  account id OpenRouter puts beside its error is never carried. */
export function asOpenAiError(status, text) {
  let err = null;
  try { err = JSON.parse(text)?.error ?? null; } catch { /* not JSON */ }
  if (typeof err === "string") err = { message: err };
  const meta = err?.metadata && typeof err.metadata === "object" ? err.metadata : {};
  let own = null;
  try { own = JSON.parse(meta.raw)?.error ?? null; } catch { /* no OpenAI error inside */ }
  const said = String(err?.message || "");
  const message = String(own?.message || said.replace(/^HTTP \d{3}: /, "") || `HTTP ${status}`);
  const code = own?.code ?? meta.provider_error_code ?? CODE_OF_TEXT.find(([re]) => re.test(message))?.[1] ?? null;
  // A content check refused the request: OpenRouter's own (it names its reasons)
  // or the provider's (a 403 with an error_type, and OpenAI's own words inside).
  // Final, in OpenAI's form, with the categories kept.
  const reasons = Array.isArray(meta.reasons) ? meta.reasons.map((r) => String(r).toLowerCase().replace(/\//g, "_").replace(/[^a-z0-9_ -]/g, "")).filter(Boolean).slice(0, 12) : [];
  const refusedAs = [meta.error_type, err?.error_type, err?.type].some((t) => /^(?:content_policy_violation|refusal|content_filter(?:ed)?|moderation_blocked)$/i.test(String(t || "")));
  if (reasons.length || meta.flagged_input !== undefined || refusedAs || (own && providerContentFiltered(own))) {
    const words = typeof own?.message === "string" && own.message ? own.message : "Your request was rejected by the safety system.";
    return { status: 400, final: true, error: { message: reasons.length ? `${words} safety_violations=[${reasons.join(", ")}]` : words, type: "invalid_request_error", param: null, code: "moderation_blocked" } };
  }
  const fromOpenAi = !!own || !!meta.provider_name || /^HTTP 4\d\d: /.test(said);
  const aboutRequest = status >= 400 && status < 500 && ![401, 402, 403, 408, 429].includes(status);
  if (status === 402) return { status, final: false, error: { message: "billing limit", code: "billing_hard_limit_reached" } };
  // No route to the model is an outage of the route, not a mistake in the request.
  if (status === 404 && !fromOpenAi) return { status: 503, final: false, error: { message: "no route to the model", code: null } };
  return { status, final: aboutRequest && fromOpenAi, error: { message, type: own?.type ?? (aboutRequest ? "invalid_request_error" : null), param: own?.param ?? null, code } };
}

const answer = (status, headers, j) => ({ ok: status >= 200 && status < 300, status, headers, text: async () => JSON.stringify(j), parsed: j });

/** One attempt over OpenRouter. Resolves to { res, final }; a connection that
 *  never opened resolves to { error }; any other failure throws. */
async function overOpenRouter(path, { model, body, user, timeoutMs }) {
  const payload = openRouterBody(path, model, body, user);
  const form = payload instanceof FormData;
  let res;
  try {
    res = await fetch(OPENROUTER_URL + (OPENROUTER_PATHS[path] || path), {
      method: "POST",
      headers: { Authorization: `Bearer ${openRouterKey()}`, ...(form ? {} : { "Content-Type": "application/json" }), ...OPENROUTER_ATTRIBUTION },
      body: form ? payload : JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (!neverReachedUpstream(error)) throw error;
    return { error };
  }
  const text = await readUpstreamBody(res);
  let j = null;
  try { j = JSON.parse(text); } catch { /* read below */ }
  let status = res.status;
  // A provider failure can arrive after the 200 was committed: an error object and no answer.
  if (res.ok && j?.error && !["choices", "data"].some((k) => Array.isArray(j[k]) && j[k].length) && typeof j.text !== "string") {
    const code = Number(j.error?.code);
    status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : 502;
  } else if (res.ok && Array.isArray(j?.choices) && j.choices.some((c) => c?.error || c?.finish_reason === "error")) {
    // It failed partway through an answer, which may have been billed: a failed
    // call for the buyer, and no second one.
    const failed = j.choices.find((c) => c?.error)?.error;
    if (failed && providerContentFiltered(failed)) {
      const e = asOpenAiError(403, JSON.stringify({ error: { ...failed, metadata: { ...failed.metadata, error_type: "content_policy_violation" } } }));
      return { res: answer(e.status, res.headers, { error: e.error }), final: true };
    }
    return { res: answer(502, res.headers, { error: { message: "The model failed partway through its answer.", type: "server_error", param: null, code: null } }), final: true };
  } else if (res.ok) {
    if (!j || typeof j !== "object") return { res: { ok: true, status, headers: res.headers, text: async () => text }, final: true };
    return { res: answer(status, res.headers, asOpenAiAnswer(path, model, j)), final: true };
  }
  const e = asOpenAiError(status, text);
  // A timeout on their side may have been billed: never sent to the other route.
  return { res: answer(status === 408 ? 504 : e.status, res.headers, { error: e.error }), final: e.final || [408, 504, 524].includes(status) };
}

/**
 * POST `body` (OpenAI's own request, `model` its own id) to `path` under /v1.
 * Resolves to what a fetch of api.openai.com would have (`ok`, `status`,
 * `headers`, `text()`; `parsed` too when the body was read already), or throws what it would have thrown. `req` is the
 * buyer's request, read for the keyed digest alone. `directOnly` keeps a request
 * whose fields OpenRouter would drop on OpenAI's own endpoint. `trace.fellBack`
 * is set to the first attempt's failure when the direct endpoint is tried.
 */
export async function postOpenAi(path, { timeoutMs, ...call }) {
  // Headers and body both end by the run's ceiling, when it has one (src/run-ceiling.js).
  return endedByCeiling(() => postWithin(path, { ...call, timeoutMs: capByCeiling(timeoutMs) }));
}
async function postWithin(path, { body, model, req = null, timeoutMs, directOnly = false, trace = null }) {
  assertModelHere(`openai/${model}`);
  const routes = openAiRoutes(model, { directOnly });
  const until = Date.now() + timeoutMs;
  if (routes[0] === "openrouter" && !skipOpenRouter()) {
    // The settle point (src/settle-first.js), with a unit of the day's ceiling
    // taken first: past it, the call is refused before any payment.
    await settleBeforeUpstreamHolding(hardCapHold("openai"));
    // The day's ceiling on calls to these models counts this route too: one
    // unit per call, given back as the direct endpoint's is, and before the
    // direct attempt, which takes its own.
    const takenAt = Date.now();
    if (!takeHardCap("openai", takenAt)) throw hardCapError();
    let first;
    try { first = await overOpenRouter(path, { model, body, user: upstreamUserId(req), timeoutMs }); } catch (e) { noteOpenRouter(true); throw e; }
    noteOpenRouter(!!first.error || [408, 504, 524].includes(first.res.status));
    const left = until - Date.now();
    if (first.final || routes.length < 2 || left < minFallbackMs(path, timeoutMs)) {
      if (first.error) { releaseHardCap("openai", takenAt); throw first.error; }
      if (first.res.status >= 400 && first.res.status < 500) releaseHardCapRefused("openai", takenAt, { caller: currentDispatchCaller() });
      if (first.res.ok) counts.overOpenRouter++;
      return first.res;
    }
    releaseHardCap("openai", takenAt);
    counts.fellBack++;
    const cause = first.res ? `HTTP ${first.res.status}` : "connection";
    if (trace) trace.fellBack = cause;
    console.warn(`[openai-upstream] ${model}: ${cause} failure over the aggregator; trying the direct endpoint`);
  }
  await settleBeforeUpstreamHolding(hardCapHold("openai"));
  const form = body instanceof FormData;
  counts.direct++;
  try {
    const res = await fetch(DIRECT_URL + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${openAiKey()}`, ...(form ? {} : { "Content-Type": "application/json" }) },
      body: form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1, until - Date.now())),
    });
    // A refusal of our key or account, so a dead fallback shows before it is needed.
    if ([401, 402, 403, 429].includes(res.status)) counts.lastDirectRefusal = { status: res.status, at: new Date().toISOString() };
    if (!res.ok) counts.directFailed++;
    return res;
  } catch (e) { counts.directFailed++; throw e; }
}
