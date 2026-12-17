// Embeddings kit — two tiers of x402-paywalled text embeddings on OpenAI's
// models, over OpenRouter or OpenAI directly (openai-upstream.js: the same
// models, so a vector from either is interchangeable). No key for either → 503.
//
// Tiers:
//   embed        $0.005  — text-embedding-3-small  (32k chars)
//   embed-large  $0.010  — text-embedding-3-large  (32k chars)

import { upstreamErrorDetail } from "./upstream-error-detail.js";
import { upstreamCosts } from "../upstream-costs.js";
import { capturePostHogGatewayUsage } from "../posthog.js";
import { mediaMeterEnabled, setMeterSentinel } from "../gateway-meter.js";

const withMediaMeter = (upstreamUsd, result) => (mediaMeterEnabled() ? setMeterSentinel(result, upstreamUsd) : result);
import { ourKeyRefusedError, readUpstreamBody } from "../upstream-deadline.js";
import { postOpenAi, openAiRoutes } from "./openai-upstream.js";


function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

const TIERS = {
  embed:         { model: "text-embedding-3-small", maxChars: 32_000 },
  "embed-large": { model: "text-embedding-3-large", maxChars: 32_000 },
};

function validateInput(input, tierSlug) {
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) throw bad('"text" is required - the text to embed');
  const cap = TIERS[tierSlug].maxChars;
  if (text.length > cap) {
    throw bad(`Text too long (${text.length} chars). The ${tierSlug} tier allows up to ${cap} chars`);
  }
  return { text };
}

async function callOpenAI(text, tierSlug, req = null) {
  const tier = TIERS[tierSlug];
  if (!openAiRoutes(tier.model).length) throw bad("OpenAI not configured", 503);

  let res;
  try {
    res = await postOpenAi("embeddings", { model: tier.model, body: { model: tier.model, input: text }, req, timeoutMs: 15_000 });
  } catch (e) {
    if (Number.isInteger(e?.statusCode)) throw e;
    throw bad(`OpenAI request failed: ${e.message}`, 504);
  }

  const body = await readUpstreamBody(res);
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw ourKeyRefusedError("Embedding", res.status);
    if (res.status === 429) throw bad("OpenAI rate-limited - retry shortly", 503);
    if (res.status >= 500) throw bad(`OpenAI upstream error (HTTP ${res.status})`, 502);
    // Redact the FULL body BEFORE slicing/parsing (a secret straddling the
    // 200-char cut leaves an unredactable prefix); the route binder returns
    // err.message verbatim to buyers and logs it.
    const msg = upstreamErrorDetail(body, res.status);
    let code = null;
    try { code = JSON.parse(body).error?.code ?? null; } catch {}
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
  try { data = JSON.parse(body); } catch { throw bad("OpenAI returned non-JSON", 502); }
  const embedding = data.data?.[0]?.embedding;
  if (!Array.isArray(embedding) || embedding.length === 0) throw bad("OpenAI returned no embedding - retry", 502);
  const upstreamUsd = recordEmbedSpend(tierSlug, data.usage);

  // The work meter (METERED_MEDIA): an upto, channel or credits buyer settles
  // the tokens embedded, under the price (src/gateway-meter.js).
  return withMediaMeter(upstreamUsd, {
    model: tier.model,
    provider: "openai",
    embedding,
    dimensions: embedding.length,
    usage: {
      total_tokens: data.usage?.total_tokens ?? 0,
    },
  });
}

// The list price of a tier, read from its own tool def so it is never typed twice.
const tierPriceUsd = (slug) => { const t = EMBED_TOOLS.find((x) => x.slug === slug); return t ? Number(String(t.price).replace("$", "")) || 0 : 0; };

/** Embeddings bill input tokens only, at the model's private rate per 1M;
 *  the upstream reports the count. Recorded after every served call into the
 *  same meter and margin event as the /v1 tiers. No rate row, no figure. */
function recordEmbedSpend(tierSlug, usage) {
  try {
    const model = TIERS[tierSlug].model;
    const rate = upstreamCosts().embeddings?.[model];
    const tokens = Number(usage?.prompt_tokens ?? usage?.total_tokens) || 0;
    const upstreamUsd = rate != null && tokens > 0 ? Math.round((tokens / 1e6) * rate * 1e6) / 1e6 : null;
    capturePostHogGatewayUsage({ tier: tierSlug, model, priceUsd: tierPriceUsd(tierSlug), upstreamUsd, promptTokens: tokens, source: "embeddings" });
    return upstreamUsd;
  } catch { return null; /* telemetry must never fail a served response */ }
}

function makeHandler(tierSlug) {
  return async (input, req) => {
    const { text } = validateInput(input, tierSlug);
    return callOpenAI(text, tierSlug, req);
  };
}

const SHARED_TAGS = ["embeddings", "vector", "rag", "semantic-search", "openai"];

export const EMBED_TOOLS = [
  {
    route: "POST /api/embed",
    name: "Text embeddings",
    slug: "embed",
    // The media meter names the served call's amount on an upto payment while METERED_MEDIA is on: the 402 offers upto then (src/payments.js offersUpto).
    uptoSettles: mediaMeterEnabled,
    category: "ai",
    price: "$0.002",
    description:
      "Generate a text embedding vector using OpenAI text-embedding-3-small (1536 dimensions). Ideal for semantic search, RAG, and clustering. No API key needed; pay per call via x402. Text capped at 32k chars.",
    tags: [...SHARED_TAGS, "text-embedding-3-small"],
    discovery: {
      bodyType: "json",
      input: { text: "Agent402 is an open-source x402 tool server." },
      inputSchema: {
        properties: {
          text: { type: "string", maxLength: 32000, description: "Text to embed (max 32,000 chars)" },
        },
        required: ["text"],
      },
      output: {
        example: {
          model: "text-embedding-3-small",
          provider: "openai",
          embedding: [0.0023, -0.0091, 0.0152],
          dimensions: 1536,
          usage: { total_tokens: 12 },
        },
      },
    },
    validateInput: (i) => { validateInput(i, "embed"); },
    handler: makeHandler("embed"),
  },
  {
    route: "POST /api/embed-large",
    name: "Text embeddings (Large)",
    slug: "embed-large",
    // The media meter names the served call's amount on an upto payment while METERED_MEDIA is on: the 402 offers upto then (src/payments.js offersUpto).
    uptoSettles: mediaMeterEnabled,
    category: "ai",
    price: "$0.010",
    description:
      "Generate a text embedding vector using OpenAI text-embedding-3-large (3072 dimensions). Higher accuracy than the small model. Ideal for semantic search, RAG, and clustering. No API key needed; pay per call via x402. Text capped at 32k chars.",
    tags: [...SHARED_TAGS, "text-embedding-3-large", "large"],
    discovery: {
      bodyType: "json",
      input: { text: "Agent402 is an open-source x402 tool server." },
      inputSchema: {
        properties: {
          text: { type: "string", maxLength: 32000, description: "Text to embed (max 32,000 chars)" },
        },
        required: ["text"],
      },
      output: {
        example: {
          model: "text-embedding-3-large",
          provider: "openai",
          embedding: [0.0023, -0.0091, 0.0152],
          dimensions: 3072,
          usage: { total_tokens: 12 },
        },
      },
    },
    validateInput: (i) => { validateInput(i, "embed-large"); },
    handler: makeHandler("embed-large"),
  },
];
