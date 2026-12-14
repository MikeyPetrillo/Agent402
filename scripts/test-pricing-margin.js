// Pricing-margin invariant (audit D6) — for every upstream-cost tool, the
// worst-case upstream spend on a real (max-size) outbound body is STRICTLY
// LESS than the tool's flat price. All computed OFFLINE with the exact same
// functions the runtime margin clamp uses (worstCaseUpstreamCost /
// clampToMargin / embeddingsUpstreamCost are the clamp's own math, imported —
// never re-derived — so this test and production can never disagree).
//
// Also locks two cap-before-spend properties (STT duration cap and the
// images prompt cap throw BEFORE any upstream fetch) and the tool_gone
// telemetry on the retired-converter handlers (a retired convert route must
// fire a PostHog tool_gone event carrying route + replacement, whether the
// request was transparently served 200 or taught with a 410).
//
//   node scripts/test-pricing-margin.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { waitUntil } from "./lib/wait-until.js";

// Route PostHog captures to the in-memory test sink BEFORE anything imports
// posthog.js (the module freezes its mode at import time).
process.env.POSTHOG_TEST_CAPTURE = "1";

const {
  TIERS,
  costFor,
  MARGIN,
  worstCaseUpstreamCost,
  clampToMargin,
  validateRequest,
  AUTO_RANKINGS,
  LLM_GATEWAY_TOOLS,
  validateEmbeddingsRequest,
  embeddingsUpstreamCost,
  EMBEDDINGS_PRICE,
  IMAGES_PRICE,
  IMAGES_MAX_PROMPT_CHARS,
  meteredQuoteUsd,
} = await import("../src/tools/llm-gateway-kit.js");
const { meterMarkup } = await import("../src/gateway-meter.js");

// FEE_SHARE_OPEN names the routes held to the looser bound (section 5d): each
// one's worst case plus a settlement stays under the price itself, checked
// strictly. Declared here because the transcription section below reads it
// too (transcribe and its OpenAI-wire twin are on it).
const FEE_SHARE_OPEN = new Set(["x-user", "x-tweet", "search-lite", "transcribe", "v1-audio-transcriptions"]);
const FEE_SHARE_OPEN_ALLOWED = ["x-user", "x-tweet", "search-lite", "transcribe", "v1-audio-transcriptions"];
const METER_MARKUP = meterMarkup();
const { countTokens } = await import("gpt-tokenizer/model/gpt-4o");
const { assertWithinDurationCap, probeDurationSeconds, STT_TIERS, upstreamUsdPerMinute, __setMeasureForTest } = await import("../src/tools/stt-kit.js");
const { upstreamCosts } = await import("../src/upstream-costs.js");
const { requireUpstreamCosts } = await import("./lib/require-upstream-costs.js");
requireUpstreamCosts("test-pricing-margin");
const { capturePostHogToolGone, _testEventsForTest, _flushPaywallRollupForTest } = await import("../src/posthog.js");

let passed = 0, failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`ok - ${msg}`); }
  else { failed++; console.error(`FAIL - ${msg}`); }
};
const rejects = async (fn, substr, msg) => {
  try { await fn(); ok(false, `${msg} (did not throw)`); }
  catch (e) { ok(String(e.message).includes(substr), `${msg} (got: ${String(e.message).slice(0, 100)})`); }
};

// Worst realistic BPE density: rare CJK packs ~2 tokens/char in both o200k
// and cl100k — the exact failure mode the char caps alone can't price.
const DENSE = "龘龖龍龒龜";
const denseText = (chars) => DENSE.repeat(Math.ceil(chars / DENSE.length)).slice(0, chars);
const TINY_IMG = { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(120)}` } };
// A fat tool schema — tools are NOT char-capped, so they must be priced as input.
const BIG_TOOLS = Array.from({ length: 4 }, (_, i) => ({
  type: "function",
  function: {
    name: `tool_${i}`,
    description: "performs a long and thoroughly described operation. ".repeat(40),
    parameters: {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 20 }, (_, j) => [`param_${j}`, { type: "string", description: "a schema field that must be priced as model input" }])
      ),
    },
  },
}));

// ---------------------------------------------------------------------------
// 1. Chat tiers — worst-case upstream < price for every tier, on every
//    representative model, on adversarial max-size bodies. A 400 from
//    validateRequest is the clamp rejecting an unaffordable input BEFORE any
//    spend — the invariant holds either way, but each tier must also accept
//    at least one full-size body (a tier that rejects everything is dead).
console.log("\n# chat tiers — worst-case upstream vs price (same math as the runtime clamp)");
const repModels = (tier) => tier.prefixes.map((p) => (p.endsWith("/") ? `${p}family-representative` : p));
const table = [];
for (const [slug, tier] of Object.entries(TIERS)) {
  let worst = 0, worstLabel = "", acceptedFull = 0, rejected = 0;
  const variants = (model) => [
    // adversarial: dense CJK at the char cap + 4 images + fat tools + n=4 + max output
    { model, messages: [{ role: "user", content: [{ type: "text", text: denseText(tier.maxInputChars) }, TINY_IMG, TINY_IMG, TINY_IMG, TINY_IMG] }], max_tokens: 999999, n: 4, tools: BIG_TOOLS, images: 4 },
    // plain full-size English body at the caps
    { model, messages: [{ role: "user", content: "the quick brown fox. ".repeat(Math.floor(tier.maxInputChars / 21)) }], max_tokens: 999999, images: 0 },
    // the priority service tier (pro/premium, 2026-09-18): the same full-size
    // body priced at PRIORITY_PRICE_FACTOR - the clamp must still land under
    // the price, or refuse pre-spend. Other tiers refuse the knob (a 400).
    ...(tier.priority === true ? [{ model, messages: [{ role: "user", content: "the quick brown fox. ".repeat(Math.floor(tier.maxInputChars / 21)) }], max_tokens: 999999, images: 0, service_tier: "priority" }] : []),
  ];
  const models = [...repModels(tier)];
  if (tier.router === true) models.push(undefined); // routed request (server picks the model)
  for (const model of models) {
    for (const body of variants(model ?? "unused")) {
      const { images, ...input } = body;
      if (model === undefined) delete input.model;
      let v;
      try { v = validateRequest(input, slug); }
      catch (e) { if (e.statusCode !== 400) throw e; rejected++; continue; } // clamp refused pre-spend — invariant upheld
      const wc = worstCaseUpstreamCost(v, tier, images);
      if (tier.metered) {
        // Metered: no flat price to stay under. The invariant is that the per-request
        // QUOTE covers the worst case with the markup on top (an over-cap body never
        // reaches here: validateRequest refused it pre-spend).
        const q = meteredQuoteUsd(v);
        ok(!q.invalid && q.usd >= wc.totalUsd * METER_MARKUP - 1e-9, `${slug} ${v.model} quote covers worst-case x METER_MARKUP`);
      } else {
        ok(wc.totalUsd < tier.price, `${slug} ${v.model} worst-case < price $${tier.price}`);
      }
      if (wc.totalUsd > worst) { worst = wc.totalUsd; worstLabel = v.model; }
      if (!body.n) acceptedFull++;
    }
  }
  ok(acceptedFull > 0, `${slug} accepts at least one full-size body (${acceptedFull} accepted, ${rejected} clamp-rejected pre-spend)`);
  table.push({ tier: slug, price: tier.price, worst, model: worstLabel });
}

// ---------------------------------------------------------------------------
// 1b. Metered input past the 200k floor: a model whose live context window is
//     large takes up to the 1 MB body bound (maxInputCharsFor). At that size
//     the quote must still cover the worst case x the markup (long-context
//     rows included), or the body is refused pre-spend at the per-call cap.
console.log("\n# metered tier at the raised input cap (large context windows)");
{
  const { _setModelCatalogForTest } = await import("../src/model-catalog.js");
  const { maxInputCharsFor, METERED_MAX_INPUT_CHARS_CEILING, canonicalModel } = await import("../src/tools/llm-gateway-kit.js");
  const tier = TIERS["v1-chat-metered"];
  const models = [...new Set(repModels(tier).filter((m) => !m.endsWith("family-representative")).map((m) => canonicalModel(m)))];
  const ids = [...models]; for (let i = 0; i < 120; i++) ids.push(`filler/m-${i}`);
  _setModelCatalogForTest(ids, Date.now(), Object.fromEntries(models.map((m) => [m, 2_000_000])));
  let quoted = 0, refusedCap = 0;
  for (const model of models) {
    const cap = maxInputCharsFor("v1-chat-metered", model);
    ok(cap === METERED_MAX_INPUT_CHARS_CEILING, `${model} takes the ceiling with a large window (${cap})`);
    for (const content of [denseText(cap), "the quick brown fox. ".repeat(Math.ceil(cap / 21)).slice(0, cap)]) {
      let v;
      try { v = validateRequest({ model, messages: [{ role: "user", content }], max_tokens: 999999 }, "v1-chat-metered"); }
      catch (e) { if (e.statusCode !== 400 || !/per-call cap/.test(e.message)) throw e; refusedCap++; continue; }
      const wc = worstCaseUpstreamCost(v, tier, 0);
      const q = meteredQuoteUsd({ model, messages: [{ role: "user", content }], max_tokens: 999999 });
      ok(!q.invalid && !q.overCap && q.usd >= wc.totalUsd * METER_MARKUP - 1e-9, `metered ${model} at ${content.length} chars: quote covers worst-case x METER_MARKUP`);
      quoted++;
    }
    let over = null;
    try { validateRequest({ model, messages: [{ role: "user", content: "x".repeat(cap + 1) }], max_tokens: 5 }, "v1-chat-metered", { clamp: false }); } catch (e) { over = e; }
    ok(over?.statusCode === 400 && over?.maxInputChars === cap, `${model}: one char past its cap is refused with the cap named`);
  }
  ok(quoted > 0, `some full-ceiling bodies quote under the per-call cap (${quoted} quoted, ${refusedCap} refused at the cap pre-spend)`);
  _setModelCatalogForTest(null);
}

// ---------------------------------------------------------------------------
// 2. Failover chain — the margin must hold on EVERY link, not just the
//    requested model. Pre-fix, the clamp ran once against the requested
//    model's cost, so a cheap-model clamp (a no-op) rode unchanged to a
//    pricier fallback and inverted the margin. Documented, then locked.
console.log("\n# failover chain — every candidate model re-clamped at its own cost");
{
  const nano = TIERS["v1-chat-nano"];
  // The inversion the re-clamp closes: gpt-4.1-nano clamp is a no-op at
  // n=4 × 768 out; that body priced at deepseek's bound busts the price.
  // The fallback under test: the first nano fallback whose unclamped body
  // would bill over the price; every link before it fails.
  const unclampedOf = (model) => ({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 768, n: 4 });
  const PRICEY = nano.fallbacks.find((m) => worstCaseUpstreamCost(unclampedOf(m), nano, 0).totalUsd > nano.price) || nano.fallbacks[0];
  const preFix = worstCaseUpstreamCost(unclampedOf(PRICEY), nano, 0);
  ok(preFix.totalUsd > nano.price, `documented: UNclamped fallback body would bill over the $${nano.price} price (why the re-clamp exists)`);

  // Behavioral: primary 502s, the fallback outbound body must be re-clamped.
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const outbounds = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    outbounds.push(body);
    if (body.model !== PRICEY) return { ok: false, status: 502, text: async () => "provider down" };
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "gen-m", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }) };
  };
  const nanoTool = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano");
  const res = await nanoTool.handler({ model: "mistralai/ministral-8b-2512", messages: [{ role: "user", content: "hi" }], max_tokens: 768, n: 4 });
  ok(res.model === PRICEY, `failover still serves the buyer (served ${res.model})`);
  ok(outbounds[0].model === "mistralai/ministral-8b-2512" && outbounds[0].max_tokens === 768, "primary model keeps its own clamp (768 out — no behavior change)");
  const fb = outbounds.find((b) => b.model === PRICEY);
  ok(fb && fb.max_tokens < 768, "fallback outbound is re-clamped at its own cost (max_tokens below 768)");
  const fbWc = worstCaseUpstreamCost(fb, nano, 0);
  ok(fbWc.totalUsd < nano.price, `re-clamped fallback worst-case < price $${nano.price}`);
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;

  // Exhaustive: every fallback / auto-ranking model on every tier, at the
  // tier's full output cap with n=4, re-clamps to under the price.
  for (const [slug, tier] of Object.entries(TIERS)) {
    const chainModels = new Set([
      ...(tier.fallbacks || []),
      ...(tier.router === true ? Object.values(AUTO_RANKINGS).flatMap((byCat) => Object.values(byCat).flat()) : []),
    ]);
    for (const model of chainModels) {
      const attempt = { model, messages: [{ role: "user", content: "hi" }], max_tokens: tier.maxTokens, n: 4 };
      try { clampToMargin(attempt, tier, 0); }
      catch (e) { if (e.statusCode !== 400) throw e; ok(true, `${slug} chain ${model}: clamp-rejected pre-spend`); continue; }
      const wc = worstCaseUpstreamCost(attempt, tier, 0);
      if (!tier.metered) ok(wc.totalUsd < tier.price, `${slug} chain ${model} re-clamped worst-case < price $${tier.price}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 3. /v1/embeddings — the char cap alone couldn't bound the bill (dense CJK
//    ≈ 2 cl100k tokens/char → 16k chars ≈ 32k tokens, over the price on
//    3-large). The token clamp must refuse that BEFORE any spend.
console.log("\n# /v1/embeddings — token-density margin clamp");
{
  // 64-item batches keep each item under OpenAI's 8,191-token/item limit, so
  // the upstream would ACCEPT (and bill) the dense batch — the clamp is ours.
  const denseBatch = Array.from({ length: 8 }, () => denseText(2000)); // 16k chars ≈ 32k tokens
  const preFix = embeddingsUpstreamCost({ model: "text-embedding-3-large", input: denseBatch });
  ok(preFix.totalUsd > EMBEDDINGS_PRICE, `documented: dense 16k-char batch would bill over the $${EMBEDDINGS_PRICE} price on 3-large (${preFix.tokens} tokens)`);
  await rejects(() => validateEmbeddingsRequest({ model: "text-embedding-3-large", input: denseBatch }), "token-dense", "3-large refuses the token-dense batch pre-spend");
  await rejects(() => validateEmbeddingsRequest({ model: "text-embedding-ada-002", input: denseBatch }), "token-dense", "ada-002 refuses the token-dense batch pre-spend");
  const small = validateEmbeddingsRequest({ model: "text-embedding-3-small", input: denseBatch });
  const smallWc = embeddingsUpstreamCost(small);
  ok(smallWc.totalUsd < EMBEDDINGS_PRICE, `3-small serves the dense batch under $${EMBEDDINGS_PRICE}`);
  for (const model of ["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002"]) {
    const v = validateEmbeddingsRequest({ model, input: "the quick brown fox. ".repeat(761) }); // ~16k chars of English
    const wc = embeddingsUpstreamCost(v);
    ok(wc.totalUsd < EMBEDDINGS_PRICE, `${model} full-size English body bills under $${EMBEDDINGS_PRICE}`);
  }
  // The clamp's own ceiling is the margin bound: accepted worst ≤ MARGIN x price.
  table.push({ tier: "v1-embeddings", price: EMBEDDINGS_PRICE, worst: EMBEDDINGS_PRICE * MARGIN, model: "any (clamp ceiling)" });
  // /v1/rerank: caps keep every call at ONE Cohere search unit (live
  // 2026-08-19) - the bound is structural, so the row is the measured unit price.
  {
    const { RERANK_PRICE, validateRerankRequest } = await import("../src/tools/llm-gateway-kit.js");
    const RERANK_UNIT_USD = upstreamCosts().fees.rerankPerUnit;
    ok(Number.isFinite(RERANK_UNIT_USD) && RERANK_UNIT_USD <= RERANK_PRICE * MARGIN, `rerank: one search unit within the margin bound of $${RERANK_PRICE}`);
    const maxed = validateRerankRequest({ query: "q".repeat(500), documents: Array.from({ length: 25 }, () => "x".repeat(1600)) });
    ok(maxed.documents.length <= 100 && maxed.documents.every((d) => d.length <= 1600), "rerank: the largest accepted body is still one Cohere search unit (<=100 docs, short docs)");
    table.push({ tier: "v1-rerank", price: RERANK_PRICE, worst: RERANK_UNIT_USD, model: "cohere/rerank-v3.5 (1 search unit)" });
  }

  // Cap-before-spend: the handler must throw with ZERO upstream fetches.
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; throw new Error("unexpected upstream fetch"); };
  const embTool = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-embeddings");
  await rejects(() => embTool.handler({ model: "text-embedding-3-large", input: denseBatch }), "token-dense", "embeddings handler rejects over-budget input");
  ok(fetches === 0, "…and made zero upstream fetches doing it");
  globalThis.fetch = realFetch;
}

// ---------------------------------------------------------------------------
// 4. /v1/images/generations - served by flat per-image links on OpenRouter's
//    Image API (IMAGE_TIERS["v1-images"]), each pinned to one provider with a
//    fixed bound and a live-listing re-check. Every link's bound must sit
//    within MARGIN x the route price, like the fast/pro image tiers.
console.log("\n# /v1/images/generations - per-link bounds");
{
  const { IMAGE_TIERS, withinMargin, linkBounds, tierLinks } = await import("../src/tools/llm-images-fast-kit.js");
  const tier = IMAGE_TIERS["v1-images"];
  ok(tier && tier.price === IMAGES_PRICE && tier.chain.length >= 1, `images route price comes from the gateway constant ($${IMAGES_PRICE})`);
  // tierLinks: the chain, and a row-gated link once the table holds its row.
  for (const link of tierLinks(tier)) {
    const b = linkBounds(link);
    ok(b && withinMargin(IMAGES_PRICE, b.worstCaseUsd) && b.listedMaxUsd > 0 && link.provider, `images link ${link.model}: bound within ${MARGIN} x $${IMAGES_PRICE}, provider-pinned, live price re-checked`);
  }
  const worst = maxOf(tierLinks(tier).map((l) => linkBounds(l)?.worstCaseUsd ?? Infinity));
  table.push({ tier: "v1-images", price: IMAGES_PRICE, worst, model: tier.chain[0].model });

  // Cap-before-spend: over-cap prompt throws with zero fetches.
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; throw new Error("unexpected upstream fetch"); };
  const imgTool = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-images");
  await rejects(() => imgTool.handler({ prompt: "x".repeat(IMAGES_MAX_PROMPT_CHARS + 1) }), "Prompt too long", "images handler rejects an over-cap prompt");
  ok(fetches === 0, "…and made zero upstream fetches doing it");
  globalThis.fetch = realFetch;
}

// ---------------------------------------------------------------------------
// 4b. GPT Image tiers (src/tools/image-gen-kit.js) - billed per token from the
//     model's OWN row in the private table (openai.<model>): text input at its
//     prompt rate, image output at its completion rate. Size, quality, n=1 and
//     the planning level are locked per tier; outputTokenBound is the tier's
//     measured output (a render above it is logged, never refused). Asserted:
//     the bound on the row within MARGIN x the tier price, and the prompt cap
//     (counted at English density) plus the bound within the price.
console.log("\n# GPT Image tiers - the model's row x the tier's output bound");
// Owner exceptions to the MARGIN rule on an image tier's bound, one entry per
// reviewed tier. An excepted tier is still held to its price: the row x the
// bound, and the prompt cap plus the bound, never pass it. The output prints
// one fixed line naming the exception, never a verdict or a figure.
const IMAGE_BOUND_OWNER_EXCEPTIONS = new Map([
  ["image-gen", { decided: "2026-11-13", reason: "owner 2026-11-13: entry price kept" }],
]);
ok(IMAGE_BOUND_OWNER_EXCEPTIONS.size === 1 && IMAGE_BOUND_OWNER_EXCEPTIONS.has("image-gen"), "the image bound exception names exactly one tier, image-gen");
{
  const { TIERS: IMAGE_GEN_TIERS, IMAGE_GEN_TOOLS } = await import("../src/tools/image-gen-kit.js");
  for (const [slug, t] of Object.entries(IMAGE_GEN_TIERS)) {
    const price = Number(String(IMAGE_GEN_TOOLS.find((x) => x.slug === slug)?.price).replace("$", ""));
    const row = upstreamCosts().openai?.[t.model];
    if (!row) {
      ok(!(process.env.CI && process.env.UPSTREAM_COSTS_OPTIONAL !== "1"), `${slug}: the private table has no openai row for ${t.model} (required under CI)`);
      continue;
    }
    const outUsd = (t.outputTokenBound * row.completion) / 1e6;
    const promptTokens = countTokens("the quick brown fox. ".repeat(Math.floor(t.maxPromptChars / 21)));
    const worst = outUsd + (promptTokens * row.prompt) / 1e6;
    ok(Number.isFinite(price) && price > 0 && Number.isFinite(worst) && outUsd > 0 && t.outputTokenBound > 0, `${slug}: a price, a bound and a priced row for ${t.model}`);
    const imgException = IMAGE_BOUND_OWNER_EXCEPTIONS.get(slug);
    if (imgException) {
      console.log(`ok - ${slug}: owner exception applies (${imgException.decided})`);
      // An exception the bound no longer needs is removed, not kept: this
      // fails once the bound fits MARGIN. The line names the slug and date only.
      ok(outUsd > MARGIN * price * (1 + 1e-9), `${slug}: owner exception still current (${imgException.decided})`);
    } else {
      ok(outUsd <= MARGIN * price * (1 + 1e-9), `${slug}: ${t.outputTokenBound} output tokens on ${t.model}'s row are within ${MARGIN} x the tier price`);
    }
    ok(outUsd <= price, `${slug}: ${t.outputTokenBound} output tokens on ${t.model}'s row are within the tier price`);
    ok(worst <= price, `${slug}: the prompt cap plus the output bound on ${t.model}'s row is within the tier price`);
    table.push({ tier: slug, price, worst, model: t.model });
  }
}

// ---------------------------------------------------------------------------
// 5. STT — the duration cap is enforced from a LOCAL header probe before the
//    file ever reaches OpenAI (upstream bills per audio minute). Over-cap and
//    unreadable audio must throw with zero fetches.
console.log("\n# STT — cap-before-spend (local duration probe)");
{
  const wav = (sec, rate = 8000) => {
    const n = Math.round(sec * rate);
    const b = Buffer.alloc(44 + n);
    b.write("RIFF", 0); b.writeUInt32LE(36 + n, 4); b.write("WAVE", 8);
    b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
    b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34);
    b.write("data", 36); b.writeUInt32LE(n, 40);
    return b;
  };
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; throw new Error("unexpected upstream fetch"); };
  // Caps and rates are READ from the kit (STT_TIERS / upstreamUsdPerMinute),
  // never retyped here: this block once carried a stale cap and rate for the standard
  // tier after the kit had moved to gpt-transcribe at 4 min (2026-09-18), and a
  // hand copy of the truth is how a margin guard goes stale in the safe-looking
  // direction. The over-cap probe is the cap plus 20 s; the in-cap probe is 40 s under it.
  const capS = (slug) => STT_TIERS[slug].maxMinutes * 60;
  await rejects(() => assertWithinDurationCap(wav(capS("transcribe") + 20), "audio.wav", "transcribe"), `up to ${STT_TIERS.transcribe.maxMinutes} minutes`, `transcribe rejects audio 20 s past its ${STT_TIERS.transcribe.maxMinutes}-min cap`);
  await rejects(() => assertWithinDurationCap(wav(capS("transcribe-pro") + 20), "audio.wav", "transcribe-pro"), `up to ${STT_TIERS["transcribe-pro"].maxMinutes} minutes`, `transcribe-pro rejects audio 20 s past its ${STT_TIERS["transcribe-pro"].maxMinutes}-min cap`);
  // Deterministic non-audio payload: random bytes occasionally form a
  // valid-looking frame header that music-metadata parses (flaky "did not
  // throw" in CI); a fixed ASCII blob is never a readable container.
  await rejects(() => assertWithinDurationCap(Buffer.from("not-a-media-container ".repeat(200)), "audio.mp3", "transcribe"), "Could not read", "unreadable container rejected (would be an unbounded bill)");
  const inCap = capS("transcribe") - 40;
  // The decode measurement reads the WAV's own length (this lane has no ffmpeg).
  __setMeasureForTest(async (b) => ({ seconds: (b.length - 44) / 8000 }));
  const dur = await assertWithinDurationCap(wav(inCap), "audio.wav", "transcribe");
  __setMeasureForTest(null);
  ok(Math.abs(dur - inCap) < 2, `in-cap audio passes the probe (duration ${dur.toFixed(1)}s)`);
  ok((await probeDurationSeconds(wav(60), "audio.wav")) > 58, "probeDurationSeconds reads the header locally");
  ok(fetches === 0, "duration cap enforced with ZERO upstream fetches");
  globalThis.fetch = realFetch;

  // Margin rows from the enforced caps x OpenAI's published per-minute rate for
  // the model each tier actually sends (both gpt-transcribe since 2026-09-18).
  for (const [tier, t] of Object.entries(STT_TIERS)) {
    const rate = upstreamUsdPerMinute(t.model);
    ok(Number.isFinite(rate), `${tier}: per-minute rate known for ${t.model}`);
    const r = { tier, price: t.priceUsd, worst: t.maxMinutes * rate };
    // A tier in the open set (owner decision 2026-12-08) is held under its
    // price, a settlement included; every other tier to the margin bound.
    if (FEE_SHARE_OPEN.has(tier)) ok(r.worst + upstreamCosts().fees.settlementPerCall < r.price, `${r.tier} worst-case plus a settlement under the list price (open set)`);
    else ok(r.worst <= MARGIN * r.price + 1e-12, `${r.tier} worst-case within the margin bound of $${r.price}`);
    table.push({ ...r, model: `openai ${t.model} (per-minute)` });
  }
}

// ---------------------------------------------------------------------------
// 5a. The named speech and transcription models (src/speech-additions.js):
//     each is held to its own cap where it declares one, else the route's,
//     and that cap times its private row must sit inside the margin bound of
//     the route's price. A model that declares a cap is one meant to be
//     served at it, so a declared cap past the bound fails here; a model with
//     no cap of its own that does not fit is simply not served (checked as
//     not admitted). Only PASS/FAIL is printed: the rows are private.
console.log("\n# Named audio models: each one's cap vs the route's price");
{
  const A = await import("../src/speech-additions.js");
  const G = await import("../src/tools/llm-gateway-kit.js");
  const S = await import("../src/tools/stt-kit.js");
  const speechPrice = Number(LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-audio-speech").price.replace("$", ""));
  const costs = upstreamCosts();
  for (const m of A.SPEECH_ADDITIONS) {
    const cap = A.speechMaxCharsFor(m, G.SPEECH_MAX_CHARS);
    const fits = A.withinMargin(cap, costs.speech?.[m.id], speechPrice);
    if (m.maxChars) ok(fits, `${m.id}: its own cap of ${cap} chars stays within the margin bound of /v1/audio/speech`);
    const admitted = A.admittedSpeechAdditions({ priceUsd: speechPrice, maxChars: G.SPEECH_MAX_CHARS, env: { NAMED_AUDIO_MODELS: "all" } }).some((x) => x.id === m.id);
    ok(admitted === fits, `${m.id}: admitted on /v1/audio/speech exactly when its cap (${cap} chars) fits the bound`);
  }
  for (const m of A.STT_ADDITIONS) {
    for (const [tier, t] of Object.entries(S.STT_TIERS)) {
      const cap = A.sttMaxMinutesFor(m, tier, t.maxMinutes);
      const fits = A.withinMargin(cap, costs.sttPerMinute?.[m.id], t.priceUsd);
      if (m.maxMinutes) ok(fits, `${m.id}: its own cap of ${cap} minutes on ${tier} stays within the margin bound`);
      const admitted = A.admittedSttAdditions({ priceUsd: t.priceUsd, maxMinutes: t.maxMinutes, tierSlug: tier, env: { NAMED_AUDIO_MODELS: "all" } }).some((x) => x.id === m.id);
      ok(admitted === fits, `${m.id} on ${tier}: admitted exactly when its cap (${cap} minutes) fits the bound`);
    }
  }
}

// ---------------------------------------------------------------------------
// 5b. onchain-sql: the query service meters every query, and one call may
//     send SQL_QUERY_BUDGET of them (the buyer's query, then the row-size
//     measure and the filtered run or one small re-run). That many at the
//     table's rate, plus one facilitator settlement (fees.settlementPerCall),
//     must sit within SQL_WORST_CASE_BOUND x the price. The
//     onchain-analyst pack runs the tool once and its price follows the
//     tool's through the pack rule, so its bundle price is held to the same
//     bound. Figures stay in the process: the rate is private, and only
//     PASS/FAIL/SKIP is printed.
console.log("\n# onchain-sql: the call's query budget vs price");
// Owner decision (2026-11-07): onchain-sql is the one tool held to its own
// worst-case bound instead of the shared MARGIN. Its worst case (every query
// of SQL_QUERY_BUDGET spent, plus a settlement) must keep at least 13% of the
// list price: cost <= 0.87 x price. Queries 2 and 3 run only for the 64 KB
// row-size recovery, so a typical call sends one query and sits far inside
// MARGIN. Every other tool keeps MARGIN.
const SQL_WORST_CASE_BOUND = 0.87;
{
  const { CDP_TOOLS, SQL_QUERY_BUDGET, SQL_WINDOW_MAX_QUERIES } = await import("../src/tools/cdp-kit.js");
  const { PACK_PRICES, SKILL_PACKS } = await import("../src/skills.js");
  const { vendorRate } = await import("../src/upstream-costs.js");
  const rate = vendorRate("cdp", "sqlQuery");
  if (rate == null) {
    if (process.env.CI && process.env.UPSTREAM_COSTS_OPTIONAL !== "1") ok(false, "onchain-sql: the private table has no vendor.cdp.sqlQuery rate (required under CI)");
    else console.log("SKIP - onchain-sql margin: the private table has no vendor.cdp.sqlQuery rate yet");
  } else {
    // The settlement fee is a REQUIRED row (fees.settlementPerCall); a table
    // without it fails here under CI rather than pricing the settle as free.
    const settle = upstreamCosts().fees.settlementPerCall;
    if (!Number.isFinite(settle)) ok(!(process.env.CI && process.env.UPSTREAM_COSTS_OPTIONAL !== "1"), "onchain-sql: the private table has no fees.settlementPerCall (required under CI)");
    const priceOf = (s) => Number(String(CDP_TOOLS.find((t) => t.slug === s)?.price ?? "").replace(/[^0-9.]/g, ""));
    const cost = SQL_QUERY_BUDGET * rate + (Number.isFinite(settle) ? settle : 0);
    const sqlPrice = priceOf("onchain-sql");
    ok(SQL_QUERY_BUDGET >= 3 && Number.isFinite(sqlPrice) && sqlPrice > 0, `onchain-sql: a list price and a query budget of ${SQL_QUERY_BUDGET} to price against`);
    ok(cost <= SQL_WORST_CASE_BOUND * sqlPrice + 1e-12, `onchain-sql: ${SQL_QUERY_BUDGET} queries at the table rate plus a settlement keep at least 13% of the list price: ${cost <= SQL_WORST_CASE_BOUND * sqlPrice + 1e-12 ? "PASS" : "FAIL"}`);
    table.push({ tier: "onchain-sql", price: sqlPrice, worst: cost, model: `${SQL_QUERY_BUDGET} queries (query service)` });
    // A call read one day at a time sends at most SQL_WINDOW_MAX_QUERIES
    // queries in all (the whole-range send and its days), held to the same bound.
    const windowed = SQL_WINDOW_MAX_QUERIES * rate + (Number.isFinite(settle) ? settle : 0);
    ok(Number.isInteger(SQL_WINDOW_MAX_QUERIES) && SQL_WINDOW_MAX_QUERIES >= 2, `onchain-sql: a windowed call has a whole number of queries, room for at least one day (${SQL_WINDOW_MAX_QUERIES})`);
    ok(windowed <= SQL_WORST_CASE_BOUND * sqlPrice + 1e-12, `onchain-sql: a day-windowed call's ${SQL_WINDOW_MAX_QUERIES} queries at the table rate plus a settlement keep at least 13% of the list price: ${windowed <= SQL_WORST_CASE_BOUND * sqlPrice + 1e-12 ? "PASS" : "FAIL"}`);
    table.push({ tier: "onchain-sql (day windows)", price: sqlPrice, worst: windowed, model: `${SQL_WINDOW_MAX_QUERIES} queries (whole range and its days)` });
    // The only other route that sends a buyer's query to the query service is
    // the onchain-analyst pack (skill-runner.js runs onchain-sql once); the
    // schema step reads the schema endpoint, which is not a query.
    const packs = SKILL_PACKS.filter((p) => (p.toolSlugs || []).includes("onchain-sql"));
    ok(packs.length === 1 && packs[0].slug === "onchain-analyst", `one skill pack runs onchain-sql (${packs.map((p) => p.slug).join(", ") || "none"})`);
    for (const p of packs) {
      const packPrice = Number(PACK_PRICES[p.slug]);
      ok(cost <= SQL_WORST_CASE_BOUND * packPrice + 1e-12, `${p.slug} pack: ${SQL_QUERY_BUDGET} queries plus a settlement keep at least 13% of its bundle price: ${cost <= SQL_WORST_CASE_BOUND * packPrice + 1e-12 ? "PASS" : "FAIL"}`);
      table.push({ tier: p.slug, price: packPrice, worst: cost, model: `${SQL_QUERY_BUDGET} queries (one onchain-sql step)` });
    }
    // onchain-sql-lean sends one query at most (no recovery, no retry, no day
    // windows) and is held to the shared MARGIN, and to the meter markup over
    // its worst case, like any other route.
    if (Number.isFinite(settle)) {
      const leanPrice = priceOf("onchain-sql-lean");
      const leanCost = rate + settle;
      const markup = meterMarkup();
      ok(Number.isFinite(leanPrice) && leanPrice > 0 && leanPrice < sqlPrice, "onchain-sql-lean: a list price under onchain-sql's");
      const inShare = leanCost <= MARGIN * leanPrice + 1e-12;
      ok(inShare, `onchain-sql-lean: one query plus a settlement within the margin share of the list price: ${inShare ? "PASS" : "FAIL"}`);
      const marked = markup == null || leanCost * markup <= leanPrice + 1e-12;
      ok(marked, `onchain-sql-lean: one query plus a settlement at the meter markup within the list price: ${marked ? "PASS" : "FAIL"}`);
      table.push({ tier: "onchain-sql-lean", price: leanPrice, worst: leanCost, model: "1 query (query service)" });
      // onchain-sql-lean-v2 sends the buyer's query once plus at most
      // SQL_LEAN_V2_TYPE_READS type reads, held to the same share and markup.
      const { SQL_LEAN_V2_TYPE_READS } = await import("../src/tools/cdp-kit.js");
      const lean2Price = priceOf("onchain-sql-lean-v2");
      const lean2Sends = 1 + SQL_LEAN_V2_TYPE_READS;
      const lean2Cost = lean2Sends * rate + settle;
      ok(Number.isInteger(SQL_LEAN_V2_TYPE_READS) && SQL_LEAN_V2_TYPE_READS >= 0 && Number.isFinite(lean2Price) && lean2Price > 0 && lean2Price <= priceOf("onchain-sql-v2"), "onchain-sql-lean-v2: a whole number of type reads and a list price at most onchain-sql-v2's");
      const lean2InShare = lean2Cost <= MARGIN * lean2Price + 1e-12;
      ok(lean2InShare, `onchain-sql-lean-v2: ${lean2Sends} queries plus a settlement within the margin share of the list price: ${lean2InShare ? "PASS" : "FAIL"}`);
      const lean2Marked = markup == null || lean2Cost * markup <= lean2Price + 1e-12;
      ok(lean2Marked, `onchain-sql-lean-v2: ${lean2Sends} queries plus a settlement at the meter markup within the list price: ${lean2Marked ? "PASS" : "FAIL"}`);
      table.push({ tier: "onchain-sql-lean-v2", price: lean2Price, worst: lean2Cost, model: `${lean2Sends} queries (query service)` });
    }
  }
}

// ---------------------------------------------------------------------------
// 5c. X data tools: X bills per object returned, the objects under
//     `includes` from an expansion among them (X notice, 2026-11-05). Each
//     tool's worst case for each body shape that changes what it reads (every
//     read its handler sends, at its largest page, one expanded author per
//     post) comes from the kit's own estimator (xToolWorstCases) and must sit
//     within the MARGIN bound of the tool's fixed price. Every X tool stays
//     fixed-price, and none is excepted: x-search-recent's author expansion
//     (an owner exception from 2026-11-12) was dropped on 2026-12-02 so its
//     reads fit its price. Figures stay in the process: only PASS/FAIL prints.
console.log("\n# X data tools: worst-case reads, expansions included, vs price");
{
  // This file is run in public CI logs: no print in it may carry a cost
  // verdict (outside, above or below a price, a margin figure).
  const own = (await import("node:fs")).readFileSync(new URL(import.meta.url), "utf8");
  const prints = own.split("\n").filter((l) => /console\.(log|info|warn|error)\(/.test(l));
  const leaky = prints.filter((l) => /outside the margin|above the list|below (the )?(list|cost)|absorb|\bloses?\b/i.test(l));
  ok(leaky.length === 0, `no print in this file states a cost verdict${leaky.length ? ": " + leaky.map((l) => l.trim().slice(0, 80)).join(" | ") : ""}`);
  const { X_DATA_TOOLS, xToolWorstCases } = await import("../src/tools/x-data-kit.js");
  if (["postRead", "userRead"].some((k) => upstreamCosts().vendor?.x?.[k] == null)) {
    if (process.env.CI && process.env.UPSTREAM_COSTS_OPTIONAL !== "1") ok(false, "x data: the private table has no vendor.x rates (required under CI)");
    else console.log("SKIP - x data margin: the private table has no vendor.x rates");
  } else {
    for (const t of X_DATA_TOOLS) {
      const price = Number(String(t.price).replace(/[^0-9.]/g, ""));
      // A fixed list price, but for x-search-recent's authors option, quoted per body.
      ok(Number.isFinite(price) && price > 0 && (t.slug === "x-search-recent" ? typeof t.quote === "function" : t.quote === undefined) && t.tierQuote === undefined, `${t.slug}: a fixed list price${t.slug === "x-search-recent" ? ", the authors option quoted per body" : ""}`);
      const cases = xToolWorstCases(t.slug);
      ok(cases.length >= 1, `${t.slug}: at least one worst-case body`);
      for (const c of cases) {
        const casePrice = t.quote ? t.quote(c.body) : price;
        const within = Number.isFinite(c.usd) && c.usd <= MARGIN * casePrice + 1e-12;
        ok(within, `${t.slug} ${JSON.stringify(c.body)}: worst-case reads, expansions included, within the margin bound of the list price: ${within ? "PASS" : "FAIL"}`);
        table.push({ tier: t.slug, price: casePrice, worst: c.usd, model: `X reads ${JSON.stringify(c.body)}` });
      }
    }
    // The reply watch's full-archive search is priced as post reads per item, like the recent search.
    const { estimateXReadUsd } = await import("../src/tools/x-data-kit.js");
    ok(estimateXReadUsd("/tweets/search/all", { max_results: 100 }) === estimateXReadUsd("/tweets/search/recent", { max_results: 100 }) && estimateXReadUsd("/tweets/search/all", { max_results: 100 }) > estimateXReadUsd("/tweets/search/all", { max_results: 10 }), "x data: a full-archive search is priced per post it may return, as the recent search is");
  }
}

// ---------------------------------------------------------------------------
// 5d. The floor rule: a repriced route is pinned to the lowest tenth of a
//     cent at or above its worst case at its caps plus one settlement,
//     divided by MARGIN.
//     A route's floor is the lowest tenth of a cent at or above (its
//     worst-case upstream cost at its own caps plus one facilitator
//     settlement) / MARGIN, the share the clamp and the duration caps hold.
//     Every route of the reprice set keeps worst case plus a settlement within
//     MARGIN x its price. A route repriced to the rule is pinned EQUAL to its
//     floor: a rate rise fails here instead of selling under cost, and a rate
//     cut fails here so the price follows it down. Figures stay in the
//     process: only the route and PASS/FAIL print.
//
//     FEE_SHARE_OPEN (declared at the top) names the routes held under their
//     floor: each one's worst case plus a settlement sits past MARGIN x the
//     price and stays under the price itself. The set is frozen to its owner
//     decisions; a route leaves it by meeting the share.
//
//     answer is held at its price, not derived: the upstream bills the search
//     context it adds as input tokens, with no documented maximum and no
//     request option that caps it in single-search mode. The terms we bound
//     (the request, our input, the output cap) plus a settlement must fit the
//     share; the price may not move until the context term is bounded.
const ANSWER_HELD_PRICE = 0.08;
console.log("\n# cost floor rule: worst case plus a settlement, within the margin share");
{
  ok(FEE_SHARE_OPEN.size <= FEE_SHARE_OPEN_ALLOWED.length && [...FEE_SHARE_OPEN].every((s) => FEE_SHARE_OPEN_ALLOWED.includes(s)), `cost floor: the frozen exception set never grows past ${FEE_SHARE_OPEN_ALLOWED.join(", ")} (owner decisions)`);
  const fee = upstreamCosts().fees.settlementPerCall;
  ok(Number.isFinite(fee) && fee > 0, "cost floor: the private table holds the settlement fee");
  const priceOf = (t) => Number(String(t?.price ?? "").replace(/[^0-9.]/g, ""));
  const floorOf = (worst, share) => Math.ceil(((worst + fee) / share) * 1000 - 1e-9) / 1000;
  const same = (a, b) => Math.abs(a - b) < 1e-9;
  const verdict = (c) => (c ? "PASS" : "FAIL");
  const fits = (slug, worst, price, share = MARGIN) => {
    const inShare = Number.isFinite(worst) && worst + fee <= share * price + 1e-12;
    if (FEE_SHARE_OPEN.has(slug)) {
      ok(!inShare, `${slug}: still in the open set (it leaves the set once it meets the share)`);
      ok(worst + fee < price, `${slug}: worst case plus a settlement under the list price: ${verdict(worst + fee < price)}`);
    } else ok(inShare, `${slug}: worst case plus a settlement within the margin share of the list price: ${verdict(inShare)}`);
  };
  const pinned = (slug, price, worst, share = MARGIN) => {
    const floor = floorOf(worst, share);
    ok(same(price, floor), `${slug}: priced at its cost floor: ${verdict(same(price, floor))}`);
    fits(slug, worst, price, share);
  };

  // X data tools: the kit's own worst cases, expansions billed.
  const { X_DATA_TOOLS, xToolWorstCases } = await import("../src/tools/x-data-kit.js");
  const xWorst = (slug) => maxOf(xToolWorstCases(slug).map((c) => c.usd));
  const xTool = (slug) => X_DATA_TOOLS.find((t) => t.slug === slug);
  for (const slug of ["x-user-tweets", "x-users-lookup"]) pinned(slug, priceOf(xTool(slug)), xWorst(slug));
  for (const slug of ["x-user", "x-tweet"]) fits(slug, xWorst(slug), priceOf(xTool(slug)));
  // x-search-recent: the list price covers the body without authors; authors
  // true is quoted at X_SEARCH_AUTHORS_USD, pinned to its cost floor (owner
  // decision 2026-12-08: author names on request, priced to cover).
  {
    const { X_SEARCH_AUTHORS_USD } = await import("../src/tools/x-data-kit.js");
    const [plain, named] = xToolWorstCases("x-search-recent");
    ok(plain.body.authors === undefined && named.body.authors === true, "x-search-recent: a worst case with and without authors");
    fits("x-search-recent", plain.usd, priceOf(xTool("x-search-recent")));
    pinned("x-search-recent authors", X_SEARCH_AUTHORS_USD, named.usd);
    ok(same(xTool("x-search-recent").quote(named.body), X_SEARCH_AUTHORS_USD) && same(xTool("x-search-recent").quote(plain.body), priceOf(xTool("x-search-recent"))), "x-search-recent: each body is quoted at its own price");
  }
  {
    const { X_SEARCH_MAX_RESULTS } = await import("../src/tools/x-data-kit.js");
    const t = xTool("x-search-recent");
    ok(X_SEARCH_MAX_RESULTS === 10 && t.discovery.inputSchema.properties.max_results.maximum === X_SEARCH_MAX_RESULTS && t.discovery.input.max_results <= X_SEARCH_MAX_RESULTS, "x-search-recent: its page cap is in the schema and its published example sits inside it");
    process.env.X_MAX_POSTS_PER_CALL = "100";
    const raised = xWorst("x-search-recent");
    delete process.env.X_MAX_POSTS_PER_CALL;
    ok(same(raised, xWorst("x-search-recent")), "x-search-recent: a raised X_MAX_POSTS_PER_CALL does not raise its page");
  }

  // Web search and answer: the search plan's rows (vendor.search).
  {
    const { SEARCH_TOOLS, searchWorstCaseUsd } = await import("../src/tools/search.js");
    for (const slug of ["search", "search-news"]) {
      const worst = searchWorstCaseUsd(slug);
      ok(Number.isFinite(worst) && worst > 0, `${slug}: the table prices its upstream call`);
      pinned(slug, priceOf(SEARCH_TOOLS.find((t) => t.slug === slug)), worst);
    }
    fits("search-lite", searchWorstCaseUsd("search-lite"), priceOf(SEARCH_TOOLS.find((t) => t.slug === "search-lite")));
    // official-site: one web request at most, priced at search's price plus a
    // page read for each candidate it may read (derived in the kit).
    {
      const { OFFICIAL_SITE_TOOLS, OFFICIAL_SITE_LIMITS } = await import("../src/tools/official-site-kit.js");
      const price = priceOf(OFFICIAL_SITE_TOOLS[0]);
      ok(same(price, priceOf(SEARCH_TOOLS.find((t) => t.slug === "search")) + OFFICIAL_SITE_LIMITS.maxCandidates * 0.001), "official-site: priced at search's price plus one page read per candidate");
      fits("official-site", searchWorstCaseUsd("official-site"), price);
    }
    const answerPrice = priceOf(SEARCH_TOOLS.find((t) => t.slug === "answer"));
    ok(same(answerPrice, ANSWER_HELD_PRICE), "answer: held at its price while the upstream's search context has no bound");
    const bounded = searchWorstCaseUsd("answer") + fee <= MARGIN * answerPrice + 1e-12;
    ok(bounded, `answer: the bounded terms (request, input, output cap) plus a settlement within the margin share: ${verdict(bounded)}`);
  }

  // Transcription, four-minute tier, and its OpenAI-wire twin: the cap at the
  // dearest model the tier serves (its own model, the diarize model, and every
  // named addition admitted at the price, each at its own cap).
  {
    const S = await import("../src/tools/stt-kit.js");
    const A = await import("../src/speech-additions.js");
    const t = S.STT_TIERS.transcribe;
    const admitted = A.admittedSttAdditions({ priceUsd: t.priceUsd, maxMinutes: t.maxMinutes, tierSlug: "transcribe", env: { NAMED_AUDIO_MODELS: "all" } });
    const legs = [[t.model, t.maxMinutes], [t.diarizeModel, t.maxMinutes], ...admitted.map((m) => [m.id, A.sttMaxMinutesFor(m, "transcribe", t.maxMinutes)])];
    const costs = legs.map(([m, cap]) => cap * S.upstreamUsdPerMinute(m));
    ok(costs.every((r) => Number.isFinite(r) && r > 0), "transcribe: every model the tier serves has a per-minute row");
    // In the open set (owner decision 2026-12-08): held under the price, a
    // settlement included, at the dearest model the tier serves; a named
    // addition that does not fit the margin bound at this price is not served
    // on the tier (5a checks it is not admitted, and its listing below).
    for (const slug of ["transcribe", "v1-audio-transcriptions"]) {
      const tool = S.STT_TOOLS.find((x) => x.slug === slug);
      ok(same(priceOf(tool), t.priceUsd), `${slug}: the catalog price is the tier's price`);
      fits(slug, maxOf(costs), priceOf(tool), S.STT_MARGIN);
    }
    const listed = JSON.stringify(S.STT_TOOLS.find((x) => x.slug === "transcribe").discovery.inputSchema);
    const dropped = A.STT_ADDITIONS.filter((m) => Number.isFinite(S.upstreamUsdPerMinute(m.id)) && !admitted.some((x) => x.id === m.id));
    ok(dropped.every((m) => !listed.includes(m.id)), `transcribe: a named model the price does not cover is not offered in its schema (${dropped.length} left out)`);
  }

  // Nano chat tier and its three wire twins: a flat price under the margin
  // clamp, whose budget holds one settlement (marginBudgetUsd, feeInMargin).
  // Every model the tier admits, at the tier's caps (a full-size input, the
  // output cap), is either clamped to fit the share or, when its input leaves
  // no answer, served by the tier's default model, which fits the full caps.
  {
    const nano = TIERS["v1-chat-nano"];
    const { RETIRING_MODELS, marginBudgetUsd, FIT_SUBSTITUTION_REASON, retirementPending } = await import("../src/tools/llm-gateway-kit.js");
    ok(nano.feeInMargin === true && Math.abs(marginBudgetUsd(nano) - (nano.price * MARGIN - fee)) < 1e-12, "v1-chat-nano: the clamp's budget is the margin share less one settlement");
    // A retiring id kept on this tier is served as itself only until its date;
    // past it, the retirement swap (its own suite) serves it, not the fit swap.
    const keptOn = Object.entries(RETIRING_MODELS).filter(([, v]) => (v.keepOn || []).includes("v1-chat-nano") && retirementPending(v)).map(([k]) => k);
    const models = [...new Set([...nano.prefixes.filter((p) => !p.endsWith("/")), ...nano.fallbacks, nano.defaultModel, ...keptOn])];
    const bodies = { plain: "the quick brown fox. ".repeat(Math.floor(nano.maxInputChars / 21)), dense: denseText(nano.maxInputChars) };
    let served = 0, swapped = 0, worstServed = 0;
    for (const model of models) {
      for (const [kind, content] of Object.entries(bodies)) {
        let v;
        try { v = validateRequest({ model, messages: [{ role: "user", content }], max_tokens: nano.maxTokens }, "v1-chat-nano"); }
        catch (e) { ok(kind === "dense" && e.statusCode === 400 && e.overBudget === true, `v1-chat-nano ${model} (${kind}): refused only when even the default model has no room (dense input)`); continue; }
        served++;
        if (v.__substitutedFrom === model) { swapped++; ok(v.model === nano.defaultModel && v.__substitutedReason === FIT_SUBSTITUTION_REASON, `v1-chat-nano ${model} (${kind}): served by the default model, the swap named`); }
        const w = worstCaseUpstreamCost(v, nano, 0).totalUsd;
        worstServed = Math.max(worstServed, w);
        // A failover link is re-clamped with the same budget, so each fallback fits too.
        for (const fb of nano.fallbacks) {
          const a = { ...v, model: fb };
          try { clampToMargin(a, nano, 0); } catch (e) { if (e.overBudget !== true) throw e; continue; }
          worstServed = Math.max(worstServed, worstCaseUpstreamCost(a, nano, 0).totalUsd);
        }
      }
    }
    ok(served >= models.length && swapped >= 1, `v1-chat-nano: every model the tier admits is served on a full-size input, clamped or by the default model (${served} served, ${swapped} by the default model)`);
    fits("v1-chat-nano", worstServed, nano.price);
    const def = validateRequest({ model: nano.defaultModel, messages: [{ role: "user", content: bodies.plain }], max_tokens: nano.maxTokens }, "v1-chat-nano");
    ok(def.max_tokens === nano.maxTokens && !def.__substitutedFrom, "v1-chat-nano: the default model takes the full output cap on a full-size input");
    let kept = null;
    const named = models.find((m) => { try { return validateRequest({ model: m, messages: [{ role: "user", content: bodies.plain }], max_tokens: nano.maxTokens }, "v1-chat-nano").__substitutedFrom === m; } catch { return false; } });
    if (named) { try { validateRequest({ model: named, messages: [{ role: "user", content: bodies.plain }], max_tokens: nano.maxTokens, model_fallback: false }, "v1-chat-nano"); } catch (e) { kept = e; } }
    ok(!!named && kept?.statusCode === 400 && kept.overBudget === true, "v1-chat-nano: a model swapped on a full-size input, asked with model_fallback:false, keeps the refusal");
    const { LLM_MESSAGES_TOOLS } = await import("../src/tools/llm-messages-kit.js");
    const { LLM_GEMINI_TOOLS } = await import("../src/tools/llm-gemini-kit.js");
    const { LLM_RESPONSES_TOOLS } = await import("../src/tools/llm-responses-kit.js");
    const twins = [LLM_GATEWAY_TOOLS.find((x) => x.slug === "v1-chat-nano"), ...[...LLM_MESSAGES_TOOLS, ...LLM_GEMINI_TOOLS, ...LLM_RESPONSES_TOOLS].filter((x) => /^v1-chat-nano-/.test(x.slug))];
    ok(twins.length === 4 && twins.every((x) => same(priceOf(x), nano.price)), `v1-chat-nano: the four wire routes carry the tier's price and the same clamp (${twins.map((x) => x?.slug).join(", ")})`);
  }
}

// ---------------------------------------------------------------------------
// 6. tool_gone telemetry — every retired-route hit (transparently served 200
// or teaching 410) must be visible in PostHog.
console.log("\n# tool_gone — retired-route telemetry");
{
  const events = _testEventsForTest();
  events.splice(0, events.length);
  capturePostHogToolGone({ route: "/api/convert-meters-to-feet", replacement: "POST /api/unit-convert" });
  capturePostHogToolGone({ route: "/api/convert-meters-to-feet", replacement: "POST /api/unit-convert" });
  ok(events.length === 0, "tool_gone is rolled up (no event before the flush)");
  _flushPaywallRollupForTest();
  const got = events.splice(0, events.length).filter((e) => e.event === "tool_gone");
  ok(got.length === 1 && got[0].event === "tool_gone" && got[0].properties.count === 2, "flush emits one tool_gone event per route with the hit count");
  ok(got[0].properties.route === "/api/convert-meters-to-feet" && got[0].properties.replacement === "POST /api/unit-convert",
    "event carries route + replacement");
  ok(Object.keys(got[0].properties).filter((k) => !k.startsWith("$")).sort().join(",") === "client,count,payment,refererHost,replacement,route,surface,uaFamily",
    "properties are {count, route, replacement} plus the coarse source fields only (no address, wallet or full User-Agent)");

  // Integration: a real retired-route hit on a booted server fires the event.
  const PORT = 3179, B = `http://127.0.0.1:${PORT}`;
  const proc = spawn(process.execPath, ["src/server.js"], {
    env: { ...process.env, FREE_MODE: "true", PORT: String(PORT), POSTHOG_TEST_CAPTURE: "1", POSTHOG_PAYWALL_FLUSH_MS: "1000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  proc.stdout.on("data", (d) => { serverLog += d; });
  proc.stderr.on("data", (d) => { serverLog += d; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    let up = false;
    up = await waitUntil(async () => { try { return (await fetch(`${B}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });
    ok(up, "free-mode server booted inside the 120 s deadline");

    // Retired routes we CAN answer are transparently served (200 + shim
    // markers) and emit NO event — tool_gone is reserved for the teaching
    // 410s, so it means "a caller we could not serve". (A marketplace crawler
    // sweeping the ~650 cached converter listings hourly was burning ~425k
    // served-fine events/mo before this split, 2026-07-16.)
    const res = await fetch(`${B}/api/convert-meters-to-feet?value=5`);
    const body = await res.json();
    ok(res.status === 200, `retired convert route transparently serves 200 (got ${res.status})`);
    ok(Math.abs((body.result ?? NaN) - 5 / 0.3048) < 1e-6 && body._retired === true && body._replacement === "unit-convert",
      "served body carries the real conversion + shim markers");
    const res2 = await fetch(`${B}/api/convert/kilograms-to-pounds`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: 2 }),
    });
    ok(res2.status === 200, `slash-form retired route transparently serves 200 (got ${res2.status})`);
    // A valueless hit can't be served — the teaching 410 path, which DOES emit.
    const res410 = await fetch(`${B}/api/convert/kilograms-to-pounds`);
    ok(res410.status === 410, `valueless retired route teaches with a 410 (got ${res410.status})`);

    await sleep(1800); // let the rollup flush (1s window) + stdout drain
    const captured = serverLog.split("\n")
      .filter((l) => l.includes("[posthog-test]"))
      .map((l) => { try { return JSON.parse(l.slice(l.indexOf("{"))); } catch { return null; } })
      .filter((e) => e && e.event === "tool_gone");
    const routes = captured.map((e) => e.properties.route);
    ok(!routes.includes("/api/convert-meters-to-feet"), `served slug-form hit emits NO tool_gone (got: ${routes.join(", ") || "none"})`);
    ok(routes.filter((r) => r === "/api/convert/kilograms-to-pounds").length === 1 && captured.find((e) => e.properties.route === "/api/convert/kilograms-to-pounds")?.properties.count === 1,
      "only the unservable (410) hit emits tool_gone (one rolled-up row, count 1)");
    ok(captured.every((e) => e.properties.replacement === "POST /api/unit-convert"), "every tool_gone names the replacement route");

    // Source attribution on the wire: a retired-tool hit names its client
    // coarsely (UA family, library hint, payment header family, Referer host,
    // surface), and nothing finer.
    const gone = await fetch(`${B}/api/workday-count`, { headers: { "User-Agent": "x402-fetch/0.6.1 (node)", Referer: "https://list.example.org/old/catalog?k=v", "X-PAYMENT": "eyJub3QiOiJyZWFsIn0" } });
    ok(gone.status === 410, `a retired tool answers 410 (got ${gone.status})`);
    // ...and a retired slug over the MCP connector is named as retired, with the
    // replacement, and counted on the mcp surface.
    const mcpCall = await fetch(`${B}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "User-Agent": "python-httpx/0.27" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "workday-count", params: {} } } }) });
    const mcpText = await mcpCall.text();
    ok(/retired on 2026-08-25/.test(mcpText) && /business-days/.test(mcpText), `catalog.call on a retired slug names the retirement and the replacement (got ${mcpText.slice(0, 160)})`);
    await sleep(1800);
    const rows = serverLog.split("\n").filter((l) => l.includes("[posthog-test]"))
      .map((l) => { try { return JSON.parse(l.slice(l.indexOf("{"))); } catch { return null; } })
      .filter((e) => e && e.event === "tool_gone" && e.properties.route === "/api/workday-count");
    const http = rows.find((e) => e.properties.surface === "http");
    const mcp = rows.find((e) => e.properties.surface === "mcp");
    ok(http && http.properties.uaFamily === "x402-fetch" && http.properties.client === "x402-fetch" && http.properties.payment === "x402" && http.properties.refererHost === "list.example.org",
      `the HTTP hit carries its coarse source (got ${JSON.stringify(http?.properties || null)})`);
    ok(mcp && mcp.properties.uaFamily === "python-httpx" && mcp.properties.payment === "none", `the MCP hit is counted on the mcp surface (got ${JSON.stringify(mcp?.properties || null)})`);
    ok(!/127\.0\.0\.1|\/old\/catalog|k=v|0\.6\.1|eyJub3Qi/.test(JSON.stringify(rows)), "no address, Referer path or query, UA version or payment value in any row");
  } catch (e) {
    ok(false, `tool_gone integration leg threw: ${e.message}`);
  } finally {
    proc.kill("SIGKILL");
  }
}

// ---------------------------------------------------------------------------
// 5x. Batch calls (src/tools/batch-kit.js): a call of many inputs of one tool
//     is quoted the tool's list price per input, less the batch discount from
//     its first input count. Every batchable tool the private table prices is
//     held here at the discount the settings hold (BATCH_DISCOUNT_BPS,
//     BATCH_DISCOUNT_MIN_ITEMS, BATCH_MAX_ITEMS): at every input count up to
//     the most a call takes, n inputs at their worst case plus the batch's one
//     settlement stay at or under the batch's price. A vendor family the table
//     prices that is not mapped here, or a batchable tool of a priced family
//     with no worst case here, fails, so a new costed tool is batched only
//     once it is held. Figures stay in the process: only the slug and
//     PASS/FAIL print.
console.log("\n# Batch calls: the discounted batch price vs each batchable tool's worst case");
{
  const B = await import("../src/tools/batch-kit.js");
  const { settleFirstSlugs } = await import("../src/settle-first-tools.js");
  const { vendorRate } = await import("../src/upstream-costs.js");
  const { CDP_TOOLS, SQL_QUERY_BUDGET } = await import("../src/tools/cdp-kit.js");
  const { X_DATA_TOOLS, xToolWorstCases } = await import("../src/tools/x-data-kit.js");
  const { SEARCH_TOOLS, searchWorstCaseUsd } = await import("../src/tools/search.js");
  const { OFFICIAL_SITE_TOOLS } = await import("../src/tools/official-site-kit.js");
  const { LLM_CONTEXT_TOOLS } = await import("../src/tools/llm-context-kit.js");
  const { readdirSync, readFileSync } = await import("node:fs");
  // The table's vendor families and the tools they price. decisions (judgment)
  // and google (a model's cache factor) price model-backed tools, which a batch
  // never runs; direct is a routing threshold, not a cost; exa priced tools
  // since retired.
  const SEARCH_FAMILY = [...SEARCH_TOOLS, ...OFFICIAL_SITE_TOOLS, ...LLM_CONTEXT_TOOLS];
  const FAMILIES = { x: X_DATA_TOOLS, cdp: CDP_TOOLS, search: SEARCH_FAMILY, decisions: null, google: null, direct: null, exa: null };
  const unmapped = Object.keys(upstreamCosts().vendor || {}).filter((v) => !Object.hasOwn(FAMILIES, v));
  ok(unmapped.length === 0, `batch: every vendor family the cost table prices is mapped here${unmapped.length ? ` (not mapped: ${unmapped.join(", ")})` : ""}`);
  // Every kit that reaches the search upstream through search.js is in its family.
  const searchImporters = readdirSync(new URL("../src/tools/", import.meta.url)).filter((f) => f.endsWith(".js") && /from "\.\/search\.js"/.test(readFileSync(new URL(`../src/tools/${f}`, import.meta.url), "utf8")));
  ok(searchImporters.sort().join() === "llm-context-kit.js,official-site-kit.js", `batch: the kits that reach the search upstream are the ones mapped here (${searchImporters.join(", ")})`);
  const sqlRate = vendorRate("cdp", "sqlQuery"), webRequest = searchWorstCaseUsd("search");
  const settle = upstreamCosts().fees?.settlementPerCall;
  if (sqlRate == null || webRequest == null || ["postRead", "userRead"].some((k) => upstreamCosts().vendor?.x?.[k] == null) || !Number.isFinite(settle)) {
    if (process.env.CI && process.env.UPSTREAM_COSTS_OPTIONAL !== "1") ok(false, "batch: the private table has the rows its batchable tools read (required under CI)");
    else console.log("SKIP - batch margin: the private table lacks a row its batchable tools read");
  } else {
    // Worst case of one input, per batchable tool the table prices.
    const WORST = {
      "onchain-sql-lean": () => sqlRate,
      "onchain-sql-lean-v2": () => sqlRate,
      "llm-context": () => webRequest,
      ...Object.fromEntries(X_DATA_TOOLS.map((t) => [t.slug, () => maxOf(xToolWorstCases(t.slug).map((c) => c.usd))])),
    };
    // The query-service tools that send no query: the table prices none of their calls.
    const UNPRICED = new Set(["onchain-sql-schema", "onramp-link", "testnet-fund", "wallet-balances"]);
    const defs = [...X_DATA_TOOLS, ...CDP_TOOLS, ...SEARCH_FAMILY];
    B.configureBatch({ catalog: Object.fromEntries(defs.map((d) => [d.route, d])), settleFirst: settleFirstSlugs(LLM_GATEWAY_TOOLS) });
    const batchable = B.eligibleBatchSlugs();
    ok(batchable.includes("x-tweet") && batchable.includes("onchain-sql-lean") && batchable.includes("llm-context"), "batch: control, the priced families hold batchable tools");
    ok(!batchable.includes("search") && !batchable.includes("onchain-sql") && !batchable.includes("x-search-recent"), "batch: control, a settled-first, a read-share and a per-request-priced tool are not batchable");
    ok(SQL_QUERY_BUDGET >= 1, "batch: the query budget is read from the kit");
    const max = B.batchMaxItems(), first = B.batchDiscountMinItems();
    ok(first <= max && B.batchDiscountBps() > 0, `batch: the discount applies inside the input bound (from ${first} of ${max} inputs)`);
    const holds = (slug, unitMicro, worst) => {
      for (let n = 1; n <= max; n++) if (!(n * worst + settle <= B.batchPriceOf(slug, unitMicro, n, process.env).totalMicro / 1e6 + 1e-12)) return false;
      return true;
    };
    ok(!holds("x-tweet", 10_000, 0.01) && holds("x-tweet", 10_000, 0), "batch: control, an input whose worst case is its list price is caught at the discount, and one that costs nothing is held");
    for (const slug of batchable) {
      const def = defs.find((d) => d.slug === slug);
      const worstFn = WORST[slug];
      if (!worstFn) { ok(UNPRICED.has(slug), `batch ${slug}: the table prices none of its calls, or its worst case is held here`); continue; }
      const worst = worstFn();
      const unitMicro = Math.round(Number(String(def.price).replace(/[^0-9.]/g, "")) * 1e6);
      const held = Number.isFinite(worst) && worst > 0 && unitMicro > 0 && holds(slug, unitMicro, worst);
      ok(held, `batch ${slug}: every input count up to ${max}, at the batch discount, keeps the inputs' worst case and one settlement at or under the batch's price: ${held ? "PASS" : "FAIL"}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Pricing table.
// Figures stay in the process: CI logs are public, and upstream cost is not.
console.log(`\n# pricing table — ${table.length} rows checked (worst-case upstream vs price)`);
for (const r of table) {
  console.log(`  ${r.tier.padEnd(18)} price $${String(r.price).padEnd(6)} within bound: ${r.worst < r.price ? "yes" : "NO"}  (${r.model})`);
}

// ---- price by model keeps every tier's margin bound (2026-09-22) -----------
// A flat route asked for another flat tier's model is priced at the model's
// HOME tier and served under that tier's config, so its margin is the home
// tier's, which the sweeps above already bound. The invariant to hold is that
// the price charged and the config served are ALWAYS the same tier: for every
// flat route and every flat-tier model, the quote equals the tier that serves
// it, and a stash below the home price never unlocks the home config.
{
  const { flatTierQuoteUsd, servedTierFor, isFlatTier, tierFor } = await import("../src/tools/llm-gateway-kit.js");
  const flat = Object.keys(TIERS).filter(isFlatTier);
  let pairs = 0, mismatches = [];
  for (const route of flat) {
    for (const home of flat) {
      for (const p of TIERS[home].prefixes) {
        if (p.endsWith("/")) continue; // a family prefix is not a model id
        if (tierFor(p) !== home) continue; // admitted by an earlier tier: that tier is its home
        pairs++;
        const q = flatTierQuoteUsd(route, p);
        const served = servedTierFor(route, p, { __meteredQuoteUsd: q });
        if (TIERS[served].price !== q) mismatches.push(`${route} + ${p}: quoted ${q}, served ${served}`);
        if (route !== home && TIERS[route].price < TIERS[home].price && servedTierFor(route, p, { __meteredQuoteUsd: TIERS[route].price }) !== route) {
          mismatches.push(`${route} + ${p}: a stash at the route price unlocked ${home}`);
        }
      }
    }
  }
  ok(pairs > 50 && mismatches.length === 0, `price by model: across ${pairs} route x model pairs the quoted price is always the price of the tier that serves (${mismatches.slice(0, 3).join("; ") || "no mismatch"})`);
  // A crossed call is clamped by the SERVED tier: the premium bound holds for a premium model reached through the base route.
  const probe = { model: "anthropic/claude-opus-5", messages: [{ role: "user", content: "x".repeat(4000) }], max_tokens: 8192 };
  clampToMargin(probe, TIERS[servedTierFor("v1-chat", probe.model, { __meteredQuoteUsd: TIERS["v1-chat-premium"].price })], 0);
  const wc = worstCaseUpstreamCost(probe, TIERS["v1-chat-premium"], 0).totalUsd;
  ok(wc <= MARGIN * TIERS["v1-chat-premium"].price + 1e-9, `a premium model reached through the base route is clamped under the premium bound`);
}

// ---------------------------------------------------------------------------
// Summarize: priced under the chat tier it calls in-process, so that tier's
// clamp (sized to the tier's own price) does not bound it. The kit fits each
// call itself; here every model the tier may serve a summary from is priced on
// hostile full-size documents, with the kit's own body and the runtime's
// pricing function. Messages carry no figure.
console.log("\n# summarize - worst-case upstream vs its own price, per failover link");
{
  const S = await import("../src/tools/summarize-kit.js");
  const { clipForSummary } = await import("../src/tools/pdf-summarize-kit.js");
  const def = S.SUMMARIZE_TOOLS[0];
  const price = Number(def.price.replace("$", ""));
  const fee = upstreamCosts().fees.settlementPerCall;
  const budget = S.summaryCostBudgetUsd();
  const chain = S.summaryChain();
  ok(Number.isFinite(fee) && fee > 0 && budget > 0 && budget <= (price - fee) * S.SUMMARY_COST_SHARE + 1e-12 && S.SUMMARY_COST_SHARE < 1, "summarize: the budget is a share under one of the list price less one settlement");
  ok(chain.length >= 2 && chain.every((m) => costFor(m)), `summarize: the table prices every model the tier may serve it from (${chain.length} links)`);
  ok(TIERS["v1-chat"].price > price, "summarize: control, the inner tier is priced above this route, so its clamp alone is not the bound");
  const fill = (unit) => unit.repeat(Math.ceil(S.TEXT_MAX_CHARS / unit.length)).slice(0, S.TEXT_MAX_CHARS);
  const docs = {
    prose: fill("The quarterly report describes revenue, costs and the outlook for the year ahead. "),
    "dense CJK": denseText(S.TEXT_MAX_CHARS),
    punctuation: fill("!@#$%^&*()_+-=[]{}|;:,.<>?/~"),
    emoji: fill("\u{1F9EA}\u{1F4A5}\u{1F300}\u{1F9FF}"),
    "mixed digits": fill("7f3a9c1e-0b2d 48151623 42 x9Zq "),
  };
  for (const [name, text] of Object.entries(docs)) {
    const { clipped } = clipForSummary(text);
    let fit = null, err = null;
    try { fit = S.fitSummaryToPrice(clipped, 500); } catch (e) { err = e; }
    ok(fit && !err, `summarize: a full-size ${name} document is fitted, not refused`);
    if (!fit) continue;
    ok(fit.body.max_tokens === S.SUMMARY_MAX_OUTPUT_TOKENS && fit.body.max_tokens >= 1024, `summarize (${name}): the call carries the explicit output cap`);
    for (const model of chain) {
      const wc = worstCaseUpstreamCost({ ...fit.body, model }, TIERS["v1-chat"], 0).totalUsd;
      ok(wc <= budget + 1e-12 && wc + fee < price, `summarize (${name}) on ${model}: worst-case upstream plus one settlement is under the list price, with the margin`);
    }
    if (name === "prose") ok(fit.shrunk === false, "summarize: ordinary prose at the full input size is not cut");
  }
  // Read in parts: every part and the final call, each on every link, together
  // inside the budget; the final call fitted on the longest summaries a part may
  // return stays inside what the plan held for it.
  for (const [name, text] of Object.entries(docs)) {
    const plan = S.planSummary(text, 500);
    if (plan.mode !== "parts") continue;
    const partUsd = (p, n) => Math.max(...chain.map((m) => worstCaseUpstreamCost({ ...S.partBody(p, n + 1, plan.parts.length), model: m }, TIERS["v1-chat"], 0).totalUsd));
    const total = plan.parts.reduce((n, p, i) => n + partUsd(p, i), 0) + plan.reserveUsd;
    ok(total <= budget + 1e-12 && total + fee < price, `summarize in parts (${name}): every part and the final call on the dearest link, plus one settlement, are under the list price, with the margin`);
    const fitted = S.fitReduce(plan.parts.map(() => denseText(S.PART_MAX_OUTPUT_TOKENS * 6)), 500, plan.reserveUsd);
    ok(chain.every((m) => worstCaseUpstreamCost({ ...fitted, model: m }, TIERS["v1-chat"], 0).totalUsd <= plan.reserveUsd + 1e-12), `summarize in parts (${name}): the final call on dense summaries is fitted inside what the plan held`);
  }
  ok(S.planSummary(docs.prose, 500).mode === "parts" && S.planSummary(docs.prose, 500).docChars > clipForSummary(docs.prose).clipped.length, "summarize: a full-size prose text is read in parts, further than one call reads");
  // The published example's size of call is far inside the budget on every link.
  const small = S.fitSummaryToPrice("word ".repeat(1500), def.discovery.input.maxWords);
  ok(small.shrunk === false && chain.every((m) => worstCaseUpstreamCost({ ...small.body, model: m }, TIERS["v1-chat"], 0).totalUsd <= budget / 2), "summarize: a page of the published example's size costs at most half the budget on every link, uncut");
  // Control: with no output cap and no fit, the dearest link on the densest document is over the budget (the inequality above can fail).
  const raw = { ...S.fitSummaryToPrice("x", 500).body, max_tokens: TIERS["v1-chat"].maxTokens };
  raw.messages = [raw.messages[0], { role: "user", content: clipForSummary(docs.punctuation).clipped }];
  ok(chain.some((m) => worstCaseUpstreamCost({ ...raw, model: m }, TIERS["v1-chat"], 0).totalUsd + fee > price), "summarize: control, the unfitted call at the tier's own cap is over this price on some link");
}

// ---------------------------------------------------------------------------
// Image understanding: one picture's call on every model that may answer it, at
// the longest question, against its own price (under the chat tier's) and
// against the room-types pack, which asks several pictures for one price.
console.log("\n# image-describe - worst-case upstream vs its price, per model");
{
  const D = await import("../src/tools/image-describe-kit.js");
  const { PHOTOS_MAX } = await import("../src/tools/room-rows.js");
  const { PACK_PRICES } = await import("../src/skills.js");
  const fee = upstreamCosts().fees.settlementPerCall;
  const cost = (m) => worstCaseUpstreamCost({ ...D.visionBody(m, "\u0BA4".repeat(D.QUESTION_MAX_CHARS), "https://x.example/a.jpg"), model: m }, TIERS["v1-chat"], 1).totalUsd;
  ok(D.VISION_MODELS.length >= 2 && D.VISION_MODELS.every((m) => costFor(m)), "image-describe: the table prices every model that may answer");
  ok(D.VISION_MODELS.reduce((n, m) => n + cost(m), 0) + fee < D.PRICE_PER_IMAGE_USD * MARGIN, "image-describe: every model asked once, plus one settlement, is inside the margin share of the price");
  ok(PHOTOS_MAX * cost(D.VISION_MODELS[0]) + fee < PACK_PRICES["room-types"] * MARGIN, `room-types: ${PHOTOS_MAX} pictures plus one settlement are inside the margin share of the pack's price`);
  ok(PHOTOS_MAX * cost(D.VISION_MODELS.at(-1)) + fee < PACK_PRICES["room-types"], "room-types: the same pictures on the second model are under the pack's price");
  // closerLook: a picture may be asked once more (an enlarged crop) on the model that answered it.
  const dearest = maxOf(D.VISION_MODELS.map(cost));
  ok(D.VISION_MODELS.reduce((n, m) => n + cost(m), 0) + dearest + fee < D.PRICE_PER_IMAGE_USD * MARGIN, "image-describe: every model asked once, a closer look on the dearest, plus one settlement, is inside the margin share of the price");
  const { ROOM_TYPES_VISION_MODEL } = await import("../src/tools/room-rows.js");
  ok(PHOTOS_MAX * 2 * cost(ROOM_TYPES_VISION_MODEL) + fee < PACK_PRICES["room-types"] * MARGIN, `room-types: ${PHOTOS_MAX} pictures each with a closer look on the pinned model, plus one settlement, are inside the margin share of the pack's price`);
}

// ---------------------------------------------------------------------------
// character-sheet: two pictures for one pack price, the sheet on the pro
// tier's first link only (failover false) and the page on the pro edit tier's
// one link; both steps are required, so a paid pack is both pictures. Their
// worst-case bounds plus one settlement sit inside the margin share of the
// pack's price. Booleans only: no figure is printed.
console.log("\n# character-sheet - both pictures vs the pack's price");
{
  const { IMAGE_TIERS, linkBounds } = await import("../src/tools/llm-images-fast-kit.js");
  const { PACK_PRICES } = await import("../src/skills.js");
  const { PACK_STEPS } = await import("../src/tools/skill-runner.js");
  const fee = upstreamCosts().fees.settlementPerCall;
  const steps = PACK_STEPS["character-sheet"].steps;
  ok(steps.map((st) => st.slug).join(",") === "v1-images-pro,v1-images-edit-pro" && steps.every((st) => st.required === true), "character-sheet: the sheet and the page, both required (a paid pack is both pictures)");
  const sheet = linkBounds(IMAGE_TIERS["v1-images-pro"].chain[0]), page = linkBounds(IMAGE_TIERS["v1-images-edit-pro"].chain[0]);
  ok(IMAGE_TIERS["v1-images-edit-pro"].chain.length === 1 && !!sheet && !!page, "character-sheet: the table bounds the sheet's first link and the page's one link");
  const worst = (sheet?.worstCaseUsd ?? Infinity) + (page?.worstCaseUsd ?? Infinity);
  ok(worst + fee < PACK_PRICES["character-sheet"] * MARGIN, "character-sheet: both pictures plus one settlement are inside the margin share of the pack's price");
  ok(worst + fee < PACK_PRICES["character-sheet"], "character-sheet: both pictures plus one settlement are under the pack's price");
}

// ---------------------------------------------------------------------------
// Second opinion: every model asked once plus the combining call, at the caps
// the kit sends, inside the margin share of its price with one settlement.
console.log("\n# second-opinion - worst-case upstream vs its price");
{
  const S = await import("../src/tools/second-opinion-kit.js");
  const price = Number(S.SECOND_OPINION_TOOLS[0].price.replace("$", "")), budget = S.runBudgetUsd();
  ok(budget > 0 && budget + upstreamCosts().fees.settlementPerCall <= price * MARGIN + 1e-12, "second-opinion: a run's budget and one settlement are the margin share of the price");
  ok(S.PANEL.every((m) => costFor(m.model)), "second-opinion: the table prices every model it asks");
  const full = (unit) => unit.repeat(Math.ceil(S.QUESTION_MAX_CHARS / unit.length)).slice(0, S.QUESTION_MAX_CHARS);
  for (const [name, q] of [["English", full("My landlord wants me to sign a lease for two years. ")], ["Chinese", full("\u6211\u7684\u623f\u4e1c\u5e0c\u671b\u6211\u7b7e\u4e24\u5e74\u7684\u79df\u7ea6\u3002")], ["punctuation", full("!@#$%^&*()_+-=[]{}|;:,.<>?/~")]]) {
    for (const panel of [S.PANEL, S.PANEL.slice(2)]) ok(S.worstCaseRunUsd(q, panel) <= budget, `second-opinion: a full-size ${name} question fits the budget, ${panel.length} models asked`);
  }
  process.env.OPENROUTER_API_KEY ||= "test-key-never-used";
  let calls = 0;
  S.__setChatForTest(async () => { calls++; return null; });
  await rejects(() => S.SECOND_OPINION_TOOLS[0].handler({ question: denseText(S.QUESTION_MAX_CHARS) }), "too long for one call", "second-opinion: control, the densest text is refused");
  ok(calls === 0, "second-opinion: and refused before any model call");
  // No cost reported (a timeout may still be billed): each call counts at its worst case, so the second combining call is made only when it fits.
  let worst = 0;
  const { worstCaseUpstreamCost: w } = await import("../src/tools/llm-gateway-kit.js");
  S.__setChatForTest(async (body) => { worst += w(body, TIERS["v1-chat"], 0).totalUsd; return { choices: [{ message: { content: "a reply with no marker ".repeat(60) } }] }; });
  await rejects(() => S.SECOND_OPINION_TOOLS[0].handler({ question: full("My landlord wants a two-year lease. ") }), "could not be combined", "second-opinion: a run that cannot be combined fails");
  ok(worst > 0 && worst <= budget + 1e-12, "second-opinion: every call it made, at its worst case, is inside the budget");
  // The check before each combining call: at the longest question the kit takes, a second one no longer fits.
  let lo = 1, hi = S.QUESTION_MAX_CHARS;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (S.worstCaseRunUsd(denseText(mid)) <= budget) lo = mid; else hi = mid - 1; }
  ok(lo < S.QUESTION_MAX_CHARS && S.worstCaseRunUsd(denseText(lo)) > budget * 0.98, "second-opinion: the question is at the limit of the budget");
  worst = 0; let made = 0, dearest = 0;
  S.__setChatForTest(async (body) => { const usd = w(body, TIERS["v1-chat"], 0).totalUsd; worst += usd; made++; if (made > S.PANEL.length) dearest = Math.max(dearest, usd); return { choices: [{ message: { content: "a reply with no marker ".repeat(60) } }] }; });
  await rejects(() => S.SECOND_OPINION_TOOLS[0].handler({ question: denseText(lo) }), "could not be combined", "second-opinion: at the limit, a draft that cannot be used ends the run");
  ok(made === S.PANEL.length + 1 && worst <= budget + 1e-12 && worst + dearest > budget, "second-opinion: one combining call is made, inside the budget, and a second would pass it");
  S.__setChatForTest(null);
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
