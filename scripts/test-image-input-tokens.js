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
const { costsOrStandIn } = await import("./lib/stand-in-costs.js");
costsOrStandIn("test-image-input-tokens");
const { imageTokensFor, imageTokenRows, DEFAULT_IMAGE_TOKENS, IMAGE_PATCH_BUDGET, promptTokensFor, TIERS, setRetiringClockForTest } = await import("../src/tools/llm-gateway-kit.js");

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
// Ids served as themselves until their retirement date keep their patch row
// until then and lose it from that day (the successor's own row prices it).
const RETIRING_PATCH = { "openai/gpt-5-mini": "2026-12-11", "openai/gpt-5-nano": "2026-12-11" };
try {
  for (const [model, mult] of Object.entries(PATCH_MULTIPLIER)) {
    const worst = Math.ceil(IMAGE_PATCH_BUDGET * mult);
    const until = RETIRING_PATCH[model];
    if (until) setRetiringClockForTest(() => Date.parse(`${until}T00:00:00Z`) - 1);
    ok(imageTokensFor(model) === worst && imageTokensFor(`${model}-2025-04-14`) === worst && imageTokenRows().some((r) => r.prefix === model), `${model}: one image is its patch budget times its multiplier (${worst}), dated ids too${until ? `, until ${until}` : ""}`);
    if (!until) continue;
    setRetiringClockForTest(() => Date.parse(`${until}T00:00:00Z`));
    ok(imageTokensFor(model) === DEFAULT_IMAGE_TOKENS && !imageTokenRows().some((r) => r.prefix === model), `${model}: from ${until} its row is gone and it reads the default`);
    setRetiringClockForTest(null);
  }
  ok(imageTokensFor("openai/o4-mini") === Math.ceil(IMAGE_PATCH_BUDGET * 1.72), "control: a fixed row is read whatever the clock");
} finally { setRetiringClockForTest(null); }
// The provider whose current models read high-resolution images.
for (const m of ["anthropic/claude-opus-5.5", "anthropic/claude-opus-5", "anthropic/claude-opus-4.8", "anthropic/claude-opus-4.7", "anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5", "anthropic/claude-fable-5.2", "anthropic/claude-some-later-model"]) {
  ok(imageTokensFor(m) === HIGH_RES, `${m}: one image is the high-resolution most (${imageTokensFor(m)})`);
}
for (const m of ["anthropic/claude-3.5-sonnet", "anthropic/claude-3.7-sonnet", "anthropic/claude-haiku-4.5", "anthropic/claude-opus-4.5", "anthropic/claude-opus-4.6", "anthropic/claude-sonnet-4.6"]) {
  ok(imageTokensFor(m) === DEFAULT_IMAGE_TOKENS && DEFAULT_IMAGE_TOKENS >= STANDARD, `${m}: an earlier model stays at the default, which covers its ${STANDARD} most`);
}
// Longest prefix wins; an unlisted family is the default; odd input never throws.
ok(imageTokensFor("openai/gpt-4o-mini-2024-07-18") === 2833 + 8 * 5667 && imageTokensFor("openai/gpt-4o-2024-11-20") === DEFAULT_IMAGE_TOKENS, "gpt-4o-mini is read by its own row, never by gpt-4o's");
ok(imageTokensFor("google/gemini-4-neon") === DEFAULT_IMAGE_TOKENS && imageTokensFor("") === DEFAULT_IMAGE_TOKENS && imageTokensFor(null) === DEFAULT_IMAGE_TOKENS && imageTokensFor({}) === DEFAULT_IMAGE_TOKENS, "a family with no row, and a missing model, are the default");
ok(imageTokenRows().every((r) => typeof r.prefix === "string" && r.prefix.includes("/") && Number.isInteger(r.tokens) && r.tokens >= DEFAULT_IMAGE_TOKENS && r.tokens <= 60_000) && new Set(imageTokenRows().map((r) => r.prefix)).size === imageTokenRows().length, "every row is a provider-prefixed family with a whole figure at or above the default, listed once");

// The estimate moves by the family's figure per image.
{
  const tier = TIERS["v1-chat-metered"];
  const body = (model) => ({ model, messages: [{ role: "user", content: [{ type: "text", text: "what is in this picture" }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] }], max_tokens: 64 });
  for (const model of ["anthropic/claude-opus-5.5", "anthropic/claude-haiku-4.5", "openai/gpt-4.1-mini", "openai/gpt-4o-mini", "google/gemini-4-neon"]) {
    let d1 = null, d3 = null;
    try { const b = body(model); d1 = promptTokensFor(b, tier, 1) - promptTokensFor(b, tier, 0); d3 = promptTokensFor(b, tier, 3) - promptTokensFor(b, tier, 0); } catch (e) { d1 = `threw ${e.message}`; }
    // A family whose tokenizer the estimate scales for carries that factor on the whole prompt, images included: never under the figure.
    ok(Number.isFinite(d1) && d1 >= imageTokensFor(model) && d1 <= imageTokensFor(model) * 1.5 && Math.abs(d3 - 3 * d1) <= 3, `${model}: each image adds at least its family's figure to the prompt estimate (${d1} for one, ${d3} for three, figure ${imageTokensFor(model)})`);
  }
}

// ---- the patch families with no budget at the provider's default level ----------
// Published rule (same source, same day): 32 px patches times 1.2; "low" fits
// 512 x 512; "high" fits 2048 x 2048 and 2,500 patches; with no level, "auto"
// or "original" the image is read at its own size, up to 30,000 patches.
{
  const T = await import("../src/tools/image-input-tokens.js");
  const { imageTokensOfBody, applyImageDetailDefault } = await import("../src/tools/llm-gateway-kit.js");
  const { validateResponsesRequest } = await import("../src/tools/llm-responses-kit.js");
  const { deflateSync, crc32 } = await import("node:zlib");
  // A real PNG of a chosen size (one row repeated), and a GIF and WebP header.
  const png = (w, h) => {
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td) >>> 0); return Buffer.concat([len, td, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 1; ihdr[9] = 0;
    const raw = Buffer.alloc((Math.ceil(w / 8) + 1) * h);
    return `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64")}`;
  };
  const gif = (w, h) => { const b = Buffer.alloc(16); b.write("GIF89a", 0, "latin1"); b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8); return `data:image/gif;base64,${b.toString("base64")}`; };
  const s = (u) => { const z = T.inlineImageSize(u); return z ? `${z.width}x${z.height}` : null; };
  ok(s(png(640, 480)) === "640x480" && s(png(6000, 4000)) === "6000x4000" && s(gif(300, 200)) === "300x200", "an inline PNG or GIF is read for its declared size, from its header");
  ok(s("https://example.com/a.png") === null && s("data:image/png;base64,AAAA") === null && s("data:text/html;base64,AAAA") === null && s(null) === null && s(`data:image/png;base64,${"A".repeat(2_000_000)}`) === null, "a link, a broken picture and a non-image have no size, and nothing throws");
  // The arithmetic, recomputed from the published terms.
  ok(T.patchesAt("low", 6000, 4000) === 16 * 11 && T.patchesAt("low", 100, 100) === 16 && T.patchesAt("high", 640, 480) === 20 * 15 && T.patchesAt("original", 640, 480) === 300, "a small image is counted in its own 32 px patches at every level, never enlarged");
  ok(T.patchesAt("high", 6000, 4000) <= 2500 && T.patchesAt("high", 6000, 4000) >= 2300 && T.patchesAt("original", 6000, 4000) === 188 * 125, `a large image is held to 2,500 patches at high and read whole at its own size (${T.patchesAt("high", 6000, 4000)}, ${T.patchesAt("original", 6000, 4000)})`);
  ok(T.patchesAt("original", 20000, 20000) <= 30000 && T.patchesAt("original", 20000, 20000) >= 29000 && T.patchesAt("high", 0, 0) === 2500 && T.patchesAt("bogus", 640, 480) === 300, "the per-image limit caps the provider's own size, and an unknown size is the level's most");
  for (const model of ["openai/gpt-6-luna", "openai/gpt-6.1-terra", "openai/gpt-6-astra", "openai/gpt-5.6-sol"]) {
    ok(T.patchFamilyOf(model)?.multiplier === 1.2 && imageTokensFor(model) === 36000, `${model}: a patch family, whose most for an image of unknown level and size is 30,000 patches x 1.2`);
  }
  ok(T.patchFamilyOf("openai/gpt-5-mini") === null && T.patchFamilyOf("anthropic/claude-opus-5.5") === null && imageTokensFor("openai/gpt-5") === DEFAULT_IMAGE_TOKENS, "the budgeted and tile families are not patch families");
  // The chat wire names the default level and prices what it sends.
  const M = "openai/gpt-6-luna";
  const part = (url, detail) => ({ type: "image_url", image_url: { url, ...(detail ? { detail } : {}) } });
  const msgs = (...parts) => [{ role: "user", content: [{ type: "text", text: "describe" }, ...parts] }];
  const named = applyImageDetailDefault(M, msgs(part(png(640, 480)), part("https://example.com/big.jpg"), part(png(6000, 4000), "auto"), part(png(6000, 4000), "low")));
  ok(JSON.stringify(named[0].content.slice(1).map((b) => b.image_url.detail)) === JSON.stringify(["high", "high", "auto", "low"]), "an image with no level is sent at high; a level the caller named is kept");
  const untouched = msgs(part(png(640, 480)));
  ok(applyImageDetailDefault("anthropic/claude-opus-5.5", untouched) === untouched && applyImageDetailDefault(M, msgs(part(png(64, 64), "high")))[0].content[1].image_url.detail === "high" && untouched[0].content[1].image_url.detail === undefined, "another family's body is returned as it is, and the caller's own object is never changed");
  const tok = (m) => imageTokensOfBody({ model: M, messages: m }, m[0].content.length - 1);
  ok(tok(applyImageDetailDefault(M, msgs(part(png(640, 480))))) === Math.ceil(300 * 1.2), `a small inline image is priced at its own patches (${tok(applyImageDetailDefault(M, msgs(part(png(640, 480)))))} tokens)`);
  ok(tok(applyImageDetailDefault(M, msgs(part("https://example.com/big.jpg")))) === 3000, "a linked image sent at high is estimated at the most high allows: its patch budget times the multiplier");
  ok(tok(msgs(part(png(6000, 4000), "auto"))) === Math.ceil(188 * 125 * 1.2) && tok(msgs(part("https://example.com/big.jpg", "auto"))) === 36000 && tok(msgs(part(png(6000, 4000), "low"))) === Math.ceil(176 * 1.2), "a caller who asks for the image's own size is quoted for it; low is low");
  ok(tok(msgs(part("https://example.com/big.jpg"))) === 36000, "a part that reaches the estimate with no level named is priced at the provider's own size, never under");
  ok(imageTokensOfBody({ model: M, messages: [] }, 2) === 72000 && imageTokensOfBody({ model: "anthropic/claude-opus-5.5", messages: msgs(part(png(64, 64))) }, 1) === 4784 && imageTokensOfBody({ model: M }, 0) === 0, "an image the body does not hold is the family's most; another family keeps its figure");
  // A size a caller writes on a part never lowers the estimate: the picture's
  // own header is read when it rides in the request, and a link is the level's most.
  const sized = (url, detail, w, h) => ({ type: "image_url", image_url: { url, ...(detail ? { detail } : {}) }, w, h });
  const big = png(4096, 4096);
  ok(tok(msgs(sized(big, "high", 1, 1))) === tok(msgs(part(big, "high"))) && tok(msgs(sized(big, "auto", 1, 1))) === Math.ceil(128 * 128 * 1.2) && tok(msgs(sized(big, "low", 1, 1))) === Math.ceil(256 * 1.2), `a large inline picture labelled 1x1 is priced at its real size (${tok(msgs(sized(big, "auto", 1, 1)))} tokens at auto)`);
  ok(tok(msgs(sized(png(640, 480), "auto", 6000, 4000))) === Math.ceil(188 * 125 * 1.2) && tok(msgs(sized(png(640, 480), "auto", 320, 240))) === Math.ceil(300 * 1.2), "a declared size above the picture's raises the estimate; one below it changes nothing");
  ok(tok(msgs(sized("https://example.com/big.jpg", "high", 1, 1))) === 3000 && tok(msgs(sized("https://example.com/big.jpg", "auto", 1, 1))) === 36000 && tok(msgs(sized("data:image/png;base64,AAAA", "auto", 1, 1))) === 36000, "a link, or a picture whose header cannot be read, labelled 1x1 is priced at the level's most");
  ok(tok(msgs({ type: "input_image", detail: "high", w: 640, h: 480 })) === Math.ceil(300 * 1.2) && tok(msgs({ type: "image", w: 640, h: 480 })) === Math.ceil(300 * 1.2) && tok(msgs({ type: "image" })) === 36000, "a server-built probe, which holds no url, is priced at the size it carries");
  // One level per image, the same for the estimate and the wire: a block-level
  // `detail` beside image_url is never the level (only a probe, which holds no
  // url, names it there), and the chat wire sends exactly the level priced.
  {
    const huge = png(4000, 4000);
    const lvl = (iu, blk) => ({ type: "image_url", image_url: { url: huge, ...(iu === undefined ? {} : { detail: iu }) }, ...(blk === undefined ? {} : { detail: blk }) });
    const withoutBlock = (p) => { const { detail: _d, ...r } = p; return r; };
    ok(tok(msgs(lvl(null, "low"))) === tok(msgs(lvl(undefined))) && tok(msgs(lvl(null, "low"))) === Math.ceil(125 * 125 * 1.2), `a block-level low beside image_url.detail null is not the level: priced at the provider's own size (${tok(msgs(lvl(null, "low")))} tokens, not ${tok(msgs(lvl("low")))})`);
    const sent = applyImageDetailDefault(M, msgs(lvl(null, "low")))[0].content[1];
    ok(sent.image_url.detail === "high" && !Object.hasOwn(sent, "detail") && tok(msgs(sent)) === tok(msgs(lvl("high"))), `the chat wire sends that part at high with no block-level detail, and prices high (${JSON.stringify({ detail: sent.image_url.detail, block: sent.detail })})`);
    let classOk = true, why = "";
    for (const iu of [undefined, null, "low", "high", "auto", "original", "bogus", 3, ""]) for (const blk of [undefined, null, "low", "high", "auto"]) {
      const raw = lvl(iu, blk);
      const wire = applyImageDetailDefault(M, msgs(raw))[0].content[1];
      const want = T.DETAILS.has(iu) ? iu : "high";
      // What goes out names one valid level in image_url, no block level, and is priced at exactly that level;
      // a body priced before that (another link's model) is priced from image_url alone, never from the block.
      if (wire.image_url.detail !== want || Object.hasOwn(wire, "detail") || T.sentDetailOf(wire) !== want || tok(msgs(wire)) !== tok(msgs(lvl(want))) || tok(msgs(raw)) !== tok(msgs(withoutBlock(raw)))) { classOk = false; why = `${JSON.stringify(iu)}/${JSON.stringify(blk)}`; break; }
    }
    ok(classOk, `every image_url.detail x block-level detail pair goes out at one valid level, priced at that level, and a block-level value never moves the price (${why || "all pairs"})`);
    ok(tok(msgs({ type: "input_image", detail: "low", w: 4000, h: 4000 })) === Math.ceil(256 * 1.2) && tok(msgs({ type: "input_image", detail: null, w: 4000, h: 4000 })) === Math.ceil(125 * 125 * 1.2), "a probe, which holds no image_url, keeps its block-level level; a null one is the provider's own size");
  }
  // The chat wire's own validation is where the default is written.
  try {
    const { validateRequest } = await import("../src/tools/llm-gateway-kit.js");
    const caller = msgs(part("https://example.com/big.jpg"), part(png(640, 480), "low"));
    const v = validateRequest({ model: M, messages: caller, max_tokens: 64 }, "v1-chat-metered", { clamp: false });
    const levels = v.messages[0].content.slice(1).map((b) => b.image_url.detail);
    ok(JSON.stringify(levels) === JSON.stringify(["high", "low"]) && caller[0].content[1].image_url.detail === undefined && imageTokensOfBody(v, 2) === 3000 + Math.ceil(16 * 12 * 1.2), `a validated chat body on a patch family goes out at high where no level was named (${JSON.stringify(levels)})`);
    const forged = validateRequest({ model: M, messages: msgs(sized(big, undefined, 1, 1), sized("https://example.com/big.jpg", "auto", 1, 1)), max_tokens: 64 }, "v1-chat-metered", { clamp: false });
    ok(imageTokensOfBody(forged, 2) === tok(msgs(part(big, "high"))) + 36000, `a validated chat body's caller-written w/h does not lower its quote (${imageTokensOfBody(forged, 2)})`);
    const blockLow = validateRequest({ model: M, messages: msgs({ type: "image_url", image_url: { url: png(4000, 4000), detail: null }, detail: "low" }, { type: "image_url", image_url: { url: png(4000, 4000), detail: "high" }, detail: "low" }), max_tokens: 64 }, "v1-chat-metered", { clamp: false });
    const out = blockLow.messages[0].content.slice(1);
    ok(out.every((b) => b.image_url.detail === "high" && !Object.hasOwn(b, "detail")) && imageTokensOfBody(blockLow, 2) === 2 * tok(msgs(part(png(4000, 4000), "high"))), `a validated chat body sends a block-level-low part at the high it is priced at (${imageTokensOfBody(blockLow, 2)} tokens, ${JSON.stringify(out.map((b) => [b.image_url.detail, b.detail]))})`);
    const other = validateRequest({ model: "anthropic/claude-haiku-5.5", messages: msgs(part("https://example.com/a.png")), max_tokens: 64 }, "v1-chat-metered", { clamp: false });
    ok(other.messages[0].content[1].image_url.detail === undefined, "a validated chat body on another family names no level");
  } catch (e) { ok(false, `the chat wire validated (${e.message})`); }
  // The Responses wire: the same default, and the probe keeps the level and the size.
  try {
    const r = validateResponsesRequest({ model: M, input: [{ role: "user", content: [{ type: "input_text", text: "describe" }, { type: "input_image", image_url: png(640, 480) }, { type: "input_image", image_url: "https://example.com/big.jpg", detail: "low" }] }], max_output_tokens: 64 }, "v1-chat-metered");
    const sent = r.body.input[0].content.filter((p) => p.type === "input_image").map((p) => p.detail);
    ok(JSON.stringify(sent) === JSON.stringify(["high", "low"]) && imageTokensOfBody(r.probe, r.imageCount) === Math.ceil(300 * 1.2) + Math.ceil(256 * 1.2) && !JSON.stringify(r.probe).includes("base64"), `the Responses wire sends high where none is named and its probe prices the level and size, holding no picture (${JSON.stringify(sent)}, ${imageTokensOfBody(r.probe, r.imageCount)})`);
    const o = validateResponsesRequest({ model: "anthropic/claude-haiku-5.5", input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png" }] }], max_output_tokens: 64 }, "v1-chat-metered");
    ok(o.body.input[0].content[0].detail === undefined, "on another family the Responses wire names no level");
  } catch (e) { ok(false, `the Responses wire validated (${e.message})`); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
