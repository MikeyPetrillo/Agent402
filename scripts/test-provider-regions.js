#!/usr/bin/env node
// OpenAI and Anthropic models are not served where the company does not serve
// (src/provider-regions.js), and nothing else changes there.
//
// PART 1, offline: the two lists, which place blocks which company, whose a
// model id is, and that every model-backed tool is classified.
// PART 2, one PAID-mode server with stub facilitators and a stub model upstream
// that records the model of every call: a buyer is placed by the CDN's own
// headers (or not at all), and the same requests from a served country are the
// controls. Then the same server with PROVIDER_REGIONS=off.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { bootPaidWires, sleep } from "./lib/paid-wires-rig.js";
import { connectMcp } from "./lib/mcp-x402-client.js";
import { PROVIDER_REGION_LISTS as LISTS, PLACE_CODES } from "../src/provider-region-lists.js";
import { companiesNotServing, companyOfModel, __asPlaceForTest as at, allowedModels, modelHere, assertModelHere, answerBlockedHere, modelRefusal, outsideProviderRegions, providerRegionsMiddleware, companiesBlockedHere, VIA_PLACE_HEADER } from "../src/provider-regions.js";
import { wireProviderRegions } from "../src/provider-region-tools.js";
import { SUMMARY_MODEL, summaryModel } from "../src/tools/pdf-summarize-kit.js";
import { ORIGIN_AUTH_HEADER } from "../src/cdn-client-ip.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const same = (a, b, m) => { let e = null; try { assert.deepEqual(a, b); } catch { e = JSON.stringify(a); } ok(e === null, e === null ? m : `${m} (got ${e})`); };

// ---- the lists --------------------------------------------------------------
for (const [c, l] of Object.entries(LISTS)) {
  ok(/^https:\/\/(?:www\.anthropic\.com|developers\.openai\.com)\//.test(l.url) && /^\d{4}-\d\d-\d\d$/.test(l.readAt), `${c}: the list names its page and the day it was read`);
  ok(new Set(l.supported).size === l.entries && l.supported.every((x) => PLACE_CODES.includes(x)), `${c}: one ISO code per entry of the page (${l.entries})`);
}
ok(new Set(PLACE_CODES).size === 250, "every ISO 3166-1 code and XK");
const BOTH = ["openai", "anthropic"];
for (const [place, want] of [
  ["CN", BOTH], ["HK", BOTH], ["MO", BOTH], ["RU", BOTH], ["BY", BOTH], ["VE", BOTH], ["CN-BJ", BOTH],
  ["AF", ["anthropic"]], ["MM", ["anthropic"]], ["YE", ["anthropic"]], ["UA-65", ["anthropic"]], ["UA-23", ["anthropic"]],
  ["JE", ["openai"]], ["GI", ["openai"]], ["CW", ["openai"]],
  ["US", []], ["US-NC", []], ["PR", []], ["GB", []], ["DE", []], ["TW", []], ["UA", []], ["UA-30", []], ["GL", []], ["BM", []],
  ["XX", []], ["T1", []], ["EU", []], ["", []], [null, []],
]) same(companiesNotServing(place), want, `${place || "no place"}: not served by ${want.join(" and ") || "neither"}`);
for (const [id, want] of [["openai/gpt-6-luna", "openai"], ["gpt-transcribe", "openai"], ["o3", "openai"], ["text-embedding-3-small", "openai"], ["omni-moderation-latest", "openai"], ["anthropic/claude-opus-5.5", "anthropic"], ["claude-haiku-5.5", "anthropic"],
  ["google/gemini-3.6-flash", null], ["deepseek/deepseek-v4.1-flash", null], ["microsoft/microsoft-decision-1", null], ["jev-latest", null], ["elevenlabs/scribe-v2", null], ["", null], [undefined, null]]) ok(companyOfModel(id) === want, `${id} is ${want || "another company's"} model`);

// ---- with no such place, nothing is read or changed ---------------------------
{
  const list = ["openai/a", "google/b"];
  ok(allowedModels(list) === list && modelHere("openai/a", "google/b") === "openai/a" && assertModelHere("openai/a") === undefined && !answerBlockedHere({ model: "openai/a" }), "no place: every function is a no-op");
  ok(at("US", () => allowedModels(list)) === list, "a served country: the same list object");
  same(at("CN", () => allowedModels(["openai/a", "google/b", "anthropic/c"])), ["google/b"], "CN: the chain keeps the other companies' models, in order");
  same(at("MM", () => allowedModels(["openai/a", "google/b", "anthropic/c"])), ["openai/a", "google/b"], "MM: only Anthropic's are left out");
  let e = null; try { at("CN", () => assertModelHere("claude-x")); } catch (x) { e = x; }
  ok(e?.statusCode === 403 && /^Anthropic does not serve its models in your location/.test(e.message), "CN: a call that would reach one is a 403");
  ok(at("CN", () => outsideProviderRegions(() => assertModelHere("claude-x"))) === undefined, "work already sold is written whoever's poll starts it");
  ok(at("CN", () => answerBlockedHere({ agent402_router: { served: "openai/gpt-6-luna" } })) && at("CN", () => answerBlockedHere({ meta: { synthesis_model: "anthropic/x" } })) && !at("CN", () => answerBlockedHere({ model: "google/x", note: "openai/" })), "a kept answer is read by the field that names its model");
}

// ---- judgment, transcription and the decision service -----------------------------
{
  const { judge, decisions, LUNA } = await import("../src/tools/judge-kit.js");
  const { setUpstreamCostsForTest } = await import("../src/upstream-costs.js");
  setUpstreamCostsForTest(JSON.parse(readFileSync(new URL("../docs/example-upstream-costs.json", import.meta.url), "utf8"))); // placeholder figures: only the order is read
  const keys = { OPENROUTER_API_KEY: "or-test-not-real", OPENAI_API_KEY: "sk-test-not-real", TYPESAFE_API_KEY: "" };
  const was = Object.fromEntries(Object.keys(keys).map((k) => [k, process.env[k]]));
  Object.assign(process.env, keys);
  const asked = [];
  const fetchImpl = async (_u, init) => { asked.push(JSON.parse(init.body).model); return new Response("{}", { status: 503 }); };
  const walk = async (place, fn) => { asked.length = 0; await at(place, () => fn().catch(() => {})); return [...asked]; };
  const q = { state: "a b c", questions: { ok: { type: "noul", instructions: "Is it fine?" } } };
  const us = await walk("US", () => judge(q, { fetchImpl })), hk = await walk("HK", () => judge(q, { fetchImpl }));
  ok(us.some((m) => companyOfModel(m) === "openai") && hk.length > 0 && hk.every((m) => companyOfModel(m) === null), `judge: the same walk without OpenAI's model in HK (US ${us}; HK ${hk})`);
  const dq = { input: "a b c", questions: [{ type: "predicate", name: "ok", instructions: "Is it fine?" }] };
  const dhk = await walk("HK", () => decisions(dq, { fetchImpl }));
  ok(dhk.length > 0 && dhk.every((m) => companyOfModel(m) === null), `decisions: a call that names no model is judged by another company's (${dhk})`);
  const [def] = [{ slug: "judge" }].map((d) => { wireProviderRegions([d]); return d; });
  ok(at("HK", () => modelRefusal(def, { ...q, model: LUNA }))?.status === 403 && at("HK", () => modelRefusal(def, q)) === null && modelRefusal(def, { ...q, model: LUNA }) === null, "judge: only a call that names OpenAI's model is refused, and only there");

  const { STT_TOOLS } = await import("../src/tools/stt-kit.js");
  const wav = Buffer.alloc(44 + 24000, 0x80);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + 24000, 4); wav.write("WAVE", 8); wav.write("fmt ", 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write("data", 36); wav.writeUInt32LE(24000, 40);
  const real = globalThis.fetch, heard = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("http://93.184.216.34/")) return new Response(wav, { status: 200, headers: { "content-type": "audio/wav" } });
    heard.push(init?.body instanceof FormData ? init.body.get("model") : null);
    return new Response(JSON.stringify({ text: "hello there", language: "en", words: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const hear = async (place) => { heard.length = 0; const out = await at(place, () => STT_TOOLS.find((t) => t.slug === "transcribe").handler({ url: "http://93.184.216.34/a.wav" })).catch((e) => ({ error: e.message })); return [heard[0], out.text || out.error]; };
  const sus = await hear("US"), shk = await hear("HK");
  ok(companyOfModel(sus[0]) === "openai" && shk[0] && companyOfModel(shk[0]) === null && shk[1] === "hello there", `transcribe: another company's model at the same price in HK (US ${sus}; HK ${shk})`);
  globalThis.fetch = real;
  for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v;

  const { callService } = await import("../src/tools/decide-kit.js");
  process.env.DECIDE_SERVICE_URL = "http://127.0.0.1:1"; process.env.DECIDE_INTERNAL_TOKEN = "t".repeat(32);
  const bodies = [];
  const svc = async (_u, init) => { bodies.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); };
  await at("HK", () => callService("/x", { task: "t" }, { fetchImpl: svc })); await callService("/x", { task: "t" }, { fetchImpl: svc });
  same(bodies, [{ task: "t", avoidModelsOf: BOTH }, { task: "t" }], "decide names the companies to the decision service, and nothing elsewhere");
  delete process.env.DECIDE_SERVICE_URL; delete process.env.DECIDE_INTERNAL_TOKEN;
  const { decide, state } = await import("../services/decide/server.js");
  const { decideConfig } = await import("../src/decide/config.js");
  const only = [];
  state.llm = { call: async (_s, _u, o = {}) => { only.push(o.only || null); return null; }, stats: () => ({}) };
  state.jev = { judge: async () => null, choose: async () => null, checkParams: async () => null };
  state.loadedRows = 1;
  const plan = (avoidModelsOf) => decide({ task: "resolve an ENS name", depth: "plan", ...(avoidModelsOf ? { avoidModelsOf } : {}), deadlineAt: Date.now() + 8000 }).catch(() => null);
  await plan(BOTH); const there = only.splice(0); await plan(); const here = only.splice(0);
  ok(there.length > 0 && there.every((o) => Array.isArray(o) && !o.some((m) => companyOfModel(m))) && here.length > 0 && here.some((o) => o === null || o.includes(decideConfig().modelFallback)), `the decision service plans without them, and as before elsewhere (${JSON.stringify(there[0])}; ${JSON.stringify(here[0])})`);
}

// ---- our own replays carry the place, proven by this process's secret -----------
{
  const { createAsyncJobs, LOOPBACK_HEADER } = await import("../src/async-jobs.js");
  const { isOwnReplay } = await import("../src/own-replay.js");
  const { mcpLoopbackHeaders } = await import("../src/mcp-loopback.js");
  const sent = [];
  const jobs = createAsyncJobs({
    port: 1, asyncRouteOf: () => ({ slug: "x", price: "$0.01" }), log: () => {},
    store: { atCapacity: () => false, create: async () => ({ taskId: "a".repeat(48), createdAtMs: 1, status: "working" }), update() {}, complete: async () => {}, fail: async () => {}, RUN_TIMEOUT_MS: 1000, POLL_MS: 1000, TTL_MS: 1000 },
    fetchImpl: async (_u, init) => { sent.push(init.headers); return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); },
  });
  const run = (country) => new Promise((done) => {
    const req = { method: "POST", viaCdn: true, originalUrl: "/v1/x", ip: "198.51.100.9", body: {}, socket: {}, headers: { "cf-ipcountry": country, prefer: "respond-async", "content-type": "application/json", "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: {} })).toString("base64") } };
    const res = { once() {}, status() { return res; }, set() { return res; }, json: done };
    providerRegionsMiddleware({ isReplay: isOwnReplay })(req, res, () => jobs.middleware(req, res, () => done(null)));
  });
  await run("HK"); await run("US");
  ok(sent.length === 2 && sent[0][VIA_PLACE_HEADER] === "HK" && !(VIA_PLACE_HEADER in sent[1]), "an async job's replay names HK, and nothing for a served country");
  const read = (headers) => { let got = null; const req = { headers: { ...headers }, socket: { remoteAddress: "127.0.0.1" } }; providerRegionsMiddleware({ isReplay: isOwnReplay })(req, { once() {} }, () => { got = [...companiesBlockedHere()]; }); return [got, VIA_PLACE_HEADER in req.headers]; };
  same(read(sent[0]), [BOTH, false], "its route reads the place and removes the header");
  same(read({ ...sent[0], [LOOPBACK_HEADER]: "f".repeat(48) }), [[], false], "the same header beside another token is removed and never read");
  const mcp = at("HK", () => mcpLoopbackHeaders());
  same(read(Object.fromEntries(Object.entries(mcp).map(([k, v]) => [k.toLowerCase(), v]))), [BOTH, false], "the connector's replay names it too");
  ok(!(VIA_PLACE_HEADER in mcpLoopbackHeaders()), "and adds nothing for a served country");
}

// ---- the paid server ----------------------------------------------------------
const SECRET = "origin-secret-for-tests-" + "w".repeat(16);
let n = 0;
const from = (country, extra = {}) => ({ "x-forwarded-for": "104.16.0.9", "cf-connecting-ip": `198.51.100.${1 + (n++ % 250)}`, [ORIGIN_AUTH_HEADER]: SECRET, ...(country ? { "cf-ipcountry": country } : {}), ...extra });
const ENV = { CDN_PROXY: "cloudflare", CDN_ORIGIN_SECRET: SECRET, TRUST_PROXY_HOPS: "1", OPENAI_API_KEY: "stub-key-never-used", SLOW_SYNC_WINDOW_SECONDS: "off", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" };
const msgs = [{ role: "user", content: "hi" }];
const chat = (body = {}, path = "/v1/chat/completions") => ({ method: "POST", path, body: { messages: msgs, max_tokens: 64, ...body } });
setTimeout(() => { console.error("FAIL - timed out"); process.exit(1); }, 420_000).unref();

let rig = null;
const models = [];
const boot = async (label, env) => {
  rig = await bootPaidWires({ label, env: { ...ENV, ...env } });
  models.length = 0;
  rig.st.llmHook = async ({ j, path }) => { if (j?.model) models.push(`${path.endsWith("/embeddings") ? "embed:" : ""}${j.model}`); return false; };
};
const ask = async (route, headers = {}) => {
  const r = await fetch(`${rig.url}${route.path}`, { method: route.method, headers: { "content-type": "application/json", ...headers }, ...(route.method === "POST" && route.body !== null ? { body: JSON.stringify(route.body) } : {}) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text, headers: r.headers };
};
/** One paid call from `headers`; resolves { status, model, paid, json }. */
const buy = async (route, headers) => {
  const w = await rig.wallet("evm"); rig.fund(w, 10n ** 12n);
  models.length = 0;
  const r = await rig.pay(w, { ...route, headers });
  await sleep(60);
  return { status: r.status, model: models[0] || null, all: [...models], paid: rig.outcomesOf(w).settled, json: r.json, w };
};
const textOf = (r) => JSON.stringify(r.json);

try {
  await boot("provider-regions", {});
  const pricing = await (await fetch(`${rig.url}/api/pricing`)).json();
  const listed = (pricing.tools || pricing.endpoints || []).filter((t) => t.modelBacked === true).map((t) => t.slug);
  // Every model-backed tool either names the models it needs, or reaches
  // another company's model by itself (checked below or in its own kit).
  const wired = new Set(wireProviderRegions(listed.map((slug) => ({ slug }))));
  const MOVES = new Set(["answer", "dub", "redact-chat", "summarize", "second-opinion", "pdf-summarize", "loop-gate", "decide", "decide-execute", "v1-rerank", "v1-audio-speech", "v1-images", "v1-images-fast", "v1-images-pro", "v1-images-edit", "v1-videos", "image-animate", "tts", "tts-hd", "tts-lite", "v1-audio-transcriptions", "v1-audio-transcriptions-pro"]);
  const loose = listed.filter((s) => !wired.has(s) && !MOVES.has(s) && !/^skill-|-pack$/.test(s));
  ok(listed.length > 30 && loose.length === 0, `every listed model-backed tool is classified (${listed.length}; unclassified: ${loose.join(", ") || "none"})`);

  // The gateway picks the model: the next company's answers, at the same price.
  for (const [path, us] of [["/v1/nano/chat/completions", "openai/gpt-6-luna"], ["/v1/chat/completions", "openai/gpt-6-luna"], ["/v1/pro/chat/completions", "openai/gpt-6.1-terra"], ["/v1/premium/chat/completions", "anthropic/claude-opus-5.5"], ["/v1/auto/chat/completions", "openai/gpt-5.6-luna"], ["/v1/metered/chat/completions", "anthropic/claude-haiku-5.5"]]) {
    const body = path.includes("premium") ? { reasoning: { effort: "max" }, max_tokens: 8000 } : {};
    const a = await buy(chat(body, path), from("US")), b = await buy(chat(body, path), from("HK"));
    ok(a.status === 200 && a.model === us && a.paid === 1, `${path}: a US call is served ${us} as before (${a.status} ${a.model})`);
    ok(b.status === 200 && b.model && companyOfModel(b.model) === null && b.paid === 1, `${path}: the same call from HK is served, not refused, by ${b.model} (${b.status} ${textOf(b).slice(0, 160)})`);
  }
  for (const [path, body] of [["/v1/pro/messages", { max_tokens: 64, messages: msgs }], ["/v1/pro/responses", { input: "hi", max_output_tokens: 64 }], ["/v1/premium/messages", { max_tokens: 8000, effort: "max", messages: msgs }]]) {
    models.length = 0;
    const r = await buy({ method: "POST", path, body }, from("HK"));
    ok(r.model && r.all.every((m) => companyOfModel(m) === null), `${path}: an HK call that names no model is sent to another company's (${r.all.join(", ")})`);
  }
  // A named model of another company whose failover chain holds OpenAI's.
  {
    rig.st.llmStatus = 500;
    const us = await buy(chat({ model: "google/gemini-3.5-flash-lite" }), from("US"));
    const hk = await buy(chat({ model: "google/gemini-3.5-flash-lite" }), from("HK"));
    rig.st.llmStatus = 200;
    ok(us.all.some((m) => companyOfModel(m) === "openai") && hk.all.length > 0 && hk.all.every((m) => companyOfModel(m) === null), `a failover never reaches OpenAI from HK (US ${[...new Set(us.all)].join(" > ")}; HK ${[...new Set(hk.all)].join(" > ")})`);
  }
  // summarize and pdf-summarize name OpenAI's model themselves.
  {
    const hk = await buy({ method: "POST", path: "/api/summarize", body: { text: "x402 lets an agent pay for a request. ".repeat(20) } }, from("HK"));
    ok(summaryModel() === SUMMARY_MODEL && companyOfModel(SUMMARY_MODEL) === "openai" && hk.status === 200 && hk.model && companyOfModel(hk.model) === null, `summarize moves to another company's model in HK (${hk.status} ${hk.model})`);
  }
  // second-opinion asks several companies' models and leaves out the ones not served.
  {
    const so = { method: "POST", path: "/api/second-opinion", body: { question: "Should I sign a two-year lease?" } };
    const combine = (j) => /^You combine/.test(j.messages?.[0]?.content);
    rig.st.llmContent = (j) => (combine(j) ? "No.\nDISAGREEMENT: They agreed." : "stub reply");
    const us = await buy(so, from("US")), hk = await buy(so, from("HK"));
    ok(us.status === 200 && us.paid === 1 && us.json?.aiGenerated === true && new Set(us.all.map(companyOfModel)).size === 3, `second-opinion: a US call asks every company's model and settles (${us.status} ${us.all.join(", ")})`);
    ok(hk.status === 200 && hk.paid === 1 && hk.all.length === 3 && hk.all.every((m) => companyOfModel(m) === null), `second-opinion: an HK call is answered by the rest and settles (${hk.status} ${hk.all.join(", ")})`);
    rig.st.llmContent = (j) => (j.model === "openai/gpt-6-luna" ? "stub reply" : "");
    const one = await buy(so, from("US"));
    ok(one.status === 502 && one.paid === 0, `second-opinion: one reply only is an error and is not charged (${one.status}, ${one.paid} settled)`);
    rig.st.llmContent = null;
  }

  // Only such a model can answer: refused before any payment, in the wire's words.
  const only = [
    ["a named chat model", chat({ model: "gpt-6-luna" }), (j) => j.error?.code === "provider_region" && /without "model", or name google\//.test(j.error.message)],
    ["a named metered model", chat({ model: "anthropic/claude-haiku-5.5" }, "/v1/metered/chat/completions"), (j) => /^Anthropic does not serve/.test(j.error?.message)],
    ["a named model on the Messages wire", { method: "POST", path: "/v1/pro/messages", body: { model: "claude-sonnet-5-5", max_tokens: 64, messages: msgs } }, (j) => j.type === "error" && j.error?.type === "permission_error"],
    ["a named model on the Responses wire", { method: "POST", path: "/v1/pro/responses", body: { model: "gpt-6-sol", input: "hi" } }, (j) => j.error?.code === "provider_region"],
    ["embeddings", { method: "POST", path: "/v1/embeddings", body: { input: "hi" } }, (j) => j.provider === "openai"],
    ["the embed tool", { method: "POST", path: "/api/embed", body: { text: "hi" } }, (j) => /^OpenAI does not serve/.test(j.error)],
    ["image generation", { method: "POST", path: "/api/image-gen", body: { prompt: "a fox" } }, (j) => /v1-images tool/.test(j.error)],
    ["the llm tool", { method: "POST", path: "/api/llm", body: { messages: msgs } }, (j) => /v1-chat tool/.test(j.error)],
    ["moderation", { method: "POST", path: "/api/moderate", body: { text: "hi" } }, (j) => j.tool === "moderate"],
    ["transcription that names OpenAI's model", { method: "POST", path: "/api/transcribe", body: { url: "https://agent402.tools/fixtures/sample-speech.wav", model: "gpt-transcribe" } }, (j) => /without "model"/.test(j.error)],
    ["a report", { method: "POST", path: "/v1/dossier", body: { ticker: "AAPL" } }, (j) => /^Anthropic does not serve/.test(j.error?.message || j.error)],
  ];
  for (const [what, route, right] of only) {
    const us = await ask(route, from("US")), hk = await ask(route, from("HK")), none = await ask(route, {});
    ok(hk.status === 403 && hk.json?.charged === false && hk.json?.reason === "provider_region" && /Nothing was charged\./.test(hk.text) && right(hk.json) && !hk.headers.get("payment-required"), `${what}: HK is refused before a price is quoted (${hk.status} ${hk.text.slice(0, 260)})`);
    ok(us.status === 402 && none.status === 402, `${what}: a served country, and no country, are quoted as before (${us.status}, ${none.status})`);
  }
  // A payment signed elsewhere is not verified or settled.
  {
    const w = await rig.wallet("evm"); rig.fund(w, 10n ** 12n);
    const route = chat({ model: "gpt-6-luna" });
    const cred = await rig.credentialFor(w, route);
    const before = rig.st.events.length;
    const r = await rig.send({ ...route, headers: from("CN") }, cred);
    ok(r.status === 403 && rig.outcomesOf(w).attempts === 0 && rig.st.events.length === before, `a paid call from CN is refused and its payment is never settled (${r.status})`);
    const again = await rig.send({ ...route, headers: from("US") }, cred);
    ok(again.status === 200 && rig.outcomesOf(w).settled === 1, `the same payment still pays for the call from a served country (${again.status})`);
    // Its stored answer is an OpenAI model's: not handed out in HK.
    const w2 = await rig.wallet("evm"); rig.fund(w2, 10n ** 12n);
    const plain = chat({ max_tokens: 65 });
    const c2 = await rig.credentialFor(w2, plain);
    const first = await rig.send({ ...plain, headers: from("US") }, c2);
    await sleep(200);
    const kept = await rig.send({ ...plain, headers: from("HK") }, c2), replay = await rig.send({ ...plain, headers: from("US") }, c2);
    ok(first.status === 200 && kept.status === 403 && kept.json?.error === "provider_region" && replay.status === 200 && rig.outcomesOf(w2).settled === 1, `a kept answer an OpenAI model wrote is replayed in the US and not in HK (${first.status}, ${kept.status}, ${replay.status})`);
  }
  // Exactly the two companies, exactly where they do not serve.
  {
    const mm = [await ask(chat({ model: "gpt-6-luna" }), from("MM")), await ask(chat({ model: "claude-haiku-5.5" }), from("MM"))].map((r) => r.status);
    same(mm, [402, 403], "MM: OpenAI's model is quoted, Anthropic's is refused");
    const je = [await ask(chat({ model: "gpt-6-luna" }), from("JE")), await ask(chat({ model: "claude-haiku-5.5" }), from("JE"))].map((r) => r.status);
    same(je, [403, 402], "JE: the other way round");
    const others = [];
    for (const r of [chat({ model: "google/gemini-3.5-flash-lite" }), chat(), { method: "POST", path: "/api/sql-guard", body: { sql: "select 1" } }, { method: "POST", path: "/api/transcribe", body: { url: "https://agent402.tools/fixtures/sample-speech.wav" } }, { method: "POST", path: "/v1/images/generations", body: { prompt: "a fox" } }, { method: "POST", path: "/api/tts", body: { text: "hi" } }, { method: "POST", path: "/api/embed", body: {} }, { method: "GET", path: "/tools/embed" }, { method: "GET", path: "/reports" }, { method: "GET", path: "/v1/models" }]) others.push((await ask(r, from("HK"))).status);
    same(others, [402, 402, 402, 402, 402, 402, 402, 200, 200, 200], "HK: every other model, tool, probe and page answers as anywhere");
    const q = await buy({ method: "POST", path: "/api/sql-guard", body: { sql: "select 1" } }, from("CN"));
    ok(q.status === 200 && q.paid === 1, "CN: another tool is paid for and served");
  }
  // Nobody outside names a place: the header, the country and the loopback marker are all the caller's own words.
  {
    const r = chat({ model: "gpt-6-luna" });
    const got = [await ask(r, { "cf-ipcountry": "HK" }), await ask(r, { "x-agent402-via-place": "HK" }), await ask(r, from("US", { "x-agent402-via-place": "HK", "x-agent402-via": "mcp;k=" + "a".repeat(48) })), await ask(r, from("HK", { "x-agent402-via-place": "US", "x-agent402-via": "mcp;k=" + "a".repeat(48) })), await ask(r, from("XX"))].map((x) => x.status);
    same(got, [402, 402, 402, 403, 402], "a place is read from the CDN's proof only; a forged one neither blocks nor unblocks");
  }
  // The connector replays a call as a loopback request: the caller's place goes with it.
  for (const [country, want] of [["HK", true], ["US", false]]) {
    const c = await connectMcp(rig.url, { headers: () => from(country) });
    const say = (r) => JSON.stringify(r.content || r);
    const embed = say(await c.callTool("catalog.call", { slug: "embed", params: { text: "hi" } }));
    ok(/does not serve its models in your location/.test(embed) === want && /PaymentRequired|accepts|payment/i.test(embed) === !want, `the connector: embed from ${country} is ${want ? "refused" : "asked for payment"} (${embed.slice(0, 200)})`);
    const other = say(await c.callTool("catalog.call", { slug: "sql-guard", params: { sql: "select 1" } }));
    ok(!/in your location/.test(other), `the connector: another tool from ${country} answers as before`);
    await c.close();
  }
  // Card and subscription doors: never sold there.
  for (const [path, body] of [["/api/buy", { product: "dossier", input: "AAPL" }], ["/api/subscribe", { product: "fund-monitor", target: "x" }], ["/api/mpp/monitors/subscribe", { product: "fund-monitor", target: "x" }]]) {
    const hk = await ask({ method: "POST", path, body }, from("HK")), us = await ask({ method: "POST", path, body }, from("US"));
    ok(hk.status === 403 && /does not serve its models/.test(hk.text) && us.status !== 403, `${path}: a report is not sold in HK (${hk.status}; US ${us.status})`);
  }
  {
    const ipo = await ask({ method: "POST", path: "/api/subscribe", body: { product: "ipo-monitor", target: "all" } }, from("HK"));
    ok(ipo.status !== 403, `a watch no such model writes is sold as before (${ipo.status})`);
    const view = await rig.operator("/__operator/provider-regions.json");
    const row = (l, country, company) => (l || []).find((x) => x.country === country && x.company === company)?.calls || 0;
    ok(row(view.refused, "HK", "openai") > 5 && row(view.refused, "MM", "anthropic") === 1 && row(view.rerouted, "HK", "openai") > 3 && !JSON.stringify(view.refused.concat(view.rerouted)).includes("US"), `refusals and reroutes are counted by country on the operator view (${JSON.stringify({ refused: view.refused, rerouted: view.rerouted })})`);
    ok((await fetch(`${rig.url}/__operator/provider-regions.json`)).status === 404, "...and nowhere else");
  }
  await rig.stop();

  await boot("provider-regions-off", { PROVIDER_REGIONS: "off" });
  const off = await buy(chat({ model: "gpt-6-luna" }), from("HK"));
  ok(off.status === 200 && companyOfModel(off.model) === "openai" && off.paid === 1, `PROVIDER_REGIONS=off: HK is served OpenAI's model (${off.status} ${off.model})`);
} catch (e) { fail++; console.error("FAIL - threw", e); }
finally { try { await rig?.stop(); } catch { /* stopped */ } }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
