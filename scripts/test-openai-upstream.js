// OpenAI's models over OpenRouter, with OpenAI's own API as the fallback
// (src/tools/openai-upstream.js). Offline: every upstream is a stubbed fetch.
// Pins that a buyer reads the same answer and the same error text on either
// route, which failures are tried on the second one and which never are, and
// which requests keep to OpenAI's own API.
//
//   node scripts/test-openai-upstream.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
process.env.OPENAI_API_KEY = "sk-test-not-real";
process.env.OPENROUTER_API_KEY = "or-test-not-real";
process.env.TYPESAFE_API_KEY = "";
process.env.HARDCAP_OPENAI_CALLS = "100000";
const { setUpstreamCostsForTest } = await import("../src/upstream-costs.js");
setUpstreamCostsForTest({ models: [["fake/model", { prompt: 1, completion: 1 }]], embeddings: { "text-embedding-3-small": 0.001, "text-embedding-3-large": 0.001, "text-embedding-ada-002": 0.001 }, vendor: { decisions: { luna: 0.001, maxShare: 1 } } });
const { LLM_TOOLS } = await import("../src/tools/llm-kit.js");
const { EMBED_TOOLS } = await import("../src/tools/embed-kit.js");
const { IMAGE_GEN_TOOLS } = await import("../src/tools/image-gen-kit.js");
const { LLM_GATEWAY_TOOLS } = await import("../src/tools/llm-gateway-kit.js");
const { makeMultipartHandler } = await import("../src/tools/stt-kit.js");
const { decisions, judge } = await import("../src/tools/judge-kit.js");
const { refusalNamesMinors } = await import("../src/child-safety-events.js");
const { openAiRoutes, asOpenAiError, postOpenAi, openAiUpstreamReport, _resetOpenAiUpstreamForTest } = await import("../src/tools/openai-upstream.js");
const { takeHardCap, _resetHardCaps } = await import("../src/upstream-hard-caps.js");
const { __asPlaceForTest: inPlace } = await import("../src/provider-regions.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
console.warn = () => {};

const OR = "openrouter.ai", OA = "api.openai.com";
const realFetch = globalThis.fetch;
let calls = [], on = {};
const reply = (status, body, headers = {}) => () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const refused = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
const timedOut = () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); };
globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  const body = init.body instanceof FormData ? Object.fromEntries([...init.body].filter(([k]) => k !== "file")) : JSON.parse(init.body);
  calls.push({ host: u.host, path: u.pathname, body, headers: init.headers });
  if (!on[u.host]) throw new Error(`unexpected call to ${u.host}`);
  return on[u.host](body);
};
const run = async (routes, fn) => { calls = []; on = routes; try { return { out: await fn() }; } catch (err) { return { err }; } };
const hosts = () => calls.map((c) => c.host).join();
const tool = (list, slug) => list.find((t) => t.slug === slug).handler;
const req = { ip: "203.0.113.9", headers: {}, header: () => undefined };

const chatOA = { id: "x", model: "gpt-6-luna", choices: [{ message: { role: "assistant", content: "Hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
const chatOR = { ...chatOA, id: "gen-1", model: "openai/gpt-6-luna", provider: "OpenAI", usage: { ...chatOA.usage, cost: 0.001, is_byok: false, cost_details: {} } };
const chat = (extra = {}, slug = "llm") => () => tool(LLM_TOOLS, slug)({ messages: [{ role: "user", content: "hi" }], ...extra }, req);

try {
  {
    // OpenRouter hangs: three calls in a row fail, then every call goes direct
    // and is served, until the wait passes and one call tries OpenRouter again.
    let now = Date.now();
    _resetOpenAiUpstreamForTest(() => now);
    const hang = { [OR]: timedOut, [OA]: reply(200, chatOA) };
    for (let i = 0; i < 3; i++) { const r = await run(hang, chat()); ok(hosts() === OR && r.err, `hang ${i + 1}: a timeout may have been billed, so it is not sent again`); }
    for (let i = 0; i < 3; i++) { const r = await run(hang, chat()); ok(hosts() === OA && r.out && !r.err, `after three hangs a call goes direct and is served (${hosts()})`); }
    ok(openAiUpstreamReport().calls.hung === 3 && openAiUpstreamReport().calls.direct === 3 && !!openAiUpstreamReport().skippingOpenRouterUntil, "the operator view says so");
    now += 5 * 60_000 + 1;
    await run(hang, chat());
    ok(hosts() === OR, "after the wait one call tries OpenRouter");
    await run(hang, chat());
    ok(hosts() === OA, "it hung again, so the next goes direct");
    now += 5 * 60_000 + 1;
    await run({ [OR]: reply(200, chatOR) }, chat());
    await run({ [OR]: reply(200, chatOR) }, chat());
    ok(hosts() === OR, "once it answers, calls go over OpenRouter again");
    const key = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "";
    for (let i = 0; i < 4; i++) await run({ [OR]: timedOut }, chat());
    ok(hosts() === OR, "with no direct key every call keeps trying OpenRouter");
    process.env.OPENAI_API_KEY = key;
    _resetOpenAiUpstreamForTest();
    // Answers between hangs: never three in a row.
    for (let i = 0; i < 6; i++) await run(i % 2 ? { [OR]: reply(200, chatOR) } : hang, chat());
    await run({ [OR]: reply(200, chatOR) }, chat());
    ok(hosts() === OR, "hangs with answers between them leave the route alone");
    _resetOpenAiUpstreamForTest();
  }
  {
    // Both attempts share one timeout: the second gets what is left of it, and
    // an image is not started when most of its time has gone.
    const slow = (ms) => async () => { await new Promise((r) => setTimeout(r, ms)); return new Response("{}", { status: 502 }); };
    let left = null;
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => { left = ms; return realTimeout.call(AbortSignal, ms); };
    await run({ [OR]: slow(400), [OA]: reply(200, chatOA) }, () => postOpenAi("chat/completions", { model: "gpt-6-luna", body: {}, timeoutMs: 1000 }));
    ok(hosts() === `${OR},${OA}` && left <= 610 && left > 0, `the second attempt gets what is left of the one timeout (${left} ms of 1000)`);
    await run({ [OR]: slow(500), [OA]: reply(200, {}) }, () => postOpenAi("images/generations", { model: "gpt-image-2.6-flare", body: { prompt: "x" }, timeoutMs: 1000 }));
    ok(hosts() === OR, "an image half out of time is not started again");
    await run({ [OR]: slow(0), [OA]: reply(200, {}) }, () => postOpenAi("images/generations", { model: "gpt-image-2.6-flare", body: { prompt: "x" }, timeoutMs: 1000 }));
    ok(hosts() === `${OR},${OA}`, "control: an early failure is");
    AbortSignal.timeout = realTimeout;
    _resetOpenAiUpstreamForTest();
  }
  {
    // A provider's refusal reaches us as a 403 with OpenAI's own words inside,
    // or with the reasons alone: final on either route, categories kept.
    const picture = () => tool(IMAGE_GEN_TOOLS, "image-gen")({ prompt: "x" }, req);
    const own = { error: { message: "Your request was rejected by the safety system. safety_violations=[violence].", type: "image_generation_user_error", code: "moderation_blocked" } };
    for (const [why, meta, flagged] of [["its own words", { error_type: "content_policy_violation", raw: JSON.stringify(own), provider_name: "OpenAI" }, /violence/], ["a bare refusal", { error_type: "refusal" }, /./], ["reasons", { reasons: ["sexual/minors"] }, /sexual_minors/]]) {
      const r = await run({ [OR]: reply(403, { error: { code: 403, message: "Provider returned error", metadata: meta } }), [OA]: reply(200, { data: [{ b64_json: "AAAA" }] }) }, picture);
      ok(hosts() === OR && r.err?.statusCode === 422 && r.err.contentFiltered === true && flagged.test(r.err.message), `a refusal (${why}) is final, a 422 and never drawn by the other route (${hosts()}, ${r.err?.statusCode}: ${String(r.err?.message).slice(0, 90)})`);
      if (why === "reasons") ok(refusalNamesMinors(r.err) === true, "...and a category about minors is still recorded as one");
    }
    // An answer that failed partway is a failed call, asked once.
    for (const choice of [{ finish_reason: "error", error: { code: 502, message: "Upstream died" }, message: { content: "" } }, { finish_reason: "error", message: { content: "par" } }]) {
      const r = await run({ [OR]: reply(200, { ...chatOR, choices: [choice] }), [OA]: reply(200, chatOA) }, chat());
      ok(hosts() === OR && r.err?.statusCode === 502, `an answer that failed partway is a 502, not a sale (${r.err?.statusCode})`);
    }
    for (const st of [408, 504, 524]) {
      const r = await run({ [OR]: reply(st, { error: { code: st, message: "timeout" } }), [OA]: reply(200, chatOA) }, chat());
      ok(hosts() === OR && r.err?.statusCode >= 500, `HTTP ${st} may have been billed: no second call (${r.err?.statusCode})`);
    }
  }
  _resetOpenAiUpstreamForTest(); // the timeouts above were in a row
  // ---- text ----
  const a = await run({ [OR]: reply(200, chatOR) }, chat());
  const sent = calls[0];
  ok(hosts() === OR && sent.path === "/api/v1/chat/completions" && sent.body.model === "openai/gpt-6-luna", "llm: the call goes over OpenRouter for the same model");
  ok(JSON.stringify(sent.body.provider) === '{"only":["openai"],"data_collection":"deny"}', "...pinned to OpenAI's own endpoint, with the data policy");
  ok(typeof sent.body.user === "string" && sent.body.user.length > 10 && !JSON.stringify(sent.body).includes("203.0.113.9"), "...with the buyer's keyed digest and no address");
  ok(/Agent402/.test(sent.headers["X-Title"]) && sent.headers.Authorization === "Bearer or-test-not-real", "...attributed, on the OpenRouter key");
  process.env.OPENAI_OVER_OPENROUTER = "off";
  const b = await run({ [OA]: reply(200, chatOA) }, chat());
  ok(hosts() === OA && calls[0].body.provider === undefined && calls[0].body.user === undefined, "OPENAI_OVER_OPENROUTER=off keeps the direct call as it was");
  delete process.env.OPENAI_OVER_OPENROUTER;
  ok(JSON.stringify(a.out) === JSON.stringify(b.out) && a.out.model === "gpt-6-luna", "the buyer's answer is byte for byte the same on both routes (no cost, no gateway id)");

  // ---- what is tried on the second route ----
  for (const [why, r] of [["a 5xx", reply(503, {})], ["a rate limit", reply(429, {})], ["our key refused", reply(401, {})], ["our balance spent", reply(402, {})], ["no connection", refused],
    ["a route that is not there", reply(404, { error: { message: "No endpoints found", code: 404, metadata: {} } })],
    ["OpenRouter's own validation", reply(400, { error: { message: "Expected top_p to be at most 1, received 5", code: 400, metadata: { provider_name: null } } })],
    ["an error inside a 200", reply(200, { error: { message: "temporarily rate-limited", code: 429 } })]]) {
    const r2 = await run({ [OR]: r, [OA]: reply(200, chatOA) }, chat());
    ok(hosts() === `${OR},${OA}` && r2.out?.choices[0].message.content === "Hi", `${why}: served by OpenAI's own API`);
  }
  const t = await run({ [OR]: timedOut, [OA]: reply(200, chatOA) }, chat());
  ok(hosts() === OR && t.err?.statusCode === 504, "a timeout may have been billed: a 504, and no second call");
  const raw = (error) => ({ error: { message: "Provider returned error", code: 400, metadata: { raw: JSON.stringify({ error }), provider_name: "OpenAI" } }, user_id: "user_ours" });
  const said = { message: "Invalid schema for response_format 'a'.", type: "invalid_request_error", param: "response_format", code: null };
  const p = await run({ [OR]: reply(400, raw(said)), [OA]: reply(200, chatOA) }, chat());
  ok(hosts() === OR && p.err?.statusCode === 400 && p.err.message === `OpenAI rejected the request: ${said.message}`, "OpenAI's own refusal is final and reads in OpenAI's words");
  const m = await run({ [OR]: reply(403, { error: { message: "flagged", code: 403, metadata: { reasons: ["x"], flagged_input: "secret text" } } }), [OA]: reply(200, chatOA) }, chat());
  ok(hosts() === OR && m.err?.statusCode === 400 && !/secret text/.test(m.err.message), "a content check's refusal is never sent to the other route, and its quoted input is not repeated");
  ok(!/user_ours/.test(JSON.stringify(asOpenAiError(400, JSON.stringify(raw(said))))), "our account id beside an upstream error is never carried");

  // ---- one key only ----
  const saved = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = "";
  ok((await run({ [OR]: reply(200, chatOR) }, chat())).out?.model === "gpt-6-luna", "with no OpenAI key the text tools still serve");
  const e429 = await run({ [OR]: reply(429, {}) }, chat());
  ok(e429.err?.statusCode === 503 && e429.err.message === "OpenAI rate-limited - retry shortly", "...and a rate limit keeps its text");
  const e402 = await run({ [OR]: reply(402, { error: { message: "Insufficient credits", code: 402 } }) }, chat());
  ok(e402.err?.statusCode === 502 && !/credits/i.test(e402.err.message), "...and our own spent balance is our 502, never the buyer's 400");
  const eT = await run({}, chat({ model: "gpt-6-luna", temperature: 0.2 }));
  ok(calls.length === 0 && eT.err?.statusCode === 400 && /^OpenAI rejected the request: Unsupported parameter: 'temperature'/.test(eT.err.message), "...and a field the model refuses is refused, never dropped");
  process.env.OPENAI_API_KEY = saved;

  // ---- requests that keep to OpenAI's own API ----
  for (const [why, extra, slug] of [["temperature on a reasoning model", { model: "gpt-6-luna", temperature: 0.2 }], ["stop on a reasoning model", { stop: "x" }], ["stop on gpt-4.1, which OpenRouter drops", { model: "gpt-4.1", stop: "x" }, "llm-pro"], ["an effort the model does not list", { reasoning_effort: "minimal" }], ["a dearer -pro variant of an admitted id", { model: "gpt-6-luna-pro" }]]) {
    await run({ [OA]: reply(200, chatOA) }, chat(extra, slug));
    ok(hosts() === OA, `${why} keeps to OpenAI's own API`);
  }
  // gpt-4o-mini takes temperature only while it is served as itself (to its
  // 2027-01-14 shutdown: RETIRING in llm-kit.js, OVER_OPENROUTER_UNTIL in
  // openai-upstream.js, both read at Date.now()); the control runs a day
  // before it, whatever day the suite runs.
  const realNow = Date.now;
  Date.now = () => Date.parse("2027-01-13T00:00:00Z");
  try {
    await run({ [OR]: reply(200, { ...chatOR, model: "openai/gpt-4o-mini" }) }, chat({ model: "gpt-4o-mini", temperature: 0.2 }));
    ok(hosts() === OR && calls[0].body.temperature === 0.2, "control: temperature on a model that takes it goes over OpenRouter");
  } finally { Date.now = realNow; }
  ok(openAiRoutes("omni-moderation-latest").join() === "openai" && openAiRoutes("text-embedding-ada-002").join() === "openai", "the moderation model and ada-002 are not served over OpenRouter");

  // ---- embeddings ----
  const vec = { object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }], model: "text-embedding-3-small", usage: { prompt_tokens: 2, total_tokens: 2 } };
  const vecOR = { ...vec, id: "gen-emb", provider: "OpenAI", usage: { ...vec.usage, cost: 0.1, is_byok: false, cost_details: {} } };
  const v1 = () => tool(LLM_GATEWAY_TOOLS, "v1-embeddings")({ input: "hi", cache: false });
  const eo = await run({ [OR]: reply(200, vecOR) }, v1);
  ok(hosts() === OR && calls[0].path === "/api/v1/embeddings" && calls[0].body.model === "openai/text-embedding-3-small" && JSON.stringify(eo.out) === JSON.stringify(vec), "/v1/embeddings: the same model over OpenRouter, and the plain OpenAI answer (no cost, provider or id)");
  const es = await run({ [OR]: reply(200, { ...vecOR, model: "text-embedding-3-large" }) }, () => tool(EMBED_TOOLS, "embed-large")({ text: "hi" }, req));
  ok(hosts() === OR && calls[0].body.model === "openai/text-embedding-3-large" && es.out?.model === "text-embedding-3-large", "embed-large: the same model over OpenRouter");
  await run({ [OA]: reply(200, vec) }, () => tool(LLM_GATEWAY_TOOLS, "v1-embeddings")({ input: "hi", model: "text-embedding-ada-002", cache: false }));
  ok(hosts() === OA, "/v1/embeddings: ada-002 keeps to OpenAI's own API");
  const ed = await run({ [OR]: reply(400, { error: { message: "HTTP 400: Invalid 'input': maximum context length is 8192 tokens.", code: 400 } }) }, () => tool(EMBED_TOOLS, "embed")({ text: "hi" }, req));
  ok(ed.err?.message === "OpenAI rejected the request: Invalid 'input': maximum context length is 8192 tokens.", "embed: a refusal reads as OpenAI's own");

  // ---- images ----
  const img = (extra = {}) => () => tool(IMAGE_GEN_TOOLS, "image-gen-premium")({ prompt: "an apple", ...extra }, req);
  const im = await run({ [OR]: reply(200, { created: 1, data: [{ b64_json: "iVBORw0KGgo", media_type: "image/png" }], usage: { prompt_tokens: 1, completion_tokens: 2, cost: 0.1 } }) }, img({ moderation: "auto" }));
  const ib = calls[0];
  ok(ib.path === "/api/v1/images" && ib.body.model === "openai/gpt-image-2.6-sunburst" && ib.body.size === "1536x1024" && ib.body.quality === "medium" && ib.body.output_format === "png" && ib.body.response_format === "b64_json", "image-gen-premium: the same model, size, quality and PNG over OpenRouter");
  ok(JSON.stringify(ib.body.provider.options) === '{"openai":{"moderation":"auto","complexity":"low"}}' && !("moderation" in ib.body) && !("complexity" in ib.body), "...the moderation and planning levels travel as OpenAI's own options");
  ok(typeof ib.body.user === "string" && !("safety_identifier" in ib.body), "...and the buyer's digest as the user");
  ok(im.out?.model === "gpt-image-2.6-sunburst" && im.out.provider === "openai" && im.out.revised_prompt === "an apple" && Object.keys(im.out).join() === "model,provider,quality,size,image,revised_prompt", "...and the answer keeps its shape");
  const blocked = await run({ [OR]: reply(400, { error: { message: "Your request was rejected by the safety system. safety_violations=[violence].", code: 400, metadata: { provider_name: "OpenAI" } } }), [OA]: reply(200, {}) }, img());
  ok(hosts() === OR && blocked.err?.statusCode === 422 && blocked.err.contentFiltered === true && /Flagged: violence/.test(blocked.err.message), "a prompt the content check refuses is the same 422 and is never sent to the other route");

  // ---- transcription ----
  const wav = Buffer.alloc(44 + 32000); wav.write("RIFF", 0); wav.writeUInt32LE(36 + 32000, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(32000, 40);
  const mp = Buffer.concat([Buffer.from('--B\r\nContent-Disposition: form-data; name="language"\r\n\r\nen\r\n--B\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n'), wav, Buffer.from("\r\n--B--\r\n")]);
  const stt = () => makeMultipartHandler("transcribe")({}, { ...req, headers: { "content-type": "multipart/form-data; boundary=B" }, body: mp });
  const s1 = await run({ [OR]: reply(200, { text: "hello there", usage: { seconds: 1, cost: 0.1 } }) }, stt);
  ok(hosts() === OR && calls[0].path === "/api/v1/audio/transcriptions" && calls[0].body.model === "openai/gpt-transcribe" && calls[0].body.language === "en" && JSON.parse(calls[0].body.provider).only[0] === "openai", `transcribe: the same model over OpenRouter${s1.err ? ` (${s1.err.message})` : ""}`);
  const s2 = await run({ [OR]: reply(500, {}), [OA]: reply(200, { text: "hello there" }) }, stt);
  ok(hosts() === `${OR},${OA}` && calls[1].body.model === "gpt-transcribe" && calls[1].body.provider === undefined && s2.out?.text === s1.out?.text && s1.out?.model === "gpt-transcribe" && !("agent402_retried" in s1.out) && s2.out?.agent402_retried?.attempts === 2, "...a 5xx is served by OpenAI's own API with the same transcript, and the answer says a second attempt served it");
  const s3 = await run({ [OR]: reply(500, {}), [OA]: reply(500, {}) }, stt);
  ok(hosts() === `${OR},${OA}` && s3.err?.statusCode === 502 && /\(2 attempts\)/.test(s3.err.message), "...and both failing is two attempts, never four");

  // ---- decisions ----
  const orD = { model: "openai/gpt-6-luna-decisions", answers: { ok: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 5, output_tokens: 0 } };
  const pred = { input: "It crashes.", questions: [{ type: "predicate", name: "ok", instructions: "Is it broken?" }] };
  const d1 = await run({ [OR]: reply(200, orD) }, () => decisions(pred, { user: "digest" }));
  ok(hosts() === OR && calls[0].body.model === "openai/gpt-6-luna-decisions" && calls[0].body.user === "digest" && d1.out?.model === "gpt-6-luna" && !("fallback_from" in d1.out) && JSON.stringify(d1.out.answers) === '[{"type":"predicate","name":"ok","probability":0.9}]', "/v1/decisions: gpt-6-luna over OpenRouter, in OpenAI's answer shape");
  const oaD = { model: "gpt-6-luna", answers: [{ type: "predicate", name: "ok", probability: 0.9 }], usage: { input_tokens: 5 } };
  const d2 = await run({ [OR]: reply(503, {}), [OA]: reply(200, oaD) }, () => decisions(pred));
  ok(hosts() === `${OR},${OA}` && d2.out?.model === "gpt-6-luna" && !("fallback_from" in d2.out), "...OpenAI's own API serves the same model when that fails, which is not a fallback model");
  await run({ [OA]: reply(200, oaD) }, () => decisions({ ...pred, input: [{ role: "user", content: [{ type: "input_json", data: { a: 1 } }] }] }));
  ok(hosts() === OA, "...and a JSON part, which only OpenAI's wire carries, goes there first");
  const j = await run({ [OR]: reply(200, orD) }, () => judge({ model: "gpt-6-luna", state: "It crashes.", questions: { ok: { type: "noul", instructions: "Is it broken?" } } }));
  ok(hosts() === OR && calls[0].body.model === "openai/gpt-6-luna-decisions" && j.out?.model === "gpt-6-luna" && !("fallbackFrom" in j.out), "/v1/judge naming gpt-6-luna: the same model over OpenRouter");

  // ---- the day's ceiling counts both routes ----
  // One unit of the day's ceiling: given back before the direct attempt, which takes its own.
  _resetHardCaps();
  process.env.HARDCAP_OPENAI_CALLS = "1";
  const back = await run({ [OR]: reply(502, {}), [OA]: reply(200, chatOA) }, chat());
  ok(back.out && hosts() === `${OR},${OA}` && takeHardCap("openai") === true && takeHardCap("openai") === false, "a fallback gives the first attempt's unit back");
  _resetHardCaps();
  process.env.HARDCAP_OPENAI_CALLS = "100000";
  const used = JSON.parse(await (await postOpenAi("images/generations", { model: "gpt-image-2.6-flare", body: { prompt: "x" }, timeoutMs: 5000, ...(on = { [OR]: reply(200, { data: [{ b64_json: "AAAA" }], usage: { prompt_tokens: 3, completion_tokens: 9, cost: 1 } }) }, {}) })).text()).usage;
  ok(used.input_tokens === 3 && used.output_tokens === 9 && used.cost === undefined, "image usage carries the images API's own field names");
  const away = await run({ [OR]: reply(200, chatOR), [OA]: reply(200, chatOA) }, () => inPlace("CN", () => postOpenAi("chat/completions", { model: "gpt-6-luna", body: {}, timeoutMs: 1000 })));
  ok(away.err?.statusCode === 403 && calls.length === 0, "where OpenAI does not serve, neither route is called");
  process.env.HARDCAP_OPENAI_CALLS = "0";
  // A run that settles first is refused by the day's ceiling before its payment.
  const sf = await import("../src/settle-first.js");
  for (const [why, fn] of [["llm", chat()], ["/v1/embeddings", () => tool(LLM_GATEWAY_TOOLS, "v1-embeddings")({ input: "hi", cache: false }, req)], ["embed", () => tool(EMBED_TOOLS, "embed")({ text: "hi" }, req)]]) {
    const armed = {}; let settled = 0;
    sf.setSettleFirstAmbient(() => armed);
    sf.armSettleFirst(armed, { run: async () => { settled++; } });
    const r = await run({ [OR]: reply(200, chatOR), [OA]: reply(200, chatOA) }, fn);
    sf.setSettleFirstAmbient(null);
    ok(r.err?.hardCap === true && settled === 0 && calls.length === 0, `${why}: past the day's ceiling a settle-first run is refused with nothing settled (${settled} settled, ${calls.length} calls)`);
  }
  const c = await run({ [OR]: reply(200, chatOR) }, chat());
  ok(calls.length === 0 && c.err?.hardCap === true && c.err.statusCode === 503 && takeHardCap("openai") === false, "past the daily ceiling no call is made on either route");
} finally { globalThis.fetch = realFetch; }

// ---- direct calls to api.openai.com outside the shared path ----
// Model access goes over OpenRouter wherever it serves the same thing
// (postOpenAi). A file that still calls the direct host is the shared path,
// a call counter, or names why OpenRouter has no equal ("DIRECT TO OPENAI").
{
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".js") ? [p] : []; });
  const SHARED = new Set(["tools/openai-upstream.js", "upstream-budgets.js", "upstream-hard-caps.js"]);
  const named = walk(root).map((p) => [p.slice(root.length), readFileSync(p, "utf8")])
    .filter(([, t]) => t.split("\n").some((l) => /(?:^|[^\w.-])api\.openai\.com(?:[^\w.-]|$)/.test(l) && !/^\s*(\/\/|\*)/.test(l)));
  const unexplained = named.filter(([p, t]) => !SHARED.has(p) && !/DIRECT TO OPENAI/.test(t)).map(([p]) => p);
  ok(named.length > 0 && unexplained.length === 0, `every direct call to api.openai.com is the shared path or says why OpenRouter has no equal (${unexplained.join(", ") || "none unexplained"})`);
}

// A retiring id goes over OpenRouter while it is served as itself, and not
// from its date (llm-kit sends its successor then); a listed id at both times.
{
  const until = Date.parse("2026-12-11T00:00:00Z");
  delete process.env.OPENAI_OVER_OPENROUTER;
  ok(openAiRoutes("o3", { now: until - 1 })[0] === "openrouter" && openAiRoutes("o3-2025-04-16", { now: until - 1 })[0] === "openrouter", "o3 and its snapshot go over OpenRouter before 2026-12-11");
  ok(!openAiRoutes("o3", { now: until }).includes("openrouter") && !openAiRoutes("o3-2025-04-16", { now: until }).includes("openrouter"), "...and not from that date");
  ok(openAiRoutes("gpt-6.1-sol", { now: until - 1 })[0] === "openrouter" && openAiRoutes("gpt-6.1-sol", { now: until })[0] === "openrouter", "control: the successor goes over OpenRouter at both times");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
