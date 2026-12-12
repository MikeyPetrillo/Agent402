// Per-call eligibility check for the direct upstream
// (src/gateway-direct-upstream.js): a call goes there ONLY when it passes a
// comparison of the listed prices of both routes for that call, against a
// private threshold. Everything here fails closed: a doubt of any kind sends
// the call to OpenRouter.
//
// Three parts:
//   1. A price book, refreshed in the background (never on a request): the
//      direct upstream's public model listing (`<DIRECT_UPSTREAM_URL>/models`,
//      no key) and OpenRouter's endpoint list for each mapped OpenRouter id.
//      Priority-tier endpoints ("*/fast", "*/ultrafast", "*/priority") are not
//      routable for a default call, the same rule the live-catalog guard
//      applies (scripts/test-gateway-model-ids.js imports PRIORITY_ENDPOINT_TAG
//      from here), and at call time an endpoint above the call's own
//      provider.max_price is dropped too.
//   2. A per-call comparison: input tokens (the kit's own estimate) at each
//      route's prompt price plus the clamped max_tokens at its completion
//      price, direct against the lowest routable OpenRouter endpoint, with the
//      threshold (below) applied; a call that does not pass stays on OpenRouter.
//   3. A measure: each served answer's reported cost is scored
//      against what that same route's listed prices (the book at the time)
//      charge for the same prompt and completion tokens, a realized-to-listed
//      ratio per route per model. A side holding the minimum sample scales
//      its listed per-call figure by its own ratio before the comparison above,
//      so unlike traffic (direct serves text-only calls, OpenRouter also the
//      model's tool calls) is never compared as is. Once a side holds its
//      sample the scaled comparison decides both ways: it keeps a call on
//      OpenRouter that the listing would send direct, and sends direct a call
//      the listing would keep (OpenRouter's answers bill above its lowest
//      listed endpoint when another endpoint serves them). A call the listing
//      passes and the scaled comparison keeps on OpenRouter still goes direct
//      on a small probe share, so the direct ratio keeps getting samples and
//      the model can come back.
//
// Fail closed (the call goes to OpenRouter): no book yet, a book older than
// three refresh intervals, a model missing from the direct listing, a prompt
// or completion price that is unparsable, zero or negative, a non-zero
// per-request fee (the comparison does not price it), no routable OpenRouter
// endpoint, an input or output estimate that is not a positive number.
//
// A refresh with a failed read is retried after 1, 2 and then 5 minutes
// (PRICE_RETRY_BACKOFF_MS), then the hourly interval resumes; until a
// refresh reads everything once, or the retries are spent, the word stays
// starting, so one failed read at boot does not page.
//
// Env (all optional; the check is active whenever the direct upstream is configured):
//   DIRECT_UPSTREAM_PRICE_REFRESH_MS   refresh interval (default one hour).
//   DIRECT_UPSTREAM_PRICE_TIMEOUT_MS   bound on each listing read (default 15 s).
//   DIRECT_UPSTREAM_PRICE_MAX_BYTES    bound on each listing body (default 4 MB).
//   DIRECT_UPSTREAM_MIN_SAVING_PCT     the threshold, 0 to below 100. Unset: the private
//                                      cost table's vendor.direct.minSaving (a fraction);
//                                      neither: 0.
//   DIRECT_UPSTREAM_MEASURE_WINDOW     answers kept per model per route (default 200).
//   DIRECT_UPSTREAM_MEASURE_MIN        sample a side needs before its ratio applies (default 30).
//   DIRECT_UPSTREAM_MEASURE_PROBE_PCT  percent of calls the measure keeps on OpenRouter that
//                                      go direct anyway, to keep sampling it (default 2, 0-100).
//   DIRECT_UPSTREAM_OR_MODELS_URL      OpenRouter's models base, for a test stub.
//
// The public word (/api/gateway-status directUpstream.status) is off,
// starting, ok or degraded. It reads degraded only when something is wrong:
// the book cannot be read (book_unreadable) or the breaker is open
// (breaker_open). A model the check keeps on OpenRouter (listed_prices,
// measured_cost) is routing working as designed: the word stays ok and the
// code is on the operator read only. Logs carry the word and the code, never
// a price, an estimate or a figure; the figures are on
// /__operator/direct-upstream.json only.

import { minOf } from "./spread-safe.js";
import { directUpstreamConfig, directBreakerState } from "./gateway-direct-upstream.js";
import { OPENROUTER_ATTRIBUTION } from "./openrouter-attribution.js";
import { vendorRate } from "./upstream-costs.js";
import { readBytesCapped, declaredLength, discardBody } from "./capped-body.js";

/** Endpoint tags of the priority service tier: never routed for a default call. */
export const PRIORITY_ENDPOINT_TAG = /\/(fast|ultrafast|priority)$/;
const OR_MODELS_URL = () => String(process.env.DIRECT_UPSTREAM_OR_MODELS_URL || "https://openrouter.ai/api/v1/models").replace(/\/+$/, "");
const intEnv = (name, dflt, min = 1) => {
  const n = parseInt(String(process.env[name] ?? "").trim(), 10);
  return Number.isFinite(n) && n >= min ? n : dflt;
};
export const priceRefreshMs = () => intEnv("DIRECT_UPSTREAM_PRICE_REFRESH_MS", 60 * 60_000, 1000);
const priceTimeoutMs = () => intEnv("DIRECT_UPSTREAM_PRICE_TIMEOUT_MS", 15_000, 100);
const priceMaxBytes = () => intEnv("DIRECT_UPSTREAM_PRICE_MAX_BYTES", 4 * 1024 * 1024, 1024);
/** Waits before retrying a refresh with a failed read, by consecutive failed refreshes. */
export const PRICE_RETRY_BACKOFF_MS = Object.freeze([60_000, 120_000, 300_000]);
/** The wait before the next retry after `failStreak` failed refreshes, or null (none left). */
export function priceRetryDelayMs(failStreak) {
  return Number.isInteger(failStreak) && failStreak >= 1 && failStreak <= PRICE_RETRY_BACKOFF_MS.length ? PRICE_RETRY_BACKOFF_MS[failStreak - 1] : null;
}
const measureWindow = () => intEnv("DIRECT_UPSTREAM_MEASURE_WINDOW", 200);
const measureMin = () => intEnv("DIRECT_UPSTREAM_MEASURE_MIN", 30);
const probePct = () => { const n = intEnv("DIRECT_UPSTREAM_MEASURE_PROBE_PCT", 2, 0); return n <= 100 ? n : 2; };
const staleAfterMs = () => 3 * priceRefreshMs();

function parsePct(raw) {
  const s = String(raw ?? "").trim();
  if (!/^\d{1,2}(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return n >= 0 && n < 100 ? n / 100 : null;
}
/** The comparison's threshold as a fraction: env, else the private table,
 *  else 0. */
export function minSavingFraction(env = process.env) {
  const fromEnv = parsePct(env.DIRECT_UPSTREAM_MIN_SAVING_PCT);
  if (fromEnv !== null) return fromEnv;
  const t = vendorRate("direct", "minSaving");
  return typeof t === "number" && Number.isFinite(t) && t >= 0 && t < 1 ? t : 0;
}
/** Boot warnings (names only, never values). */
export function directPriceBookBootWarnings(env = process.env) {
  const raw = env.DIRECT_UPSTREAM_MIN_SAVING_PCT;
  if (raw !== undefined && String(raw).trim() !== "" && parsePct(raw) === null) return ["WARNING: DIRECT_UPSTREAM_MIN_SAVING_PCT is not a number from 0 to below 100; ignored (the cost table's value, else none, applies)"];
  return [];
}

// ---- parsing ---------------------------------------------------------------
const num = (v) => (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) ? Number(v) : NaN;
/** A direct listing's pricing object as USD per 1M tokens, or { reason }. */
export function parseDirectPricing(pr) {
  if (!pr || typeof pr !== "object") return { reason: "bad_price" };
  const p = num(pr.prompt), c = num(pr.completion);
  if (!Number.isFinite(p) || !Number.isFinite(c) || p <= 0 || c <= 0) return { reason: "bad_price" };
  const req = pr.request === undefined || pr.request === null || pr.request === "" ? 0 : num(pr.request);
  if (!Number.isFinite(req) || req < 0) return { reason: "bad_price" };
  if (req > 0) return { reason: "request_fee" };
  return { prompt: p * 1e6, completion: c * 1e6 };
}
/** OpenRouter's endpoint list as routable { tag, prompt, completion } (USD per
 *  1M tokens), priority-tier endpoints and unparsable prices dropped; null
 *  when the body is not an endpoint list. */
export function parseOrEndpoints(j) {
  const eps = j?.data?.endpoints;
  if (!Array.isArray(eps)) return null;
  const out = [];
  for (const e of eps) {
    const tag = String(e?.tag || "");
    if (PRIORITY_ENDPOINT_TAG.test(tag)) continue;
    const p = num(e?.pricing?.prompt), c = num(e?.pricing?.completion);
    if (!Number.isFinite(p) || !Number.isFinite(c) || p < 0 || c < 0) continue;
    out.push({ tag, prompt: p * 1e6, completion: c * 1e6 });
  }
  return out;
}

// ---- the book --------------------------------------------------------------
// direct: { at, prices: Map<orId, {prompt, completion} | {reason}> } from the
// last successful listing read; or: Map<orId, { at, endpoints }> per model.
// refreshes: runs finished; okRuns: runs whose every read succeeded;
// failStreak: consecutive runs with a failed read.
const blankBook = () => ({ direct: null, or: new Map(), refreshes: 0, okRuns: 0, failStreak: 0 });
let book = blankBook();
let inflight = null;
let lastLoggedWord = null;
let nowFn = Date.now;
let rng = Math.random;
export function _setPriceBookNowForTest(fn) { nowFn = typeof fn === "function" ? fn : Date.now; }
export function _resetDirectPriceBookForTest() { book = blankBook(); measures = new Map(); lastLoggedWord = null; nowFn = Date.now; rng = Math.random; }
/** Test seam: seed the book as if a refresh read these (USD per 1M tokens):
 *  { [orId]: { direct: {prompt, completion} | {reason}, endpoints: [{prompt, completion, tag?}] } }. */
export function _seedDirectPriceBookForTest(entries, at = nowFn()) {
  const prices = new Map();
  for (const [id, e] of Object.entries(entries || {})) {
    prices.set(id.toLowerCase(), e.direct);
    book.or.set(id.toLowerCase(), { at, endpoints: (e.endpoints || []).map((x) => ({ tag: x.tag || "", prompt: x.prompt, completion: x.completion })) });
  }
  book.direct = { at, prices };
  book.refreshes++;
  book.okRuns++;
  book.failStreak = 0;
}

/** A listing body as JSON, read under the byte cap (a larger body is a failed read). */
async function readJson(url, fetchImpl, extraHeaders = {}) {
  const res = await fetchImpl(url, { headers: { ...extraHeaders, Accept: "application/json" }, signal: AbortSignal.timeout(priceTimeoutMs()) });
  if (!res.ok) { discardBody(res); throw new Error("http"); }
  const cap = priceMaxBytes();
  const declared = declaredLength(res);
  if (declared !== null && declared > cap) { discardBody(res); throw new Error("too_large"); }
  const { bytes, truncated } = await readBytesCapped(res, cap);
  if (truncated) throw new Error("too_large");
  return JSON.parse(bytes.toString("utf8"));
}

/** One refresh of the book: the direct listing once, then each mapped model's
 *  OpenRouter endpoints. A read that fails keeps the previous entry (which
 *  goes stale after three intervals). Concurrent callers share one run. */
// The catalog read carries the app attribution every OpenRouter request sends.
const orHeaders = { headers: { ...OPENROUTER_ATTRIBUTION } }.headers;

export function refreshDirectPriceBook({ fetchImpl } = {}) {
  const cfg = directUpstreamConfig();
  if (!cfg) return Promise.resolve("off");
  if (inflight) return inflight;
  const f = fetchImpl || globalThis.fetch;
  inflight = (async () => {
    let allRead = true;
    try {
      const j = await readJson(cfg.modelsUrl, f);
      if (!Array.isArray(j?.data) || !j.data.length) throw new Error("shape");
      const byId = new Map(j.data.filter((m) => m && typeof m.id === "string").map((m) => [m.id, m]));
      const prices = new Map();
      for (const [orId, upId] of cfg.models) {
        const m = byId.get(upId);
        prices.set(orId, m ? parseDirectPricing(m.pricing) : { reason: "unlisted" });
      }
      book.direct = { at: nowFn(), prices };
    } catch { allRead = false; /* keep the previous read */ }
    for (const orId of cfg.models.keys()) {
      try {
        const eps = parseOrEndpoints(await readJson(`${OR_MODELS_URL()}/${orId}/endpoints`, f, orHeaders));
        if (eps) book.or.set(orId, { at: nowFn(), endpoints: eps });
        else allRead = false;
      } catch { allRead = false; /* keep the previous read */ }
    }
    book.refreshes++;
    if (allRead) { book.okRuns++; book.failStreak = 0; } else book.failStreak++;
    const { word, reason } = directUpstreamState();
    const said = reason ? `${word} (${reason})` : word;
    if (said !== lastLoggedWord) {
      lastLoggedWord = said;
      console.log(`[direct-upstream] price book: ${said}`);
    }
    return word;
  })().finally(() => { inflight = null; });
  return inflight;
}

let timer = null;
/** Start the background refresh (one per process): now, then every interval. */
export function startDirectPriceBook() {
  if (timer) return;
  // A run with a failed read schedules its own retry (1, 2, 5 minutes); the
  // interval keeps the hourly cadence either way, and concurrent runs share one.
  const tick = () => {
    refreshDirectPriceBook().then(() => {
      const wait = priceRetryDelayMs(book.failStreak);
      if (wait) setTimeout(tick, wait).unref?.();
    }).catch(() => {});
  };
  setTimeout(tick, 0).unref?.();
  timer = setInterval(tick, priceRefreshMs());
  timer.unref?.();
}

// ---- the static verdict per model ---------------------------------------------
const fresh = (at) => Number.isFinite(at) && nowFn() - at <= staleAfterMs();
/** The book's reading for one model: { direct, endpoints } or { reason } with
 *  reason one of unread, stale, unlisted, bad_price, request_fee, no_endpoint. */
function bookEntry(orId) {
  const id = String(orId || "").toLowerCase();
  const d = book.direct;
  const o = book.or.get(id);
  if (!d || !d.prices.has(id) || !o) return { reason: "unread" };
  if (!fresh(d.at) || !fresh(o.at)) return { reason: "stale" };
  const direct = d.prices.get(id);
  if (!direct || direct.reason) return { reason: direct?.reason || "bad_price" };
  if (!o.endpoints.length) return { reason: "no_endpoint" };
  return { direct, endpoints: o.endpoints };
}

const callCost = (row, inTok, outTok) => inTok * row.prompt + outTok * row.completion;
/** Listed comparison for one call shape: true when direct's per-call figure
 *  passes the threshold against the lowest of `endpoints`. */
export function listedCheaper(direct, endpoints, inTok, outTok, saving = minSavingFraction()) {
  if (!direct || !Array.isArray(endpoints) || !endpoints.length) return false;
  const or = minOf(endpoints.map((e) => callCost(e, inTok, outTok)));
  const d = callCost(direct, inTok, outTok);
  return Number.isFinite(or) && Number.isFinite(d) && d < or * (1 - saving);
}
/** Input-to-output shapes the model-level verdict (and the drift guard) reads. */
export const REFERENCE_SHAPES = Object.freeze([[4, 1], [1, 1], [1, 4]]);
/** A model whose listed prices pass the comparison at none of the reference shapes. */
export function listedNotCheaperAnywhere(direct, endpoints, saving = minSavingFraction()) {
  return !REFERENCE_SHAPES.some(([i, o]) => listedCheaper(direct, endpoints, i, o, saving));
}

// ---- measured backstop -----------------------------------------------------------
// orId -> { direct: [{usd, listed}], openrouter: [...] }: each answer's reported
// cost beside what its own upstream's listed prices charge for the same tokens.
let measures = new Map();
/** The listed per-call cost on one side at these token counts, from the book
 *  (OpenRouter: its cheapest routable endpoint), or null when unread. */
function listedCostFor(orId, upstream, inTok, outTok) {
  const e = bookEntry(orId);
  if (e.reason) return null;
  if (upstream === "direct") return callCost(e.direct, inTok, outTok);
  return minOf(e.endpoints.map((x) => callCost(x, inTok, outTok)));
}
/** Record one served answer's reported cost for a mapped model. */
export function noteDirectMeasure(orId, upstream, usage, usd) {
  const cfg = directUpstreamConfig();
  const id = String(orId || "").toLowerCase();
  if (!cfg || !cfg.models.has(id)) return;
  const inTok = Number(usage?.prompt_tokens || 0), outTok = Number(usage?.completion_tokens || 0);
  if (!(typeof usd === "number" && Number.isFinite(usd) && usd >= 0) || !(Number.isFinite(inTok) && Number.isFinite(outTok) && inTok >= 0 && outTok >= 0 && inTok + outTok > 0)) return;
  const side = upstream === "direct" ? "direct" : "openrouter";
  const listed = listedCostFor(id, side, inTok, outTok) / 1e6; // USD: book prices are per 1M tokens
  if (!(Number.isFinite(listed) && listed > 0)) return;
  let m = measures.get(id);
  if (!m) measures.set(id, (m = { direct: [], openrouter: [] }));
  const list = m[side];
  list.push({ usd, listed });
  const keep = measureWindow();
  if (list.length > keep) list.splice(0, list.length - keep);
}
const ratioOf = (list) => {
  const l = list.reduce((a, x) => a + x.listed, 0);
  return l > 0 ? list.reduce((a, x) => a + x.usd, 0) / l : null;
};
/** Per side, the realized-to-listed ratio once it holds the minimum sample
 *  (else null, and the listed price stands as is). */
function measured(orId) {
  const m = measures.get(String(orId || "").toLowerCase()) || { direct: [], openrouter: [] };
  const min = measureMin();
  const ratio = {
    direct: m.direct.length >= min ? ratioOf(m.direct) : null,
    openrouter: m.openrouter.length >= min ? ratioOf(m.openrouter) : null,
  };
  return { samples: { direct: m.direct.length, openrouter: m.openrouter.length }, ratio, scales: ratio.direct !== null || ratio.openrouter !== null };
}
const scaled = (row, r) => (r === null ? row : { prompt: row.prompt * r, completion: row.completion * r });
/** The listed rows scaled by each side's measured ratio. */
function scaledRows(orId, direct, endpoints) {
  const { ratio } = measured(orId);
  return { direct: scaled(direct, ratio.direct), endpoints: endpoints.map((e) => scaled(e, ratio.openrouter)) };
}
/** True when the measure keeps this model on OpenRouter at every reference shape. */
function measureBlocks(orId, direct, endpoints) {
  if (!measured(orId).scales) return false;
  const s = scaledRows(orId, direct, endpoints);
  return listedNotCheaperAnywhere(s.direct, s.endpoints);
}

// ---- per call ---------------------------------------------------------------
/** The decision before a direct attempt. `go` true only when every check
 *  passes; `skip` is the bucket recorded on the operator stats otherwise. */
export function directPriceDecision(orId, { inputTokens, outputTokens, maxPrice } = {}) {
  const e = bookEntry(orId);
  if (e.reason) return { go: false, skip: e.reason === "unread" || e.reason === "stale" ? "price_unreadable" : `price_${e.reason}` };
  if (!(Number.isFinite(inputTokens) && inputTokens > 0) || !(Number.isFinite(outputTokens) && outputTokens > 0)) return { go: false, skip: "price_estimate" };
  const cap = maxPrice && typeof maxPrice === "object" ? maxPrice : null;
  const routable = cap ? e.endpoints.filter((x) => !(x.prompt > Number(cap.prompt) + 1e-9) && !(x.completion > Number(cap.completion) + 1e-9)) : e.endpoints;
  if (!routable.length) return { go: false, skip: "price_no_endpoint" };
  const listedPass = listedCheaper(e.direct, routable, inputTokens, outputTokens);
  // No side holds its sample: the listed prices decide.
  if (!measured(orId).scales) return listedPass ? { go: true } : { go: false, skip: "price_guard" };
  // A side holds its sample: the comparison is made on what each route bills
  // (its listed row scaled by its own ratio), and that decides both ways. A
  // call the listing alone would keep on OpenRouter goes direct when the
  // bills say direct passes the threshold (counted measure_admit_sent).
  const sc = scaledRows(orId, e.direct, routable);
  if (listedCheaper(sc.direct, sc.endpoints, inputTokens, outputTokens)) return listedPass ? { go: true } : { go: true, admitted: true };
  // Neither the listing nor the bills pass: nothing to sample.
  if (!listedPass) return { go: false, skip: "price_guard" };
  // The probe share keeps direct sampled while the measure holds it off.
  if (rng() * 100 < probePct()) return { go: true, probe: true };
  return { go: false, skip: "measured_guard" };
}

// ---- state word and operator view ----------------------------------------------
/** One model's state: ok, listed_prices (kept on OpenRouter by its listed
 *  prices, or the listing marks it unservable) or book_unreadable. */
function modelState(orId) {
  const e = bookEntry(orId);
  if (e.reason === "unread" || e.reason === "stale") return "book_unreadable";
  if (e.reason) return "listed_prices";
  // With a sampled side the bills decide (directPriceDecision), so a model
  // the listing alone would hold reads ok while the bills pass somewhere.
  if (measured(orId).scales) {
    if (!measureBlocks(orId, e.direct, e.endpoints)) return "ok";
    return listedNotCheaperAnywhere(e.direct, e.endpoints) ? "listed_prices" : "measured_cost";
  }
  if (listedNotCheaperAnywhere(e.direct, e.endpoints)) return "listed_prices";
  return "ok";
}
/** Reason codes that read degraded: something is wrong. */
export const DEGRADED_REASONS = Object.freeze(["breaker_open", "book_unreadable"]);
/** Reason codes of correct routing (a model kept on OpenRouter): the word stays ok. */
export const ROUTING_REASONS = Object.freeze(["listed_prices", "measured_cost"]);
/** The word and the reason code: off (unconfigured), starting (no refresh has
 *  read everything yet and retries are left), degraded (breaker_open or
 *  book_unreadable), ok (with listed_prices or measured_cost as the reason
 *  while a model is kept on OpenRouter, else no reason). */
export function directUpstreamState() {
  const cfg = directUpstreamConfig();
  if (!cfg) return { word: "off", reason: null };
  if (directBreakerState().open) return { word: "degraded", reason: "breaker_open" };
  if (!book.okRuns && (!book.refreshes || priceRetryDelayMs(book.failStreak) !== null)) return { word: "starting", reason: null };
  const states = [...cfg.models.keys()].map(modelState);
  if (states.includes("book_unreadable")) return { word: "degraded", reason: "book_unreadable" };
  for (const r of ROUTING_REASONS) if (states.includes(r)) return { word: "ok", reason: r };
  return { word: "ok", reason: null };
}
/** The public word: off, starting, ok or degraded. */
export function directUpstreamWord() { return directUpstreamState().word; }
/** /api/gateway-status directUpstream: the word publicly; the reason code too
 *  on the operator read, whenever there is one. */
export function directUpstreamStatus({ full = false } = {}) {
  const { word, reason } = directUpstreamState();
  return full && reason ? { status: word, reason } : { status: word };
}
/** Operator-only detail: per model the state, the listed prices read, the
 *  cheapest routable endpoint per unit, ages and the measure. */
export function directPriceBookReport() {
  const cfg = directUpstreamConfig();
  const now = nowFn();
  const models = {};
  for (const orId of cfg ? cfg.models.keys() : []) {
    const d = book.direct?.prices.get(orId);
    const o = book.or.get(orId);
    const m = measured(orId);
    const e = bookEntry(orId);
    models[orId] = {
      state: modelState(orId),
      direct: d ? (d.reason ? { reason: d.reason } : { ...d }) : null,
      openrouter: o ? { endpoints: o.endpoints.length, cheapestPrompt: o.endpoints.length ? minOf(o.endpoints.map((x) => x.prompt)) : null, cheapestCompletion: o.endpoints.length ? minOf(o.endpoints.map((x) => x.completion)) : null, ageMs: now - o.at } : null,
      listedAgeMs: book.direct ? now - book.direct.at : null,
      measured: { ratio: m.ratio, samples: m.samples, minSample: measureMin(), probePct: probePct(), blocked: e.reason ? false : measureBlocks(orId, e.direct, e.endpoints) },
    };
  }
  const st = directUpstreamState();
  return { word: st.word, reason: st.reason, unit: "USD per 1M tokens (listed); measured is reported cost over listed cost for the same tokens", refreshMs: priceRefreshMs(), staleAfterMs: staleAfterMs(), retryBackoffMs: PRICE_RETRY_BACKOFF_MS, refreshes: book.refreshes, okRefreshes: book.okRuns, failStreak: book.failStreak, minSaving: minSavingFraction(), breaker: directBreakerState(), models };
}
