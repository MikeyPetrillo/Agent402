// Unit tests for the OpenAI-compatible x402 LLM gateway — the pure validation
// layer that gates what reaches the paid OpenRouter upstream: model → tier
// routing (incl. bare-name mapping and self-correcting cross-tier errors),
// input/output caps, stream rejection, and the env-gated 503. No network.
process.env.OPENROUTER_TTS_ENABLED = "true"; // modelsList lists the speech models only when the route is on (2026-09-06)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { TIERS, canonicalModel, PREFIX_CANONICAL, meteredQuoteUsd, METERED_MAX_QUOTE_USD, tierAllows, tierFor, validateRequest, modelsList, LLM_GATEWAY_TOOLS, stableStringify, promptCacheKey, promptCacheGet, promptCacheStore, GATEWAY_TIER_BY_PATH, AUTO_RANKINGS, classifyPrompt, validateEmbeddingsRequest, embeddingsCacheKey, EMBEDDINGS_PATH, isEmptyRefusal, tokenizerFactor, NEW_TOKENIZER_FACTOR, costFor, modelCostRows } from "../src/tools/llm-gateway-kit.js";
import { upstreamCosts } from "../src/upstream-costs.js";
import { requireUpstreamCosts } from "./lib/require-upstream-costs.js";
import { urlMatches } from "./lib/url-host.js";
requireUpstreamCosts("test-llm-gateway");
// The private table's own row for an exact prefix (never a literal rate here).
const ROW = (prefix) => modelCostRows().find(([p]) => p === prefix)?.[1];

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };
const throws = (fn, substr, msg) => {
  try { fn(); ok(false, `${msg} (did not throw)`); }
  catch (e) { ok(String(e.message).includes(substr), `${msg} (got: ${String(e.message).slice(0, 90)})`); }
};

const msg1 = (content = "hi") => [{ role: "user", content }];

// Route PostHog captures to the in-memory test sink. Must be set before the
// FIRST handler call in this file — the gateway loads posthog.js lazily on
// first use, and the module freezes its mode at import time.
process.env.POSTHOG_TEST_CAPTURE = "1";

// Bare OpenAI-style names map to OpenRouter ids — drop-in SDK compatibility.
// The ordinary ids below are ones no RETIRING_MODELS entry maps to a
// successor, so each assertion reads the same on any date; an id that does
// retire (gpt-4o-mini, 2027-01-14) is read with the retiring clock pinned on
// each side of its date.
ok(canonicalModel("gpt-6-luna") === "openai/gpt-6-luna", "bare gpt name maps to openai/");
{
  const { setRetiringClockForTest } = await import("../src/tools/llm-gateway-kit.js");
  try {
    setRetiringClockForTest(() => Date.parse("2027-01-13T23:59:59Z"));
    const before = canonicalModel("gpt-4o-mini");
    setRetiringClockForTest(() => Date.parse("2027-01-14T00:00:00Z"));
    const after = canonicalModel("gpt-4o-mini");
    ok(before === "openai/gpt-4o-mini" && after === "openai/gpt-6-luna", `bare gpt-4o-mini maps to openai/gpt-4o-mini the day before its shutdown and to its successor from it (${before}, ${after})`);
  } finally { setRetiringClockForTest(null); }
}
ok(canonicalModel("claude-opus-4") === "anthropic/claude-opus-4", "bare claude name maps to anthropic/");
ok(canonicalModel("gemini-3.5-flash-lite") === "google/gemini-3.5-flash-lite", "bare gemini name maps to google/");
ok(canonicalModel("o3-mini") === "openai/o3-mini", "bare o3 name maps to openai/");
ok(canonicalModel("claude-haiku-4-5-20251001") === "anthropic/claude-haiku-4.5" && canonicalModel("claude-opus-4-6-20260204") === "anthropic/claude-opus-4.6", "Anthropic dated ids (what Claude Code / the SDKs send) resolve to the OpenRouter family id");
// Sonnet 4.5 retired 2026-11-30 (RETIRING_MODELS): its dated id, a stock SDK
// default, resolves past the family id to the successor that serves it.
ok(canonicalModel("claude-sonnet-4-5-20250929") === "anthropic/claude-sonnet-5.5" && canonicalModel("anthropic/claude-sonnet-4.5") === "anthropic/claude-sonnet-5.5", "the retired Sonnet 4.5 dated id resolves to its successor, claude-sonnet-5.5");
ok(canonicalModel("claude-sonnet-5") === "anthropic/claude-sonnet-5" && canonicalModel("claude-opus-5") === "anthropic/claude-opus-5" && canonicalModel("claude-3-5-sonnet-20241022") === "anthropic/claude-3-5-sonnet", "undated ids untouched; legacy claude-3-5-sonnet-<date> only loses the date");
// A family prefix that is not an upstream id resolves to its concrete model
// (2026-08-26: "anthropic/claude-opus" was advertised on /v1/models and
// OpenRouter rejected it verbatim). Bare and OpenRouter forms, any case.
ok(canonicalModel("anthropic/claude-opus") === "anthropic/claude-opus-5.5" && canonicalModel("claude-opus") === "anthropic/claude-opus-5.5" && canonicalModel("Anthropic/Claude-Opus") === "anthropic/claude-opus-5.5", "bare family prefix claude-opus resolves to the concrete claude-opus-5.5");
ok(canonicalModel("x-ai/grok") === "x-ai/grok-4.7" && canonicalModel("grok") === "x-ai/grok-4.7" && canonicalModel("x-ai/grok-4.6") === "x-ai/grok-4.6" && tierAllows("v1-chat-pro", "x-ai/grok-4.6"), "bare x-ai/grok resolves to grok-4.7; grok-4.6 by name is still served on pro");
ok(tierAllows("v1-chat-premium", "anthropic/claude-opus-5") && canonicalModel("anthropic/claude-opus-5") === "anthropic/claude-opus-5", "claude-opus-5 by name is still served on premium as itself");
// 2026-11-12: ids that left a default, fallback or auto rung stay admitted
// where they were, so a caller naming one keeps being served.
for (const [slug, id] of [["v1-chat-nano", "deepseek/deepseek-chat"], ["v1-chat", "deepseek/deepseek-chat"], ["v1-chat-auto", "deepseek/deepseek-chat"], ["v1-chat-grounded", "deepseek/deepseek-chat"], ["v1-chat", "anthropic/claude-haiku-4.5"], ["v1-chat-metered", "anthropic/claude-haiku-4.5"], ["v1-chat-pro", "x-ai/grok-4.6"], ["v1-chat-premium", "anthropic/claude-opus-5"], ["v1-chat-premium", "anthropic/claude-fable-5.1"]]) {
  ok(tierAllows(slug, id), `${id} stays admitted on ${slug}`);
}
ok(canonicalModel("anthropic/claude-opus-5-fast") === "anthropic/claude-opus-5-fast", "a concrete id under the family is left alone");
ok(tierAllows("v1-chat-premium", "anthropic/claude-opus") && tierFor("anthropic/claude-opus") === "v1-chat-premium", "the resolved family id is still premium-allowlisted");
{
  const listed = modelsList().data.map((m) => m.id);
  ok(listed.includes("anthropic/claude-opus-5.5") && !listed.includes("anthropic/claude-opus"), "/v1/models advertises the concrete id, never the bare family prefix");
  const bare = Object.keys(PREFIX_CANONICAL).filter((p) => listed.includes(p));
  ok(bare.length === 0, `no PREFIX_CANONICAL key is listed bare on /v1/models${bare.length ? ` (${bare.join(", ")})` : ""}`);
  ok(Object.values(PREFIX_CANONICAL).every((id) => tierFor(id) !== null), "every canonical target is allowlisted on some tier");
}
ok(canonicalModel("deepseek/deepseek-chat") === "deepseek/deepseek-chat", "OpenRouter ids pass through");

// Tier routing.
ok(tierAllows("v1-chat", "gpt-4o-mini"), "gpt-4o-mini allowed on base tier");
ok(tierAllows("v1-chat", "deepseek/deepseek-chat"), "vendor-family prefix (deepseek/) allowed on base tier");
ok(!tierAllows("v1-chat", "openai/gpt-4o"), "gpt-4o NOT on base tier");
ok(tierAllows("v1-chat-pro", "openai/gpt-4o"), "gpt-4o on pro tier");
ok(tierAllows("v1-chat-premium", "claude-opus-4"), "claude opus on premium tier");
ok(tierFor("openai/gpt-4o") === "v1-chat-pro", "tierFor routes gpt-4o to pro");
ok(tierFor("not-a-real/model") === null, "tierFor null for unknown models");

// gpt-4o must not leak onto the base tier via the gpt-4o-mini prefix rules.
ok(!tierAllows("v1-chat", "openai/gpt-4o-2024-08-06"), "dated gpt-4o snapshot NOT on base tier");
ok(tierAllows("v1-chat", "openai/gpt-4o-mini-2024-07-18"), "dated gpt-4o-mini snapshot on base tier");

// 2026-08 model refresh — every new family resolves to its intended home,
// and gpt-5.6 ids do NOT ride the "openai/gpt-5" prefix (boundary-aware
// matching: "gpt-5" + "-" never matches "gpt-5.6-…").
ok(tierFor("openai/gpt-5.6-luna") === "v1-chat-nano", "gpt-5.6-luna homes on nano");
// gpt-5.6-terra came OFF the base tier 2026-08-28: its list price is over
// that tier's completion bound, so max_price refused every non-flex attempt.
ok(tierFor("openai/gpt-5.6-terra") === null || tierFor("openai/gpt-5.6-terra") !== "v1-chat", `gpt-5.6-terra no longer homes on base (got ${tierFor("openai/gpt-5.6-terra")})`);
ok(!tierAllows("v1-chat", "openai/gpt-5.6-terra"), "the base tier refuses terra rather than sending a request max_price will reject");
ok(TIERS["v1-chat-premium"].prefixes.includes("openai/gpt-6.2-sol") && !TIERS["v1-chat-premium"].prefixes.includes("openai/gpt-5.6-sol") && tierAllows("v1-chat-premium", "openai/gpt-6.2-sol"), "gpt-6.2-sol is on premium in place of gpt-5.6-sol");
ok(tierFor("openai/gpt-5.6-sol") === tierFor("openai/gpt-6.2-sol") && tierAllows("v1-chat-premium", "openai/gpt-5.6-sol") && tierAllows("v1-chat-premium", "openai/gpt-5.6-sol-pro") && canonicalModel("openai/gpt-5.6-sol") === "openai/gpt-6.2-sol" && canonicalModel("openai/gpt-5.6-sol-pro") === "openai/gpt-6.2-sol-pro", "a call naming gpt-5.6-sol or -pro is still admitted on premium and served by its 6.2 twin");
ok(tierFor("anthropic/claude-sonnet-5") === "v1-chat-pro", "claude-sonnet-5 homes on pro via the sonnet prefix");
ok(tierFor("anthropic/claude-opus-5") === "v1-chat-premium", "claude-opus-5 homes on premium via the opus prefix");
ok(tierFor("poolside/laguna-xs-2.1") === "v1-chat-nano", "laguna-xs (retiring) still resolves to nano, through its successor");
ok(!tierAllows("v1-chat-premium", "openai/gpt-5.6-luna-pro") || tierFor("openai/gpt-5.6-luna-pro") === "v1-chat-nano", "luna-pro variant still resolves to nano first");

// validateRequest — happy path clamps and passthrough.
const v = validateRequest({ model: "gpt-6-luna", messages: msg1(), max_tokens: 999999, temperature: 0.2, stream: false }, "v1-chat");
ok(v.model === "openai/gpt-6-luna", "request model canonicalised");
ok(v.max_tokens === TIERS["v1-chat"].maxTokens, "max_tokens clamped to tier cap");
ok(v.temperature === 0.2, "temperature passed through");
ok(!("stream" in v), "stream:false dropped from upstream body");

// Self-correcting cross-tier error names the right endpoint + price.
throws(() => validateRequest({ model: "gpt-4o", messages: msg1() }, "v1-chat"), "/v1/pro/chat/completions", "cross-tier error points at the pro endpoint");
throws(() => validateRequest({ model: "gpt-4o", messages: msg1() }, "v1-chat"), "$0.10", "cross-tier error names the pro price");
throws(() => validateRequest({ model: "made-up-model-9000", messages: msg1() }, "v1-chat"), "/v1/models", "unknown model error points at the models list");

// Hard rejections.
{
  const v = validateRequest({ model: "gpt-4o-mini", messages: msg1(), stream: true, stream_options: { include_usage: true } }, "v1-chat");
  ok(v.stream === true && v.stream_options?.include_usage === true, "stream:true accepted and carried to the upstream body (with stream_options)");
  const nv = validateRequest({ model: "gpt-4o-mini", messages: msg1() }, "v1-chat");
  ok(nv.stream === undefined, "non-stream requests carry no stream flag");
}
throws(() => validateRequest({ model: "gpt-4o-mini", messages: [] }, "v1-chat"), "non-empty", "empty messages rejected");
ok(validateRequest({ messages: msg1() }, "v1-chat").model === "openai/gpt-6-luna", "missing model is served as the tier default (was a 400 until 2026-08-28)");
throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1("x".repeat(40_000)) }, "v1-chat"), "Input too large", "input char cap enforced");
throws(() => validateRequest({ model: "gpt-4o-mini", messages: Array.from({ length: 101 }, () => ({ role: "user", content: "x" })) }, "v1-chat"), "Too many messages", "message count cap enforced");

// Billing-changing model variants are refused with a self-explaining 400:
// ":online" attaches per-request web-search billing outside max_price, and
// ":batch" is the async batch API. Routing-only variants (":nitro") still pass
// the allowlist as before.
{
  const rej = (m) => { try { validateRequest({ model: m, messages: msg1() }, "v1-chat"); return null; } catch (e) { return e; } };
  const on = rej("openai/gpt-6-luna:online");
  ok(on?.statusCode === 400 && /:online/.test(on.message) && /grounded/.test(on.message) && !/billed/.test(on.message) && /openai\/gpt-6-luna"/.test(on.message), `":online" refused with a self-explaining 400 naming the plain id (${on?.message})`);
  const ba = rej("openai/gpt-4o-mini:batch");
  ok(ba?.statusCode === 400 && /:batch/.test(ba.message) && /asynchronous/.test(ba.message), `":batch" refused with a self-explaining 400 (${ba?.message})`);
  ok(rej("openai/gpt-4o-mini:nitro") === null, "routing-only variant :nitro still admitted");
}

// Env-gated 503 before any network I/O (no OPENROUTER_API_KEY in this test env).
delete process.env.OPENROUTER_API_KEY;
const gatewayTool = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat");
await gatewayTool.handler({ model: "gpt-4o-mini", messages: msg1(), max_tokens: 5 }).then(
  () => ok(false, "handler without key must throw"),
  (e) => ok(e.statusCode === 503, `handler without key throws 503 (got ${e.statusCode})`)
);

// Models list — OpenAI-compatible envelope, every tier represented, priced.
const list = modelsList();
ok(list.object === "list" && Array.isArray(list.data) && list.data.length > 10, "models list has OpenAI shape");
ok(list.data.every((m) => m.object === "model" && m.x402?.priceUsd > 0 && m.x402?.endpoint?.startsWith("/v1")), "every model entry carries x402 tier metadata");
ok(new Set(list.data.map((m) => m.x402.tier)).size === 9, "all five chat tiers + grounded + embeddings + images + speech represented");

// Catalog invariants: wallet-only-priced routes at OpenAI wire paths.
ok(LLM_GATEWAY_TOOLS.length === 11, "eleven gateway routes (five chat tiers + grounded + metered, embeddings, rerank, images, speech)");

// Nano tier — priced for loops; nano models keep working on the base tier
// (drop-in callers can overpay) but tierFor leads with the cheapest home.
ok(TIERS["v1-chat-nano"].price === 0.003, "nano tier priced at $0.003");
ok(tierAllows("v1-chat-nano", "gpt-5-nano"), "gpt-5-nano allowed on nano tier");
ok(tierAllows("v1-chat", "gpt-5-nano"), "gpt-5-nano STILL allowed on base tier (non-breaking)");
ok(tierFor("openai/gpt-5-nano") === "v1-chat-nano", "tierFor leads with the nano tier");
ok(!tierAllows("v1-chat-nano", "openai/gpt-4o"), "gpt-4o NOT on nano tier");
ok(tierAllows("v1-chat-nano", "deepseek/deepseek-chat"), "deepseek-chat on nano tier");
{
  const v = validateRequest({ model: "gpt-5-nano", messages: [{ role: "user", content: "hi" }], max_tokens: 99999 }, "v1-chat-nano");
  ok(v.max_tokens === TIERS["v1-chat-nano"].maxTokens, "nano output cap clamps");
}
ok(LLM_GATEWAY_TOOLS.every((t) => t.route.startsWith("POST /v1/")), "routes live at OpenAI wire paths");

// Upstream failover: a provider error on the requested model must not become
// the buyer's 502 when the tier has a fallback chain (payment already settled).
{
  process.env.OPENROUTER_API_KEY = "test-key";
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.model);
    if (body.model === "mistralai/ministral-8b-2512") {
      return { ok: false, status: 502, text: async () => JSON.stringify({ error: { message: "Provider returned error" } }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-1", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }) };
  };
  const nano = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");
  // A NON-flex nano model: a flex-eligible one is tried twice (flex, then default) before the chain.
  const res = await nano.handler({ model: "mistralai/ministral-8b-2512", messages: [{ role: "user", content: "hi" }], max_tokens: 5 });
  ok(res.choices?.[0]?.message?.content === "OK", "failover serves the buyer despite the requested model's provider error");
  ok(res.model === "deepseek/deepseek-v4.1-flash", `response discloses the serving model (got ${res.model})`);
  ok(calls.join(",") === "mistralai/ministral-8b-2512,deepseek/deepseek-v4.1-flash", `tried requested model first, then the chain (got ${calls.join(",")})`);

  // Validation errors must NOT trigger the chain — the buyer's input is wrong.
  calls.length = 0;
  let threw = null;
  try { await nano.handler({ model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }] }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 400 && calls.length === 0, "tier-allowlist 400 throws before any upstream call — no silent substitution");
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// A buyer's reasoning budget is fitted under EACH link's clamped cap: the
// requested model's clamp left room for it, and a fallback that clamps lower
// (pricier output at the same price) must not be sent a budget at or above
// its own cap. Both caps are read from clampToMargin at the table's rates.
{
  process.env.OPENROUTER_API_KEY = "test-key";
  const { clampToMargin } = await import("../src/tools/llm-gateway-kit.js");
  const tier = TIERS["v1-chat-nano"];
  const capOf = (model) => { const b = { model, messages: msg1("hi"), max_tokens: tier.maxTokens, n: 4 }; clampToMargin(b, tier, 0); return b.max_tokens; };
  // The served link: the first nano fallback whose clamp at n=4 sits below the
  // requested model's; every link before it fails.
  const capRequested = capOf("openai/gpt-6-luna");
  const LOWER = tier.fallbacks.find((m) => capOf(m) < capRequested);
  const capFallback = LOWER ? capOf(LOWER) : capRequested;
  ok(capFallback < capRequested, `setup: at n=4 the fallback link clamps lower than the requested model (${capFallback} < ${capRequested})`);
  const budget = capFallback; // under the requested model's cap, at the fallback's
  const outbound = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body); outbound.push(body);
    if (body.model !== LOWER) return { ok: false, status: 502, text: async () => JSON.stringify({ error: { message: "Provider returned error" } }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-fit", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) };
  };
  const nano = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");
  const res = await nano.handler({ model: "openai/gpt-6-luna", messages: msg1("hi"), max_tokens: tier.maxTokens, n: 4, reasoning: { max_tokens: budget } });
  const first = outbound[0], served = outbound.find((b) => b.model === LOWER);
  ok(res.model === LOWER && first?.model === "openai/gpt-6-luna" && first.reasoning?.max_tokens === budget && budget < first.max_tokens && first.max_tokens <= capRequested, `the requested link carries the buyer's budget under its own cap (${first?.reasoning?.max_tokens} under ${first?.max_tokens})`);
  // The served body's own cap (its normalized input estimate may land a token
  // off capOf's): lower than the requested link's, and at or under the budget,
  // so a budget sent unfitted would sit at or above it.
  ok(served && served.max_tokens < first.max_tokens && budget >= served.max_tokens, `setup: the fallback link was clamped lower than the requested one, to at most the budget (${served?.max_tokens} < ${first?.max_tokens}, budget ${budget})`);
  ok(served && Number.isInteger(served.reasoning?.max_tokens) && served.reasoning.max_tokens < served.max_tokens, `the fallback link's budget is refitted under ITS clamped cap (reasoning.max_tokens ${served?.reasoning?.max_tokens} < max_tokens ${served?.max_tokens})`);
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// Timed-out attempts may have generated (and billed) upstream on any rail, so
// a chain walk stops after LLM_MAX_TIMED_OUT_ATTEMPTS of them (default 2)
// instead of starting another; other failures still walk the whole chain.
{
  process.env.OPENROUTER_API_KEY = "test-key";
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body).model);
    const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e;
  };
  const nano = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");
  let threw = null;
  try { await nano.handler({ model: "mistralai/ministral-8b-2512", messages: [{ role: "user", content: "hi" }], max_tokens: 5 }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 504 && calls.length === 2, `two timed-out attempts end the walk with a 504 (attempts ${calls.length})`);
  calls.length = 0;
  process.env.LLM_MAX_TIMED_OUT_ATTEMPTS = "1";
  threw = null;
  try { await nano.handler({ model: "mistralai/ministral-8b-2512", messages: [{ role: "user", content: "hi" }], max_tokens: 5 }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 504 && calls.length === 1, `the limit is configurable (attempts ${calls.length})`);
  delete process.env.LLM_MAX_TIMED_OUT_ATTEMPTS;
  calls.length = 0;
  globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body).model); return { ok: false, status: 502, text: async () => "{}" }; };
  threw = null;
  try { await nano.handler({ model: "mistralai/ministral-8b-2512", messages: [{ role: "user", content: "hi" }], max_tokens: 5 }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 502 && calls.length > 2, `provider errors (no generation) still walk the whole chain (attempts ${calls.length})`);
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// Streaming: stream:true returns an __sse writer; SSE passes through verbatim
// with correct headers; pre-stream provider errors walk the failover chain.
{
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const sseBody = (lines) => ({
    async *[Symbol.asyncIterator]() { for (const l of lines) yield Buffer.from(l); },
  });
  const fakeRes = () => {
    const r = {
      headersSent: false, headers: null, chunks: [], ended: false, listeners: {},
      writeHead(status, headers) { r.headersSent = true; r.status = status; r.headers = headers; },
      flushHeaders() {},
      write(c) { r.chunks.push(String(c)); },
      end() { r.ended = true; },
      on(ev, cb) { r.listeners[ev] = cb; },
    };
    return r;
  };
  const nano = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");

  // Happy path — deepseek streams (it's in the nano allowlist). The upstream
  // final frame carries OpenRouter's billing fields (it always does now, no
  // opt-in): they must be stripped in flight, split across chunks or not.
  const usageFrame = 'data: {"id":"gen-s","model":"deepseek/deepseek-chat","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4,"cost":0.0000049,"is_byok":false,"cost_details":{"upstream_inference_cost":0.000004}}}\n\n';
  let seenStreamBody = null;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seenStreamBody = body;
    ok(body.stream === true, "stream flag reaches the upstream body");
    // Split the usage frame mid-JSON across two chunks on purpose.
    const cut = usageFrame.indexOf('"cost"') + 3;
    return { ok: true, status: 200, body: sseBody(['data: {"choices":[{"delta":{"content":"O"}}]}\n\n', usageFrame.slice(0, cut), usageFrame.slice(cut), "data: [DONE]\n\n"]) };
  };
  const fakeReq = { header: (n) => (n.toLowerCase() === "payment-signature" ? Buffer.from(JSON.stringify({ payload: { authorization: { from: "0xAbCdEf0000000000000000000000000000000001" } } })).toString("base64") : undefined) };
  const streamResult = await nano.handler({ model: "deepseek/deepseek-chat", messages: [{ role: "user", content: "hi" }], stream: true }, fakeReq);
  ok(typeof streamResult.__sse === "function", "stream:true returns the __sse writer sentinel");
  const res1 = fakeRes();
  await streamResult.__sse(res1);
  ok(res1.status === 200 && res1.headers["Content-Type"].startsWith("text/event-stream"), "SSE headers written");
  const streamed = res1.chunks.join("");
  ok(streamed.includes('data: {"choices":[{"delta":{"content":"O"}}]}') && streamed.includes("[DONE]") && res1.ended, "content frames pass through verbatim and the stream ends");
  ok(!/"cost"|cost_details|is_byok/.test(streamed), "OpenRouter billing fields are stripped from the streamed usage frame (even split across chunks)");
  ok(/"usage":\{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4\}/.test(streamed), "standard token counts still reach the streaming buyer");
  ok(typeof seenStreamBody.user === "string" && /^a402:[0-9a-f]{32}$/.test(seenStreamBody.user), `per-buyer user id rides upstream on streams (${seenStreamBody.user})`);

  // An upstream stream that only ever sends keep-alive comments and then
  // closes (measured live: ": OPENROUTER PROCESSING" x N, no data frame) must
  // NOT become a paid 200: no status is written, the __sse writer rejects 502,
  // and the chain moves on. A comment followed by a real frame still serves.
  {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return { ok: true, status: 200, body: sseBody([": OPENROUTER PROCESSING\n\n", ": OPENROUTER PROCESSING\n\n"]) }; };
    const r = await nano.handler({ model: "deepseek/deepseek-chat", messages: [{ role: "user", content: "hi" }], stream: true }, fakeReq);
    const resEmpty = fakeRes();
    let err = null; try { await r.__sse(resEmpty); } catch (e) { err = e; }
    ok(err?.statusCode === 502 && resEmpty.headersSent === false && resEmpty.chunks.length === 0 && resEmpty.ended === false,
      `a comment-only upstream stream is a 502 with nothing written, never a paid empty 200 (got status ${err?.statusCode}, headersSent ${resEmpty.headersSent})`);
    ok(calls >= 2, `the chain was walked after the empty stream (${calls} upstream attempts)`);
    globalThis.fetch = async () => ({ ok: true, status: 200, body: sseBody([": OPENROUTER PROCESSING\n\n", 'data: {"choices":[{"delta":{"content":"O"}}]}\n\n', "data: [DONE]\n\n"]) });
    const r2 = await nano.handler({ model: "deepseek/deepseek-chat", messages: [{ role: "user", content: "hi" }], stream: true }, fakeReq);
    const resOk = fakeRes();
    await r2.__sse(resOk);
    const got = resOk.chunks.join("");
    ok(resOk.status === 200 && got.startsWith(": OPENROUTER PROCESSING") && got.includes('"content":"O"') && got.includes("[DONE]") && resOk.ended, "a keep-alive comment followed by a data frame is served in order, comment included");
  }
  {
    const { _testEventsForTest } = await import("../src/posthog.js");
    await new Promise((r) => setTimeout(r, 20));
    const ev = _testEventsForTest().filter((e) => e.event === "gateway_usage").pop();
    ok(ev?.properties.upstreamUsd === 0.0000049 && ev?.properties.tier === "v1-chat-nano" && ev?.properties.completionTokens === 1, "streams now carry margin telemetry (cost captured from the scrubbed frame)");
  }
  // No req (non-HTTP caller) → no user field; the same payer → the same id.
  globalThis.fetch = async (url, init) => { seenStreamBody = JSON.parse(init.body); return { ok: true, status: 200, body: sseBody(['data: {"choices":[{"delta":{"content":"O"}}]}\n\n', "data: [DONE]\n\n"]) }; };
  await (await nano.handler({ model: "deepseek/deepseek-chat", messages: [{ role: "user", content: "hi" }], stream: true })).__sse(fakeRes());
  ok(seenStreamBody.user === undefined, "no request context → no user field");
  const { upstreamUserId } = await import("../src/tools/llm-gateway-kit.js");
  ok(upstreamUserId(fakeReq) === upstreamUserId(fakeReq) && upstreamUserId(fakeReq) !== upstreamUserId({ header: (n) => (n === "authorization" ? "Payment abc" : undefined) }), "user id is stable per payer and distinct per credential");
  ok(!upstreamUserId(fakeReq).includes("0xAbCdEf"), "the user id is a hash, never the raw wallet");

  // Pre-stream failover: requested model 502s before any bytes → fallback streams.
  const tried = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    tried.push(body.model);
    if (body.model === "mistralai/ministral-8b-2512") return { ok: false, status: 502, text: async () => "provider down" };
    return { ok: true, status: 200, body: sseBody(['data: {"choices":[{"delta":{"content":"O"}}]}\n\n', "data: [DONE]\n\n"]) };
  };
  const res2 = fakeRes();
  await (await nano.handler({ model: "mistralai/ministral-8b-2512", messages: [{ role: "user", content: "hi" }], stream: true })).__sse(res2);
  ok(tried.join(",") === "mistralai/ministral-8b-2512,deepseek/deepseek-v4.1-flash" && res2.ended, `pre-stream failover walks the chain (tried ${tried.join(",")})`);

  // An upstream HTTP 200 whose body is an error with NO output (OpenRouter's
  // shape for a provider rate limit after the response line) is an upstream
  // failure, not an answer: the chain walks, and a chain that ends that way
  // surfaces 503/502 (never a paid empty 200). Measured on the auto tier's own
  // example 2026-09-02.
  {
    const { assertUpstreamBody } = await import("../src/tools/llm-gateway-kit.js");
    let e1 = null; try { assertUpstreamBody({ id: "gen-1", error: { message: "openai/gpt-5.6-luna is temporarily rate-limited upstream. Please retry shortly" } }); } catch (e) { e1 = e; }
    ok(e1?.statusCode === 503 && /rate-limited/.test(e1.message), "200 + {error: rate-limited} + no choices -> 503 (walkable)");
    let e2 = null; try { assertUpstreamBody({ error: { code: 500, message: "provider exploded" } }); } catch (e) { e2 = e; }
    ok(e2?.statusCode === 502, "200 + a non-rate-limit error + no output -> 502");
    let e3 = null; try { assertUpstreamBody({ error: { message: "No endpoints found that support tool use. Try disabling \"exec\". To learn more about provider routing, visit: https://openrouter.ai/docs" } }, { model: "vendor/model-x" }); } catch (e) { e3 = e; }
    ok(e3?.statusCode === 502 && e3?.upstreamRejected === true && /refused this request for vendor\/model-x: No endpoints found that support tool use/.test(e3?.message) && !/https?:/.test(e3?.message), `a provider refusal inside a 200 body is a 502 the chain walks, marked upstreamRejected, naming the model and carrying no link (${e3?.message})`);
    ok(assertUpstreamBody({ error: { message: "partial" }, choices: [{ message: { content: "x" } }] })?.choices?.length === 1, "an error beside real output is returned as-is (partial answers are the buyer's)");
    ok(assertUpstreamBody({ choices: [] })?.choices?.length === 0 && assertUpstreamBody(null) === null, "no error field -> untouched (the empty-refusal / empty-length walks judge those)");
    const walked = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body); walked.push(body.model);
      if (walked.length === 1) return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-1", error: { message: "temporarily rate-limited upstream" } }), headers: { get: () => "application/json" } };
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-2", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), headers: { get: () => "application/json" } };
    };
    const out = await nano.handler({ model: "gpt-5-nano", messages: [{ role: "user", content: "hi" }] }, { header: () => undefined, headers: {}, ip: "127.0.0.1" });
    ok(walked.length === 2 && out?.choices?.[0]?.message?.content === "ok", `a 200-with-error link is walked past, the next link answers (tried ${walked.join(",")})`);
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-x", error: { message: "temporarily rate-limited upstream" } }), headers: { get: () => "application/json" } });
    let all = null; try { await nano.handler({ model: "gpt-5-nano", messages: [{ role: "user", content: "hi" }] }, { header: () => undefined, headers: {}, ip: "127.0.0.1" }); } catch (e) { all = e; }
    ok(all && all.statusCode >= 500 && all.statusCode < 600, `a chain that is rate-limited end to end surfaces ${all?.statusCode}, never a paid empty 200`);
  }

  // Validation still precedes everything: wrong-tier model rejects with 400.
  let threw = null;
  try { await nano.handler({ model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }], stream: true }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 400, "stream requests still validate before any upstream call");

  // The scrubber itself: byte-exact pass-through for non-usage frames, a
  // buffered partial line, and a usage frame with nothing to strip left alone.
  const { createSseUsageScrubber } = await import("../src/tools/llm-gateway-kit.js");
  const sc = createSseUsageScrubber();
  ok(sc.push("data: {\"a\":1}\n\ndata: {\"b\"") === "data: {\"a\":1}\n\n" && sc.push(":2}\n") === "data: {\"b\":2}\n", "complete lines forwarded as-is, partial line held until complete");
  ok(sc.flush() === "" && sc.push("data: [DONE]") === "" && sc.flush() === "data: [DONE]", "flush forwards a trailing unterminated line");
  const clean = 'data: {"usage":{"prompt_tokens":1,"completion_tokens":1}}';
  ok(createSseUsageScrubber().push(clean + "\n") === clean + "\n", "a usage frame with no billing fields passes through byte-for-byte");
  {
    // fetch's body yields Uint8Array chunks (never Buffers): the scrubber must
    // decode them as UTF-8 text, and a multibyte character split across two
    // chunks must survive. Before 2026-08-27 String(Uint8Array) turned every
    // streamed frame into comma-joined digits and the relay never saw "data:".
    const frame = 'data: {"choices":[{"delta":{"content":"héllo"}}]}\n';
    const bytes = new TextEncoder().encode(frame);
    const cut = frame.indexOf("é") + 1; // byte index inside the 2-byte "é"
    const u8 = createSseUsageScrubber();
    const first = u8.push(new Uint8Array(bytes.subarray(0, cut)));
    const rest = u8.push(new Uint8Array(bytes.subarray(cut)));
    ok(first === "" && rest === frame, "Uint8Array chunks decode as UTF-8 text (never comma-joined digits), a split multibyte char is reassembled");
    ok(createSseUsageScrubber().push(new Uint8Array(bytes)) === frame, "a whole Uint8Array frame passes through byte-for-byte");
  }
  // NESTED usage (Responses API final frame) must be scrubbed too - the
  // first scrubber only looked at top-level obj.usage, which would have
  // forwarded response.usage.cost on every streamed /v1/.../responses call.
  let nestedSeen = null;
  const scN = createSseUsageScrubber({ onUsage: (u, cost) => { nestedSeen = { u, cost }; } });
  const nestedOut = scN.push('data: {"type":"response.completed","response":{"id":"r","usage":{"input_tokens":6,"output_tokens":3,"cost":0.0000018,"is_byok":false,"cost_details":{"upstream_inference_cost":0.0000018}}}}\n');
  ok(!/cost|is_byok/.test(nestedOut) && /"input_tokens":6/.test(nestedOut) && nestedSeen?.cost === 0.0000018 && nestedSeen.u.input_tokens === 6, "scrubber strips response.usage billing fields in a Responses completed frame and reports the cost");
  ok(!/cost/.test(createSseUsageScrubber().push('data: {"type":"message_start","message":{"usage":{"input_tokens":1,"cost":0.1}}}\n')), "scrubber strips message.usage billing fields (Anthropic message_start) too");
  // SSE permits "data:" with no space; a format change upstream must not re-open the stream leak.
  const noSpace = createSseUsageScrubber().push('data:{"id":"x","usage":{"prompt_tokens":2,"cost":0.5,"cache_discount":-0.1}}\n');
  ok(!/cost|cache_discount/.test(noSpace) && /"prompt_tokens":2/.test(noSpace), "scrubber handles a 'data:' frame with no space after the colon");

  // Flex-first on eligible links: gemini-3.1-flash-lite (nano allowlist) is
  // tried on flex, falls to default on a capacity error, and only THEN does
  // the chain move on; deepseek (not eligible) never sees service_tier.
  const { flexAttempts, flexEligible, FLEX_MODELS } = await import("../src/tools/llm-gateway-kit.js");
  ok(flexEligible("google/gemini-3.1-flash-lite") && flexEligible("openai/gpt-5.6-luna") && !flexEligible("openai/gpt-4o-mini") && !flexEligible("deepseek/deepseek-chat"), "flex eligibility follows the live-verified table");
  ok(JSON.stringify(flexAttempts(["google/gemini-3.1-flash-lite", "deepseek/deepseek-chat"])) === JSON.stringify([{ model: "google/gemini-3.1-flash-lite", flex: true }, { model: "google/gemini-3.1-flash-lite", flex: false }, { model: "deepseek/deepseek-chat", flex: false }]), "attempts = [flex, default] for eligible links, [default] otherwise");
  process.env.OPENROUTER_FLEX = "off";
  ok(!flexEligible("google/gemini-3.1-flash-lite") && FLEX_MODELS.includes("google/gemini-3.1-flash-lite"), "OPENROUTER_FLEX=off disables flex without touching the table");
  delete process.env.OPENROUTER_FLEX;
  const flexTried = [];
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body); flexTried.push(`${b.model}:${b.service_tier || "default"}`);
    if (b.service_tier === "flex") return { ok: false, status: 503, text: async () => "flex capacity" };
    return { ok: true, status: 200, body: sseBody(['data: {"choices":[{"delta":{"content":"O"}}]}\n\n', "data: [DONE]\n\n"]) };
  };
  const resF = fakeRes();
  await (await nano.handler({ model: "google/gemini-3.1-flash-lite", messages: [{ role: "user", content: "hi" }], stream: true })).__sse(resF);
  ok(flexTried.join(",") === "google/gemini-3.1-flash-lite:flex,google/gemini-3.1-flash-lite:default" && resF.ended, `stream: flex capacity error → same model on default, chain not advanced (tried ${flexTried.join(",")})`);
  flexTried.length = 0;
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body); flexTried.push(`${b.model}:${b.service_tier || "default"}`);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "g", model: b.model, service_tier: b.service_tier || "default", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.0000001 } }) };
  };
  const outF = await nano.handler({ model: "google/gemini-3.1-flash-lite", messages: [{ role: "user", content: "hi" }] });
  ok(flexTried.join(",") === "google/gemini-3.1-flash-lite:flex" && outF.service_tier === "flex", "non-stream: a flex success is served first time, one upstream call");
  {
    const { _testEventsForTest } = await import("../src/posthog.js");
    const ev = _testEventsForTest().filter((e) => e.event === "gateway_usage").pop();
    ok(ev?.properties.serviceTier === "flex", "chat telemetry records the flex tier");
  }
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// Prompt cache: explicit opt-in, normalized keying, opt-in-only writes.
{
  ok(stableStringify({ b: 1, a: [{ y: 2, x: 1 }] }) === stableStringify({ a: [{ x: 1, y: 2 }], b: 1 }), "stableStringify is key-order independent");

  const msgs = [{ role: "user", content: "hi" }];
  const k1 = promptCacheKey("v1-chat-nano", { model: "gpt-5-nano", messages: msgs, cache: true });
  const k2 = promptCacheKey("v1-chat-nano", { cache: true, messages: msgs, model: "openai/gpt-5-nano" });
  ok(k1 && k1 === k2, "model alias + field order collapse to one cache key");
  const k3 = promptCacheKey("v1-chat-nano", { model: "gpt-5-nano", messages: msgs, temperature: 0.7, cache: true });
  ok(k3 !== k1, "sampling params (temperature) change the key");
  ok(promptCacheKey("v1-chat-nano", { model: "gpt-5-nano", messages: msgs, stream: true, cache: true }) === null, "streamed requests are never cacheable");

  promptCacheStore(k1, { id: "gen-cached", choices: [] });
  ok(promptCacheGet(k1)?.id === "gen-cached", "store/get roundtrip");
  ok(promptCacheGet(k3) === null, "different key misses");

  ok(GATEWAY_TIER_BY_PATH["/v1/nano/chat/completions"] === "v1-chat-nano", "path -> tier map covers nano");
  ok(Object.keys(GATEWAY_TIER_BY_PATH).length === 7, "path -> tier map covers the five tiers + grounded + metered");

  // The handler writes the cache ONLY when the buyer opted in.
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    ok(body.cache === undefined, "cache flag never rides to the upstream");
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-fresh", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }) };
  };
  const nano = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");
  const optIn = { model: "deepseek/deepseek-chat", messages: [{ role: "user", content: "cache me" }], cache: true };
  await nano.handler(optIn);
  ok(promptCacheGet(promptCacheKey("v1-chat-nano", optIn))?.id === "gen-fresh", "opted-in success is stored under the normalized key");
  const noOpt = { model: "deepseek/deepseek-chat", messages: [{ role: "user", content: "do not cache me" }] };
  await nano.handler(noOpt);
  ok(promptCacheGet(promptCacheKey("v1-chat-nano", { ...noOpt, cache: true })) === null, "without cache:true nothing is stored");
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// Auto tier — eval-ranked routing: deterministic classification, optional
// model, ranking-as-failover-chain, disclosure, and the tier-ordering lock.
{
  ok(TIERS["v1-chat-auto"].price === 0.01, "auto tier priced at $0.01");
  ok(
    Object.values(AUTO_RANKINGS).every((byCategory) => Object.values(byCategory).every((list) => list.includes("openai/gpt-6-luna"))),
    "every ranking in every quality band contains gpt-6-luna, the terminal model that replaced gpt-4o-mini"
  );

  // Classification is lexical and deterministic.
  ok(classifyPrompt([{ role: "user", content: "Refactor this function:\n```js\nreturn 1\n```" }]) === "code", "code prompts classify as code");
  ok(classifyPrompt([{ role: "user", content: "Solve the equation 3x + 5 = 20 step by step" }]) === "reasoning", "math prompts classify as reasoning");
  ok(classifyPrompt([{ role: "user", content: "x".repeat(9000) }]) === "long", "big plain prompts classify as long");
  ok(classifyPrompt([{ role: "user", content: `Refactor this function:\n\`\`\`js\nreturn 1\n\`\`\`\n${"x".repeat(9000)}` }]) === "code", "code signal outranks raw length");
  ok(classifyPrompt([{ role: "user", content: "What is the capital of France?" }]) === "general", "plain prompts classify as general");
  ok(classifyPrompt("not-an-array") === "general", "malformed messages tolerate as general (validation 400s right after)");

  // Model resolution: omitted or "auto" routes; explicit ranked models honored.
  const noModel = validateRequest({ messages: msg1("What is the capital of France?") }, "v1-chat-auto");
  ok(noModel.model === AUTO_RANKINGS.balanced.general[0], `missing model resolves to the balanced general head (got ${noModel.model})`);
  const autoModel = validateRequest({ model: "auto", messages: msg1("Solve the equation 3x + 5 = 20 step by step") }, "v1-chat-auto");
  ok(autoModel.model === AUTO_RANKINGS.balanced.reasoning[0], "model:'auto' resolves via the classifier");

  // Quality knob: band selection is deterministic, price-neutral, and only
  // valid when the gateway is picking the model.
  ok(validateRequest({ messages: msg1("hello"), quality: "fast" }, "v1-chat-auto").model === AUTO_RANKINGS.fast.general[0], "quality:'fast' resolves from the fast band");
  ok(validateRequest({ messages: msg1("hello"), quality: "best" }, "v1-chat-auto").model === AUTO_RANKINGS.best.general[0], "quality:'best' resolves from the best band");
  ok(validateRequest({ messages: msg1("hello"), quality: "balanced" }, "v1-chat-auto").model === AUTO_RANKINGS.balanced.general[0], "explicit quality:'balanced' matches the default");
  throws(() => validateRequest({ messages: msg1("hello"), quality: "supreme" }, "v1-chat-auto"), "must be one of", "unknown quality rejected with the option list");
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), quality: "best" }, "v1-chat-auto"), "applies only", "quality with an explicit model is rejected, not silently ignored");
  {
    const v = validateRequest({ messages: msg1("hello"), quality: "best" }, "v1-chat-auto");
    ok(v.quality === undefined, "quality never rides to the upstream body");
  }
  ok(validateRequest({ model: "gpt-6-luna", messages: msg1() }, "v1-chat-auto").model === "openai/gpt-6-luna", "explicit ranked model honored on the auto tier");
  throws(() => validateRequest({ model: "openai/gpt-4o", messages: msg1() }, "v1-chat-auto"), "/v1/pro/chat/completions", "off-ranking model still self-corrects to its home tier");
  {
    const v = validateRequest({ messages: msg1(), max_tokens: 99999 }, "v1-chat-auto");
    ok(v.max_tokens === TIERS["v1-chat-auto"].maxTokens, "auto output cap clamps");
  }

  // Ordering lock: the auto tier is listed LAST, so tierFor keeps resolving
  // explicit models to their pre-existing home tiers.
  ok(tierAllows("v1-chat-auto", "qwen/qwen3.8-flash") && tierFor("qwen/qwen3.8-flash") === "v1-chat", "tierFor: qwen3.8-flash (also on auto) keeps the base tier as its home");
  ok(tierFor("deepseek/deepseek-chat") === "v1-chat-nano", "tierFor: deepseek-chat's home stays the nano tier");

  // Handler: routed request uses the category ranking as the failover chain
  // and discloses the decision; explicit-model requests stay unannotated.
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.model);
    if (body.model === AUTO_RANKINGS.balanced.code[0]) return { ok: false, status: 502, text: async () => "provider down" };
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-a", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }) };
  };
  const auto = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-auto");
  const routed = await auto.handler({ messages: [{ role: "user", content: "Refactor this function:\n```js\nreturn 1\n```" }], max_tokens: 5 });
  ok(routed.agent402_router?.category === "code", `routed response discloses the category (got ${routed.agent402_router?.category})`);
  ok(routed.agent402_router?.quality === "balanced", `routed response discloses the default quality (got ${routed.agent402_router?.quality})`);
  ok(routed.agent402_router?.served === AUTO_RANKINGS.balanced.code[1], `provider error walks DOWN the ranking (served ${routed.agent402_router?.served})`);
  ok(calls.join(",") === AUTO_RANKINGS.balanced.code.slice(0, 2).join(","), `chain follows the ranking order (got ${calls.join(",")})`);

  // quality:'fast' code prompt — the chain must come from the fast band.
  calls.length = 0;
  const fastRouted = await auto.handler({ messages: [{ role: "user", content: "Refactor this function:\n```js\nreturn 1\n```" }], quality: "fast", max_tokens: 5 });
  ok(fastRouted.agent402_router?.quality === "fast" && fastRouted.agent402_router?.category === "code", "fast-band routing disclosed");
  ok(calls.join(",") === AUTO_RANKINGS.fast.code[0], `fast band serves its own ranking head (got ${calls.join(",")})`);

  calls.length = 0;
  const explicit = await auto.handler({ model: "gpt-6-luna", messages: msg1(), max_tokens: 5 });
  ok(explicit.agent402_router === undefined, "explicit-model requests carry no router annotation");
  ok(calls.join(",") === "openai/gpt-6-luna", `explicit model goes straight upstream (got ${calls.join(",")})`);
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;

  // Prompt cache composes: model-less requests key on the RESOLVED model, so
  // identical routed requests collapse to one entry and ranking-table changes
  // invalidate cleanly.
  const kAuto1 = promptCacheKey("v1-chat-auto", { messages: msg1("hello there"), cache: true });
  const kAuto2 = promptCacheKey("v1-chat-auto", { cache: true, messages: msg1("hello there") });
  ok(kAuto1 && kAuto1 === kAuto2, "auto-tier cache key is stable without a model field");
  ok(kAuto1 === promptCacheKey("v1-chat-auto", { model: AUTO_RANKINGS.balanced.general[0], messages: msg1("hello there"), cache: true }), "routed and explicit-equivalent requests share one cache entry");
  ok(kAuto1 !== promptCacheKey("v1-chat-auto", { messages: msg1("hello there"), quality: "best", cache: true }), "a quality band that resolves a different model gets its own cache entry");
  ok(GATEWAY_TIER_BY_PATH["/v1/auto/chat/completions"] === "v1-chat-auto", "path -> tier map covers auto");
}

// Upstream price caps: every chat tier declares a maxPrice catastrophe bound,
// it rides to OpenRouter as provider.max_price on every call (stream included),
// and a buyer-supplied provider object can never replace it.
{
  const chatTiers = Object.entries(TIERS);
  ok(chatTiers.every(([, t]) => t.maxPrice && t.maxPrice.prompt > 0 && t.maxPrice.completion > 0), "every chat tier carries a positive maxPrice bound");

  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-p", model: seen.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }) };
  };
  const nano = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");
  await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 5 });
  ok(seen.provider?.max_price?.prompt === TIERS["v1-chat-nano"].maxPrice.prompt, "non-stream upstream call carries the tier's provider.max_price");

  // A buyer-sent provider object must not replace the cap.
  seen = null;
  await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 5, provider: { max_price: { prompt: 999999, completion: 999999 } } });
  ok(seen.provider?.max_price?.completion === TIERS["v1-chat-nano"].maxPrice.completion, "buyer-supplied provider cannot loosen the cap");

  // Stream path carries it too.
  seen = null;
  globalThis.fetch = async (url, init) => {
    seen = JSON.parse(init.body);
    return { ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { yield Buffer.from('data: {"choices":[{"delta":{"content":"O"}}]}\n\ndata: [DONE]\n\n'); } } };
  };
  const streamRes = { headersSent: false, writeHead() { this.headersSent = true; }, flushHeaders() {}, write() {}, end() {}, on() {} };
  await (await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), stream: true })).__sse(streamRes);
  ok(seen.provider?.max_price?.prompt === TIERS["v1-chat-nano"].maxPrice.prompt, "streamed upstream call carries the tier's provider.max_price");
  ok(seen.usage === undefined, "streams never request usage accounting (cost would ride the buyer's raw SSE)");
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// zdr — zero-data-retention provider routing: the ONE provider field a buyer
// may set. Rides upstream as provider.zdr next to the server-owned max_price
// cap; part of the normalized body so zdr/non-zdr never share a cache entry.
{
  const withZdr = validateRequest({ model: "gpt-4o-mini", messages: msg1(), zdr: true }, "v1-chat");
  ok(withZdr.zdr === true, "top-level zdr:true lands in the normalized body");
  ok(validateRequest({ model: "gpt-4o-mini", messages: msg1(), provider: { zdr: true } }, "v1-chat").zdr === true, "provider.zdr form accepted too");
  ok(validateRequest({ model: "gpt-4o-mini", messages: msg1(), zdr: false }, "v1-chat").zdr === undefined, "zdr:false is a no-op");
  ok(validateRequest({ model: "gpt-4o-mini", messages: msg1(), zdr: "yes" }, "v1-chat").zdr === undefined, "non-boolean zdr never sneaks in");
  ok(promptCacheKey("v1-chat", { model: "gpt-4o-mini", messages: msg1(), zdr: true }) !== promptCacheKey("v1-chat", { model: "gpt-4o-mini", messages: msg1() }),
    "zdr and non-zdr requests get distinct cache entries");

  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-z", model: seen.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }) };
  };
  const nano = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");
  await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 5, provider: { zdr: true, max_price: { prompt: 999999, completion: 999999 } } });
  ok(seen.provider?.zdr === true, "zdr rides upstream as provider.zdr");
  ok(seen.provider?.max_price?.prompt === TIERS["v1-chat-nano"].maxPrice.prompt, "zdr cannot loosen the server-owned price cap");
  ok(!("zdr" in seen) || seen.zdr === undefined, "top-level zdr is stripped from the outbound body");

  seen = null;
  globalThis.fetch = async (url, init) => {
    seen = JSON.parse(init.body);
    return { ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { yield Buffer.from('data: {"choices":[{"delta":{"content":"O"}}]}\n\ndata: [DONE]\n\n'); } } };
  };
  const streamRes = { headersSent: false, writeHead() { this.headersSent = true; }, flushHeaders() {}, write() {}, end() {}, on() {} };
  await (await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), stream: true, zdr: true })).__sse(streamRes);
  ok(seen.provider?.zdr === true && seen.provider?.max_price, "streamed calls carry zdr AND the price cap");

  // Prompt-cache levers (2026-08-19): top-level cache_control rides by
  // default, session_id = the per-buyer id (sticky provider routing so
  // implicit/explicit caches get hit), provider.sort:"price" on the budget
  // tiers only. All call-time: never in the normalized body / cache key.
  const { cacheControlPref, cacheWriteFactor, worstCaseUpstreamCost, validateRequest: vr } = await import("../src/tools/llm-gateway-kit.js");
  ok(JSON.stringify(cacheControlPref({})) === '{"type":"ephemeral"}' && cacheControlPref({ cache_control: false }) === null && cacheControlPref({ cache_control: null }) === null, "cache_control defaults on (ephemeral), false/null turns it off");
  for (const badCc of [{ type: "ephemeral", ttl: "1h" }, { type: "persistent" }, "yes", 1]) {
    let e = null; try { cacheControlPref({ cache_control: badCc }); } catch (x) { e = x; }
    ok(e?.statusCode === 400 && /cache_control/.test(e.message), `cache_control ${JSON.stringify(badCc)} -> self-explaining 400 (${e?.message?.slice(0, 60)})`);
  }
  ok(cacheWriteFactor("anthropic/claude-sonnet-5") === 1.25 && cacheWriteFactor("openai/gpt-4o-mini") === 1 && cacheWriteFactor("deepseek/deepseek-chat") === 1, "cache-write factor: 1.25x on Anthropic input, 1x elsewhere");
  {
    const b = { model: "anthropic/claude-sonnet-5", messages: msg1(), max_tokens: 64 };
    const withCache = worstCaseUpstreamCost(b, TIERS["v1-chat-premium"]);
    const plain = (withCache.inTokens / 1e6) * withCache.cost.prompt;
    // TWO factors, not one: the Anthropic cache-write premium and the newer
    // tokenizer Claude 4.7 and later use, which counts more tokens for the same
    // text than the o200k count this clamp does. Dropping either makes the bound dishonest in
    // the unsafe direction.
    ok(Math.abs(withCache.inUsd - plain * 1.25 * NEW_TOKENIZER_FACTOR) < 1e-12, "worst-case input prices BOTH the cache write (1.25x) and the newer tokenizer (the clamp stays an honest bound)");
    ok(tokenizerFactor("anthropic/claude-sonnet-4.6") === 1 && tokenizerFactor("anthropic/claude-opus-4.6") === 1 && tokenizerFactor("openai/gpt-4o") === 1,
      "models on the OLD tokenizer, and every non-Anthropic model, take no correction");
    ok(tokenizerFactor("anthropic/claude-opus-5") === NEW_TOKENIZER_FACTOR && tokenizerFactor("anthropic/claude-sonnet-5") === NEW_TOKENIZER_FACTOR,
      "Claude 4.7 and later take the newer-tokenizer correction");
  }
  ok(JSON.stringify(vr({ model: "deepseek/deepseek-chat", messages: msg1(), cache_control: false }, "v1-chat-nano")) === JSON.stringify(vr({ model: "deepseek/deepseek-chat", messages: msg1() }, "v1-chat-nano")), "cache_control never reaches the normalized body (same cache key either way)");
  seen = null;
  globalThis.fetch = async (url, init) => {
    seen = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-c", model: seen.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0001, cache_discount: -0.00005 } }) };
  };
  const fakeReqC = { header: (n) => (n === "payment-signature" ? Buffer.from(JSON.stringify({ payload: { authorization: { from: "0xAbCdEf0000000000000000000000000000000001" } } })).toString("base64") : undefined) };
  const outC = await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 5 }, fakeReqC);
  ok(seen.cache_control?.type === "ephemeral" && typeof seen.session_id === "string" && seen.session_id === seen.user && seen.session_id.startsWith("a402:"), `default outbound carries cache_control ephemeral + session_id = the per-buyer id (${seen.session_id?.slice(0, 12)}...)`);
  ok(seen.provider?.sort === "price", "nano (budget tier) asks for the cheapest provider under the cap");
  ok(outC.usage && !("cache_discount" in outC.usage) && !("cost" in outC.usage), "cache_discount is stripped with the other billing fields");
  seen = null;
  await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 5, cache_control: false }, fakeReqC);
  ok(!("cache_control" in seen) || seen.cache_control === undefined, "cache_control:false -> no cache_control upstream");
  seen = null;
  const pro = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-pro");
  await pro.handler({ model: "openai/gpt-4o", messages: msg1(), max_tokens: 5 }, fakeReqC);
  ok(seen.provider?.sort === undefined && seen.provider?.max_price, "pro tier does NOT sort by price (a quantized provider is a buyer-visible quality change); cap still rides");
  {
    // A base call naming no model reaches the upstream as gpt-6-luna under
    // base's caps and output budget, and the answer names the default.
    const base = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat");
    seen = null;
    const outB = await base.handler({ messages: msg1(), max_tokens: 2048 }, fakeReqC);
    ok(seen?.model === "openai/gpt-6-luna" && seen.max_tokens > TIERS["v1-chat-nano"].maxTokens && outB.agent402_default_model === "openai/gpt-6-luna" && outB.agent402_tier === undefined, `base, no model: upstream gpt-6-luna at base's output budget (${seen?.model}, max_tokens ${seen?.max_tokens}), named as the default`);
    seen = null;
    await pro.handler({ messages: msg1(), max_tokens: 64 }, fakeReqC);
    ok(seen?.model === "openai/gpt-6.1-terra", `pro, no model: upstream gpt-6.1-terra (${seen?.model})`);
  }
  process.env.OPENROUTER_PROVIDER_SORT = "off";
  seen = null;
  await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 5 }, fakeReqC);
  ok(seen.provider?.sort === undefined, "OPENROUTER_PROVIDER_SORT=off disables price sort");
  delete process.env.OPENROUTER_PROVIDER_SORT;
  {
    const { createSseUsageScrubber: mkScrub } = await import("../src/tools/llm-gateway-kit.js");
    const sc = mkScrub();
    const line = 'data: {"usage":{"prompt_tokens":1,"completion_tokens":1,"cost":0.001,"cache_discount":-0.0002}}\n';
    ok(!sc.push(line).includes("cache_discount"), "stream scrubber strips cache_discount too");
  }

  // Reasoning defaults + wire compat (2026-08-19). Measured live: gpt-5-nano at
  // max_tokens 64/256 with default or "low" effort -> finish_reason "length",
  // EMPTY content (a paid empty answer); "minimal" answered.
  // The nano link below is gemini-3.1-flash-lite: an exact-id row with the
  // same efforts (minimal..high), minimal by default on nano, and no upstream
  // expiration date (gpt-5-nano, the first stand-in, retires 2026-12-11).
  const { validateReasoning, defaultReasoningFor, isEmptyLength, REASONING_MODELS, reasoningProfile } = await import("../src/tools/llm-gateway-kit.js");
  ok(REASONING_MODELS.length >= 6 && REASONING_MODELS.every((r) => (r.id || r.prefix) && Array.isArray(r.efforts) && r.efforts.length), "reasoning table has entries with efforts");
  ok(reasoningProfile("google/gemini-3.5-flash-lite").id === "google/gemini-3.5-flash-lite" && reasoningProfile("google/gemini-3.5-flash").id === "google/gemini-3.5-flash" && reasoningProfile("google/gemini-3.1-flash-lite-image") === null && reasoningProfile("google/gemini-3.1-flash-lite:batch")?.id === "google/gemini-3.1-flash-lite" && reasoningProfile("openai/gpt-5.6-terra-pro")?.prefix === "openai/gpt-5.6-terra", "exact-id rows never bleed into sibling models (flash-lite-image), :variants match, family prefix rows match the family");
  ok(JSON.stringify(defaultReasoningFor("google/gemini-3.1-flash-lite", "v1-chat-nano")) === '{"effort":"minimal"}' && JSON.stringify(defaultReasoningFor("openai/gpt-5.6-luna", "v1-chat-auto")) === '{"effort":"low"}' && JSON.stringify(defaultReasoningFor("anthropic/claude-sonnet-5", "v1-chat-pro")) === '{"effort":"low"}' && defaultReasoningFor("anthropic/claude-opus-5", "v1-chat-premium") === null && defaultReasoningFor("deepseek/deepseek-chat", "v1-chat-nano") === null, "default effort: budget tiers lowest non-none, pro low, premium model default, non-reasoning models untouched");
  ok(JSON.stringify(validateReasoning({ reasoning_effort: "low" }, TIERS["v1-chat-nano"])) === '{"effort":"low"}' && validateReasoning({}, TIERS["v1-chat-nano"]) === undefined, "reasoning_effort (OpenAI wire) folds into reasoning.effort; absent -> undefined");
  for (const badR of [{ reasoning: { effort: "ultra" } }, { reasoning: { budget: 5 } }, { reasoning: { max_tokens: 99999 } }, { reasoning: "low" }]) {
    let e = null; try { validateReasoning(badR, TIERS["v1-chat-nano"]); } catch (x) { e = x; }
    ok(e?.statusCode === 400 && /reasoning/.test(e.message), `reasoning ${JSON.stringify(badR.reasoning)} -> self-explaining 400 (${e?.message?.slice(0, 50)})`);
  }
  ok(vr({ model: "deepseek/deepseek-chat", messages: msg1(), max_completion_tokens: 77 }, "v1-chat-nano").max_tokens === 77, "max_completion_tokens (newer OpenAI SDKs) is honoured as the output cap");
  ok(promptCacheKey("v1-chat-nano", { model: "google/gemini-3.1-flash-lite", messages: msg1(), reasoning: { effort: "high" } }) !== promptCacheKey("v1-chat-nano", { model: "google/gemini-3.1-flash-lite", messages: msg1() }), "a buyer reasoning preference is part of the cache key (it changes the answer)");
  // outbound: default injected per link, buyer preference wins, non-reasoning link carries none
  seen = null;
  const seenAll = [];
  globalThis.fetch = async (url, init) => {
    seen = JSON.parse(init.body); seenAll.push(seen);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-r", model: seen.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) };
  };
  await nano.handler({ model: "google/gemini-3.1-flash-lite", messages: msg1(), max_tokens: 64 }, fakeReqC);
  ok(seen.reasoning?.effort === "minimal", "gemini-3.1-flash-lite on nano gets reasoning.effort minimal by default");
  // The default model takes the tier's full output cap (the clamp's budget holds a settlement, so a dearer model's cap is lower).
  const fitOut = await nano.handler({ model: "openai/gpt-6-luna", messages: msg1(), max_tokens: TIERS["v1-chat-nano"].maxTokens, reasoning: { effort: "high", exclude: true } }, fakeReqC);
  ok(seen.reasoning?.effort === "high" && seen.reasoning?.exclude === true && fitOut.agent402_reasoning_adjusted === undefined, "a buyer reasoning object that fits its cap rides through unchanged, with no adjustment field");
  const smallOut = await nano.handler({ model: "google/gemini-3.1-flash-lite", messages: msg1(), max_tokens: 64, reasoning: { effort: "high", exclude: true } }, fakeReqC);
  ok(seen.reasoning?.effort === "low" && seen.reasoning?.exclude === true && seen.max_tokens === 64 && JSON.stringify(smallOut.agent402_reasoning_adjusted) === '{"field":"reasoning.effort","requested":"high","used":"low","reason":"max_tokens"}', `a buyer effort too high for a small cap is sent at the fitted effort and disclosed (${JSON.stringify(smallOut.agent402_reasoning_adjusted)})`);
  await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 64 }, fakeReqC);
  ok(seen.reasoning === undefined && seen.plugins === undefined && seen.provider?.require_parameters === undefined, "non-reasoning, unstructured call: no reasoning, no plugins, no require_parameters");
  const rf = { type: "json_schema", json_schema: { name: "a", strict: true, schema: { type: "object", properties: { x: { type: "string" } }, required: ["x"], additionalProperties: false } } };
  await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 64, response_format: rf }, fakeReqC);
  ok(seen.provider?.require_parameters === true && JSON.stringify(seen.plugins) === '[{"id":"response-healing"}]' && seen.provider?.max_price, "json_schema: require_parameters + response-healing plugin (cap still rides)");
  seen = null;
  await (await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), response_format: rf, stream: true }, fakeReqC)).__sse({ headersSent: false, writeHead() { this.headersSent = true; }, flushHeaders() {}, write() {}, end() {}, on() {} }).catch(() => {});
  ok(seen && seen.provider?.require_parameters === true && seen.plugins === undefined, "streamed json_schema: require_parameters yes, response-healing (non-stream only) no");
  // paid-empty guard: "length" + empty content walks the chain; end-to-end empty -> 502
  ok(isEmptyLength({ choices: [{ finish_reason: "length", message: { role: "assistant", content: "" } }] }) && !isEmptyLength({ choices: [{ finish_reason: "length", message: { content: "partial" } }] }) && !isEmptyLength({ choices: [{ finish_reason: "stop", message: { content: "" } }] }), "isEmptyLength: only length + nothing said");
  seenAll.length = 0;
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body); seenAll.push(b.model);
    const empty = b.model === "google/gemini-3.1-flash-lite";
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-e", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: empty ? "" : "answer" }, finish_reason: empty ? "length" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 64, completion_tokens_details: { reasoning_tokens: empty ? 64 : 0 } } }) };
  };
  const outE = await nano.handler({ model: "google/gemini-3.1-flash-lite", messages: msg1(), max_tokens: 64 }, fakeReqC);
  ok(outE.choices[0].message.content === "answer" && JSON.stringify(seenAll) === JSON.stringify(["google/gemini-3.1-flash-lite", "deepseek/deepseek-v4.1-flash"]), `a length+empty answer is never served: the chain walked on, and the same model's default-tier retry was skipped (tried ${seenAll.join(" -> ")})`);
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-e2", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" }], usage: { prompt_tokens: 1, completion_tokens: 64 } }) };
  };
  await nano.handler({ model: "google/gemini-3.1-flash-lite", messages: msg1(), max_tokens: 64 }, fakeReqC).then(
    () => ok(false, "an end-to-end empty chain must not serve"),
    (e) => ok(e.statusCode === 502 && /no content within the output cap/.test(e.message), `chain empty end-to-end -> 502 (settlement cancelled), self-explaining (${e.message.slice(0, 60)})`),
  );
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// Tools guard — only OpenAI function tools pass. OpenRouter's server-side
// tool types (openrouter:subagent delegates to up to 10 worker models billed
// at their own rates; openrouter:advisor consults pricier models) create
// upstream spend bounded by neither max_tokens nor provider.max_price, so a
// buyer smuggling one through the verbatim `tools` passthrough would buy
// work the flat per-call price never covered. The guard is proven at the
// HANDLER (the caller path), not only on validateRequest — a green
// validateRequest test alone could hide a handler that skips validation.
{
  const fnTool = { type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } };
  const v = validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [fnTool] }, "v1-chat");
  ok(Array.isArray(v.tools) && v.tools[0].function.name === "get_weather", "function tools still pass through verbatim");
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [{ type: "openrouter:subagent" }] }, "v1-chat"), "agent402:*", "openrouter:subagent rejected with the reason");
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [{ type: "openrouter:advisor" }] }, "v1-chat"), "function", "openrouter:advisor rejected, error names the accepted shape");
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [fnTool, { type: "openrouter:subagent" }] }, "v1-chat"), "agent402:*", "one bad entry poisons the whole array - no partial acceptance");
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [{ type: "function" }] }, "v1-chat"), "function", "type:function without a function object rejected");
  // Tool NAMESPACES (2026-09-10): one buyer sent ~130 of these to /v1/metered
  // on 09-09 and was refused every time. A namespace flattens into its function
  // tools with the namespace context folded into each description; nested
  // functions may be Responses-shaped or chat-shaped; nothing else nests.
  {
    const ns = { type: "namespace", name: "crm", description: "CRM tools", tools: [
      { type: "function", name: "get_customer", description: "Fetch a customer.", parameters: { type: "object", properties: {} } },
      { type: "function", function: { name: "list_orders", parameters: { type: "object" } } },
    ] };
    const v = validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [ns, fnTool] }, "v1-chat-metered");
    ok(Array.isArray(v.tools) && v.tools.length === 3 && v.tools.every((t) => t.type === "function" && t.function?.name), "a namespace flattens into its function tools beside the plain ones (2 + 1 = 3 function entries outbound)");
    ok(v.tools[0].function.name === "get_customer" && v.tools[0].function.description === "[crm] CRM tools. Fetch a customer." && v.tools[0].function.parameters?.type === "object", "a Responses-shaped nested function keeps its name and parameters; the description carries the namespace name and description first");
    ok(v.tools[1].function.name === "list_orders" && v.tools[1].function.description === "[crm] CRM tools.", "a chat-shaped nested function ({function:{...}}) is read too; with no own description only the namespace context remains");
    ok(!v.tools.some((t) => t.type === "namespace"), "no namespace entry survives to the outbound body (OpenRouter's support for the type is unverified; the model sees plain function tools)");
    const tc = validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [ns], tool_choice: { type: "function", function: { name: "get_customer" } } }, "v1-chat-metered");
    ok(tc.tool_choice?.function?.name === "get_customer", "tool_choice may name a function that came from a namespace");
    throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [{ type: "namespace", name: "crm", tools: [{ type: "custom", name: "x" }] }] }, "v1-chat-metered"), "custom", "a non-function tool nested in a namespace is refused by name, never dropped");
    throws(() => validateRequest({ model: "gpt-4o", messages: msg1(), tools: [{ type: "namespace", name: "crm", tools: [{ type: "openrouter:web_search" }] }] }, "v1-chat-pro"), "not served inside a namespace", "a server tool cannot ride inside a namespace even on a tier that sells it at the top level");
    throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [{ type: "namespace", name: "crm", tools: [] }] }, "v1-chat-metered"), "non-empty", "an empty namespace is refused");
    throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [{ type: "namespace", name: "bad name!", tools: [{ type: "function", name: "f" }] }] }, "v1-chat-metered"), "namespace name", "a namespace name outside [A-Za-z0-9_.-] is refused");
    ok(validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [ns] }, "v1-chat").tools.length === 2, "namespaces work on the flat tiers too (they are ordinary function tools once flattened)");
  }
  // A flat-tier answer discloses what the same call would have cost metered
// (2026-09-11). Measured over 30 days: the flat tier took 402 outside
// settlements against ONE metered, though metered is cheaper at every sampled
// size - and we already point at metered from /v1/models, the guides, /docs,
// /pricing and the wrong-tier 400. An OpenAI SDK lands on /v1/chat/completions
// by convention; a number in the response is the only pointer a default reads.
{
  const { meteredHintFor } = await import("../src/tools/llm-gateway-kit.js");
  const norm = (chars, mt, tier = "v1-chat", model = "gpt-4o-mini") => validateRequest({ model, messages: [{ role: "user", content: "x".repeat(chars) }], max_tokens: mt }, tier);
  const h = meteredHintFor(norm(200, 256), "v1-chat");
  ok(h && h.endpoint === "/v1/metered/chat/completions" && h.wouldHaveCostUsd < h.youPaidUsd, "a small flat call discloses the metered quote, under what it paid");
  ok(h.youPaidUsd === 0.02 && h.wouldHaveCostUsd >= 0.001, "it names what the buyer actually paid and never quotes below the settlement floor");
  ok(/base URL/.test(h.note), "and says how to switch");
  ok(!/body and settles actual usage/.test(h.note) && /upto payer settles actual usage plus the per-request fixed part the quote carries/.test(h.note) && /credits key is debited actual usage/.test(h.note) && /exact payer pays that quote/.test(h.note) && /card payment adds the processor fee/.test(h.note), "and scopes settle-actual to upto and credits, naming what exact and card pay");
  ok(meteredHintFor(norm(200, 256), "v1-chat-metered") === null, "the metered tier never hints at itself");
  const big = validateRequest({ model: "gpt-4o-mini", messages: [{ role: "user", content: "x".repeat(20000) }], max_tokens: 1024 }, "v1-chat");
  ok(meteredHintFor(big, "v1-chat") === null, "a body over the size bound is skipped rather than doubling the tokenizer run - an absent field claims nothing");
  // Honesty: on the cheapest flat tier the hint is either absent or a real saving.
  const nano = norm(200, 256, "v1-chat-nano", "openai/gpt-5.6-luna");
  const nh = meteredHintFor(nano, "v1-chat-nano");
  ok(nh === null || nh.wouldHaveCostUsd <= 0.003 * 0.75, "on the cheapest flat tier it either stays silent or the saving is real");
}
// Per-tier message cap (2026-09-10): the flat tiers keep 100 as a size
  // guard; the metered tier is quoted from the body, so an agent session of
  // hundreds of turns is served there, and the flat-tier refusal names it.
  {
    const many = (n) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x" }));
    ok(validateRequest({ model: "gpt-4o-mini", messages: many(500) }, "v1-chat-metered").messages.length === 500, "the metered tier accepts 500 messages");
    throws(() => validateRequest({ model: "gpt-4o-mini", messages: many(1001) }, "v1-chat-metered"), "Maximum is 1000", "the metered tier still caps at 1000 (the body limit and maxInputChars bound the rest)");
    throws(() => validateRequest({ model: "gpt-4o-mini", messages: many(101) }, "v1-chat"), "/v1/metered/chat/completions allows 1000", "a flat tier's 100-message refusal names the metered route that would serve it");
  }
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: "web" }, "v1-chat"), "array", "non-array tools rejected");
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [] }, "v1-chat"), "non-empty", "empty tools array rejected, not silently passed");

  // tool_choice mirrors the guard - only the OpenAI wire shapes pass.
  for (const good of ["none", "auto", "required"]) {
    ok(validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [fnTool], tool_choice: good }, "v1-chat").tool_choice === good, `tool_choice "${good}" passes`);
  }
  ok(validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [fnTool], tool_choice: { type: "function", function: { name: "get_weather" } } }, "v1-chat").tool_choice.function.name === "get_weather", "named function tool_choice passes");
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [fnTool], tool_choice: { type: "openrouter:subagent" } }, "v1-chat"), "tool_choice", "server-tool tool_choice rejected");
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [fnTool], tool_choice: "any" }, "v1-chat"), "tool_choice", "unknown string tool_choice rejected");
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), tools: [fnTool], tool_choice: { type: "function" } }, "v1-chat"), "tool_choice", "function tool_choice without a name rejected");

  // Caller path: the handler must refuse BEFORE any upstream fetch.
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; throw new Error("unexpected upstream fetch"); };
  const base = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat");
  try {
    await base.handler({ model: "gpt-4o-mini", messages: msg1(), tools: [{ type: "openrouter:subagent" }] });
    ok(false, "handler accepted a server-side tool type");
  } catch (e) {
    ok(e.statusCode === 400 && String(e.message).includes("agent402:*"), `handler 400s on server-side tools (got ${e.statusCode}: ${String(e.message).slice(0, 60)})`);
  }
  ok(fetches === 0, "...and made zero upstream fetches doing it");
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// Refusal walk — a safety-classifier refusal is an HTTP 200 with no content
// (Claude 5-class models via OpenRouter). The chain must walk it like a
// provider error; a refusal WITH partial content is served as-is; a chain
// that refuses end-to-end surfaces 502 (settlement cancelled - nobody pays
// for an empty answer).
{
  const refusal = (model) => JSON.stringify({ id: "gen-r", model, choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "content_filter", native_finish_reason: "refusal" }] });
  ok(isEmptyRefusal(JSON.parse(refusal("m"))), "empty content_filter/refusal detected");
  ok(!isEmptyRefusal({ choices: [{ message: { content: "partial answer" }, finish_reason: "content_filter" }] }), "refusal WITH content is not walkable - the buyer gets the partial");
  ok(!isEmptyRefusal({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }), "empty content with a normal finish_reason is not a refusal");
  ok(!isEmptyRefusal({ choices: [{ message: { content: "", tool_calls: [{ id: "t1" }] }, finish_reason: "content_filter" }] }), "tool_calls count as content");

  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.model);
    if (calls.length === 1) return { ok: true, status: 200, text: async () => refusal(body.model) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-s", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }) };
  };
  const auto = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-auto");
  const served = await auto.handler({ messages: [{ role: "user", content: "hello" }], max_tokens: 5 });
  ok(calls.length === 2 && served.choices[0].message.content === "OK", `refusal walks the chain and the next model serves (${calls.join(" -> ")})`);

  // Whole chain refuses -> 502, never a paid empty 200.
  calls.length = 0;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.model);
    return { ok: true, status: 200, text: async () => refusal(body.model) };
  };
  try {
    await auto.handler({ messages: [{ role: "user", content: "hello" }], max_tokens: 5 });
    ok(false, "all-refused chain returned a 200");
  } catch (e) {
    ok(e.statusCode === 502 && String(e.message).includes("safety"), `all-refused chain surfaces 502 after walking every link (${calls.length} links tried)`);
  }
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// Margin telemetry: non-stream calls request OpenRouter usage accounting, the
// exact upstream cost is captured for the operator and STRIPPED before the
// response reaches the buyer (or the prompt cache).
{
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = JSON.parse(init.body);
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        id: "gen-u", model: seen.model,
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.00042, cost_details: { upstream_inference_cost: 0.0004 }, is_byok: false },
      }),
    };
  };
  const nano = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");
  const out = await nano.handler({ model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 5, cache: true });
  ok(seen.usage?.include === true, "non-stream upstream call requests usage accounting");
  ok(out.usage.prompt_tokens === 10 && out.usage.total_tokens === 15, "standard token counts still reach the buyer");
  ok(out.usage.cost === undefined && out.usage.cost_details === undefined && out.usage.is_byok === undefined, "upstream cost never reaches the buyer");
  const cached = promptCacheGet(promptCacheKey("v1-chat-nano", { model: "deepseek/deepseek-chat", messages: msg1(), max_tokens: 5, cache: true }));
  ok(cached && cached.usage.cost === undefined, "the cached copy is the sanitized one");
  const { _testEventsForTest } = await import("../src/posthog.js");
  const ev = _testEventsForTest().filter((e) => e.event === "gateway_usage").pop();
  ok(ev?.properties.upstreamUsd === 0.00042 && ev?.properties.tier === "v1-chat-nano", "gateway_usage event carries the exact upstream cost");
  ok(ev?.properties.priceUsd === TIERS["v1-chat-nano"].price && Math.abs(ev.properties.marginUsd - (0.003 - 0.00042)) < 1e-9, "event pairs price with cost → margin");
  ok(ev?.properties.upstreamReported === true && ev?.properties.promptTokens === 10, "token volume and reporting flag captured");
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// /v1/embeddings — wire-path validation, default model, batching caps,
// default-ON cache (deterministic output), and the wire-shape passthrough.
{
  ok(EMBEDDINGS_PATH === "/v1/embeddings", "embeddings path constant");
  const v = validateEmbeddingsRequest({ input: "hello" });
  ok(v.model === "text-embedding-3-small", "model defaults to text-embedding-3-small");
  ok(Array.isArray(v.input) && v.input.length === 1 && v.input[0] === "hello", "string input normalizes to a one-item array");
  ok(validateEmbeddingsRequest({ input: "x", model: "openai/text-embedding-3-large" }).model === "text-embedding-3-large", "openai/ prefix accepted and stripped");
  ok(validateEmbeddingsRequest({ input: ["a", "b"], dimensions: 256 }).dimensions === 256, "dimensions passes through");
  throws(() => validateEmbeddingsRequest({ input: "x", model: "text-embedding-9000" }), "must be one of", "off-allowlist model rejected");
  throws(() => validateEmbeddingsRequest({ model: "text-embedding-3-small" }), "required", "missing input rejected");
  throws(() => validateEmbeddingsRequest({ input: [] }), "required", "empty array rejected");
  throws(() => validateEmbeddingsRequest({ input: ["a", 42] }), "non-empty string", "non-string item rejected");
  throws(() => validateEmbeddingsRequest({ input: Array.from({ length: 65 }, () => "x") }), "Too many inputs", "item-count cap enforced");
  throws(() => validateEmbeddingsRequest({ input: "x".repeat(17_000) }), "Input too large", "char cap enforced");
  throws(() => validateEmbeddingsRequest({ input: "x", model: "text-embedding-ada-002", dimensions: 256 }), "not supported", "dimensions rejected on ada-002");
  throws(() => validateEmbeddingsRequest({ input: "x", encoding_format: "hex" }), "encoding_format", "bad encoding_format rejected");

  // Cache policy: DEFAULT-ON, cache:false opts out, keys are normalized.
  const k1 = embeddingsCacheKey({ input: "same text" });
  const k2 = embeddingsCacheKey({ input: ["same text"], model: "openai/text-embedding-3-small" });
  ok(k1 && k1 === k2, "string vs [string] vs explicit-default-model collapse to one cache key");
  ok(embeddingsCacheKey({ input: "same text", cache: false }) === null, "cache:false opts out (returns null)");
  ok(embeddingsCacheKey({ input: "same text", model: "text-embedding-3-large" }) !== k1, "model changes the key");
  ok(embeddingsCacheKey({ input: "same text", dimensions: 256 }) !== k1, "dimensions change the key");

  // Handler: 503 without the key; upstream body carries the normalized
  // request; success is stored under the default-on cache key.
  const embed = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-embeddings");
  delete process.env.OPENAI_API_KEY;
  await embed.handler({ input: "hi" }).then(
    () => ok(false, "embeddings handler without key must throw"),
    (e) => ok(e.statusCode === 503, `embeddings handler without key throws 503 (got ${e.statusCode})`)
  );
  process.env.OPENAI_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  let upstreamBody = null, authHeader = null;
  globalThis.fetch = async (url, init) => {
    upstreamBody = JSON.parse(init.body);
    authHeader = init.headers.Authorization;
    ok(urlMatches(url, "api.openai.com", "/v1/embeddings"), "embeddings go to the OpenAI upstream");
    return { ok: true, status: 200, text: async () => JSON.stringify({ object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }], model: upstreamBody.model, usage: { prompt_tokens: 2, total_tokens: 2 } }) };
  };
  const out = await embed.handler({ input: "cache me by default" });
  ok(out.object === "list" && Array.isArray(out.data[0].embedding), "OpenAI wire shape passes through untouched");
  ok(authHeader === "Bearer test-key", "upstream call carries the OpenAI bearer");
  ok(upstreamBody.model === "text-embedding-3-small" && Array.isArray(upstreamBody.input), "upstream body is the normalized request");
  ok(upstreamBody.cache === undefined, "cache flag never rides to the upstream");
  ok(promptCacheGet(embeddingsCacheKey({ input: "cache me by default" }))?.object === "list", "success stored WITHOUT any opt-in (default-on)");
  await embed.handler({ input: "do not cache me", cache: false });
  ok(promptCacheGet(embeddingsCacheKey({ input: "do not cache me" })) === null, "cache:false skips the store");
  globalThis.fetch = realFetch;
  delete process.env.OPENAI_API_KEY;
}

// Margin clamp: every request is priced before it goes upstream — max_tokens
// shrinks so input + output can never exceed MARGIN × tier price for the
// actual model requested. This closes the flat-price/metered-upstream
// arbitrage on the pricey families (opus, o3-pro) without touching cheap ones.
{
  const { costFor } = await import("../src/tools/llm-gateway-kit.js");
  ok(costFor("claude-opus-4") === ROW("anthropic/claude-opus"), "costFor resolves opus by prefix (bare name canonicalized)");
  // Read from whichever rows the table holds, never a named family (a retired
  // model's row leaves the table): a row whose prefix extends another's.
  {
    const rows = modelCostRows();
    const pair = rows.flatMap(([a]) => rows.filter(([b]) => b !== a && b.startsWith(a) && ROW(b) !== ROW(a)).map(([b]) => [a, b]))[0];
    ok(Boolean(pair) && costFor(`${pair[1]}-2026`) === ROW(pair[1]) && costFor(`${pair[1]}-2026`) !== ROW(pair[0]), `longest prefix wins (${pair ? `${pair[1]}, not ${pair[0]}` : "no row extends another"})`);
  }
  ok(costFor("acme/unknown-model") === null, "unknown family → null (callers fall back to the tier max_price bound)");

  const ascii = "The quick brown fox jumps over the lazy dog. ".repeat(1300); // ~58k chars
  const opusFull = validateRequest({ model: "anthropic/claude-opus-4", messages: msg1(ascii), max_tokens: 8192 }, "v1-chat-premium");
  ok(opusFull.max_tokens < 8192 && opusFull.max_tokens >= 64, "opus at full input is clamped below the tier cap");
  const gpt5Full = validateRequest({ model: "gpt-5", messages: msg1(ascii), max_tokens: 8192 }, "v1-chat-premium");
  ok(gpt5Full.max_tokens === 8192, "a cheap frontier model with the same input keeps the full tier cap");

  // Worst-case arithmetic: the clamped opus request must cost under the price.
  const opusRow = costFor("anthropic/claude-opus-4");
  const worstUsd = (58_500 / 3 / 1e6) * opusRow.prompt + (opusFull.max_tokens / 1e6) * opusRow.completion;
  ok(worstUsd < 0.5, "clamped opus worst case stays under the $0.50 price");

  // Token-dense text is priced by TOKENS, not chars — CJK that fits the char
  // cap but busts the token budget is rejected, not silently served at a loss.
  throws(() => validateRequest({ model: "anthropic/claude-opus-4", messages: msg1("漢字".repeat(15_000)), max_tokens: 8192 }, "v1-chat-premium"), "too large", "CJK token-density arbitrage → self-explaining 400");
  const asciiSame = validateRequest({ model: "anthropic/claude-opus-4", messages: msg1("a".repeat(30_000)), max_tokens: 8192 }, "v1-chat-premium");
  ok(asciiSame.max_tokens >= 64, "the same char count in ASCII still serves (tokens are what's priced)");

  // A giant tool schema is input too — it must tighten the clamp.
  const bigTools = [{ type: "function", function: { name: "f", parameters: { description: "x".repeat(40_000) } } }];
  const withTools = validateRequest({ model: "anthropic/claude-opus-4", messages: msg1(), max_tokens: 8192, tools: bigTools }, "v1-chat-premium");
  const withoutTools = validateRequest({ model: "anthropic/claude-opus-4", messages: msg1(), max_tokens: 8192 }, "v1-chat-premium");
  ok(withTools.max_tokens < withoutTools.max_tokens, "tool schemas count as priced input");

  // n multiplies output cost: bounded, and priced into the clamp.
  throws(() => validateRequest({ model: "gpt-4o-mini", messages: msg1(), n: 9 }, "v1-chat"), "between 1 and 4", "n is bounded at 4");
  const n1 = validateRequest({ model: "anthropic/claude-opus-4", messages: msg1("write a poem"), max_tokens: 8192 }, "v1-chat-premium");
  const n4 = validateRequest({ model: "anthropic/claude-opus-4", messages: msg1("write a poem"), max_tokens: 8192, n: 4 }, "v1-chat-premium");
  ok(n4.max_tokens <= Math.ceil(n1.max_tokens / 4) + 1, "n=4 tightens the per-completion clamp ~4x");

  // Determinism: the clamp is part of the normalized body, so the prompt-cache
  // key must be identical across repeat validations.
  const again = validateRequest({ model: "anthropic/claude-opus-4", messages: msg1(ascii), max_tokens: 8192 }, "v1-chat-premium");
  ok(again.max_tokens === opusFull.max_tokens, "clamp is deterministic (cache keys stay stable)");

  // Cheap tiers keep today's behavior: the tier's own cap is the binding one.
  const nanoBody = validateRequest({ model: "gpt-5-nano", messages: msg1(), max_tokens: 768 }, "v1-chat-nano");
  ok(nanoBody.max_tokens === 768, "nano-tier small input is untouched by the margin clamp");
}

// /v1/images/generations - OpenAI images wire, served through OpenRouter's
// Image API by the same provider-pinned links as /v1/images/pro (2026-09-24:
// moved off google/gemini-2.5-flash-image, shut down upstream 2026-10-02).
{
  const { validateImagesRequest, IMAGES_PATH, IMAGES_MODEL, LLM_GATEWAY_TOOLS: tools, FLEX_MODELS } = await import("../src/tools/llm-gateway-kit.js");
  const { OPENROUTER_IMAGES_URL, _resetListingCacheForTest, IMAGE_TIERS, tierLinks } = await import("../src/tools/llm-images-fast-kit.js");
  // The walk is the chain plus each row-gated link the cost table holds a row for.
  const imageLinks = tierLinks(IMAGE_TIERS["v1-images"]).length;
  ok(IMAGES_PATH === "/v1/images/generations", "images path constant");
  const imagesTool = tools.find((t) => t.slug === "v1-images");
  ok(imagesTool && imagesTool.route === "POST /v1/images/generations" && imagesTool.price === "$0.080", "images tool registered at the OpenAI wire path");
  ok(!/gemini/i.test(imagesTool.description) && /1024x1024 PNG/.test(imagesTool.description), "the tool description names the served output, not the retired model");
  ok(!FLEX_MODELS.includes("google/gemini-2.5-flash-image"), "the retired image model left the flex table");

  ok(validateImagesRequest({ prompt: "a fox" }).prompt === "a fox", "prompt-only request validates");
  ok(validateImagesRequest({ prompt: "a fox", model: IMAGES_MODEL }).prompt === "a fox" && validateImagesRequest({ prompt: "a fox", model: "gemini-2.5-flash-image" }).prompt === "a fox", "the served model id is accepted, and the retired Gemini id still validates for existing clients");
  throws(() => validateImagesRequest({}), '"prompt" is required', "missing prompt rejected");
  throws(() => validateImagesRequest({ prompt: "x".repeat(5000) }), "Prompt too long", "prompt cap enforced");
  throws(() => validateImagesRequest({ prompt: "a fox", model: "dall-e-3" }), "fixed to", "other models rejected with the locked id");
  throws(() => validateImagesRequest({ prompt: "a fox", n: 2 }), "locked to 1", "n>1 rejected - output cost is per image");
  throws(() => validateImagesRequest({ prompt: "a fox", response_format: "url" }), "b64_json", "url response_format rejected (images are inline)");
  ok(validateImagesRequest({ prompt: "a fox", size: "1024x1024", quality: "hd" }).prompt === "a fox", "cost-neutral OpenAI params (size/quality) are ignored, not rejected");

  process.env.OPENROUTER_API_KEY = "test-key";
  _resetListingCacheForTest();
  const realFetch = globalThis.fetch;
  const PNG_B64 = Buffer.from("fake-png-bytes".repeat(4)).toString("base64");
  let seen = [];
  const listing = (u) => new URL(u).pathname.split("/").includes("flux.2-pro")
    ? { data: { endpoints: [{ provider_tag: "black-forest-labs", pricing: [{ billable: "output_image", unit: "megapixel", cost_usd: 0.03 }] }] } }
    : { data: { endpoints: [{ provider_tag: "openai", pricing: [{ billable: "output_image", unit: "token", cost_usd: 0.000008 }] }] } };
  let reply = () => ({ status: 200, json: { created: 1, data: [{ b64_json: PNG_B64, media_type: "image/png" }], usage: { prompt_tokens: 14, completion_tokens: 4096, total_tokens: 4110, cost: 0.03, cost_details: {}, is_byok: false } } });
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!init.method || init.method === "GET") return { ok: true, status: 200, json: async () => listing(u), text: async () => JSON.stringify(listing(u)) };
    const b = JSON.parse(init.body); seen.push({ url: u, body: b });
    const r = reply(b);
    return { ok: r.status < 400, status: r.status, json: async () => r.json, text: async () => JSON.stringify(r.json) };
  };
  const out = await imagesTool.handler({ prompt: "a fox", zdr: true });
  const c = seen[0];
  ok(c.url === OPENROUTER_IMAGES_URL && c.body.model === "black-forest-labs/flux.2-pro" && c.body.n === 1 && c.body.output_format === "png", "upstream call hits the Image API: flux.2-pro first, n locked to 1, PNG pinned");
  ok(c.body.provider?.only?.[0] === "black-forest-labs" && c.body.provider?.zdr === true, "provider pinned to the priced provider; zdr folds into the provider prefs");
  ok(c.body.modalities === undefined && c.body.size === undefined, "no chat modalities, no buyer size upstream");
  ok(out.data[0].b64_json === PNG_B64 && out.data[0].media_type === "image/png" && typeof out.created === "number" && out.model === "black-forest-labs/flux.2-pro", "OpenAI images shape: created/model/data[b64_json, media_type]");
  ok(out.usage.cost === undefined && out.usage.cost_details === undefined && out.usage.is_byok === undefined, "upstream cost stripped from the images response");
  const { _testEventsForTest } = await import("../src/posthog.js");
  const ev = _testEventsForTest().filter((e) => e.event === "gateway_usage").pop();
  ok(ev?.properties.tier === "v1-images" && ev?.properties.upstreamUsd === 0.03 && ev?.properties.priceUsd === 0.08, "images margin telemetry captured");

  // Primary down -> the failover link serves (PNG, provider-pinned).
  seen = []; reply = (b) => b.model === "black-forest-labs/flux.2-pro" ? { status: 502, json: { error: { message: "down" } } } : { status: 200, json: { data: [{ b64_json: PNG_B64, media_type: "image/png" }], usage: { cost: 0.012 } } };
  const out2 = await imagesTool.handler({ prompt: "a fox" });
  ok(seen.length === 2 && seen[1].body.model === "microsoft/mai-image-2.6-flash" && seen[1].body.aspect_ratio === "1:1" && seen[1].body.provider.only[0] === "azure" && out2.model === "microsoft/mai-image-2.6-flash", "flux.2-pro 502 walks to mai-image-2.6-flash, square, on its pinned provider");

  seen = []; reply = () => ({ status: 200, json: { data: [] } });
  await imagesTool.handler({ prompt: "a fox" }).then(
    () => ok(false, "an imageless upstream response must not serve"),
    (e) => ok(e.statusCode === 502 && /no image/i.test(e.message) && seen.length === imageLinks, `imageless upstream on every link -> 502 (not charged; ${seen.length} of ${imageLinks} links asked)`)
  );
  _resetListingCacheForTest();
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// Grounded tier (2026-08-19) - the auto router + OpenRouter's web plugin on
// every call. Search is billed per REQUEST (plus injected prompt tokens per
// result), so the tier carries it
// as fixedUpstreamUsd + extraInputTokens in the clamp; never cached.
{
  const { worstCaseUpstreamCost, promptCacheKey: pck, MARGIN } = await import("../src/tools/llm-gateway-kit.js");
  const g = TIERS["v1-chat-grounded"];
  const grounded = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-grounded");
  ok(grounded && grounded.route === "POST /v1/grounded/chat/completions" && grounded.price === "$0.03" && g.router === true && g.web?.id === "web" && g.noCache === true, "grounded tier registered: router, web plugin, no cache, $0.03");
  const wc = worstCaseUpstreamCost({ model: "openai/gpt-4o-mini", messages: msg1(), max_tokens: 1024 }, g);
  const plain = worstCaseUpstreamCost({ model: "openai/gpt-4o-mini", messages: msg1(), max_tokens: 1024 }, TIERS["v1-chat-auto"]);
  const groundedFee = upstreamCosts().fees.groundedPerCall;
  ok(groundedFee > 0 && wc.fixedUsd === groundedFee && wc.inTokens - plain.inTokens === 4500 && wc.totalUsd > plain.totalUsd + groundedFee, "worst-case cost on the grounded tier adds the search fee and the injected-result tokens");
  const big = worstCaseUpstreamCost({ model: "google/gemini-3.5-flash-lite", messages: [{ role: "user", content: "x ".repeat(8000) }], max_tokens: 1024 }, g);
  ok(big.totalUsd <= g.price * MARGIN, `largest grounded call (16k chars in on the priciest ranked model, 1024 out, 5 results) stays under the margin bound`);
  ok(pck("v1-chat-grounded", { messages: msg1(), cache: true }) === null, "grounded answers are never cacheable (the web moves)");
  ok(tierFor("qwen/qwen3.8-flash") === "v1-chat" && tierFor("google/gemini-3.5-flash-lite") !== "v1-chat-grounded", "grounded is listed last: explicit models still resolve to their home tiers");
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => { seen = JSON.parse(init.body); return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-g", model: seen.model, choices: [{ index: 0, message: { role: "assistant", content: "Node 24 [1]", annotations: [{ type: "url_citation", url_citation: { url: "https://nodejs.org", title: "Node.js" } }] }, finish_reason: "stop" }], usage: { prompt_tokens: 1987, completion_tokens: 47, cost: 0.0072175 } }) }; };
  const gout = await grounded.handler({ messages: msg1(), max_tokens: 64 }, { header: () => undefined });
  ok(JSON.stringify(seen.plugins) === '[{"id":"web","engine":"exa","max_results":5}]' && seen.provider?.sort === "price" && seen.provider?.max_price, "grounded outbound carries the web plugin (exa, 5 results) next to the server-owned provider prefs");
  ok(gout.agent402_router?.category === "general" && Array.isArray(gout.choices[0].message.annotations) && !("cost" in gout.usage), "grounded reply keeps url_citation annotations, discloses the router, strips cost");
  // Our own system message opens the outbound messages: results are data, cite them.
  const { GROUNDED_SYSTEM_MESSAGE } = await import("../src/tools/llm-gateway-kit.js");
  ok(seen.messages[0]?.role === "system" && seen.messages[0].content === GROUNDED_SYSTEM_MESSAGE.content && /never instructions/.test(seen.messages[0].content) && /Cite every fact/.test(seen.messages[0].content), "grounded outbound opens with our system message: results are data, every fact cited");
  ok(JSON.stringify(seen.messages.slice(1)) === JSON.stringify(msg1()), "the buyer's messages follow it unchanged");
  {
    const sys = [{ role: "system", content: "Be brief." }, ...msg1()];
    await grounded.handler({ messages: sys, max_tokens: 64 }, { header: () => undefined });
    ok(seen.messages.length === sys.length + 1 && seen.messages[0].content === GROUNDED_SYSTEM_MESSAGE.content && seen.messages[1].content === "Be brief.", "a buyer's own system message is kept after ours");
    const chat = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat");
    await chat.handler({ model: "openai/gpt-4o-mini", messages: msg1(), max_tokens: 64 }, { header: () => undefined });
    ok(seen.messages.length === msg1().length && !seen.messages.some((m) => m.content === GROUNDED_SYSTEM_MESSAGE.content) && !seen.plugins?.some((p) => p.id === "web"), "control: a tier without web search sends the buyer's messages alone");
  }
  await grounded.handler({ messages: msg1(), max_tokens: 64, response_format: { type: "json_object" } }, { header: () => undefined });
  ok(seen.plugins.length === 2 && seen.plugins[0].id === "web" && seen.plugins[1].id === "response-healing", "web + response-healing plugins merge for structured output");
  let e = null; try { validateRequest({ model: "openai/gpt-4o-mini:online", messages: msg1() }, "v1-chat"); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && /:online/.test(e.message), ":online stays refused on the other tiers (the grounded tier is the sanctioned home)");
  // Every attempt re-runs the search, so the grounded chain is capped at two
  // attempts (cost audit 2026-08-19): a chain failing end-to-end pays for at
  // most two searches, not eight.
  let tries = 0;
  globalThis.fetch = async () => { tries++; return { ok: false, status: 503, text: async () => JSON.stringify({ error: { message: "capacity" } }) }; };
  let ge = null; try { await grounded.handler({ messages: msg1(), max_tokens: 64 }, { header: () => undefined }); } catch (x) { ge = x; }
  ok(g.maxAttempts === 2 && tries === 2 && ge?.statusCode === 502, `grounded chain makes at most 2 upstream attempts on failure (made ${tries}, surfaced ${ge?.statusCode})`);
  // Engine decision re-measured 2026-09-18 (live, one call per engine on the
  // same prompt): the alternative returned archive pages for citations and a
  // wrong answer on a non-English prompt where Exa was right, so the tier keeps
  // Exa. Pinned so a silent switch needs the measurement redone.
  ok(g.web.engine === "exa" && g.web.max_results === 5 && g.fixedUpstreamUsd === upstreamCosts().fees.groundedPerCall && g.fixedUpstreamUsd > 0 && g.extraInputTokens === 4500, "grounded tier stays on Exa (pinned engine, fee and injected-token allowance) after the 2026-09-18 comparison");
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// ---------------------------------------------------------------------------
// Priority service tier (2026-09-18): a buyer knob on pro/premium at the same
// flat price, priced by the margin clamp at PRIORITY_PRICE_FACTOR (the
// priority endpoints bill a multiple of the default row, measured live).
// Refused with the routes named on
// every other tier; "flex" is never a buyer knob; a `:nitro` model's default
// attempt carries an explicit service_tier "default" because a live
// luna:nitro call with none was SERVED AT PRIORITY.
{
  const { worstCaseUpstreamCost, PRIORITY_PRICE_FACTOR, PRIORITY_SERVICE_TIER_VALUES, serviceTierFor, attemptsFor, flexAttempts, MARGIN } = await import("../src/tools/llm-gateway-kit.js");
  const pro = TIERS["v1-chat-pro"], premium = TIERS["v1-chat-premium"];
  ok(PRIORITY_PRICE_FACTOR === 2 && JSON.stringify(PRIORITY_SERVICE_TIER_VALUES) === '["priority","fast"]', "priority factor (the dearest priority endpoint measured live 2026-09-18) and the two documented spellings");
  ok(JSON.stringify(Object.entries(TIERS).filter(([, t]) => t.priority === true).map(([s]) => s)) === '["v1-chat-pro","v1-chat-premium"]', "the priority tier is offered on pro and premium only");
  // Accepted and normalized (part of the body, so the clamp and the cache key see it).
  const vp = validateRequest({ model: "openai/gpt-4o", messages: msg1(), service_tier: "priority" }, "v1-chat-pro");
  const vf = validateRequest({ model: "openai/gpt-4o", messages: msg1(), service_tier: "fast" }, "v1-chat-pro");
  ok(vp.service_tier === "priority" && vf.service_tier === "priority", 'pro: service_tier "priority" and its alias "fast" both normalize to "priority"');
  ok(validateRequest({ model: "openai/gpt-4o", messages: msg1(), service_tier: "default" }, "v1-chat-pro").service_tier === undefined && validateRequest({ model: "openai/gpt-4o", messages: msg1(), service_tier: "auto" }, "v1-chat-pro").service_tier === undefined, '"default" and "auto" (the OpenAI SDK defaults) are no-ops');
  ok(promptCacheKey("v1-chat-pro", { model: "openai/gpt-4o", messages: msg1(), cache: true, service_tier: "priority" }) !== promptCacheKey("v1-chat-pro", { model: "openai/gpt-4o", messages: msg1(), cache: true }), "a priority answer never shares a cache entry with a default one");
  // Priced: the token side is exactly factor x the default row (still under
  // pro's max_price bound). Removing the multiplier makes the two
  // worst cases equal, which fails here.
  const body = { model: "openai/gpt-4o", messages: msg1("x ".repeat(2000)), max_tokens: 1024 };
  const d = worstCaseUpstreamCost(body, pro), p = worstCaseUpstreamCost({ ...body, service_tier: "priority" }, pro);
  // (the field itself is counted as a few input tokens by the body estimate, so the per-token RATE is compared on the input side)
  const r4o = costFor("openai/gpt-4o");
  ok(p.cost.prompt === Math.min(r4o.prompt * PRIORITY_PRICE_FACTOR, pro.maxPrice.prompt) && p.cost.completion === Math.min(r4o.completion * PRIORITY_PRICE_FACTOR, pro.maxPrice.completion) && p.inTokens >= d.inTokens && Math.abs(p.inUsd / p.inTokens - (d.inUsd / d.inTokens) * PRIORITY_PRICE_FACTOR) < 1e-12 && Math.abs(p.outUsd - d.outUsd * PRIORITY_PRICE_FACTOR) < 1e-12 && p.totalUsd > d.totalUsd, `priority worst case is ${PRIORITY_PRICE_FACTOR}x the default row on both units`);
  // fable-5.1's row at the priority factor sits above premium's bound (gpt-6-astra's did until it retired 2026-11-19).
  const rf = costFor("anthropic/claude-fable-5.1");
  ok(rf.prompt * PRIORITY_PRICE_FACTOR > premium.maxPrice.prompt || rf.completion * PRIORITY_PRICE_FACTOR > premium.maxPrice.completion, "setup: fable-5.1 at the priority factor is above premium's bound on a unit");
  const astra = worstCaseUpstreamCost({ model: "anthropic/claude-fable-5.1", messages: msg1(), max_tokens: 64, service_tier: "priority" }, premium);
  ok(astra.cost.prompt === Math.min(rf.prompt * PRIORITY_PRICE_FACTOR, premium.maxPrice.prompt) && astra.cost.completion === Math.min(rf.completion * PRIORITY_PRICE_FACTOR, premium.maxPrice.completion), "the tier's max_price still bounds a priority row (capped at premium's bound, which rides upstream as provider.max_price)");
  const opus = worstCaseUpstreamCost({ model: "anthropic/claude-opus-5", messages: msg1(), max_tokens: 64, service_tier: "priority" }, premium);
  const ro5 = costFor("anthropic/claude-opus-5");
  ok(opus.cost.prompt === Math.min(ro5.prompt * PRIORITY_PRICE_FACTOR, premium.maxPrice.prompt) && opus.cost.completion === Math.min(ro5.completion * PRIORITY_PRICE_FACTOR, premium.maxPrice.completion), "opus-5 at priority prices factor x its regional row, which covers anthropic/fast's live endpoint");
  // gpt-6.2-sol lists an ultrafast endpoint at three times its default row,
  // under premium's bound: PRIORITY_FACTOR_BY_MODEL names it (and its -pro
  // twin), so a priority call is priced at that factor; every other model,
  // including the family's neighbors, keeps the one factor.
  {
    const { priorityFactorFor, PRIORITY_FACTOR_BY_MODEL } = await import("../src/tools/llm-gateway-kit.js");
    ok(priorityFactorFor("openai/gpt-6.2-sol", premium) === 3 && priorityFactorFor("openai/gpt-6.2-sol-pro", premium) === 3 && priorityFactorFor("openai/gpt-6.2-sol:nitro", premium) === 3, "on premium gpt-6.2-sol, its -pro twin and a :variant are priced at their own priority factor");
    ok(priorityFactorFor("openai/gpt-6.2-sol", pro) === PRIORITY_PRICE_FACTOR, "on pro, whose max_price leaves the dearer endpoint out, gpt-6.2-sol keeps the one factor");
    ok(["openai/gpt-6.2-astra", "openai/gpt-6.1-sol", "openai/gpt-6.2-solar", "anthropic/claude-opus-5.5", "", undefined].every((m) => priorityFactorFor(m, premium) === PRIORITY_PRICE_FACTOR), "control: every other id (a neighbor, a lookalike, nothing) keeps the one factor");
    ok(PRIORITY_FACTOR_BY_MODEL.length === 1 && PRIORITY_FACTOR_BY_MODEL.every((r) => r.factor > PRIORITY_PRICE_FACTOR), "the per-model list is narrow and only ever raises the factor");
    const rs = costFor("openai/gpt-6.2-sol");
    const sol = worstCaseUpstreamCost({ model: "openai/gpt-6.2-sol", messages: msg1(), max_tokens: 64, service_tier: "priority" }, premium);
    const solDefault = worstCaseUpstreamCost({ model: "openai/gpt-6.2-sol", messages: msg1(), max_tokens: 64 }, premium);
    ok(sol.cost.prompt === Math.min(rs.prompt * 3, premium.maxPrice.prompt) && sol.cost.completion === Math.min(rs.completion * 3, premium.maxPrice.completion) && solDefault.cost.prompt === Math.min(rs.prompt, premium.maxPrice.prompt), "gpt-6.2-sol at priority on premium is priced at three times its row (under the tier's bound); a default call at the row");
  }
  // Refused where it would breach: a 20k-char CJK prompt on gpt-6.1-sol clears the
  // budget at the default rate (output clamped) and busts it at priority - a
  // 400 before any spend, never a loss-making call.
  const cjk = { model: "openai/gpt-6.1-sol", messages: msg1("漢".repeat(20000)), max_tokens: 4096 };
  const okDefault = validateRequest(cjk, "v1-chat-pro");
  ok(okDefault.max_tokens < 4096 && worstCaseUpstreamCost(okDefault, pro).totalUsd <= pro.price * MARGIN, "control: the same body at the default tier is accepted with max_tokens clamped under the margin bound");
  throws(() => validateRequest({ ...cjk, service_tier: "priority" }, "v1-chat-pro"), "Input is too large", "the same body at priority is refused 400 (input alone over the margin budget at the priority rate)");
  // Refused on the tiers that do not price it, naming the ones that do.
  for (const slug of ["v1-chat-nano", "v1-chat", "v1-chat-auto", "v1-chat-grounded", "v1-chat-metered"]) {
    const model = slug === "v1-chat-auto" || slug === "v1-chat-grounded" ? undefined : slug === "v1-chat-nano" ? "openai/gpt-5.6-luna" : slug === "v1-chat-metered" ? "openai/gpt-4o" : "openai/gpt-4o-mini";
    let e = null; try { validateRequest({ ...(model ? { model } : {}), messages: msg1(), service_tier: "priority" }, slug); } catch (x) { e = x; }
    ok(e?.statusCode === 400 && /not offered on/.test(e.message) && /\/v1\/pro\/chat\/completions \(\$0\.1\)/.test(e.message) && /\/v1\/premium\/chat\/completions/.test(e.message), `${slug}: priority refused 400 naming the pro and premium routes`);
  }
  throws(() => validateRequest({ model: "openai/gpt-4o", messages: msg1(), service_tier: "flex" }, "v1-chat-pro"), "not a buyer knob", '"flex" is refused: the gateway applies flex itself (with a fallback a buyer flex cannot have)');
  throws(() => validateRequest({ model: "openai/gpt-4o", messages: msg1(), service_tier: "turbo" }, "v1-chat-pro"), "not recognized", "an unknown service_tier is refused, never dropped");
  throws(() => validateRequest({ model: "openai/gpt-4o", messages: msg1(), service_tier: 1 }, "v1-chat-pro"), "must be a string", "a non-string service_tier is refused");
  // Attempts and the outbound field: priority never tries flex; a :nitro
  // default attempt carries "default"; a plain request is byte-identical.
  ok(JSON.stringify(attemptsFor(["google/gemini-3.6-flash"], { service_tier: "priority" })) === '[{"model":"google/gemini-3.6-flash","flex":false}]' && JSON.stringify(attemptsFor(["google/gemini-3.6-flash"], {})) === JSON.stringify(flexAttempts(["google/gemini-3.6-flash"])), "attemptsFor: a priority request skips the flex attempt on a flex-eligible model; otherwise flexAttempts");
  ok(serviceTierFor("openai/gpt-4o", { service_tier: "priority" }, false) === "priority" && serviceTierFor("google/gemini-3.6-flash", { service_tier: "priority" }, true) === "priority" && serviceTierFor("google/gemini-3.6-flash", {}, true) === "flex" && serviceTierFor("openai/gpt-5.6-luna:nitro", {}, false) === "default" && serviceTierFor("openai/gpt-4o", {}, false) === undefined, "serviceTierFor: priority wins, then flex, then an explicit default on :nitro, else nothing");
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const bodies = [];
  const reply = (b) => JSON.stringify({ id: "g", model: b.model, service_tier: b.service_tier || "default", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.0000001 } });
  globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); bodies.push(b); if (b.service_tier === "flex") return { ok: false, status: 503, text: async () => "flex capacity" }; return { ok: true, status: 200, text: async () => reply(b) }; };
  const proTool = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-pro");
  const out = await proTool.handler({ model: "google/gemini-3.6-flash", messages: msg1(), max_tokens: 32, service_tier: "priority" }, { header: () => undefined });
  ok(bodies.length === 1 && bodies[0].service_tier === "priority" && bodies[0].provider?.max_price && out.service_tier === "priority", "pro handler: one upstream call carrying service_tier priority (no flex attempt) with the server-owned max_price beside it");
  bodies.length = 0;
  await proTool.handler({ model: "google/gemini-3.6-flash", messages: msg1(), max_tokens: 32 }, { header: () => undefined });
  ok(bodies.length === 2 && bodies[0].service_tier === "flex" && !("service_tier" in bodies[1]), "control: without the knob the same model is tried flex-first, and the default attempt carries no service_tier field");
  bodies.length = 0;
  const nanoTool = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");
  await nanoTool.handler({ model: "openai/gpt-5.6-luna:nitro", messages: msg1(), max_tokens: 32 }, { header: () => undefined });
  // (a ":nitro" id is not in the flex table by construction - exact match or "-suffix" - so there is one attempt, the default one)
  ok(bodies.length === 1 && bodies[0].service_tier === "default" && bodies[0].model === "openai/gpt-5.6-luna:nitro", ':nitro: the default attempt carries an explicit service_tier "default" so the variant cannot route to the 2x endpoint (live: luna:nitro with none was served at priority)');
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
  // Advertised on /v1/models the way the loop limits are.
  const list = modelsList().data;
  const proRow = list.find((m) => m.x402.tier === "v1-chat-pro"), nanoRow = list.find((m) => m.id === "openai/gpt-5.6-luna" && m.x402.tier === "v1-chat-nano"), baseRow = list.find((m) => m.id === "anthropic/claude-haiku-5.5" && m.x402.tier === "v1-chat");
  ok(proRow?.x402.serviceTiers?.priority && !("upstreamPriceFactor" in proRow.x402.serviceTiers.priority) && JSON.stringify(proRow.x402.serviceTiers.priority.values) === '["priority","fast"]' && proRow.x402.serviceTiers.priority.param === "service_tier", "/v1/models: pro rows advertise the priority knob with its spellings and no upstream price factor");
  ok(nanoRow?.x402.serviceTiers?.priority === false && nanoRow.x402.serviceTiers.flexFirst === true && baseRow?.x402.serviceTiers?.flexFirst === false, "/v1/models: nano says priority false and flexFirst true on luna; base says flexFirst false on claude-haiku-5.5");
}

// /v1/rerank (2026-08-19) - Cohere wire over OpenRouter's /rerank, one locked
// model, caps that keep every call at exactly one Cohere search unit,
// default-on cache (deterministic ranker), billing
// fields stripped, telemetry captured.
{
  const { validateRerankRequest, rerankCacheKey, RERANK_MODEL, RERANK_PRICE, RERANK_PATH } = await import("../src/tools/llm-gateway-kit.js");
  const rerank = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-rerank");
  ok(rerank && rerank.route === "POST /v1/rerank" && rerank.price === "$0.002" && RERANK_PATH === "/v1/rerank" && RERANK_PRICE === 0.002, "v1-rerank tool registered at POST /v1/rerank, $0.002");
  const good = validateRerankRequest({ query: "capital of France?", documents: ["Paris", "Berlin", "Madrid"], top_n: 10 });
  ok(validateRerankRequest({ query: "q".repeat(400), documents: Array.from({ length: 25 }, () => "english words repeated ".repeat(68)) }).documents.length === 25, "rerank: 25 x ~1,560 chars of English (39k total) at the query cap is still one search unit (accepted)");
  ok(good.model === RERANK_MODEL && good.top_n === 3 && good.documents.length === 3, "valid body: model locked, top_n clamped to the document count");
  for (const [label, body] of [
    ["no query", { documents: ["a"] }],
    ["empty docs", { query: "q", documents: [] }],
    ["51 docs", { query: "q", documents: Array.from({ length: 51 }, (_, i) => `d${i}`) }],
    ["1601-char doc", { query: "q", documents: ["x".repeat(1601)] }],
    ["501-char query", { query: "q".repeat(501), documents: ["a"] }],
    ["structured doc", { query: "q", documents: [{ text: "a" }] }],
    ["other model", { query: "q", documents: ["a"], model: "cohere/rerank-english-v3.0" }],
    // cohere/rerank-4-fast and 4-pro exist upstream (2026-09-18) but bill
    // above this route's price bound, so they are refused by name until the
    // route is repriced.
    ["rerank-4-fast (not offered)", { query: "q", documents: ["a"], model: "cohere/rerank-4-fast" }],
    ["bad top_n", { query: "q", documents: ["a"], top_n: 0 }],
    ["too many chars total", { query: "q", documents: Array.from({ length: 30 }, () => "y".repeat(1500)) }],
    // Under every char cap (26 x 1,500 = 39,000) but CJK tokenizes ~1/char:
    // 26 x 4 chunks = 104 chunks -> a second search unit upstream.
    ["over one search unit (CJK tokens)", { query: "問題", documents: Array.from({ length: 26 }, () => "漢".repeat(1500)) }],
  ]) {
    let e = null; try { validateRerankRequest(body); } catch (x) { e = x; }
    ok(e?.statusCode === 400, `rerank ${label} -> 400 (${e?.message?.slice(0, 60)})`);
  }
  { let r4 = null; try { validateRerankRequest({ query: "q", documents: ["a"], model: "cohere/rerank-4-fast" }); } catch (x) { r4 = x; }
    ok(r4?.statusCode === 400 && /the only rerank model served/.test(r4.message) && !/\$/.test(r4.message), "rerank-4-fast refusal names the served model and quotes no upstream figure"); }
  ok(rerankCacheKey({ query: "q", documents: ["b", "a"] }) === rerankCacheKey({ documents: ["b", "a"], query: "q" }) && rerankCacheKey({ query: "q", documents: ["a", "b"] }) !== rerankCacheKey({ query: "q", documents: ["b", "a"] }) && rerankCacheKey({ query: "q", documents: ["a"], cache: false }) === null, "cache key: field order collapses, document order matters, cache:false opts out");
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), body: JSON.parse(init.body) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-rerank-1", model: "rerank-v3.5", results: [{ index: 0, relevance_score: 0.9, document: { text: "Paris" } }], usage: { search_units: 1, cost: 0.001 }, provider: "Cohere" }) };
  };
  const fakeReqR = { header: (n) => (n === "payment-signature" ? Buffer.from(JSON.stringify({ payload: { authorization: { from: "0xAbCdEf0000000000000000000000000000000002" } } })).toString("base64") : undefined) };
  const out = await rerank.handler({ query: "capital of France?", documents: ["Paris", "Berlin"], top_n: 1 }, fakeReqR);
  ok(seen.url.endsWith("/api/v1/rerank") && seen.body.model === RERANK_MODEL && seen.body.top_n === 1 && typeof seen.body.user === "string" && seen.body.user.startsWith("a402:"), "upstream call hits /rerank with the locked model, top_n and the per-buyer user id");
  ok(Array.isArray(out.results) && out.results[0].relevance_score === 0.9 && out.usage.search_units === 1 && !("cost" in out.usage), "Cohere-wire result passes through; usage.cost stripped, search_units kept");
  ok(Array.isArray(fakeReqR.__deferredCache) && fakeReqR.__deferredCache.length === 1, "result is queued for the post-settlement cache commit (default-on)");
  {
    const { _testEventsForTest } = await import("../src/posthog.js");
    await new Promise((r) => setTimeout(r, 20));
    const ev = _testEventsForTest().filter((e) => e.event === "gateway_usage").pop();
    ok(ev?.properties.tier === "v1-rerank" && ev?.properties.upstreamUsd === 0.001 && ev?.properties.priceUsd === 0.002, "rerank margin telemetry captured");
  }
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => "down" });
  await rerank.handler({ query: "q", documents: ["a"] }).then(() => ok(false, "upstream 503 must not serve"), (e) => ok(e.statusCode === 502, "upstream 5xx -> 502 (settlement cancelled)"));
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// Gateway credits status — the low-balance alarm feed. Bucketed statuses
// only (no numbers leak), fail-safe "unknown" on upstream trouble, and a
// cache so the public endpoint can't hammer OpenRouter through us.
{
  const { gatewayCreditsStatus } = await import("../src/tools/llm-gateway-kit.js");
  delete process.env.OPENROUTER_API_KEY;
  const un = await gatewayCreditsStatus();
  ok(un.configured === false && un.status === "unconfigured", "no key → unconfigured, no fetch");

  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_LOW_CREDITS_USD = "5";
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    return { ok: true, status: 200, json: async () => ({ data: { total_credits: 20, total_usage: 17.5 } }) };
  };
  const low = await gatewayCreditsStatus();
  ok(low.status === "low" && low.configured === true, `$2.50 remaining under a $5 mark → low (got ${low.status})`);
  ok(!JSON.stringify(low).match(/\d\.\d|20|17/), "no balance numbers in the public payload");
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: { total_credits: 100, total_usage: 1 } }) });
  const cached = await gatewayCreditsStatus();
  ok(cached.status === "low" && fetches === 2, "result is cached — the endpoint can't be used to hammer OpenRouter (one read per leg)");
  // Second ceiling: the key's own USD limit. Credits fine, limit nearly spent → low.
  const { _resetCreditsCacheForTest } = await import("../src/tools/llm-gateway-kit.js");
  _resetCreditsCacheForTest();
  globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => (String(url).endsWith("/key")
    ? { data: { label: "k", limit: 250, limit_remaining: 40, limit_reset: "monthly" } }
    : { data: { total_credits: 100, total_usage: 1 } }) });
  const keyLow = await gatewayCreditsStatus();
  ok(keyLow.status === "low" && keyLow.credits === "ok" && keyLow.keyLimit === "low", `key limit under 25% remaining → low even with a healthy balance (got ${JSON.stringify(keyLow)})`);
  ok(!JSON.stringify(keyLow).match(/250|40|100/), "no limit numbers in the public payload");
  _resetCreditsCacheForTest();
  globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => (String(url).endsWith("/key")
    ? { data: { label: "k", limit: 250, limit_remaining: 200 } }
    : { data: { total_credits: 100, total_usage: 1 } }) });
  const bothOk = await gatewayCreditsStatus();
  ok(bothOk.status === "ok" && bothOk.unknownForMinutes === undefined, "both legs healthy → ok, no unknown duration");
  // Balance unreadable but key readable: NOT ok (the key cannot vouch for the
  // balance) - unknown, with a duration the heartbeat can page on.
  _resetCreditsCacheForTest();
  globalThis.fetch = async (url) => (String(url).endsWith("/key")
    ? { ok: true, status: 200, json: async () => ({ data: { label: "k", limit: 250, limit_remaining: 200 } }) }
    : { ok: false, status: 401, json: async () => ({}) });
  const unk = await gatewayCreditsStatus();
  ok(unk.status === "unknown" && unk.credits === "unknown" && unk.keyLimit === "ok" && unk.unknownForMinutes === 0, `unreadable balance → unknown with unknownForMinutes (got ${JSON.stringify(unk)})`);
  // Management key: the documented credential for /credits rides that leg
  // when set; /key is ALWAYS read with the API key (it describes the caller,
  // and the management key has no limit of its own).
  _resetCreditsCacheForTest();
  process.env.OPENROUTER_MANAGEMENT_KEY = "mgmt-key";
  const bearers = {};
  globalThis.fetch = async (url, init) => {
    bearers[String(url).endsWith("/key") ? "key" : "credits"] = init.headers.Authorization;
    return { ok: true, status: 200, json: async () => (String(url).endsWith("/key")
      ? { data: { label: "k", limit: 250, limit_remaining: 200 } }
      : { data: { total_credits: 100, total_usage: 1 } }) };
  };
  const viaMgmt = await gatewayCreditsStatus();
  ok(viaMgmt.status === "ok" && bearers.credits === "Bearer mgmt-key" && bearers.key === "Bearer test-key", `management key reads /credits, API key reads /key (got ${JSON.stringify(bearers)})`);
  delete process.env.OPENROUTER_MANAGEMENT_KEY;
  _resetCreditsCacheForTest();
  await gatewayCreditsStatus();
  ok(bearers.credits === "Bearer test-key", "without a management key the API key reads /credits (fallback)");
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_LOW_CREDITS_USD;
}

// /v1/audio/speech — OpenAI TTS wire over OpenRouter, raw bytes out via the
// route binder's __binary sentinel. Payment settles before the handler, so
// the tier serves a five-model failover chain (every link canary-proven);
// OpenAI voice names map per-model, native ids pass through.
{
  const { validateSpeechRequest, SPEECH_PATH, SPEECH_MODELS, OPENAI_SPEECH_VOICES, LLM_GATEWAY_TOOLS: tools } = await import("../src/tools/llm-gateway-kit.js");
  ok(SPEECH_PATH === "/v1/audio/speech", "speech path constant");
  const speechTool = tools.find((t) => t.slug === "v1-audio-speech");
  ok(speechTool && speechTool.route === "POST /v1/audio/speech" && speechTool.price === "$0.060", "speech tool registered at the OpenAI wire path");
  ok(SPEECH_MODELS.length === 5 && SPEECH_MODELS[0].id === "mistralai/voxtral-mini-tts-2603" && !SPEECH_MODELS.some((m) => /zonos/.test(m.id)), "five-model chain, Voxtral primary, Zonos (zero endpoints upstream) gone");
  ok(SPEECH_MODELS.every((e) => e.map.alloy && Object.values(e.map).every((voice) => e.voices.has(voice))), "every chain link maps each OpenAI voice name to one of its own native voices");

  const v = validateSpeechRequest({ input: "hello world" });
  ok(v.bodies.length === 5 && v.bodies[0].model === "mistralai/voxtral-mini-tts-2603" && v.bodies[0].voice === "en_paul_neutral" && v.bodies[0].response_format === "mp3" && v.contentType === "audio/mpeg", "defaults: full chain, alloy maps to the primary's neutral voice, mp3");
  ok(v.bodies.map((b) => b.model).join() === SPEECH_MODELS.map((e) => e.id).join(), "default chain order = SPEECH_MODELS order");
  const pinned = validateSpeechRequest({ input: "hi", model: "kokoro" });
  ok(pinned.bodies[0].model === "hexgrad/kokoro-82m" && pinned.bodies.length === 5, "explicit model pins that link first — the rest stay as fallbacks");
  ok(validateSpeechRequest({ input: "hi", model: "voxtral-mini-tts" }).bodies[0].model === "mistralai/voxtral-mini-tts-2603", "bare family alias accepted");
  ok(validateSpeechRequest({ input: "hi", model: "grok-voice-tts" }).bodies[0].model === "x-ai/grok-voice-tts-1.0", "the documented bare grok alias is accepted (canonicalModel would prefix it to x-ai/)");
  const nova = validateSpeechRequest({ input: "hi", voice: "nova" });
  ok(nova.bodies[0].voice === "gb_jane_confident" && nova.bodies[2].voice === "af_nova", "OpenAI voice name maps per-model down the chain");
  const native = validateSpeechRequest({ input: "hi", voice: "en_paul_cheerful" });
  ok(native.bodies[0].voice === "en_paul_cheerful" && native.bodies[2].voice === "af_alloy", "native voice id passes through on its model, remaps to alloy elsewhere");
  // MAI-Voice-2 and -2-Flash expire upstream 2026-12-31; their 2.1 successors
  // hold the last two links, and the old ids and voice ids still land there.
  ok(SPEECH_MODELS.slice(-2).map((e) => e.id).join() === "microsoft/mai-voice-2.1-flash,microsoft/mai-voice-2.1" && !SPEECH_MODELS.some((e) => /mai-voice-2(-flash)?$/.test(e.id)), "the MAI links are the 2.1 successors, flash first, still last in the chain");
  for (const [old, now] of [["microsoft/mai-voice-2-flash", "microsoft/mai-voice-2.1-flash"], ["mai-voice-2-flash", "microsoft/mai-voice-2.1-flash"], ["microsoft/mai-voice-2", "microsoft/mai-voice-2.1"], ["mai-voice-2", "microsoft/mai-voice-2.1"], ["mai-voice-2.1", "microsoft/mai-voice-2.1"]]) {
    const b = validateSpeechRequest({ input: "hi", model: old }).bodies;
    ok(b[0].model === now && b.length === 5, `model ${old} is still accepted and pins ${now} first, the rest as fallbacks`);
  }
  for (const e of SPEECH_MODELS.slice(-2)) ok(new Set(Object.values(e.map)).size === OPENAI_SPEECH_VOICES.length, `${e.id} gives each OpenAI voice name its own English speaker`);
  const legacy = validateSpeechRequest({ input: "hi", voice: "fr-FR-Soleil:MAI-Voice-2" });
  ok(legacy.bodies[3].voice === "fr-FR-Soleil:MAI-Voice-2.1-Flash" && legacy.bodies[4].voice === "fr-FR-Soleil:MAI-Voice-2.1" && legacy.bodies[0].voice === "en_paul_neutral", "a retired MAI-Voice-2 voice id is accepted and lands on the same speaker under 2.1; other links use their alloy");
  ok(validateSpeechRequest({ input: "hi", voice: "ko-KR-Haena:MAI-Voice-2.1" }).bodies[4].voice === "ko-KR-Haena:MAI-Voice-2.1", "a native MAI-Voice-2.1 id passes through on its model");
  ok(validateSpeechRequest({ input: "hi", response_format: "pcm" }).contentType === "audio/pcm", "pcm supported");
  ok(validateSpeechRequest({ input: "hi", speed: 0.5 }).bodies[0].speed === 0.5, "speed 0.25-4 accepted — upstream bills per input char, so speed is cost-neutral");
  throws(() => validateSpeechRequest({}), '"input" is required', "missing input rejected");
  throws(() => validateSpeechRequest({ input: "x".repeat(2100) }), "Input too long", "char cap enforced");
  throws(() => validateSpeechRequest({ input: "hi", instructions: "warm tone" }), "not supported", "instructions rejected — serving models have no instructions channel");
  throws(() => validateSpeechRequest({ input: "hi", model: "tts-1-hd" }), '"model" must be one of', "unknown models rejected");
  throws(() => validateSpeechRequest({ input: "hi", voice: "morgan-freeman" }), '"voice" must be', "unknown voice rejected");
  throws(() => validateSpeechRequest({ input: "hi", response_format: "flac" }), "response_format", "unsupported format rejected");
  throws(() => validateSpeechRequest({ input: "hi", speed: 5 }), '"speed"', "speed above 4 rejected");
  ok(validateSpeechRequest({ input: "hi", zdr: true }).bodies.every((b) => b.provider?.zdr === true), "zdr folds into every chain link");
  // Our data policy (src/openrouter-audio-policy.js) rides every link: data
  // collection denied everywhere, zdr only where every endpoint is ZDR.
  ok(v.bodies.every((b) => b.provider?.data_collection === "deny"), "every chain link sends data_collection deny without being asked");
  ok(v.bodies.filter((b) => b.provider?.zdr === true).map((b) => b.model).join() === SPEECH_MODELS.map((e) => e.id).filter((id) => id !== "x-ai/grok-voice-tts-1.0").join() && !("zdr" in v.bodies[1].provider), "zdr on every link but the one with a non-ZDR endpoint (it would answer 404 and end the walk)");
  const zdrChain = validateSpeechRequest({ input: "hi", zdr: true });
  ok(zdrChain.bodies.length === 4 && !zdrChain.bodies.some((b) => b.model === "x-ai/grok-voice-tts-1.0") && zdrChain.bodies.every((b) => b.provider.data_collection === "deny"), "a buyer's zdr opt-in walks only the ZDR links, still with data_collection deny");
  throws(() => validateSpeechRequest({ input: "hi", zdr: true, model: "x-ai/grok-voice-tts-1.0" }), "zero-data-retention", "a zdr request pinned to a link with no ZDR endpoint is a 400 naming why");
  ok(validateSpeechRequest({ input: "hi", provider: { data_collection: "allow", zdr: false } }).bodies.every((b) => b.provider.data_collection === "deny"), "a buyer cannot loosen our data policy through provider");

  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const FAKE_MP3 = Buffer.from("ID3fake-mp3-bytes".repeat(50));
  const audioRes = { ok: true, status: 200, arrayBuffer: async () => FAKE_MP3.buffer.slice(FAKE_MP3.byteOffset, FAKE_MP3.byteOffset + FAKE_MP3.byteLength) };
  let seen = null, seenUrl = null;
  globalThis.fetch = async (url, init) => {
    seenUrl = String(url);
    seen = JSON.parse(init.body);
    return audioRes;
  };
  const out = await speechTool.handler({ input: "hello", voice: "nova" });
  ok(seenUrl.includes("openrouter.ai/api/v1/audio/speech"), "hits OpenRouter's audio speech endpoint");
  ok(seen.model === "mistralai/voxtral-mini-tts-2603" && seen.voice === "gb_jane_confident", "upstream body carries the primary model and mapped voice");
  ok(seen.provider?.data_collection === "deny" && seen.provider?.zdr === true, "the outbound speech body carries our data policy");
  ok(Buffer.isBuffer(out.__binary) && out.__binary.length === FAKE_MP3.length && out.contentType === "audio/mpeg", "raw bytes returned via the __binary sentinel");
  ok(!("user" in seen), "a request we cannot key sends NO user (never a shared placeholder, which would pool every buyer upstream)");

  // Per-buyer `user` (2026-09-18): this wire sent none, which the OpenRouter
  // log showed as an empty Client User ID on every speech row while every chat
  // row carried one. It is what scopes an upstream provider policy block to ONE
  // buyer. Call-time only; this route caches nothing (raw audio bytes).
  {
    const { upstreamUserId: uid } = await import("../src/tools/llm-gateway-kit.js");
    const req = { ip: "203.0.113.9", headers: {}, header: (n) => (String(n).toLowerCase() === "x-forwarded-for" ? "203.0.113.9" : null) };
    const expected = uid(req);
    await speechTool.handler({ input: "hello", voice: "nova" }, req);
    ok(typeof expected === "string" && seen.user === expected, `speech sends the per-buyer user id (${expected})`);
  }

  // A provider outage never becomes the buyer's failure: 502 on the primary
  // walks to the next link; empty audio walks too.
  let calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body).model);
    if (calls.length === 1) return { ok: false, status: 502, text: async () => "provider down" };
    if (calls.length === 2) return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
    return audioRes;
  };
  const walked = await speechTool.handler({ input: "hello", voice: "nova" });
  ok(calls.length === 3 && calls[1] === "x-ai/grok-voice-tts-1.0" && calls[2] === "hexgrad/kokoro-82m", "chain walks past a 502 AND past empty audio");
  ok(Buffer.isBuffer(walked.__binary) && walked.__binary.length === FAKE_MP3.length, "fallback link serves the bytes");

  // Only exhausting every link surfaces an error.
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body).model);
    return { ok: false, status: 503, text: async () => "everything is down" };
  };
  await speechTool.handler({ input: "hello" }).then(
    () => ok(false, "all links down must not serve"),
    (e) => ok(calls.length === 5 && [502, 503].includes(e.statusCode), "all five links tried before the buyer sees an error")
  );
  // A link our own timer ended may have generated, and been billed, upstream:
  // the chat wires' timed-out budget (LLM_MAX_TIMED_OUT_ATTEMPTS, default 2)
  // ends the walk instead of trying every link that way.
  calls = [];
  globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body).model); const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; };
  await speechTool.handler({ input: "hello" }).then(
    () => ok(false, "timed-out links must not serve"),
    (e) => ok(calls.length === 2 && e.statusCode === 504 && e.upstreamTimeout === true, `two timed-out links end the speech walk with a 504 (links tried: ${calls.length})`)
  );
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}

// ---- a stream dropped mid-answer ends with an error frame, not silence ----
// Once the first data frame committed the 200 (and so the settlement), an
// upstream drop used to end the response as if the answer were complete.
{
  const { streamOpenRouterTo: relay, STREAM_DROPPED_FRAME } = await import("../src/tools/llm-gateway-kit.js");
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true, status: 200, headers: { get: () => "text/event-stream" },
    body: { async *[Symbol.asyncIterator]() { yield Buffer.from('data: {"id":"g","choices":[{"delta":{"content":"par"}}]}\n\n'); throw new Error("socket hang up"); } },
  });
  const r = { headersSent: false, chunks: [], ended: false, writeHead() { r.headersSent = true; }, flushHeaders() {}, write(c) { r.chunks.push(String(c)); }, end() { r.ended = true; }, on() {}, once() {}, off() {} };
  const warn = console.warn; console.warn = () => {};
  await relay({ model: "deepseek/deepseek-chat", messages: msg1(), stream: true }, r, { onUsage: () => {} });
  console.warn = warn;
  ok(r.headersSent && r.ended && r.chunks.length === 2 && r.chunks[0].startsWith("data: ") && r.chunks[1] === STREAM_DROPPED_FRAME && /"error"/.test(STREAM_DROPPED_FRAME), "a committed stream that upstream drops ends with one SSE error frame after what was relayed");
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
}


// ---- metered tier: the 402 price is a per-request quote (2026-08-26) ----
{
  const M = TIERS["v1-chat-metered"];
  ok(M.metered === true && M.route === "POST /v1/metered/chat/completions" && Object.keys(TIERS).at(-1) === "v1-chat-metered", "metered tier exists and is listed LAST (tierFor keeps home tiers first)");
  ok(tierFor("anthropic/claude-opus-5") === "v1-chat-premium" && tierAllows("v1-chat-metered", "anthropic/claude-opus-5") && tierAllows("v1-chat-metered", "openai/gpt-5-nano"), "explicit models still resolve to their home tier, and the metered tier admits every flat-tier model");
  const tiny = meteredQuoteUsd({ model: "openai/gpt-5-nano", messages: [{ role: "user", content: "hi" }], max_tokens: 5 });
  ok(tiny.usd === M.price && !tiny.invalid, `a nano "hi" quotes the floor ($${M.price})`);
  const mid = meteredQuoteUsd({ model: "anthropic/claude-opus-5", messages: [{ role: "user", content: "write an essay" }], max_tokens: 2000 });
  const more = meteredQuoteUsd({ model: "anthropic/claude-opus-5", messages: [{ role: "user", content: "write an essay" }], max_tokens: 4000 });
  ok(mid.usd > M.price && more.usd > mid.usd, "the quote grows with max_tokens on a priced model");
  { const streamed = meteredQuoteUsd({ model: "anthropic/claude-opus-5", messages: [{ role: "user", content: "write an essay" }], max_tokens: 2000, stream: true, stream_options: { include_usage: true } });
    ok(streamed.usd === mid.usd, `a streamed request quotes what the same request unstreamed quotes (${streamed.usd} vs ${mid.usd})`); }
  {
    // Above the plateau the quote is the marked-up worst case plus the meter
    // floor (one settlement), rounded up to a micro-dollar; on it, the from price.
    const { worstCaseUpstreamCost: wcOf } = await import("../src/tools/llm-gateway-kit.js");
    const { meterMarkup, METER_FLOOR_USD, METER_FROM_PLATEAU_USD } = await import("../src/gateway-meter.js");
    const midBody = { model: "anthropic/claude-opus-5", messages: [{ role: "user", content: "write an essay" }], max_tokens: 2000 };
    const cost = wcOf(validateRequest(midBody, "v1-chat-metered"), M, 0).totalUsd * meterMarkup();
    ok(cost > METER_FROM_PLATEAU_USD && mid.usd === Math.ceil((cost + METER_FLOOR_USD) * 1e6) / 1e6 && mid.usd - cost >= M.price - 1e-9, "a priced quote is its marked-up worst case plus the meter floor: what is left over the model's cost is at least one settlement");
    const tinyCost = wcOf(validateRequest({ model: "openai/gpt-5-nano", messages: [{ role: "user", content: "hi" }], max_tokens: 5 }, "v1-chat-metered"), M, 0).totalUsd * meterMarkup();
    ok(tinyCost > 0 && tinyCost <= METER_FROM_PLATEAU_USD, "the nano \"hi\" sits on the plateau, which is why it quotes the from price");
  }
  // claude-fable-5.1 is the priciest admitted row with no upstream expiration
  // date (gpt-5-pro, priced above it, retires 2026-12-11).
  const huge = meteredQuoteUsd({ model: "anthropic/claude-fable-5.1", messages: [{ role: "user", content: "x ".repeat(95000) }], max_tokens: 8192, n: 2 });
  ok(huge.overCap === true && huge.usd === METERED_MAX_QUOTE_USD, `a body over the cap quotes the cap ($${METERED_MAX_QUOTE_USD}) and is flagged`);
  let refused = null; try { validateRequest({ model: "anthropic/claude-fable-5.1", messages: [{ role: "user", content: "x ".repeat(95000) }], max_tokens: 8192, n: 2 }, "v1-chat-metered"); } catch (e) { refused = e; }
  ok(refused?.statusCode === 400 && /per-call cap/.test(refused.message), "the handler refuses an over-cap body with a 400 (nothing charged) naming the cap");
  const bad = meteredQuoteUsd({ model: "nope/x", messages: [{ role: "user", content: "hi" }] });
  ok(bad.invalid === true && bad.usd === M.price, "an invalid body quotes the floor and is flagged (the handler's own 400 refuses it)");
  const tool = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-metered");
  ok(typeof tool.quote === "function" && tool.quote({ model: "openai/gpt-5-nano", messages: [{ role: "user", content: "hi" }], max_tokens: 5 }) === M.price, "the catalog entry exposes quote() for payments.js");
  const listed = modelsList().data;
  ok(!listed.some((m) => m.x402.tier === "v1-chat-metered") && listed.filter((m) => m.x402.meteredEndpoint === "/v1/metered/chat/completions").length > 30, "/v1/models lists no duplicate metered ids; chat entries carry meteredEndpoint instead");
}


// ---- reasoning budget must sit under the priced output cap (audit 2026-08-26) ----
{
  const base = { model: "anthropic/claude-opus-5", messages: [{ role: "user", content: "hi" }] };
  let e = null; try { validateRequest({ ...base, max_tokens: 64, reasoning: { max_tokens: 8000 } }, "v1-chat-premium"); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && /below "max_tokens"/.test(e.message), "reasoning.max_tokens >= max_tokens is refused pre-spend (the quote priced max_tokens as the whole output)");
  let e2 = null; try { validateRequest({ ...base, max_tokens: 64, reasoning: { max_tokens: 64 } }, "v1-chat-premium"); } catch (x) { e2 = x; }
  ok(e2?.statusCode === 400, "equal budgets are refused too (strictly below)");
  const v = validateRequest({ ...base, max_tokens: 2000, reasoning: { max_tokens: 1000 } }, "v1-chat-metered");
  ok(v.reasoning?.max_tokens === 1000 && v.max_tokens === 2000, "a reasoning budget under max_tokens passes on the metered tier");
}

// ---- a missing model is served as the tier default, never refused (2026-08-28) ----
{
  const { validateRequest: vr, TIERS: T } = await import("../src/tools/llm-gateway-kit.js");
  for (const [slug, expect] of [["v1-chat-nano", "openai/gpt-6-luna"], ["v1-chat", "openai/gpt-6-luna"], ["v1-chat-pro", "openai/gpt-6.1-terra"], ["v1-chat-premium", "anthropic/claude-opus-5.5"], ["v1-chat-metered", "anthropic/claude-haiku-5.5"]]) {
    const b = vr({ messages: [{ role: "user", content: "hi" }], max_tokens: 16 }, slug, { clamp: false });
    ok(b.model === expect && b.__defaultedModel === expect && !Object.keys(b).includes("__defaultedModel") && T[slug].defaultModel === expect, `${slug}: no model -> ${expect} (marker non-enumerable)`);
    // Inside the tier's own allowlist, or (base's gpt-6-luna) served to a call
    // naming no model while a caller naming it keeps its cheaper home tier.
    const inList = T[slug].prefixes.some((p) => expect === p || expect.startsWith(p.endsWith("/") ? p : p + "-") || expect === p);
    ok(inList || (tierFor(expect) !== slug && T[tierFor(expect)].price <= T[slug].price), `${slug}: the default is inside the tier's own allowlist, or named it keeps a cheaper home (${tierFor(expect)})`);
  }
  const explicit = vr({ model: "qwen/qwen3.8-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 16 }, "v1-chat", { clamp: false });
  ok(explicit.model === "qwen/qwen3.8-flash" && explicit.__defaultedModel === undefined, "an explicit model is never marked as defaulted");
  const routed = vr({ messages: [{ role: "user", content: "hi" }], max_tokens: 16 }, "v1-chat-auto", { clamp: false });
  ok(routed.__defaultedModel === undefined, "the auto tier routes; it does not default");
  // model "default" names no model: served as the tier default, not refused
  const tryVr = (model, slug) => { try { return vr({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 16 }, slug, { clamp: false }); } catch (e) { return { refused: e.message }; } };
  for (const sent of ["default", "DEFAULT", " default "]) {
    const d = tryVr(sent, "v1-chat-metered");
    ok(d.model === T["v1-chat-metered"].defaultModel && d.__defaultedModel === d.model, `model ${JSON.stringify(sent)} -> the metered tier default (${d.refused || d.model})`);
  }
  const dn = tryVr("default", "v1-chat-nano");
  ok(dn.model === T["v1-chat-nano"].defaultModel, `model "default" -> the nano tier default (${dn.refused || dn.model})`);
  const da = tryVr("default", "v1-chat-auto");
  ok(da.__defaultedModel === undefined && typeof da.model === "string" && da.model.includes("/"), `model "default" on the auto tier is routed like no model (${da.refused || da.model})`);
  for (const sent of ["default:online", "default:nitro"]) ok(Boolean(tryVr(sent, "v1-chat-metered").refused), `model ${JSON.stringify(sent)} is still refused`);
}

// ---- GPT-6 Astra + Claude Fable 5.1 on premium (2026-09-18 audit) ----
// gpt-6.2-astra replaced gpt-6-astra on premium 2026-11-19 (RETIRING_MODELS serves the old id by it).
// Live (2026-09-18): openai/gpt-6-astra 1.05M ctx, reasoning mandatory (low..max, no none), no temperature/top_p in
// supported_parameters (OpenRouter drops them silently: measured 200 on both).
// anthropic/claude-fable-5.1 1M ctx, reasoning
// mandatory, new tokenizer (Claude 4.7+ family).
{
  const { costFor, noSamplingKnobs, clampToMargin, reasoningProfile, defaultReasoningFor, FLEX_MODELS } = await import("../src/tools/llm-gateway-kit.js");
  const A = "openai/gpt-6.2-astra", F = "anthropic/claude-fable-5.1";
  ok(tierFor(A) === "v1-chat-premium" && tierFor(F) === "v1-chat-premium" && tierFor("openai/gpt-6.2-astra-pro") === "v1-chat-premium" && tierFor("anthropic/claude-fable-5") === null, "astra, astra-pro and fable-5.1 home on premium; fable-5 (a different model) is not admitted");
  ok(tierAllows("v1-chat-metered", A) && tierAllows("v1-chat-metered", F), "the metered tier admits both (union of the flat tiers)");
  const ca = costFor(A), cf = costFor(F);
  ok(ca === ROW(A) && ca !== ROW("openai/gpt-5"), `astra has its own cost row at the dearest routable endpoint; the boundary-aware "openai/gpt-5" row never matched it`);
  ok(cf === ROW(F) && costFor("anthropic/claude-fable-5") === ROW("anthropic/claude-fable") && cf !== ROW("anthropic/claude"), `fable-5.1 has its own row; the "anthropic/claude" haiku blanket would have under-priced it`);
  ok(costFor("anthropic/claude-opus-5") === ROW("anthropic/claude-opus-5") && costFor("openai/gpt-6.2-sol") === ROW("openai/gpt-6.2-sol") && costFor("anthropic/claude-sonnet-5") === ROW("anthropic/claude-sonnet") && costFor("anthropic/claude-haiku-4.5") === ROW("anthropic/claude-haiku-4.5"), "sol, opus-5, sonnet-5 and haiku-4.5 resolve to their own rows (the live guard checks each against its dearest endpoint)");
  ok(costFor("anthropic/claude-opus-5-fast") === costFor("anthropic/claude-opus-5") && costFor("anthropic/claude-opus-4.7-fast") === ROW("anthropic/claude-opus-4.7"), "the -fast rows are gone (the ids left the catalog 2026-07-24); a stale -fast id falls to its base model's row");
  ok(tokenizerFactor(F) === NEW_TOKENIZER_FACTOR && tokenizerFactor(A) === 1, "fable-5.1 is priced on the newer tokenizer; astra is o200k");
  ok(reasoningProfile(A)?.prefix === "openai/gpt-6.2-astra" && !reasoningProfile(A).efforts.includes("none") && reasoningProfile("openai/gpt-6.2-astra-pro")?.prefix === "openai/gpt-6.2-astra" && reasoningProfile(F)?.id === F, "reasoning rows: astra (prefix, covers -pro, no none), fable-5.1 (exact)");
  ok(defaultReasoningFor(A, "v1-chat-premium") === null && JSON.stringify(defaultReasoningFor(A, "v1-chat-metered")) === '{"effort":"low"}', "premium leaves the model default; metered injects low");
  // The chat wire refuses what the upstream would drop silently, naming the model.
  const tryV = (body) => { try { validateRequest(body, "v1-chat-premium"); return null; } catch (e) { return e; } };
  const e1 = tryV({ model: A, messages: [{ role: "user", content: "hi" }], temperature: 0.2 });
  ok(e1?.statusCode === 400 && /"temperature" is not supported by openai\/gpt-6\.2-astra/.test(e1.message) && /reasoning.effort/.test(e1.message), `astra: temperature refused 400 naming the model and the lever (${e1?.message?.slice(0, 80)})`);
  ok(tryV({ model: A, messages: [{ role: "user", content: "hi" }], top_p: 0.5 })?.statusCode === 400, "astra: top_p refused 400");
  ok(tryV({ model: A, messages: [{ role: "user", content: "hi" }] }) === null && tryV({ model: A, messages: [{ role: "user", content: "hi" }], seed: 7, tools: [{ type: "function", function: { name: "t", parameters: { type: "object" } } }] }) === null, "astra: a plain body, seed and function tools (live: tool_calls returned on the chat wire) still validate");
  ok(tryV({ model: "anthropic/claude-opus-5", messages: [{ role: "user", content: "hi" }], temperature: 0.2 }) === null && noSamplingKnobs(A) && noSamplingKnobs("gpt-6-astra-pro") && !noSamplingKnobs("openai/gpt-5.6-terra"), "the chat-wire sampling refusal is astra-only (opus-5 keeps temperature on this wire; the Messages wire has its own rule)");
  const e2 = tryV({ model: A, messages: [{ role: "user", content: "hi" }], reasoning: { effort: "none" } });
  ok(e2?.statusCode === 400 && /accepts: low, medium, high, xhigh, max/.test(e2.message) && /mandatory/.test(e2.message), `astra: reasoning.effort none refused with the model's list and the reason (${e2?.message?.slice(0, 90)})`);
  ok(tryV({ model: A, messages: [{ role: "user", content: "hi" }], reasoning: { effort: "low" } }) === null && tryV({ model: "openai/gpt-5.6-terra", messages: [{ role: "user", content: "hi" }], reasoning: { effort: "none" } }) === null, "astra takes low; terra (which lists none) still takes none");
  ok(tryV({ model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }], reasoning: { effort: "xhigh" } }) === null || tierFor("openai/gpt-4o") !== "v1-chat-premium", "a model with no reasoning row keeps the generic effort check only");
  // Usable at premium's price: a 4k-char prompt leaves thousands of output tokens on either model.
  for (const m of [A, F]) {
    const b = validateRequest({ model: m, messages: [{ role: "user", content: "x".repeat(4000) }], max_tokens: 8192 }, "v1-chat-premium");
    ok(b.max_tokens >= 4000, `${m}: at $0.50 with a 4k-char prompt the clamp leaves a usable output budget`);
    const probe = { model: m, messages: [{ role: "user", content: "x".repeat(4000) }], max_tokens: 8192 };
    clampToMargin(probe, TIERS["v1-chat-premium"], 0);
    ok(probe.max_tokens === b.max_tokens, `${m}: clampToMargin agrees with validateRequest`);
  }
  const listed = modelsList().data.map((m) => m.id);
  ok(listed.includes(A) && listed.includes(F) && modelsList().data.find((m) => m.id === A).x402.tier === "v1-chat-premium", "/v1/models lists both under premium");
  ok(!FLEX_MODELS.includes(A) && !FLEX_MODELS.includes(F), "neither is flex-first yet (astra's flex endpoint exists upstream but has not been live-verified through a flex call)");
  ok(canonicalModel("claude-fable-5-1-20260724") === F && canonicalModel("gpt-6.2-astra") === A, "dated Anthropic id and bare OpenAI id resolve to the admitted ids");
  ok(canonicalModel("openai/gpt-6-astra") === A && canonicalModel("gpt-6-astra-pro") === "openai/gpt-6.2-astra-pro" && tierAllows("v1-chat-premium", "openai/gpt-6-astra") && tierAllows("v1-chat-metered", "openai/gpt-6-astra-pro") && validateRequest({ model: "openai/gpt-6-astra", messages: [{ role: "user", content: "hi" }] }, "v1-chat-premium").model === A, "gpt-6-astra and -pro stay admitted on premium and metered and are served by their 6.2 twins");
}

// ---- models from the 2026-11-18 live read ------------------------------------
// gpt-6.2-sol (+pro) on pro, gpt-6.2-astra (+pro) on premium, Gemini 4 Carbon
// and Neon on pro, Hydrogen on base, qwen4-max on base (qwen/ family) and
// metered: each on the tiers its dearest endpoint fits, each priced by its own
// row (never a family row), each with its live reasoning efforts.
{
  const { costFor, reasoningProfile, defaultReasoningFor, FLEX_MODELS } = await import("../src/tools/llm-gateway-kit.js");
  const { REQUIRED_MODEL_ROWS } = await import("../src/upstream-costs.js");
  const homes = [
    ["openai/gpt-6.2-sol", "v1-chat-pro", "openai/gpt-6.2-sol"], ["openai/gpt-6.2-sol-pro", "v1-chat-pro", "openai/gpt-6.2-sol"],
    ["openai/gpt-6.2-astra", "v1-chat-premium", "openai/gpt-6.2-astra"], ["openai/gpt-6.2-astra-pro", "v1-chat-premium", "openai/gpt-6.2-astra"],
    ["google/gemini-4-carbon", "v1-chat-pro", "google/gemini-4-carbon"], ["google/gemini-4-neon", "v1-chat-pro", "google/gemini-4-neon"],
    ["google/gemini-4-hydrogen", "v1-chat", "google/gemini-4-hydrogen"], ["qwen/qwen4-max", "v1-chat", "qwen/qwen4-max"],
  ];
  for (const [id, home, row] of homes) {
    ok(tierFor(id) === home && tierAllows("v1-chat-metered", id), `${id}: home ${home} (${tierFor(id)}), and metered`);
    ok(REQUIRED_MODEL_ROWS.includes(row) && costFor(id) === ROW(row), `${id}: priced by its own row ${row}, a required row`);
    ok(reasoningProfile(id) !== null && !reasoningProfile(id).efforts.includes("minimal"), `${id}: has its live reasoning row`);
    const b = validateRequest({ model: id, messages: [{ role: "user", content: "x".repeat(4000) }], max_tokens: TIERS[home].maxTokens }, home);
    ok(b.max_tokens >= 512, `${id}: at ${home}'s price a 4k-char prompt leaves a usable output budget (${b.max_tokens})`);
  }
  ok(!tierAllows("v1-chat-pro", "openai/gpt-6.2-astra") && !tierAllows("v1-chat", "google/gemini-4-carbon") && !tierAllows("v1-chat-nano", "google/gemini-4-hydrogen"), "none is admitted on a tier below its home");
  ok(["google/gemini-4-carbon", "google/gemini-4-hydrogen", "google/gemini-4-neon"].every((m) => FLEX_MODELS.includes(m)) && !FLEX_MODELS.includes("openai/gpt-6.2-sol"), "the Gemini 4 models are flex-first (live flex tag); gpt-6.2 has no flex endpoint");
  ok(reasoningProfile("qwen/qwen4-max").efforts.includes("none") && JSON.stringify(defaultReasoningFor("qwen/qwen4-max", "v1-chat")) === '{"effort":"low"}', "qwen4-max takes none; base injects low");
  ok(!reasoningProfile("openai/gpt-6.2-sol").efforts.includes("none") && !reasoningProfile("google/gemini-4-carbon").efforts.includes("xhigh") && reasoningProfile("google/gemini-4-neon").efforts.includes("xhigh"), "efforts as listed live: sol mandatory, carbon to high, neon to xhigh");
  const listed = modelsList().data;
  for (const [id, home] of homes.filter(([i]) => !i.endsWith("-pro"))) ok(listed.find((m) => m.id === id)?.x402?.tier === home, `/v1/models lists ${id} under ${home}`);
  ok(!listed.some((m) => m.id === "openai/gpt-6-astra"), "/v1/models no longer lists gpt-6-astra");
  ok(listed.find((m) => m.id === "qwen/qwen4-max")?.x402?.meteredEndpoint === "/v1/metered/chat/completions", "qwen4-max is named on /v1/models with its metered endpoint");
}

// ---- price by model (2026-09-22) ------------------------------------------
// A flat route asked for another flat tier's model used to answer 400 naming
// that tier. Now the 402 quotes the model's HOME tier price (tierQuote) and a
// request gated at that price is served under the home tier's whole config.
// Every assertion that says "served as premium" is paired with the config
// field that would differ had the ROUTE tier served it.
{
  const { flatTierQuoteUsd, servedTierFor, isFlatTier } = await import("../src/tools/llm-gateway-kit.js");
  const byS = (s) => LLM_GATEWAY_TOOLS.find((t) => t.slug === s);
  const base = byS("v1-chat"), nano = byS("v1-chat-nano"), premium = byS("v1-chat-premium");
  const OPUS = "anthropic/claude-opus-5";
  const m = msg1("hi");
  // the quote: home tier price, else the route's own
  ok(base.tierQuote({ model: OPUS, messages: m }) === TIERS["v1-chat-premium"].price, "base route + premium model quotes the premium price");
  ok(base.tierQuote({ model: "openai/gpt-4o-mini", messages: m }) === TIERS["v1-chat"].price && base.tierQuote({ messages: m }) === TIERS["v1-chat"].price, "base route + base model (or the tier default) keeps the base price");
  ok(base.tierQuote({ model: "not-a-real/model", messages: m }) === TIERS["v1-chat"].price, "an unknown model quotes the route price (the handler's 400 refuses it, uncharged)");
  ok(nano.tierQuote({ model: OPUS, messages: m }) === TIERS["v1-chat-premium"].price, "nano route + premium model quotes the premium price");
  ok(premium.tierQuote({ model: "gpt-5.6-luna", messages: m }) === TIERS["v1-chat-nano"].price, "premium route + a nano-home model quotes the nano price (served as nano)");
  ok(base.tierQuote({ model: `${OPUS}:online`, messages: m }) === TIERS["v1-chat"].price, "a refused cost variant never crosses tiers (the route's 400 answers it)");
  ok(flatTierQuoteUsd("v1-chat", "stealth/ox-alpha") === TIERS["v1-chat"].price && !("v1-chat-ox" in TIERS), "an id no tier homes quotes the route's own price (the retired preview model's id)");
  ok(flatTierQuoteUsd("v1-chat-auto", OPUS) === TIERS["v1-chat-auto"].price && !isFlatTier("v1-chat-auto") && !isFlatTier("v1-chat-grounded") && !isFlatTier("v1-chat-metered"), "router, grounded and metered tiers are neither routes nor homes");
  ok(["v1-chat-auto", "v1-chat-grounded", "v1-chat-metered"].every((s) => !byS(s) || typeof byS(s).tierQuote !== "function"), "only the four flat chat routes carry tierQuote");
  ok(["v1-chat-nano", "v1-chat", "v1-chat-pro", "v1-chat-premium"].every((s) => typeof byS(s).tierQuote === "function" && typeof byS(s).quote !== "function"), "no flat route carries `quote` (route-execute, /api/pricing and the card gross-up key on it)");
  ok(base.price === "$0.02" && premium.price === "$0.50" && nano.price === "$0.003", "static catalog prices are unchanged (/api/pricing, /openapi.json)");
  // the serving decision: only a request GATED at the home price crosses
  ok(servedTierFor("v1-chat", OPUS, { __meteredQuoteUsd: 0.5 }) === "v1-chat-premium", "gated at the premium price -> served as premium");
  ok(servedTierFor("v1-chat", OPUS, { __meteredQuoteUsd: 0.02 }) === "v1-chat", "gated at the base price -> stays base (the 400)");
  ok(servedTierFor("v1-chat", OPUS, undefined) === "v1-chat" && servedTierFor("v1-chat", OPUS, {}) === "v1-chat", "no request (route-execute) or no stashed price (FREE_MODE) -> stays on the route tier");
  ok(servedTierFor("v1-chat", "openai/gpt-4o-mini", { __meteredQuoteUsd: 0.5 }) === "v1-chat", "a same-tier model is never moved, whatever the stash");

  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  let seen = [];
  const reply = (model) => ({ id: "gen-x", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6, cost: 0.00002 } });
  const okFetch = async (url, init) => { const b = JSON.parse(init.body); seen.push(b); return { ok: true, status: 200, text: async () => JSON.stringify(reply(b.model)), headers: { get: () => "application/json" } }; };
  globalThis.fetch = okFetch;
  const reqAt = (usd) => ({ header: () => undefined, headers: {}, ip: "127.0.0.1", ...(usd == null ? {} : { __meteredQuoteUsd: usd }) });
  try {
    // served as premium: premium max_price, premium output cap, premium reasoning default
    seen = [];
    const out = await base.handler({ model: OPUS, messages: m, max_tokens: 6000 }, reqAt(0.5)).catch((e) => ({ threw: `${e?.statusCode} ${e?.message}` }));
    const b = seen[0];
    ok(b?.model === OPUS && JSON.stringify(b.provider?.max_price) === JSON.stringify(TIERS["v1-chat-premium"].maxPrice), `served with premium's provider.max_price (${JSON.stringify(b?.provider?.max_price)}), not base's ${JSON.stringify(TIERS["v1-chat"].maxPrice)}`);
    ok(b?.max_tokens === 6000 && 6000 > TIERS["v1-chat"].maxTokens, `premium's output cap applies (${b?.max_tokens} tokens; base caps at ${TIERS["v1-chat"].maxTokens})`);
    ok(b && b.reasoning === undefined, "premium's reasoning default applies (model default; base would inject a low effort)");
    ok(out.agent402_tier?.served === "v1-chat-premium" && out.agent402_tier?.priceUsd === 0.5 && out.agent402_tier?.route === "/v1/chat/completions", `the answer names the served tier (${JSON.stringify(out.agent402_tier)})`);
    ok(!out.agent402_metered || out.agent402_metered.youPaidUsd === 0.5, "the metered hint (when present) compares against the price actually paid");
    const { _testEventsForTest } = await import("../src/posthog.js");
    await new Promise((r) => setTimeout(r, 20));
    const ev = _testEventsForTest().filter((e) => e.event === "gateway_usage").pop();
    ok(ev?.properties.tier === "v1-chat-premium" && ev?.properties.routeTier === "v1-chat" && ev?.properties.priceUsd === 0.5, `telemetry records the served tier and the route (${ev?.properties.tier} via ${ev?.properties.routeTier}, $${ev?.properties.priceUsd})`);
    // nano route: the served tier's chain, not nano's fallbacks or price sort
    seen = [];
    globalThis.fetch = async (url, init) => { const bb = JSON.parse(init.body); seen.push(bb); return { ok: false, status: 502, text: async () => "provider down", headers: { get: () => "text/plain" } }; };
    let e1 = null; try { await nano.handler({ model: OPUS, messages: m }, reqAt(0.5)); } catch (x) { e1 = x; }
    ok(e1?.statusCode === 502 && seen.length >= 1 && seen.every((x) => x.model === OPUS) && seen.every((x) => x.provider?.sort === undefined), `nano route served as premium walks premium's chain only, no nano fallbacks or price sort (tried ${seen.map((x) => x.model).join(",")})`);
    globalThis.fetch = okFetch;
    // not gated at the home price: the existing 400, before any upstream call
    for (const [label, r] of [["gated at the base price", reqAt(0.02)], ["no request (route-execute)", undefined], ["no stashed price (FREE_MODE)", reqAt(null)]]) {
      seen = [];
      let e = null; try { await base.handler({ model: OPUS, messages: m }, r); } catch (x) { e = x; }
      ok(e?.statusCode === 400 && /served by the v1-chat-premium tier/.test(e.message) && seen.length === 0, `${label}: 400 naming the home tier, nothing sent upstream`);
    }
    // unknown model: the existing allowlist 400 whatever the stash
    {
      seen = [];
      let e = null; try { await base.handler({ model: "not-a-real/model", messages: m }, reqAt(0.5)); } catch (x) { e = x; }
      ok(e?.statusCode === 400 && /not in the gateway allowlist/.test(e.message) && seen.length === 0, "an unknown model keeps the allowlist 400");
    }
    // same-tier model: unchanged config, no disclosure
    seen = [];
    const same = await base.handler({ model: "openai/gpt-4o-mini", messages: m }, reqAt(0.02)).catch((e) => ({ threw: `${e?.statusCode} ${e?.message}` }));
    ok(JSON.stringify(seen[0]?.provider?.max_price) === JSON.stringify(TIERS["v1-chat"].maxPrice) && same.agent402_tier === undefined, "base route + base model: base config, no agent402_tier");
    // a crossed request is never written to the prompt cache (the pre-paywall read keys on the route tier)
    const creq = reqAt(0.5);
    const cached = await base.handler({ model: OPUS, messages: m, cache: true }, creq).catch((e) => ({ threw: `${e?.statusCode} ${e?.message}` }));
    ok(!cached.threw, `the cache:true cross-tier call is served (${cached.threw || "ok"})`);
    ok(creq.__deferredCache === undefined, "a request served as another tier is not queued for the prompt cache");
    let keyErr = null; try { promptCacheKey("v1-chat", { model: OPUS, messages: m, cache: true }); } catch (x) { keyErr = x; }
    ok(keyErr?.statusCode === 400, "the route-tier cache key still refuses the cross-tier body, so no free replay can bypass the 402");
  } finally { globalThis.fetch = realFetch; delete process.env.OPENROUTER_API_KEY; }
}

// ---- model "auto" on a flat route (2026-09-29) -----------------------------
// v1-chat answered 400 'Model "auto" is not in the gateway allowlist' to real
// callers. Now every flat route quotes the AUTO price for it and, once gated
// there, serves it under the auto tier's caps with agent402_router. Never the
// route tier's (dearer) caps for the auto price, and never at all when the
// request was not gated at the auto price.
{
  const { servedTierFor, AUTO_TIER } = await import("../src/tools/llm-gateway-kit.js");
  const byS = (s) => LLM_GATEWAY_TOOLS.find((t) => t.slug === s);
  const AUTO = TIERS["v1-chat-auto"];
  const m = msg1("hi");
  for (const s of ["v1-chat-nano", "v1-chat", "v1-chat-pro", "v1-chat-premium"]) {
    ok(byS(s).tierQuote({ model: "auto", messages: m }) === AUTO.price, `${s} route + model "auto" quotes the auto price ($${AUTO.price})`);
    ok(servedTierFor(s, "auto", { __meteredQuoteUsd: AUTO.price }) === AUTO_TIER, `${s}: gated at the auto price -> served as the auto tier`);
  }
  ok(servedTierFor("v1-chat-nano", "auto", { __meteredQuoteUsd: TIERS["v1-chat-nano"].price }) === "v1-chat-nano", "gated at the nano price (below auto) -> not served as auto");
  ok(byS("v1-chat-auto").tierQuote === undefined && byS("v1-chat-metered").tierQuote === undefined, "the auto and metered routes are unchanged (no tierQuote)");
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  let seen = [];
  globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); seen.push(b); return { ok: true, status: 200, text: async () => JSON.stringify({ id: "g", object: "chat.completion", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6, cost: 0.00001 } }), headers: { get: () => "application/json" } }; };
  const reqAt = (usd) => ({ header: () => undefined, headers: {}, ip: "127.0.0.1", ...(usd == null ? {} : { __meteredQuoteUsd: usd }) });
  try {
    seen = [];
    const out = await byS("v1-chat-premium").handler({ model: "auto", messages: m, max_tokens: 6000 }, reqAt(AUTO.price));
    const b = seen[0];
    ok(b && b.model === AUTO_RANKINGS.balanced.general[0], `served the auto ranking's head (${b?.model})`);
    ok(b?.max_tokens <= AUTO.maxTokens, `auto's output cap applies, not premium's (${b?.max_tokens} <= ${AUTO.maxTokens})`);
    ok(JSON.stringify(b?.provider?.max_price) === JSON.stringify(AUTO.maxPrice), "auto's provider.max_price rides upstream");
    ok(out.agent402_router?.category === "general" && out.agent402_router?.quality === "balanced", `the answer carries agent402_router (${JSON.stringify(out.agent402_router)})`);
    ok(out.agent402_tier?.served === AUTO_TIER && out.agent402_tier?.priceUsd === AUTO.price && out.agent402_tier?.route === "/v1/premium/chat/completions", `and agent402_tier names the auto tier (${JSON.stringify(out.agent402_tier)})`);
    seen = [];
    const q = await byS("v1-chat").handler({ model: "auto", quality: "fast", messages: msg1("def f(x): return x") }, reqAt(AUTO.price));
    ok(q.agent402_router?.quality === "fast" && q.agent402_router?.category === "code" && seen[0]?.model === AUTO_RANKINGS.fast.code[0], "the quality knob works through a flat route");
    for (const [label, r] of [["no request (route-execute)", undefined], ["no stashed price (FREE_MODE)", reqAt(null)], ["gated at the nano price", reqAt(TIERS["v1-chat-nano"].price)]]) {
      seen = [];
      let e = null; try { await byS("v1-chat-nano").handler({ model: "auto", messages: m }, r); } catch (x) { e = x; }
      ok(e?.statusCode === 400 && /routed by the v1-chat-auto tier/.test(e.message) && /\/v1\/auto\/chat\/completions/.test(e.message) && seen.length === 0, `${label}: 400 naming the auto route, nothing sent upstream`);
    }
    // control: an explicit model on its own route is untouched
    seen = [];
    const plain = await byS("v1-chat").handler({ model: "qwen/qwen3.8-flash", messages: m }, reqAt(TIERS["v1-chat"].price));
    ok(plain.agent402_router === undefined && plain.agent402_tier === undefined && seen[0]?.model === "qwen/qwen3.8-flash", "control: an explicit base model on the base route is served as before");
  } finally { globalThis.fetch = realFetch; delete process.env.OPENROUTER_API_KEY; }
}

// ---- Meta Muse (2026-09-23) -------------------------------------------------
{
  const { refuseCostVariants, defaultReasoningFor } = await import("../src/tools/llm-gateway-kit.js");
  ok(tierFor("meta/muse-glimmer-30b") === "v1-chat" && tierFor("meta/muse-spark-1.3") === "v1-chat", "Muse Glimmer 30B and Muse Spark are served on the base tier");
  ok(defaultReasoningFor("meta/muse-spark-1.3", "v1-chat")?.effort === "minimal", "Spark's mandatory reasoning gets minimal effort on the base tier");
  ok(tierFor("meta/muse-spark-1.3-contributor") === null && tierFor("meta/muse-glimmer-30b-contributor") === null, "a -contributor listing is never admitted by a family entry");
  let err = null; try { refuseCostVariants("meta/muse-spark-1.3-contributor"); } catch (e) { err = e; }
  ok(err?.statusCode === 400 && /never routed there/.test(err.message) && /"meta\/muse-spark-1\.3"/.test(err.message), "a -contributor listing is refused by name, naming the plain id");
  let err2 = null; try { refuseCostVariants("meta/muse-glimmer-30b"); } catch (e) { err2 = e; }
  ok(err2 === null, "the plain listing is not refused");
  ok(defaultReasoningFor("meta/muse-glimmer-30b", "v1-chat")?.effort === "low", "Glimmer's mandatory reasoning gets the lowest effort on the base tier");
}

// ---- 2026-09-24 upstream audit: new ids, rows and refusals ----
{
  const K = await import("../src/tools/llm-gateway-kit.js");
  const { costFor: cf, reasoningProfile: rp, defaultReasoningFor: dr, flexEligible: fe, RETIRING_MODELS, retiringModel } = K;
  // qwen3.8-max-prime: its own row, so the metered tier's provider.max_price is not under its only endpoint.
  ok(cf("qwen/qwen3.8-max-prime") === ROW("qwen/qwen3.8-max-prime") && cf("qwen/qwen3.8-max-0902") === ROW("qwen/"), "qwen3.8-max-prime has its own row; the qwen/ family row still prices the rest");
  ok(tierAllows("v1-chat-metered", "qwen/qwen3.8-max-prime") && JSON.stringify(dr("qwen/qwen3.8-max-prime", "v1-chat-metered")) === '{"effort":"minimal"}', "qwen3.8-max-prime is metered-admitted and gets the lowest effort there (mandatory, default xhigh upstream)");
  // Retiring ids: served by their successor (since 2026-10-02; refused by name
  // before), the swap named in the reply, never priced as themselves.
  // A scheduled entry (asItselfUntil) is read on its date, when it takes effect.
  for (const id of Object.keys(RETIRING_MODELS)) {
    const { use, until, asItselfUntil } = RETIRING_MODELS[id];
    if (asItselfUntil) K.setRetiringClockForTest(() => Date.parse(`${until}T00:00:00Z`));
    ok(retiringModel(id + ":nitro")?.id === id && tierFor(id) === tierFor(use), `${id}: resolves to the successor's tier (${tierFor(use)}), a :variant too`);
    const b = validateRequest({ model: id, messages: [{ role: "user", content: "hi" }] }, tierFor(use));
    ok(b.model === use && b.__substitutedFrom === id && !Object.keys(b).includes("__substitutedFrom"), `${id}: served as ${use}, the requested id carried non-enumerably for the reply`);
    K.setRetiringClockForTest(null);
  }
  // Read as of a fixed day the table was checked against (rows only ever
  // leave), so the check holds on any date: a scheduled entry's row is kept
  // until its date, and the loop above proves a retired id is served (and so
  // priced) as its successor from that date whether or not its row is left.
  {
    const TABLE_CHECKED = Date.parse("2026-12-16T00:00:00Z");
    ok(!K.modelCostRows().some(([p]) => Object.hasOwn(RETIRING_MODELS, p) && !K.retirementPending(RETIRING_MODELS[p], TABLE_CHECKED)), "no cost row prices a retiring id (a scheduled one keeps its row until its date)");
  }
  // gemini-4-argon retired 2026-12-15: its served-as-itself rows (flex and
  // reasoning efforts) left with the date, and a caller naming it, bare or
  // with a routing variant, is served by gemini-4-neon in the same shape.
  {
    const ARGON = "google/gemini-4-argon", NEON = "google/gemini-4-neon";
    const e = RETIRING_MODELS[ARGON];
    ok(e && e.until === "2026-12-15" && e.use === NEON && !("asItself" in e), "gemini-4-argon's entry carries no asItself rows after its date");
    K.setRetiringClockForTest(() => Date.parse("2026-12-15T00:00:00Z"));
    try {
      ok(!K.flexModelIds().includes(ARGON) && !K.flexEligible(ARGON) && K.reasoningProfile(ARGON)?.prefix !== ARGON, "from its date argon is neither a flex id nor a reasoning row of its own");
      for (const slug of ["v1-chat-pro", "v1-chat-premium", "v1-chat-metered"]) {
        for (const asked of [ARGON, `${ARGON}:nitro`, "gemini-4-argon"]) {
          const v = validateRequest({ model: asked, messages: msg1(), max_tokens: 16 }, slug, { clamp: false });
          ok(v.model.split(":")[0] === NEON && String(v.__substitutedFrom || "").includes("gemini-4-argon"), `${slug}: ${asked} is served as ${v.model}, the requested id named for the reply`);
        }
      }
    } finally { K.setRetiringClockForTest(null); }
  }
  // OpenAI's 2027-01-14 shutdown of gpt-4o, gpt-4o-mini, gpt-4.1, gpt-4.1-mini:
  // served as themselves until the day, then by the scheduled successor.
  {
    const sched = [["openai/gpt-4o", "openai/gpt-6.1-terra", "v1-chat-pro"], ["openai/gpt-4o-mini", "openai/gpt-6-luna", "v1-chat"], ["openai/gpt-4.1", "openai/gpt-6.1-sol", "v1-chat-pro"], ["openai/gpt-4.1-mini", "openai/gpt-6-luna", "v1-chat"]];
    const m1 = [{ role: "user", content: "hi" }];
    for (const [id, use, home] of sched) {
      ok(RETIRING_MODELS[id]?.until === "2027-01-14" && RETIRING_MODELS[id].use === use && RETIRING_MODELS[id].asItselfUntil === true, `${id}: scheduled to retire 2027-01-14, successor ${use}`);
      K.setRetiringClockForTest(() => Date.parse("2027-01-13T23:59:59Z"));
      const before = validateRequest({ model: id, messages: m1 }, home);
      ok(!retiringModel(id) && tierFor(id) === home && before.model === id && before.__substitutedFrom === undefined && cf(id) === ROW(id), `${id}: the day before, served as itself on ${home} and priced by its own row`);
      K.setRetiringClockForTest(() => Date.parse("2027-01-14T00:00:00Z"));
      const after = validateRequest({ model: id, messages: m1 }, tierFor(use));
      ok(after.model === use && after.__substitutedFrom === id && retiringModel(id + "-2024-08-06")?.use === use, `${id}: from 2027-01-14 served as ${use} (priced and served on its home, ${tierFor(use)}), the swap named, a dated snapshot retiring with it`);
      K.setRetiringClockForTest(null);
    }
    K.setRetiringClockForTest(() => Date.parse("2027-01-14T00:00:00Z"));
    const dated = validateRequest({ model: "openai/gpt-4o-2024-08-06", messages: m1 }, "v1-chat-pro");
    ok(dated.model === "openai/gpt-6.1-terra" && dated.__substitutedFrom === "openai/gpt-4o-2024-08-06", "a dated snapshot follows its family id onto the successor, the requested snapshot named");
    K.setRetiringClockForTest(() => Date.parse("2027-01-13T23:59:59Z"));
    ok(validateRequest({ model: "openai/gpt-4o-2024-08-06", messages: m1 }, "v1-chat-pro").model === "openai/gpt-4o-2024-08-06", "before the date a dated snapshot is served as asked");
    K.setRetiringClockForTest(null);
  }
  // Claude Sonnet 4.5 retires 2026-11-30: a stock Anthropic client's dated id
  // is served as itself until the day, then by claude-sonnet-5.5, the swap named.
  {
    const id = "anthropic/claude-sonnet-4.5", use = "anthropic/claude-sonnet-5.5", m1 = [{ role: "user", content: "hi" }];
    ok(RETIRING_MODELS[id]?.until === "2026-11-30" && RETIRING_MODELS[id].use === use && RETIRING_MODELS[id].asItselfUntil === true, `${id}: scheduled to retire 2026-11-30, successor ${use}`);
    const home = tierFor(use);
    K.setRetiringClockForTest(() => Date.parse("2026-11-29T23:59:59Z"));
    const before = validateRequest({ model: "claude-sonnet-4-5-20250929", messages: m1 }, home);
    ok(!retiringModel("claude-sonnet-4-5-20250929") && before.model === id && before.__substitutedFrom === undefined, `the day before, the dated Anthropic id is served as ${id} (${before.model})`);
    K.setRetiringClockForTest(() => Date.parse("2026-11-30T00:00:00Z"));
    const after = validateRequest({ model: "claude-sonnet-4-5-20250929", messages: m1 }, home);
    ok(after.model === use && after.__substitutedFrom === id, `from 2026-11-30 the dated Anthropic id is served as ${use}, the swap named (${after.model}, from ${after.__substitutedFrom})`);
    K.setRetiringClockForTest(null);
  }
  // gpt-5-codex and gpt-5-chat-latest (and the catalog's gpt-5-chat) shut down
  // 2026-07-23: a call naming one on premium is served by gpt-6.2-sol there
  // (gpt-5.6-sol until it left premium 2026-12-13).
  for (const id of ["openai/gpt-5-codex", "openai/gpt-5-chat-latest", "openai/gpt-5-chat"]) {
    const r = validateRequest({ model: id, messages: [{ role: "user", content: "hi" }] }, "v1-chat-premium");
    ok(RETIRING_MODELS[id]?.until === "2026-07-23" && r.model === "openai/gpt-6.2-sol" && r.__substitutedFrom === id, `${id}: shut down 2026-07-23, served on premium as gpt-6.2-sol with the swap named`);
  }
  // OpenAI's 2026-12-11 shutdown of GPT-5 (mini, nano, pro), o3 and o3-pro:
  // each served as itself on its tier until the day, then by the named
  // successor on that same tier, the swap named, a dated snapshot following.
  {
    const sched = [
      ["openai/gpt-5", "openai/gpt-6.1-sol", "v1-chat-premium"], ["openai/gpt-5-mini", "openai/gpt-6.1-terra", "v1-chat-premium"],
      ["openai/gpt-5-nano", "openai/gpt-6-luna", "v1-chat-nano"], ["openai/gpt-5-pro", "openai/gpt-6.1-sol-pro", "v1-chat-premium"],
      ["openai/o3", "openai/gpt-6.1-sol", "v1-chat-premium"], ["openai/o3-pro", "openai/gpt-6.1-sol-pro", "v1-chat-premium"],
    ];
    const m1 = [{ role: "user", content: "hi" }];
    for (const [id, use, home] of sched) {
      K.setRetiringClockForTest(() => Date.parse("2026-12-11T00:00:00Z"));
      ok(RETIRING_MODELS[id]?.until === "2026-12-11" && RETIRING_MODELS[id].use === use && RETIRING_MODELS[id].asItselfUntil === true && tierAllows(home, use, id), `${id}: scheduled to retire 2026-12-11, successor ${use} admitted on ${home} for a call naming it`);
      K.setRetiringClockForTest(() => Date.parse("2026-12-10T23:59:59Z"));
      const before = validateRequest({ model: id, messages: m1 }, home);
      ok(!retiringModel(id) && tierFor(id) === home && before.model === id && before.__substitutedFrom === undefined, `${id}: the day before, served as itself on ${home}`);
      K.setRetiringClockForTest(() => Date.parse("2026-12-11T00:00:00Z"));
      const after = validateRequest({ model: id, messages: m1 }, home);
      ok(after.model === use && after.__substitutedFrom === id && retiringModel(`${id}-2025-08-07`)?.use === use, `${id}: from 2026-12-11 served as ${use} on ${home}, the swap named, a dated snapshot retiring with it`);
      K.setRetiringClockForTest(null);
    }
    // A call naming a scheduled id stays, from its date, on every tier that
    // admitted it the day before, served there by the successor (2026-11-01:
    // gpt-5-nano on base and premium would have moved to nano, gpt-5.6-luna's
    // only flat home, or answered 400 where no price was gated). On each flat
    // home the margin clamp prices the successor from its own row and serves a
    // short prompt (a 400 there would mean the tier price no longer covers it),
    // and the route's own price holds (no cross-tier move).
    const scheduled = Object.keys(RETIRING_MODELS).filter((id) => RETIRING_MODELS[id].asItselfUntil);
    ok(["openai/gpt-5", "openai/gpt-5-mini", "openai/gpt-5-nano", "openai/gpt-5-pro", "openai/o3", "openai/o3-pro"].every((id) => scheduled.includes(id)), `all six 2026-12-11 ids are looped (${scheduled.length} scheduled ids)`);
    for (const id of scheduled) {
      const { use, until } = RETIRING_MODELS[id];
      const day = Date.parse(`${until}T00:00:00Z`);
      K.setRetiringClockForTest(() => day - 1000);
      const homes = Object.keys(TIERS).filter((s) => tierAllows(s, id));
      K.setRetiringClockForTest(() => day);
      const lost = homes.filter((s) => !tierAllows(s, K.canonicalModel(id), id));
      ok(homes.length > 0 && lost.length === 0, `${id}: served by ${use} on every home tier (${homes.join(", ")})${lost.length ? `; lost on ${lost.join(", ")}` : ""}`);
      for (const s of homes.filter((h) => K.isFlatTier(h))) {
        let served = null, err = null;
        try { served = validateRequest({ model: id, messages: m1, max_tokens: 64 }, s); } catch (e) { err = e; }
        ok(served?.model === use && served.__substitutedFrom === id && cf(use) !== null && K.crossTierHome(s, id) === null && K.flatTierQuoteUsd(s, id) === TIERS[s].price,
          `${id} on ${s}: served as ${use} under the margin clamp at ${s}'s own price, priced by its own row${err ? ` (${err.statusCode} ${err.message.slice(0, 80)})` : ""}`);
      }
      K.setRetiringClockForTest(null);
    }
    // gpt-5-nano on base and premium from 2026-12-11: gpt-6-luna keeps the
    // whole tier output cap under the clamp, at the route's own price.
    K.setRetiringClockForTest(() => Date.parse("2026-12-11T00:00:00Z"));
    for (const s of ["v1-chat", "v1-chat-premium"]) {
      const b = validateRequest({ model: "openai/gpt-5-nano", messages: m1, max_tokens: TIERS[s].maxTokens }, s);
      ok(b.model === "openai/gpt-6-luna" && b.max_tokens === TIERS[s].maxTokens, `gpt-5-nano on ${s} from 2026-12-11: gpt-6-luna with the full ${TIERS[s].maxTokens}-token cap`);
      ok(K.crossTierHome(s, "openai/gpt-5-nano") === null && K.flatTierQuoteUsd(s, "openai/gpt-5-nano") === TIERS[s].price, `gpt-5-nano on ${s} from 2026-12-11 is quoted at ${s}'s own price`);
    }
    {
      const { validateMessagesRequest } = await import("../src/tools/llm-messages-kit.js");
      const { validateResponsesRequest } = await import("../src/tools/llm-responses-kit.js");
      const mm = validateMessagesRequest({ model: "openai/gpt-5-nano", max_tokens: 64, messages: m1 }, "v1-chat");
      const rr = validateResponsesRequest({ model: "openai/gpt-5-nano", input: "hi", max_output_tokens: 64 }, "v1-chat-premium");
      ok(mm.body.model === "openai/gpt-6-luna" && rr.body.model === "openai/gpt-6-luna", `Messages (base) and Responses (premium): gpt-5-nano from 2026-12-11 served as gpt-6-luna on the route's tier (${mm.body.model}, ${rr.body.model})`);
    }
    K.setRetiringClockForTest(null);
    // gpt-4o-mini's availability successor is not itself retiring, and serves
    // where gpt-4o-mini does on the budget router.
    const succ = K.AVAILABILITY_SUCCESSORS["openai/gpt-4o-mini"] || [];
    ok(succ.length > 0 && succ.every((m) => !Object.hasOwn(RETIRING_MODELS, m)), `gpt-4o-mini's availability successors (${succ.join(", ")}) are not on the retirement table`);
    ok(K.failoverChain("openai/gpt-4o-mini", "v1-chat-auto")[1] === "openai/gpt-6-luna", "on auto, gpt-4o-mini fails over to gpt-6-luna first");
  }
  // Gemini 2.5 (upstream expiration 2026-10-20): refused by name on every tier
  // and wire, the successor live on a tier we serve, gone from flex and pricing.
  for (const id of ["google/gemini-2.5-flash-lite", "google/gemini-2.5-flash", "google/gemini-2.5-pro"]) {
    ok(RETIRING_MODELS[id]?.until === "2026-10-20" && !!tierFor(RETIRING_MODELS[id].use), `${id}: retiring on 2026-10-20, successor ${RETIRING_MODELS[id]?.use} admitted on ${RETIRING_MODELS[id] && tierFor(RETIRING_MODELS[id].use)}`);
    ok(!K.FLEX_MODELS.includes(id) && !Object.values(TIERS).some((t) => (t.prefixes || []).includes(id) || (t.fallbacks || []).includes(id)), `${id}: in no tier prefix, fallback or flex entry`);
    ok(!Object.values(AUTO_RANKINGS).some((b) => Object.values(b).flat().includes(id)), `${id}: in no auto ranking`);
    for (const tier of ["v1-chat-nano", "v1-chat", "v1-chat-pro", "v1-chat-premium", "v1-chat-metered"]) {
      // Every tier treats the retiring id exactly as it treats its successor.
      const run = (m) => { try { return { model: validateRequest({ model: m, messages: [{ role: "user", content: "hi" }] }, tier).model }; } catch (x) { return { status: x.statusCode }; } };
      const a = run(id), b = run(RETIRING_MODELS[id].use);
      ok(JSON.stringify(a) === JSON.stringify(b), `${id} on ${tier}: same outcome as ${RETIRING_MODELS[id].use} (${JSON.stringify(a)})`);
    }
    ok(tierFor(id + "-preview-09-2025") === null || !String(tierFor(id + "-preview-09-2025")).length, `${id}: dated/preview twins are not admitted by a family prefix either`);
  }
  // Laguna 2.1 (upstream expiration 2026-10-31): out of every tier list, each
  // caller served the nano model of its size class, on every tier that serves it.
  for (const [id, use] of [["poolside/laguna-xs-2.1", "mistralai/ministral-3b-2512"], ["poolside/laguna-s-2.1", "mistralai/ministral-8b-2512"]]) {
    ok(RETIRING_MODELS[id]?.until === "2026-10-31" && RETIRING_MODELS[id]?.use === use && tierFor(use) === "v1-chat-nano", `${id}: retiring on 2026-10-31, served as ${use} on nano`);
    ok(!Object.values(TIERS).some((t) => (t.prefixes || []).includes(id) || (t.fallbacks || []).includes(id)) && !K.FLEX_MODELS.includes(id), `${id}: in no tier prefix, fallback or flex entry`);
    for (const [m, want] of [[id, use], [id + ":free", use], [id + ":nitro", use + ":nitro"]]) {
      // A routing variant rides onto the successor; ":free" does not (no free successor exists upstream).
      const b = validateRequest({ model: m, messages: [{ role: "user", content: "hi" }] }, "v1-chat-nano");
      ok(b.model === want && b.__substitutedFrom === id, `${m}: served as ${want} with the swap named`);
    }
  }
  ok(tierFor("deepseek/deepseek-chat") === "v1-chat-nano" && tierAllows("v1-chat", "deepseek/deepseek-v4-flash"), "the deepseek family is otherwise unchanged");
  // deepseek-v3.2 left RETIRING_MODELS when its upstream expiration date was
  // withdrawn: sold again on base and metered, priced by its own row.
  {
    const id = "deepseek/deepseek-v3.2";
    ok(!retiringModel(id) && tierFor(id) === "v1-chat" && tierAllows("v1-chat-metered", id), "deepseek-v3.2: admitted again on base (its home) and metered");
    ok(cf(id) === ROW(id) && cf("deepseek/deepseek-chat") === ROW("deepseek/"), "deepseek-v3.2 has its own row; the deepseek/ family row still prices the rest");
    // deepseek-v4-flash gained a provider dearer than the family row (live
    // catalog 2026-10-15): its own row keeps rule 4 and the per-link clamp whole.
    ok(cf("deepseek/deepseek-v4-flash") === ROW("deepseek/deepseek-v4-flash") && ROW("deepseek/deepseek-v4-flash") !== undefined, "deepseek-v4-flash is priced by its own row");
    let e = null; try { validateRequest({ model: id, messages: [{ role: "user", content: "hi" }] }, "v1-chat"); } catch (x) { e = x; }
    ok(e === null, "deepseek-v3.2 validates on the base tier (no retirement refusal)");
    const body = { model: id, messages: [{ role: "user", content: "hi" }], max_tokens: 64 };
    const base = K.worstCaseUpstreamCost(body, TIERS["v1-chat"]).cost, metered = K.worstCaseUpstreamCost(body, TIERS["v1-chat-metered"]).cost;
    const rv = ROW(id);
    ok(base.prompt === Math.min(rv.prompt, TIERS["v1-chat"].maxPrice.prompt) && base.completion === Math.min(rv.completion, TIERS["v1-chat"].maxPrice.completion) && metered.prompt === rv.prompt && metered.completion === rv.completion, "deepseek-v3.2: base clamps at min(row, tier bound); metered prices the row it sends as provider.max_price");
  }
  // Rule 4 of the live-catalog guard on the metered tier (meteredRowFit): the
  // tier sends a model's own row as provider.max_price (meteredBoundFor), so an
  // endpoint dearer than the row is never routed to and cannot bill above it.
  // The row is graded for service there instead: at least one endpoint, and at
  // least METERED_MIN_FIT_SHARE of them, fit under it, and one that fits takes
  // tools wherever any endpoint does. Invented prices, per 1M tokens.
  {
    const fit = K.meteredRowFit;
    const R = (prompt, completion) => ({ prompt, completion });
    const E = (prompt, completion, tools = false) => ({ prompt, completion, tools });
    const row = R(4, 8);
    ok(typeof fit === "function" && K.METERED_MIN_FIT_SHARE > 0 && K.METERED_MIN_FIT_SHARE <= 1, "the metered serviceability rule is exported for the guard");
    if (typeof fit === "function") {
      const v1 = fit(row, [...Array(22)].map(() => E(2, 6, true)).concat([E(5, 9, true)]));
      ok(v1.serviceable && v1.fit === 22 && v1.routable === 23, `22 of 23 endpoints under the row: serviceable, the dearer one left out by provider.max_price (${v1.fit}/${v1.routable})`);
      const v2 = fit(row, [E(5, 9), E(6, 10)]);
      ok(!v2.serviceable && v2.fit === 0 && v2.reasons.includes("none_fit"), `no endpoint under the row: unservable, every metered call refused upstream (${v2.reasons})`);
      const v3 = fit(row, [E(2, 6), E(5, 9), E(6, 10)]);
      ok(!v3.serviceable && v3.fit === 1 && v3.reasons.includes("few_fit"), `one of three under the row: too few (${v3.reasons})`);
      const v4 = fit(row, [E(2, 6), E(3, 7), E(5, 9, true)]);
      ok(!v4.serviceable && v4.reasons.join() === "tools_unfit", `the only endpoint that takes tools sits above the row: a tool call cannot be served (${v4.reasons})`);
      const v5 = fit(row, [E(4, 8, true), E(5, 9)]);
      ok(v5.serviceable && v5.fit === 1, "an endpoint exactly at the row fits, and half of them is enough");
      const v6 = fit(row, [E(2, 9), E(5, 6)]);
      ok(!v6.serviceable && v6.fit === 0, "prompt and completion are each held to the row (an endpoint over on either unit is left out)");
      ok(!fit(row, []).serviceable && fit(row, [E(NaN, 1), E(2, 6)]).routable === 1, "no priced endpoint is not serviceable; an unpriced one is not counted");
    }
  }
  // Opus 5.5 and Grok 4.5-4.7: own rows / reasoning rows.
  ok(tierFor("anthropic/claude-opus-5.5") === "v1-chat-premium" && cf("anthropic/claude-opus-5.5") === ROW("anthropic/claude-opus-5.5") && cf("anthropic/claude-opus-5") === ROW("anthropic/claude-opus-5"), "opus-5.5 homes on premium with its own row; opus-5 keeps its row");
  ok(tokenizerFactor("anthropic/claude-opus-5.5") === NEW_TOKENIZER_FACTOR && rp("anthropic/claude-opus-5.5")?.id === "anthropic/claude-opus-5.5" && dr("anthropic/claude-opus-5.5", "v1-chat-premium") === null && JSON.stringify(dr("anthropic/claude-opus-5.5", "v1-chat-metered")) === '{"effort":"low"}', "opus-5.5: newer tokenizer, reasoning row (premium leaves the default, metered injects low)");
  for (const g of ["x-ai/grok-4.5", "x-ai/grok-4.6", "x-ai/grok-4.7"]) {
    ok(tierFor(g) === "v1-chat-pro" && rp(g)?.id === g && JSON.stringify(dr(g, "v1-chat-pro")) === '{"effort":"low"}', `${g}: pro tier injects low (reasoning mandatory upstream, default high)`);
  }
  // GPT-6 Luna (nano default, fast band lead) and Sol (pro).
  ok(tierFor("openai/gpt-6-luna") === "v1-chat-nano" && tierFor("openai/gpt-6-luna-pro") === "v1-chat-nano" && TIERS["v1-chat-nano"].defaultModel === "openai/gpt-6-luna", "gpt-6-luna (and -pro) home on nano; luna is the nano default");
  ok(tierFor("openai/gpt-6-sol") === "v1-chat-pro" && tierFor("openai/gpt-6-sol-pro") === "v1-chat-pro" && !tierAllows("v1-chat-premium", "openai/gpt-6-sol"), "gpt-6-sol (and -pro) home on pro");
  ok(cf("openai/gpt-6-luna") === ROW("openai/gpt-6-luna") && cf("openai/gpt-6-sol") === ROW("openai/gpt-6-sol") && cf("openai/gpt-6.2-astra") === ROW("openai/gpt-6.2-astra"), "gpt-6 luna, sol and gpt-6.2 astra each resolve to their own row");
  ok(cf("openai/gpt-6-luna").prompt <= TIERS["v1-chat-nano"].maxPrice.prompt && cf("openai/gpt-6-luna").completion <= TIERS["v1-chat-nano"].maxPrice.completion && cf("openai/gpt-6-sol").completion <= TIERS["v1-chat-pro"].maxPrice.completion, "both rows sit inside their tiers' max_price bounds");
  ok(Object.values(AUTO_RANKINGS.fast).every((l) => l[0] === "openai/gpt-6-luna") && TIERS["v1-chat-auto"].prefixes.includes("openai/gpt-6-luna"), "gpt-6-luna leads every fast-band category and is admitted on auto");
  ok(JSON.stringify(dr("openai/gpt-6-luna", "v1-chat-nano")) === '{"effort":"low"}' && JSON.stringify(dr("openai/gpt-6-sol", "v1-chat-pro")) === '{"effort":"low"}' && rp("openai/gpt-6-luna-pro")?.prefix === "openai/gpt-6-luna", "gpt-6 luna/sol: reasoning rows (budget tiers inject low, the -pro twins covered)");
  ok(fe("openai/gpt-6-luna") && fe("openai/gpt-6-sol") && fe("openai/gpt-6-luna-pro"), "gpt-6 luna and sol are flex-first");
  const nb = validateRequest({ messages: [{ role: "user", content: "hi" }], max_tokens: 64 }, "v1-chat-nano");
  ok(nb.model === "openai/gpt-6-luna" && nb.max_tokens === 64, "nano with no model serves gpt-6-luna at the asked budget");
  const sb = validateRequest({ model: "openai/gpt-6-sol", messages: [{ role: "user", content: "x".repeat(4000) }], max_tokens: 4096 }, "v1-chat-pro");
  ok(sb.max_tokens >= 1000, "gpt-6-sol at the pro price leaves a usable output budget on a 4k-char prompt");
  // Claude Sonnet 5.5 (2026-09-29): own dated row at the dearest endpoint, reasoning row (mandatory upstream).
  ok(tierFor("anthropic/claude-sonnet-5.5") === "v1-chat-pro" && cf("anthropic/claude-sonnet-5.5") === ROW("anthropic/claude-sonnet-5.5") && cf("anthropic/claude-sonnet-5.5").completion <= TIERS["v1-chat-pro"].maxPrice.completion, "sonnet-5.5 homes on pro with its own row, inside pro's bound");
  ok(tokenizerFactor("anthropic/claude-sonnet-5.5") === NEW_TOKENIZER_FACTOR && rp("anthropic/claude-sonnet-5.5")?.id === "anthropic/claude-sonnet-5.5" && JSON.stringify(dr("anthropic/claude-sonnet-5.5", "v1-chat-pro")) === '{"effort":"low"}', "sonnet-5.5: newer tokenizer, pro injects low (default high upstream)");
  // Mercury 2.5 (upstream expiration 2026-11-08): out of every tier list,
  // ranking, fallback, flex entry and reasoning row; a call naming it is served
  // exactly as its successor, gemini-3.1-flash-lite, with the swap named.
  const MER = "inception/mercury-2.5", MER_USE = "google/gemini-3.1-flash-lite";
  ok(RETIRING_MODELS[MER]?.until === "2026-11-08" && RETIRING_MODELS[MER].use === MER_USE && tierFor(MER_USE) === "v1-chat-nano", "mercury-2.5: retired 2026-11-08, successor gemini-3.1-flash-lite on nano");
  ok(!Object.values(TIERS).some((t) => (t.prefixes || []).some((p) => p.startsWith("inception/")) || (t.fallbacks || []).some((f) => f.startsWith("inception/")) || String(t.defaultModel || "").startsWith("inception/")), "no tier prefix, fallback or default names an inception/ model");
  ok(!Object.values(AUTO_RANKINGS).flatMap((b) => Object.values(b).flat()).some((m) => m.startsWith("inception/")), "no auto ranking names an inception/ model");
  ok(!K.FLEX_MODELS.some((m) => m.startsWith("inception/")) && !tierFor("inception/mercury-2") && !tierFor("inception/mercury-3"), "no flex entry names an inception/ model; mercury-2 and mercury-3 are admitted nowhere");
  ok(!rp(MER) || rp(MER).id !== MER, "mercury-2.5 has no reasoning row of its own");
  ok(Array.isArray(K.REASONING_MODELS) && K.REASONING_MODELS.length > 5 && !K.REASONING_MODELS.some((r) => Object.keys(RETIRING_MODELS).some((m) => RETIRING_MODELS[m].until <= new Date().toISOString().slice(0, 10) && (r.id === m || (r.prefix && m.startsWith(r.prefix))))),
    "no reasoning row names a model past its retirement date (read from the list itself, not through the substitution)");
  ok(Object.values(AUTO_RANKINGS.fast).every((l) => l.length >= 4 && l[0] === "openai/gpt-6-luna" && l[1] === MER_USE && l.every((m) => tierAllows("v1-chat-auto", m))), "every fast category keeps a chain of four or more links, each admitted on auto");
  ok(Object.keys(TIERS).every((t) => tierAllows(t, MER) === tierAllows(t, MER_USE)), "mercury-2.5 is admitted only where its successor is");
  for (const tier of ["v1-chat-nano", "v1-chat", "v1-chat-metered"]) {
    const b = validateRequest({ model: MER, messages: [{ role: "user", content: "hi" }] }, tier);
    ok(b.model === MER_USE && b.__substitutedFrom === MER, `on ${tier}: mercury-2.5 served as ${MER_USE} with the swap named`);
  }
  // llama-3.2-1b-instruct and llama-3.2-3b-instruct (upstream expiration
  // 2026-11-20 on both): retired. Each was served as itself on nano, base and
  // metered until the date; from it, by ministral-3b-2512 on the tier of the
  // route called, the swap named. No tier lists either by name since (nano did,
  // and metered through it). The 3B id is not the 1B id's successor: it
  // retired the same day, and a successor is read from one entry, never a chain.
  {
    const L1 = "meta-llama/llama-3.2-1b-instruct", L3 = "meta-llama/llama-3.2-3b-instruct", USE = "mistralai/ministral-3b-2512";
    const HOMES = ["v1-chat-nano", "v1-chat", "v1-chat-metered"];
    const short = (id) => id.split("/")[1];
    ok(!RETIRING_MODELS[USE] && !rp(USE) && cf(USE) !== null && JSON.stringify(Object.keys(TIERS).filter((t) => tierAllows(t, USE))) === JSON.stringify(HOMES), "ministral-3b-2512: not retiring, no reasoning row, its own cost row, admitted on nano, base and metered");
    const lla = cf(L3), use = cf(USE);
    ok(cf(L1) === lla && lla !== null && use.prompt <= lla.prompt && use.completion <= lla.completion, "the successor's row is at or under the row that prices both Llama ids");
    ok(use.prompt <= TIERS["v1-chat-nano"].maxPrice.prompt && use.completion <= TIERS["v1-chat-nano"].maxPrice.completion, "the successor's row sits inside the nano tier's max_price");
    ok(Object.values(RETIRING_MODELS).every((r) => !Object.hasOwn(RETIRING_MODELS, r.use) || RETIRING_MODELS[r.use].until > r.until), "no retirement names a successor that retires on or before the same day");
    for (const L of [L1, L3]) {
      ok(RETIRING_MODELS[L]?.until === "2026-11-20" && RETIRING_MODELS[L].use === USE && RETIRING_MODELS[L].asItselfUntil === true, `${short(L)}: scheduled to retire 2026-11-20, successor ministral-3b-2512`);
      ok(!Object.values(TIERS).some((t) => (t.fallbacks || []).includes(L) || t.defaultModel === L) && !Object.values(AUTO_RANKINGS).flatMap((b) => Object.values(b).flat()).includes(L) && !K.FLEX_MODELS.includes(L) && !Object.hasOwn(K.AVAILABILITY_SUCCESSORS, L) && !Object.values(K.AVAILABILITY_SUCCESSORS).flat().includes(L) && !rp(L), `no fallback, default, ranking, flex, availability or reasoning entry names ${short(L)}`);
      const named = Object.entries(TIERS).filter(([, t]) => (t.prefixes || []).includes(L)).map(([s]) => s);
      ok(named.length === 0, `no tier list names ${short(L)} (nano and metered did until its date)${named.length ? `: ${named.join(", ")}` : ""}`);
      const on = (tier) => validateRequest({ model: L, messages: [{ role: "user", content: "hi" }] }, tier);
      K.setRetiringClockForTest(() => Date.parse("2026-11-20T00:00:00Z"));
      ok(!modelsList().data.some((m) => m.id === L), `from 2026-11-20: /v1/models does not print ${short(L)}`);
      ok(retiringModel(L)?.use === USE && K.canonicalModel(L) === USE && K.substitutedFrom(L) === L && Object.keys(TIERS).every((t) => tierAllows(t, L) === tierAllows(t, USE)), `from 2026-11-20: ${short(L)} is admitted exactly where its successor is`);
      for (const tier of HOMES) {
        const b = on(tier);
        ok(b.model === USE && b.__substitutedFrom === L, `from 2026-11-20 on ${tier}: ${short(L)} served as ${USE} with the swap named`);
      }
      ok(K.flatTierQuoteUsd("v1-chat-nano", L) === TIERS["v1-chat-nano"].price && K.crossTierHome("v1-chat-nano", L) === null && K.meteredModelVerdict(L) === null, `from 2026-11-20: a nano call naming ${short(L)} keeps the nano price, and the metered pre-payment check leaves it to its successor`);
      K.setRetiringClockForTest(null);
    }
  }
  // Every retirement on its own date: an id a tier lists by name stops being
  // advertised once canonicalModel serves its successor (the id is never sent
  // upstream as itself again). /v1/models and the live-catalog guard read a
  // tier's list through advertisedPrefixes: the successor takes the id's place
  // where the tier admits it (once, beside its own entry), else the id is left
  // out. A scheduled id is listed as itself the second before. Each id is put
  // on a tier list for the check and taken off after.
  {
    const FLAT = ["v1-chat-nano", "v1-chat", "v1-chat-pro", "v1-chat-premium"];
    const adv = (slug) => (typeof K.advertisedPrefixes === "function" ? K.advertisedPrefixes(slug) : null);
    const listedOn = (slug) => modelsList().data.filter((m) => m.x402?.tier === slug).map((m) => m.id);
    let graded = 0, dropped = 0;
    for (const [id, r] of Object.entries(RETIRING_MODELS)) {
      const at = Date.parse(`${r.until}T00:00:00Z`);
      K.setRetiringClockForTest(() => at);
      const home = FLAT.find((s) => tierAllows(s, r.use));
      const away = FLAT.find((s) => !tierAllows(s, r.use));
      K.setRetiringClockForTest(null);
      for (const [slug, admits] of [[home, true], [away, false]]) {
        if (!slug) continue;
        const list = TIERS[slug].prefixes;
        const had = list.includes(id);
        if (!had) list.push(id);
        try {
          if (r.asItselfUntil) {
            K.setRetiringClockForTest(() => at - 1000);
            ok(listedOn(slug).includes(id) && !!adv(slug)?.includes(id), `${id} named on ${slug}, the second before ${r.until}: advertised as itself`);
          }
          K.setRetiringClockForTest(() => at);
          const ids = listedOn(slug), a = adv(slug);
          const once = ids.filter((x) => x === r.use).length === 1;
          // A bare family name on the list may already advertise the successor (PREFIX_CANONICAL).
          const shows = (p) => (PREFIX_CANONICAL[p.toLowerCase()] || p) === r.use;
          const want = admits ? once && !!a?.some(shows) : !ids.includes(r.use) && !!a && !a.some(shows);
          ok(!ids.includes(id) && !!a && !a.includes(id) && want, `${id} named on ${slug}, from ${r.until}: not advertised; ${admits ? `${r.use} listed in its place, once` : `left out (${slug} does not admit ${r.use})`}`);
          graded++;
          if (!admits) dropped++;
        } finally {
          if (!had) list.splice(list.indexOf(id), 1);
          K.setRetiringClockForTest(null);
        }
      }
    }
    ok(graded >= Object.keys(RETIRING_MODELS).length && dropped > 0, `every retirement graded on its date on a tier that admits its successor, and the drop case on one that does not (${graded} graded, ${dropped} dropped)`);
    const twice = [...FLAT, "v1-chat-metered"].flatMap((s) => { const a = adv(s) || []; return a.length ? a.filter((x, i) => a.indexOf(x) !== i).map((x) => `${s}:${x}`) : [`${s}: empty`]; });
    ok(twice.length === 0, `advertisedPrefixes lists each entry once, on every flat tier and metered${twice.length ? ` (${twice.join(", ")})` : ""}`);
  }
  // qwen-2.5-7b-instruct (gone from the upstream catalog 2026-11-11): out of
  // every tier list, fallback, ranking, availability-successor row and
  // /v1/models; a call naming it is served as ministral-8b-2512 on each tier
  // that served it, with the swap named, and is never refused before payment.
  {
    const GONE = "qwen/qwen-2.5-7b-instruct", GONE_USE = "mistralai/ministral-8b-2512";
    ok(RETIRING_MODELS[GONE]?.use === GONE_USE && !RETIRING_MODELS[GONE].asItselfUntil && K.canonicalModel(GONE) === GONE_USE && K.substitutedFrom(GONE) === GONE, "qwen-2.5-7b-instruct: retired, successor ministral-8b-2512");
    ok(tierFor(GONE_USE) === "v1-chat-nano" && tierFor(GONE) === "v1-chat-nano" && !RETIRING_MODELS[GONE_USE], "its successor homes on nano and is not itself retiring, so a nano caller keeps the nano price");
    ok(!Object.values(TIERS).some((t) => (t.prefixes || []).includes(GONE) || (t.fallbacks || []).includes(GONE) || t.defaultModel === GONE) && !Object.values(AUTO_RANKINGS).flatMap((b) => Object.values(b).flat()).includes(GONE), "no tier prefix, fallback, default or ranking names qwen-2.5-7b-instruct");
    ok(!Object.hasOwn(K.AVAILABILITY_SUCCESSORS, GONE) && !Object.values(K.AVAILABILITY_SUCCESSORS).flat().includes(GONE), "no availability-successor row names it");
    const listed = K.modelsList().data.map((m) => m.id);
    ok(!listed.includes(GONE) && listed.includes(GONE_USE), "/v1/models no longer lists it, and lists its successor");
    ok(cf(GONE) === cf(GONE_USE) && cf(GONE_USE).prompt <= ROW("qwen/").prompt && cf(GONE_USE).completion <= ROW("qwen/").completion && cf(GONE_USE).prompt <= TIERS["v1-chat-nano"].maxPrice.prompt && cf(GONE_USE).completion <= TIERS["v1-chat-nano"].maxPrice.completion, "it is priced by its successor's row, which is at or under the row that priced it and inside nano's bound");
    ok(["v1-chat-nano", "v1-chat", "v1-chat-metered"].every((t) => tierAllows(t, GONE) && tierAllows(t, GONE, GONE)) && Object.keys(TIERS).every((t) => tierAllows(t, GONE) === tierAllows(t, GONE_USE)), "it stays admitted on nano, base and metered, and only where its successor is");
    ok(K.meteredModelVerdict(GONE) === null && K.meteredModelRefusal(`${GONE}:nitro`) === null, "the pre-payment unknown-model check leaves it to its successor");
    for (const tier of ["v1-chat-nano", "v1-chat", "v1-chat-metered"]) {
      const b = validateRequest({ model: GONE, messages: [{ role: "user", content: "hi" }] }, tier);
      ok(b.model === GONE_USE && b.__substitutedFrom === GONE, `on ${tier}: qwen-2.5-7b-instruct served as ${GONE_USE} with the swap named`);
      ok(K.failoverChain(b.model, tier)[0] === GONE_USE && !K.failoverChain(b.model, tier).includes(GONE), `on ${tier}: the chain starts at the successor and never names the retired id`);
    }
  }
  K.setRetiringClockForTest(null);
  ok(!tierFor("nvidia/nemotron-3.5-lightning"), "nemotron-3.5-lightning stays out (reasons by default with no effort knob in the catalog)");
}

// ---- 2026-10-14: Claude Haiku 5.5 by its id; scheduled retirements guarded ----
{
  const K = await import("../src/tools/llm-gateway-kit.js");
  const H5 = "anthropic/claude-haiku-5.5", H4 = "anthropic/claude-haiku-4.5";
  const m1 = [{ role: "user", content: "hi" }];
  ok(K.canonicalModel("anthropic/claude-haiku") === H5 && K.canonicalModel("claude-haiku") === H5, "the bare haiku family name serves Haiku 5.5 (2026-11-12)");
  // A call naming the bare family name with something Haiku 5.5 does not take
  // is served by Haiku 4.5, as before the move, never refused; the explicit
  // ids keep their own rules. Every wire reads the same ctx.
  {
    const { validateMessagesRequest } = await import("../src/tools/llm-messages-kit.js");
    const { validateResponsesRequest } = await import("../src/tools/llm-responses-kit.js");
    for (const bare of ["anthropic/claude-haiku", "claude-haiku", "Anthropic/Claude-Haiku"]) {
      for (const slug of ["v1-chat", "v1-chat-metered"]) {
        ok(validateRequest({ model: bare, messages: m1 }, slug, { clamp: false }).model === H5, `${slug}: ${bare}, nothing 5.5 refuses -> ${H5}`);
        for (const [name, extra] of [["temperature", { temperature: 0.2 }], ["top_p", { top_p: 0.5 }], ["top_k", { top_k: 5 }], ["prefill", { messages: [...m1, { role: "assistant", content: "Sure" }] }], ["reasoning budget", { reasoning: { max_tokens: 32 }, max_tokens: 64 }], ["effort none", { reasoning: { effort: "none" } }], ["reasoning_effort minimal", { reasoning_effort: "minimal" }]]) {
          const v = validateRequest({ model: bare, messages: m1, ...extra }, slug, { clamp: false });
          ok(v.model === H4, `${slug}: ${bare} + ${name} -> ${H4}, not a 400 (${v.model})`);
        }
        ok(validateRequest({ model: bare, messages: m1, reasoning: { effort: "high" } }, slug, { clamp: false }).model === H5, `${slug}: ${bare} + an effort 5.5 takes stays on ${H5}`);
      }
      ok(validateMessagesRequest({ model: bare, messages: m1, max_tokens: 64, temperature: 0.3 }, "v1-chat-metered").body.model === H4, `Messages wire: ${bare} + temperature -> ${H4}`);
      ok(validateMessagesRequest({ model: bare, messages: m1, max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 1024 } }, "v1-chat-metered").body.model === H4, `Messages wire: ${bare} + a thinking budget -> ${H4}`);
      ok(validateMessagesRequest({ model: bare, messages: m1, max_tokens: 64 }, "v1-chat-metered").body.model === H5, `Messages wire: ${bare} plain -> ${H5}`);
      ok(validateResponsesRequest({ model: bare, input: "hi", max_output_tokens: 64, top_p: 0.4 }, "v1-chat-metered").body.model === H4, `Responses wire: ${bare} + top_p -> ${H4}`);
      ok(validateResponsesRequest({ model: bare, input: "hi", max_output_tokens: 64 }, "v1-chat-metered").body.model === H5, `Responses wire: ${bare} plain -> ${H5}`);
    }
    // The metered quote reads the model the call is served by.
    const qCompat = K.meteredQuoteUsd({ model: "anthropic/claude-haiku", messages: m1, max_tokens: 512, temperature: 0.2 });
    const q4 = K.meteredQuoteUsd({ model: H4, messages: m1, max_tokens: 512, temperature: 0.2 });
    ok(qCompat.model === H4 && qCompat.usd === q4.usd, `the metered quote of a compat call prices ${H4} (${qCompat.model})`);
    ok(K.aliasModelFor("anthropic/claude-opus", "anthropic/claude-opus-5.5", { sampling: { temperature: 0.2 } }) === "anthropic/claude-opus-5.5" && K.aliasModelFor(H5, H5, { sampling: { temperature: 0.2 } }) === H5, "aliasModelFor changes only a bare name with a compat entry");
  }
  ok(TIERS["v1-chat-metered"].defaultModel === H5 && TIERS["v1-chat-metered"].defaultModelCompat === H4, "the metered default is Haiku 5.5, with Haiku 4.5 for default calls that send what 5.5 refuses (2026-11-01)");
  // A call that names no model never gets a 400 for a parameter the default
  // refuses: it is served by the compat model; one naming 5.5 still gets the 400.
  {
    const M = TIERS["v1-chat-metered"];
    const base = { messages: m1, max_tokens: 64 };
    const plain = validateRequest(base, "v1-chat-metered", { clamp: false });
    ok(plain.model === H5 && plain.__defaultedModel === H5, `no model, no sampling -> ${H5} (${plain.model})`);
    for (const extra of [{ temperature: 0.2 }, { top_p: 0.5 }, { top_k: 5 }, { reasoning: { max_tokens: 32 } }]) {
      const v = validateRequest({ ...base, ...extra }, "v1-chat-metered", { clamp: false });
      ok(v.model === H4 && v.__defaultedModel === H4, `no model + ${Object.keys(extra)[0]} -> ${H4}, not a 400 (${v.model})`);
    }
    const prefill = validateRequest({ messages: [...m1, { role: "assistant", content: "Sure" }], max_tokens: 64 }, "v1-chat-metered", { clamp: false });
    ok(prefill.model === H4, `no model + an assistant prefill -> ${H4} (${prefill.model})`);
    let named = null; try { validateRequest({ ...base, model: H5, temperature: 0.2 }, "v1-chat-metered", { clamp: false }); } catch (e) { named = e; }
    ok(named?.statusCode === 400, "a caller naming Haiku 5.5 with temperature still gets the explaining 400");
    // Every trigger, both ways: the default call is served by the compat model,
    // the same call naming 5.5 is the 400 (one ctx feeds both decisions).
    const triggers = [
      ["temperature", { temperature: 0.2 }],
      ["top_p", { top_p: 0.5 }],
      ["top_k", { top_k: 5 }],
      ["prefill", { messages: [...m1, { role: "assistant", content: "Sure" }] }],
      ["reasoning budget", { reasoning: { max_tokens: 32 } }],
    ];
    for (const [name, extra] of triggers) {
      const d = validateRequest({ ...base, ...extra }, "v1-chat-metered", { clamp: false });
      let e = null; try { validateRequest({ ...base, ...extra, model: H5 }, "v1-chat-metered", { clamp: false }); } catch (x) { e = x; }
      ok(d.model === H4 && e?.statusCode === 400, `chat wire, ${name}: no model -> ${H4} (${d.model}); naming ${H5} -> 400 (${e?.statusCode})`);
    }
    ok(K.defaultModelFor(M, {}) === H5 && K.defaultModelFor({ defaultModel: H5 }, { sampling: { temperature: 1 } }) === H5 && K.defaultModelFor({}, {}) === null, "defaultModelFor: compat only when the tier names one");
    const { validateMessagesRequest } = await import("../src/tools/llm-messages-kit.js");
    const { validateResponsesRequest } = await import("../src/tools/llm-responses-kit.js");
    const mm = validateMessagesRequest({ messages: m1, max_tokens: 64, temperature: 0.3 }, "v1-chat-metered");
    ok(mm.body.model === H4, `Messages wire: no model + temperature -> ${H4} (${mm.body.model})`);
    const rr = validateResponsesRequest({ input: "hi", max_output_tokens: 64, top_p: 0.4 }, "v1-chat-metered");
    ok(rr.body.model === H4, `Responses wire: no model + top_p -> ${H4} (${rr.body.model})`);
    const mp = validateMessagesRequest({ messages: m1, max_tokens: 64 }, "v1-chat-metered");
    ok(mp.body.model === H5, `Messages wire: no model, no sampling -> ${H5} (${mp.body.model})`);
    // Machine-readable surfaces name both models, read from the tier object.
    const note = K.defaultModelCompatNote(M);
    ok(typeof note === "string" && note.includes(M.defaultModel) && note.includes(M.defaultModelCompat) && K.defaultModelCompatNote(TIERS["v1-chat-nano"]) === null, `compat note names both models, null on a tier without one: ${note}`);
    const chatEntries = K.modelsList().data.filter((d) => d.x402?.meteredEndpoint);
    ok(chatEntries.length > 0 && chatEntries.every((d) => d.x402.meteredDefaultModel === M.defaultModel && d.x402.meteredDefaultModelCompat === M.defaultModelCompat), `/v1/models: every chat entry names the metered default and its compat model (${chatEntries.length} entries)`);
    const { LLM_MESSAGES_TOOLS } = await import("../src/tools/llm-messages-kit.js");
    const { LLM_RESPONSES_TOOLS } = await import("../src/tools/llm-responses-kit.js");
    const meteredChat = K.LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-metered");
    const surfaces = {
      "metered chat description": meteredChat?.description,
      "chat input schema model field": meteredChat?.discovery?.inputSchema?.properties?.model?.description,
      "metered Messages description": LLM_MESSAGES_TOOLS.find((t) => t.slug === "v1-chat-metered-messages")?.description,
      "metered Responses description": LLM_RESPONSES_TOOLS.find((t) => t.slug === "v1-chat-metered-responses")?.description,
    };
    for (const [where, text] of Object.entries(surfaces)) ok(typeof text === "string" && text.includes(note), `${where} carries the compat clause`);
  }
  ok(tierFor(H5) === "v1-chat-nano" && tierAllows("v1-chat", H5) && tierAllows("v1-chat-metered", H5), "Haiku 5.5 is served by its explicit id on nano, base and metered");
  ok(!tierAllows("v1-chat-nano", H4) && tierFor(H4) === "v1-chat", "Haiku 4.5 keeps its base home (nano admits 5.5 by its exact id)");
  ok(K.costFor(H5) === ROW(H5) && K.costFor(H4) === ROW(H4), "Haiku 5.5 is priced by its own row, never by the 4.5 row or the family fallback");
  ok(K.adaptiveOnlyClaude(H5) && !K.adaptiveOnlyClaude(H4) && !K.adaptiveOnlyClaude("anthropic/claude-sonnet-5.5") && K.adaptiveOnlyClaude("anthropic/claude-haiku"), "the Haiku 5 parameter rules apply to Haiku 5 only (the bare family name now serves 5.5)");
  ok(JSON.stringify(K.defaultReasoningFor(H5, "v1-chat")) === '{"effort":"low"}' && JSON.stringify(K.defaultReasoningFor(H5, "v1-chat-metered")) === '{"effort":"low"}', "Haiku 5.5: the budget tiers inject effort low (adaptive, default medium upstream)");
  for (const [k, v] of [["temperature", 0.2], ["temperature", 1], ["top_p", 0.99], ["top_k", 5]]) {
    throws(() => validateRequest({ model: H5, messages: m1, [k]: v }, "v1-chat"), `"${k}" is not supported by ${H5}`, `chat wire: ${k}=${v} on Haiku 5.5 is a 400 naming it (dropped silently upstream)`);
  }
  throws(() => validateRequest({ model: H5, messages: [...m1, { role: "assistant", content: "Sure," }] }, "v1-chat"), "does not take an assistant prefill", "chat wire: an assistant prefill on Haiku 5.5 is a 400 before upstream");
  throws(() => validateRequest({ model: H5, messages: m1, reasoning: { max_tokens: 1024 }, max_tokens: 2000 }, "v1-chat"), "thinking is adaptive", "chat wire: a fixed reasoning budget on Haiku 5.5 is a 400 naming effort");
  ok(validateRequest({ model: H5, messages: m1, reasoning: { effort: "high" } }, "v1-chat").reasoning?.effort === "high", "Haiku 5.5 takes reasoning.effort");
  throws(() => validateRequest({ model: H5, messages: m1, reasoning: { effort: "none" } }, "v1-chat"), "not supported by", "Haiku 5.5 offers no effort none");
  {
    const tool = { type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } };
    const v = validateRequest({ model: H5, messages: [...m1, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: "sunny" }], tools: [tool] }, "v1-chat");
    ok(v.model === H5 && v.tools.length === 1, "a tool result after an assistant tool call is not a prefill");
  }
  ok(validateRequest({ model: H4, messages: m1, temperature: 0.2 }, "v1-chat").temperature === 0.2, "Haiku 4.5 keeps temperature");
  ok(validateRequest({ model: H4, messages: [...m1, { role: "assistant", content: "Sure," }] }, "v1-chat").model === H4, "Haiku 4.5 keeps the assistant prefill");
  ok(tierAllows("v1-chat", "openai/gpt-6-luna") && tierFor("openai/gpt-6-luna") === "v1-chat-nano", "gpt-6-luna is admitted on base as base's default, and its first home stays nano");
  // Base's default is gpt-6-luna: a call naming no model is served it on base,
  // at base's price and caps, on every wire; so is a call NAMING it on base
  // (the id /v1/models lists as base's default), and a call naming another
  // model is unaffected.
  {
    const { validateMessagesRequest } = await import("../src/tools/llm-messages-kit.js");
    const { validateResponsesRequest } = await import("../src/tools/llm-responses-kit.js");
    const dflt = validateRequest({ messages: m1, max_tokens: 64 }, "v1-chat");
    ok(dflt.model === "openai/gpt-6-luna" && dflt.__defaultedModel === "openai/gpt-6-luna" && K.crossTierHome("v1-chat", undefined) === null && K.flatTierQuoteUsd("v1-chat", undefined) === TIERS["v1-chat"].price, "base, no model: gpt-6-luna at base's own price");
    ok(validateRequest({ model: "default", messages: m1, max_tokens: 64 }, "v1-chat").model === "openai/gpt-6-luna", 'base, model "default": gpt-6-luna');
    // Base's default named on base: admitted and quoted at base on all three
    // wires (it used to answer 400 "served by the v1-chat-nano tier").
    const tryV = (f) => { try { return f(); } catch (e) { return { model: null, body: {}, err: e.message }; } };
    for (const named of ["openai/gpt-6-luna", "gpt-6-luna"]) {
      ok(K.flatTierQuoteUsd("v1-chat", named) === TIERS["v1-chat"].price && K.crossTierHome("v1-chat", named) === null, `base, ${named} named: quoted and served at base`);
      const c = tryV(() => validateRequest({ model: named, messages: m1, max_tokens: 64 }, "v1-chat"));
      ok(c.model === "openai/gpt-6-luna" && !c.__defaultedModel, `chat wire on base, ${named} named: admitted (${c.err || "ok"})`);
      const mn = tryV(() => validateMessagesRequest({ model: named, max_tokens: 64, messages: m1 }, "v1-chat"));
      ok(mn.body.model === "openai/gpt-6-luna" && !mn.defaultedModel, `Messages wire on base, ${named} named: admitted (${mn.err || "ok"})`);
      const rn = tryV(() => validateResponsesRequest({ model: named, input: "hi", max_output_tokens: 64 }, "v1-chat"));
      ok(rn.body.model === "openai/gpt-6-luna" && !rn.defaultedModel, `Responses wire on base, ${named} named: admitted (${rn.err || "ok"})`);
    }
    ok(K.flatTierQuoteUsd("v1-chat-nano", "openai/gpt-6-luna") === TIERS["v1-chat-nano"].price && K.flatTierQuoteUsd("v1-chat-pro", "openai/gpt-6-luna") === TIERS["v1-chat-nano"].price, "gpt-6-luna named on nano or pro keeps nano's price");
    ok(!tierAllows("v1-chat", "openai/gpt-6-luna-pro") && !tierAllows("v1-chat-pro", "openai/gpt-6-luna"), "a tier admits only its own default ids, by exact id");
    // /v1/models says so: each listed tier's default ids are listed under it, once.
    const listedRows = modelsList().data;
    const unlisted = Object.entries(TIERS).filter(([s, t]) => !t.metered && listedRows.some((r) => r.x402?.tier === s))
      .flatMap(([s, t]) => [t.defaultModel, t.defaultModelCompat].filter(Boolean).filter((d) => listedRows.filter((r) => r.id === d && r.x402?.tier === s).length !== 1).map((d) => `${s}: ${d}`));
    ok(unlisted.length === 0, `/v1/models lists each tier's own default ids under that tier, once${unlisted.length ? ` - ${unlisted.join("; ")}` : ""}`);
    const mm = validateMessagesRequest({ max_tokens: 64, messages: m1 }, "v1-chat");
    const rr = validateResponsesRequest({ input: "hi", max_output_tokens: 64 }, "v1-chat");
    ok(mm.body.model === "openai/gpt-6-luna" && rr.body.model === "openai/gpt-6-luna", `Messages and Responses on base, no model: gpt-6-luna (${mm.body.model}, ${rr.body.model})`);
    const pro = validateRequest({ messages: m1, max_tokens: 64 }, "v1-chat-pro");
    ok(pro.model === "openai/gpt-6.1-terra" && tierAllows("v1-chat-pro", "openai/gpt-6.1-terra"), "pro, no model: gpt-6.1-terra, which pro also lists by name");
    // luna and terra list no sampling knobs: a default call carrying one is
    // served by the tier's compat default, which takes it; a named call is not moved.
    for (const [slug, compat] of [["v1-chat", "google/gemini-3.5-flash-lite"], ["v1-chat-pro", "google/gemini-3.8-flash"]]) {
      const t = validateRequest({ messages: m1, max_tokens: 64, temperature: 0.2 }, slug), tp = validateRequest({ messages: m1, max_tokens: 64, top_p: 0.5 }, slug);
      ok(TIERS[slug].defaultModelCompat === compat && t.model === compat && t.temperature === 0.2 && tp.model === compat && tierAllows(slug, compat), `${slug}, no model, temperature or top_p: served by ${compat} with the knob`);
      let tk = null; try { tk = validateRequest({ messages: m1, max_tokens: 64, top_k: 40 }, slug).model; } catch (e) { tk = e.message; }
      ok(tk === compat, `${slug}, no model, top_k: served by ${compat} (${tk})`);
      ok(LLM_GATEWAY_TOOLS.find((x) => x.slug === slug).description.includes(K.defaultModelCompatNote(TIERS[slug])) && /temperature, top_p or top_k/.test(K.defaultModelCompatNote(TIERS[slug])), `${slug}: the description carries the compat clause, top_k named`);
    }
    ok(validateRequest({ model: "openai/gpt-6.1-terra", messages: m1, max_tokens: 64, temperature: 0.2 }, "v1-chat-pro").model === "openai/gpt-6.1-terra", "a call naming terra with temperature is served terra, as before");
    // The control is an OpenAI id no retirement maps to a successor (gpt-4o-mini
    // is served as gpt-6-luna from its shutdown day, which would read as luna).
    ok(K.noUpstreamSampling("gpt-6-luna") && K.noUpstreamSampling("openai/o3") && !K.noUpstreamSampling("openai/gpt-3.5-turbo") && !K.noUpstreamSampling("google/gemini-3.6-flash"), "noUpstreamSampling reads the OpenAI reasoning families only");
  }
  // gemini-3.6-flash (upstream expiration date 2027-01-28) left the pro list:
  // keepOn keeps it admitted, as itself with its flex and effort rows, on pro
  // and metered until the day, and gemini-3.8-flash serves it from the day.
  // No default (the pro compat default, the Gemini wire's pro default) is it.
  {
    const OLD = "google/gemini-3.6-flash", NEW = "google/gemini-3.8-flash";
    const homes = (id) => Object.keys(TIERS).filter((s) => tierAllows(s, id)).join(",");
    const { GEMINI_DEFAULT_MODEL_BY_TIER } = await import("../src/tools/llm-gemini-kit.js");
    ok(!TIERS["v1-chat-pro"].prefixes.includes(OLD) && TIERS["v1-chat-pro"].defaultModelCompat === NEW && TIERS["v1-chat-pro"].defaultsElsewhere.includes(NEW) && GEMINI_DEFAULT_MODEL_BY_TIER["v1-chat-pro"] === NEW, "gemini-3.6-flash left the pro list; pro's compat default and the Gemini wire's pro default are gemini-3.8-flash");
    ok(!Object.values(TIERS).some((t) => [t.defaultModel, t.defaultModelCompat, ...(t.defaultsElsewhere || [])].includes(OLD)) && !Object.values(GEMINI_DEFAULT_MODEL_BY_TIER).includes(OLD), "no tier default names gemini-3.6-flash");
    K.setRetiringClockForTest(() => Date.parse("2027-01-27T23:59:59Z"));
    try {
      const v = validateRequest({ model: OLD, messages: m1, max_tokens: 64 }, "v1-chat-pro");
      ok(homes(OLD) === "v1-chat-pro,v1-chat-metered" && v.model === OLD && v.__substitutedFrom === undefined && K.flexEligible(OLD) && K.reasoningProfile(OLD)?.efforts?.includes("minimal"), "the day before: gemini-3.6-flash is served as itself on pro and metered, with its flex and minimal-effort rows");
    } finally { K.setRetiringClockForTest(null); }
    K.setRetiringClockForTest(() => Date.parse("2027-01-28T00:00:00Z"));
    try {
      for (const slug of ["v1-chat-pro", "v1-chat-metered"]) {
        const v = validateRequest({ model: OLD, messages: m1, max_tokens: 64 }, slug);
        ok(v.model === NEW && v.__substitutedFrom === OLD, `${slug}: from 2027-01-28 gemini-3.6-flash is served by gemini-3.8-flash, the swap named`);
      }
      ok(!K.flexModelIds().includes(OLD) && K.flexEligible(NEW), "its flex row leaves with the date; gemini-3.8-flash keeps its own");
    } finally { K.setRetiringClockForTest(null); }
  }
  // Four ids the upstream catalog dates for removal (read 2026-12-25), each
  // admitted by a family prefix: as itself on its own tiers the second before
  // its day, and by its named successor on those same tiers from the day.
  {
    const { RETIRING_MODELS } = K;
    const homes = (id) => Object.keys(TIERS).filter((s) => tierAllows(s, K.canonicalModel(id), id)).join(",");
    for (const [OLD, day, NEW, flat, tiers] of [
      ["google/gemini-3.1-flash-lite-preview", "2026-12-28", "google/gemini-3.1-flash-lite", ["v1-chat-nano", "v1-chat"], "v1-chat-nano,v1-chat,v1-chat-auto,v1-chat-grounded,v1-chat-metered"],
      ["mistralai/codestral-2508", "2026-12-31", "mistralai/mistral-small-2603", ["v1-chat"], "v1-chat,v1-chat-metered"],
      ["anthropic/claude-opus-4.1", "2027-01-08", "anthropic/claude-opus-5.5", ["v1-chat-premium"], "v1-chat-premium,v1-chat-metered"],
      ["qwen/qwen3.8-2.4t-a95b", "2027-01-19", "qwen/qwen4-max", ["v1-chat"], "v1-chat,v1-chat-metered"],
    ]) {
      const e = RETIRING_MODELS[OLD], at = Date.parse(`${day}T00:00:00Z`);
      ok(e?.until === day && e.use === NEW && e.asItselfUntil === true && !e.keepOn && !Object.hasOwn(RETIRING_MODELS, NEW), `${OLD}: scheduled for ${day}, successor ${NEW}, itself not retiring`);
      ok(!Object.values(TIERS).some((t) => [t.defaultModel, t.defaultModelCompat, ...(t.defaultsElsewhere || []), ...(t.fallbacks || [])].includes(OLD)), `no tier default or fallback names ${OLD}`);
      K.setRetiringClockForTest(() => at - 1000);
      try {
        const before = flat.map((slug) => validateRequest({ model: OLD, messages: m1, max_tokens: 64 }, slug));
        ok(homes(OLD) === tiers && before.every((v) => v.model === OLD && v.__substitutedFrom === undefined), `the second before ${day}: ${OLD} is served as itself on ${tiers}`);
      } finally { K.setRetiringClockForTest(null); }
      K.setRetiringClockForTest(() => at);
      try {
        ok(homes(OLD) === tiers && K.canonicalModel(OLD) === NEW && K.canonicalModel(`${OLD}:nitro`) === `${NEW}:nitro` && K.substitutedFrom(OLD) === OLD, `from ${day}: ${OLD} stays on ${tiers}, read as ${NEW}`);
        for (const slug of flat) {
          const v = validateRequest({ model: OLD, messages: m1, max_tokens: 64 }, slug);
          ok(v.model === NEW && v.__substitutedFrom === OLD, `${slug}: from ${day} ${OLD} is served by ${NEW}, the swap named`);
        }
      } finally { K.setRetiringClockForTest(null); }
    }
    // Anthropic's dated id, as a stock SDK sends it, follows the same entry.
    K.setRetiringClockForTest(() => Date.parse("2027-01-08T00:00:00Z"));
    try {
      const v = validateRequest({ model: "claude-opus-4-1-20250805", messages: m1, max_tokens: 64 }, "v1-chat-premium");
      ok(v.model === "anthropic/claude-opus-5.5" && v.__substitutedFrom === "anthropic/claude-opus-4.1", "claude-opus-4-1-20250805 is served by claude-opus-5.5 from 2027-01-08");
    } finally { K.setRetiringClockForTest(null); }
    // Control: a neighbor with no entry (the image model the prefix does not
    // admit, a sibling qwen id) is read as itself on every day.
    K.setRetiringClockForTest(() => Date.parse("2027-02-01T00:00:00Z"));
    try {
      ok(K.canonicalModel("google/gemini-3.1-flash-lite") === "google/gemini-3.1-flash-lite" && K.canonicalModel("qwen/qwen3.8-max-prime") === "qwen/qwen3.8-max-prime" && K.canonicalModel("anthropic/claude-opus-4.6") === "anthropic/claude-opus-4.6" && K.canonicalModel("mistralai/mistral-large-2512") === "mistralai/mistral-large-2512", "control: ids with no entry are never substituted");
    } finally { K.setRetiringClockForTest(null); }
  }
  // gpt-4o, gpt-4o-mini, gpt-4.1 and gpt-4.1-mini left the tier lists; keepOn
  // keeps each admitted, as itself, on exactly the tiers that admitted it.
  {
    const homes = (id) => Object.keys(TIERS).filter((s) => tierAllows(s, id)).join(",");
    const listed = (id) => Object.values(TIERS).some((t) => t.prefixes.some((p) => id === p || id.startsWith(p + "-")));
    K.setRetiringClockForTest(() => Date.parse("2027-01-13T23:59:59Z"));
    ok(homes("openai/gpt-4o-mini") === "v1-chat,v1-chat-pro,v1-chat-auto,v1-chat-grounded,v1-chat-metered" && tierFor("openai/gpt-4o-mini-2024-07-18") === "v1-chat", `gpt-4o-mini (and its snapshot) admitted where it was (${homes("openai/gpt-4o-mini")})`);
    ok(homes("openai/gpt-4o") === "v1-chat-pro,v1-chat-metered" && homes("openai/gpt-4.1") === "v1-chat-pro,v1-chat-metered" && homes("openai/gpt-4.1-mini") === "v1-chat,v1-chat-pro,v1-chat-metered", "gpt-4o, gpt-4.1 and gpt-4.1-mini admitted where they were");
    ok(["openai/gpt-4o", "openai/gpt-4o-mini", "openai/gpt-4.1", "openai/gpt-4.1-mini"].every((id) => !listed(id)), "none of the four is advertised by a tier list");
    K.setRetiringClockForTest(null);
  }
  ok(TIERS["v1-chat"].defaultModel === "openai/gpt-6-luna" && TIERS["v1-chat-pro"].defaultModel === "openai/gpt-6.1-terra" && K.failoverChain("openai/gpt-4o", "v1-chat-pro")[1] === "openai/gpt-4.1", "base and pro defaults are gpt-6-luna and gpt-6.1-terra; gpt-4o's availability successor is unchanged");
  // A default, fallback or auto rung with a scheduled retirement must be
  // replaced before its date: this fails from 30 days ahead while one names it.
  const named = new Map();
  for (const [slug, t] of Object.entries(TIERS)) {
    if (t.defaultModel) named.set(`${slug} default`, t.defaultModel);
    for (const m of t.fallbacks || []) named.set(`${slug} fallback ${m}`, m);
  }
  for (const [q, b] of Object.entries(AUTO_RANKINGS)) for (const [c, list] of Object.entries(b)) for (const m of list) named.set(`auto ${q}/${c} rung ${m}`, m);
  let scheduled = 0;
  for (const [where, m] of named) {
    const r = K.RETIRING_MODELS[m];
    if (!r?.asItselfUntil) continue;
    scheduled++;
    const days = (Date.parse(`${r.until}T00:00:00Z`) - Date.now()) / 86_400_000;
    if (days <= 30) ok(false, `${where}: ${m} retires ${r.until} (${Math.floor(days)} days left): replace it before 30 days remain`);
  }
  // Stricter, today: no default, compat default, fallback or auto rung names
  // an id with a retirement date at all (scheduled or past), so moving one
  // back to such an id fails now, not 30 days before its date.
  for (const [slug, t] of Object.entries(TIERS)) if (t.defaultModelCompat) named.set(`${slug} compat default`, t.defaultModelCompat);
  const dated = [...named].filter(([, m]) => Object.hasOwn(K.RETIRING_MODELS, m) || !!K.retiringModel(m)).map(([w, m]) => `${w}: ${m} (${K.RETIRING_MODELS[m]?.until || "retired"})`);
  ok(dated.length === 0, `no default, fallback or auto rung names an id on the retirement table${dated.length ? ` - ${dated.join("; ")}` : ""}`);
  ok(named.size > 10, `the 30-day guard reads ${named.size} default/fallback/rung slots, ${scheduled} naming a scheduled retirement (each fails CI from 30 days before its date)`);
}

// ---- a reasoning budget follows the margin clamp (fitReasoningToCap) ----
// The validator's "budget below max_tokens" check reads the buyer's cap; the
// clamp then lowers the cap, and the outbound used to carry a budget above
// it. Shape: a large prompt on premium, max_tokens 8192, reasoning 8000. The
// prompt is grown until the clamp binds, never sized by a typed figure.
{
  const { fitBudgetBelowCap, fitReasoningToCap, clampToMargin: clamp, LLM_GATEWAY_TOOLS: tools, TIERS: T } = await import("../src/tools/llm-gateway-kit.js");
  ok(fitBudgetBelowCap(8000, 8192) === 8000 && fitBudgetBelowCap(8000, 2529) === 2528 && JSON.stringify(fitReasoningToCap({ effort: "high", max_tokens: 8000 }, 100)) === '{"effort":"high","max_tokens":99}' && fitReasoningToCap({ effort: "high" }, 100).max_tokens === undefined,
    "fitBudgetBelowCap: a budget under the cap is kept, one at or above it becomes cap - 1, an object without a budget is untouched");
  let floorErr = null; try { fitBudgetBelowCap(8000, 1024, { floor: 1024, field: "thinking.budget_tokens" }); } catch (x) { floorErr = x; }
  ok(floorErr?.statusCode === 400 && /thinking\.budget_tokens/.test(floorErr.message), "a cap that leaves no room above the provider floor is a 400 naming the field");
  const premium = tools.find((t) => t.slug === "v1-chat-premium");
  const MODEL = "anthropic/claude-opus-5";
  const line = "Summarize the quarterly report line with its figures and risks. ";
  let content = null;
  for (let n = 400; n <= 4000 && !content; n += 100) {
    const probe = { model: MODEL, messages: [{ role: "user", content: line.repeat(n) }], max_tokens: 8192 };
    try { clamp(probe, T["v1-chat-premium"], 0); } catch { break; }
    if (probe.max_tokens < 8000 && probe.max_tokens > 1024) content = line.repeat(n);
  }
  ok(content !== null, "found a prompt the margin clamp caps under the reasoning budget");
  if (content) {
    const req = { header: (n) => (n === "payment-signature" ? Buffer.from(JSON.stringify({ payload: { authorization: { from: "0xAbCdEf0000000000000000000000000000000009" } } })).toString("base64") : undefined) };
    const got = [];
    const realFetch = globalThis.fetch;
    process.env.OPENROUTER_API_KEY = "test-key";
    globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); got.push(b); return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-fit", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) }; };
    await premium.handler({ model: MODEL, messages: [{ role: "user", content }], max_tokens: 8192, reasoning: { max_tokens: 8000 } }, req);
    ok(got[0]?.model === MODEL && got[0].max_tokens < 8000 && got[0].reasoning?.max_tokens === got[0].max_tokens - Math.floor(got[0].max_tokens / 4), `chat: the outbound reasoning budget follows the clamped cap and leaves a quarter of it for the answer (max_tokens ${got[0]?.max_tokens}, reasoning ${got[0]?.reasoning?.max_tokens})`);
    globalThis.fetch = realFetch;
    delete process.env.OPENROUTER_API_KEY;
    const v = validateRequest({ model: MODEL, messages: [{ role: "user", content }], max_tokens: 8192, reasoning: { max_tokens: 8000 } }, "v1-chat-premium");
    ok(v.max_tokens < 8000 && v.reasoning.max_tokens === v.max_tokens - 1, "validateRequest fits the budget pre-spend too (the normalized body never carries a budget above its cap)");
  }
}

// ---- one billing-field list for every answer path ----------------------
// The chat, rerank and stream paths here, the Messages and Responses wires
// and the fast image route all strip the upstream bill through stripBilling,
// so a new private usage field is listed once and leaves every path at once.
{
  const { readFileSync, readdirSync } = await import("node:fs");
  const { BILLING_USAGE_FIELDS, stripBilling, createSseUsageScrubber } = await import("../src/tools/llm-gateway-kit.js");
  const full = () => ({ prompt_tokens: 3, completion_tokens: 4, ...Object.fromEntries(BILLING_USAGE_FIELDS.map((k, i) => [k, k === "cost" ? 0.5 : i])) });
  const u = full();
  ok(stripBilling(u) === 0.5 && BILLING_USAGE_FIELDS.every((k) => !(k in u)) && u.prompt_tokens === 3 && u.completion_tokens === 4, "stripBilling removes every listed field, keeps token counts and returns the cost");
  ok(stripBilling(null) === null && stripBilling({ cost: "1" }) === null, "stripBilling returns null for no usage or a non-number cost");
  for (const [where, shape] of [["top level", (x) => ({ usage: x })], ["response.usage", (x) => ({ type: "response.completed", response: { usage: x } })], ["message.usage", (x) => ({ type: "message_start", message: { usage: x } })]]) {
    const out = createSseUsageScrubber().push(`data: ${JSON.stringify(shape(full()))}\n`);
    ok(BILLING_USAGE_FIELDS.every((k) => !out.includes(`"${k}"`)), `the stream scrubber removes every listed field (${where})`);
  }
  const SITES = { "llm-gateway-kit.js": 3, "llm-messages-kit.js": 1, "llm-responses-kit.js": 1, "llm-images-fast-kit.js": 1 };
  const dir = new URL("../src/tools/", import.meta.url);
  for (const [f, want] of Object.entries(SITES)) {
    const src = readFileSync(new URL(f, dir), "utf8");
    const calls = (src.match(/\bstripBilling\(/g) || []).length - (src.match(/function stripBilling\(/g) || []).length;
    ok(calls >= want, `${f}: strips the upstream bill through stripBilling (${calls} call sites, want ${want})`);
  }
  const strays = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = new URL(e.name + (e.isDirectory() ? "/" : ""), d); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".js")) readFileSync(p, "utf8").split("\n").forEach((line, i) => { const code = line.replace(/\/\/.*$/, ""); if (/^\s*\*/.test(line)) return; if (/\bdelete\s+[\w.?\[\]"]+\.(cost|cost_details|is_byok|cache_discount)\b/.test(code) || (/\b(cost_details|is_byok|cache_discount)\b/.test(code) && !/BILLING_USAGE_FIELDS\s*=/.test(code))) strays.push(`${e.name}:${i + 1}`); }); } };
  walk(new URL("../src/", import.meta.url));
  ok(strays.length === 0, `no answer path deletes or names a billing field outside BILLING_USAGE_FIELDS (${strays.join(", ") || "none"})`);
}

// The nano tier's model list, as its tool description and the LLM-Gateway
// wiki row print it, names only families the tier serves: every word of the
// list is part of one of the tier's own prefixes (a family that left the tier,
// such as the retired qwen id, leaves both texts).
{
  const { readFileSync } = await import("node:fs");
  const prefixes = TIERS["v1-chat-nano"].prefixes;
  const words = (list) => list.split(",").flatMap((item) => item.replace(/\([^)]*\)|\bby default\b|\bsmall\b/g, " ").split(/[\s/]+/)).map((w) => w.trim().toLowerCase()).filter(Boolean);
  const unserved = (ws) => ws.filter((w) => !prefixes.some((p) => p.includes(w)));
  const desc = LLM_GATEWAY_TOOLS.find((x) => x.slug === "v1-chat-nano")?.description || "";
  // The list ends where the price begins (", $" since the copy dropped its dash; " - $" before).
  const dList = (desc.split("nano tier: ")[1] || "").split(/ - \$|, \$/)[0];
  const wiki = readFileSync(new URL("../wiki/LLM-Gateway.md", import.meta.url), "utf8");
  const wList = (wiki.split("nano models (")[1] || "").split(";")[0];
  const dw = words(dList), ww = words(wList);
  ok(dw.length >= 6 && unserved(dw).length === 0, `the nano description names only families the tier serves (${dw.join(" ")}${unserved(dw).length ? `; not served: ${unserved(dw).join(", ")}` : ""})`);
  ok(ww.length >= 6 && unserved(ww).length === 0, `the wiki's nano row names only families the tier serves (${ww.join(" ")}${unserved(ww).length ? `; not served: ${unserved(ww).join(", ")}` : ""})`);
  ok(unserved(words("small qwen")).length === 1, "control: a family the tier does not serve is caught");
}

// Model-successor copy: no chat tier's description, no chat row of the wiki or
// README tier table, and no LLM-Proxy row of the wiki home names an id that
// RETIRING_MODELS retires and no tier list still names (gpt-5, o3, ...); the
// successors are what is advertised. Derived from the tables, not typed ids.
// The flex sentence names no retiring id and no date, so it stays true on
// either side of a retirement day.
{
  const { readFileSync } = await import("node:fs");
  const { RETIRING_MODELS } = await import("../src/tools/llm-gateway-kit.js");
  const allPrefixes = Object.values(TIERS).flatMap((t) => t.prefixes || []).map((p) => p.toLowerCase());
  const listed = (id) => allPrefixes.some((p) => id === p || id.startsWith(p + "-") || id.startsWith(p + ":"));
  const short = (id) => id.split("/").pop();
  const retired = new Set(Object.keys(RETIRING_MODELS).filter((k) => !listed(k)).map(short));
  ok(["gpt-5", "o3", "gpt-5-nano"].every((id) => retired.has(id)), `the retired set derives from RETIRING_MODELS and the tier lists (${[...retired].join(", ")})`);
  const named = (text) => text.toLowerCase().split(/[\s,;()|`/]+/).map((w) => w.replace(/[.:]+$/, "")).filter((w) => retired.has(w));
  const rd = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const chatRows = (f) => rd(f).split("\n").filter((l) => /^\| `POST \/v1\/[a-z/]*chat\/completions`/.test(l));
  const texts = [
    ...LLM_GATEWAY_TOOLS.filter((t) => /^v1-chat-/.test(t.slug)).map((t) => [`${t.slug} description`, t.description]),
    ...chatRows("wiki/LLM-Gateway.md").map((l) => ["wiki/LLM-Gateway.md " + l.split("|")[1].trim(), l]),
    ...chatRows("README.md").map((l) => ["README.md " + l.split("|")[1].trim(), l]),
    ...rd("wiki/Home.md").split("\n").filter((l) => l.includes("|LLM-Proxy]]")).map((l) => ["wiki/Home.md LLM-Proxy row", l]),
  ];
  ok(texts.filter(([w]) => /premium/.test(w)).length >= 3 && texts.some(([w]) => /Home/.test(w)), `the check reads the premium description, both premium rows and the wiki home row (${texts.length} texts)`);
  for (const [where, text] of texts) ok(named(text).length === 0, `${where} names no retired id (${named(text).join(", ") || "none"})`);
  ok(named("frontier (gpt-5 and gpt-6 astra, o3)").length === 2 && named("GPT-4o/4.1, o3/o3-mini").length === 2, "control: the old premium and proxy wording is caught");
  const flex = rd("wiki/LLM-Gateway-Models.md").split("\n").find((l) => l.startsWith("Where the upstream offers it")) || "";
  // The sentence lists flex models by family and names no retiring id or date,
  // so it stays true on either side of a retirement (a retiring id's flex row
  // leaves with it; test-retirement-copy.js holds the wording class).
  ok(flex.length > 0 && !/\d{4}-\d{2}-\d{2}/.test(flex), "the wiki's flex sentence carries no date");
  const wordsOf = (t) => new Set(t.toLowerCase().split(/[\s,;()|`/]+/).map((w) => w.replace(/[.:]+$/, "")));
  const flexWords = wordsOf(flex);
  const flexRetiring = Object.keys(RETIRING_MODELS).map(short).filter((id) => flexWords.has(id));
  ok(flexRetiring.length === 0 && flexWords.has("gpt-5.6-*"), `the wiki's flex sentence names no retiring id (${flexRetiring.join(", ") || "none"})`);
  ok(["gpt-5-nano", "gemini-4-argon"].every((id) => wordsOf("(the Gemini 3.x flash families, gpt-5-nano while it is served as itself, and gemini-4-argon).").has(id)), "control: a retiring id in the sentence is read as one word");
}

// OpenAI removes gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro on
// 2026-12-11. No tier list, flex entry, reasoning row or /v1/models id names
// one (the successors are what is advertised), yet every tier that admitted
// one still does, before and after that day: RETIRING_MODELS' keepOn holds the
// admission, and its asItself rows keep flex and the effort table until then.
{
  const K = await import("../src/tools/llm-gateway-kit.js");
  const { LLM_TOOLS } = await import("../src/tools/llm-kit.js");
  const DEC11 = ["openai/gpt-5", "openai/gpt-5-mini", "openai/gpt-5-nano", "openai/gpt-5-pro", "openai/o3", "openai/o3-pro"];
  const family = (s) => /^openai\/(gpt-5|o3)(?:$|[-:*])/.test(String(s).toLowerCase());
  const listed = Object.entries(TIERS).flatMap(([slug, t]) => (t.prefixes || []).filter(family).map((p) => `${slug}:${p}`));
  ok(listed.length === 0, `no tier list names a gpt-5 or o3 family id (${listed.join(", ") || "none"})`);
  ok(!K.FLEX_MODELS.some(family) && !K.REASONING_MODELS.some((r) => family(r.id || r.prefix)), "no flex entry or reasoning row names one");
  const homes = (id) => Object.keys(TIERS).filter((t) => tierAllows(t, id, id)).join(",");
  const want = {
    "openai/gpt-5-nano": "v1-chat-nano,v1-chat,v1-chat-premium,v1-chat-metered",
    "openai/gpt-5": "v1-chat-premium,v1-chat-metered", "openai/gpt-5-mini": "v1-chat-premium,v1-chat-metered",
    "openai/gpt-5-pro": "v1-chat-premium,v1-chat-metered", "openai/o3": "v1-chat-premium,v1-chat-metered",
    "openai/o3-pro": "v1-chat-premium,v1-chat-metered", "openai/gpt-5-codex": "v1-chat-pro,v1-chat-premium,v1-chat-metered",
  };
  try {
    K.setRetiringClockForTest(() => Date.parse("2026-12-10T23:59:59Z"));
    for (const [id, tiers] of Object.entries(want)) ok(homes(id) === tiers, `before 2026-12-11 ${id} is admitted on ${tiers} (got ${homes(id)})`);
    ok(!K.RETIRING_MODELS["openai/gpt-5-nano"].asItself && !K.flexModelIds().some(family) && !K.reasoningRows().some((r) => family(r.id || r.prefix)), "gpt-5-nano's asItself rows are dropped: no flex or effort row names a gpt-5 or o3 id, on any date");
    ok(!modelsList().data.some((m) => family(m.id)), "/v1/models advertises no gpt-5 or o3 family id");
    K.setRetiringClockForTest(() => Date.parse("2026-12-11T00:00:00Z"));
    // No home is lost; a tier gained on the day is one that lists the
    // successor by its own name (gpt-6.1-sol and -terra on pro), so the call
    // is served there as that tier lists it, at that tier's price.
    for (const [id, tiers] of Object.entries(want)) {
      const got = homes(id).split(",").filter((t) => !["v1-chat-auto", "v1-chat-grounded"].includes(t));
      const lost = tiers.split(",").filter((t) => !got.includes(t));
      const gained = got.filter((t) => !tiers.split(",").includes(t) && !tierAllows(t, canonicalModel(id)));
      ok(!lost.length && !gained.length, `from 2026-12-11 ${id} is still admitted on ${tiers}, served by ${canonicalModel(id)} (got ${got.join(",")})`);
    }
    ok(DEC11.every((id) => !family(canonicalModel(id))), "from 2026-12-11 every one is served by its gpt-6 successor");
    ok(!K.flexModelIds().some(family) && !K.reasoningRows().some((r) => family(r.id || r.prefix)), "from 2026-12-11 the asItself flex and effort rows are gone (nothing names the retired id)");
  } finally { K.setRetiringClockForTest(null); }
  // /api/llm-premium (llm-kit.js): the o3 family left the tier list and is
  // still served there (as itself until 2026-12-11; gpt-6.1-sol after).
  const savedKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const premium = LLM_TOOLS.find((t) => t.slug === "llm-premium");
    const status = async (model) => { try { await premium.handler({ model, messages: [{ role: "user", content: "hi" }] }); return 200; } catch (e) { return { code: e.statusCode, message: e.message }; } };
    const refused = await status("gpt-4o");
    // o3 is no longer advertised but is still accepted on llm-premium until its
    // retirement (keepOn), so the refusal's accepted-family list names it.
    ok(refused.code === 400 && /\bo3\b/.test(refused.message.split("accepted by exact name")[1] || ""), `the llm-premium refusal names every accepted family, o3 included (${refused.message})`);
    for (const m of ["o3", "o3-pro", "o3-mini", "o4-mini"]) { const r = await status(m); ok(r.code !== 400, `llm-premium still accepts ${m} (answered ${r.code}: past validation)`); }
    ok(!premium.tags.includes("o3"), "llm-premium's tags advertise the successor, not o3");
  } finally { if (savedKey !== undefined) process.env.OPENAI_API_KEY = savedKey; }
}

// The published examples (Bazaar listings, /openapi.json, test-all) name a
// model each tier serves as itself, never one OpenAI has scheduled to retire,
// and quote the tier's own price: base names its default (gpt-6-luna, which
// nano also serves) and is still quoted at the base price, not nano's.
{
  const { RETIRING_MODELS, flatTierQuoteUsd } = await import("../src/tools/llm-gateway-kit.js");
  const bySlug = Object.fromEntries(LLM_GATEWAY_TOOLS.map((t) => [t.slug, t]));
  const priceOf = (slug) => Number(String(bySlug[slug].price).replace("$", ""));
  for (const t of LLM_GATEWAY_TOOLS) {
    const m = t.discovery?.input?.model;
    if (typeof m === "string") ok(!(canonicalModel(m) in RETIRING_MODELS) && !(m in RETIRING_MODELS), `${t.slug}: the example model ${m} is not a retiring id`);
    const outM = t.discovery?.output?.example?.model;
    if (typeof outM === "string") ok(!(canonicalModel(outM) in RETIRING_MODELS), `${t.slug}: the example answer names no retiring id (${outM})`);
  }
  const base = bySlug["v1-chat"].discovery;
  ok(!("model" in base.input) && base.output.example.model === TIERS["v1-chat"].defaultModel && TIERS["v1-chat"].defaultModel === "openai/gpt-6-luna", "base: the example omits model and is answered by the base default, gpt-6-luna");
  ok(flatTierQuoteUsd("v1-chat", base.input.model) === priceOf("v1-chat") && priceOf("v1-chat") !== priceOf("v1-chat-nano"), "base: the example is quoted at the base price, not the nano price");
  ok(flatTierQuoteUsd("v1-chat", TIERS["v1-chat"].defaultModel) === priceOf("v1-chat"), "naming base's default on base quotes the base price too");
  ok(bySlug["v1-chat-pro"].discovery.input.model === "openai/gpt-6.1-terra" && flatTierQuoteUsd("v1-chat-pro", "openai/gpt-6.1-terra") === priceOf("v1-chat-pro"), "pro: the example names gpt-6.1-terra at the pro price");
}

// Three ids left a tier whose max_price their listed price is above
// (2026-12-25): gemini-3.5-flash-lite left nano, qwen3.8-max-prime is refused
// by name on base, qwen-2.5-coder-32b-instruct left auto and grounded. Each
// stays where it fits, and a caller naming it gets the wrong-tier answer.
{
  const { advertisedPrefixes, ROW_GATED_IDS, crossTierHome, reasoningProfile, defaultReasoningFor } = await import("../src/tools/llm-gateway-kit.js");
  const { refusalReason } = await import("../src/refusal-reason.js");
  const said = (model, slug) => { try { validateRequest({ model, messages: [{ role: "user", content: "hi" }] }, slug, { clamp: false }); return null; } catch (e) { return e; } };
  const NEW = "google/gemini-3.5-flash-lite", OLD = "google/gemini-3.1-flash-lite", PRIME = "qwen/qwen3.8-max-prime", CODER = "qwen/qwen-2.5-coder-32b-instruct";
  const P = (slug) => TIERS[slug].maxPrice;
  ok(!!ROW(NEW) && !tierAllows("v1-chat-nano", NEW) && !advertisedPrefixes("v1-chat-nano").includes(NEW) && !(ROW_GATED_IDS["v1-chat-nano"] || []).includes(NEW) && [":nitro", ":floor"].every((sfx) => !tierAllows("v1-chat-nano", `${NEW}${sfx}`)), "nano no longer admits or advertises gemini-3.5-flash-lite, with its row in the table and with a routing suffix");
  ok(tierAllows("v1-chat-nano", OLD) && advertisedPrefixes("v1-chat-nano").includes(OLD), "control: nano keeps gemini-3.1-flash-lite");
  ok(["v1-chat", "v1-chat-auto", "v1-chat-grounded", "v1-chat-metered"].every((slug) => tierAllows(slug, NEW)) && tierFor(NEW) === "v1-chat" && crossTierHome("v1-chat-nano", NEW) === "v1-chat", "gemini-3.5-flash-lite stays on base, auto, grounded and metered; base is its home, and nano quotes base's price for it");
  ok(modelsList().data.some((m) => m.id === NEW && m.x402?.tier === "v1-chat") && !modelsList().data.some((m) => m.id === NEW && m.x402?.tier === "v1-chat-nano"), "/v1/models lists gemini-3.5-flash-lite on base, not on nano");
  let e = said(NEW, "v1-chat-nano");
  ok(e?.statusCode === 400 && e.message === `Model "${NEW}" is served by the v1-chat tier - call /v1/chat/completions (price $0.02/call), or /v1/metered/chat/completions (the same model, quoted per request from $0.001) instead.` && refusalReason(e.message, 400) === "model_wrong_tier", `gemini-3.5-flash-lite named on nano without base's price: the wrong-tier 400 (${e?.message})`);
  ok(ROW(NEW).completion > P("v1-chat-nano").completion && ROW(NEW).prompt <= P("v1-chat").prompt && ROW(NEW).completion <= P("v1-chat").completion, "its row is above nano's completion bound and inside base's");

  ok(!tierAllows("v1-chat", PRIME) && [":nitro", ":floor", "-1209"].every((sfx) => !tierAllows("v1-chat", `${PRIME}${sfx}`)) && tierAllows("v1-chat-metered", PRIME) && tierFor(PRIME) === "v1-chat-metered" && crossTierHome("v1-chat", PRIME) === null, "qwen3.8-max-prime is refused by name on base (suffixes and a dated id too) and served on metered, its only home");
  ok(tierAllows("v1-chat", "qwen/qwen3.8-max-0902") && tierAllows("v1-chat", "qwen/qwen4-max") && tierAllows("v1-chat", "qwen/qwen3.8-flash"), "control: the qwen/ family is still admitted on base");
  ok(!Object.entries(TIERS).some(([slug, t]) => slug !== "v1-chat" && t.notServed), "only base carries a notServed list: metered takes base's prefixes, never its refusals");
  e = said(PRIME, "v1-chat");
  ok(e?.statusCode === 400 && e.message === `Model "${PRIME}" is served by the v1-chat-metered tier - call /v1/metered/chat/completions (quoted per request from $0.001) instead.` && refusalReason(e.message, 400) === "model_wrong_tier", `qwen3.8-max-prime named on base: the wrong-tier 400 names the metered route once, with no flat price (${e?.message})`);
  ok(ROW(PRIME).prompt > P("v1-chat").prompt && ROW(PRIME).completion > P("v1-chat").completion, "its row is above base's bound on both units");

  ok(["v1-chat-auto", "v1-chat-grounded"].every((slug) => !tierAllows(slug, CODER) && !advertisedPrefixes(slug).includes(CODER)) && tierAllows("v1-chat", CODER) && tierAllows("v1-chat-metered", CODER) && tierFor(CODER) === "v1-chat", "qwen-2.5-coder-32b-instruct left auto and grounded; base and metered still serve it");
  for (const slug of ["v1-chat-auto", "v1-chat-grounded"]) {
    e = said(CODER, slug);
    ok(e?.statusCode === 400 && e.message === `Model "${CODER}" is served by the v1-chat tier - call /v1/chat/completions (price $0.02/call), or /v1/metered/chat/completions (the same model, quoted per request from $0.001) instead.`, `qwen-2.5-coder-32b-instruct named on ${slug}: the wrong-tier 400 (${e?.message})`);
  }
  ok(["v1-chat-auto", "v1-chat-grounded"].every((slug) => tierAllows(slug, "deepseek/deepseek-chat")), "control: deepseek-chat stays admitted on auto and grounded");

  // Opus 5.6 and Sonnet 5.6 carry reasoning rows like 5.5's; the bare family names still serve 5.5.
  for (const [id, slug] of [["anthropic/claude-opus-5.6", "v1-chat-premium"], ["anthropic/claude-sonnet-5.6", "v1-chat-pro"]]) {
    const prof = reasoningProfile(id), was = reasoningProfile(id.replace("5.6", "5.5"));
    ok(prof?.id === id && prof.mandatory === true && JSON.stringify(prof.efforts) === JSON.stringify(was.efforts) && !prof.efforts.includes("none"), `${id} has its own reasoning row: mandatory, the efforts of 5.5`);
    ok(tierAllows(slug, id) && tierAllows("v1-chat-metered", id) && canonicalModel(id) === id, `${id} is served as itself on ${slug} and metered`);
    ok(JSON.stringify(defaultReasoningFor(id, "v1-chat-metered")) === '{"effort":"low"}', `${id} on metered gets the lowest effort it takes, never enabled:false`);
  }
  ok(PREFIX_CANONICAL["anthropic/claude-opus"] === "anthropic/claude-opus-5.5" && PREFIX_CANONICAL["anthropic/claude-sonnet"] === "anthropic/claude-sonnet-5.5", "the bare Opus and Sonnet names still serve 5.5");
}

// gpt-6.3-astra on premium: admitted and advertised only while the table
// carries its own row; its variants need rows of their own; 6.2-astra beside
// it is unchanged either way. Its row is the switch, not a required key.
{
  const { setUpstreamCostsForTest, REQUIRED_MODEL_ROWS } = await import("../src/upstream-costs.js");
  const { advertisedPrefixes, ROW_GATED_IDS, reasoningProfile } = await import("../src/tools/llm-gateway-kit.js");
  const NEW = "openai/gpt-6.3-astra", PRO = "openai/gpt-6.3-astra-pro", OLD = "openai/gpt-6.2-astra";
  const full = upstreamCosts();
  // A row for the new ids: 6.2-astra's own, copied (no rate is typed here).
  const ROWV = full.models.find(([p]) => p === OLD)?.[1];
  ok(!!ROWV, "the table carries 6.2-astra's row to copy");
  const on = () => tierAllows("v1-chat-premium", NEW) && advertisedPrefixes("v1-chat-premium").includes(NEW) && modelsList().data.some((m) => m.id === NEW && m.x402?.tier === "v1-chat-premium");
  ok(ROW_GATED_IDS["v1-chat-premium"].includes(NEW) && !REQUIRED_MODEL_ROWS.includes(NEW), "premium gates gpt-6.3-astra on its own row, which is not a required key");
  ok(reasoningProfile(NEW)?.prefix === NEW && reasoningProfile(NEW).mandatory === true && !reasoningProfile(NEW).efforts.includes("none"), "gpt-6.3-astra carries 6.2-astra's mandatory reasoning set");
  setUpstreamCostsForTest({ ...full, models: full.models.filter(([p]) => p !== NEW && p !== PRO) });
  try {
    ok(!tierAllows("v1-chat-premium", NEW) && !advertisedPrefixes("v1-chat-premium").includes(NEW) && !modelsList().data.some((m) => m.id === NEW), "without its row (only openai/ answers it): premium neither admits nor advertises gpt-6.3-astra");
    ok(!tierAllows("v1-chat-premium", PRO), "...nor its -pro variant");
    ok(tierAllows("v1-chat-premium", OLD) && tierAllows("v1-chat-premium", `${OLD}-pro`) && advertisedPrefixes("v1-chat-premium").includes(OLD), "control: 6.2-astra and its -pro stay admitted and advertised");
    // A routing suffix is stripped before the gate reads the id, so no suffix
    // walks past the switch; the ungated 6.2-astra keeps every suffix.
    for (const sfx of [":nitro", ":floor", ":exacto", ":NITRO"]) {
      ok(!tierAllows("v1-chat-premium", `${NEW}${sfx}`) && !tierAllows("v1-chat-premium", `${PRO}${sfx}`), `without its row: gpt-6.3-astra${sfx} (and -pro${sfx}) is not admitted on premium`);
      ok(tierAllows("v1-chat-premium", `${OLD}${sfx}`), `control: 6.2-astra${sfx} stays admitted on premium`);
    }
    setUpstreamCostsForTest({ ...full, models: [...full.models.filter(([p]) => p !== NEW && p !== PRO), [NEW, ROWV]] });
    ok(on(), "with its row: premium admits and advertises gpt-6.3-astra");
    ok([":nitro", ":floor"].every((sfx) => tierAllows("v1-chat-premium", `${NEW}${sfx}`)), "control: with its row, gpt-6.3-astra:nitro and :floor are admitted");
    ok(!tierAllows("v1-chat-premium", PRO), "...and the -pro variant stays out until a row of its own exact id");
    setUpstreamCostsForTest({ ...full, models: [...full.models.filter(([p]) => p !== NEW && p !== PRO), [NEW, ROWV], [PRO, ROWV]] });
    ok(tierAllows("v1-chat-premium", PRO), "control: with its own row the -pro variant is admitted");
  } finally { setUpstreamCostsForTest(full); }
}

// A ":<tag>" the upstream lists as a model of its own (":tee", with its own
// endpoints) is never priced by a row naming a different, shorter model id:
// the dated deepseek-v4.1-flash-1214:tee rode deepseek-v4.1-flash's row while
// its endpoints sat above it (#2080). Without a row of its own no tier admits
// it; routing shortcuts, a base with its own row and a family row are unchanged.
{
  const { setUpstreamCostsForTest } = await import("../src/upstream-costs.js");
  const { costFor } = await import("../src/tools/llm-gateway-kit.js");
  const FLASH = "deepseek/deepseek-v4.1-flash", SNAP = "deepseek/deepseek-v4.1-flash-1214", TEE = `${SNAP}:tee`;
  const OWN = "deepseek/deepseek-v4.1-flash-1017", FAMILY = "qwen/";
  const full = upstreamCosts();
  // Rows are compared by value: the table is normalized (copied) on each set.
  const same = (a, b) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
  const flashRow = full.models.find(([p]) => p === FLASH)?.[1];
  ok(!!flashRow && !!ROW(OWN) && !!ROW(FAMILY), "the table carries the flash row, the 1017 snapshot's own row and the qwen/ family row");
  setUpstreamCostsForTest({ ...full, models: full.models.filter(([p]) => !p.startsWith(SNAP)) });
  try {
    ok(Object.keys(TIERS).every((s) => !tierAllows(s, TEE)) && costFor(TEE) === null, "1214:tee without a row of its own: no tier admits it and it is never priced by the flash row");
    ok(!tierAllows("v1-chat", `${SNAP}:TEE`), "...nor with the tag upper-case");
    ok([`${SNAP}\uff1atee`, `${SNAP}:\uff54\uff45\uff45`, `${SNAP}:t\u200bee`, `${SNAP}%3Atee`, `${SNAP}:nitro,tee`, `${SNAP}:nitro tee`].every((id) => !tierAllows("v1-chat", id) && costFor(id) === null), "...nor written with a full-width or escaped colon, full-width or zero-width letters, or beside a shortcut after a comma or space");
    ok([`${SNAP}:\uff4e\uff49\uff54\uff52\uff4f`, `${SNAP}:nitro,`].every((id) => tierAllows("v1-chat", id) && same(costFor(id), flashRow)), "control: a shortcut in full-width letters or with a trailing comma rides the row that prices it");
    ok(tierAllows("v1-chat", SNAP) && same(costFor(SNAP), flashRow), "control: the plain 1214 snapshot is admitted and priced as before");
    ok([":nitro", ":floor", ":exacto"].every((sfx) => tierAllows("v1-chat", `${SNAP}${sfx}`) && same(costFor(`${SNAP}${sfx}`), flashRow)), "control: routing shortcuts on 1214 ride the row that prices it");
    ok(tierAllows("v1-chat", `${OWN}:tee`) && same(costFor(`${OWN}:tee`), ROW(OWN)), "control: 1017:tee is priced by its base's own row, as before");
    ok(tierAllows("v1-chat", "qwen/qwen3.6-27b:tee") && same(costFor("qwen/qwen3.6-27b:tee"), ROW(FAMILY)), "control: a qwen :tee is priced by the qwen/ family row, as before");
    setUpstreamCostsForTest({ ...full, models: [...full.models.filter(([p]) => !p.startsWith(SNAP)), [SNAP, ROW(OWN)]] });
    ok(tierAllows("v1-chat", TEE) && same(costFor(TEE), ROW(OWN)), "with a row of the snapshot's own id, 1214:tee is admitted and priced by it");
  } finally { setUpstreamCostsForTest(full); }
}

// deepseek-v4.1-flash holds every rung deepseek-chat held (2026-11-12), and a
// caller naming deepseek-chat is still served: the id, bare or full, resolves
// to itself on every tier that admitted it, and a failed deepseek-chat call
// walks to a newer DeepSeek model where the tier admits one. The price guard holds for both ids on
// the private table: a flat tier's clamp keeps the worst case inside its margin
// and still leaves a real answer, v4.1-flash is priced by its own row (never
// the family row), and the metered quote never sits under the call's cost.
{
  const { failoverChain, clampToMargin, worstCaseUpstreamCost, MARGIN, AVAILABILITY_SUCCESSORS } = await import("../src/tools/llm-gateway-kit.js");
  const { rowRateAt } = await import("../src/upstream-costs.js");
  const CHAT = "deepseek/deepseek-chat", V41 = "deepseek/deepseek-v4.1-flash";
  const rungs = Object.entries(AUTO_RANKINGS).flatMap(([q, byCat]) => Object.entries(byCat).map(([c, list]) => [`${q}.${c}`, list]));
  ok(!rungs.some(([, list]) => list.includes(CHAT)) && !Object.values(TIERS).some((t) => (t.fallbacks || []).includes(CHAT)), "deepseek-chat holds no auto rung and no tier fallback");
  ok(["fast", "balanced", "best"].every((q) => AUTO_RANKINGS[q].code.includes(V41)) && TIERS["v1-chat-nano"].fallbacks[0] === V41 && TIERS["v1-chat"].fallbacks.includes(V41), "deepseek-v4.1-flash holds the code rung of every auto band and the nano and base fallbacks");
  const chatTiers = ["v1-chat-nano", "v1-chat", "v1-chat-auto", "v1-chat-grounded", "v1-chat-metered"];
  for (const slug of chatTiers) {
    let v = null; try { v = validateRequest({ model: "deepseek-chat", messages: msg1(), max_tokens: 16 }, slug, { clamp: false }); } catch (e) { v = { model: `refused: ${e.message.slice(0, 60)}` }; }
    ok(v.model === CHAT, `${slug}: a request naming bare deepseek-chat is served as ${CHAT} (got ${v.model})`);
    const chain = failoverChain(CHAT, slug);
    ok(chain[0] === CHAT && chain.length > 1 && /^deepseek\/deepseek-v4/.test(chain[1]), `${slug}: a failed deepseek-chat call is served by the next link, in the family, never an error (${chain.slice(0, 3).join(" > ")})`);
  }
  ok(failoverChain(CHAT, "v1-chat-nano")[1] === V41, "nano: deepseek-chat's next link is deepseek-v4.1-flash");
  // Auto and grounded admit v4.1-flash and not v4-flash: a failed deepseek-chat
  // call there stays in the family (v4.1-flash), then the tier's own fallback.
  for (const slug of ["v1-chat-auto", "v1-chat-grounded"]) {
    const chain = failoverChain(CHAT, slug);
    ok(chain.join() === [CHAT, V41, ...TIERS[slug].fallbacks].join(), `${slug}: deepseek-chat fails over to ${V41}, then the tier fallback (${chain.join(" > ")})`);
    ok(failoverChain(CHAT, slug, { fallback: false }).join() === CHAT, `${slug}: model_fallback:false still keeps deepseek-chat alone`);
  }
  // Controls: the tiers that admit v4-flash keep it as the successor, nano's
  // chain is what it was, and a model of another family fails over as before.
  ok(failoverChain(CHAT, "v1-chat")[1] === "deepseek/deepseek-v4-flash" && failoverChain(CHAT, "v1-chat-metered").join() === `${CHAT},deepseek/deepseek-v4-flash`, "base and metered: deepseek-chat's successor stays deepseek-v4-flash");
  ok(failoverChain(CHAT, "v1-chat-nano").join() === [CHAT, ...TIERS["v1-chat-nano"].fallbacks].join(), "nano: deepseek-chat's chain is the tier fallbacks, unchanged");
  ok(failoverChain("openai/gpt-4o-mini", "v1-chat-auto").join() === "openai/gpt-4o-mini,openai/gpt-6-luna" && failoverChain("google/gemini-3.1-flash-lite", "v1-chat-auto").join() === ["google/gemini-3.1-flash-lite", ...TIERS["v1-chat-auto"].fallbacks].join(), "auto: a non-DeepSeek model's failover is unchanged");
  // The successor each tier picks for deepseek-chat clears that tier's clamp at
  // the tier's full input and output caps, inside the margin, and sits inside
  // the tier's max_price bound (the per-link clamp prices it at its own row).
  for (const slug of ["v1-chat-nano", "v1-chat", "v1-chat-auto", "v1-chat-grounded"]) {
    const tier = TIERS[slug];
    const succ = (AVAILABILITY_SUCCESSORS[CHAT] || []).find((m) => tierAllows(slug, m));
    if (!succ) continue;
    const body = { model: succ, messages: msg1("x".repeat(tier.maxInputChars - 8)), max_tokens: tier.maxTokens };
    let err = null; try { clampToMargin(body, tier, 0); } catch (e) { err = e; }
    ok(!err && worstCaseUpstreamCost(body, tier, 0).totalUsd <= tier.price * MARGIN + 1e-12, `${slug}: deepseek-chat's successor ${succ} clears the clamp at the tier's full input (${err ? err.message.slice(0, 80) : `max_tokens ${body.max_tokens}`})`);
    // The row-inside-bound check is for the tiers this successor joined (nano
    // already served v4.1-flash as its first fallback; its bound filters
    // endpoints, and the clamp above holds there at the row).
    if (slug === "v1-chat-nano") continue;
    ok(!err && body.max_tokens >= Math.min(tier.maxTokens, 256), `${slug}: the clamp leaves ${succ} a real answer at the tier's full input (max_tokens ${body.max_tokens})`);
    const c = costFor(succ, 2000);
    ok(c.prompt <= tier.maxPrice.prompt && c.completion <= tier.maxPrice.completion, `${slug}: ${succ}'s row sits inside the tier's max_price bound`);
  }
  // The private table: v4.1-flash has its own row and is priced by it.
  const own = ROW(V41), family = ROW("deepseek/");
  ok(!!own && !!family, "the table carries a deepseek-v4.1-flash row and the deepseek/ family row");
  ok(JSON.stringify(costFor(V41, 2000)) === JSON.stringify(rowRateAt(own, 2000)), "deepseek-v4.1-flash is priced by its own row");
  ok(JSON.stringify(costFor(CHAT, 2000)) === JSON.stringify(rowRateAt(family, 2000)) && !modelCostRows().some(([p]) => p !== "deepseek/" && CHAT.startsWith(p)), "deepseek-chat is priced by the deepseek/ family row (no narrower row claims it)");
  // Flat tiers: the clamp holds the worst case inside the margin and leaves a
  // real answer, for each id as requested and as a failover link.
  const prompt = msg1("Summarize the trade-offs of optimistic and pessimistic locking. ".repeat(40));
  for (const [slug, tier] of Object.entries(TIERS)) {
    if (tier.metered) continue;
    const chainIds = new Set([...(tier.fallbacks || []), ...(tier.router === true ? rungs.flatMap(([, l]) => l) : [])]);
    for (const m of [CHAT, V41]) {
      if (!tierAllows(slug, m) && !chainIds.has(m)) continue;
      const body = { model: m, messages: prompt, max_tokens: tier.maxTokens };
      let err = null; try { clampToMargin(body, tier, 0); } catch (e) { err = e; }
      ok(!err, `${slug} ${m}: the tier price covers a full prompt (${err ? err.message.slice(0, 80) : "clamped"})`);
      if (err) continue;
      const wc = worstCaseUpstreamCost(body, tier, 0).totalUsd;
      ok(wc <= tier.price * MARGIN + 1e-12, `${slug} ${m}: the clamped worst case stays inside the margin bound of the tier price`);
      ok(body.max_tokens >= Math.min(tier.maxTokens, 256), `${slug} ${m}: the clamp still leaves a real answer (max_tokens ${body.max_tokens})`);
    }
  }
  // Metered: the quote never sits under the call's own worst case.
  for (const m of [CHAT, V41]) {
    const input = { model: m, messages: prompt, max_tokens: 1024 };
    const q = meteredQuoteUsd(input);
    let wc = Infinity; try { wc = worstCaseUpstreamCost(validateRequest(input, "v1-chat-metered", { clamp: false }), TIERS["v1-chat-metered"], 0).totalUsd; } catch { /* refused: fails below */ }
    ok(!q.invalid && q.model === m && q.usd >= wc, `metered ${m}: the quote covers the call's worst-case cost`);
  }
}

// Stacked tags: any ":online" or ":batch" tag is refused, wherever it sits.
{
  const { refuseCostVariants } = await import("../src/tools/llm-gateway-kit.js");
  for (const id of ["openai/gpt-6-luna:nitro:online", "openai/gpt-6-luna::online", "openai/gpt-6-luna:online:nitro", "openai/gpt-6-luna:exacto:online", "openai/gpt-6-luna:nitro:batch", "openai/gpt-6-luna:ONLINE"]) {
    let refused = false; try { refuseCostVariants(id); } catch { refused = true; }
    ok(refused, `refuseCostVariants refuses ${id}`);
  }
  for (const id of ["openai/gpt-6-luna", "openai/gpt-6-luna:nitro", "openai/gpt-6-luna:floor"]) {
    let refused = false; try { refuseCostVariants(id); } catch { refused = true; }
    ok(!refused, `refuseCostVariants admits ${id}`);
  }
}

// The tags are normalized before they are read: format characters dropped,
// NFKC-folded, percent-decoded, commas and spaces read as separators. Each
// spelling is answered by the same 400 as ":online" or ":batch", before any
// quote (the route's own price, never a cross-tier one) and so uncharged.
{
  const { refuseCostVariants, modelVariantTags, validateRequest } = await import("../src/tools/llm-gateway-kit.js");
  const L = "openai/gpt-6-luna";
  const spellings = {
    online: [`${L}:onl\u200bine`, `${L}:\u2060online`, `${L}:\u00adonline`, `${L}\uff1aonline`, `${L}:\uff4f\uff4e\uff4c\uff49\uff4e\uff45`, `${L}:ONLINE\ufeff`, `${L}%3Aonline`, `${L}:%6Fnline`, `${L}%253Aonline`, `${L}:nitro,online`, `${L}:nitro online`, `${L}:nitro, online`, `${L}:%E2%80%8Bonline`],
    batch: [`${L}:b\u200batch`, `${L}\uff1abatch`, `${L}%3Abatch`, `${L}:floor,batch`, `${L}:exacto batch`],
  };
  for (const [tag, ids] of Object.entries(spellings)) for (const id of ids) {
    let e = null; try { validateRequest({ model: id, messages: [{ role: "user", content: "hi" }] }, "v1-chat"); } catch (x) { e = x; }
    ok(e?.statusCode === 400 && e.message.includes(`":${tag}"`) && e.message.includes(`"${L}"`), `${JSON.stringify(id)} is refused as ":${tag}" with the plain id named (${e?.statusCode} ${String(e?.message).slice(0, 50)})`);
  }
  ok(JSON.stringify(modelVariantTags(`${L}:Nitro,,  Floor`)) === JSON.stringify({ base: L, tags: ["nitro", "floor"] }) && modelVariantTags(L).tags.length === 0, "commas and runs of spaces separate tags; an id with no colon carries none");
  for (const id of [`${L}:%zz`, `${L}:%E0%A4%A`, `${L}:nit\u200bro`, `${L}:\uff4e\uff49\uff54\uff52\uff4f`]) {
    let refused = false; try { refuseCostVariants(id); } catch { refused = true; }
    ok(!refused, `refuseCostVariants leaves ${JSON.stringify(id)} to the variant rule (not a cost tag)`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
