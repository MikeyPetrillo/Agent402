// Typed judgments as a paid tool: state plus typed questions in, typed answers
// and probabilities out.
//
// WHY THIS IS A PRODUCT HERE. Every other model tool in this catalog returns
// TEXT that the buyer must then parse and hope about. This returns a value the
// caller's code can branch on: one of a named set, a position on a described
// scale, or a probability. That is the shape an agent buying tools actually
// needs, and the /v1 gateway cannot produce it.
//
// MARGIN IS THE INPUT BOUND, not a clamp: the caps below fix the worst-case
// upstream size before the call, like stt-kit's duration cap.
//
// The character caps bound the SHAPE. The byte cap bounds the MONEY: a token
// can be one byte (CJK, emoji, base64), so the outbound body's byte length is
// the worst-case token count, and it is checked before anything is sent.
//
// RESALE. Offered on the operator's determination that redistribution is
// permitted (2026-09-21). That is a commercial judgment, not a verified term,
// and it is recorded here rather than assumed silently because this project has
// retired a data source once already for deriving income without permission.

import { upstreamCosts } from "../upstream-costs.js";
import { askDecisionOne, decisionOneEnabled, openRouterDecisionsEnabled, jevOpenRouterModel, decisionOneModel, decisionOneRateKey, GEMINI_DECISION_MODEL, LUNA_DECISION_MODEL, JUDGMENT_KEY_REFUSED, JUDGMENT_BALANCE_OUT, decisionsRequestBytes, throttledJudgment } from "../decision-one.js";
import { capturePostHogGatewayUsage } from "../posthog.js";
import { upstreamFetch, bodyUnderDeadline, withBudget, currentBudget, handlerBudgetMs, PAYMENT_WINDOW_BUDGET_MS, attributed, ATTRIBUTION, KIND } from "../upstream-deadline.js";
import { noteJudgeBackend, noteJudgeWalk } from "../judge-timing.js";
import { settleBeforeUpstream, settleBeforeUpstreamHolding, isSettleFirstRefusal } from "../settle-first.js";
import { hardCapHold } from "../upstream-hard-caps.js";
import { notChargedHere } from "../not-charged.js";
import { allowedModels, assertModelHere } from "../provider-regions.js";
import { googleCloudOnly, refuseOffGoogleCloud } from "../google-cloud-only.js";
import { upstreamUserId, quoteTokenCount } from "./llm-gateway-kit.js";
import { minOf } from "../spread-safe.js";
import { JEV_PINNED, JEV_NAMED } from "../jev-model.js";
import { setActualCharge, chargesActualSpend } from "../actual-charge.js";

// FOUR MODELS, one answer shape. On /v1/judge TypeSafe's Jev answers first,
// then the same Jev version over OpenRouter (a second route to one model),
// then Microsoft Decision-1 and Gemini Decision-1 (over OpenRouter, the Jev
// wire with another model id), then OpenAI's gpt-6-luna (over OpenRouter, then
// OpenAI's own Decisions API); on /v1/decisions, OpenAI's own wire, Luna answers
// first, then the rest in that order. A buyer of /v1/judge can name any model first with "model". All return
// probabilities over the same three question kinds, so a Luna answer is
// translated into the shape /v1/judge has always published, the OpenRouter
// answers already have it, and the answer names the model that served.
const ENDPOINT = (process.env.TYPESAFE_API_URL || "https://api.typesafe.ai/v1/systemone").trim();
const keyOf = () => (process.env.TYPESAFE_API_KEY || "").trim();
export const LUNA = "gpt-6-luna";
// DIRECT TO OPENAI only where OpenRouter has no equal. Luna is asked over
// OpenRouter first ("luna-openrouter", OpenRouter's Decisions endpoint), and
// this direct endpoint is the fallback after an answer that billed nothing.
// It is asked first only for a /v1/decisions request with an input_json part
// or a score question: OpenRouter's Decisions wire takes the state as one
// string and score levels as plain criteria strings (no input_json, no level
// labels; read 2026-12-04), so it cannot send the same request.
const LUNA_ENDPOINT = (process.env.OPENAI_DECISIONS_URL || "https://api.openai.com/v1/decisions").trim();
const openaiKey = () => (process.env.OPENAI_API_KEY || "").trim();
// Luna's input rate (USD per 1M tokens) and the largest share of the price a
// call may cost, both from the private table. Without them Luna is not
// offered: the route never sends a call it cannot price.
const lunaRate = () => upstreamCosts().vendor?.decisions?.luna ?? null;
const lunaMaxShare = () => upstreamCosts().vendor?.decisions?.maxShare ?? null;
// The buyer's name for Decision-1 on /v1/judge.
export const DECISION_ONE = "microsoft-decision-1";
// Decision-1's input rate (USD per 1M tokens), from the private table under
// the same rule as Luna's: no rate, no Decision-1 on the paid route. The key
// is the one for the model the leg is sent to (decisionOneRateKey).
const decisionOneRate = () => upstreamCosts().vendor?.decisions?.[decisionOneRateKey()] ?? null;
// The buyer's name for Gemini Decision-1, and its rate under the same rule.
export const GEMINI_DECISION = "gemini-decision-1";
const geminiRate = () => upstreamCosts().vendor?.decisions?.gemini ?? null;
// Jev over OpenRouter bills at Jev's own rate (vendor.decisions.jev).
const jevRate = () => upstreamCosts().vendor?.decisions?.jev ?? null;
export const jevEnabled = () => !!keyOf();
export const lunaEnabled = () => !!openaiKey() && lunaRate() != null && lunaMaxShare() != null;
export const lunaOpenRouterOffered = () => openRouterDecisionsEnabled(LUNA_DECISION_MODEL) && lunaRate() != null && lunaMaxShare() != null;
export const decisionOneOffered = () => decisionOneEnabled() && decisionOneRate() != null && lunaMaxShare() != null;
export const geminiDecisionOffered = () => openRouterDecisionsEnabled(GEMINI_DECISION_MODEL) && geminiRate() != null && lunaMaxShare() != null;
export const jevOpenRouterOffered = () => { const m = jevOpenRouterModel(JEV_PINNED); return !!m && openRouterDecisionsEnabled(m) && jevRate() != null && lunaMaxShare() != null; };
export const judgeEnabled = () => jevEnabled() || jevOpenRouterOffered() || lunaOpenRouterOffered() || lunaEnabled() || decisionOneOffered() || geminiDecisionOffered();
// Both routes sell at this price. Luna and Decision-1 are tried only when the
// request's worst case (one token per byte of the body we send) stays within
// the table's share of it; a larger request goes to Jev, whose rate fits the
// byte cap.
export const JUDGE_PRICE_USD = 0.001;
const fits = (r, share, bytes) => r != null && share != null && (bytes * r) / 1e6 <= share * JUDGE_PRICE_USD;
export function lunaFits(bytes) { return fits(lunaRate(), lunaMaxShare(), bytes); }
export function decisionOneFits(bytes) { return fits(decisionOneRate(), lunaMaxShare(), bytes); }
export function geminiDecisionFits(bytes) { return fits(geminiRate(), lunaMaxShare(), bytes); }
export function jevOpenRouterFits(bytes) { return fits(jevRate(), lunaMaxShare(), bytes); }

// Every bound below exists to make the upstream token count knowable in advance.
export const LIMITS = {
  stateChars: Number(process.env.JUDGE_MAX_STATE_CHARS || 8_000),
  questions: Number(process.env.JUDGE_MAX_QUESTIONS || 8),
  instructionChars: 600,
  criteriaEntries: 12,          // choice options, or score levels (API caps score at 10)
  criteriaChars: 400,
  scoreLevels: 10,              // the API's own maximum
  bodyBytes: Number(process.env.JUDGE_MAX_BODY_BYTES || 16_000),   // the money bound: one token per byte worst case
};
const MODELS = new Set([LUNA, DECISION_ONE, GEMINI_DECISION, "jev-latest", ...JEV_NAMED, "jev-preview"]);
// DEADLINES (src/upstream-deadline.js): every backend read keeps its 25 s cap
// (the measured judgment tail runs to about 30 s) and the whole walk runs
// under the route's payment-window budget; a read that outlives its cap is a
// 503 naming the step, never a 504.
const TIMEOUT_MS = 25_000;

const bad = (msg) => { const e = new Error(msg); e.statusCode = 400; return e; };

/** Validate and normalise. Throws a self-explaining 400 the caller can act on:
 *  a >= 400 cancels settlement, so a refused request is free to the buyer. */
export function validateJudgeRequest(input = {}, { limits = LIMITS, models = MODELS } = {}) {
  const { state, questions, model = "jev-latest" } = input;
  if (!models.has(String(model))) throw bad(`"model" must be one of: ${[...models].join(", ")}`);

  const stateStr = typeof state === "string" ? state : state == null ? "" : JSON.stringify(state);
  if (!stateStr.trim()) throw bad('"state" is required: the content to judge, as a string or an object.');
  if (stateStr.length > limits.stateChars) {
    throw bad(`"state" is ${stateStr.length} characters; this endpoint accepts ${limits.stateChars}. Split the work or summarize upstream.`);
  }
  const out = buildQuestions(questions);
  const body = { state: stateStr, model: String(model), questions: out };
  const bytes = Buffer.byteLength(JSON.stringify(body));
  if (bytes > limits.bodyBytes) {
    throw bad(`This request is ${bytes} bytes; this endpoint accepts ${limits.bodyBytes}. Shorten the state or the questions.`);
  }
  return body;
}

/** The questions map, checked and copied into the upstream shape. `box` is
 *  accepted only where the caller allows it (the image routes on the preview
 *  model); it takes instructions and no criteria. */
export function buildQuestions(questions, { allowBox = false } = {}) {
  if (!questions || typeof questions !== "object" || Array.isArray(questions)) {
    throw bad('"questions" must be a map of your own question ids to question objects.');
  }
  const ids = Object.keys(questions);
  if (!ids.length) throw bad('"questions" is empty. Ask at least one.');
  if (ids.length > LIMITS.questions) throw bad(`At most ${LIMITS.questions} questions per call; got ${ids.length}.`);
  const types = allowBox ? ["choice", "score", "noul", "box"] : ["choice", "score", "noul"];
  const out = {};
  for (const id of ids) {
    const q = questions[id];
    if (!q || typeof q !== "object") throw bad(`Question "${id}" must be an object.`);
    const type = String(q.type || "");
    if (!types.includes(type)) {
      throw bad(`Question "${id}" has type ${JSON.stringify(q.type)}; must be ${types.map((t) => `"${t}"`).join(", ")}.`);
    }
    const instructions = String(q.instructions || "").trim();
    if (!instructions) throw bad(`Question "${id}" needs "instructions": the question the model answers.`);
    if (instructions.length > LIMITS.instructionChars) {
      throw bad(`Question "${id}" instructions are ${instructions.length} characters; the limit is ${LIMITS.instructionChars}.`);
    }
    const built = { type, instructions };

    if (type === "noul") {
      if (q.criteria !== undefined) throw bad(`Question "${id}" is a noul and takes no "criteria". A noul answers yes/no as a probability.`);
    } else if (type === "box") {
      if (q.criteria !== undefined) throw bad(`Question "${id}" is a box and takes no "criteria". Describe the one thing to find in "instructions".`);
    } else if (type === "choice") {
      const c = q.criteria;
      if (!c || typeof c !== "object" || Array.isArray(c)) throw bad(`Question "${id}" is a choice and needs "criteria": a map of option name to description.`);
      const keys = Object.keys(c);
      if (keys.length < 2) throw bad(`Question "${id}" needs at least 2 options.`);
      if (keys.length > LIMITS.criteriaEntries) throw bad(`Question "${id}" has ${keys.length} options; the limit is ${LIMITS.criteriaEntries}.`);
      built.criteria = {};
      for (const k of keys) built.criteria[k] = String(c[k] ?? "").slice(0, LIMITS.criteriaChars);
    } else {
      const c = q.criteria;
      if (!Array.isArray(c)) throw bad(`Question "${id}" is a score and needs "criteria": an ordered array of level descriptions, lowest first.`);
      if (c.length < 2) throw bad(`Question "${id}" needs at least 2 levels.`);
      if (c.length > LIMITS.scoreLevels) throw bad(`Question "${id}" has ${c.length} levels; the API accepts ${LIMITS.scoreLevels}.`);
      built.criteria = c.map((l) => String(l ?? "").slice(0, LIMITS.criteriaChars));
    }
    out[id] = built;
  }
  return out;
}

// "jev-latest" moves when TypeSafe promotes a release, so a paid answer could
// change model with no comparison on our side. The default backend is pinned
// to the version we tested (src/jev-model.js); a version the buyer names
// (JEV_NAMED) is the version asked, and "jev-preview" stays their opt-in.
export { JEV_PINNED };
export const upstreamJevModel = (m) => (m === "jev-preview" || JEV_NAMED.includes(m) ? m : JEV_PINNED);
// THE SETTLE POINT (src/settle-first.js): each backend call awaits it first,
// after the request was validated; an armed run settles once, before its
// first paid judgment call, and a later backend awaits the same outcome.
async function callJev(body, fetchImpl = fetch) {
  await settleBeforeUpstream();
  return post(ENDPOINT, keyOf(), { ...body, model: upstreamJevModel(body.model) }, fetchImpl, (j) => j?.answers && typeof j.answers === "object");
}

// The Jev body with only the model changed, to one of the OpenRouter models.
// Same error classes as post().
const openRouterModelOf = (b, model) => (b === "jev-openrouter" ? jevOpenRouterModel(upstreamJevModel(model)) : b === "decision-one" ? decisionOneModel() : b === "gemini" ? GEMINI_DECISION_MODEL : b === "luna-openrouter" ? LUNA_DECISION_MODEL : undefined);
// `user`: the buyer's keyed digest, as every gateway call carries it.
async function callOpenRouter(b, body, fetchImpl = fetch, user = null) {
  const model = openRouterModelOf(b, body.model);
  assertModelHere(model);
  await settleBeforeUpstream();
  return askDecisionOne(user ? { ...body, user } : body, { fetchImpl, timeoutMs: TIMEOUT_MS, model });
}
const openRouterBytes = (b, body) => decisionsRequestBytes(body, openRouterModelOf(b, body.model));

async function callLuna(request, fetchImpl = fetch) {
  assertModelHere(LUNA);
  await settleBeforeUpstreamHolding(hardCapHold("openai"));
  return post(LUNA_ENDPOINT, openaiKey(), request, fetchImpl, (j) => Array.isArray(j?.answers));
}

export async function post(url, key, body, fetchImpl, hasAnswers, extraHeaders = {}) {
  // Unreachable or slow upstream: theirs, not ours (the 503 classes of
  // src/upstream-deadline.js), and a >= 400 cancels settlement. A timed-out
  // call may still have been billed upstream (mayBeBilled: no other backend is
  // tried after it); a refused connection was not.
  const ctx = { label: "Judgment upstream", step: "judgment", timeoutMs: TIMEOUT_MS, tag: "[judge]", fetchImpl };
  let res;
  try {
    res = await upstreamFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...extraHeaders },
      body: JSON.stringify(body),
    }, ctx);
  } catch (err) {
    // A budget spent before the request left sent nothing, so nothing was billed.
    if (err?.upstreamFailure === "deadline" && !err.budgetSpent) err.mayBeBilled = true;
    throw err;
  }
  let text;
  try { text = await bodyUnderDeadline(res.text(), ctx); }
  catch (err) { if (err?.statusCode) { err.mayBeBilled = true; throw err; } const e = new Error("Judgment upstream returned an unreadable body."); e.statusCode = 502; e.mayBeBilled = true; throw e; }
  if (!res.ok) {
    // Relay the CLASS, never the body: it can echo the buyer's own state back.
    if (res.status === 401 || res.status === 403) { const e = new Error(`${JUDGMENT_KEY_REFUSED}${notChargedHere()} Retry later.`); e.statusCode = 503; throw attributed(e, ATTRIBUTION.OURS, KIND.OUR_KEY); }
    if (res.status === 402) { const e = new Error(`${JUDGMENT_BALANCE_OUT}${notChargedHere()} Retry later.`); e.statusCode = 503; throw attributed(e, ATTRIBUTION.OURS, KIND.OUR_ALLOWANCE); }
    if (res.status === 429) throw throttledJudgment(res);
    // The upstream answers some of its own failures with 499 and an
    // internal_server_error body (seen 2026-10-15 on an image request): its
    // fault, not the request's, so it is a 503 to retry, not a 400 to fix.
    if (res.status === 499 || /"error_type"\s*:\s*"internal_server_error"/.test(text || "")) { const e = new Error(`Judgment upstream had an internal error.${notChargedHere()} Retry shortly.`); e.statusCode = 503; e.mayBeBilled = false; throw e; }
    if (res.status >= 400 && res.status < 500) throw bad(`Judgment upstream refused the request (${res.status}). Check the question shapes against /v1/judge's schema.`);
    const e = new Error(`Judgment upstream returned ${res.status}.`); e.statusCode = 502; throw e;
  }
  // From here the upstream answered 200 and billed the call.
  let j; try { j = JSON.parse(text); } catch { const e = new Error("Judgment upstream returned an unreadable body."); e.statusCode = 502; e.mayBeBilled = true; throw e; }
  if (!hasAnswers(j)) { const e = new Error("Judgment upstream returned no answers."); e.statusCode = 502; e.mayBeBilled = true; throw e; }
  return j;
}

const unreadable = () => { const e = new Error("Judgment upstream returned an answer this route cannot read."); e.statusCode = 502; e.mayBeBilled = true; return e; };
const num = (v) => typeof v === "number" && Number.isFinite(v);
const prob = (v) => num(v) && v >= 0 && v <= 1;
// A Decisions answer may carry `probability: null` (the upstream's own shape
// since 2026-10-14): the model gave no probability for that question. It is
// passed on as an explicit no-probability answer, never read as a value, and
// never drops the request's other answers.
const NO_PROBABILITY = (type) => ({ type, noul: null, noProbability: true });
const byValue = (list, key = "value") => Object.fromEntries((Array.isArray(list) ? list : []).map((p) => [p?.[key], p?.probability]));

/** A validated /v1/judge body as a Decisions request. Question names are
 *  positional (q0, q1, ...) so a buyer's id never has to satisfy the
 *  upstream's name rules; answers are mapped back by position. */
export function toDecisions(body) {
  const ids = Object.keys(body.questions);
  const questions = ids.map((id, i) => {
    const q = body.questions[id], name = `q${i}`;
    if (q.type === "noul") return { type: "predicate", name, instructions: q.instructions };
    if (q.type === "choice") return { type: "choice", name, instructions: q.instructions, choices: Object.entries(q.criteria).map(([value, description]) => ({ value, description })) };
    return { type: "score", name, instructions: q.instructions, levels: q.criteria.map((description, n) => ({ label: String(n), description })) };
  });
  return { ids, request: { model: LUNA, input: body.state, questions } };
}

/** Decisions answers in /v1/judge's published shape. A refusal or any answer
 *  that does not match its question throws, so the call falls back to Jev. */
export function fromDecisions(j, body, ids) {
  const byName = new Map(j.answers.map((a) => [a?.name, a]));
  const answers = {};
  ids.forEach((id, i) => {
    const a = byName.get(`q${i}`), q = body.questions[id];
    if (q.type === "noul" && a?.type === "predicate" && prob(a.probability)) answers[id] = { type: "noul", noul: a.probability };
    else if (q.type === "noul" && a?.type === "predicate" && a.probability === null) answers[id] = NO_PROBABILITY("noul");
    else if (q.type === "choice" && a?.type === "choice" && Object.hasOwn(q.criteria, a.choice)) {
      answers[id] = { type: "choice", choice: a.choice, confidence: a.confidence, probabilities: byValue(a.probabilities) };
    } else if (q.type === "score" && a?.type === "score" && num(a.score) && a.score >= 0 && a.score <= q.criteria.length - 1) {
      answers[id] = { type: "score", score: a.score, confidence: a.confidence, legend: Object.fromEntries(q.criteria.map((d, n) => [n, d])), probabilities: byValue(a.probabilities) };
    } else throw unreadable();
  });
  return someValue(answers, body);
}

/** An answer set in which every question came back with no probability
 *  carries nothing to branch on: it is an uncharged 502, as before. */
function someValue(answers, body) {
  if (Object.keys(body.questions).every((id) => answers[id]?.noProbability === true)) throw unreadable();
  return answers;
}

/** Jev's answers, only when every question has one of its own type: an empty
 *  or partial answer is an uncharged 502, never a charged 200. */
function checkJev(answers, body) {
  const out = {};
  for (const [id, q] of Object.entries(body.questions)) {
    const a = answers?.[id];
    // A noul the model answered with no probability (null) is kept, marked.
    if (q.type === "noul" && a?.type === "noul" && (a.noul === null || a.probability === null) && !prob(a.noul)) { out[id] = NO_PROBABILITY("noul"); continue; }
    const good = a?.type === q.type && (q.type === "noul" ? prob(a.noul) : q.type === "choice" ? Object.hasOwn(q.criteria, a.choice) : num(a.score));
    if (!good) throw unreadable();
    out[id] = a;
  }
  return someValue(out, body);
}

/** The order the backends are tried in: the model the buyer named first,
 *  then the rest in the default order, each only when it is configured and
 *  (every model priced from the table) fits. The default order is jev,
 *  jev-openrouter (the same pinned Jev version over OpenRouter; never for
 *  jev-preview), decision-one, gemini, luna-openrouter, luna (the same model at
 *  OpenAI's own API). Named Luna (and /v1/decisions): both Luna routes first. Named Jev: both Jev routes first. */
const DEFAULT_ORDER = ["jev", "jev-openrouter", "decision-one", "gemini", "luna-openrouter", "luna"];
function backends(body, lunaBytes) {
  refuseOffGoogleCloud(body.model); // the buyer named a model this balance cannot reach
  const usable = {
    jev: jevEnabled(),
    "jev-openrouter": body.model !== "jev-preview" && !!jevOpenRouterModel(upstreamJevModel(body.model)) && jevOpenRouterOffered() && jevOpenRouterFits(openRouterBytes("jev-openrouter", body)),
    "decision-one": decisionOneOffered() && decisionOneFits(openRouterBytes("decision-one", body)),
    gemini: !googleCloudOnly(GEMINI_DECISION_MODEL) && geminiDecisionOffered() && geminiDecisionFits(openRouterBytes("gemini", body)),
    "luna-openrouter": lunaOpenRouterOffered() && lunaFits(openRouterBytes("luna-openrouter", body)),
    luna: lunaEnabled() && lunaFits(lunaBytes),
  };
  const first = body.model === LUNA ? ["luna-openrouter", "luna"] : body.model === DECISION_ONE ? ["decision-one"] : body.model === GEMINI_DECISION ? ["gemini"] : [];
  return allowedModels([...first, ...DEFAULT_ORDER.filter((b) => !first.includes(b))].filter((b) => usable[b]), nameOf);
}
const nameOf = (b) => (b === "luna" || b === "luna-openrouter" ? LUNA : b === "decision-one" ? DECISION_ONE : b === "gemini" ? GEMINI_DECISION : "jev-latest");
// The answer's fallback field names a different MODEL only: Jev served over
// OpenRouter is the model the buyer was first offered.
const fellBack = (backend, order) => nameOf(backend) !== nameOf(order[0]);
// What that field says: the Jev version the buyer named, else the first model's name.
const firstName = (order, model) => (nameOf(order[0]) === "jev-latest" && JEV_NAMED.includes(model) ? model : nameOf(order[0]));
// The model an OpenRouter answer is named by: the buyer's own enum value, not
// the dated upstream id the router answers with; Jev over OpenRouter is the
// version that was asked.
const servedName = (b, model) => (b === "jev-openrouter" ? upstreamJevModel(model) : nameOf(b));

/** Luna and Decision-1 bill input tokens at their private rates per 1M and
 *  report the count; recorded after every served call into the same meter and
 *  margin event as the /v1 tiers. Jev has no rate row, so its calls are
 *  recorded with no figure (volume stays queryable; nothing is invented). */
function recordJudgeSpend(tier, backend, out, priceUsd = JUDGE_PRICE_USD) {
  try {
    // Jev direct has no meter row (as before); over OpenRouter it is priced,
    // and so is Jev's long context (its own row).
    const rate = backend === "luna" || backend === "luna-openrouter" ? lunaRate() : backend === "decision-one" ? decisionOneRate() : backend === "gemini" ? geminiRate() : backend === "jev-openrouter" ? jevRate() : backend === "jev-long-context" ? jevLongContextRate() : null;
    const tokens = Number(out?.j?.usage?.input_tokens) || 0;
    const upstreamUsd = rate != null && tokens > 0 ? Math.round((tokens / 1e6) * rate * 1e6) / 1e6 : null;
    capturePostHogGatewayUsage({ tier, model: out?.model, priceUsd, upstreamUsd, promptTokens: tokens, source: "judge" });
  } catch { /* telemetry must never fail a served response */ }
}

/** Try each backend in order; the first answer wins. A failure settles
 *  nothing for the buyer, but the next backend is tried only when the failed
 *  one certainly did not bill us (refused, 5xx, 429, credentials, a request
 *  error). After a timeout or a 200 we could not use, the call ends as an
 *  uncharged 5xx, so one sale never pays two upstreams. */
async function firstAnswer(order, attempt) {
  let last = null;
  // Every read and the whole walk are timed (src/judge-timing.js): operator
  // figures only, and a timing call never decides or fails a judgment.
  const walkStart = performance.now();
  const tried = [];
  const throttledLegs = [];
  const timed = (fn) => { try { fn(); } catch { /* timing never fails a judgment */ } };
  for (const b of order) {
    const t0 = performance.now();
    tried.push(b);
    try {
      const out = await attempt(b);
      timed(() => { noteJudgeBackend(b, performance.now() - t0, "ok"); noteJudgeWalk({ ms: performance.now() - walkStart, tried, served: b }); });
      return { backend: b, out };
    }
    catch (e) {
      // A payment that did not settle ran nothing: no other backend is tried.
      if (isSettleFirstRefusal(e)) throw e;
      last = e;
      if (e?.throttled === true) throttledLegs.push(e);
      timed(() => noteJudgeBackend(b, performance.now() - t0, e?.mayBeBilled ? "unconfirmed" : "failed"));
      console.warn(`[judge] ${b} failed: ${String(e?.message || e).slice(0, 120)}`);
      if (e?.mayBeBilled) break;
    }
  }
  if (tried.length) timed(() => noteJudgeWalk({ ms: performance.now() - walkStart, tried, served: null }));
  // Every leg tried was rate limiting: the 503 carries the soonest wait any
  // of them named as its Retry-After (an honest time to come back). A walk
  // that ended on any other failure, or whose legs named no wait, answers as
  // before, with no Retry-After.
  if (last && throttledLegs.length === tried.length) {
    const hints = throttledLegs.map((e) => e.retryAfterHint).filter((n) => Number.isInteger(n) && n > 0);
    if (hints.length) last.retryAfter = minOf(hints);
  }
  throw last || Object.assign(new Error("Judgment is not configured on this server."), { statusCode: 503 });
}

export const JUDGE_NOTE = "Typed judgment. choice/score answers carry `probabilities` and `confidence`; a noul carries `noul`, a probability from 0 to 1, and no confidence. Gate on confidence for choice/score and on distance from 0.5 for a noul. A noul the model gave no probability for reads `noul: null` with `noProbability: true`; treat it as unknown.";

export function judge(input, opts = {}) {
  // The whole backend walk runs under one budget: the caller's when it runs
  // under one already, else the route's payment-window budget (the measured
  // judgment tail runs past the 20 s data-kit budget).
  return currentBudget() ? judgeUnderBudget(input, opts) : withBudget(() => judgeUnderBudget(input, opts), handlerBudgetMs(PAYMENT_WINDOW_BUDGET_MS));
}

// `tier` names the route the spend is recorded under: "judge" here, and the
// route's own slug when another kit (the loop gate) sells a judgment.
// `strictProbabilities`: a caller that reads every noul as a number (the loop
// gate) has a no-probability answer refused as unreadable, as before.
async function judgeUnderBudget(input, { fetchImpl = fetch, user = null, tier = "judge", strictProbabilities = false } = {}) {
  if (!judgeEnabled()) { const e = new Error("Judgment is not configured on this server."); e.statusCode = 503; throw e; }
  const body = validateJudgeRequest(input);
  const { ids, request } = toDecisions(body);
  const order = backends(body, Buffer.byteLength(JSON.stringify(request)));
  const { backend, out } = await firstAnswer(order, async (b) => {
    const strict = (answers) => { if (strictProbabilities && Object.values(answers).some((a) => a?.noProbability)) throw unreadable(); return answers; };
    if (b === "jev") { const j = await callJev(body, fetchImpl); return { j, answers: strict(checkJev(j.answers, body)), model: j.model || "jev-latest" }; }
    if (b !== "luna") { const j = await callOpenRouter(b, body, fetchImpl, user); return { j, answers: strict(checkJev(j.answers, body)), model: servedName(b, body.model) }; }
    const j = await callLuna(request, fetchImpl);
    return { j, answers: strict(fromDecisions(j, body, ids)), model: j.model || LUNA };
  });
  recordJudgeSpend(tier, backend, out);
  return {
    model: out.model,
    ...(fellBack(backend, order) ? { fallbackFrom: firstName(order, body.model) } : {}),
    // Answers are shaped by the model over the BUYER'S OWN state, so they are
    // returned as-is. The state came from the caller; we add nothing to it.
    answers: out.answers,
    usage: out.j.usage ? { input_tokens: out.j.usage.input_tokens, output_tokens: out.j.usage.output_tokens ?? 0 } : undefined,
    note: JUDGE_NOTE,
  };
}

// ---- POST /v1/judge/long-context: Jev's long context -------------------------
// The same typed judgment over a much larger state. TypeSafe's Jev takes
// 64k tokens a request and 32k a question by default; a request that carries
// LONG_CONTEXT_HEADER raises both to 262k at the same per-token price, and the
// model gets slower and may be less accurate as a request grows (TypeSafe's
// models page, read 2026-12-14). /v1/judge never sends it: its bounds keep
// every request inside the defaults at its one price.
//
// WHY A ROUTE OF ITS OWN, NOT A HEADER ON /v1/judge. The opt-in is the route
// the buyer calls. A larger body is a larger worst-case token count, so the
// price follows the body (a `quote`); every reader of a priced-per-request
// route treats it as one (the first-call allowance, the credits picker, the
// listings' fixed-price accept), so a header that repriced /v1/judge would turn
// /v1/judge itself into a quoted route for every buyer. As its own route the
// quote rides the machinery every quoted route uses: the 402 asks this body's
// quote on every rail (x402 accepts, the Tempo challenge, card and credits
// holds, server.js quotedPriceUsd), and the paywall prices the paid request
// again from its own body, so a payment signed for a shorter body's quote is
// answered 402 for a longer one before any facilitator is asked.
//
// THE PRICE is the billed input tokens wherever the payment lets the server
// name the amount, and an estimate with margin where it does not. Every figure
// is tokens at the long-context row (vendor.decisions.jevLongContext, USD per 1M
// input tokens) times the meter markup (meter.markup), rounded up to the
// micro-dollar, never under the list price. No row, no route: it is not listed
// or served while the row, the markup or TypeSafe's key is missing.
//
//   upto (listed first, chargesActualSpend): the buyer signs the CEILING, one
//     token per byte of the body sent upstream, at most LONG_CONTEXT_TOKENS (a longer request is refused by the model, unbilled,
//     and answered 400 here, uncharged). A byte-level tokenizer reads at most
//     one token per byte, so the ceiling holds whatever the content. The run
//     settles usage.input_tokens, the tokens TypeSafe bills (src/actual-charge.js);
//     prepaid credits are debited the same amount.
//   exact, Tempo and card: the amount is fixed before the run, so they pay the
//     ESTIMATE: the body's quote count (o200k in bounded pieces, the count the
//     metered chat tier quotes from; taken before the gates without holding the
//     loop, server.js) times LONG_TOKEN_MARGIN, never over the ceiling.
//     Measured 2026-12-14 on one live call: a 320,628-byte prose body counted
//     59,973 here and was billed 63,526 (1.06 times, the judgment's own prompt
//     included). Across content classes two tokenizers of this kind read the
//     same text up to 1.39 times apart (scripts/test-judge-long-context.js
//     prints the measurement), so the margin is 1.5. The estimate follows the
//     content: prose counts dense, and random letters, CJK and symbols count
//     near one token per byte, as the ceiling does. A short body's prompt
//     tokens are inside the list price.
//
// ONE BACKEND. The header is TypeSafe's own, so only Jev direct serves this
// route (the pinned version, or the one the buyer names; jev-preview is not offered): no fallback leg can
// read the same request at the same bound, so a failure is a 503 to retry.
export const LONG_CONTEXT_HEADER = "TypeSafe-Danger-Zone-Long-Context";
export const LONG_CONTEXT_TOKENS = 262_144;
export const LONG_LIMITS = {
  ...LIMITS,
  stateChars: Number(process.env.JUDGE_LONG_MAX_STATE_CHARS || 1_000_000),
  bodyBytes: Number(process.env.JUDGE_LONG_MAX_BODY_BYTES || 1_048_576),
};
// The JSON parser on the route: room for the state's JSON escaping on the wire
// (the byte bound above is read on the body we send, after the parse).
export const LONG_CONTEXT_PARSER_BYTES = 2 * 1024 * 1024;
export const JUDGE_LONG_ROUTE = "POST /v1/judge/long-context";
export const JUDGE_LONG_SLUG = "judge-long-context";
const LONG_MODELS = new Set(["jev-latest", ...JEV_NAMED]);
// The estimate's margin over the quote count (see THE PRICE above).
export const LONG_TOKEN_MARGIN = 1.5;
const jevLongContextRate = () => upstreamCosts().vendor?.decisions?.jevLongContext ?? null;
const meterMarkup = () => upstreamCosts().meter?.markup ?? null;
/** Whether the long-context route is offered: TypeSafe's key, the row and the markup. */
export const judgeLongOffered = () => jevEnabled() && jevLongContextRate() != null && meterMarkup() != null;
export const validateJudgeLongRequest = (input) => validateJudgeRequest(input, { limits: LONG_LIMITS, models: LONG_MODELS });
const microUp = (usd) => Math.ceil(Math.round(usd * 1e9) / 1e3) / 1e6;
/** The price of a long-context call of `tokens` input tokens. */
export function judgeLongPriceUsd(tokens) {
  const rate = jevLongContextRate(), markup = meterMarkup();
  if (rate == null || markup == null) return JUDGE_PRICE_USD;
  return Math.max(JUDGE_PRICE_USD, microUp((Math.min(tokens, LONG_CONTEXT_TOKENS) * rate * markup) / 1e6));
}
/** The quote for a request body: its bytes as sent upstream, the estimate's
 *  tokens and price (exact, Tempo, card, credits holds) and the ceiling's
 *  tokens and price (upto). A body the route would refuse quotes the list
 *  price (the refusal is a 400, never charged). */
export function judgeLongQuote(input) {
  let text;
  try { text = JSON.stringify(validateJudgeLongRequest(input || {})); }
  catch { return { bytes: null, tokens: null, ceilingTokens: null, usd: JUDGE_PRICE_USD, ceilingUsd: JUDGE_PRICE_USD }; }
  const bytes = Buffer.byteLength(text);
  const ceilingTokens = Math.min(bytes, LONG_CONTEXT_TOKENS);
  const tokens = Math.min(ceilingTokens, Math.ceil(quoteTokenCount(text) * LONG_TOKEN_MARGIN));
  return { bytes, tokens, ceilingTokens, usd: judgeLongPriceUsd(tokens), ceilingUsd: judgeLongPriceUsd(ceilingTokens) };
}
/** What a served call is charged: the billed input tokens' price on upto and
 *  credits (never over what the payment authorized: src/actual-charge.js holds
 *  the amount to the quote it signed), else the estimate the payment fixed. No
 *  usable billed count settles the authorized amount. */
function judgeLongCharge(quote, billed, req) {
  const payment = req?.creditsSettled === true ? "credits" : chargesActualSpend(req) ? "upto" : "fixed";
  const authorized = payment === "upto" ? quote.ceilingUsd : quote.usd;
  const tokens = Number(billed);
  if (payment === "fixed" || !Number.isFinite(tokens) || tokens < 0) return { payment, chargedUsd: authorized, lowered: false };
  const chargedUsd = Math.min(authorized, judgeLongPriceUsd(Math.ceil(tokens)));
  return { payment, chargedUsd, lowered: chargedUsd < authorized };
}
// No default: its one caller, judgeLongUnderBudget, always hands its own.
async function callJevLong(body, fetchImpl) {
  await settleBeforeUpstream();
  return post(ENDPOINT, keyOf(), { ...body, model: upstreamJevModel(body.model) }, fetchImpl, (j) => j?.answers && typeof j.answers === "object", { [LONG_CONTEXT_HEADER]: "true" });
}
export function judgeLong(input, opts = {}) {
  return currentBudget() ? judgeLongUnderBudget(input, opts) : withBudget(() => judgeLongUnderBudget(input, opts), handlerBudgetMs(PAYMENT_WINDOW_BUDGET_MS));
}
async function judgeLongUnderBudget(input, { fetchImpl = fetch, req = null } = {}) {
  if (!judgeLongOffered()) { const e = new Error("Long-context judgment is not configured on this server."); e.statusCode = 503; throw e; }
  const body = validateJudgeLongRequest(input);
  const quote = judgeLongQuote(input);
  const { backend, out } = await firstAnswer(["jev-long-context"], async () => {
    const j = await callJevLong(body, fetchImpl);
    return { j, answers: checkJev(j.answers, body), model: j.model || upstreamJevModel(body.model) };
  });
  const billed = out.j.usage?.input_tokens;
  const charge = judgeLongCharge(quote, billed, req);
  recordJudgeSpend(JUDGE_LONG_SLUG, backend, out, charge.chargedUsd);
  const answer = {
    model: out.model,
    longContext: true,
    answers: out.answers,
    usage: out.j.usage ? { input_tokens: out.j.usage.input_tokens, output_tokens: out.j.usage.output_tokens ?? 0 } : undefined,
    pricing: { payment: charge.payment, tokensEstimated: quote.tokens, tokensCeiling: quote.ceilingTokens, tokensBilled: Number.isFinite(Number(billed)) ? Number(billed) : null, chargedUsd: charge.chargedUsd },
    note: JUDGE_NOTE,
  };
  // Upto settles, and credits debit, the billed tokens' price (src/actual-charge.js).
  return charge.lowered ? setActualCharge(answer, charge.chargedUsd, req, { credits: true }) : answer;
}

// ---- POST /v1/decisions: OpenAI's Decisions wire --------------------------
// The same judgment on OpenAI's own request and answer shape, so an OpenAI SDK
// pointed at this server works unchanged and pays per call. Text and JSON
// input: an input_json part is rendered as text upstream, so its token count
// is bounded by its bytes the way text is. Images are refused: an image's
// token count is not bounded by its size.
const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
// OpenAI's own bounds on one input_json part.
export const JSON_PART_LIMITS = { depth: 32, values: 10_000 };

/** A JSON part's data, checked: an object, or an array of objects, inside
 *  the part's depth and value bounds. Answers its compact text. */
function jsonPartText(data) {
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObj(data) && !(Array.isArray(data) && data.length && data.every(isObj))) throw bad('An input_json part\'s "data" is a JSON object or a non-empty array of objects.');
  let values = 0;
  const walk = (v, depth) => {
    if (++values > JSON_PART_LIMITS.values) throw bad(`An input_json part holds more than ${JSON_PART_LIMITS.values} values.`);
    if (v === null || typeof v !== "object") return;
    if (depth > JSON_PART_LIMITS.depth) throw bad(`An input_json part nests deeper than ${JSON_PART_LIMITS.depth} levels.`);
    for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x, depth + 1);
  };
  walk(data, 1);
  return JSON.stringify(data);
}

export function validateDecisionsRequest(input = {}) {
  const { model = LUNA, input: content, questions } = input;
  if (model !== LUNA) throw bad(`"model" must be ${LUNA}.`);
  let text;
  // Set only when a part is input_json: the messages as sent upstream. A
  // text-only request goes upstream as one joined string, as before.
  let messages = null;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    const parts = [];
    const msgs = [];
    let hasJson = false;
    for (const m of content) {
      if (m?.role !== "user" || !Array.isArray(m?.content)) throw bad('"input" is a string or a list of user messages with "content" parts.');
      const out = [];
      for (const c of m.content) {
        if (c?.type === "input_image") throw bad('Images are not accepted on this endpoint; send the content as input_text or input_json.');
        if (c?.type === "input_json") {
          parts.push(jsonPartText(c.data));
          out.push({ type: "input_json", data: c.data });
          hasJson = true;
          continue;
        }
        if (c?.type !== "input_text" || typeof c.text !== "string") throw bad('Each content part is {"type":"input_text","text":"..."} or {"type":"input_json","data":{...}}.');
        parts.push(c.text);
        out.push({ type: "input_text", text: c.text });
      }
      msgs.push({ role: "user", content: out });
    }
    text = parts.join("\n\n");
    if (hasJson) messages = msgs;
  } else throw bad('"input" is required: a string, or a list of user messages with input_text or input_json parts.');
  if (!text.trim()) throw bad('"input" is empty.');
  if (!Array.isArray(questions) || !questions.length) throw bad('"questions" is a non-empty array.');
  const names = new Set();
  const judgeQuestions = {};
  for (const q of questions) {
    const name = String(q?.name ?? "");
    if (!NAME.test(name)) throw bad(`Each question needs a "name" of letters, digits, "_", "-" or "." (1-64 characters); got ${JSON.stringify(q?.name)}.`);
    if (names.has(name)) throw bad(`Question name "${name}" is used twice.`);
    names.add(name);
    if (typeof q.instructions !== "string") throw bad(`Question "${name}" needs "instructions" as a string.`);
    const base = { instructions: q.instructions };
    const text = (v, field) => {
      if (v == null) return "";
      if (typeof v !== "string") throw bad(`Question "${name}": "${field}" must be a string.`);
      if (v.length > LIMITS.criteriaChars) throw bad(`Question "${name}": "${field}" is ${v.length} characters; the limit is ${LIMITS.criteriaChars}.`);
      return v;
    };
    if (q.type === "predicate") judgeQuestions[name] = { type: "noul", ...base };
    else if (q.type === "choice") {
      if (!Array.isArray(q.choices)) throw bad(`Question "${name}" is a choice and needs "choices": [{"value","description"}].`);
      const criteria = {};
      for (const c of q.choices) {
        if (typeof c?.value !== "string" || !c.value) throw bad(`Question "${name}": each choice needs a string "value".`);
        if (Object.hasOwn(criteria, c.value)) throw bad(`Question "${name}": choice value "${c.value}" is used twice.`);
        criteria[text(c.value, "value")] = text(c.description, "description");
      }
      judgeQuestions[name] = { type: "choice", ...base, criteria };
    } else if (q.type === "score") {
      if (!Array.isArray(q.levels)) throw bad(`Question "${name}" is a score and needs "levels": [{"label","description"}], lowest first.`);
      const criteria = q.levels.map((l) => {
        if (!l || typeof l !== "object" || typeof l.label !== "string" || !l.label) throw bad(`Question "${name}": each level is {"label","description"} with a string label.`);
        const line = [text(l.label, "label"), text(l.description, "description")].filter(Boolean).join(": ");
        if (line.length > LIMITS.criteriaChars) throw bad(`Question "${name}": level "${l.label}" is ${line.length} characters with its description; the limit is ${LIMITS.criteriaChars}.`);
        return line;
      });
      judgeQuestions[name] = { type: "score", ...base, criteria };
    } else throw bad(`Question "${name}" has type ${JSON.stringify(q?.type)}; must be "predicate", "choice" or "score".`);
  }
  // The same bounds as /v1/judge, applied to the translated request.
  const body = validateJudgeRequest({ state: text, questions: judgeQuestions, model: LUNA });
  const request = { model: LUNA, input: messages || text, questions: questions.map((q) => {
    const out = { type: q.type, name: q.name, instructions: String(q.instructions).trim() };
    if (q.type === "choice") out.choices = q.choices.map((c) => ({ value: c.value, description: String(c.description ?? "") }));
    if (q.type === "score") out.levels = q.levels.map((l) => ({ label: String(l?.label ?? ""), description: String(l?.description ?? "") }));
    return out;
  }) };
  return { body, request, levels: Object.fromEntries(questions.filter((q) => q.type === "score").map((q) => [q.name, q.levels])) };
}

/** Luna's answers on the Decisions wire, only when every question has a
 *  usable answer of its own type (a refusal or a missing name is an uncharged
 *  502); returned in the buyer's question order. */
function checkLuna(answers, request) {
  const byName = new Map(answers.map((a) => [a?.name, a]));
  const out = request.questions.map((q) => {
    const a = byName.get(q.name);
    // A predicate with `probability: null` is OpenAI's own no-probability answer, passed on.
    const good = a?.type === q.type && (q.type === "predicate" ? prob(a.probability) || a.probability === null
      : q.type === "choice" ? q.choices.some((c) => c.value === a.choice)
      : num(a.score) && a.score >= 0 && a.score <= q.levels.length - 1);
    if (!good) throw unreadable();
    return a;
  });
  if (out.every((a) => a.type === "predicate" && a.probability === null)) throw unreadable();
  return out;
}

// A listed probability, null where the model gave none, 0 where it is absent.
const probOrNull = (p, k) => (p?.[k] === null ? null : p?.[k] ?? 0);

/** Jev answers in the Decisions shape, for when Jev served this route. */
export function toDecisionsAnswers(answers, request, levels) {
  return request.questions.map((q) => {
    const a = answers?.[q.name];
    if (q.type === "predicate" && num(a?.noul)) return { type: "predicate", name: q.name, probability: a.noul };
    if (q.type === "predicate" && a?.noProbability === true) return { type: "predicate", name: q.name, probability: null };
    if (q.type === "choice" && typeof a?.choice === "string") {
      return { type: "choice", name: q.name, choice: a.choice, probabilities: q.choices.map((c) => ({ value: c.value, probability: probOrNull(a.probabilities, c.value) })), confidence: a.confidence };
    }
    if (q.type === "score" && num(a?.score)) {
      return { type: "score", name: q.name, score: a.score, probabilities: levels[q.name].map((l, n) => ({ value: n, label: l?.label, probability: probOrNull(a.probabilities, n) })), confidence: a.confidence };
    }
    throw unreadable();
  });
}

export async function decisions(input, { fetchImpl = fetch, user = null } = {}) {
  if (!judgeEnabled()) { const e = new Error("Decisions are not configured on this server."); e.statusCode = 503; throw e; }
  const { body, request, levels } = validateDecisionsRequest(input);
  const order = backends(body, Buffer.byteLength(JSON.stringify(request)));
  // JSON parts and named score levels exist on OpenAI's own wire only: a request
  // with either asks OpenAI's API first, and the same model over OpenRouter next.
  if (typeof request.input !== "string" || request.questions.some((q) => q.type === "score")) {
    const own = order.indexOf("luna"), over = order.indexOf("luna-openrouter");
    if (own > over && over >= 0) [order[over], order[own]] = [order[own], order[over]];
  }
  const { backend, out } = await firstAnswer(order, async (b) => {
    if (b === "luna") { const j = await callLuna(request, fetchImpl); return { j, answers: checkLuna(j.answers, request), model: j.model || LUNA }; }
    const j = b === "jev" ? await callJev(body, fetchImpl) : await callOpenRouter(b, body, fetchImpl, user);
    return { j, answers: toDecisionsAnswers(checkJev(j.answers, body), request, levels), model: b === "jev" ? j.model || "jev-latest" : servedName(b, body.model) };
  });
  recordJudgeSpend("decisions", backend, out);
  return {
    model: out.model,
    ...(fellBack(backend, order) ? { fallback_from: nameOf(order[0]) } : {}),
    answers: out.answers,
    usage: out.j.usage ? { input_tokens: out.j.usage.input_tokens, output_tokens: 0, total_tokens: out.j.usage.input_tokens } : undefined,
  };
}

export const JUDGE_TOOLS = [{
  route: "POST /v1/judge",
  name: "Typed judgment",
  slug: "judge",
  category: "ai",
  price: "$0.001",
  description: "Ask a typed question about any content and get an answer your code can branch on, not prose to parse. Send state (the content, a string or object) and questions (your own ids mapped to question objects); get back answers keyed by those ids. Three question types: choice (pick one of your named options: returns choice, probabilities per option and confidence), score (a position on levels you describe, lowest first: returns score as a fractional level index, probabilities per level index, confidence and a legend naming each level), and noul (a yes/no: returns noul, the probability of yes from 0 to 1). Up to 8 questions per call, answered in parallel over one piece of state. Use it for routing, triage, classification and gating decisions. Served by jev-latest, with Microsoft Decision-1 (microsoft-decision-1), Gemini Decision-1 (gemini-decision-1) and gpt-6-luna as fallbacks (name any one first with model); the answer names the model that served, and fallbackFrom when the first was unavailable. Model-backed, not deterministic.",
  tags: ["ai", "classify", "judgment", "routing", "extraction"],
  discovery: {
    bodyType: "json",
    // The listing keeps its whole description and the model enum; the long
    // typed sample answer is the part that points to /openapi.json?tool=<slug>.
    descriptionFirst: true,
    inputSchema: {
      type: "object",
      required: ["state", "questions"],
      properties: {
        state: { type: ["string", "object", "array"], maxLength: LIMITS.stateChars, description: `The content to judge. Up to ${LIMITS.stateChars} characters.` },
        model: { type: "string", enum: [...MODELS], description: "Which model answers first; the others are fallbacks. jev-latest (default) is the Jev version we have tested; a version id asks for that version; jev-preview is its maker's preview alias. All are model-backed, not deterministic." },
        questions: { type: "object", description: "Your own ids mapped to question objects. Each has type (choice/score/noul), instructions, and criteria for choice/score." },
      },
    },
    input: {
      // Kept short: the 402's listing carries this example beside the input's
      // enums and bounds inside one byte budget (fitChallenge, src/payments.js),
      // and past it the model enum is the first thing the listing loses.
      state: "The export button crashes the settings page in Safari. It works in Chrome, but some customers only use Safari.",
      questions: {
        severity: { type: "score", instructions: "How severe is the reported issue?", criteria: ["Cosmetic; no impact to functionality", "Broken or degraded feature, but a workaround exists", "Blocking issue; no workaround exists"] },
        is_reproducible: { type: "noul", instructions: "Does this report give steps to reproduce the problem?" },
      },
    },
    // The live answer shape (read from a real jev-1.16.0 call 2026-12-17): score
    // probabilities are keyed by level INDEX with a legend beside them, not an
    // array, and the model echoes its concrete version.
    output: { example: {
      model: "jev-1.16.0",
      answers: {
        severity: {
          type: "score", score: 1.45, confidence: 0.32,
          legend: { 0: "Cosmetic; no impact to functionality", 1: "Broken or degraded feature, but a workaround exists", 2: "Blocking issue; no workaround exists" },
          probabilities: { 0: 0, 1: 0.55, 2: 0.45 },
        },
        is_reproducible: { type: "noul", noul: 0.15 },
      },
      usage: { input_tokens: 356, output_tokens: 37 },
      note: JUDGE_NOTE,
    } },
  },
  // Pure, synchronous input check the paid gates can run BEFORE a payment
  // round trip (the Tempo gate's pre-validation): a body the handler would
  // refuse is refused in milliseconds instead of after relay validation.
  validateInput: (input) => { validateJudgeRequest(input); },
  handler: (input, req) => judge(input, { user: upstreamUserId(req) }),
}, {
  route: "POST /v1/decisions",
  name: "Decisions (OpenAI wire)",
  slug: "decisions",
  category: "ai",
  price: "$0.001",
  description: "OpenAI's Decisions API on its own wire: point an OpenAI SDK's base URL here and client.decisions.create works unchanged, paid per call. Send input (text, or user messages with input_text and input_json parts) and questions; get back answers your code can branch on. predicate returns the probability a condition holds; choice returns one of your values with probabilities and confidence; score returns a probability-weighted position on your ordered levels. Up to 8 questions per call. Served by gpt-6-luna, with jev-latest, Microsoft Decision-1 and Gemini Decision-1 as fallbacks; the answer names the model that served, and fallback_from when the first was unavailable. Text and JSON input; images are not accepted. Model-backed, not deterministic.",
  tags: ["ai", "classify", "judgment", "routing", "openai", "decisions"],
  discovery: {
    bodyType: "json",
    // The listing keeps its whole description and the model enum; the long
    // typed sample answer is the part that points to /openapi.json?tool=<slug>.
    descriptionFirst: true,
    inputSchema: {
      type: "object",
      required: ["input", "questions"],
      properties: {
        model: { type: "string", enum: [LUNA], description: `Defaults to ${LUNA}.` },
        input: { type: ["string", "array"], maxLength: LIMITS.stateChars, description: `The content to evaluate: a string, or user messages with input_text parts ({type, text}) and input_json parts ({type, data}: an object or an array of objects). Up to ${LIMITS.stateChars} characters, a JSON part counted as its compact text.` },
        questions: { type: "array", description: "Each has type (predicate/choice/score), a unique name and instructions; choice adds choices [{value, description}], score adds levels [{label, description}] lowest first." },
      },
    },
    input: {
      input: "I was charged twice for my order.",
      questions: [{
        type: "choice", name: "department", instructions: "Which department should handle this complaint?",
        choices: [
          { value: "billing", description: "Payments, invoices, and refunds." },
          { value: "technical", description: "Problems using the product." },
          { value: "shipping", description: "Delivery and tracking." },
          { value: "other", description: "Requests outside these categories." },
        ],
      }],
    },
    output: { example: {
      model: LUNA,
      answers: [{ type: "choice", name: "department", choice: "billing", probabilities: [{ value: "billing", probability: 1 }, { value: "technical", probability: 0 }, { value: "shipping", probability: 0 }, { value: "other", probability: 0 }], confidence: 1 }],
      usage: { input_tokens: 145, output_tokens: 0, total_tokens: 145 },
    } },
  },
  validateInput: (input) => { validateDecisionsRequest(input); },
  handler: (input, req) => decisions(input, { user: upstreamUserId(req) }),
}, {
  // Listed only while judgeLongOffered() (server.js); see the section above.
  route: JUDGE_LONG_ROUTE,
  name: "Typed judgment, long context",
  slug: JUDGE_LONG_SLUG,
  category: "ai",
  price: "$0.001",
  description: `The typed judgment of judge over a much larger state: up to ${LONG_LIMITS.stateChars.toLocaleString("en-US")} characters, read in one call with Jev's long context (up to ${LONG_CONTEXT_TOKENS.toLocaleString("en-US")} tokens). Same request and answer: state plus questions (choice, score or noul) keyed by your own ids, up to ${LONG_LIMITS.questions} questions answered over one state. Priced per request at the per-token price, never under the list price: the 402 lists upto first, where you sign a ceiling of one token per byte of the request and are charged the input tokens the model bills (prepaid credits are debited the same); an exact payment pays an estimate from the request's token count with margin. The answer's pricing field gives the tokens estimated, billed and charged. Served by Jev only, with no fallback model; Jev gets slower and may be less accurate as a request grows, so judge a short state on judge. Model-backed, not deterministic.`,
  tags: ["ai", "classify", "judgment", "long-context", "documents"],
  // Settles the billed tokens (src/actual-charge.js): upto accepts first, at
  // the ceiling (uptoQuote); exact, Tempo, card and credits at the estimate.
  chargesActualSpend: true,
  quote: (body) => judgeLongQuote(body).usd,
  uptoQuote: (body) => judgeLongQuote(body).ceilingUsd,
  quoteBasis: (body) => { const q = judgeLongQuote(body); return q.bytes == null ? null : { bytes: q.bytes, tokensPriced: q.tokens, tokensCeiling: q.ceilingTokens }; },
  quoteMinUsd: JUDGE_PRICE_USD,
  // The most one request can be priced at, read from the table at boot.
  get quoteMaxUsd() { return judgeLongPriceUsd(LONG_CONTEXT_TOKENS); },
  fromInput: {
    state: "The export button crashes the settings page in Safari.",
    questions: { is_bug: { type: "noul", instructions: "Does this describe a software defect?" } },
  },
  discovery: {
    bodyType: "json",
    descriptionFirst: true,
    inputSchema: {
      type: "object",
      required: ["state", "questions"],
      properties: {
        state: { type: ["string", "object", "array"], maxLength: LONG_LIMITS.stateChars, description: `The content to judge. Up to ${LONG_LIMITS.stateChars} characters; the request body sent upstream is at most ${LONG_LIMITS.bodyBytes} bytes.` },
        model: { type: "string", enum: [...LONG_MODELS], description: "jev-latest is the Jev version we have tested (the answer names it); a version id asks for that version. Defaults to jev-latest." },
        questions: { type: "object", description: "Your own ids mapped to question objects. Each has type (choice/score/noul), instructions, and criteria for choice/score." },
      },
    },
    input: {
      state: "The export button crashes the settings page in Safari. It works in Chrome, but some customers only use Safari.",
      questions: {
        severity: { type: "score", instructions: "How severe is the reported issue?", criteria: ["Cosmetic; no impact to functionality", "Broken or degraded feature, but a workaround exists", "Blocking issue; no workaround exists"] },
      },
    },
    output: { example: {
      model: "jev-1.16.0",
      longContext: true,
      answers: {
        severity: {
          type: "score", score: 1.43, confidence: 0.36,
          legend: { 0: "Cosmetic; no impact to functionality", 1: "Broken or degraded feature, but a workaround exists", 2: "Blocking issue; no workaround exists" },
          probabilities: { 0: 0, 1: 0.57, 2: 0.43 },
        },
      },
      usage: { input_tokens: 339, output_tokens: 17 },
      pricing: { payment: "upto", tokensEstimated: 117, tokensCeiling: 381, tokensBilled: 339, chargedUsd: 0.001 },
      note: JUDGE_NOTE,
    } },
  },
  validateInput: (input) => { validateJudgeLongRequest(input); },
  handler: (input, req) => judgeLong(input, { req }),
}];
