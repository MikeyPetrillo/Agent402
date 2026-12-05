// OpenAI and Anthropic models are not served to a buyer in a place the company
// does not serve (the two lists: src/provider-region-lists.js). Nothing else
// changes there: every other model, tool, page and payment answers as it does
// anywhere.
//
// WHERE THE BUYER IS. The country (and Ukraine's region) src/buyer-location.js
// reads from the CDN's own headers, only on a request proven to come through
// the CDN. With none proven, every model is served. A call this server replays
// to itself (the MCP connector, an async job) names the first caller's place in
// VIA_PLACE_HEADER, read only on a replay proven by this process's own secret
// and removed from every request.
//
// WHAT HAPPENS. Only a request from such a place runs inside a scope here; with
// no scope every function below is a no-op.
//   - A chain with other models, or a call that names none: the company's
//     models are left out and the next one serves (allowedModels, modelHere).
//   - A call only such a model can answer (the buyer named it, or the tool has
//     no other): refused before any payment is taken (modelRefusal, read by the
//     pre-payment check and by preValidateInput on every payment gate). Each
//     tool definition that can need one declares `modelsFor(input)`, the model
//     ids that can answer that input (src/provider-region-tools.js).
//   - The call that reaches either company's model asserts it first
//     (assertModelHere), ahead of the settle point, so a path no check above
//     reads is refused and never charged.
//   - A kept answer one of those models wrote is not handed out there.
//
// PROVIDER_REGIONS=off turns all of it off. Refusals and reroutes are counted
// by country on /__operator/provider-regions.json, in this process only.
import { AsyncLocalStorage } from "node:async_hooks";
import { saleLocationOf } from "./buyer-location.js";
import { PROVIDER_REGION_LISTS, PLACE_CODES } from "./provider-region-lists.js";
import { NOT_CHARGED, notChargedHere } from "./not-charged.js";
import { responseOnce } from "./response-events.js";

export const providerRegionsEnabled = (env = process.env) => String(env.PROVIDER_REGIONS ?? "").trim().toLowerCase() !== "off";

/** Company -> the countries it does not serve. */
const UNSERVED = Object.fromEntries(Object.entries(PROVIDER_REGION_LISTS).map(([company, l]) => {
  const served = new Set(l.supported);
  for (const [country, parts] of Object.entries(l.partOf)) if (served.has(country)) for (const p of parts) served.add(p);
  return [company, new Set(PLACE_CODES.filter((c) => !served.has(c)))];
}));

/** The companies that do not serve a place ("CN", or "UA-65" for a region). */
export function companiesNotServing(place) {
  const p = String(place || "").toUpperCase();
  const country = p.slice(0, 2);
  return Object.keys(UNSERVED).filter((c) => UNSERVED[c].has(country) || PROVIDER_REGION_LISTS[c].exceptRegions.includes(p));
}

// Bare ids as each company writes them, and the aggregator's "company/id".
const OPENAI_ID = /^(?:openai\/|gpt-|chatgpt-|o\d(?:-|$)|text-embedding-|omni-moderation|whisper-|dall-e-)/;
const ANTHROPIC_ID = /^(?:anthropic\/|claude-)/;
/** "openai", "anthropic", or null for any other company's model. */
export function companyOfModel(id) {
  const m = String(id || "").trim().toLowerCase();
  return OPENAI_ID.test(m) ? "openai" : ANTHROPIC_ID.test(m) ? "anthropic" : null;
}

const scope = new AsyncLocalStorage();
/** The companies whose models this call may not use: [] almost everywhere. */
export const companiesBlockedHere = () => scope.getStore()?.blocked || [];
export const modelBlockedHere = (id) => companiesBlockedHere().includes(companyOfModel(id));
/** Run `fn` with no place: work already sold (a paid card report, a monitor). */
export const outsideProviderRegions = (fn) => scope.run(null, fn);

const MAX_PLACES = 300;
const counts = { refused: new Map(), rerouted: new Map() };
function count(kind, place, company) {
  const key = `${place} ${company}`;
  const m = counts[kind];
  if (m.has(key) || m.size < MAX_PLACES) m.set(key, (m.get(key) || 0) + 1);
}
const mark = (kind, id) => { const s = scope.getStore(); if (s) s[kind] = companyOfModel(id); };

/** `list` without the models this buyer's place is not served, in order. A
 *  list of nothing else is returned as it is: the call that reaches it refuses. */
export function allowedModels(list, idOf = (x) => x) {
  if (!companiesBlockedHere().length) return list;
  const kept = list.filter((x) => !modelBlockedHere(idOf(x)));
  if (!kept.length) return list;
  if (modelBlockedHere(idOf(list[0]))) mark("rerouted", idOf(list[0]));
  return kept;
}
/** The first of `ids` (the model a kit would pick, then its stand-ins) served here. */
export const modelHere = (...ids) => allowedModels(ids.filter(Boolean))[0];

/** The refusal's sentence. `notCharged` is the charge sentence that is true
 *  where it is printed; `instead` says what does work. */
function refusalText(company, notCharged, instead) {
  return `${PROVIDER_REGION_LISTS[company].name} does not serve its models in your location, so this call was not run.${notCharged}${instead ? ` ${instead}` : ""}`;
}
/** Throws a 403 when `id` is not served in this buyer's place. Called before
 *  the settle point, ahead of every upstream call that can reach one. */
export function assertModelHere(id) {
  if (!modelBlockedHere(id)) return;
  mark("refused", id);
  throw Object.assign(new Error(refusalText(companyOfModel(id), notChargedHere(), "")), { statusCode: 403, providerRegion: true });
}

/** The refusal of a call on `def` with this input, before payment, or null:
 *  { status: 403, message, company }. `instead: false` leaves out what works
 *  (a marketplace copy names no other surface of this server). `taken`: this
 *  payment was already taken, so the refusal makes no charge claim. */
export function modelRefusal(def, input, { instead = true, taken = false } = {}) {
  if (!companiesBlockedHere().length || typeof def?.modelsFor !== "function") return null;
  let models = null;
  try { models = def.modelsFor(input || {}); } catch { return null; } // an input the tool refuses itself
  if (!Array.isArray(models) || !models.length || !models.every(modelBlockedHere)) return null;
  mark("refused", models[0]);
  const company = companyOfModel(models[0]);
  const other = instead ? (typeof def.modelInstead === "function" ? def.modelInstead(input || {}) : def.modelInstead) : null;
  return { status: 403, company, taken, message: refusalText(company, taken ? "" : ` ${NOT_CHARGED}`, other) };
}

/** A refusal as the route's own wire words an error. */
export function refusalBody(path, slug, { status, message, company, taken = false }) {
  const p = String(path || "");
  const error = !p.startsWith("/v1/") ? { error: message }
    : p.endsWith("/messages") ? { type: "error", error: { type: "permission_error", message } }
      : p.endsWith("/gemini") ? { error: { code: status, message, status: "PERMISSION_DENIED" } }
        : { error: { message, type: "permission_error", code: "provider_region", param: null } };
  return { ...error, ...(slug ? { tool: slug } : {}), errorCode: "invalid_input", reason: "provider_region", provider: company, ...(taken ? {} : { charged: false }) };
}

/** A kept answer of `def`: true when the model it says wrote it is not served
 *  here. Read only for a model-backed tool, in the fields our own kits write;
 *  a routed call's answer is the tool's it ran, or an outside seller's. */
export function answerBlockedHere(def, body) {
  if (!companiesBlockedHere().length || def?.modelBacked !== true || /^(?:route|decide)-execute/.test(String(def.slug))) return false;
  const by = [body?.model, body?.modelVersion, body?.translationModel, body?.meta?.synthesis_model, body?.agent402_router?.served].find((m) => typeof m === "string" && modelBlockedHere(m));
  if (by) mark("refused", by);
  return Boolean(by);
}
export const KEPT_ANSWER_REFUSAL = Object.freeze({
  error: "provider_region",
  hint: "The company whose model wrote this stored answer does not serve its models in your location, so it is not handed out there. No new payment was taken.",
});

// ---- the place, on every request ---------------------------------------------
export const VIA_PLACE_HEADER = "x-agent402-via-place";
const PLACE_RE = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;
/** The headers a replay of the current request to ourselves adds (none almost everywhere). */
export function viaPlaceHeaders() {
  const s = scope.getStore();
  return s ? { [VIA_PLACE_HEADER]: s.place } : {};
}

/** Mount after the CDN resolver (it sets req.viaCdn) and before the body
 *  parsers, the job runner and every payment gate. `isReplay(req)`: our own
 *  replay, proven by this process's secret (src/own-replay.js). */
export function providerRegionsMiddleware({ isReplay, env = process.env }) {
  const on = providerRegionsEnabled(env);
  return function providerRegions(req, res, next) {
    const via = req.headers[VIA_PLACE_HEADER];
    if (via !== undefined) delete req.headers[VIA_PLACE_HEADER];
    if (!on) return next();
    let place = null;
    if (via !== undefined && isReplay(req)) place = typeof via === "string" && PLACE_RE.test(via) ? via : null;
    else { const at = saleLocationOf(req); place = at.buyerRegion || at.buyerCountry; }
    const blocked = place ? companiesNotServing(place) : [];
    if (!blocked.length) return next();
    const s = { place, blocked, refused: null, rerouted: null };
    const country = place.slice(0, 2);
    responseOnce(res, "finish", () => {
      if (s.refused && res.statusCode >= 400) count("refused", country, s.refused);
      else if (s.rerouted && res.statusCode === 200) count("rerouted", country, s.rerouted);
    });
    return scope.run(s, next);
  };
}

/** Answers a call that only an unserved model can answer, before any payment.
 *  `defOf(req)` the catalog definition, `inputOf(req, def)` the handler's
 *  input, `skip(req)` true for a payment already final before the request (its
 *  own gate reads the same refusal and says what happened to it), `takenOf(req)`
 *  whether this payment was already taken for an earlier run (its debt is left
 *  as it is). A probe that sends no input is left to the paywall. */
export function providerRegionGate({ defOf, inputOf, skip = () => false, takenOf = async () => false, record = () => {} }) {
  return async function providerRegionRefusal(req, res, next) {
    if (!companiesBlockedHere().length || skip(req)) return next();
    const def = defOf(req);
    if (!def) return next();
    let input;
    try { input = inputOf(req, def); } catch { return next(); }
    if (!Buffer.isBuffer(req.body) && !Object.keys(input || {}).length) return next();
    if (!modelRefusal(def, input)) return next();
    let taken = true; // unread: no claim is made
    try { taken = await takenOf(req); } catch { taken = true; }
    const refusal = modelRefusal(def, input, { taken });
    record(req, def.slug, refusal.status, refusal.message);
    res.set("Cache-Control", "no-store");
    return res.status(refusal.status).json(refusalBody(req.path, def.slug, refusal));
  };
}

/** The operator view: this process's counts, by country and company. */
export function providerRegionsReport(env = process.env) {
  const rows = (m) => [...m].map(([k, calls]) => { const [country, company] = k.split(" "); return { country, company, calls }; }).sort((a, b) => b.calls - a.calls);
  return {
    enabled: providerRegionsEnabled(env),
    lists: Object.fromEntries(Object.entries(PROVIDER_REGION_LISTS).map(([c, l]) => [c, { url: l.url, readAt: l.readAt, notServed: [...UNSERVED[c]] }])),
    refused: rows(counts.refused), rerouted: rows(counts.rerouted),
  };
}
/** Tests: run `fn` as a request from `place`. */
export function __asPlaceForTest(place, fn) { return scope.run({ place, blocked: companiesNotServing(place), refused: null, rerouted: null }, fn); }
