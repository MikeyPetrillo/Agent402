// Upstream rates are private. They are read at boot from UPSTREAM_COSTS_JSON
// (raw JSON or base64; a Railway variable in production, an Actions secret in
// CI) or from the file named by UPSTREAM_COSTS_FILE, and are never committed.
//
// Shape:
//   { models: [[prefix, { prompt, completion, tiers? }], ...],   USD per 1M tokens, longest prefix wins
//       tiers (optional): [{ aboveTokens, prompt, completion }, ...], the long-context
//       prices a model bills once a prompt reaches aboveTokens prompt tokens
//       (inclusive, the upstream's min_prompt_tokens). Strictly ascending by
//       aboveTokens, every rate positive and never below the base row or the
//       tier before it; a row whose tiers break any of that is dropped (a gap),
//       because keeping its base rate would underprice a long prompt.
//     speech: { modelId: usdPerChar },                       the speech wire models and the direct speech fallbacks
//     fees: { webSearchPerUse, groundedPerCall, rerankPerUnit, settlementPerCall },   settlementPerCall: one successful facilitator settlement, read by the margin test
//     embeddings: { model: usdPer1MInputTokens },
//     openai: { model: { prompt, cached, completion } },     USD per 1M tokens; the image model's completion rate is per image token
//     sttPerMinute: { model: usdPerMinute },
//     media: { model: { worstCaseUsd, listedMaxUsd } },       a video option row is { perSecondUsd } and a picture input row { perImageUsd }
//     meter: { markup },
//     vendor: { x: { postRead, userRead },
//               decisions: { luna, decisionOne, decisionOneSuccessor, gemini, jev, jevLongContext, maxShare }, luna, decisionOne, decisionOneSuccessor, gemini, jev, jevLongContext (Jev with its long-context header): USD per 1M input tokens; maxShare: largest share of the price a call may cost
//               cdp: { sqlQuery },                                    USD per query sent to the SQL query service
//               search: { webRequest, answersRequest, answersPerMTokens },  USD per web search request, USD per answer
//                                                                     request, USD per 1M answer tokens (input and output)
//               google: { gemini4CacheWriteFactor },                  multiple of base input a Gemini 4 cache write
//                                                                     bills from 2027-01-12 (llm-gateway-kit.js cacheWriteFactor)
//               direct: { minSaving? } } }                            optional: the price-guard margin, a fraction from 0
//                                                                     to below 1, that the direct pricebook's per-call
//                                                                     comparison applies (src/gateway-direct-pricebook.js;
//                                                                     unset reads 0)
//
// docs/example-upstream-costs.json shows the format with placeholder numbers.
//
// Without the table every lookup answers null and callers take their safe
// path: flat tiers price at their own max_price bound, the metered tier
// refuses before any charge. A table that loads but lacks a section, or has a
// model row that did not parse, reads "partial" (upstreamCostsGaps) so the
// heartbeat pages. Nothing here logs a value.

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const EMPTY = Object.freeze({ models: [], speech: {}, fees: {}, embeddings: {}, openai: {}, sttPerMinute: {}, media: {}, meter: {}, vendor: {} });
let table = null;
let loaded = false;
let warned = false;
let dropped = [];

// Every key a serving path reads. A missing one makes that path refuse (503),
// and a dropped model row lets a model fall back to a shorter, cheaper prefix,
// so both count as gaps.
const REQUIRED = [
  ["fees", "webSearchPerUse"], ["fees", "groundedPerCall"], ["fees", "rerankPerUnit"], ["meter", "markup"],
  ["vendor", "x", "postRead"], ["vendor", "x", "userRead"],
  ["vendor", "decisions", "luna"], ["vendor", "decisions", "maxShare"],
  ["vendor", "decisions", "decisionOne"], ["vendor", "decisions", "gemini"], ["vendor", "decisions", "jev"],
  // The Decision-1 leg's successor model (src/decision-one.js): sent only
  // while DECISION_ONE_SUCCESSOR is on and this rate is present.
  ["vendor", "decisions", "decisionOneSuccessor"],
  // Jev's long context (POST /v1/judge/long-context, src/tools/judge-kit.js):
  // the route is listed and quoted only while this rate is present.
  ["vendor", "decisions", "jevLongContext"],
  // The direct image models (USD per 1M tokens: prompt for text input,
  // completion for image output), which the spend meter prices from each row.
  ["openai", "gpt-image-2.6-flare"], ["openai", "gpt-image-2.6-sunburst"],
  // The image edit route's only link (llm-images-fast-kit.js).
  ["media", "black-forest-labs/flux-3-image-klein"],
  ["media", "black-forest-labs/flux-3-1-image"],
  // Not listed here on purpose: a `rowGated` image link's row
  // (llm-images-fast-kit.js tierLinks). That row is the link's switch, added
  // after a supervised call has measured the model, so a table without it is
  // complete and the link stays out of the walk.
  // The image-to-video route (llm-images-fast-kit.js ANIMATE_COST_KEY): the
  // video model's 4 s silent 720p clip with a first frame, its own row so
  // either input mode reprices by one table edit.
  ["media", "google/veo-3.1-lite:first-frame"],
  // The lower-priced 480p clip (VIDEOS_CLIP_LITE_COST_KEY): its one model's
  // 480p silent per-second rate, the only row the route reads.
  ["media", "x-ai/grok-imagine-video-1.5-lite:silent-second-480p"],
  // The /api/tts backup that is not a /v1/audio/speech link (tts-kit.js);
  // also a model a buyer can name on /v1/audio/speech (speech-additions.js).
  ["speech", "mistralai/voxtral-mini-tts-3-0"],
  // The named models beside the speech and transcription chains
  // (src/speech-additions.js ADDITION_COST_KEYS): speech in USD per character,
  // transcription in USD per audio minute. A model is served and listed only
  // while NAMED_AUDIO_MODELS names it and its row is present, so a complete
  // table turns nothing on by itself.
  ["speech", "elevenlabs/eleven-v3-conversational"],
  ["sttPerMinute", "mistralai/voxtral-mini-transcribe-3-0"],
  ["sttPerMinute", "mistralai/voxtral-small-transcribe-3-0"],
  ["sttPerMinute", "microsoft/mai-transcribe-2"],
  ["sttPerMinute", "microsoft/mai-transcribe-2.5"],
  ["sttPerMinute", "cohere/transcribe-2"],
  ["sttPerMinute", "cohere/transcribe-2-nano"],
  // The SQL query service, USD per query: every query cdp-kit.js's query run
  // sends for onchain-sql (the buyer's query and its recovery runs, at most
  // SQL_QUERY_BUDGET per call), which the margin test prices against the
  // tool's list price.
  ["vendor", "cdp", "sqlQuery"],
  // The web search plan (src/tools/search.js searchWorstCaseUsd): one web
  // request per search, search-lite and search-news call; an answer is one
  // answer request plus its tokens. The margin test prices each against its
  // list price.
  ["vendor", "search", "webRequest"], ["vendor", "search", "answersRequest"], ["vendor", "search", "answersPerMTokens"],
  // One successful facilitator settlement, USD: the fee a settle costs us past
  // any free allowance. The margin test adds it to the onchain-sql worst case.
  ["fees", "settlementPerCall"],
  // The direct chat upstream's price-guard margin, a fraction from 0 to below 1
  // (src/gateway-direct-pricebook.js minSavingFraction), read on the serving
  // path whenever the direct upstream is configured.
  ["vendor", "direct", "minSaving"],
  // The multiple of base input a Gemini 4 cache write bills from 2027-01-12
  // (llm-gateway-kit.js cacheWriteFactor, GEMINI4_CACHE_WRITE_FROM): the
  // margin clamp and the metered quote price a Gemini 4 call's input at it
  // from that day, and refuse the call (503) while it is missing.
  ["vendor", "google", "gemini4CacheWriteFactor"],
];
const NONEMPTY = ["speech", "embeddings", "openai", "sttPerMinute", "media"];
// Model rows a serving path needs by their own prefix: a model admitted on a
// tier whose price only a broader row (or none) would answer. Without its row
// a flat tier prices it at the tier's max_price bound and the metered tier
// refuses it, so a missing one is a gap.
// gemini-4-argon left this list with its retirement (RETIRING_MODELS in
// llm-gateway-kit.js, 2026-12-15): from that day gemini-4-neon's row prices it.
export const REQUIRED_MODEL_ROWS = ["openai/gpt-6.1-terra", "moonshotai/kimi-k3.1-pro", "google/gemini-3.8-flash", "anthropic/claude-fable-5.2", "openai/gpt-6.2-sol", "openai/gpt-6.2-astra", "google/gemini-4-carbon", "google/gemini-4-hydrogen", "google/gemini-4-neon", "qwen/qwen4-max",
  // The report products' synthesis model (src/report-synth-model.js): the kits
  // write with it only while this exact row is present, and with the prior
  // model otherwise.
  "anthropic/claude-opus-5.5",
  // gemini-3.1-flash-lite's scheduled successor (RETIRING_MODELS in
  // llm-gateway-kit.js), priced by its own row, never the google/ prefix.
  "google/gemini-3.5-flash-lite"];

function parse(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const json = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
  const j = JSON.parse(json);
  if (!j || !Array.isArray(j.models)) throw new Error("models must be an array");
  return j;
}

// A row's long-context tiers, validated, or null when any entry is malformed.
// Each tier needs a positive whole aboveTokens, strictly above the previous
// one, and positive rates at or above both the base row and the tier before
// it: upstream long-context prices only rise with the prompt, and a tier
// cheaper than the one below it would make a longer prompt quote less.
function normalizeTiers(raw, baseP, baseC, pos) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  let prev = { aboveTokens: 0, prompt: baseP, completion: baseC };
  for (const t of raw) {
    const above = t?.aboveTokens, p = pos(t?.prompt), c = pos(t?.completion);
    if (!Number.isSafeInteger(above) || above <= prev.aboveTokens || p == null || c == null) return null;
    if (p < prev.prompt || c < prev.completion) return null;
    prev = Object.freeze({ aboveTokens: above, prompt: p, completion: c });
    out.push(prev);
  }
  return Object.freeze(out);
}

/** The rate a row bills for a prompt of `promptTokens` tokens: the last tier
 *  whose aboveTokens it reaches, else the base row itself (the same object,
 *  so a caller comparing rows by identity sees the row). A missing or
 *  non-finite size reads as the base row. */
export function rowRateAt(row, promptTokens) {
  if (!row || !Array.isArray(row.tiers) || !row.tiers.length) return row;
  const n = Number(promptTokens);
  if (!Number.isFinite(n)) return row;
  let hit = row;
  for (const t of row.tiers) if (n >= t.aboveTokens) hit = t;
  return hit;
}

function normalize(j) {
  // Only a real positive number is a rate. null, "", false and [] coerce to 0
  // under Number(), and a zero rate turns a margin clamp off or prices a fee
  // at nothing, so anything else drops the entry. A dropped fee or vendor rate
  // makes its caller refuse; a dropped model row is recorded as a gap, because
  // the longest-prefix lookup would fall back to a shorter row.
  const pos = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  // A model row may be exactly 0/0 only for a stealth listing that is free.
  const rate = (v, prefix) => (prefix.startsWith("stealth/") && v === 0 ? 0 : pos(v));
  const models = [];
  dropped = [];
  for (const row of j.models || []) {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !row[0]) { dropped.push("(unnamed)"); continue; }
    const prefix = row[0].toLowerCase();
    const p = rate(row[1]?.prompt, prefix), c = rate(row[1]?.completion, prefix);
    if (p == null || c == null) { dropped.push(prefix); continue; }
    if (row[1].tiers === undefined) { models.push([prefix, Object.freeze({ prompt: p, completion: c })]); continue; }
    const tiers = normalizeTiers(row[1].tiers, p, c, pos);
    if (!tiers) { dropped.push(prefix); continue; }
    models.push([prefix, Object.freeze({ prompt: p, completion: c, tiers })]);
  }
  const map = (o, f) => Object.freeze(Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).map(([k, v]) => [k, f(v)]).filter(([, v]) => v != null)));
  return Object.freeze({
    models: Object.freeze(models),
    speech: map(j.speech, pos),
    fees: map(j.fees, pos),
    embeddings: map(j.embeddings, pos),
    openai: map(j.openai, (r) => {
      const p = pos(r?.prompt), c = pos(r?.completion);
      return p == null || c == null ? null : Object.freeze({ prompt: p, cached: pos(r?.cached) ?? p, completion: c });
    }),
    sttPerMinute: map(j.sttPerMinute, pos),
    meter: map(j.meter, pos),
    vendor: map(j.vendor, (v) => map(v, pos)),
    media: map(j.media, (r) => {
      const w = pos(r?.worstCaseUsd), s = pos(r?.perSecondUsd), i = pos(r?.perImageUsd);
      if (w != null) return Object.freeze({ worstCaseUsd: w, listedMaxUsd: pos(r?.listedMaxUsd) });
      // A video model's per-second rate for one option (silent or with sound),
      // or its charge per input picture (llm-images-fast-kit.js videoLinkWorstUsd).
      if (s != null) return Object.freeze({ perSecondUsd: s });
      return i == null ? null : Object.freeze({ perImageUsd: i });
    }),
  });
}

function load() {
  if (table) return table;
  let j = null;
  try {
    if (process.env.UPSTREAM_COSTS_JSON) j = parse(process.env.UPSTREAM_COSTS_JSON);
    else if (process.env.UPSTREAM_COSTS_FILE) j = parse(readFileSync(process.env.UPSTREAM_COSTS_FILE, "utf8"));
  } catch (e) {
    if (!warned) { warned = true; console.warn(`[upstream-costs] unreadable (${String(e?.name || "error")}); running without the private table`); }
    j = null;
  }
  table = j ? normalize(j) : EMPTY;
  loaded = !!j && table.models.length > 0;
  return table;
}

export function upstreamCosts() { return load(); }
/** One vendor rate (`vendor.<vendor>.<key>`), or null without it: the
 *  caller takes its safe path (a refusal, a skipped check), never a guess. */
export function vendorRate(vendor, key) { return load().vendor?.[vendor]?.[key] ?? null; }
/** Row count and a short fingerprint of the parsed table: lets production's
 *  copy be compared with CI's without printing a value. */
export function upstreamCostsSummary() {
  const t = load();
  return { models: t.models.length, fingerprint: loaded ? createHash("sha256").update(JSON.stringify(t)).digest("hex").slice(0, 12) : null };
}
export function upstreamCostsLoaded() { load(); return loaded; }

/** Names (never values) of what a loaded table lacks: required keys, empty
 *  sections, and model rows that did not parse. Empty when complete. */
export function upstreamCostsGaps() {
  const t = load();
  if (!loaded) return [];
  const gaps = [];
  for (const path of REQUIRED) if (path.reduce((o, k) => (o == null ? o : o[k]), t) == null) gaps.push(path.join("."));
  for (const k of NONEMPTY) if (!Object.keys(t[k]).length) gaps.push(k);
  for (const p of REQUIRED_MODEL_ROWS) if (!t.models.some(([prefix]) => prefix === p) && !dropped.includes(p)) gaps.push(`models[${p}]`);
  for (const p of dropped) gaps.push(`models[${p}]`);
  return gaps;
}

/** "ok" | "partial" | "missing": one word for /api/gateway-status. */
export function upstreamCostsStatus() {
  return !upstreamCostsLoaded() ? "missing" : upstreamCostsGaps().length ? "partial" : "ok";
}

/** Tests only: install a table (or null to clear and re-read the environment). */
export function setUpstreamCostsForTest(j) {
  warned = false;
  dropped = [];
  if (j == null) { table = null; loaded = false; return; }
  table = normalize(j);
  loaded = table.models.length > 0;
}
