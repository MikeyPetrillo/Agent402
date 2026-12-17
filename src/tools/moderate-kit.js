// Moderation kit — x402-paywalled content moderation via OpenAI.
// Checks text for harmful content categories. Env-gated: missing
// OPENAI_API_KEY → 503.
//
// DIRECT TO OPENAI: no OpenRouter equal. OpenAI models are read through
// OpenRouter wherever it serves the same model on the same endpoint
// (src/tools/openai-upstream.js), but OpenRouter has no moderations endpoint
// and lists no omni-moderation model (its models list and a POST to
// /api/v1/moderations, read 2026-12-04: no such model, 404). Its safety
// models are chat models with another answer shape, so this call stays on
// api.openai.com, under the same day's ceiling (src/upstream-hard-caps.js).

import { assertBeforeCeiling, capByCeiling } from "../run-ceiling.js";
import { upstreamErrorDetail } from "./upstream-error-detail.js";
import { ourKeyRefusedError, readUpstreamBody } from "../upstream-deadline.js";
import { assertModelHere } from "../provider-regions.js";

const MODERATION_MODEL = "omni-moderation-latest";

const OPENAI_KEY = () => (process.env.OPENAI_API_KEY || "").trim();

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

const MAX_TEXT_CHARS = 10_000;

function validateInput(input) {
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) throw bad('"text" is required - the content to check for policy violations');
  if (text.length > MAX_TEXT_CHARS) {
    throw bad(`Text too long (${text.length} chars). Maximum is ${MAX_TEXT_CHARS}`);
  }
  return { text };
}

async function callOpenAI(text) {
  const key = OPENAI_KEY();
  if (!key) throw bad("OpenAI not configured", 503);
  assertModelHere(MODERATION_MODEL);

  let res;
  try {
    assertBeforeCeiling();
    res = await fetch("https://api.openai.com/v1/moderations", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: MODERATION_MODEL, input: text }),
      signal: AbortSignal.timeout(capByCeiling(15_000)),
    });
  } catch (e) {
    if (e?.ceilingCut) throw e;
    throw bad(`OpenAI request failed: ${e.message}`, 504);
  }

  const body = await readUpstreamBody(res);
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw ourKeyRefusedError("Moderation", res.status);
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

  const result = data.results?.[0];
  if (!result) throw bad("OpenAI returned no moderation result", 502);

  return {
    model: data.model || "omni-moderation-latest",
    flagged: result.flagged ?? false,
    categories: result.categories ?? {},
    category_scores: result.category_scores ?? {},
  };
}

export const MODERATE_TOOLS = [
  {
    route: "POST /api/moderate",
    name: "Content moderation",
    slug: "moderate",
    category: "ai",
    price: "$0.002",
    description:
      "Check text for harmful content using OpenAI moderation (omni-moderation-latest). Returns flagged status, category breakdown (harassment, hate, self-harm, sexual, violence, etc.), and confidence scores. No API key needed; pay per call via x402. Text capped at 10k chars.",
    tags: ["moderation", "safety", "content-filter", "ai", "openai", "trust-and-safety"],
    discovery: {
      bodyType: "json",
      input: { text: "This is a perfectly normal sentence about cooking pasta." },
      inputSchema: {
        properties: {
          text: { type: "string", maxLength: 10000, description: "Text to check for policy violations (max 10,000 chars)" },
        },
        required: ["text"],
      },
      output: {
        example: {
          model: "omni-moderation-latest",
          flagged: false,
          categories: {
            harassment: false,
            "harassment/threatening": false,
            hate: false,
            "hate/threatening": false,
            "self-harm": false,
            sexual: false,
            violence: false,
          },
          category_scores: {
            harassment: 0.00012,
            hate: 0.00003,
          },
        },
      },
    },
    validateInput,
    handler: async (input) => {
      const { text } = validateInput(input);
      return callOpenAI(text);
    },
  },
];
