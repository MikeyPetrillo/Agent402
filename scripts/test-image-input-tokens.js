#!/usr/bin/env node
// One image's input tokens, by model family (src/tools/llm-gateway-kit.js
// imageTokensFor): each row equals the most a single image costs under the
// provider's own published rule, recomputed here from that rule's terms, and
// the prompt estimate (which the margin clamp and the metered bound read)
// moves by that figure per image. Offline.
//
// The published rules, as read on CHECKED (sources in the private note the
// commit names): tile models count a base plus a figure per 512 px tile, at
// most 8 tiles at high detail; patch models with a budget count the budget's
// 32 px patches times a per-model multiplier; a model that reads an image at
// up to 2,576 px counts at most 4,784 visual tokens for it, earlier ones of
// the same provider at most 1,568.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.OPENROUTER_API_KEY ||= "test-key-never-used";
const { imageTokensFor, imageTokenRows, DEFAULT_IMAGE_TOKENS, IMAGE_PATCH_BUDGET, promptTokensFor, TIERS } = await import("../src/tools/llm-gateway-kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const CHECKED = "2026-12-01";

// The published terms.
const TILE = { "openai/gpt-4o-mini": [2833, 5667], "openai/gpt-4o": [85, 170], "openai/gpt-4.1": [85, 170], "openai/gpt-5": [70, 140], "openai/o3": [75, 150] };
const MAX_TILES = 8; // 2048 x 768 after the high-detail scaling, in 512 px tiles
const PATCH_MULTIPLIER = { "openai/gpt-4.1-mini": 1.62, "openai/gpt-4.1-nano": 2.46, "openai/gpt-5-mini": 1.2, "openai/gpt-5-nano": 1.5, "openai/o4-mini": 1.72 };
const HIGH_RES = 4784, STANDARD = 1568;

ok(IMAGE_PATCH_BUDGET === 6144 && DEFAULT_IMAGE_TOKENS === 1600 && /^\d{4}-\d{2}-\d{2}$/.test(CHECKED), "the patch budget and the default are the stated figures");
for (const [model, [base, tile]] of Object.entries(TILE)) {
  const worst = base + MAX_TILES * tile;
  ok(imageTokensFor(model) >= worst && (worst > DEFAULT_IMAGE_TOKENS ? imageTokensFor(model) === worst : imageTokensFor(model) === DEFAULT_IMAGE_TOKENS), `${model}: one image is estimated at its tile rule's most (${worst}), or the default when that is higher (${imageTokensFor(model)})`);
}
for (const [model, mult] of Object.entries(PATCH_MULTIPLIER)) {
  const worst = Math.ceil(IMAGE_PATCH_BUDGET * mult);
  ok(imageTokensFor(model) === worst && imageTokensFor(`${model}-2025-04-14`) === worst, `${model}: one image is its patch budget times its multiplier (${worst}), dated ids too`);
}
// The provider whose current models read high-resolution images.
for (const m of ["anthropic/claude-opus-5.5", "anthropic/claude-opus-5", "anthropic/claude-opus-4.8", "anthropic/claude-opus-4.7", "anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5", "anthropic/claude-fable-5.2", "anthropic/claude-some-later-model"]) {
  ok(imageTokensFor(m) === HIGH_RES, `${m}: one image is the high-resolution most (${imageTokensFor(m)})`);
}
for (const m of ["anthropic/claude-3.5-sonnet", "anthropic/claude-3.7-sonnet", "anthropic/claude-haiku-4.5", "anthropic/claude-opus-4.5", "anthropic/claude-opus-4.6", "anthropic/claude-sonnet-4.6"]) {
  ok(imageTokensFor(m) === DEFAULT_IMAGE_TOKENS && DEFAULT_IMAGE_TOKENS >= STANDARD, `${m}: an earlier model stays at the default, which covers its ${STANDARD} most`);
}
// Longest prefix wins; an unlisted family is the default; odd input never throws.
ok(imageTokensFor("openai/gpt-4o-mini-2024-07-18") === 2833 + 8 * 5667 && imageTokensFor("openai/gpt-4o-2024-11-20") === DEFAULT_IMAGE_TOKENS, "gpt-4o-mini is read by its own row, never by gpt-4o's");
ok(imageTokensFor("google/gemini-4-argon") === DEFAULT_IMAGE_TOKENS && imageTokensFor("") === DEFAULT_IMAGE_TOKENS && imageTokensFor(null) === DEFAULT_IMAGE_TOKENS && imageTokensFor({}) === DEFAULT_IMAGE_TOKENS, "a family with no row, and a missing model, are the default");
ok(imageTokenRows().every((r) => typeof r.prefix === "string" && r.prefix.includes("/") && Number.isInteger(r.tokens) && r.tokens >= DEFAULT_IMAGE_TOKENS && r.tokens <= 60_000) && new Set(imageTokenRows().map((r) => r.prefix)).size === imageTokenRows().length, "every row is a provider-prefixed family with a whole figure at or above the default, listed once");

// The estimate moves by the family's figure per image.
{
  const tier = TIERS["v1-chat-metered"];
  const body = (model) => ({ model, messages: [{ role: "user", content: [{ type: "text", text: "what is in this picture" }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] }], max_tokens: 64 });
  for (const model of ["anthropic/claude-opus-5.5", "anthropic/claude-haiku-4.5", "openai/gpt-4.1-mini", "openai/gpt-4o-mini", "google/gemini-4-argon"]) {
    let d1 = null, d3 = null;
    try { const b = body(model); d1 = promptTokensFor(b, tier, 1) - promptTokensFor(b, tier, 0); d3 = promptTokensFor(b, tier, 3) - promptTokensFor(b, tier, 0); } catch (e) { d1 = `threw ${e.message}`; }
    // A family whose tokenizer the estimate scales for carries that factor on the whole prompt, images included: never under the figure.
    ok(Number.isFinite(d1) && d1 >= imageTokensFor(model) && d1 <= imageTokensFor(model) * 1.5 && Math.abs(d3 - 3 * d1) <= 3, `${model}: each image adds at least its family's figure to the prompt estimate (${d1} for one, ${d3} for three, figure ${imageTokensFor(model)})`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
