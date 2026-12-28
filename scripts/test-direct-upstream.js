// Direct inference upstream (src/gateway-direct-upstream.js) on the chat wire
// (src/tools/llm-gateway-kit.js). Two stubs on 127.0.0.1 (port 0): the direct
// upstream, reached through DIRECT_UPSTREAM_URL, and OpenRouter, reached by
// rewriting the kit's fixed OpenRouter URL onto the second stub. Pins:
//   - off by default: no request ever reaches the direct stub;
//   - a listed model goes there first, with provider.zdr true, max_tokens set,
//     the mapped id, and no OpenRouter-only field; an unlisted model never does;
//   - a request with tools, response_format or an image stays on OpenRouter; a
//     reasoning effort goes direct as { effort } (the tiers' default for
//     deepseek included), any other reasoning shape stays on OpenRouter;
//   - qwen3.8-27b gets a bounded effort on every tier that serves it, so a
//     stub that reasons by default still leaves room for the answer;
//   - each failure (429, 402, 503, 500, timeout, a 200 with a late error after
//     leading whitespace, a 200 without a cost, non-JSON, an error first stream
//     frame) falls back to OpenRouter exactly once and meters exactly once;
//   - the upstream's billing fields never reach the buyer, plain or streamed;
//   - DIRECT_UPSTREAM_SHARE 0 sends nothing, 50 splits within tolerance (seeded);
//   - a booted server answers /__operator/direct-upstream.json only with the
//     operator token, and /privacy carries the sentence only while configured.
// Offline: no network, no real keys, no spend.
//
//   node scripts/test-direct-upstream.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";
import { randomBytes } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { urlMatches } from "./lib/url-host.js";
import { waitUntil } from "./lib/wait-until.js";

delete process.env.UPSTREAM_COSTS_JSON;
delete process.env.UPSTREAM_COSTS_FILE;
for (const k of Object.keys(process.env)) if (k.startsWith("DIRECT_UPSTREAM_")) delete process.env[k];
process.env.OPENROUTER_API_KEY = "test-key";
process.env.GATEWAY_METERED_BILLING = "on";

const U = await import("../src/upstream-costs.js");
const K = await import("../src/tools/llm-gateway-kit.js");
const D = await import("../src/gateway-direct-upstream.js");
const P = await import("../src/posthog.js");

// The format example's placeholder rows, plus rows for the two families this
// suite routes, each reusing a placeholder row object (no number typed here).
const example = JSON.parse(readFileSync(new URL("../docs/example-upstream-costs.json", import.meta.url), "utf8"));
const placeholder = example.models.find(([p]) => p === "openai/")[1];
U.setUpstreamCostsForTest({ ...example, models: [...example.models, ["deepseek/", placeholder], ["qwen/", placeholder]] });

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };

// ---- stubs -------------------------------------------------------------------
function stub() {
  const s = { hits: [], plan: null };
  s.server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* recorded as null */ }
      s.hits.push({ url: req.url, headers: req.headers, body });
      try { await (s.plan || defaultOk)(req, res, body); } catch { try { res.destroy(); } catch { /* gone */ } }
    });
  });
  return s;
}
const answer = (model, extra = {}) => ({ id: "cmpl-1", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }, ...extra });
const json = (res, status, obj, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(typeof obj === "string" ? obj : JSON.stringify(obj)); };
const OR_COST = 0.000321;
const DIRECT_MICRO = 123;
const defaultOk = (req, res, body) => json(res, 200, answer(body?.model, { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: OR_COST, cost_details: { upstream_inference_cost: OR_COST } } }));
const sse = (res, frames) => { res.writeHead(200, { "content-type": "text/event-stream" }); for (const f of frames) res.write(`data: ${typeof f === "string" ? f : JSON.stringify(f)}\n\n`); res.end(); };

const direct = stub(), or = stub();
await new Promise((r) => direct.server.listen(0, "127.0.0.1", r));
await new Promise((r) => or.server.listen(0, "127.0.0.1", r));
const DIRECT_PORT = direct.server.address().port;
const OR_PORT = or.server.address().port;
const DIRECT_BASE = `http://127.0.0.1:${DIRECT_PORT}/v1`;

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  let origin = ""; try { origin = new URL(u).origin; } catch { /* not a URL */ }
  if (origin === "https://openrouter.ai" && urlMatches(u, "openrouter.ai", "/api/v1/chat/completions")) return realFetch(`http://127.0.0.1:${OR_PORT}/api/v1/chat/completions`, init);
  if (origin === `http://127.0.0.1:${DIRECT_PORT}` || origin === `http://127.0.0.1:${OR_PORT}`) return realFetch(url, init);
  throw new Error(`test: unexpected outbound fetch to ${u.slice(0, 60)}`);
};

const spend = [];
P.setMeterSpendSinkForTest((source, usd) => spend.push({ source, usd }));

const MODEL = "deepseek/deepseek-v4.1-flash-1017";
const MAPPED = "deepseek-v4.1-flash";
const ON = { DIRECT_UPSTREAM_URL: DIRECT_BASE, DIRECT_UPSTREAM_KEY: "direct-test-key", DIRECT_UPSTREAM_MODELS: `${MODEL}=${MAPPED},qwen/qwen3.8-27b=qwen3.8-27b`, DIRECT_UPSTREAM_TIMEOUT_MS: "400" };
// A booted server's background price book reads the stubs only.
const BOOT_STUBS = { DIRECT_UPSTREAM_OR_MODELS_URL: `http://127.0.0.1:${OR_PORT}/api/v1/models` };
const setEnv = (vars) => {
  for (const k of Object.keys(process.env)) if (k.startsWith("DIRECT_UPSTREAM_")) delete process.env[k];
  Object.assign(process.env, vars || {});
};
const base = K.LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat");
const metered = K.LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-metered");
ok(!!base && !!metered, "base and metered chat tools found");
const msgs = [{ role: "user", content: "hi" }];
// The cost guard (src/gateway-direct-pricebook.js, its own suite
// scripts/test-direct-upstream-cost-guard.js) reads a price book; this suite
// seeds one where the direct upstream passes the comparison by a wide factor,
// derived from the tier cap and the placeholder row (no rate typed here).
const PB = await import("../src/gateway-direct-pricebook.js");
const cap = K.TIERS["v1-chat"].maxPrice;
const endpoint = Object.fromEntries(["prompt", "completion"].map((k) => [k, Math.min(cap[k], placeholder[k]) / 2]));
const cheapDirect = Object.fromEntries(["prompt", "completion"].map((k) => [k, endpoint[k] / 10]));
const seedBook = () => { PB._resetDirectPriceBookForTest(); PB._seedDirectPriceBookForTest({ [MODEL]: { direct: cheapDirect, endpoints: [endpoint] }, "qwen/qwen3.8-27b": { direct: cheapDirect, endpoints: [endpoint] } }); };
const reset = () => { direct.hits.length = 0; or.hits.length = 0; direct.plan = null; or.plan = null; spend.length = 0; D._resetDirectUpstreamStatsForTest(); D._resetDirectBreakerForTest(); seedBook(); };
const flush = () => new Promise((r) => setTimeout(r, 30)); // the usage capture is a lazy import off the handler's promise
const gatewaySpend = () => spend.filter((s) => s.source === "gateway");

const fakeRes = () => {
  const r = {
    headersSent: false, chunks: [], ended: false, req: null,
    writeHead(status, headers) { r.headersSent = true; r.status = status; r.headers = headers; },
    flushHeaders() {}, write(c) { r.chunks.push(String(c)); return true; }, end() { r.ended = true; },
    on() {}, once() {}, off() {},
  };
  return r;
};

// ---- config parsing ------------------------------------------------------------
ok(D.directUpstreamConfig({}) === null, "no env: off");
ok(D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_URL: "http://example.com/v1" }) === null, "plain http to a non-loopback host: off");
ok(D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_URL: "https://user:pw@example.com/v1" }) === null, "credentials in the URL: off");
ok(D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_KEY: "" }) === null, "no key: off");
ok(D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_MODELS: "garbage" }) === null, "a model map that does not parse: off");
ok(D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_URL: "https://example.com/v1/" })?.url === "https://example.com/v1/chat/completions", "https base: /chat/completions appended once");
ok(D.directUpstreamConfig(ON).share === 100 && D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_SHARE: "abc" }).share === 0 && D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_SHARE: "101" }).share === 0, "share defaults to 100; invalid reads 0");
ok(D.directUpstreamBootWarnings({}).length === 0 && D.directUpstreamBootWarnings({ DIRECT_UPSTREAM_URL: DIRECT_BASE }).some((w) => /KEY/.test(w)), "boot warnings: none unset, the missing names when partly set");
ok(!D.directUpstreamBootWarnings({ ...ON, DIRECT_UPSTREAM_KEY: "secret-value-xyz" }).join(" ").includes("secret-value-xyz"), "boot warnings never print a value");

// ---- off by default ------------------------------------------------------------
setEnv({});
reset();
{
  const out = await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(direct.hits.length === 0 && or.hits.length === 1, "off: nothing reaches the direct stub; OpenRouter serves");
  ok(out.choices?.[0]?.message?.content === "hello", "off: the answer is served");
}

// ---- eligible model goes direct ------------------------------------------------
setEnv(ON);
reset();
direct.plan = (req, res, body) => json(res, 200, answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO, request_id: "r1" } }), { "x-vendor-charged-micro": String(DIRECT_MICRO) });
{
  const out = await metered.handler({ model: MODEL, messages: msgs, max_tokens: 64, temperature: 0.2, zdr: false });
  await flush();
  const h = direct.hits[0];
  ok(direct.hits.length === 1 && or.hits.length === 0, "on: a listed model is served by the direct stub alone");
  ok(h?.body?.provider?.zdr === true && Object.keys(h.body.provider).length === 1, "the direct body carries provider: { zdr: true } and nothing else under provider");
  ok(Number.isInteger(h?.body?.max_tokens) && h.body.max_tokens > 0 && h.body.max_tokens <= 64, "the direct body carries the clamped max_tokens");
  ok(h?.body?.model === MAPPED && h.body.temperature === 0.2, "the direct body names the mapped id and keeps an allowed parameter");
  ok(["user", "session_id", "plugins", "usage", "cache_control", "transforms", "service_tier", "zdr"].every((k) => !(k in (h?.body || {}))), "no OpenRouter-only field reaches the direct upstream");
  ok(h?.headers?.authorization === "Bearer direct-test-key", "the direct key rides as a bearer header");
  ok(out.model === MODEL, "the buyer sees the model id it asked for, not the upstream's");
  ok(!Object.keys(out).some((k) => k.startsWith("x_")) && !JSON.stringify(out).includes("charged_micro"), "no vendor extension field reaches the buyer");
  ok(!("cost" in (out.usage || {})) && out.usage?.prompt_tokens === 3, "usage.cost is stripped; token counts stay");
  ok(out.__meterUpstreamUsd === DIRECT_MICRO / 1e6, "metered: the meter reads the upstream's own reported cost");
  ok(gatewaySpend().length === 1 && gatewaySpend()[0].usd === DIRECT_MICRO / 1e6, "the spend meter recorded exactly one call, at the direct cost");
}
// A ":tee" id asks for secure hardware, which the direct upstream is not: even
// mapped and priced there, buffered or streamed, it is served by OpenRouter.
{
  const id = `${MODEL}:tee`;
  setEnv({ ...ON, DIRECT_UPSTREAM_MODELS: `${ON.DIRECT_UPSTREAM_MODELS},${id}=${MAPPED}` });
  for (const stream of [false, true]) {
    reset();
    PB._seedDirectPriceBookForTest({ [MODEL]: { direct: cheapDirect, endpoints: [endpoint] }, [id]: { direct: cheapDirect, endpoints: [endpoint] } });
    if (stream) or.plan = (req, res, body) => sse(res, [{ id: "c", model: body.model, choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }] }, "[DONE]"]);
    const out = await metered.handler({ model: id, messages: msgs, max_tokens: 64, ...(stream ? { stream: true } : {}) });
    if (stream) await out.__sse(fakeRes());
    ok(direct.hits.length === 0 && or.hits.length === 1 && or.hits[0].body?.model === id, `a mapped ":tee" id never goes direct, ${stream ? "streamed" : "buffered"} (direct ${direct.hits.length}, OpenRouter saw ${or.hits[0]?.body?.model})`);
  }
  setEnv(ON);
}
// The header alone also carries the cost.
reset();
direct.plan = (req, res, body) => json(res, 200, answer(body.model), { "x-vendor-charged-micro": "77" });
{
  const out = await metered.handler({ model: MODEL, messages: msgs, max_tokens: 64 });
  ok(direct.hits.length === 1 && or.hits.length === 0 && out.__meterUpstreamUsd === 77 / 1e6, "a cost in the charged-micro header alone is read");
}

// ---- unlisted model and refused features ----------------------------------------
reset();
await base.handler({ model: "deepseek/deepseek-chat", messages: msgs, max_tokens: 32 });
ok(direct.hits.length === 0 && or.hits.length === 1, "an unlisted model never reaches the direct stub");
for (const [label, extra] of [
  ["tools", { tools: [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }] }],
  ["response_format", { response_format: { type: "json_object" } }],
  ["an image", { messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] }],
  ["logprobs", { logprobs: true }],
]) {
  reset();
  let threw = null;
  try { await base.handler({ model: MODEL, messages: msgs, max_tokens: 32, ...extra }); } catch (e) { threw = e; }
  ok(direct.hits.length === 0 && (threw || or.hits.length === 1), `a request with ${label} stays off the direct upstream${threw ? ` (refused before any call: ${threw.statusCode})` : ""}`);
}
{
  // Reasoning: an effort alone is the shape the upstream accepts and is
  // forwarded; any other shape keeps the attempt on OpenRouter. zdr is forced
  // whatever the attempt carried under provider.
  const plan = D.directBodyFrom({ model: MODEL, messages: msgs, max_tokens: 10, reasoning: { effort: "low" }, provider: { zdr: false, max_price: { prompt: 1, completion: 1 } } }, MAPPED);
  ok(JSON.stringify(plan.body?.reasoning) === '{"effort":"low"}' && JSON.stringify(plan.body?.provider) === '{"zdr":true}', `a reasoning effort is forwarded as { effort } and zdr stays forced (${JSON.stringify(plan.body?.reasoning)}, ${JSON.stringify(plan.body?.provider)})`);
  for (const r of [{ max_tokens: 5 }, { effort: "low", exclude: true }, { effort: "low", enabled: true }, { enabled: false }, { effort: "turbo" }, {}, "low", null]) {
    const refused = D.directBodyFrom({ model: MODEL, messages: msgs, max_tokens: 10, reasoning: r }, MAPPED);
    ok(!refused.body && refused.reason === "param:reasoning", `a reasoning shape the upstream does not take stays on OpenRouter (${JSON.stringify(r)}: ${refused.reason})`);
  }
  const streamed = D.directBodyFrom({ model: MODEL, messages: msgs, max_tokens: 10, reasoning: { effort: "high" } }, MAPPED, { stream: true });
  ok(streamed.body?.reasoning?.effort === "high" && streamed.body?.provider?.zdr === true && streamed.body?.stream === true, "a streamed direct body carries the effort and zdr too");
  const tool = D.directBodyFrom({ model: MODEL, messages: [{ role: "tool", content: "x", tool_call_id: "1" }], max_tokens: 10 }, MAPPED);
  ok(!tool.body, "a tool-role message is not forwarded");
  const nomax = D.directBodyFrom({ model: MODEL, messages: msgs }, MAPPED);
  ok(!nomax.body, "an attempt without max_tokens is not forwarded");
}

// ---- the tiers' reasoning default reaches the direct upstream -------------------
// Every tier that admits deepseek-v4.1-flash injects a low effort when the
// buyer sets none (REASONING_MODELS); that request must still go direct, with
// the effort and zdr on the body. A buyer budget (reasoning.max_tokens) is a
// shape the upstream does not take and stays on OpenRouter. (The grounded
// tier's web plugin keeps it on OpenRouter whatever its reasoning.)
{
  const REAL = "deepseek/deepseek-v4.1-flash";
  const env = { ...ON, DIRECT_UPSTREAM_MODELS: `${MODEL}=${MAPPED},${REAL}=${MAPPED},qwen/qwen3.8-27b=qwen3.8-27b` };
  const seedReal = () => PB._seedDirectPriceBookForTest({ [REAL]: { direct: cheapDirect, endpoints: [endpoint] }, [MODEL]: { direct: cheapDirect, endpoints: [endpoint] }, "qwen/qwen3.8-27b": { direct: cheapDirect, endpoints: [endpoint] } });
  setEnv(env);
  for (const tool of K.LLM_GATEWAY_TOOLS.filter((t) => K.tierAllows(t.slug, REAL) && K.TIERS[t.slug].reasoningDefault !== "model" && !K.TIERS[t.slug].web)) {
    reset(); seedReal();
    direct.plan = (req, res, b) => json(res, 200, answer(b.model, { x_vendor: { charged_micro: DIRECT_MICRO } }));
    let out = null, err = null;
    try { out = await tool.handler({ model: REAL, messages: msgs, max_tokens: 64 }); } catch (e) { err = e; }
    const h = direct.hits[0]?.body;
    ok(!err && direct.hits.length === 1 && or.hits.length === 0 && out?.choices?.[0]?.message?.content === "hello", `${tool.slug}: a deepseek request with the tier's reasoning default is served direct${err ? ` (threw ${err.statusCode} ${err.message})` : ""} (skips ${JSON.stringify(D.directUpstreamReport().skipped)})`);
    ok(JSON.stringify(h?.reasoning) === JSON.stringify(K.defaultReasoningFor(REAL, tool.slug, h?.max_tokens)) && h?.reasoning?.effort === "low" && JSON.stringify(h?.provider) === '{"zdr":true}', `${tool.slug}: the direct body carries the tier's effort and provider { zdr: true } (${JSON.stringify(h?.reasoning)}, ${JSON.stringify(h?.provider)})`);
  }
  reset(); seedReal();
  await base.handler({ model: REAL, messages: msgs, max_tokens: 64, reasoning: { effort: "high" } });
  ok(direct.hits.length === 1 && direct.hits[0].body?.reasoning?.effort && direct.hits[0].body.provider?.zdr === true, `a buyer effort goes direct as an effort (${JSON.stringify(direct.hits[0]?.body?.reasoning)})`);
  reset(); seedReal();
  await base.handler({ model: REAL, messages: msgs, max_tokens: 64, reasoning: { max_tokens: 16 } });
  ok(direct.hits.length === 0 && or.hits.length === 1 && D.directUpstreamReport().skipped["param:reasoning"] === 1, "a buyer reasoning budget stays on OpenRouter (skip bucket param:reasoning)");
  setEnv(ON);
}

// ---- qwen3.8-27b keeps room for an answer ----------------------------------------
// The model reasons by default at its own top effort and, with no reasoning
// setting from the gateway, spent the whole cap thinking on both upstreams.
// The stubs model that: without an effort (or at the model's default) every
// output token is reasoning and the content is empty; at a bounded effort a
// share of the cap is reasoning and the rest answers. The tiers that serve it
// must send a bounded effort on both upstreams, and an answer that still comes
// back empty gets the one same-model retry at "none".
{
  const QWEN = "qwen/qwen3.8-27b";
  const share = { none: 0, low: 0.25, medium: 0.5 };
  const thinker = (charge) => (req, res, b) => {
    const cap = b.max_tokens;
    const f = share[b.reasoning?.effort];
    const reasoningTokens = f === undefined ? cap : Math.floor(cap * f);
    const content = f === undefined ? "" : "answer";
    json(res, 200, { id: "q", object: "chat.completion", model: b.model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: f === undefined ? "length" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: reasoningTokens + (content ? 1 : 0), total_tokens: 3 + reasoningTokens + (content ? 1 : 0), completion_tokens_details: { reasoning_tokens: reasoningTokens }, ...(charge ? {} : { cost: OR_COST }) }, ...(charge ? { x_vendor: { charged_micro: DIRECT_MICRO } } : {}) });
  };
  const qwenTools = K.LLM_GATEWAY_TOOLS.filter((t) => K.tierAllows(t.slug, QWEN));
  ok(qwenTools.length >= 2 && qwenTools.every((t) => K.defaultReasoningFor(QWEN, t.slug, 1024)?.effort === "low"), `every tier that serves ${QWEN} gives it a bounded default effort (${qwenTools.map((t) => `${t.slug}=${JSON.stringify(K.defaultReasoningFor(QWEN, t.slug, 1024))}`).join(", ")})`);
  for (const [label, env] of [["OpenRouter", {}], ["direct", ON]]) {
    for (const tool of qwenTools) {
      setEnv(env);
      reset();
      direct.plan = thinker(true);
      or.plan = thinker(false);
      let out = null, err = null;
      try { out = await tool.handler({ model: QWEN, messages: msgs, max_tokens: 1024 }); } catch (e) { err = e; }
      const sent = (label === "direct" ? direct.hits : or.hits)[0]?.body;
      const used = out?.usage?.completion_tokens_details?.reasoning_tokens;
      ok(!err && sent?.reasoning?.effort === "low" && (label === "direct" ? or.hits.length === 0 : direct.hits.length === 0), `${tool.slug} via ${label}: the outbound body carries a bounded effort (${JSON.stringify(sent?.reasoning)})${err ? ` (threw ${err.statusCode} ${err.message})` : ""}`);
      ok(out?.choices?.[0]?.message?.content === "answer" && Number.isFinite(used) && used < sent?.max_tokens, `${tool.slug} via ${label}: the answer keeps its budget (reasoning ${used} of ${sent?.max_tokens})`);
    }
  }
  // Still empty at the default effort: one retry of the same model at "none".
  setEnv({});
  reset();
  or.plan = (req, res, b) => (b.reasoning?.effort === "none" ? thinker(false) : (rq, rs, bb) => thinker(false)(rq, rs, { ...bb, reasoning: undefined }))(req, res, b);
  const out = await base.handler({ model: QWEN, messages: msgs, max_tokens: 512 });
  ok(or.hits.length === 2 && or.hits[1].body?.reasoning?.effort === "none" && out?.choices?.[0]?.message?.content === "answer" && out?.agent402_reasoning_adjusted?.used === "none", `an empty answer at the default effort is retried once on the same model at "none" (efforts sent ${or.hits.map((h) => h.body?.reasoning?.effort).join(",")})`);
  // A direct empty answer, then an OpenRouter empty answer: the recovery run
  // is weighed against both runs' costs. A direct run that cost the whole
  // call's price leaves no room for a third run; a cheap one does (control).
  const emptyDirect = (micro) => (req, res, b) => json(res, 200, { id: "q", object: "chat.completion", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" }], usage: { prompt_tokens: 3, completion_tokens: b.max_tokens, total_tokens: 3 + b.max_tokens }, x_vendor: { charged_micro: micro } });
  const orEmptyUnlessNone = (req, res, b) => (b.reasoning?.effort === "none" ? thinker(false) : (rq, rs, bb) => thinker(false)(rq, rs, { ...bb, reasoning: undefined }))(req, res, b);
  for (const [label, micro, retried] of [["cheap", 1, true], ["costing the whole price", Math.ceil(K.TIERS["v1-chat"].price * 1e6), false]]) {
    setEnv(ON);
    reset();
    direct.plan = emptyDirect(micro);
    or.plan = orEmptyUnlessNone;
    let r = null, e = null;
    try { r = await base.handler({ model: QWEN, messages: msgs, max_tokens: 512 }); } catch (x) { e = x; }
    const efforts = or.hits.filter((h) => h.body?.model === QWEN).map((h) => h.body?.reasoning?.effort);
    ok(direct.hits.length === 1 && (retried ? (efforts.length === 2 && efforts[1] === "none" && r?.choices?.[0]?.message?.content === "answer") : (efforts.length === 1 && !efforts.includes("none"))), `a direct empty answer ${label}, then an OpenRouter empty one: the recovery run is ${retried ? "taken" : "not taken"} (efforts sent ${efforts.join(",")}${e ? `; ${e.statusCode}` : ""})`);
  }
  setEnv(ON);
}

// ---- each failure falls back once and bills once --------------------------------
const TRIGGERS = [
  ["429", (req, res) => json(res, 429, { error: { message: "capacity", type: "rate_limit", code: "capacity" } }, { "retry-after": "1" })],
  ["402", (req, res) => json(res, 402, { error: { message: "insufficient quota", type: "insufficient_quota", code: "insufficient_quota" } })],
  ["503", (req, res) => json(res, 503, { error: { message: "no qualifying worker", type: "unavailable", code: "unavailable" } })],
  ["500", (req, res) => json(res, 500, { error: { message: "boom", type: "server_error" } })],
  ["a timeout", (req, res, body) => setTimeout(() => { try { json(res, 200, answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO } })); } catch { /* aborted */ } }, 1500)],
  ["a 200 with a late error after leading whitespace", (req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write("   \n  \n"); setTimeout(() => res.end(JSON.stringify({ error: { message: "worker lost", type: "server_error", param: null, code: "worker_lost" } })), 20); }],
  ["a 200 with a late error beside partial output", (req, res, body) => { res.writeHead(200, { "content-type": "application/json" }); res.write("  \n"); res.end(JSON.stringify({ ...answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO } }), error: { message: "worker lost mid-answer", type: "server_error", param: null, code: "worker_lost" } })); }],
  ["a 200 without a cost", (req, res, body) => json(res, 200, answer(body.model))],
  ["a 200 with a negative cost", (req, res, body) => json(res, 200, answer(body.model, { x_vendor: { charged_micro: -5 } }))],
  ["a non-JSON 200", (req, res) => json(res, 200, "<html>gateway</html>")],
  ["a connection reset", (req, res) => res.destroy()],
];
for (const [label, plan] of TRIGGERS) {
  reset();
  direct.plan = plan;
  let out = null, err = null;
  try { out = await metered.handler({ model: MODEL, messages: msgs, max_tokens: 64 }); } catch (e) { err = e; }
  await flush();
  ok(!err && direct.hits.length === 1 && or.hits.length === 1, `${label}: one direct attempt, then OpenRouter exactly once${err ? ` (threw ${err.statusCode} ${err.message})` : ""}`);
  ok(out?.__meterUpstreamUsd === OR_COST && gatewaySpend().length === 1 && gatewaySpend()[0].usd === OR_COST, `${label}: metered once, at OpenRouter's cost`);
  ok(out && !JSON.stringify(out).includes("cost_details") && !("cost" in (out.usage || {})), `${label}: OpenRouter's billing fields are stripped as before`);
}
// An empty direct answer (a safety refusal or a spent output cap) is a direct
// failure: the SAME model is then tried on OpenRouter, never skipped for
// another model. An OpenRouter empty answer still skips the model's other attempts.
for (const [label, finish, completion] of [["an empty refusal", "content_filter", 0], ["an empty length answer", "length", 32]]) {
  reset();
  direct.plan = (req, res, body) => json(res, 200, { id: "c", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: finish }], usage: { prompt_tokens: 3, completion_tokens: completion, total_tokens: 3 + completion }, x_vendor: { charged_micro: DIRECT_MICRO } });
  let out = null, err = null;
  try { out = await metered.handler({ model: MODEL, messages: msgs, max_tokens: 32 }); } catch (e) { err = e; }
  await flush();
  ok(!err && direct.hits.length === 1 && or.hits.length === 1 && or.hits[0]?.body?.model === MODEL && out?.model === MODEL, `${label} from the direct upstream falls to the same model on OpenRouter (OpenRouter saw ${or.hits[0]?.body?.model}, served ${out?.model})`);
  ok(gatewaySpend().length === 1 && gatewaySpend()[0].usd === OR_COST, `${label} from the direct upstream: metered once, at OpenRouter's cost`);
}
{
  reset();
  setEnv({});
  or.plan = (req, res, body) => json(res, 200, { id: "c", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "content_filter" }], usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3, cost: OR_COST } });
  try { await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 }); } catch { /* every link empty */ }
  ok(or.hits.filter((h) => h.body?.model === MODEL).length === 1, "an OpenRouter empty refusal still skips the model's remaining attempts");
  setEnv(ON);
}
// A direct timeout does not spend one of the buyer's timed-out attempts: with a
// budget of 1, a hung direct upstream still leaves OpenRouter its one attempt
// (plain and streamed), and an OpenRouter timeout still spends the budget.
{
  process.env.LLM_MAX_TIMED_OUT_ATTEMPTS = "1";
  reset();
  direct.plan = TRIGGERS.find(([l]) => l === "a timeout")[1];
  let out = null, err = null;
  try { out = await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 }); } catch (e) { err = e; }
  ok(!err && direct.hits.length === 1 && or.hits.length === 1 && out?.choices?.[0]?.message?.content === "hello", `a direct timeout is not counted in LLM_MAX_TIMED_OUT_ATTEMPTS (budget 1: OpenRouter still serves${err ? `; threw ${err.statusCode}` : ""})`);
  reset();
  direct.plan = (req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": keep-alive\n\n"); };
  or.plan = (req, res, body) => sse(res, [{ id: "g1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: "fallback" }, finish_reason: "stop" }] }, { id: "g1", object: "chat.completion.chunk", model: body.model, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: OR_COST } }, "[DONE]"]);
  const so = await base.handler({ model: MODEL, messages: msgs, max_tokens: 32, stream: true });
  const sres = fakeRes();
  let serr = null;
  try { await so.__sse(sres); } catch (e) { serr = e; }
  ok(!serr && direct.hits.length === 1 && or.hits.length === 1 && sres.chunks.join("").includes("fallback"), `stream: a direct timeout is not counted either (budget 1: OpenRouter still streams${serr ? `; threw ${serr.statusCode}` : ""})`);
  const budget = K.timedOutBudget();
  ok(typeof budget.note === "function" && typeof budget.spent === "function", "the timed-out budget is the kit's own (an OpenRouter timeout still counts there: scripts/test-llm-timed-out-budget.js)");
  delete process.env.LLM_MAX_TIMED_OUT_ATTEMPTS;
}

// ---- the non-stream body cap ---------------------------------------------------
// A direct answer over DIRECT_UPSTREAM_MAX_BYTES is a failed attempt (malformed,
// counted by the breaker) whether or not it declares its length, and the call
// falls back to OpenRouter once, metered once.
for (const [label, plan] of [
  ["declared over the cap", (req, res, body) => json(res, 200, answer(body.model, { pad: "x".repeat(100_000), x_vendor: { charged_micro: DIRECT_MICRO } }))],
  ["undeclared (chunked) over the cap", (req, res, body) => { res.writeHead(200, { "content-type": "application/json" }); res.write(JSON.stringify(answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO } }))); res.write(" ".repeat(100_000)); res.end(); }],
]) {
  setEnv({ ...ON, DIRECT_UPSTREAM_MAX_BYTES: "65536" });
  reset();
  direct.plan = plan;
  let out = null, err = null;
  try { out = await metered.handler({ model: MODEL, messages: msgs, max_tokens: 64 }); } catch (e) { err = e; }
  await flush();
  ok(!err && direct.hits.length === 1 && or.hits.length === 1 && out?.__meterUpstreamUsd === OR_COST && gatewaySpend().length === 1, `a direct body ${label}: falls back to OpenRouter once, metered once at its cost${err ? ` (threw ${err.statusCode})` : ""}`);
  ok(D.directUpstreamReport().upstreams.direct.failed.malformed === 1 && D.directBreakerState().fails === 1, `a direct body ${label}: a malformed failure, counted by the breaker`);
}
// A declared length over the cap is refused before the body is read, even when
// the body that follows is small and would parse.
{
  setEnv({ ...ON, DIRECT_UPSTREAM_MAX_BYTES: "65536" });
  reset();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) === `${DIRECT_BASE}/chat/completions`) {
      direct.hits.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify(answer(MAPPED, { x_vendor: { charged_micro: DIRECT_MICRO } })), { status: 200, headers: { "content-type": "application/json", "content-length": "9999999" } });
    }
    return prevFetch(url, init);
  };
  let out = null, err = null;
  try { out = await metered.handler({ model: MODEL, messages: msgs, max_tokens: 64 }); } catch (e) { err = e; } finally { globalThis.fetch = prevFetch; }
  ok(!err && direct.hits.length === 1 && or.hits.length === 1 && out?.__meterUpstreamUsd === OR_COST && D.directUpstreamReport().upstreams.direct.failed.malformed === 1, "a direct answer declaring more than the cap is refused unread (malformed) and OpenRouter serves");
}
setEnv({ ...ON, DIRECT_UPSTREAM_MAX_BYTES: "65536" });
reset();
direct.plan = (req, res, body) => { res.writeHead(200, { "content-type": "application/json" }); res.write(JSON.stringify(answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO } }))); res.write(" ".repeat(1000)); res.end(); };
{
  const out = await metered.handler({ model: MODEL, messages: msgs, max_tokens: 64 });
  ok(direct.hits.length === 1 && or.hits.length === 0 && out.__meterUpstreamUsd === DIRECT_MICRO / 1e6, "control: an undeclared body under the cap is served direct");
}
setEnv(ON);

// ---- the direct breaker ----------------------------------------------------------
// Consecutive failed direct attempts open it: no call goes direct while open
// (no added latency, no timed-out attempt spent), the public word reads
// degraded, and after the open period one trial closes it on success.
{
  setEnv({ ...ON, DIRECT_UPSTREAM_BREAKER_FAILS: "2", DIRECT_UPSTREAM_BREAKER_OPEN_MS: "60000" });
  reset();
  const PBk = await import("../src/gateway-direct-pricebook.js");
  let now = Date.now();
  D._setDirectBreakerNowForTest(() => now);
  direct.plan = (req, res) => json(res, 503, { error: { message: "no qualifying worker" } });
  for (let i = 0; i < 2; i++) await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(direct.hits.length === 2 && or.hits.length === 2 && D.directBreakerState().open, "two consecutive direct failures open the breaker");
  ok(PBk.directUpstreamWord() === "degraded" && JSON.stringify(PBk.directUpstreamStatus()) === '{"status":"degraded"}' && PBk.directUpstreamStatus({ full: true }).reason === "breaker_open", "open: the public word is degraded, the reason only on the operator read");
  D._resetDirectUpstreamStatsForTest();
  await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(direct.hits.length === 2 && or.hits.length === 3 && D.directUpstreamReport().skipped.breaker_open === 1, "open: the next call skips the direct upstream (a breaker_open skip)");
  now += 60_001;
  await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(direct.hits.length === 3 && D.directBreakerState().open, "after the open period one trial goes direct; it fails and the breaker stays open");
  await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(direct.hits.length === 3, "the failed trial reopens it: the next call skips direct");
  now += 60_001;
  direct.plan = (req, res, body) => json(res, 200, answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO } }));
  await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(direct.hits.length === 4 && !D.directBreakerState().open && PBk.directUpstreamWord() === "ok", "a successful trial closes it and the word reads ok");
  // A buyer who hung up is not the upstream failing.
  D.noteDirectOutcome(false, "client_gone");
  ok(D.directBreakerState().fails === 0, "a client that went away does not count");
  D._setDirectBreakerNowForTest(null);
  setEnv(ON);
}
// Our own timeout on a long prompt (at or past HEAVY_INPUT_SHARE of the
// tier's input cap) and a lookup our resolver could not finish are not the
// upstream's answer: any number of them leaves the breaker closed and the next
// call still goes direct. A refused connection, a host name that does not
// resolve, and our own timeout on a short prompt count.
{
  setEnv({ ...ON, DIRECT_UPSTREAM_BREAKER_FAILS: "2", DIRECT_UPSTREAM_BREAKER_OPEN_MS: "60000" });
  const longMsgs = [{ role: "user", content: "x".repeat(Math.ceil(K.maxInputCharsFor("v1-chat", MODEL) * 0.6)) }];
  const failWith = (code) => async (url, init, prevFetch) => {
    if (String(url) === `${DIRECT_BASE}/chat/completions`) {
      direct.hits.push({ url: String(url) });
      if (!code) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      throw Object.assign(new TypeError("fetch failed"), { cause: { code } });
    }
    return prevFetch(url, init);
  };
  const runWith = async (code, n, messages) => {
    reset();
    const prevFetch = globalThis.fetch;
    const f = failWith(code);
    globalThis.fetch = (url, init) => f(url, init, prevFetch);
    try { for (let i = 0; i < n; i++) await base.handler({ model: MODEL, messages, max_tokens: 32 }); }
    finally { globalThis.fetch = prevFetch; }
  };
  for (const [label, code, messages] of [["our own timeout on a long prompt", null, longMsgs], ["our resolver not finishing a lookup", "EAI_AGAIN", msgs]]) {
    await runWith(code, 4, messages);
    ok(direct.hits.length === 4 && or.hits.length === 4 && !D.directBreakerState().open && D.directBreakerState().fails === 0, `${label} four times: the breaker stays closed and every call still goes direct (direct ${direct.hits.length}, fails ${D.directBreakerState().fails})`);
  }
  for (const [label, code] of [["two connections the upstream's host refused", "ECONNREFUSED"], ["two lookups answered no such name", "ENOTFOUND"], ["two of our timeouts on a short prompt", null]]) {
    await runWith(code, 2, msgs);
    ok(D.directBreakerState().open, `${label} open the breaker (fails ${D.directBreakerState().fails})`);
    const dBefore = direct.hits.length;
    await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
    ok(direct.hits.length === dBefore, `and the next call goes to OpenRouter without a direct attempt (${label})`);
  }
  D._setDirectBreakerNowForTest(null);
  setEnv(ON);
}
// Our own timeout on a light call counts only when the attempt ran the full
// configured direct timeout. A buyer whose payment authorization is close to
// its end gets a shorter attempt (paymentWindowTimeoutMs): its timeouts say
// nothing about the upstream and never count, however many. A large output
// cap (DIRECT_HEAVY_OUTPUT_TOKENS) is a heavy call: one buyer's timeouts on it
// do not count either.
{
  setEnv({ ...ON, DIRECT_UPSTREAM_TIMEOUT_MS: "60000", DIRECT_UPSTREAM_BREAKER_OPEN_MS: "60000" });
  const timeoutFetch = (prevFetch) => async (url, init) => {
    if (String(url) === `${DIRECT_BASE}/chat/completions`) {
      direct.hits.push({ url: String(url) });
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    return prevFetch(url, init);
  };
  // A buyer-signed EVM exact authorization whose validBefore leaves ~24 s of
  // settleable life: the direct attempt is clamped well under 60 s, and the
  // OpenRouter attempt after it still has room to start.
  const windowReq = () => {
    const vb = Math.floor(Date.now() / 1000) + 30;
    const payload = { x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { signature: "0x" + "1".repeat(130), authorization: { from: "0x" + "a".repeat(40), to: "0x" + "b".repeat(40), value: "1000", validAfter: "0", validBefore: String(vb), nonce: "0x" + randomBytes(32).toString("hex") } } };
    const hdr = Buffer.from(JSON.stringify(payload)).toString("base64");
    return { headers: { "payment-signature": hdr }, get(h) { return this.headers[String(h).toLowerCase()]; }, header(h) { return this.get(h); } };
  };
  const clampedMs = K.paymentWindowTimeoutMs(windowReq(), 60_000);
  ok(clampedMs > 0 && clampedMs < 60_000, `a short authorization clamps the attempt under the configured direct timeout (${clampedMs} ms)`);
  const run = async (n, { max_tokens = 32, withReq = false } = {}) => {
    reset();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = timeoutFetch(prevFetch);
    const states = [];
    try {
      for (let i = 0; i < n; i++) {
        await base.handler({ model: MODEL, messages: msgs, max_tokens }, withReq ? windowReq() : undefined);
        states.push(D.directBreakerState().open ? "open" : "closed");
      }
    } finally { globalThis.fetch = prevFetch; }
    return states;
  };
  const quietWarn = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };
  let states = await quietWarn(() => run(5, { withReq: true }));
  ok(direct.hits.length === 5 && states.every((x) => x === "closed") && D.directBreakerState().fails === 0, `five clamped short-prompt timeouts from one buyer never count (direct ${direct.hits.length}, fails ${D.directBreakerState().fails}, ${states.join(" ")})`);
  states = await quietWarn(() => run(3));
  ok(states.join(" ") === "closed closed open", `three full-length short-prompt timeouts open the breaker by the third (${states.join(" ")})`);
  ok(D.DIRECT_HEAVY_OUTPUT_TOKENS > 32 && D.DIRECT_HEAVY_OUTPUT_TOKENS <= K.TIERS["v1-chat"].maxTokens, `the heavy output threshold sits inside the tier's output cap (${D.DIRECT_HEAVY_OUTPUT_TOKENS})`);
  states = await quietWarn(() => run(4, { max_tokens: D.DIRECT_HEAVY_OUTPUT_TOKENS }));
  ok(direct.hits.length === 4 && states.every((x) => x === "closed") && D.directBreakerState().fails === 0, `four full-length timeouts on a large output cap (max_tokens ${D.DIRECT_HEAVY_OUTPUT_TOKENS}) count as heavy and leave the breaker closed (direct ${direct.hits.length}, fails ${D.directBreakerState().fails})`);
  reset();
  for (let i = 0; i < 4; i++) D.noteDirectOutcome(false, "timeout", "caller-clamped", { clamped: true });
  ok(!D.directBreakerState().open && D.directBreakerState().fails === 0, "the outcome reader ignores clamped timeouts");
  ok(D.directHeavyOutput({ max_completion_tokens: D.DIRECT_HEAVY_OUTPUT_TOKENS }) && !D.directHeavyOutput({ max_tokens: D.DIRECT_HEAVY_OUTPUT_TOKENS - 1 }), "max_completion_tokens reads as the output cap too");
  // A clamped deadline is the caller's own choice, so it never feeds the
  // shared unanswered rule either, whatever the caller count (heavy or not);
  // the same calls at full length from ten callers do open it.
  reset();
  await quietWarn(async () => { for (let i = 0; i < 30; i++) D.noteDirectOutcome(false, "timeout", `caller-clamped-${i % 10}`, { clamped: true }); });
  ok(!D.directBreakerState().open && D.directBreakerState().opens === 0 && D.directBreakerState().fails === 0, `clamped timeouts from ten callers leave the breaker closed (opens ${D.directBreakerState().opens}, fails ${D.directBreakerState().fails})`);
  reset();
  await quietWarn(async () => { for (let i = 0; i < 30; i++) D.noteDirectOutcome(false, "timeout", `caller-clamped-${i % 10}`, { clamped: true, heavy: true }); });
  ok(!D.directBreakerState().open && D.directBreakerState().opens === 0, `clamped heavy timeouts from ten callers leave the breaker closed (opens ${D.directBreakerState().opens})`);
  reset();
  await quietWarn(async () => { for (let i = 0; i < 30; i++) D.noteDirectOutcome(false, "timeout", `caller-full-${i % 10}`, { heavy: true }); });
  ok(D.directBreakerState().open && D.directBreakerState().opens >= 1 && D.directBreakerState().fails === 0, `full-length heavy timeouts from ten callers open the breaker through the unanswered rule (opens ${D.directBreakerState().opens})`);
  reset();
  await quietWarn(async () => { for (let i = 0; i < 30; i++) D.noteDirectOutcome(false, "timeout", "caller-clamped-one", { clamped: true }); });
  ok(!D.directBreakerState().open && D.directBreakerState().opens === 0 && D.directBreakerState().fails === 0, "thirty clamped timeouts from one caller leave it closed");
  setEnv(ON);
}
// A configured direct timeout above the route's default: the attempt runs
// the default (attemptTimeoutMs takes the lower), and with no payment window
// that is the full unclamped length, so its timeouts count.
{
  ok(!K.directAttemptClamped(K.UPSTREAM_TIMEOUT_MS, K.UPSTREAM_TIMEOUT_MS + 30_000, K.UPSTREAM_TIMEOUT_MS) && K.directAttemptClamped(K.UPSTREAM_TIMEOUT_MS - 1, K.UPSTREAM_TIMEOUT_MS + 30_000, K.UPSTREAM_TIMEOUT_MS) && K.directAttemptClamped(399, 400, K.UPSTREAM_TIMEOUT_MS), "clamped compares against the lower of the direct timeout and the route default");
  setEnv({ ...ON, DIRECT_UPSTREAM_TIMEOUT_MS: String(K.UPSTREAM_TIMEOUT_MS + 30_000), DIRECT_UPSTREAM_BREAKER_OPEN_MS: "60000" });
  reset();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) === `${DIRECT_BASE}/chat/completions`) { direct.hits.push({ url: String(url) }); throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }
    return prevFetch(url, init);
  };
  const states = [];
  const w = console.warn; console.warn = () => {};
  try {
    for (let i = 0; i < 3; i++) { await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 }); states.push(D.directBreakerState().open ? "open" : "closed"); }
  } finally { globalThis.fetch = prevFetch; console.warn = w; }
  ok(direct.hits.length === 3 && states.join(" ") === "closed closed open", `a direct timeout set above the route default: three full-length light timeouts open the breaker by the third (${states.join(" ")})`);
  setEnv(ON);
}
// A refusal of the request itself (any 4xx but auth, quota, capacity and a
// missing endpoint) is the buyer's request, which OpenRouter refuses too: it
// never opens the breaker, the word stays ok, honest traffic keeps going direct.
{
  setEnv({ ...ON, DIRECT_UPSTREAM_BREAKER_FAILS: "2", DIRECT_UPSTREAM_BREAKER_OPEN_MS: "60000" });
  const PBk = await import("../src/gateway-direct-pricebook.js");
  for (const status of [400, 409, 413, 422]) {
    reset();
    direct.plan = (req, res) => json(res, status, { error: { message: "temperature out of range", type: "invalid_request_error" } });
    or.plan = (req, res) => json(res, 400, { error: { message: "temperature out of range" } });
    for (let i = 0; i < 4; i++) { try { await base.handler({ model: MODEL, messages: msgs, max_tokens: 32, temperature: 1.5 }); } catch { /* refused by both */ } }
    ok(direct.hits.length === 4 && !D.directBreakerState().open && D.directBreakerState().fails === 0 && D.directUpstreamReport().upstreams.direct.failed.refused === 4, `four HTTP ${status} refusals from both upstreams: the breaker stays closed (direct hits ${direct.hits.length}, fails ${D.directBreakerState().fails})`);
    ok(PBk.directUpstreamWord() === "ok", `HTTP ${status} refusals: the public word stays ok`);
  }
  for (const [status, bucket] of [[401, "auth"], [403, "auth"], [402, "quota"], [429, "rate_limited"], [404, "not_found"], [500, "server_error"]]) {
    reset();
    direct.plan = (req, res) => json(res, status, { error: { message: "x" } });
    for (let i = 0; i < 2; i++) await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
    ok(D.directBreakerState().open && D.directUpstreamReport().upstreams.direct.failed[bucket] === 2, `two HTTP ${status} failures (${bucket}) still open the breaker`);
  }
  // A refused call on the half-open trial hands the trial to the next call
  // instead of holding the breaker shut for another period.
  reset();
  let now = Date.now();
  D._setDirectBreakerNowForTest(() => now);
  direct.plan = (req, res) => json(res, 503, { error: { message: "no qualifying worker" } });
  for (let i = 0; i < 2; i++) await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(D.directBreakerState().open, "refusal trial: opened by two 503s");
  now += 60_001;
  direct.plan = (req, res) => json(res, 400, { error: { message: "bad request" } });
  or.plan = (req, res) => json(res, 400, { error: { message: "bad request" } });
  try { await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 }); } catch { /* refused by both */ }
  ok(direct.hits.length === 3 && !D.directBreakerState().open && D.directBreakerState().halfOpen && !D.directBreakerState().trialInFlight, "a refused trial does not reopen the breaker: still half-open, the trial released");
  direct.plan = (req, res, body) => json(res, 200, answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO } }));
  or.plan = null;
  await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(direct.hits.length === 4 && !D.directBreakerState().open && !D.directBreakerState().halfOpen, "the next call takes the trial and closes it");
  D._setDirectBreakerNowForTest(null);
  setEnv(ON);
}
// Degraded lasts only as long as the open period: once it lapses the breaker
// is half-open and reads ok, with or without traffic; one trial at a time; a
// call the price check keeps on OpenRouter never takes (or starves) the trial.
{
  setEnv({ ...ON, DIRECT_UPSTREAM_BREAKER_FAILS: "2", DIRECT_UPSTREAM_BREAKER_OPEN_MS: "60000" });
  const PBk = await import("../src/gateway-direct-pricebook.js");
  reset();
  let now = Date.now();
  D._setDirectBreakerNowForTest(() => now);
  direct.plan = (req, res) => json(res, 503, { error: { message: "no qualifying worker" } });
  for (let i = 0; i < 2; i++) await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(D.directBreakerState().open && PBk.directUpstreamWord() === "degraded", "lapse: open and degraded inside the open period");
  now += 60_001;
  ok(!D.directBreakerState().open && D.directBreakerState().halfOpen && D.directBreakerState().reopensInMs === null && PBk.directUpstreamWord() === "ok", "lapse: past the open period with no traffic the breaker is half-open and the word reads ok");
  now += 24 * 3600_000;
  ok(PBk.directUpstreamWord() === "ok" && JSON.stringify(PBk.directUpstreamStatus()) === '{"status":"ok"}', "lapse: a day later with no traffic it still reads ok, not degraded");
  // A call kept on OpenRouter by the price check leaves the trial untouched.
  PBk._resetDirectPriceBookForTest();
  PBk._seedDirectPriceBookForTest({ [MODEL]: { direct: endpoint, endpoints: [cheapDirect] }, "qwen/qwen3.8-27b": { direct: cheapDirect, endpoints: [endpoint] } });
  const hitsBefore = direct.hits.length;
  await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(direct.hits.length === hitsBefore && !D.directBreakerState().trialInFlight && D.directBreakerState().halfOpen && PBk.directUpstreamWord() === "ok", "a price-kept call does not take the trial; the breaker is not the reason for any word");
  seedBook();
  ok(D.directBreakerAllows() === true && D.directBreakerAllows() === false && D.directBreakerState().trialInFlight, "one trial at a time: the second caller is held while the first is in flight");
  now += 60_001;
  ok(D.directBreakerAllows() === true, "a trial that never reports is released after one open period");
  D.noteDirectOutcome(true);
  ok(!D.directBreakerState().open && !D.directBreakerState().halfOpen, "a success closes it");
  D._setDirectBreakerNowForTest(null);
  setEnv(ON);
}
// Our own timeout on the direct link on a SHORT prompt counts toward the
// breaker: one caller is moved to OpenRouter by the third (default threshold).
// On a LONG prompt, several callers in a row (src/unanswered-rule.js, defaults
// 5 calls, 3 callers, 15 minutes, no answer between) open the breaker so the
// next callers go to OpenRouter; one caller's long prompts, or an answer
// between, do not.
{
  setEnv({ ...ON, DIRECT_UPSTREAM_BREAKER_OPEN_MS: "60000" });
  reset();
  const shortStates = [];
  {
    const warned = [];
    const realWarn = console.warn;
    console.warn = (...a) => { warned.push(a.join(" ")); };
    try {
      for (let i = 0; i < 3; i++) { D.noteDirectOutcome(false, "timeout", "caller-short"); shortStates.push(D.directBreakerState().open ? "open" : "closed"); }
    } finally { console.warn = realWarn; }
    ok(shortStates.join(" ") === "closed closed open" && !D.directBreakerAllows(), `three of our timeouts on one caller's short prompt open the breaker by the third (${shortStates.join(" ")})`);
    const sl = warned.find((w) => w.startsWith("[direct-upstream]"));
    ok(!!sl && /did not answer within our limit on a short prompt/.test(sl) && !/fail(?!ures)|outage|is down/i.test(sl), `the log line is neutral (${sl})`);
  }
  reset();
  for (let i = 0; i < 8; i++) D.noteDirectOutcome(false, "timeout", "caller-long", { heavy: true });
  ok(!D.directBreakerState().open && D.directBreakerAllows(), "eight of our timeouts on one caller's long prompts leave the direct link in use");
  reset();
  for (let i = 0; i < 4; i++) D.noteDirectOutcome(false, "timeout", `caller-${i}`, { heavy: true });
  D.noteDirectOutcome(true);
  for (let i = 0; i < 4; i++) D.noteDirectOutcome(false, "timeout", `caller-${i + 4}`, { heavy: true });
  ok(!D.directBreakerState().open, "an answer between clears the count");
  reset();
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...a) => { warned.push(a.join(" ")); };
  try {
    for (let i = 0; i < 5; i++) D.noteDirectOutcome(false, "timeout", `caller-${i % 3}`, { heavy: true });
  } finally { console.warn = realWarn; }
  ok(D.directBreakerState().open && !D.directBreakerAllows(), "five of our timeouts from three callers open the breaker");
  const line = warned.find((w) => w.startsWith("[direct-upstream]"));
  ok(!!line && /did not answer within our limit on 5 calls from 3 callers/.test(line) && !/fail|outage|is down/i.test(line), `the log line is neutral (${line})`);
  const before = or.hits.length, dBefore = direct.hits.length;
  await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
  ok(direct.hits.length === dBefore && or.hits.length === before + 1, "and the next call goes to OpenRouter without a direct attempt");
  setEnv(ON);
}
// A half-open trial granted to a call whose payment window cannot fit an
// attempt (the 504 is thrown before anything is sent) is released at once:
// the next eligible call takes the trial, goes direct and reports.
{
  setEnv({ ...ON, DIRECT_UPSTREAM_BREAKER_FAILS: "2", DIRECT_UPSTREAM_BREAKER_OPEN_MS: "60000" });
  for (const stream of [false, true]) {
    const label = stream ? "stream" : "plain";
    reset();
    let now = Date.now();
    D._setDirectBreakerNowForTest(() => now);
    direct.plan = (req, res) => json(res, 503, { error: { message: "no qualifying worker" } });
    for (let i = 0; i < 2; i++) await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
    ok(D.directBreakerState().open, `${label} window trial: opened by two 503s`);
    now += 60_001;
    const hitsBefore = direct.hits.length;
    const orBefore = or.hits.length;
    let err = null;
    try {
      const out = await base.handler({ model: MODEL, messages: msgs, max_tokens: 32, stream }, { headers: {}, cdnSyncDeadlineMs: Date.now() + 2_000 });
      if (stream) await out.__sse(fakeRes());
    } catch (e) { err = e; }
    ok(err?.statusCode === 504 && direct.hits.length === hitsBefore && or.hits.length === orBefore, `${label}: too little window is a 504 with nothing sent upstream`);
    ok(D.directBreakerState().halfOpen && !D.directBreakerState().trialInFlight, `${label}: the unsent trial is released (still half-open, no trial in flight)`);
    direct.plan = (req, res, body) => json(res, 200, answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO } }));
    await base.handler({ model: MODEL, messages: msgs, max_tokens: 32 });
    ok(direct.hits.length === hitsBefore + 1 && !D.directBreakerState().open && !D.directBreakerState().halfOpen, `${label}: the next eligible call takes the trial, goes direct and closes it`);
    D._setDirectBreakerNowForTest(null);
  }
  // A release names its own grant: a stale release never frees a later trial.
  reset();
  let now = Date.now();
  D._setDirectBreakerNowForTest(() => now);
  for (let i = 0; i < 2; i++) D.noteDirectOutcome(false, "server_error");
  now += 60_001;
  const first = D.directBreakerTake();
  D.directBreakerRelease(first);
  const second = D.directBreakerTake();
  D.directBreakerRelease(first);
  ok(first?.trial && second?.trial && D.directBreakerState().trialInFlight && D.directBreakerTake() === null, "a stale release does not free another call's trial");
  D.directBreakerRelease(second);
  ok(!D.directBreakerState().trialInFlight && D.directBreakerTake()?.trial === true, "its own release frees it for the next caller");
  D._setDirectBreakerNowForTest(null);
  setEnv(ON);
}

// ---- streams ------------------------------------------------------------------
reset();
direct.plan = (req, res, body) => sse(res, [
  { id: "c1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "hel" } }] },
  { id: "c1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] },
  { id: "c1", object: "chat.completion.chunk", model: body.model, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: DIRECT_MICRO / 1e6 }, x_vendor: { charged_micro: DIRECT_MICRO } },
  "[DONE]",
]);
{
  const out = await base.handler({ model: MODEL, messages: msgs, max_tokens: 32, stream: true });
  const res = fakeRes();
  await out.__sse(res);
  await flush();
  const text = res.chunks.join("");
  const h = direct.hits[0];
  ok(direct.hits.length === 1 && or.hits.length === 0 && res.status === 200, "stream: a listed model streams from the direct stub");
  ok(h?.body?.stream === true && h.body.stream_options?.include_usage === true && h.body.provider?.zdr === true && Number.isInteger(h.body.max_tokens), "stream: the direct body asks for usage, carries zdr and max_tokens");
  ok(text.includes("hel") && text.includes("[DONE]"), "stream: the answer frames reach the buyer");
  ok(!text.includes("x_vendor") && !text.includes("charged_micro") && !/"cost"/.test(text), "stream: no billing field reaches the buyer");
  ok(!text.includes(`"model":"${MAPPED}"`) && text.includes(`"model":"${MODEL}"`), "stream: frames name the buyer's model id");
  ok(gatewaySpend().length === 1 && gatewaySpend()[0].usd === DIRECT_MICRO / 1e6, "stream: metered once, at the direct cost");
}
// The charge in a frame of its own, before or after a usage frame that has no
// cost: stripped from the buyer's stream and metered once, at that charge.
for (const [label, order] of [["before", ["charge", "usage"]], ["after", ["usage", "charge"]]]) {
  reset();
  direct.plan = (req, res, body) => {
    const frames = [{ id: "c1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: "stop" }] }];
    for (const k of order) frames.push(k === "charge" ? { id: "c1", object: "chat.completion.chunk", model: body.model, choices: [], x_vendor: { charged_micro: DIRECT_MICRO } } : { id: "c1", object: "chat.completion.chunk", model: body.model, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
    sse(res, [...frames, "[DONE]"]);
  };
  const out = await base.handler({ model: MODEL, messages: msgs, max_tokens: 32, stream: true });
  const res = fakeRes();
  await out.__sse(res);
  await flush();
  const text = res.chunks.join("");
  ok(text.includes("hello") && !text.includes("x_vendor") && !text.includes("charged_micro") && !/"cost"/.test(text), `stream, charge frame ${label} the usage frame: no billing field reaches the buyer`);
  ok(gatewaySpend().length === 1 && gatewaySpend()[0].usd === DIRECT_MICRO / 1e6, `stream, charge frame ${label} the usage frame: metered once, at the direct charge (${JSON.stringify(gatewaySpend())})`);
  ok(!D.directUpstreamReport().anomalies.stream_no_cost, `stream, charge frame ${label} the usage frame: not counted as a stream without a cost`);
}
{
  reset();
  direct.plan = (req, res, body) => sse(res, [
    { id: "c1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }] },
    { id: "c1", object: "chat.completion.chunk", model: body.model, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
    "[DONE]",
  ]);
  const out = await base.handler({ model: MODEL, messages: msgs, max_tokens: 32, stream: true });
  const res = fakeRes();
  await out.__sse(res);
  await flush();
  ok(D.directUpstreamReport().anomalies.stream_no_cost === 1 && !gatewaySpend().some((x) => typeof x.usd === "number" && x.usd > 0), "stream with no charge anywhere: the usage frame is still reported once, as a stream without a cost");
}
for (const [label, plan] of [
  ["503", (req, res) => json(res, 503, { error: { message: "no qualifying worker" } })],
  ["an error first frame", (req, res) => sse(res, [{ error: { message: "capacity", code: "capacity" } }])],
  ["a timeout", (req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": keep-alive\n\n"); }],
]) {
  reset();
  direct.plan = plan;
  or.plan = (req, res, body) => sse(res, [
    { id: "g1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: "fallback" }, finish_reason: "stop" }] },
    { id: "g1", object: "chat.completion.chunk", model: body.model, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: OR_COST, is_byok: false } },
    "[DONE]",
  ]);
  const out = await base.handler({ model: MODEL, messages: msgs, max_tokens: 32, stream: true });
  const res = fakeRes();
  let err = null;
  try { await out.__sse(res); } catch (e) { err = e; }
  await flush();
  const text = res.chunks.join("");
  ok(!err && direct.hits.length === 1 && or.hits.length === 1 && text.includes("fallback"), `stream ${label}: falls back to OpenRouter exactly once${err ? ` (threw ${err.statusCode} ${err.message})` : ""}`);
  ok(!text.includes("capacity") && !/"cost"/.test(text) && !text.includes("is_byok"), `stream ${label}: nothing from the failed attempt or the bill reaches the buyer`);
  ok(gatewaySpend().length === 1 && gatewaySpend()[0].usd === OR_COST, `stream ${label}: metered once, at OpenRouter's cost`);
}

// ---- the A/B share ---------------------------------------------------------------
direct.plan = (req, res, body) => json(res, 200, answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO } }));
setEnv({ ...ON, DIRECT_UPSTREAM_SHARE: "0" });
reset();
for (let i = 0; i < 20; i++) await base.handler({ model: MODEL, messages: msgs, max_tokens: 16 });
ok(direct.hits.length === 0 && or.hits.length === 20, "share 0: nothing is sent to the direct upstream");
ok(D.directUpstreamReport().skipped.share === 20, "share 0: each skip is counted");
setEnv({ ...ON, DIRECT_UPSTREAM_SHARE: "50" });
reset();
// reset() clears the plan: the direct stub answers at its own (lower) cost, so
// the measured backstop never trips during the split.
direct.plan = (req, res, body) => json(res, 200, answer(body.model, { x_vendor: { charged_micro: DIRECT_MICRO } }));
let seed = 42;
D._setDirectUpstreamRngForTest(() => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; });
const N = 200;
for (let i = 0; i < N; i++) await base.handler({ model: MODEL, messages: msgs, max_tokens: 16 });
D._setDirectUpstreamRngForTest(null);
ok(direct.hits.length + or.hits.length === N, "share 50: every call answered by exactly one upstream");
ok(direct.hits.length >= N * 0.4 && direct.hits.length <= N * 0.6, `share 50: the split is within 40-60% (direct ${direct.hits.length} of ${N})`);
{
  const r = D.directUpstreamReport();
  ok(r.upstreams.direct.ok === direct.hits.length && r.upstreams.openrouter.ok === or.hits.length && r.upstreams.direct.latencyMs.p50 !== null && r.upstreams.openrouter.latencyMs.p90 !== null, "the A/B report counts each upstream and carries p50/p90 latency");
  ok(!JSON.stringify(r).includes("127.0.0.1") && !JSON.stringify(r).includes("direct-test-key"), "the A/B report carries no URL or key");
}

// ---- booted: operator view and privacy page -------------------------------------
setEnv({});
const TOKEN = "direct-upstream-test-operator-token-0123456789";
// PORT=0, the port read back from the listening line (scripts/lib/boot-server.js).
// Readiness is polled here with the real fetch: the global one is the stub above.
async function boot(extraEnv) {
  const srv = await bootServer({ env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", AGENT402_OPERATOR_TOKEN: TOKEN, ...extraEnv }, stores: "direct-upstream", readyPath: null });
  let up = false;
  await waitUntil(async () => {
    try { up = (await realFetch(`${srv.url}/health`)).ok; } catch { /* booting */ }
    return up;
  }, { deadlineMs: 120_000, stepMs: 500 });
  return { child: srv.child, url: srv.url, up, log: { join: () => srv.log() }, srv };
}
const stop = (b) => b.srv.stop();
{
  const b = await boot({ ...ON, ...BOOT_STUBS, DIRECT_UPSTREAM_SINCE: "2026-01-01", DIRECT_UPSTREAM_NAME: "Example <Inference> & Co", DIRECT_UPSTREAM_POLICY_URL: "https://example.com/privacy?a=1&b=2" });
  try {
    ok(b.up, "server booted inside the 120 s deadline with the direct upstream configured");
    const anon = await realFetch(`${b.url}/__operator/direct-upstream.json`);
    const wrong = await realFetch(`${b.url}/__operator/direct-upstream.json`, { headers: { Authorization: "Bearer not-the-token-0123456789-abcdef" } });
    ok(anon.status === 404 && wrong.status === 404, "the operator view answers 404 without the operator token");
    const r = await realFetch(`${b.url}/__operator/direct-upstream.json`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const j = await r.json().catch(() => ({}));
    ok(r.status === 200 && j.configured === true && j.upstreams?.direct && /no-store/.test(r.headers.get("cache-control") || ""), "with the token: the report, never cached");
    const html = await (await realFetch(`${b.url}/privacy`)).text();
    ok(html.includes("direct inference provider") && html.includes("Zero data retention is requested on every such call") && html.includes("calls to listed models") && !/open-weight/i.test(html), "/privacy carries the sentence while configured, naming listed models (the switch takes any id)");
    // The shell marks an off-site link with its arrow (markExternalLinks, src/ledger-chrome.js): read the item without it.
    const item = ((html.match(/<li id="direct-inference">([\s\S]*?)<\/li>/) || [])[1] || "").replace(/<span class="ml-out" aria-hidden="true">&#160;↗<\/span>/g, "");
    ok(item.includes("Example &lt;Inference&gt; &amp; Co") && item.includes('<a href="https://example.com/privacy?a=1&amp;b=2" rel="noopener">its privacy policy</a>') && /zero data retention is requested on every such call/.test(item) && !html.includes("<Inference>"), `/privacy Third parties names the provider, escaped, with its policy link (${item.slice(0, 80)})`);
    ok(/processed and stored there, except where a provider listed under Third parties operates elsewhere, and AI model requests/.test(html) && !/as noted there/.test(html), "/privacy: the location sentence carries its exception while configured, pointing at nothing the item does not say");
    ok(/Zero data retention is requested on every such call\./.test(html) && !/the provider's gateway stores no prompts|keep no prompts or outputs|or refuses it/.test(html), "/privacy claims the zero-retention request and nothing about how the provider serves or refuses");
    ok(!b.log.join("").includes("direct-test-key"), "the boot log never prints the key");
  } finally { await stop(b); }
}
{
  const b = await boot({});
  try {
    const html = await (await realFetch(`${b.url}/privacy`)).text();
    ok(b.up && !html.includes("direct inference provider") && !html.includes('id="direct-inference"') && /processed and stored there, except AI model requests/.test(html), "/privacy leaves the sentence, the Third parties item and the location exception out while unconfigured");
    const r = await realFetch(`${b.url}/__operator/direct-upstream.json`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    ok((await r.json()).configured === false, "the operator view reads configured false while off");
  } finally { await stop(b); }
}
// The Third parties item without a name or with a policy URL that is not https,
// and the boot warnings that say why the page does not move or name anyone.
{
  ok(/served by a direct inference provider instead of OpenRouter/.test(D.directUpstreamThirdPartyText(ON)) && !D.directUpstreamThirdPartyText(ON).includes("<a "), "no name, no policy: the item says a direct inference provider, no link");
  ok(!D.directUpstreamThirdPartyText({ ...ON, DIRECT_UPSTREAM_POLICY_URL: "http://example.com/p" }).includes("<a ") && !D.directUpstreamThirdPartyText({ ...ON, DIRECT_UPSTREAM_POLICY_URL: "javascript:alert(1)" }).includes("<a "), "a policy URL that is not https is never linked");
  ok(D.directUpstreamThirdPartyText({}) === "" && D.directUpstreamLocationText({}) === "" && D.directUpstreamLocationText(ON) !== "", "unconfigured: no item and no location exception");
  ok(D.directUpstreamName({ DIRECT_UPSTREAM_NAME: "A\u200bB\u0007  C" }) === "AB C" && D.directUpstreamName({ DIRECT_UPSTREAM_NAME: "x".repeat(200) }).length === 60, "the name drops invisible and control characters and is capped");
  const w = (env) => D.directUpstreamBootWarnings(env).join("\n");
  ok(/without a valid DIRECT_UPSTREAM_SINCE/.test(w(ON)) && /without a valid DIRECT_UPSTREAM_SINCE/.test(w({ ...ON, DIRECT_UPSTREAM_SINCE: "2026-02-30" })) && !/DIRECT_UPSTREAM_SINCE/.test(w({ ...ON, DIRECT_UPSTREAM_SINCE: "2026-01-01" })), "boot warning: configured without a valid DIRECT_UPSTREAM_SINCE (the date then does not move)");
  ok(/DIRECT_UPSTREAM_POLICY_URL is not an https URL/.test(w({ ...ON, DIRECT_UPSTREAM_POLICY_URL: "http://x.example" })) && !/DIRECT_UPSTREAM_POLICY_URL/.test(w({ ...ON, DIRECT_UPSTREAM_POLICY_URL: "https://x.example/p" })), "boot warning: a policy URL that is not https");
  ok(!/SINCE|POLICY|NAME/.test(w({})), "boot warnings: none while unconfigured");
}
// The printed date: the later of the page's own and DIRECT_UPSTREAM_SINCE, only while configured and once reached.
{
  const page = "x last updated 2026-11-05. y";
  ok(D.withDirectUpstreamDate(page, {}, "2027-01-01") === page, "date: unconfigured, the page's own date");
  ok(D.withDirectUpstreamDate(page, { ...ON, DIRECT_UPSTREAM_SINCE: "2026-12-01" }, "2027-01-01").includes("2026-12-01"), "date: configured and reached, the later SINCE prints");
  ok(D.withDirectUpstreamDate(page, { ...ON, DIRECT_UPSTREAM_SINCE: "2026-12-01" }, "2026-11-20") === page, "date: SINCE after today keeps the page's own");
  ok(D.withDirectUpstreamDate(page, { ...ON, DIRECT_UPSTREAM_SINCE: "2026-02-30" }, "2027-01-01") === page, "date: an invalid SINCE keeps the page's own");
}

direct.server.close(); or.server.close();
globalThis.fetch = realFetch;
// Streams that repeat usage on every chunk and carry the charge only on the
// last frame are metered at that charge, once (and the last usage, not the
// first, is what reports when no charge ever arrives).
{
  const runScrub = (frames) => {
    const calls = [];
    const sc = K.createSseUsageScrubber({ vendorKeys: true, onUsage: (u, c) => calls.push({ tok: u?.completion_tokens, cost: c }) });
    for (const f of frames) sc.push(`data: ${JSON.stringify(f)}\n\n`);
    sc.flush();
    return calls;
  };
  const chunk = (t) => ({ choices: [{ delta: { content: "x" } }], usage: { prompt_tokens: 10, completion_tokens: t } });
  const d = runScrub([chunk(1), chunk(2), { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 }, x_vendor: { charged_micro: 4321 } }]);
  ok(d.length === 1 && d[0].tok === 5 && Math.abs(d[0].cost - 0.004321) < 1e-12, `usage on every chunk, charge on the last frame: metered once at that charge (${JSON.stringify(d)})`);
  const e = runScrub([chunk(1), chunk(3)]);
  ok(e.length === 1 && e[0].tok === 3 && e[0].cost === null, `usage on every chunk with no charge: the last usage reports, uncharged (${JSON.stringify(e)})`);
  // The charge rides a usage frame, and another usage frame follows it: the
  // charged frame reports once, and the trailing one is never a second report.
  const f = runScrub([{ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 }, x_vendor: { charged_micro: 4321 } }, chunk(5)]);
  ok(f.length === 1 && f[0].tok === 5 && Math.abs(f[0].cost - 0.004321) < 1e-12, `a charged usage frame then a trailing usage frame: one report, at the charge (${JSON.stringify(f)})`);
}
// Map gaps (directMapGaps): a direct attempt is made only for an exact mapped
// id, so a mapped id that is never sent, and a family failover the map misses,
// are named instead of staying on OpenRouter without a word.
{
  const gaps = (env, offered = []) => K.directMapGaps(D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_MODELS: env }).models, { offered }).map((g) => `${g.code}:${g.id}`).sort().join(",");
  const [req, [succ]] = Object.entries(K.AVAILABILITY_SUCCESSORS).find(([r]) => r.startsWith("deepseek/"));
  const bare = (id) => id.slice(id.indexOf("/") + 1);
  ok(gaps("deepseek/deepseek-v4.1-flash=a", [bare(succ)]) === `successor_unmapped:${succ}`, `a mapped family whose failover successor the upstream offers, unmapped, is a gap (${gaps("deepseek/deepseek-v4.1-flash=a", [bare(succ)])})`);
  ok(gaps("deepseek/deepseek-v4.1-flash=a", [succ]) === `successor_unmapped:${succ}`, "a listing that names the full id offers it too");
  ok(gaps("deepseek/deepseek-v4.1-flash=a", ["deepseek-v4.1-flash"]) === "", "a successor the upstream does not offer is no gap");
  ok(gaps(`deepseek/deepseek-v4.1-flash=a,${succ}=b`, [bare(succ)]) === "", "mapping the successor closes it");
  ok(gaps(`${req}=a`, [bare(succ)]) === "", "a mapped requested id keeps the pair covered (its own attempt goes direct first)");
  // deepseek-chat names a successor per tier: v4-flash where the tier admits it
  // (base, metered), v4.1-flash on auto and grounded. Each one a tier picks is
  // judged on its own, so mapping one never covers the other tiers' failover.
  {
    const V41 = "deepseek/deepseek-v4.1-flash";
    ok(req === "deepseek/deepseek-chat" && K.AVAILABILITY_SUCCESSORS[req].join() === `${succ},${V41}`, `deepseek-chat names ${succ}, then ${V41}`);
    const both = [bare(succ), bare(V41)];
    ok(gaps(`${succ}=b`, both) === `successor_unmapped:${V41}`, `v4-flash mapped, v4.1-flash offered and left out: the auto and grounded failover is a gap (${gaps(`${succ}=b`, both)})`);
    ok(gaps(`${V41}=a`, both) === `successor_unmapped:${succ}`, `v4.1-flash mapped, v4-flash offered and left out: the base and metered failover is a gap (${gaps(`${V41}=a`, both)})`);
    ok(gaps(`${succ}=b,${V41}=a`, both) === "", "both successors mapped: no gap");
    ok(gaps(`${succ}=b`, [bare(succ)]) === "", "control: v4.1-flash not offered reads no gap");
    const offline = K.directMapGaps(D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_MODELS: `${succ}=b` }).models);
    ok(offline.some((g) => g.code === "successor_unchecked" && g.id === V41 && g.info === true) && offline.every((g) => g.info === true) && offline.filter((g) => g.id === V41).length === 1, `with no listing the unmapped successor is info only, named once (${offline.map((g) => `${g.code}:${g.id}`).join()})`);
  }
  // An open-weight id under a vendor prefix says nothing of the vendor's hosted
  // models: mapping it alone must not demand pairs the upstream never serves.
  const oss = "openai/gpt-oss-120b";
  const ossGaps = gaps(`${oss}=gpt-oss-120b`, ["gpt-oss-120b", "gpt-oss-20b"]);
  ok(!/successor_/.test(ossGaps), `an open-weight vendor id mapped alone demands no hosted-model pair (${ossGaps})`);
  ok(gaps(`${oss}=gpt-oss-120b`, ["gpt-oss-120b", bare(K.AVAILABILITY_SUCCESSORS["openai/gpt-4o-mini"][0])]).includes(`successor_unmapped:${K.AVAILABILITY_SUCCESSORS["openai/gpt-4o-mini"][0]}`), "the same map is a gap once the upstream offers the vendor's successor");
  const retired = Object.keys(K.RETIRING_MODELS).find((id) => K.retiringModel(id));
  ok(gaps(`${retired}=a`) === `retired:${retired}`, "a mapped id served as its successor before any attempt is a gap");
  ok(gaps("nowhere/model-x=a") === "no_tier:nowhere/model-x", "a mapped id no tier admits is a gap");
  // No listing (offline, boot): a family failover is info only, never a gap a
  // caller fails on; retired and no_tier still are.
  const offline = K.directMapGaps(D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_MODELS: `${MODEL}=${MAPPED},qwen/qwen3.8-27b=qwen3.8-27b,nowhere/model-x=a` }).models);
  ok(offline.some((g) => g.code === "successor_unchecked" && g.info === true && g.id === succ), "with no listing the suite's own map reads its deepseek failover as unchecked info");
  ok(offline.filter((g) => !g.info).map((g) => g.code).join(",") === "no_tier", "with no listing only retired and no_tier are failures");
  ok(K.directMapGaps(null).length === 0 && K.directMapGaps(new Map()).length === 0, "no map: no gaps");
  // deepseek-chat, listed by name on nano, mapped like its siblings or named:
  // a map that keeps the siblings and drops it leaves its own calls on
  // OpenRouter, so with a listing that offers it that is a gap.
  {
    const CHAT = "deepseek/deepseek-chat";
    ok(K.TIERS["v1-chat-nano"].prefixes.includes(CHAT) && K.tierAllows("v1-chat-nano", CHAT), "control: nano lists deepseek-chat by name");
    const siblings = `deepseek/deepseek-v4.1-flash=deepseek-v4.1-flash,${succ}=${bare(succ)}`;
    const offered = ["deepseek-v4.1-flash", bare(succ), bare(CHAT)];
    ok(gaps(siblings, offered) === `listed_unmapped:${CHAT}`, `siblings mapped, deepseek-chat offered and left out: a gap (${gaps(siblings, offered)})`);
    ok(gaps(`${siblings},${CHAT}=${bare(CHAT)}`, offered) === "", "mapped like its siblings: no gap");
    const cfg = D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_MODELS: `${siblings},${CHAT}=${bare(CHAT)}` });
    ok(D.directModelFor(CHAT, cfg) === bare(CHAT), "the mapped id resolves to its upstream id, so its own calls take a direct attempt");
    ok(gaps(siblings, ["deepseek-v4.1-flash", bare(succ)]) === "", "control: an upstream that does not offer deepseek-chat reads no gap");
    ok(gaps("qwen/qwen3.8-27b=qwen3.8-27b", ["qwen3.8-27b", bare(CHAT)]) === "", "control: a map with no deepseek id asks nothing of deepseek-chat");
    const noList = K.directMapGaps(D.directUpstreamConfig({ ...ON, DIRECT_UPSTREAM_MODELS: siblings }).models);
    ok(noList.some((g) => g.code === "listed_unchecked" && g.id === CHAT && g.info === true) && !noList.some((g) => !g.info), "with no listing it is info only, never a failure");
  }
  const server = serverSource();
  ok(/const all = directMapGaps\(\);\s*const gaps = all\.filter\(\(g\) => !g\.info\);[\s\S]{0,600}console\.warn\(`WARNING: DIRECT_UPSTREAM_MODELS has \$\{gaps\.length\} gap/.test(server), "the server names map gaps at boot, by code and count");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
