// Image generation kit - three tiers of x402-paywalled image generation
// on OpenAI's GPT Image models, over OpenRouter or OpenAI directly
// (openai-upstream.js). Quality and size are locked per tier to bound upstream
// cost. Env-gated: no key for either → 503, not boot failure.
//
// Tiers:
//   image-gen          gpt-image-2.6-flare, low quality, 1024x1024
//   image-gen-hd       gpt-image-2.6-flare, medium quality, 1024x1024
//   image-gen-premium  gpt-image-2.6-sunburst, medium quality, 1536x1024 or 1024x1536
//
// OpenAI shuts down gpt-image-2 (and its gpt-image-2-2026-04-21 snapshot) on
// 2027-02-10 (deprecations page, notice of 2026-11-10), naming
// gpt-image-2.6-sunburst and gpt-image-2.6-flare as the replacements, at the
// same per-token list prices. Flare (fast iteration) serves low and hd;
// Sunburst (detailed visual work) serves premium. Both plan before rendering
// at a `complexity` level that defaults to "high" upstream, which adds latency;
// every tier sends "low", the level closest to gpt-image-2's single pass, so a
// render stays inside the tier's timeout. A 400 naming `complexity` (a model
// that does not take it) is retried once without it, as for `moderation`.
// gpt-image-2 rode all three tiers from 2026-08-04 (gpt-image-1-mini retired
// 2026-12-01). Until 2026-09-29
// premium sent hd's exact request under a higher price; it now renders the
// larger landscape or portrait frame. High quality was measured and declined:
// a render ran about two minutes, longer than a Solana or default Algorand
// credential stays settleable. A render typically takes 20 to 45 s, so each
// tier carries its own upstream timeout and callers need a client timeout of
// at least 60 s (75 s on premium).
//
// Moderation: every tier asks the images API for its "auto" moderation level,
// the provider's default, unless the caller sends `moderation: "low"` (less
// restrictive filtering; the provider's usage policies still apply). A refusal by the provider's content check is a 422 with reason
// content_filtered and is never sent to another model or provider. Should the API answer 400
// naming the `moderation` parameter (a model that does not take it), the same
// request goes once more without the field, and that fallback is counted.

import { redactSecrets } from "./redact.js";
import { upstreamErrorDetail } from "./upstream-error-detail.js";
import { SETTLE_FIRST_SENTENCE } from "../settle-first-copy.js";
import { upstreamCosts } from "../upstream-costs.js";
import { capturePostHogGatewayUsage } from "../posthog.js";
import { ourKeyRefusedError, readUpstreamBody } from "../upstream-deadline.js";
import { settleBeforeUpstreamHolding } from "../settle-first.js";
import { assertBeforeCeiling, capByCeiling } from "../run-ceiling.js";
import { hardCapHold } from "../upstream-hard-caps.js";
import { notChargedHere } from "../not-charged.js";
import { upstreamUserId } from "./llm-gateway-kit.js";
import { postOpenAi, openAiRoutes } from "./openai-upstream.js";
import { assertModelHere } from "../provider-regions.js";
import { providerContentFiltered, withProviderRefusal } from "./content-filter.js";
import { readNoText, withNoText, noTextProperty, NO_TEXT_LISTING_OMIT } from "./no-text-option.js";


function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}
const markFiltered = (err) => Object.assign(err, { contentFiltered: true });

// sizes: orientation -> size; the first entry is the default. A render whose
// billed image tokens pass outputTokenBound is logged (the answer is still
// served, the work is already paid for).
// outputTokenBound: the bounds measured on gpt-image-2. OpenAI publishes no
// per-image token counts for the 2.6 models (the guide notes models can use
// different counts at the same quality), so the bounds stay until renders on
// the new models measure them; a render above one is logged, never refused.
// image-gen's bound is the render measured on gpt-image-2.6-flare (2026-11-13),
// rounded up.
export const TIERS = {
  "image-gen":         { model: "gpt-image-2.6-flare", quality: "low",    complexity: "low", sizes: { square: "1024x1024" }, maxPromptChars: 1000, timeoutMs: 60_000, outputTokenBound: 850 },
  "image-gen-hd":      { model: "gpt-image-2.6-flare", quality: "medium", complexity: "low", sizes: { square: "1024x1024" }, maxPromptChars: 2000, timeoutMs: 60_000, outputTokenBound: 2300 },
  "image-gen-premium": { model: "gpt-image-2.6-sunburst", quality: "medium", complexity: "low", sizes: { landscape: "1536x1024", portrait: "1024x1536", square: "1024x1024" }, maxPromptChars: 4000, timeoutMs: 75_000, outputTokenBound: 3500 },
};

/** Image models OpenAI is retiring, each with the model that replaced it on
 *  these tiers (none is sent any more; the map records the move and lets a
 *  stored or quoted id be read forward). */
export const RETIRED_IMAGE_MODELS = Object.freeze({
  "gpt-image-2": { until: "2027-02-10", use: "gpt-image-2.6-flare" },
  "gpt-image-2-2026-04-21": { until: "2027-02-10", use: "gpt-image-2.6-flare" },
});

function sizeFor(input, tierSlug) {
  const sizes = TIERS[tierSlug].sizes;
  const names = Object.keys(sizes);
  if (input.orientation === undefined || input.orientation === null || input.orientation === "") return sizes[names[0]];
  const o = String(input.orientation).trim().toLowerCase();
  if (!Object.hasOwn(sizes, o)) {
    throw bad(names.length === 1
      ? `"orientation" must be ${names[0]} on ${tierSlug} (it renders ${sizes[names[0]]} only); image-gen-premium offers landscape and portrait`
      : `"orientation" must be one of ${names.join(", ")}`);
  }
  return sizes[o];
}

export const MODERATION_LEVELS = ["auto", "low"];
export const DEFAULT_MODERATION = "auto";

function moderationFor(input) {
  const v = input.moderation;
  if (v === undefined || v === null || v === "") return DEFAULT_MODERATION;
  const m = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (!MODERATION_LEVELS.includes(m)) {
    throw bad(`"moderation" must be one of ${MODERATION_LEVELS.join(", ")} (auto, the provider's default filtering, is the default; low filters less strictly)`);
  }
  return m;
}

// Per-process counts since boot, for /__operator/tool-failures.json: renders
// by the moderation level actually sent, content-check refusals by that level,
// and how often a request went again without the parameter. Counts only: no
// prompt, payer or upstream text is kept.
const moderationStats = { calls: { low: 0, auto: 0 }, refusals: { low: 0, auto: 0 }, unknownParamFallbacks: 0 };
let fallbackLogged = false;
// A model that refused the parameter is remembered in this process for
// MODERATION_RECHECK_MS: its next requests go without it (one request, not
// two). After that the parameter is sent again, so a model that starts to
// take it is read again, and the fallback above still covers a refusal.
export const MODERATION_RECHECK_MS = 6 * 3_600_000;
const noModerationParam = new Map(); // model -> until (ms)
const skipsModeration = (model, now = Date.now()) => {
  const until = noModerationParam.get(model);
  if (until === undefined) return false;
  if (now < until) return true;
  noModerationParam.delete(model);
  return false;
};
export function _resetImageModerationMemoForTest() { noModerationParam.clear(); fallbackLogged = false; }
export function imageModerationStats() {
  return { sinceBoot: { calls: { ...moderationStats.calls }, refusals: { ...moderationStats.refusals }, unknownParamFallbacks: moderationStats.unknownParamFallbacks, modelsWithoutParam: noModerationParam.size } };
}

function validateInput(input, tierSlug) {
  input = input || {};
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw bad('"prompt" is required - describe the image you want');
  const cap = TIERS[tierSlug].maxPromptChars;
  if (prompt.length > cap) {
    throw bad(`Prompt too long (${prompt.length} chars). The ${tierSlug} tier allows up to ${cap} chars`);
  }
  // The prompt the provider receives (the no-text instruction only when asked).
  return { prompt: withNoText(prompt, readNoText(input)), size: sizeFor(input, tierSlug), moderation: moderationFor(input) };
}

/** A 400 from the images API that is about the `moderation` parameter itself
 *  (unknown, unsupported, or a value the model does not take). The OpenAI
 *  error object names the offending field in `error.param`; the message names
 *  it in quotes ("Unknown parameter: 'moderation'."). */
export function isModerationParamError(status, error) {
  return isParamError(status, error, "moderation");
}
/** The same test for any request field the images API refused by name. */
export function isParamError(status, error, param) {
  if (status !== 400 || !error || typeof error !== "object") return false;
  if (error.code === "moderation_blocked") return false;
  if (error.param === param) return true;
  const code = String(error.code || "");
  return ["unknown_parameter", "unsupported_parameter", "invalid_value", "unsupported_value"].includes(code)
    && typeof error.message === "string" && error.message.includes(`'${param}'`);
}

/** The provider's content check refused the prompt: a moderation code
 *  (moderation_blocked) or wording that says the request was refused by the
 *  safety system, read with the rule the video and image routes share
 *  (src/tools/content-filter.js): text with an outage marker never counts. */
export function isSafetyRefusal(error, message) {
  const text = String((typeof error?.message === "string" && error.message) || message || "");
  return providerContentFiltered(error && typeof error === "object" ? { code: error.code, type: error.type, message: text } : text);
}

// The categories the provider lists on a refusal ("safety_violations=[violence]"),
// so a caller knows what to rephrase. Bounded input, no backtracking.
function refusalCategories(message) {
  const m = /safety_violations=\[([a-z_, -]{1,120})\]/i.exec(String(message || "").slice(0, 1000));
  return m ? m[1].split(",").map((x) => x.trim()).filter(Boolean).join(", ") : "";
}

async function postImages(body, timeoutMs, req) {
  // A run with a ceiling (src/run-window-ceiling.js) starts no render past it
  // and ends one by it, so no image is made that its payment cannot settle.
  assertBeforeCeiling();
  try {
    return await postOpenAi("images/generations", { model: body.model, body, req, timeoutMs: capByCeiling(timeoutMs) });
  } catch (e) {
    if (Number.isInteger(e?.statusCode)) throw e;
    throw bad(`OpenAI request failed: ${e.message}`, 504);
  }
}

function parseError(text, status) {
  // Redact the FULL body BEFORE slicing/parsing (a secret straddling the
  // 200-char cut leaves an unredactable prefix); the route binder returns
  // err.message verbatim to buyers and logs it.
  const safe = redactSecrets(text);
  let error = null;
  try { const j = JSON.parse(safe); if (j?.error && typeof j.error === "object") error = j.error; } catch {}
  // Only a JSON body's own message is relayed; a page gets the neutral detail.
  return { msg: upstreamErrorDetail(safe, status), error, code: error?.code ?? null };
}

async function callOpenAI(prompt, size, tierSlug, moderation = DEFAULT_MODERATION, req = null) {
  const buyer = upstreamUserId(req);
  const tier = TIERS[tierSlug];
  if (!openAiRoutes(tier.model).length) throw bad("OpenAI not configured", 503);
  assertModelHere(tier.model);
  // THE SETTLE POINT (src/settle-first.js): after the input checks and the
  // key check, before the paid images request (a unit of the daily usage
  // ceiling taken first and held for the call). A run the server did not arm: nothing.
  assertBeforeCeiling(); // a run out of time is never settled for a call it will not make
  await settleBeforeUpstreamHolding(hardCapHold("openai"));

  const body = {
    model: tier.model,
    prompt,
    n: 1,
    size,
    quality: tier.quality,
    ...(tier.complexity ? { complexity: tier.complexity } : {}),
    moderation,
    // A keyed digest, so a provider limit on one buyer stays with that buyer.
    ...(buyer ? { safety_identifier: buyer } : {}),
  };
  // The level the request actually ran under: the provider's default ("auto")
  // once the parameter has been dropped.
  let sentLevel = moderation;
  if (skipsModeration(tier.model)) { delete body.moderation; sentLevel = "auto"; }

  let res = await postImages(body, tier.timeoutMs, req);
  let text = await readUpstreamBody(res);
  if (res.status === 400 && "moderation" in body) {
    const first = parseError(text, res.status);
    if (isModerationParamError(res.status, first.error)) {
      // Once, never in a loop: the second answer is final whatever it is.
      moderationStats.unknownParamFallbacks++;
      if (!fallbackLogged) {
        fallbackLogged = true;
        console.warn(`[image-gen] ${tier.model} refused the moderation parameter; serving without it, and sending it again to this model after ${MODERATION_RECHECK_MS / 3_600_000} h (counted on the operator failure view)`);
      }
      noModerationParam.set(tier.model, Date.now() + MODERATION_RECHECK_MS);
      delete body.moderation;
      sentLevel = "auto";
      res = await postImages(body, tier.timeoutMs, req);
      text = await readUpstreamBody(res);
    }
  }
  if (res.status === 400 && "complexity" in body && isParamError(res.status, parseError(text, res.status).error, "complexity")) {
    // Once: a model that does not take the planning level renders without it.
    delete body.complexity;
    res = await postImages(body, tier.timeoutMs, req);
    text = await readUpstreamBody(res);
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw ourKeyRefusedError("Image generation", res.status);
    if (res.status === 429) throw bad("OpenAI rate-limited - retry shortly", 503);
    if (res.status >= 500) throw bad(`OpenAI upstream error (HTTP ${res.status})`, 502);
    const { msg, error, code } = parseError(text, res.status);
    // An account-level billing or account state is the upstream's, not the request's.
    if (["billing_hard_limit_reached", "billing_not_active", "account_deactivated"].includes(code)) throw bad("OpenAI upstream unavailable", 502);
    // The model's own content check refused the prompt: a 422 with reason
    // content_filtered (the prompt is what has to change), never handed to
    // another model or provider.
    if (isSafetyRefusal(error, msg)) {
      moderationStats.refusals[sentLevel]++;
      const cats = refusalCategories(msg);
      throw withProviderRefusal(markFiltered(bad(`The model's content check refused this prompt.${notChargedHere()} Rephrase the prompt and try again.`
        + (cats ? ` Flagged: ${cats}.` : ""), 422)), text);
    }
    // Reaching here means a remaining 4xx - the REQUEST was invalid (bad
    // temperature, unknown language code, oversized input), not the upstream.
    // Surfacing it as 502 taught buyers to retry the identical bad request
    // (observed 2026-07-26: paired retries ~1s apart on temperature:100) and
    // polluted upstream-failure telemetry. A self-explaining 400 teaches the
    // agent to fix the request; settlement is cancelled either way.
    throw bad(`OpenAI rejected the request: ${msg}`, 400);
  }

  let data;
  try { data = JSON.parse(text); } catch { throw bad("OpenAI returned non-JSON", 502); }

  const billed = Number(data.usage?.output_tokens);
  if (Number.isFinite(billed) && billed > tier.outputTokenBound) {
    console.warn(`[image-gen] ${tierSlug} render billed above its bound (${billed} > ${tier.outputTokenBound} output tokens)`);
  }
  const img = data.data?.[0];
  if (typeof img?.b64_json !== "string" || !img.b64_json) throw bad("OpenAI returned no image - retry", 502);
  recordImageSpend(tierSlug, data.usage);
  moderationStats.calls[sentLevel]++;
  return {
    model: tier.model,
    provider: "openai",
    quality: tier.quality,
    size,
    image: img.b64_json,
    revised_prompt: img?.revised_prompt ?? prompt,
  };
}

// The list price of a tier, read from its own tool def so it is never typed twice.
const tierPriceUsd = (slug) => { const t = IMAGE_GEN_TOOLS.find((x) => x.slug === slug); return t ? Number(String(t.price).replace("$", "")) || 0 : 0; };

/** The image API returns token counts and never a cost: text input tokens at
 *  the model's prompt rate and image output tokens at its completion rate,
 *  both from the model's OWN row in the private table (never a chat row's
 *  fallback, which prices image tokens wrong), into the same meter and margin
 *  event as the /v1 tiers. No row, no figure. */
function recordImageSpend(tierSlug, usage) {
  try {
    const row = upstreamCosts().openai?.[TIERS[tierSlug].model];
    const inTok = Number(usage?.input_tokens) || 0, outTok = Number(usage?.output_tokens) || 0;
    const upstreamUsd = row && usage ? Math.round(((inTok * row.prompt + outTok * row.completion) / 1e6) * 1e6) / 1e6 : null;
    capturePostHogGatewayUsage({ tier: tierSlug, model: TIERS[tierSlug].model, priceUsd: tierPriceUsd(tierSlug), upstreamUsd, promptTokens: inTok, completionTokens: outTok, source: "image-gen" });
  } catch { /* telemetry must never fail a served response */ }
}

function makeHandler(tierSlug) {
  return async (input, req) => {
    const { prompt, size, moderation } = validateInput(input, tierSlug);
    return callOpenAI(prompt, size, tierSlug, moderation, req);
  };
}

const SHARED_TAGS = ["image", "ai", "generation", "openai", "text-to-image"];

const MODERATION_PROP = { type: "string", enum: MODERATION_LEVELS, description: 'Content filter level: "auto" (sent by default, the provider\'s own) or "low" (less strict). If the model does not take the setting, the call runs at the provider\'s standard level. The provider\'s usage policies apply at either level; a prompt its content check refuses answers 422 with reason content_filtered and is not charged on x402.' + (SETTLE_FIRST_SENTENCE ? ` ${SETTLE_FIRST_SENTENCE}` : "") };
const MODERATION_COPY = ` The provider's default "auto" content filtering level is sent by default (send moderation "low" for less strict filtering); if the model does not take the setting, the call runs at the provider\'s standard level. The model provider\'s usage policies still apply, and a refused prompt answers 422 with reason content_filtered, not charged on x402. ${SETTLE_FIRST_SENTENCE}`;

export const IMAGE_GEN_TOOLS = [
  {
    route: "POST /api/image-gen",
    name: "Image generation",
    slug: "image-gen",
    category: "ai",
    price: "$0.030",
    description:
      "Generate an image from a text prompt using GPT Image 2.6 Flare (low quality, 1024x1024). No API key needed; pay per call via x402. Returns base64 PNG. Prompt capped at 1000 chars. A render takes 10 to 30 s; use a client timeout of at least 60 s." + MODERATION_COPY,
    tags: [...SHARED_TAGS, "gpt-image-2.6-flare"],
    discovery: {
      bodyType: "json",
      listingOmitsInputs: [NO_TEXT_LISTING_OMIT],
      input: { prompt: "A single red apple on a white background" },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: 1000, description: "Text description of the desired image (max 1000 chars)" },
          moderation: MODERATION_PROP,
          ...noTextProperty(),
        },
        required: ["prompt"],
      },
      output: {
        example: {
          model: "gpt-image-2.6-flare",
          provider: "openai",
          quality: "low",
          size: "1024x1024",
          image: "<base64-encoded PNG>",
          revised_prompt: "A single red apple on a white background",
        },
      },
    },
    validateInput: (i) => { validateInput(i, "image-gen"); },
    handler: makeHandler("image-gen"),
  },
  {
    route: "POST /api/image-gen-hd",
    name: "Image generation (HD)",
    slug: "image-gen-hd",
    category: "ai",
    price: "$0.100",
    description:
      "Generate a higher-quality image from a text prompt using GPT Image 2.6 Flare (medium quality, 1024x1024). No API key needed; pay per call via x402. Returns base64 PNG. Prompt capped at 2000 chars. A render takes 20 to 45 s; use a client timeout of at least 60 s." + MODERATION_COPY,
    tags: [...SHARED_TAGS, "gpt-image-2.6-flare", "hd"],
    discovery: {
      bodyType: "json",
      listingOmitsInputs: [NO_TEXT_LISTING_OMIT],
      input: { prompt: "A single red apple on a white background" },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: 2000, description: "Text description of the desired image (max 2000 chars)" },
          moderation: MODERATION_PROP,
          ...noTextProperty(),
        },
        required: ["prompt"],
      },
      output: {
        example: {
          model: "gpt-image-2.6-flare",
          provider: "openai",
          quality: "medium",
          size: "1024x1024",
          image: "<base64-encoded PNG>",
          revised_prompt: "A single red apple on a white background",
        },
      },
    },
    validateInput: (i) => { validateInput(i, "image-gen-hd"); },
    handler: makeHandler("image-gen-hd"),
  },
  {
    route: "POST /api/image-gen-premium",
    name: "Image generation (Premium)",
    slug: "image-gen-premium",
    category: "ai",
    price: "$0.150",
    description:
      "Generate a larger image from a text prompt using GPT Image 2.6 Sunburst (medium quality): 1536x1024 landscape by default, 1024x1536 portrait or 1024x1024 square via orientation. No API key needed; pay per call via x402. Returns base64 PNG. Prompt capped at 4000 chars. A render takes 25 to 50 s; use a client timeout of at least 75 s." + MODERATION_COPY,
    pageSummary:
      "A larger image from a text prompt by GPT Image 2.6 Sunburst at medium quality: 1536x1024 landscape by default, portrait or square, as base64 PNG, in 25 to 50 s (allow 75 s)." + MODERATION_COPY,
    tags: [...SHARED_TAGS, "gpt-image-2.6-sunburst", "premium"],
    discovery: {
      bodyType: "json",
      listingOmitsInputs: [NO_TEXT_LISTING_OMIT],
      input: { prompt: "A single red apple on a white background" },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: 4000, description: "Text description of the desired image (max 4000 chars)" },
          moderation: MODERATION_PROP,
          ...noTextProperty(),
          orientation: { type: "string", enum: ["landscape", "portrait", "square"], description: "landscape 1536x1024 (default), portrait 1024x1536, square 1024x1024" },
        },
        required: ["prompt"],
      },
      output: {
        example: {
          model: "gpt-image-2.6-sunburst",
          provider: "openai",
          quality: "medium",
          size: "1536x1024",
          image: "<base64-encoded PNG>",
          revised_prompt: "A single red apple on a white background",
        },
      },
    },
    handler: makeHandler("image-gen-premium"),
  },
];
