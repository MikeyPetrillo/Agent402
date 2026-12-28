// LLM proxy kit — three tiers of x402-paywalled inference on OpenAI's models,
// over OpenRouter or OpenAI directly (openai-upstream.js).
// Callers send the OpenAI chat/completions format and get a response back.
// Env-gated: no key for either → 503 at call time, not boot failure.
//
// Capabilities:
//   - Vision: image_url content blocks (max 2 images, low-detail forced on basic)
//   - Structured output: response_format (json_object / json_schema)
//
// Tiers:
//   llm          $0.01: gpt-6-luna (default), gpt-4o-mini            (16k input, 4096 output)
//   llm-pro      $0.10: gpt-6-luna (default), gpt-6.1-sol, gpt-4o, gpt-4.1 (16k input, 2048 output)
//
// OpenAI shuts down gpt-4o, gpt-4o-mini, gpt-4.1 and gpt-4.1-mini on
// 2027-01-14. Each stays served as itself until then; from that day a
// request naming one is served by its scheduled successor (RETIRING below)
// and the answer names the swap in agent402_model_substituted.
//   llm-premium  $0.50  - gpt-5.6-terra   (32k input, 2048 output)

import { upstreamErrorDetail } from "./upstream-error-detail.js";
import { upstreamCosts } from "../upstream-costs.js";
import { ourKeyRefusedError, readUpstreamBody } from "../upstream-deadline.js";
import { postOpenAi, openAiRoutes } from "./openai-upstream.js";


function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

// Tier → allowed model prefixes, input char budget, and output token cap.
// Caps are set so worst-case upstream cost stays well below the x402 price.
const TIERS = {
  // gpt-6-luna is OpenAI's named replacement for gpt-4o-mini, the default on
  // both tiers until its 2027-01-14 shutdown was scheduled.
  llm:           { defaultModel: "gpt-6-luna", prefixes: ["gpt-6-luna", "gpt-4o-mini"], maxInputChars: 16_000, maxTokens: 4096 },
  "llm-pro":     { defaultModel: "gpt-6-luna", prefixes: ["gpt-6.1-sol", "gpt-6-luna", "gpt-4o", "gpt-4.1"], maxInputChars: 16_000, maxTokens: 2048 },
  // The list names serving models only. The retired o3, o3-mini and o4-mini
  // ids are still accepted by name: RETIRING's keepOn keeps each admitted here,
  // served by its successor, so an agent with an older id is answered.
  "llm-premium": { defaultModel: "gpt-5.6-terra", prefixes: ["gpt-5.6-terra"], maxInputChars: 32_000, maxTokens: 2048 },
};

// OpenAI rates per 1M tokens, from the private table (src/upstream-costs.js,
// never committed). OpenAI returns token counts and never a cost, so the
// margin telemetry is fed from this table. Longest prefix wins; a model the
// table does not know is priced at its DEAREST row so the meter errs high.
// Without the table the cost is null and telemetry records tokens only.
export function openaiCostRow(model) {
  const table = upstreamCosts().openai;
  const keys = Object.keys(table);
  if (!keys.length) return null;
  const m = String(model || "");
  let best = null;
  for (const k of keys) {
    if ((m === k || m.startsWith(k + "-")) && (!best || k.length > best.length)) best = k;
  }
  if (best) return table[best];
  return keys.map((k) => table[k]).reduce((a, b) => (b.completion > a.completion ? b : a));
}

/** USD cost of one completion from OpenAI's usage block (cached prompt tokens at the cached rate). */
export function openaiCostUsd(model, usage) {
  const row = openaiCostRow(model);
  if (!row) return null;
  const prompt = Number(usage?.prompt_tokens) || 0;
  const cached = Math.min(prompt, Number(usage?.prompt_tokens_details?.cached_tokens) || 0);
  const completion = Number(usage?.completion_tokens) || 0;
  const usd = ((prompt - cached) * row.prompt + cached * row.cached + completion * row.completion) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

// The list price the sale settles at, read from the tool's own def so the
// telemetry can never quote a price the catalog stopped charging.
const tierPriceUsd = (slug) => {
  const p = Number(String(LLM_TOOLS.find((t) => t.slug === slug)?.price || "").replace(/[$,]/g, ""));
  return Number.isFinite(p) && p > 0 ? p : null;
};

// Scheduled retirements (OpenAI deprecations page): the id is served as
// itself until `until`, then by `use`. A dated snapshot follows its family.
export const RETIRING = Object.freeze({
  "gpt-4o-mini": { until: "2027-01-14", use: "gpt-6-luna" },
  "gpt-4o": { until: "2027-01-14", use: "gpt-6.1-sol" },
  "gpt-4.1-mini": { until: "2027-01-14", use: "gpt-6-luna" },
  "gpt-4.1": { until: "2027-01-14", use: "gpt-6.1-sol" },
  "o3-mini": { until: "2026-10-27", use: "gpt-5.6-terra", keepOn: "llm-premium" },
  "o4-mini": { until: "2026-10-27", use: "gpt-5.6-terra", keepOn: "llm-premium" },
  // o3 and o3-pro shut down 2026-12-11 (notice of 2026-06-11). OpenAI's
  // deprecations page names gpt-6.1-sol for both (pro mode for o3-pro), so a
  // call naming either is served by it from that day, on the tier that
  // admitted the retired id (validateInput), priced by its own openai row.
  // keepOn: the tier whose list named the o3 family, which still admits
  // each of these ids by its exact name (or a dated snapshot of it). Any
  // other id of the family (o3-deep-research) is refused before payment.
  "o3": { until: "2026-12-11", use: "gpt-6.1-sol", keepOn: "llm-premium" },
  "o3-pro": { until: "2026-12-11", use: "gpt-6.1-sol", keepOn: "llm-premium" },
});
/** The successor serving `model` at `now`, or null while it is still served as itself. */
export function retiredSuccessor(model, now = Date.now()) {
  const m = String(model || "");
  const key = Object.hasOwn(RETIRING, m) ? m : m.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const r = Object.hasOwn(RETIRING, key) ? RETIRING[key] : null;
  return r && now >= Date.parse(`${r.until}T00:00:00Z`) ? r.use : null;
}
// Reasoning families take reasoning_effort, and spend the output budget at
// their default effort (medium) when none is sent: a budget proxy sends the
// lowest effort both families take unless the buyer named one.
const REASONING_FAMILY_RE = /^gpt-(5|6)/;
const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** The model a tier serves when the caller names none. */
export function proxyDefaultModel(tierSlug) {
  return Object.hasOwn(TIERS, tierSlug) ? TIERS[tierSlug].defaultModel : null;
}

/** The RETIRING ids a tier still admits by exact name (keepOn). */
export function keptRetiredIds(tierSlug) {
  const tier = Object.hasOwn(TIERS, tierSlug) ? TIERS[tierSlug] : null;
  if (!tier) return [];
  return Object.entries(RETIRING).filter(([key, r]) => r.keepOn === tierSlug && !tier.prefixes.includes(key)).map(([key]) => key);
}

/** Every model family a tier admits: its own prefixes, then each RETIRING id kept on it. */
export function admittedFamilies(tierSlug) {
  const tier = Object.hasOwn(TIERS, tierSlug) ? TIERS[tierSlug] : null;
  if (!tier) return [];
  return [...tier.prefixes, ...keptRetiredIds(tierSlug)];
}

/** The RETIRING key `model` names exactly (itself, or a dated snapshot of it), or null. */
function retiredKeyOf(model) {
  const m = String(model || "");
  if (Object.hasOwn(RETIRING, m)) return m;
  const undated = m.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return undated !== m && Object.hasOwn(RETIRING, undated) ? undated : null;
}

/** True when `model` is one of the tier's own families (the id, or a dated or
 *  suffixed id of it), or exactly a RETIRING id the tier keeps (keepOn), or a
 *  dated snapshot of one. A kept id is never a family prefix: o3 admits
 *  o3-2025-04-16, not o3-deep-research, which would go upstream as itself
 *  at the tier's fixed price. */
export function tierAdmits(model, tierSlug) {
  const tier = Object.hasOwn(TIERS, tierSlug) ? TIERS[tierSlug] : null;
  if (!tier) return false;
  const m = String(model || "");
  if (tier.prefixes.some((p) => m === p || m.startsWith(p + "-"))) return true;
  const key = retiredKeyOf(m);
  return !!key && keptRetiredIds(tierSlug).includes(key);
}

const MAX_MESSAGES = 50;
const MAX_IMAGES = 2;
const MAX_IMAGE_URL_LEN = 2048;
const MAX_SCHEMA_CHARS = 2000;
const ALLOWED_DETAILS = new Set(["low", "high", "auto"]);
const SCHEMA_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

// Normalise a message's content to the OpenAI array-of-blocks format.
// Plain string → [{ type: "text", text }]. Already an array → validated.
function normaliseContent(content, role, tierSlug) {
  if (typeof content === "string") return { blocks: [{ type: "text", text: content }], chars: content.length, images: 0 };
  if (!Array.isArray(content)) throw bad('"content" must be a string or an array of content blocks');

  let chars = 0;
  let images = 0;
  const out = [];
  for (const block of content) {
    if (!block || typeof block !== "object") throw bad("Each content block must be an object with a type field");
    if (block.type === "text") {
      if (typeof block.text !== "string") throw bad('Text content block must have "text" (string)');
      chars += block.text.length;
      out.push({ type: "text", text: block.text });
    } else if (block.type === "image_url") {
      if (role !== "user") throw bad("image_url blocks are only allowed in user messages");
      const iu = block.image_url;
      if (!iu || typeof iu !== "object") throw bad('image_url block must have an "image_url" object');
      const url = typeof iu.url === "string" ? iu.url.trim() : "";
      if (!url) throw bad("image_url.url is required");
      if (url.length > MAX_IMAGE_URL_LEN) throw bad(`image_url.url too long (${url.length} chars, max ${MAX_IMAGE_URL_LEN})`);
      if (!/^https?:\/\//i.test(url)) throw bad("image_url.url must be an HTTP(S) URL (no data: URIs)");
      let detail = typeof iu.detail === "string" ? iu.detail.trim().toLowerCase() : undefined;
      if (detail && !ALLOWED_DETAILS.has(detail)) throw bad(`image_url.detail must be one of: low, high, auto`);
      // Force low detail on the basic tier to cap image token cost.
      if (tierSlug === "llm") detail = "low";
      if (!detail) detail = tierSlug === "llm" ? "low" : "auto";
      images++;
      out.push({ type: "image_url", image_url: { url, detail } });
    } else {
      throw bad(`Unknown content block type "${block.type}". Allowed: text, image_url`);
    }
  }
  if (!out.some((b) => b.type === "text")) throw bad("At least one text content block is required");
  return { blocks: out, chars, images };
}

function validateResponseFormat(rf) {
  if (rf == null) return undefined;
  if (typeof rf !== "object") throw bad('"response_format" must be an object');
  const type = rf.type;
  if (type === "text" || type === undefined) return undefined; // default, no-op
  if (type === "json_object") return { type: "json_object" };
  if (type === "json_schema") {
    const js = rf.json_schema;
    if (!js || typeof js !== "object") throw bad('response_format.json_schema must be an object');
    if (typeof js.name !== "string" || !SCHEMA_NAME_RE.test(js.name)) {
      throw bad('json_schema.name must be 1-64 alphanumeric/underscore/dash chars');
    }
    const serialised = JSON.stringify(js);
    if (serialised.length > MAX_SCHEMA_CHARS) {
      throw bad(`json_schema too large (${serialised.length} chars, max ${MAX_SCHEMA_CHARS})`);
    }
    return { type: "json_schema", json_schema: js };
  }
  throw bad(`Unknown response_format type "${type}". Allowed: text, json_object, json_schema`);
}

function validateInput(input, tierSlug) {
  // A missing model is served as the tier's default, never refused.
  const requested = (typeof input.model === "string" && input.model.trim()) || TIERS[tierSlug]?.defaultModel || "gpt-6-luna";
  const successor = retiredSuccessor(requested);
  const model = successor || requested;
  // A retired id this tier admits is served here by its successor, which the
  // tier's own list need not name (o3 on llm-premium is served by gpt-6.1-sol).
  if (!tierAdmits(model, tierSlug) && !(successor && tierAdmits(requested, tierSlug))) {
    const kept = keptRetiredIds(tierSlug);
    throw bad(`Model "${model}" is not allowed in the ${tierSlug} tier. Allowed prefixes: ${TIERS[tierSlug].prefixes.join(", ")}${kept.length ? `. Retired ids accepted by exact name (or a dated snapshot), each served by its successor: ${kept.join(", ")}` : ""}`);
  }

  const messages = input.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw bad('"messages" must be a non-empty array of {role, content} objects');
  }
  if (messages.length > MAX_MESSAGES) {
    throw bad(`Too many messages (${messages.length}). Maximum is ${MAX_MESSAGES}`);
  }

  let totalChars = 0;
  let totalImages = 0;
  const normMessages = [];
  for (const m of messages) {
    if (!m || typeof m.role !== "string") throw bad('Each message must have "role" (string)');
    if (m.content == null) throw bad('Each message must have "content"');
    const { blocks, chars, images } = normaliseContent(m.content, m.role, tierSlug);
    totalChars += chars;
    totalImages += images;
    // Send as string if text-only (simpler, backward compatible with all models).
    const content = blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text : blocks;
    normMessages.push({ role: m.role, content });
  }

  const charCap = TIERS[tierSlug].maxInputChars;
  if (totalChars > charCap) {
    throw bad(`Input too large (${totalChars} chars). The ${tierSlug} tier allows up to ${charCap} chars`);
  }
  if (totalImages > MAX_IMAGES) {
    throw bad(`Too many images (${totalImages}). Maximum is ${MAX_IMAGES} per request`);
  }

  const tokenCap = TIERS[tierSlug].maxTokens;
  let maxTokens = input.max_tokens != null ? parseInt(input.max_tokens, 10) : 1024;
  if (Number.isNaN(maxTokens) || maxTokens < 1) maxTokens = 1024;
  if (maxTokens > tokenCap) maxTokens = tokenCap;

  const responseFormat = validateResponseFormat(input.response_format);

  const opts = {};
  // The reasoning families refuse temperature and top_p upstream. A caller who
  // named one gets that refusal as before; a caller who named no model (the
  // default is gpt-6-luna since gpt-4o-mini's shutdown was scheduled) or a
  // retired id (served by a reasoning successor) is served without them, and
  // the answer names what was not sent (agent402_params_not_sent).
  const namedModel = typeof input.model === "string" && input.model.trim() !== "" && !successor;
  const skipSampling = !namedModel && REASONING_FAMILY_RE.test(model);
  const notSent = [];
  for (const k of ["temperature", "top_p"]) {
    if (input[k] == null) continue;
    if (skipSampling) notSent.push(k);
    else opts[k] = Number(input[k]);
  }
  if (input.stop != null) opts.stop = input.stop;
  if (input.reasoning_effort != null) {
    if (!REASONING_FAMILY_RE.test(model)) throw bad(`"reasoning_effort" is not supported by ${model}; omit it`);
    if (!REASONING_EFFORTS.has(input.reasoning_effort)) throw bad(`"reasoning_effort" must be one of: ${[...REASONING_EFFORTS].join(", ")}`);
    opts.reasoning_effort = input.reasoning_effort;
  } else if (REASONING_FAMILY_RE.test(model)) opts.reasoning_effort = "low";

  return { model, messages: normMessages, maxTokens, responseFormat, opts, substitutedFrom: successor ? requested : null, notSent };
}

// Fields the reasoning models refuse. OpenRouter drops them without a word, so
// a request carrying one keeps to OpenAI's own endpoint and its refusal; with
// no key for that endpoint the same refusal is made here.
const REASONING_MODEL_RE = /^(?:gpt-[56]|o\d)/;
export function refusedFieldOf(model, opts) {
  // OpenAI takes a stop on gpt-4.1; OpenRouter drops it and the answer runs on.
  if (/^gpt-4\.1(?:-|$)/.test(model)) return opts.stop !== undefined ? "stop" : null;
  if (!REASONING_MODEL_RE.test(model)) return null;
  const field = ["temperature", "top_p", "stop"].find((k) => opts[k] !== undefined);
  if (field) return field;
  const effort = opts.reasoning_effort;
  return effort === "minimal" || (effort === "none" && model.startsWith("gpt-6.1-sol")) ? "reasoning_effort" : null;
}

async function callOpenAI(model, messages, maxTokens, responseFormat, opts, tierSlug, req = null) {
  const refused = refusedFieldOf(model, opts);
  const directOnly = refused !== null;
  if (!openAiRoutes(model, { directOnly }).length) {
    if (refused && openAiRoutes(model).length) throw bad(`OpenAI rejected the request: ${refused === "reasoning_effort" ? `Unsupported value: 'reasoning_effort' does not support '${opts.reasoning_effort}' with this model.` : `Unsupported parameter: '${refused}' is not supported with this model.`}`, 400);
    throw bad("OpenAI not configured", 503);
  }

  const body = {
    model,
    messages,
    max_completion_tokens: maxTokens,
    ...opts,
  };
  if (responseFormat) body.response_format = responseFormat;

  let res;
  try {
    res = await postOpenAi("chat/completions", { model, body, req, timeoutMs: 30_000, directOnly });
  } catch (e) {
    if (Number.isInteger(e?.statusCode)) throw e;
    throw bad(`OpenAI request failed: ${e.message}`, 504);
  }

  const text = await readUpstreamBody(res);
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw ourKeyRefusedError("Text generation", res.status);
    if (res.status === 429) throw bad("OpenAI rate-limited - retry shortly", 503);
    if (res.status >= 500) throw bad(`OpenAI upstream error (HTTP ${res.status})`, 502);
    // Redact the FULL body BEFORE slicing/parsing (a secret straddling the
    // 200-char cut leaves an unredactable prefix); the route binder returns
    // err.message verbatim to buyers and logs it.
    const msg = upstreamErrorDetail(text, res.status);
    let code = null;
    try { code = JSON.parse(text).error?.code ?? null; } catch {}
    // An account-level billing or account state is the upstream's, not the request's.
    if (["billing_hard_limit_reached", "billing_not_active", "account_deactivated"].includes(code)) throw bad("OpenAI upstream unavailable", 502);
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

  const choice = data.choices?.[0];
  if (!choice || typeof choice !== "object") throw bad("OpenAI returned no answer - retry", 502);
  // Same meter and same PostHog event as the /v1 gateway, so margin.json and
  // the gateway_usage insights see this kit's spend beside OpenRouter's.
  const upstreamUsd = openaiCostUsd(data.model || model, data.usage);
  import("../posthog.js")
    .then(({ capturePostHogGatewayUsage }) => capturePostHogGatewayUsage({
      tier: tierSlug || "llm", model: data.model || model, priceUsd: tierPriceUsd(tierSlug), upstreamUsd,
      promptTokens: data.usage?.prompt_tokens, completionTokens: data.usage?.completion_tokens,
    }))
    .catch(() => {});
  return {
    model: data.model || model,
    provider: "openai",
    usage: {
      prompt_tokens: data.usage?.prompt_tokens ?? 0,
      completion_tokens: data.usage?.completion_tokens ?? 0,
      total_tokens: data.usage?.total_tokens ?? 0,
    },
    choices: [{
      message: {
        role: "assistant", content: choice.message?.content ?? "",
        // A refusal with no content is passed through, not served as a silent "".
        ...(typeof choice.message?.refusal === "string" && choice.message.refusal && !choice.message?.content ? { refusal: choice.message.refusal } : {}),
      },
      finish_reason: choice.finish_reason ?? "stop",
    }],
  };
}

function makeHandler(tierSlug) {
  return async (input, req) => {
    const { model, messages, maxTokens, responseFormat, opts, substitutedFrom, notSent } = validateInput(input, tierSlug);
    const out = await callOpenAI(model, messages, maxTokens, responseFormat, opts, tierSlug, req);
    if (substitutedFrom) out.agent402_model_substituted = { requested: substitutedFrom, served: model, reason: "the requested model is retired upstream; its named successor served instead" };
    if (notSent.length) out.agent402_params_not_sent = { params: notSent, model, reason: `${model} takes no sampling parameters; steer it with reasoning_effort` };
    return out;
  };
}

const SHARED_TAGS = ["llm", "ai", "inference", "chat", "proxy", "openai"];

export const LLM_TOOLS = [
  {
    route: "POST /api/llm",
    name: "LLM inference",
    slug: "llm",
    category: "ai",
    price: "$0.010",
    description:
      "LLM inference proxy: send an OpenAI-format chat/completions request and get a response from gpt-6-luna (the default). Supports vision (up to 2 image URLs, low detail) and structured output (response_format: json_object or json_schema). No API key needed; pay per call via x402. Input capped at 16k chars, output at 4096 tokens.",
    // Named entities (companies, people, places) in free text are a model's
    // reading, asked for with a json_schema; no deterministic tool here does it
    // (extract-entities reads emails, URLs, mentions and hashtags only). An
    // alias counts only when the query writes every word of it.
    aliases: ["named-entities", "named-entity-extraction", "extract-named-companies", "extract-company-names", "extract-people-names", "extract-person-names"],
    tags: [...SHARED_TAGS, "gpt-6-luna", "vision", "json-mode"],
    discovery: {
      bodyType: "json",
      input: { model: "gpt-6-luna", messages: [{ role: "user", content: "Say hello in one sentence." }], max_tokens: 64 },
      inputSchema: {
        properties: {
          model: { type: "string", description: "Model ID - gpt-6-luna (default). A retired id of this tier is served by the model that replaces it, named in agent402_model_substituted" },
          messages: { type: "array", description: "Array of {role, content} objects. content can be a string or array of {type:'text',text} and {type:'image_url',image_url:{url,detail}} blocks" },
          max_tokens: { type: "number", description: "Max output tokens (default 1024, cap 4096)" },
          response_format: { type: "object", description: 'Optional: {type:"json_object"} or {type:"json_schema",json_schema:{name,schema}}' },
          temperature: { type: "number", description: "Sampling temperature (0-2), for a model that takes it. The gpt-5 and gpt-6 families do not: a call naming no model is served gpt-6-luna without it, named in agent402_params_not_sent" },
          top_p: { type: "number", description: "Nucleus sampling (0-1), for a model that takes it; the gpt-5 and gpt-6 families do not" },
          reasoning_effort: { type: "string", description: "Optional, gpt-5 and gpt-6 families: none | minimal | low | medium | high | xhigh | max, as the model lists it (default low)" },
          stop: { type: "string", description: "Stop sequence(s)" },
        },
        required: ["model", "messages"],
      },
      output: {
        example: {
          model: "gpt-6-luna",
          provider: "openai",
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          choices: [{ message: { role: "assistant", content: "Hello! How can I help you today?" }, finish_reason: "stop" }],
        },
      },
    },
    // The handler's own input checks, run before any payment gate takes a
    // charge (preValidateInput): a model the tier refuses is a 400 there.
    validateInput: (input) => { validateInput(input, "llm"); },
    handler: makeHandler("llm"),
  },
  {
    route: "POST /api/llm-pro",
    name: "LLM inference (Pro)",
    slug: "llm-pro",
    category: "ai",
    price: "$0.100",
    description:
      "LLM inference proxy (Pro tier): gpt-6-luna by default, or gpt-6.1-sol by its id. Supports vision (up to 2 image URLs) and structured output (response_format: json_object or json_schema). No API key needed; pay per call via x402. Input capped at 16k chars, output at 2048 tokens.",
    tags: [...SHARED_TAGS, "gpt-6-luna", "gpt-6.1-sol", "vision", "json-mode"],
    discovery: {
      bodyType: "json",
      input: { model: "gpt-6-luna", messages: [{ role: "user", content: "Say hello in one sentence." }], max_tokens: 64 },
      inputSchema: {
        properties: {
          model: { type: "string", description: "Model ID - gpt-6-luna (default) or gpt-6.1-sol. A retired id of this tier is served by the model that replaces it, named in agent402_model_substituted" },
          messages: { type: "array", description: "Array of {role, content} objects. content can be a string or array of {type:'text',text} and {type:'image_url',image_url:{url,detail}} blocks" },
          max_tokens: { type: "number", description: "Max output tokens (default 1024, cap 2048)" },
          response_format: { type: "object", description: 'Optional: {type:"json_object"} or {type:"json_schema",json_schema:{name,schema}}' },
          temperature: { type: "number", description: "Sampling temperature (0-2), for a model that takes it. The gpt-5 and gpt-6 families do not: a call naming no model is served gpt-6-luna without it, named in agent402_params_not_sent" },
          top_p: { type: "number", description: "Nucleus sampling (0-1), for a model that takes it; the gpt-5 and gpt-6 families do not" },
          reasoning_effort: { type: "string", description: "Optional, gpt-5 and gpt-6 families: none | minimal | low | medium | high | xhigh | max, as the model lists it (default low)" },
          stop: { type: "string", description: "Stop sequence(s)" },
        },
        required: ["model", "messages"],
      },
      output: {
        example: {
          model: "gpt-6-luna",
          provider: "openai",
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          choices: [{ message: { role: "assistant", content: "Hello! How can I help you today?" }, finish_reason: "stop" }],
        },
      },
    },
    // The handler's own input checks, run before any payment gate takes a
    // charge (preValidateInput): a model the tier refuses is a 400 there.
    validateInput: (input) => { validateInput(input, "llm-pro"); },
    handler: makeHandler("llm-pro"),
  },
  {
    route: "POST /api/llm-premium",
    name: "LLM inference (Premium)",
    slug: "llm-premium",
    category: "ai",
    price: "$0.500",
    description:
      "LLM inference proxy (Premium tier): gpt-5.6-terra reasoning model (the retired o3 and o3-pro ids are still accepted by name and are served by gpt-6.1-sol, their named successor; o3-mini and o4-mini are served by gpt-5.6-terra). Supports vision (up to 2 image URLs) and structured output (response_format: json_object or json_schema). No API key needed; pay per call via x402. Input capped at 32k chars, output at 2048 tokens.",
    tags: [...SHARED_TAGS, "gpt-5.6-terra", "reasoning", "vision", "json-mode"],
    discovery: {
      bodyType: "json",
      // The listing keeps its whole description (the retired ids it still
      // serves, vision, structured output and the caps); the sample answer is
      // the part that points to /openapi.json when the two do not both fit.
      descriptionFirst: true,
      input: { model: "gpt-5.6-terra", messages: [{ role: "user", content: "Say hello in one sentence." }], max_tokens: 64 },
      inputSchema: {
        properties: {
          model: { type: "string", description: "Model ID: gpt-5.6-terra (the default). The retired o3 and o3-pro ids are still accepted and are served by gpt-6.1-sol; o3-mini and o4-mini are served by gpt-5.6-terra." },
          messages: { type: "array", description: "Array of {role, content} objects. content can be a string or array of {type:'text',text} and {type:'image_url',image_url:{url,detail}} blocks" },
          max_tokens: { type: "number", description: "Max output tokens (default 1024, cap 2048)" },
          response_format: { type: "object", description: 'Optional: {type:"json_object"} or {type:"json_schema",json_schema:{name,schema}}' },
          temperature: { type: "number", description: "Sampling temperature (0-2)" },
          top_p: { type: "number", description: "Nucleus sampling (0-1)" },
          stop: { type: "string", description: "Stop sequence(s)" },
        },
        required: ["messages"],
      },
      output: {
        example: {
          model: "gpt-5.6-terra",
          provider: "openai",
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          choices: [{ message: { role: "assistant", content: "Hello! How can I help you today?" }, finish_reason: "stop" }],
        },
      },
    },
    // The handler's own input checks, run before any payment gate takes a
    // charge (preValidateInput): a model the tier refuses is a 400 there.
    validateInput: (input) => { validateInput(input, "llm-premium"); },
    handler: makeHandler("llm-premium"),
  },
];
