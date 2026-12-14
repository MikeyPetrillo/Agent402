// Google's native generateContent wire (src/tools/llm-gemini-kit.js) - offline.
//
// This wire is a TRANSLATION, not a relay: OpenRouter answers 404 on every
// spelling of /v1beta/models/<model>:generateContent (probed live 2026-09-18),
// so the kit maps Gemini's shape onto the chat wire and back. That makes the
// translation the whole product, and the two things worth pinning are that it
// is FAITHFUL (a Google SDK's request survives the round trip) and that it is
// DETERMINISTIC (the metered gate and the handler's own belt both quote the
// translated body, so a translation that wobbled would refuse a call rather
// than mis-charge it - but it must not wobble).
//
//   node scripts/test-llm-gemini-kit.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
const {
  LLM_GEMINI_TOOLS, GEMINI_PATH_BY_TIER, GEMINI_TIER_BY_PATH,
  geminiToChat, chatToGemini, meteredGeminiQuoteUsd,
} = await import("../src/tools/llm-gemini-kit.js");
const { TIERS } = await import("../src/tools/llm-gateway-kit.js");
const { repointToGeminiWire } = await import("../src/tools/llm-gemini-kit.js");
const { costsOrStandIn } = await import("./lib/stand-in-costs.js");
const COSTS = costsOrStandIn("test-llm-gemini-kit");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };
const throws = (fn, frag, m) => { let e = null; try { fn(); } catch (x) { e = x; } ok(e && String(e.message).includes(frag), `${m} (${e ? String(e.message).slice(0, 90) : "no throw"})`); };
const M = "openai/gpt-4o-mini";

// ---- registration ----
ok(LLM_GEMINI_TOOLS.length === 6, "six tools, one per chat tier");
ok(Object.keys(GEMINI_PATH_BY_TIER).at(-1) === "v1-chat-metered", "metered is LAST (the TIERS ordering rule)");
ok(LLM_GEMINI_TOOLS.every((t) => t.category === "llm" && typeof t.handler === "function" && t.discovery?.inputSchema?.required?.includes("contents")), "every tool is an llm route with a handler and a contents-required schema");
ok(LLM_GEMINI_TOOLS.filter((t) => typeof t.quote === "function").length === 1, "only the metered tier carries a per-request quote function");
ok(Object.entries(GEMINI_TIER_BY_PATH).every(([p, t]) => GEMINI_PATH_BY_TIER[t] === p), "the path<->tier maps are inverses");
ok(LLM_GEMINI_TOOLS.every((t) => !/—/.test(t.description + t.name)), "no em dashes in tool copy");

// ---- request translation ----
{
  const { chat } = geminiToChat({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }, M);
  ok(chat.messages.length === 1 && chat.messages[0].role === "user" && chat.messages[0].content === "hi", "a plain user turn becomes one OpenAI user message");
}
{
  const { chat } = geminiToChat({ contents: [{ parts: [{ text: "hi" }] }] }, M);
  ok(chat.messages[0].role === "user", "a turn with no role defaults to user, as Gemini does");
}
{
  const { chat } = geminiToChat({
    systemInstruction: { parts: [{ text: "be terse" }] },
    contents: [{ role: "user", parts: [{ text: "a" }] }, { role: "model", parts: [{ text: "b" }] }, { role: "user", parts: [{ text: "c" }] }],
  }, M);
  ok(chat.messages.map((m) => m.role).join(",") === "system,user,assistant,user", "systemInstruction leads and `model` maps to `assistant`");
}
{
  const { chat } = geminiToChat({ contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: {
    maxOutputTokens: 64, temperature: 0.2, topP: 0.9, stopSequences: ["END"], responseMimeType: "application/json",
  } }, M);
  ok(chat.max_tokens === 64 && chat.temperature === 0.2 && chat.top_p === 0.9, "generationConfig maps onto the chat fields");
  ok(JSON.stringify(chat.stop) === '["END"]' && chat.response_format.type === "json_object", "stopSequences and a JSON responseMimeType carry through");
}
{
  const { chat } = geminiToChat({ contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { responseSchema: { type: "object" } } }, M);
  ok(chat.response_format?.type === "json_schema" && chat.response_format.json_schema.schema.type === "object", "responseSchema becomes a json_schema response_format");
}
{
  const { chat, images } = geminiToChat({ contents: [{ role: "user", parts: [{ text: "what is this" }, { inlineData: { mimeType: "image/png", data: "AAA" } }] }] }, M);
  ok(images === 1 && Array.isArray(chat.messages[0].content) && chat.messages[0].content[1].image_url.url === "data:image/png;base64,AAA", "inline image data becomes a data-URI image part and is COUNTED (the clamp bills images flat)");
}
{
  const { chat } = geminiToChat({
    contents: [{ role: "user", parts: [{ text: "weather?" }] },
      { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "NYC" } } }] },
      { role: "function", parts: [{ functionResponse: { name: "get_weather", response: { f: 70 } } }] }],
    tools: [{ functionDeclarations: [{ name: "get_weather", description: "w", parameters: { type: "object" } }] }],
    toolConfig: { functionCallingConfig: { mode: "ANY" } },
  }, M);
  ok(chat.messages[1].tool_calls[0].function.name === "get_weather" && chat.messages[1].tool_calls[0].function.arguments === '{"city":"NYC"}', "a functionCall turn becomes an assistant tool_call with JSON arguments");
  ok(chat.messages[2].role === "tool" && chat.messages[2].tool_call_id === "get_weather", "a functionResponse turn becomes a tool message keyed by the function NAME (Gemini has no call id)");
  ok(chat.tools[0].function.name === "get_weather" && chat.tool_choice === "required", "functionDeclarations become tools and mode ANY becomes tool_choice required");
}

// ---- refusals: a dropped field is a buyer believing they set something ----
throws(() => geminiToChat({ contents: [] }, M), "non-empty array", "empty contents refused");
throws(() => geminiToChat({ contents: [{ parts: [{ text: "x" }] }], safetySettings: [{}] }, M), "safetySettings", "safetySettings refused by name, not ignored");
throws(() => geminiToChat({ contents: [{ parts: [{ text: "x" }] }], generationConfig: { topK: 5 } }, M), "topK", "topK refused");
throws(() => geminiToChat({ contents: [{ parts: [{ text: "x" }] }], generationConfig: { candidateCount: 2 } }, M), "candidateCount", "candidateCount > 1 refused (it multiplies upstream cost)");
throws(() => geminiToChat({ contents: [{ parts: [{ text: "x" }] }], generationConfig: { thinkingConfig: {} } }, M), "thinkingConfig", "thinkingConfig refused with a pointer to the tiers");
throws(() => geminiToChat({ contents: [{ parts: [{ text: "x" }] }], generationConfig: { responseMimeType: "text/csv" } }, M), "responseMimeType", "an unsupported responseMimeType is refused");
throws(() => geminiToChat({ contents: [{ parts: [{ inlineData: { mimeType: "audio/mp3", data: "A" } }] }] }, M), "image/", "non-image inlineData refused");
throws(() => geminiToChat({ contents: [{ parts: [{ text: "x" }] }], tools: [{ googleSearch: {} }] }, M), "functionDeclarations", "a Google server tool is refused: this wire serves client function tools only");
throws(() => geminiToChat({ contents: [{ parts: [{ text: "x" }] }], cachedContent: "x" }, M), "cachedContent", "server-side context caching refused");

// ---- response translation ----
{
  const g = chatToGemini({ choices: [{ message: { content: "yo" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }, model: "srv" }, M);
  ok(g.candidates[0].content.role === "model" && g.candidates[0].content.parts[0].text === "yo", "content becomes a model turn with a text part");
  ok(g.candidates[0].finishReason === "STOP" && g.usageMetadata.promptTokenCount === 3 && g.usageMetadata.totalTokenCount === 5, "finishReason and usageMetadata carry Gemini's own names");
  ok(g.modelVersion === "srv", "modelVersion reports what actually served, not what was asked for");
}
{
  const g = chatToGemini({ choices: [{ message: { content: null, tool_calls: [{ function: { name: "f", arguments: '{"a":1}' } }] }, finish_reason: "tool_calls" }] }, M);
  ok(g.candidates[0].content.parts[0].functionCall.name === "f" && g.candidates[0].content.parts[0].functionCall.args.a === 1, "tool_calls become functionCall parts with parsed args");
  ok(g.candidates[0].finishReason === "STOP", "a tool-call finish is STOP on this wire, as Gemini reports it");
}
ok(chatToGemini({ choices: [{ message: { content: "x" }, finish_reason: "length" }] }, M).candidates[0].finishReason === "MAX_TOKENS", "length maps to MAX_TOKENS");
ok(chatToGemini({ choices: [{ message: { content: "x" }, finish_reason: "content_filter" }] }, M).candidates[0].finishReason === "SAFETY", "content_filter maps to SAFETY");
ok(chatToGemini({}, M).candidates[0].finishReason === "FINISH_REASON_UNSPECIFIED", "an unreadable upstream shape yields Gemini's own unspecified reason, never an invented STOP");
{
  const g = chatToGemini({ choices: [{ message: { content: "x" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, cost: 0.004, is_byok: false } }, M);
  ok(!JSON.stringify(g).includes("0.004") && !JSON.stringify(g).includes("is_byok"), "the upstream bill never reaches the buyer through this wire");
}

// ---- metered quoting is deterministic and matches the chat wire ----
{
  const body = { contents: [{ role: "user", parts: [{ text: "hi" }] }], model: "openai/gpt-4o" };
  const a = meteredGeminiQuoteUsd(body), b = meteredGeminiQuoteUsd(body);
  ok(a.usd === b.usd && a.usd > 0, "the same body quotes the same price twice");
  const big = meteredGeminiQuoteUsd({ contents: [{ role: "user", parts: [{ text: "word ".repeat(4000) }] }], model: "openai/gpt-4o" });
  // On the placeholder rates both bodies quote the floor, so the comparison reads the real table.
  COSTS.rate("a longer prompt quotes more than a short one", () => ok(big.usd > a.usd, "a longer prompt quotes more (the price is read from the body, not the route)"));
  ok(meteredGeminiQuoteUsd({ contents: [] }).invalid === true && meteredGeminiQuoteUsd({ contents: [] }).usd === TIERS["v1-chat-metered"].price,
    "an invalid body quotes the floor and never throws: the handler's own 400 refuses it, uncharged");
}
{
  // The model in the body is what the alias rewrite folds in from the path.
  const withModel = meteredGeminiQuoteUsd({ contents: [{ role: "user", parts: [{ text: "hi" }] }], model: "openai/gpt-4o" });
  const noModel = meteredGeminiQuoteUsd({ contents: [{ role: "user", parts: [{ text: "hi" }] }] });
  ok(withModel.usd !== noModel.usd || TIERS["v1-chat-metered"].defaultModel === "openai/gpt-4o",
    "the path's model drives the quote (a different model quotes a different price)");
}

// ---- streaming is refused by name, not silently served non-streamed ----
{
  let e = null;
  try { await LLM_GEMINI_TOOLS[0].handler({ contents: [{ parts: [{ text: "x" }] }], stream: true }, null); } catch (x) { e = x; }
  ok(e && /Streaming is not served/.test(e.message), "a streaming request is refused with a pointer to a wire that streams");
}

// ---- a cross-tier error must not send a Google SDK to a wire it cannot speak ----
// Found by driving the real wire against a real upstream: asking the nano tier
// for a base-tier model answered "call /v1/chat/completions", which is correct
// about the tier and useless to a caller holding a Google client.
{
  const msg = 'Model "google/gemini-3.5-flash-lite" is served by the v1-chat tier - call /v1/chat/completions (price $0.02/call), or /v1/metered/chat/completions (the same model, quoted per request from $0.001) instead.';
  const out = repointToGeminiWire(msg);
  ok(out.includes("/v1/gemini") && out.includes("/v1/metered/gemini"), "both chat paths are re-pointed at the same tier's Gemini route");
  ok(!out.includes("chat/completions"), "no chat path survives in a message this wire returns");
  ok(repointToGeminiWire("nothing to rewrite") === "nothing to rewrite", "a message naming no chat path is returned unchanged");
  ok(repointToGeminiWire("try /v1/grounded/chat/completions").includes("/v1/grounded/chat/completions"),
    "a tier with NO Gemini twin keeps its chat path: that is genuinely the only place the model is served");
}

// ---- the path alias must not be a regex (CodeQL js/polynomial-redos, high) ----
// The first cut split the Google-shaped path with a lazy prefix before a
// literal the caller can repeat, which backtracks quadratically on
// "/v1beta/models/" x N - and req.path is caller-controlled on an
// unauthenticated route. Pinned from source, because the safe version is
// defined by what it does NOT contain.
{
  const { readFileSync } = await import("node:fs");
  const server = serverSource();
  const fn = server.slice(server.indexOf("export function geminiAliasParts"), server.indexOf("app.use((req, _res, next) => {", server.indexOf("export function geminiAliasParts")));
  ok(fn.length > 0 && !/\/\^|RegExp|\.exec\(|\.match\(/.test(fn), "the path alias uses no regex at all, so it cannot be made to backtrack");
  ok(/indexOf\(GEMINI_MARK\)/.test(fn) && /endsWith\(GEMINI_SUFFIX\)/.test(fn), "it splits with linear indexOf/endsWith");
  ok(/GEMINI_PATH_MAX/.test(fn), "and bounds the length before scanning");
  ok(!/GEMINI_ALIAS_RE/.test(server), "the backtracking constant is gone, not merely unused");
}

// ---- price by model on the Gemini wire (2026-09-22) ------------------------
// The wire hands the chat tier's own handler the translated body and the SAME
// request, so the stash its tierQuote sets is what lets the chat handler serve
// the model's home tier. The model it prices must be the one it translates.
{
  const byT = (t) => LLM_GEMINI_TOOLS.find((x) => x.slug === `${t}-gemini`);
  const baseG = byT("v1-chat"), nanoG = byT("v1-chat-nano");
  const OPUS = "anthropic/claude-opus-5";
  const contents = [{ role: "user", parts: [{ text: "hi" }] }];
  ok(typeof baseG.tierQuote === "function" && typeof baseG.quote !== "function" && typeof byT("v1-chat-auto").tierQuote !== "function" && typeof byT("v1-chat-metered").tierQuote !== "function", "flat Gemini routes carry tierQuote (never quote); auto and metered do not");
  ok(baseG.tierQuote({ model: "models/claude-opus-5", contents }) === TIERS["v1-chat-premium"].price && baseG.tierQuote({ contents }) === TIERS["v1-chat"].price, "base Gemini route: a premium model (Google-shaped path form) quotes premium; the tier default keeps base");
  ok(nanoG.tierQuote({ model: OPUS, contents }) === TIERS["v1-chat-premium"].price, "nano Gemini route + premium model quotes premium");
  process.env.OPENROUTER_API_KEY = "test-key";
  const pbmReal = globalThis.fetch;
  let pbmSeen = [];
  globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); pbmSeen.push(b); return { ok: true, status: 200, text: async () => JSON.stringify({ id: "g", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }), headers: { get: () => "application/json" } }; };
  const reqAt = (usd) => ({ header: () => undefined, headers: {}, ip: "127.0.0.1", ...(usd == null ? {} : { __meteredQuoteUsd: usd }) });
  try {
    pbmSeen = [];
    const out = await baseG.handler({ model: OPUS, contents }, reqAt(0.5)).catch((e) => ({ threw: `${e?.statusCode} ${e?.message}` }));
    ok(JSON.stringify(pbmSeen[0]?.provider?.max_price) === JSON.stringify(TIERS["v1-chat-premium"].maxPrice) && out.agent402_tier?.served === "v1-chat-premium" && out.agent402_tier?.route === "/v1/gemini", `served as premium through the chat handler, disclosed on this wire (${JSON.stringify(out.agent402_tier)})`);
    pbmSeen = [];
    let e = null; try { await baseG.handler({ model: OPUS, contents }, reqAt(0.02)); } catch (x) { e = x; }
    ok(e?.statusCode === 400 && e.message.includes("/v1/premium/gemini") && pbmSeen.length === 0, "gated at the base price: the 400 re-pointed at the premium Gemini route, nothing sent upstream");
    // model "auto" (2026-09-29): quoted and served as the auto tier, router disclosure carried on this wire
    ok(baseG.tierQuote({ model: "auto", contents }) === TIERS["v1-chat-auto"].price && baseG.tierQuote({ model: "models/auto", contents }) === TIERS["v1-chat-auto"].price, "model \"auto\" (body or Google-shaped path) quotes the auto price");
    pbmSeen = [];
    const au = await baseG.handler({ model: "auto", contents, generationConfig: { maxOutputTokens: 3000 } }, reqAt(TIERS["v1-chat-auto"].price));
    ok(pbmSeen[0]?.max_tokens <= TIERS["v1-chat-auto"].maxTokens && au.agent402_router?.quality === "balanced" && au.agent402_tier?.served === "v1-chat-auto" && au.agent402_tier?.route === "/v1/gemini", `auto body served under auto caps with agent402_router (${pbmSeen[0]?.model}, max_tokens ${pbmSeen[0]?.max_tokens})`);
    pbmSeen = [];
    let ae = null; try { await baseG.handler({ model: "auto", contents }, undefined); } catch (x) { ae = x; }
    ok(ae?.statusCode === 400 && ae.message.includes("/v1/auto/gemini") && pbmSeen.length === 0, "not gated at the auto price: 400 re-pointed at /v1/auto/gemini, nothing sent upstream");
  } finally { globalThis.fetch = pbmReal; delete process.env.OPENROUTER_API_KEY; }
}

// ---- the Gemini wire defaults to Gemini (2026-10-21) ------------------------
// A Google GenAI SDK pointed here without a model was answered by the chat
// wire's default (claude-opus-5 on premium, gpt-4o on pro). Each flat and
// metered tier now defaults to a current Gemini model it admits itself, so the
// call is priced and served at the route's own tier; the auto tier routes.
{
  const { GEMINI_DEFAULT_MODEL_BY_TIER, modelOf } = await import("../src/tools/llm-gemini-kit.js");
  const { tierAllows, canonicalModel, reasoningProfile, smallBudgetEffort, defaultReasoningFor } = await import("../src/tools/llm-gateway-kit.js");
  const byT = (t) => LLM_GEMINI_TOOLS.find((x) => x.slug === `${t}-gemini`);
  const contents = [{ role: "user", parts: [{ text: "hi" }] }];
  ok(GEMINI_DEFAULT_MODEL_BY_TIER["v1-chat-auto"] === undefined && modelOf({ contents }, "v1-chat-auto") === undefined, "the auto Gemini route keeps routing (no default model)");
  for (const tier of Object.keys(GEMINI_PATH_BY_TIER).filter((t) => t !== "v1-chat-auto")) {
    const m = GEMINI_DEFAULT_MODEL_BY_TIER[tier];
    ok(typeof m === "string" && m.startsWith("google/gemini-") && canonicalModel(m) === m, `${tier}: the Gemini default is a canonical Gemini id (${m})`);
    ok(tierAllows(tier, m), `${tier}: the tier admits its own Gemini default`);
    ok(modelOf({ contents }, tier) === m && modelOf({ contents, model: "models/gemini-3.5-flash-lite" }, tier) === "google/gemini-3.5-flash-lite", `${tier}: no model serves the default; a named model is still served as named`);
    const g = byT(tier);
    if (g.tierQuote) ok(g.tierQuote(g.discovery.input) === TIERS[tier].price, `${tier}: the published example quotes the route's own price`);
    ok(g.discovery.output.example.modelVersion === m && g.description.includes(m), `${tier}: the example answer and the description name the default`);
  }
  ok(GEMINI_DEFAULT_MODEL_BY_TIER["v1-chat-premium"] === "google/gemini-3.1-pro-preview", "premium serves Gemini's pro model");
  ok(/flash|pro/.test(GEMINI_DEFAULT_MODEL_BY_TIER["v1-chat-pro"]), "pro serves a Gemini flash or pro model");
  // The pro and premium defaults reason before they speak: their examples
  // leave room past the old 256-token budget.
  for (const tier of ["v1-chat-pro", "v1-chat-premium"]) {
    const n = byT(tier).discovery.input.generationConfig.maxOutputTokens;
    ok(reasoningProfile(GEMINI_DEFAULT_MODEL_BY_TIER[tier]) && n >= 1024 && n <= TIERS[tier].maxTokens, `${tier}: the example's budget (${n}) leaves room for a reasoning default`);
  }
  // Premium leaves a reasoning model at its own effort, except when the call's
  // budget is below the room the tier gives one: then it asks for "low".
  const P = GEMINI_DEFAULT_MODEL_BY_TIER["v1-chat-premium"];
  ok(smallBudgetEffort(P, "v1-chat-premium", 1024) === "low" && defaultReasoningFor(P, "v1-chat-premium", 1024)?.effort === "low", "premium, small budget: effort low");
  ok(defaultReasoningFor(P, "v1-chat-premium", TIERS["v1-chat-premium"].defaultMaxTokens) === null && defaultReasoningFor(P, "v1-chat-premium") === null, "premium at the tier default budget (or no budget known): the model's own effort");
  ok(smallBudgetEffort(P, "v1-chat-pro", 256) === null && smallBudgetEffort("deepseek/deepseek-chat", "v1-chat-premium", 256) === null, "small-budget effort is premium-only and reasoning-models-only");
  // Served end to end through the chat handler: the outbound call names the
  // default and, at the example's budget, carries effort low.
  process.env.OPENROUTER_API_KEY = "test-key";
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); seen.push(b); return { ok: true, status: 200, text: async () => JSON.stringify({ id: "g", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }), headers: { get: () => "application/json" } }; };
  try {
    const prem = byT("v1-chat-premium");
    const out = await prem.handler(prem.discovery.input, { header: () => undefined, headers: {}, ip: "127.0.0.1", __meteredQuoteUsd: TIERS["v1-chat-premium"].price });
    ok(seen[0]?.model === P && seen[0]?.max_tokens === 1024 && seen[0]?.reasoning?.effort === "low" && out.modelVersion === P && !out.agent402_tier, `premium example: served ${seen[0]?.model} at max_tokens ${seen[0]?.max_tokens}, effort ${seen[0]?.reasoning?.effort}, no cross-tier`);
    seen.length = 0;
    await prem.handler({ contents }, { header: () => undefined, headers: {}, ip: "127.0.0.1", __meteredQuoteUsd: TIERS["v1-chat-premium"].price });
    ok(seen[0]?.model === P && seen[0]?.max_tokens === TIERS["v1-chat-premium"].defaultMaxTokens && seen[0]?.reasoning === undefined, "premium, no budget sent: the tier default budget and the model's own effort");
    seen.length = 0;
    const pro = byT("v1-chat-pro");
    await pro.handler(pro.discovery.input, { header: () => undefined, headers: {}, ip: "127.0.0.1", __meteredQuoteUsd: TIERS["v1-chat-pro"].price });
    ok(seen[0]?.model === GEMINI_DEFAULT_MODEL_BY_TIER["v1-chat-pro"] && seen[0]?.reasoning?.effort === "low", `pro example: served ${seen[0]?.model} with effort ${seen[0]?.reasoning?.effort}`);
  } finally { globalThis.fetch = real; delete process.env.OPENROUTER_API_KEY; }
}

// ---- swaps named on this wire, as on the chat wire --------------------------
// The chat tier's handler is stubbed (no upstream): this wire carries an
// availability swap the chat handler names, names a retired id's successor
// itself on a tier that serves the model asked for, and names none on a
// router tier, which picks its own model whatever the body says.
{
  const { LLM_GATEWAY_TOOLS } = await import("../src/tools/llm-gateway-kit.js");
  const byT = (t) => LLM_GEMINI_TOOLS.find((x) => x.slug === `${t}-gemini`);
  const contents = [{ role: "user", parts: [{ text: "hi" }] }];
  const reply = (model, extra = {}) => ({ id: "g", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }, ...extra });
  const stubbed = [];
  const stub = (slug, fn) => { const t = LLM_GATEWAY_TOOLS.find((x) => x.slug === slug); stubbed.push([t, t.handler]); t.handler = fn; };
  try {
    const avail = { requested: "openai/gpt-5.6-terra", served: "openai/gpt-5.6-sol", reason: "the requested model is unavailable upstream; an available model served instead" };
    let seenChat = null;
    stub("v1-chat-premium", async (chat) => { seenChat = chat; return reply("openai/gpt-5.6-sol", { agent402_model_substituted: avail }); });
    const a = await byT("v1-chat-premium").handler({ model: "openai/gpt-5.6-terra", contents }, null);
    ok(JSON.stringify(a.agent402_model_substituted) === JSON.stringify(avail), `an availability swap the chat handler names is carried on this wire (${JSON.stringify(a.agent402_model_substituted)})`);
    stubbed.splice(0).forEach(([t, h]) => { t.handler = h; });

    stub("v1-chat-premium", async (chat) => { seenChat = chat; return reply(chat.model); });
    const r = await byT("v1-chat-premium").handler({ model: "models/openai/o4-mini", contents }, null);
    ok(seenChat?.model === "openai/gpt-5.6-terra" && r.agent402_model_substituted?.requested === "openai/o4-mini" && r.agent402_model_substituted.served === "openai/gpt-5.6-terra" && /retired upstream/.test(r.agent402_model_substituted.reason),
      `a retired id is served by its named successor and the swap is named (${JSON.stringify(r.agent402_model_substituted)})`);
    const plain = await byT("v1-chat-premium").handler({ model: "openai/gpt-5.6-terra", contents }, null);
    ok(plain.agent402_model_substituted === undefined, "control: a current id names no swap");
    stubbed.splice(0).forEach(([t, h]) => { t.handler = h; });

    ok(TIERS["v1-chat-auto"].router === true && GEMINI_PATH_BY_TIER["v1-chat-auto"], "setup: the auto tier is a router tier with a Gemini route");
    stub("v1-chat-auto", async () => reply("openai/gpt-5.6-sol"));
    const au = await byT("v1-chat-auto").handler({ model: "openai/o4-mini", contents }, null).catch((e) => ({ threw: e?.message }));
    ok(!au.threw && au.agent402_model_substituted === undefined, `a router tier names no retired-id swap: it serves the model it picks (${au.threw || JSON.stringify(au.agent402_model_substituted ?? null)})`);
  } finally { stubbed.forEach(([t, h]) => { t.handler = h; }); }
}

// ---- the metered fromInput: a body each metered wire answers ----
// The listing keep-alive buys a metered route with its fromInput, the body its
// 402 quotes at the list price. A model whose reasoning is mandatory spends a
// tiny output cap thinking and answers empty for length, a 502 that is never
// charged and never lists the route (the Gemini wire's default model at one
// token did exactly that). So every metered wire's fromInput resolves to a
// model whose reasoning is not mandatory, and its quote is inside the list price.
{
  const { METERED_FROM_INPUT, modelOf } = await import("../src/tools/llm-gemini-kit.js");
  const { LLM_GATEWAY_TOOLS, reasoningProfile } = await import("../src/tools/llm-gateway-kit.js");
  const { LLM_MESSAGES_TOOLS } = await import("../src/tools/llm-messages-kit.js");
  const { LLM_RESPONSES_TOOLS } = await import("../src/tools/llm-responses-kit.js");
  const metered = LLM_GEMINI_TOOLS.find((t) => t.slug === "v1-chat-metered-gemini");
  ok(metered?.fromInput === METERED_FROM_INPUT, "the metered Gemini route carries METERED_FROM_INPUT as its fromInput");
  const servedModel = (t) => (t.slug.endsWith("-gemini") ? modelOf(t.fromInput, "v1-chat-metered") : (t.fromInput.model ?? TIERS["v1-chat-metered"].defaultModel));
  const withFrom = [...LLM_GATEWAY_TOOLS, ...LLM_MESSAGES_TOOLS, ...LLM_RESPONSES_TOOLS, ...LLM_GEMINI_TOOLS].filter((t) => t.fromInput);
  ok(withFrom.length >= 4, `setup: every metered wire declares a fromInput (${withFrom.map((t) => t.slug).join(", ")})`);
  for (const t of withFrom) {
    const m = servedModel(t);
    ok(typeof m === "string" && reasoningProfile(m)?.mandatory !== true, `${t.slug}: its fromInput is served by ${m}, whose reasoning is not mandatory`);
  }
  // Control: the body this replaced (the wire's default model, one token) is what the rule refuses.
  const old = { contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { maxOutputTokens: 1 } };
  ok(reasoningProfile(modelOf(old, "v1-chat-metered"))?.mandatory === true, `control: the default-model body reads as mandatory reasoning (${modelOf(old, "v1-chat-metered")})`);
  const { chat } = geminiToChat(METERED_FROM_INPUT, modelOf(METERED_FROM_INPUT, "v1-chat-metered"));
  ok(chat.model === METERED_FROM_INPUT.model && chat.max_tokens === 16 && chat.messages.length === 1, "the fromInput translates to one turn on its named model with room for an answer");
  COSTS.rate("the metered Gemini fromInput quotes inside the list price", () => {
    const q = meteredGeminiQuoteUsd(METERED_FROM_INPUT);
    ok(!q.invalid && q.usd <= TIERS["v1-chat-metered"].price + 1e-12, "the metered Gemini fromInput quotes inside the list price (else the boot drops it and no keep-alive buys the route)");
  });
}

// ---- every metered fromInput names its model and reasons at most "minimal" ----
// Not mandatory is not enough: the chat, Messages and Responses wires' fromInput
// took the tier default (Claude Haiku 5.5, adaptive thinking) at one token, and
// the gateway sent it the tier's lowest effort, "low" (chat), or left it its
// own depth (Messages). Reasoning spent the cap and both answered an empty 502
// in the 2026-12-14 listing refresh, reproduced locally the same day; the
// bodies below answered 200. So each fromInput names its model (a tier default
// change cannot move it), the link reasons at most "minimal", and the cap
// leaves room for an answer.
{
  const { METERED_FROM_INPUT, modelOf } = await import("../src/tools/llm-gemini-kit.js");
  const { LLM_GATEWAY_TOOLS, METERED_CHAT_FROM_INPUT, defaultReasoningFor, meteredQuoteUsd } = await import("../src/tools/llm-gateway-kit.js");
  const { LLM_MESSAGES_TOOLS, METERED_MESSAGES_FROM_INPUT, meteredMessagesQuoteUsd } = await import("../src/tools/llm-messages-kit.js");
  const { LLM_RESPONSES_TOOLS, METERED_RESPONSES_FROM_INPUT, meteredResponsesQuoteUsd } = await import("../src/tools/llm-responses-kit.js");
  const T = "v1-chat-metered";
  // What one wire sends for its fromInput: the model, the cap and the reasoning.
  const wireOf = {
    chat: (b) => ({ model: b.model, cap: b.max_tokens, sent: b.reasoning ?? defaultReasoningFor(b.model ?? TIERS[T].defaultModel, T, b.max_tokens) }),
    responses: (b) => ({ model: b.model, cap: b.max_output_tokens, sent: b.reasoning ?? defaultReasoningFor(b.model ?? TIERS[T].defaultModel, T, b.max_output_tokens) }),
    // The Messages wire injects nothing on this tier: the body's own effort is what is sent.
    messages: (b) => ({ model: b.model, cap: b.max_tokens, sent: b.effort !== undefined ? { effort: b.effort } : b.thinking?.type === "disabled" ? { enabled: false } : "model-default" }),
    gemini: (b) => ({ model: b.model, cap: b.generationConfig?.maxOutputTokens, sent: defaultReasoningFor(modelOf(b, T), T, b.generationConfig?.maxOutputTokens) }),
  };
  const fits = (w) => typeof w.model === "string" && w.model !== "" && Number.isInteger(w.cap) && w.cap >= 16
    && (w.sent === null || w.sent?.enabled === false || w.sent?.effort === "minimal" || w.sent?.effort === "none");
  const rows = [
    ["v1-chat-metered", "chat", LLM_GATEWAY_TOOLS, METERED_CHAT_FROM_INPUT, (b) => meteredQuoteUsd(b)],
    ["v1-chat-metered-messages", "messages", LLM_MESSAGES_TOOLS, METERED_MESSAGES_FROM_INPUT, (b) => meteredMessagesQuoteUsd(b)],
    ["v1-chat-metered-responses", "responses", LLM_RESPONSES_TOOLS, METERED_RESPONSES_FROM_INPUT, (b) => meteredResponsesQuoteUsd(b)],
    ["v1-chat-metered-gemini", "gemini", LLM_GEMINI_TOOLS, METERED_FROM_INPUT, (b) => meteredGeminiQuoteUsd(b)],
  ];
  for (const [slug, wire, tools, body, quote] of rows) {
    const t = tools.find((x) => x.slug === slug);
    ok(t?.fromInput === body, `${slug} carries its named fromInput`);
    const w = wireOf[wire](body);
    ok(fits(w), `${slug}: its fromInput names ${w.model}, sends ${JSON.stringify(w.sent)} and a ${w.cap}-token cap (room to answer)`);
    COSTS.rate(`${slug} fromInput quotes inside the list price`, () => {
      const q = quote(body);
      ok(!q.invalid && q.usd <= TIERS[T].price + 1e-12, `${slug}: the fromInput quotes inside the list price (else the boot drops it and no keep-alive buys the route)`);
    });
  }
  // Every metered fromInput in the catalog is one of the four above.
  const all = [...LLM_GATEWAY_TOOLS, ...LLM_MESSAGES_TOOLS, ...LLM_RESPONSES_TOOLS, ...LLM_GEMINI_TOOLS].filter((t) => t.fromInput).map((t) => t.slug).sort();
  ok(all.join() === rows.map((r) => r[0]).sort().join(), `every LLM fromInput is held to the rule (${all.join(", ")})`);
  // Controls: the bodies the 2026-12-14 refresh bought fail the rule.
  ok(!fits(wireOf.chat({ messages: [{ role: "user", content: "hi" }], max_tokens: 1 })), "control: the replaced chat body (tier default, one token, effort low) fails the rule");
  ok(!fits(wireOf.messages({ messages: [{ role: "user", content: "hi" }], max_tokens: 1 })), "control: the replaced Messages body (tier default at its own depth, one token) fails the rule");
  ok(!fits(wireOf.responses({ input: "hi", max_output_tokens: 16 })), "control: the replaced Responses body (tier default, effort low) fails the rule");
  ok(!fits(wireOf.chat({ model: "google/gemini-3.1-flash-lite", messages: [], max_tokens: 1 })), "control: a one-token cap fails the rule on its own");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
