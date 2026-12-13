// Microsoft Decision-1 over OpenRouter: the second typed-judgment backend.
// The same client also asks Gemini Decision-1 and Jev itself (by OpenRouter's
// id for the pinned TypeSafe version) on that one endpoint: `model` picks.
//
// The request and answer are the TypeSafe System One shapes (state plus typed
// questions in; answers keyed by question id out, with the same noul, choice
// and score kinds), so a Jev body is sent here with only `model` changed and a
// Decision-1 answer is read by the same code that reads Jev's. The endpoint is
// labeled alpha upstream; the model shipped 2026-10-09.
//
// Enabled when OPENROUTER_API_KEY is set and DECISION_ONE is not "off".
// Model-backed: an answer is a model's judgment, not a computed value.
import { OPENROUTER_ATTRIBUTION } from "./openrouter-attribution.js";
import { upstreamFetch, bodyUnderDeadline, attributed, ATTRIBUTION, KIND } from "./upstream-deadline.js";
import { notChargedHere } from "./not-charged.js";
import { vendorRate } from "./upstream-costs.js";
import { assertModelHere } from "./provider-regions.js";
import { refuseOffGoogleCloud } from "./google-cloud-only.js";

export const DECISION_ONE_MODEL = "microsoft/microsoft-decision-1";
// Its successor on the same wire. The Decision-1 leg is sent to it only while
// DECISION_ONE_SUCCESSOR is "on" (default: the current model) AND the private
// table carries the successor's own rate (vendor.decisions.decisionOneSuccessor,
// a required key: a table without it reads partial). Either one missing keeps
// every call on the current model, so a leg is never sent to a model this
// server cannot price. The buyer's name for the leg does not change.
export const DECISION_ONE_SUCCESSOR_MODEL = "microsoft/microsoft-decision-1.1";
const successorOn = () => String(process.env.DECISION_ONE_SUCCESSOR || "").trim().toLowerCase() === "on" && vendorRate("decisions", "decisionOneSuccessor") != null;
/** The upstream model the Decision-1 leg is sent to on this call. */
export const decisionOneModel = () => (successorOn() ? DECISION_ONE_SUCCESSOR_MODEL : DECISION_ONE_MODEL);
/** The private table key (vendor.decisions.<key>) that prices that model. */
export const decisionOneRateKey = () => (successorOn() ? "decisionOneSuccessor" : "decisionOne");
const isDecisionOne = (model) => model === DECISION_ONE_MODEL || model === DECISION_ONE_SUCCESSOR_MODEL;
// Google's decisions model (2026-11-11), the same wire. Its input list also
// names audio, video and PDF; this client sends the Jev text body only.
export const GEMINI_DECISION_MODEL = "google/gemini-decision-1";
/** OpenRouter's id for a pinned TypeSafe Jev version ("jev-1.14.0" ->
 *  "typesafe/jev-1.14"), or null when the pin names no released version (a
 *  patch release is not listed there, so it is never mapped to its minor). */
export function jevOpenRouterModel(pinned) {
  const m = /^jev-(\d{1,3})\.(\d{1,3})\.0$/.exec(String(pinned || "").trim());
  return m ? `typesafe/jev-${m[1]}.${m[2]}` : null;
}
// OpenAI's decisions model (gpt-6-luna) on the same wire, pinned by its listing
// to OpenAI's own endpoint. Its switch is the one the other OpenAI models read
// (src/tools/openai-upstream.js).
export const LUNA_DECISION_MODEL = "openai/gpt-6-luna-decisions";
const JEV_OPENROUTER_ID = /^typesafe\/jev-\d{1,3}\.\d{1,3}$/;
// Each model has its own off switch; any other model id is refused unsent.
const switchOf = (model) => (isDecisionOne(model) ? "DECISION_ONE" : model === GEMINI_DECISION_MODEL ? "GEMINI_DECISION" : model === LUNA_DECISION_MODEL ? "OPENAI_OVER_OPENROUTER" : JEV_OPENROUTER_ID.test(String(model)) ? "JEV_OPENROUTER" : null);
const labelOf = (model) => (isDecisionOne(model) ? "Decision-1" : model === GEMINI_DECISION_MODEL ? "Gemini Decision-1" : model === LUNA_DECISION_MODEL ? "gpt-6-luna on OpenRouter" : "Jev on OpenRouter");
// Our data policy on every Decisions request. OpenRouter's Decisions body
// takes the same `provider` preferences as chat (DecisionsRequest.provider,
// read 2026-11-12), so the request states the account's posture itself:
// data_collection "deny" always, and zdr:true only for a model whose every
// endpoint is a zero-data-retention endpoint, so the flag never narrows
// routing or refuses a call (the same rule as src/openrouter-audio-policy.js).
// Decision-1, its successor, gpt-6-luna and TypeSafe's Jev endpoints are ZDR; Gemini
// Decision-1's is not. scripts/test-gateway-model-ids.js checks the set live.
export const DECISIONS_ZDR_MODELS = Object.freeze([DECISION_ONE_MODEL, DECISION_ONE_SUCCESSOR_MODEL, LUNA_DECISION_MODEL]);
const zdrModel = (model) => DECISIONS_ZDR_MODELS.includes(model) || JEV_OPENROUTER_ID.test(String(model));
/** The `provider` object a Decisions request to `model` carries. */
export function decisionsProviderPolicy(model) {
  return { data_collection: "deny", ...(zdrModel(model) ? { zdr: true } : {}) };
}
/** The exact body sent for `body` to `model` (the caller's body, `model`
 *  set, our provider policy); its byte length is every caller's estimate. */
export function decisionsPayload(body, model) {
  return JSON.stringify({ ...body, model, provider: decisionsProviderPolicy(model) });
}
export const decisionsRequestBytes = (body, model) => Buffer.byteLength(decisionsPayload(body, model));
const ENDPOINT = () => (process.env.DECISION_ONE_URL || "https://openrouter.ai/api/alpha/decisions").trim();
const keyOf = () => (process.env.OPENROUTER_API_KEY || "").trim();
// DEADLINES (src/upstream-deadline.js): the one read runs under its own cap
// and the caller's handler budget (judge-kit walks up to three backends under
// one budget); a read that outlives it is a 503 naming the step, never a 504.
export const DECISION_ONE_READ_MS = 25_000;
const TIMEOUT_MS = DECISION_ONE_READ_MS;
// The spend bound for every caller, paid route and internal judges alike. A
// token can be one byte, so the bytes sent are the worst-case input tokens:
// one call is capped at DECISION_ONE_MAX_BODY_BYTES, and a UTC day's calls at
// DECISION_ONE_DAILY_MAX_BYTES. Past either the call is refused before it is
// sent (a 503, so a paid caller is not charged and an internal judge skips).
// The day's bytes are one count for every model this client asks.
const maxBodyBytes = () => Number(process.env.DECISION_ONE_MAX_BODY_BYTES) || 32_000;
const dailyMaxBytes = () => Number(process.env.DECISION_ONE_DAILY_MAX_BYTES) || 50_000_000;
const spend = { day: "", bytes: 0 };
function bookBytes(n) {
  const day = new Date().toISOString().slice(0, 10);
  if (spend.day !== day) { spend.day = day; spend.bytes = 0; }
  if (spend.bytes + n > dailyMaxBytes()) return false;
  spend.bytes += n;
  return true;
}
export function _decisionOneSpendReset() { spend.day = ""; spend.bytes = 0; }

/** The OpenRouter key is set and `model`'s own switch (DECISION_ONE,
 *  GEMINI_DECISION, JEV_OPENROUTER, OPENAI_OVER_OPENROUTER) is not "off". */
export function openRouterDecisionsEnabled(model, apiKey = keyOf()) {
  const sw = switchOf(model);
  return !!sw && !!String(apiKey || "").trim() && String(process.env[sw] || "").trim().toLowerCase() !== "off";
}
export const decisionOneEnabled = (apiKey = keyOf()) => openRouterDecisionsEnabled(decisionOneModel(), apiKey);

/** Our own key refused, or our own balance with the provider spent: ours,
 *  never the caller's input, and never the provider's outage. */
export const JUDGMENT_KEY_REFUSED = "Judgment is unavailable right now: the judgment provider refused this server's key. This is on our side, not your input.";
export const JUDGMENT_BALANCE_OUT = "Judgment is unavailable right now: this server's balance with the judgment provider is spent. This is on our side, not your input.";
/** The longest wait a judgment upstream's Retry-After is carried at, in seconds. */
export const JUDGE_RETRY_AFTER_MAX_S = 300;
/**
 * The whole seconds a judgment upstream's 429 asks a caller to wait, from its
 * `retry-after` header (delay seconds, or an HTTP date), at least 1 and at
 * most JUDGE_RETRY_AFTER_MAX_S; null when the header is absent or unreadable.
 */
export function upstreamRetryAfterSeconds(value, now = Date.now()) {
  const v = String(value ?? "").trim();
  if (!v) return null;
  let s;
  if (/^\d{1,9}(?:\.\d+)?$/.test(v)) s = Number(v);
  else if (/[A-Za-z]/.test(v) && v.length <= 64) { const t = Date.parse(v); if (!Number.isFinite(t)) return null; s = (t - now) / 1000; }
  else return null;
  if (!Number.isFinite(s)) return null;
  return Math.min(JUDGE_RETRY_AFTER_MAX_S, Math.max(1, Math.ceil(s)));
}
/** The error a judgment upstream's 429 becomes: the retryable 503 it always
 *  was, marked `throttled` with the upstream's own wait (`retryAfterHint`,
 *  seconds or null). A walk over several legs carries the wait to the buyer
 *  only when every leg it tried was throttled (src/tools/judge-kit.js). */
export function throttledJudgment(res) {
  const e = new Error("Judgment upstream is rate limiting. Retry shortly.");
  e.statusCode = 503;
  e.throttled = true;
  e.retryAfterHint = upstreamRetryAfterSeconds(res?.headers?.get?.("retry-after"));
  return e;
}

const fail = (msg, statusCode, mayBeBilled = false) => {
  const e = new Error(msg);
  e.statusCode = statusCode;
  if (mayBeBilled) e.mayBeBilled = true;
  return e;
};

/** Post a Jev-shaped body to Decision-1. Resolves to the parsed answer when it
 *  carries an `answers` object; otherwise throws an Error with `statusCode`
 *  (the same classes as judge-kit's post()), and `mayBeBilled` when the call
 *  may have been billed (a timeout, or a 200 we could not use). The upstream
 *  body is never relayed: it can echo the caller's own state back. */
export async function askDecisionOne(body, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, apiKey = keyOf(), model = decisionOneModel() } = {}) {
  assertModelHere(model);
  refuseOffGoogleCloud(model); // Google Cloud does not serve the Gemini decisions model
  const label = labelOf(model);
  if (!openRouterDecisionsEnabled(model, apiKey)) throw fail(`${label} is not configured on this server.`, 503);
  const payload = decisionsPayload(body, model);
  const bytes = Buffer.byteLength(payload);
  if (bytes > maxBodyBytes()) throw fail(`Judgment request is ${bytes} bytes; ${label} accepts ${maxBodyBytes()}.`, 503);
  if (!bookBytes(bytes)) throw fail(`${label}'s daily ceiling is reached on this server.`, 503);
  // A read that outlives its cap, or a host that cannot be reached, is the
  // upstream's 503 class. A timed-out call may still have been billed
  // upstream (mayBeBilled, so the caller tries no other backend); a refused
  // connection was not.
  const ctx = { label: "Judgment upstream", step: "judgment", timeoutMs: Math.max(1, timeoutMs), tag: "[decision-one]", fetchImpl };
  let res;
  try {
    res = await upstreamFetch(ENDPOINT(), {
      method: "POST",
      headers: { ...OPENROUTER_ATTRIBUTION, authorization: `Bearer ${String(apiKey).trim()}`, "content-type": "application/json" },
      body: payload,
    }, ctx);
  } catch (err) {
    // A budget spent before the request left sent nothing, so nothing was billed.
    if (err?.upstreamFailure === "deadline" && !err.budgetSpent) err.mayBeBilled = true;
    throw err;
  }
  let text;
  try { text = await bodyUnderDeadline(res.text(), ctx); }
  catch (err) { if (err?.statusCode) { err.mayBeBilled = true; throw err; } throw fail("Judgment upstream returned an unreadable body.", 502, true); }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw attributed(fail(`${JUDGMENT_KEY_REFUSED}${notChargedHere()} Retry later.`, 503), ATTRIBUTION.OURS, KIND.OUR_KEY);
    if (res.status === 402) throw attributed(fail(`${JUDGMENT_BALANCE_OUT}${notChargedHere()} Retry later.`, 503), ATTRIBUTION.OURS, KIND.OUR_ALLOWANCE);
    if (res.status === 429) throw throttledJudgment(res);
    if (res.status >= 400 && res.status < 500) throw fail(`Judgment upstream refused the request (${res.status}). Check the question shapes against /v1/judge's schema.`, 400);
    throw fail(`Judgment upstream returned ${res.status}.`, 502);
  }
  // From here the upstream answered 200 and billed the call.
  let j; try { j = JSON.parse(text); } catch { throw fail("Judgment upstream returned an unreadable body.", 502, true); }
  if (!j?.answers || typeof j.answers !== "object" || Array.isArray(j.answers)) throw fail("Judgment upstream returned no answers.", 502, true);
  return j;
}

/** The OpenRouter legs an internal judge asks after TypeSafe, in order: the
 *  pinned Jev version by its OpenRouter id (when it has one and its switch is
 *  on), then Decision-1 (when its switch is on). Empty without a key. */
export function openRouterJudgeModels(pinned, apiKey = keyOf()) {
  const jev = jevOpenRouterModel(pinned);
  return [
    ...(jev && openRouterDecisionsEnabled(jev, apiKey) ? [jev] : []),
    ...(openRouterDecisionsEnabled(decisionOneModel(), apiKey) ? [decisionOneModel()] : []),
  ];
}

/** Ask those legs in turn with the same body under one deadline. Resolves to
 *  { j, model } for the first answer `usable` accepts; otherwise throws the
 *  last leg's error. The next leg is asked only when the failed one certainly
 *  did not bill us (refused, 5xx, 429, credentials, a request error); after a
 *  timeout or a 200 `usable` rejects (mayBeBilled) the walk ends there, as
 *  /v1/judge's does. Every leg is booked by askDecisionOne against the day's
 *  byte ceiling before it is sent. */
// fetchImpl passes through: undefined takes askDecisionOne's own default.
export async function askOpenRouterJudge(body, { pinned, deadline, apiKey = keyOf(), fetchImpl, usable = () => true } = {}) {
  let last = null;
  for (const model of openRouterJudgeModels(pinned, apiKey)) {
    const left = deadline - Date.now();
    if (left < 250) break; // too little time left to be worth another call
    try {
      const j = await askDecisionOne(body, { fetchImpl, timeoutMs: left, apiKey, model });
      if (usable(j)) return { j, model };
      last = fail(`${labelOf(model)} returned an answer this caller cannot read.`, 502, true);
    } catch (e) { last = e; }
    if (last?.mayBeBilled) break; // this leg may have billed us: no second one
  }
  throw last || fail("No judgment backend is configured on this server.", 503);
}
