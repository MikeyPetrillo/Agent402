// A model named with ":tee" (secure hardware) on every wire (offline, stubbed
// fetch, invented cost rows):
//   - no other model ever answers it, on any tier or wire, buffered or
//     streamed, whatever model_fallback says (the direct upstream's half is in
//     scripts/test-direct-upstream.js). A model without the tag still falls back (the control);
//   - a host that does not answer is an error that says so in plain words;
//   - an input with no room for an answer at the flat price is a 400 that
//     names this wire's metered route, answered before any payment;
//   - a Lightning proof (L402 or MPP) sent with a refused body is told its
//     invoice was not spent, never that nothing was charged, on the flat check,
//     the metered checks and a refused job request; the invoice still pays;
//   - the metered route quotes and settles a ":tee" call like any other.
//
//   node scripts/test-gateway-tee-models.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.OPENROUTER_API_KEY = "test-key";
for (const k of ["OPENROUTER_PROVIDER_SORT", "OPENROUTER_FLEX", "DIRECT_UPSTREAM_URL", "DIRECT_UPSTREAM_KEY", "DIRECT_UPSTREAM_MODELS"]) delete process.env[k];

const { setUpstreamCostsForTest } = await import("../src/upstream-costs.js");
const K = await import("../src/tools/llm-gateway-kit.js");
const { makeMessagesHandler } = await import("../src/tools/llm-messages-kit.js");
const { makeResponsesHandler } = await import("../src/tools/llm-responses-kit.js");
const { makeGeminiHandler } = await import("../src/tools/llm-gemini-kit.js");
const { applyMeteredSettlement } = await import("../src/gateway-meter.js");
const P = await import("../src/gateway-prepayment.js");
const { bootPaidServer } = await import("./lib/paid-boot.js");
const { fakePreimageFor } = await import("../src/lightning-wallet.js");
const { decodeBolt11 } = await import("../src/bolt11.js");
const { Challenge, Credential } = await import("mppx");
const { TIERS, LLM_GATEWAY_TOOLS } = K;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const TEE = "deepseek/deepseek-v3.2:tee", PLAIN = "deepseek/deepseek-v3.2";
const NANO_TEE = "deepseek/deepseek-v4.1-flash:tee", NANO_PLAIN = "mistralai/ministral-3b-2512";
// Invented rows: the ":tee" row at the base tier's own bound.
const example = JSON.parse(readFileSync(new URL("../docs/example-upstream-costs.json", import.meta.url), "utf8"));
const share = (n) => ({ prompt: TIERS["v1-chat"].maxPrice.prompt / n, completion: TIERS["v1-chat"].maxPrice.completion / n });
const TABLE = { ...example, models: [[TEE, share(1)], [PLAIN, share(10)], [NANO_TEE, share(1)], [NANO_PLAIN, share(1)], ["openai/gpt-6-luna", share(100)], ...example.models.filter(([id]) => ![TEE, PLAIN, NANO_TEE, NANO_PLAIN, "openai/gpt-6-luna"].includes(id))] };
setUpstreamCostsForTest(TABLE);

const REQ = () => ({ method: "POST", path: "/", headers: {} });
const fakeRes = () => {
  const res = new EventEmitter();
  Object.assign(res, { headersSent: false, destroyed: false, writableEnded: false, setHeader() {}, removeHeader() {}, writeHead() { res.headersSent = true; }, flushHeaders() {}, write() { return true; }, end() { res.writableEnded = true; } });
  return res;
};
const sse = (frame) => (async function* () { yield Buffer.from(`data: ${JSON.stringify(frame)}\n\n`); yield Buffer.from("data: [DONE]\n\n"); })();
const chatBody = (b) => ({ id: "g", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.0004 } });
const WIRES = {
  chat: { metered: "/v1/metered/chat/completions", suffix: "", handler: (t) => LLM_GATEWAY_TOOLS.find((x) => x.slug === t).handler,
    input: (text) => ({ messages: [{ role: "user", content: text }], max_tokens: 64 }), body: chatBody, frame: { choices: [{ delta: { content: "tokens" } }] } },
  messages: { metered: "/v1/metered/messages", suffix: "-messages", handler: makeMessagesHandler,
    input: (text) => ({ messages: [{ role: "user", content: text }], max_tokens: 64 }),
    body: (b) => ({ id: "m", type: "message", role: "assistant", model: b.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1, cost: 0.0004 } }), frame: { type: "content_block_delta", delta: { type: "text_delta", text: "tokens" } } },
  responses: { metered: "/v1/metered/responses", suffix: "-responses", handler: makeResponsesHandler,
    input: (text) => ({ input: text, max_output_tokens: 64 }),
    body: (b) => ({ id: "r", object: "response", status: "completed", model: b.model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }], usage: { input_tokens: 3, output_tokens: 1, cost: 0.0004 } }), frame: { type: "response.output_text.delta", delta: "tokens" } },
  gemini: { metered: "/v1/metered/gemini", suffix: "-gemini", noStream: true, handler: makeGeminiHandler,
    input: (text) => ({ contents: [{ role: "user", parts: [{ text }] }], generationConfig: { maxOutputTokens: 64 } }), body: chatBody },
};
const realFetch = globalThis.fetch;
// One call. `down(model)` -> {status, message} answers that; else it is served.
async function call(name, tier, extra, { stream = false, down = () => null, text = "hi", req = REQ() } = {}) {
  const w = WIRES[name], seen = [], hosts = new Set();
  globalThis.fetch = async (url, init) => {
    if (!init?.body) return { ok: false, status: 404, text: async () => "{}", json: async () => ({}) };
    const b = JSON.parse(init.body); seen.push(b.model); hosts.add(new URL(String(url)).host);
    const d = down(b.model);
    if (d) return { ok: false, status: d.status, headers: new Headers(), text: async () => JSON.stringify({ error: { message: d.message || "down" } }) };
    return stream ? { ok: true, status: 200, body: sse(w.frame) } : { ok: true, status: 200, text: async () => JSON.stringify(w.body(b)) };
  };
  try {
    const out = await w.handler(tier)({ ...w.input(text), ...extra, ...(stream ? { stream: true } : {}) }, req);
    if (stream) await out.__sse(fakeRes());
    return { out, seen, hosts, req };
  } catch (err) { return { err, seen, hosts, req }; } finally { globalThis.fetch = realFetch; }
}
const isTee = (m) => /:tee\b/.test(m);
const UNAVAILABLE = /^The private model "deepseek\/deepseek-v3\.2:tee" \(secure hardware\) is unavailable right now, and the call was not answered by another model\. Nothing was charged\./;

// ---- a failing host ---------------------------------------------------------
for (const [name, w] of Object.entries(WIRES)) for (const stream of w.noStream ? [false] : [false, true]) for (const tier of ["v1-chat", "v1-chat-metered"]) {
  const how = `${name} ${tier} ${stream ? "streamed" : "buffered"}`;
  const served = await call(name, tier, { model: TEE }, { stream });
  ok(!served.err && served.seen.join() === TEE, `${how}: a ":tee" model is served by itself (${served.err?.message || served.seen})`);
  for (const pref of [undefined, true]) for (const [what, d] of [["answers 503", { status: 503 }], ["has no endpoint", { status: 404, message: `No endpoints found for ${TEE}.` }]]) {
    const r = await call(name, tier, { model: TEE, ...(pref === undefined ? {} : { model_fallback: pref }) }, { stream, down: (m) => (isTee(m) ? d : null) });
    ok(r.err && r.seen.length > 0 && r.seen.every(isTee), `${how}: the host ${what}${pref ? ", model_fallback true" : ""}: nothing else is asked (${r.seen.join(" -> ")})`);
    ok([502, 503, 504].includes(r.err?.statusCode) && UNAVAILABLE.test(r.err?.message || ""), `${how}: and the error says so (${r.err?.statusCode} ${r.err?.message})`);
    ok((r.err?.message.match(/Nothing was charged/g) || []).length === 1, `${how}: the charge sentence is said once`);
  }
  const refused = await call(name, tier, { model: TEE }, { stream, down: () => ({ status: 404, message: "No endpoints found that support tool use" }) });
  ok(refused.err?.upstreamRejected === true && /support tool use/.test(refused.err.message) && /not answered by another model/.test(refused.err.message) && !/unavailable right now/.test(refused.err.message), `${how}: a refusal about the request keeps its reason (${refused.err?.message})`);
}
{
  const inProcess = await call("chat", "v1-chat", { model: TEE }, { down: () => ({ status: 503 }), req: null });
  ok(/unavailable right now/.test(inProcess.err?.message || "") && !/charged/.test(inProcess.err.message), "a run with no request of its own makes no claim about the charge");
  for (const name of Object.keys(WIRES)) {
    const c = await call(name, "v1-chat", { model: PLAIN }, { down: (m) => (m === PLAIN ? { status: 503 } : null) });
    ok(!c.err && c.seen.at(-1) !== PLAIN, `${name}: control: a model without the tag still falls back (${c.seen.join(" -> ")})`);
  }
}
// ---- every tier, by the tag and not by one name -------------------------------
for (const tier of Object.keys(TIERS)) {
  ok(["deepseek/deepseek-v3.2:tee", "vendor/any-model:tee", "vendor/any-model:TEE", "vendor/any-model:nitro:tee", "openai/gpt-4o:tee"].every((m) => { const c = K.failoverChain(m, tier); return c.length === 1 && c[0] === m; }), `${tier}: a ":tee" id's chain is itself`);
}
ok(!["vendor/tee-model", "vendor/any:nitro", "deepseek/deepseek-v3.2", "", undefined, null].some((m) => K.isPrivateModel?.(m) !== false), "a name that merely holds the letters is not a private model");
// ---- too long for the flat price ------------------------------------------------
const LONG = "漢".repeat(30_000); // under the base tier's character cap, dense in tokens
for (const [name, w] of Object.entries(WIRES)) for (const stream of w.noStream ? [false] : [false, true]) {
  const how = `${name} ${stream ? "streamed" : "buffered"}`;
  const r = await call(name, "v1-chat", { model: TEE }, { stream, text: LONG });
  const m = r.err?.message || "";
  ok(r.err?.statusCode === 400 && /too long for "deepseek\/deepseek-v3\.2:tee" at this route's flat price of \$/.test(m) && m.includes(`POST ${w.metered},`) && /Nothing was charged\.$/.test(m), `${how}: a 400 that names the price and the metered route (${r.err?.statusCode} ${m})`);
  ok(r.seen.length === 0, `${how}: no model is asked`);
  const viaMetered = await call(name, "v1-chat-metered", { model: TEE }, { stream, text: LONG });
  ok(!viaMetered.err && viaMetered.seen.join() === TEE, `${how}: the same input is served by the route it names (${viaMetered.err?.message || viaMetered.seen})`);
}
{
  // Nano serves its default when the named model has no room (feeInMargin);
  // never for ":tee".
  const nano = (model) => { try { return K.validateRequest({ model, messages: [{ role: "user", content: "漢".repeat(6_000) }], max_tokens: 64 }, "v1-chat-nano").model; } catch (e) { return e; } };
  const kept = nano(NANO_TEE), swapped = nano(NANO_PLAIN);
  ok(typeof swapped === "string" && swapped !== NANO_PLAIN, `control: nano serves its default for a model with no room (${swapped?.message || swapped})`);
  ok(kept?.overBudget === true, `nano refuses a ":tee" model with no room and serves nothing else (${kept?.message || kept})`);
}
// ---- before payment -------------------------------------------------------------
if (P.privateFitRefusal) {
  ok(Object.keys(P.PRIVATE_FIT_WIRES).every((s) => !/metered/.test(s)) && ["v1-chat", "v1-chat-messages", "v1-chat-responses", "v1-chat-gemini", "v1-chat-nano", "v1-chat-pro", "v1-chat-premium", "v1-chat-auto", "v1-chat-grounded"].every((s) => P.PRIVATE_FIT_WIRES[s]), `the check covers the flat routes only (${Object.keys(P.PRIVATE_FIT_WIRES)})`);
  for (const [name, w] of Object.entries(WIRES)) {
    const slug = `v1-chat${w.suffix}`, read = (extra, text = "hi", s = slug) => P.privateFitRefusal(s, { ...w.input(text), ...extra });
    const r = await read({ model: TEE }, LONG);
    ok(r?.status === 400 && r.fields.meteredRoute === w.metered && r.message.includes(w.metered) && r.message.match(/Nothing was charged/g).length === 1, `${name}: refused before payment, naming ${w.metered} (${r?.message})`);
    ok(await read({ model: TEE }) === null && await read({ model: PLAIN }, LONG) === null && await P.privateFitRefusal(slug, null) === null && await read({ model: TEE }, LONG, `v1-chat-metered${w.suffix}`) === null, `${name}: a prompt that fits, a model without the tag, no body and the metered route pass`);
    ok(await read({ model: "vendor/not-served:tee" }, LONG) === null && await read({ model: TEE, temperature: "hot", messages: 5, input: 5, contents: 5 }, LONG) === null, `${name}: any other fault is left to the handler`);
  }
} else ok(false, "the pre-payment check exists");
// ---- the metered route quotes and settles -----------------------------------------
{
  const quote = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-metered").quote;
  const q = quote({ model: TEE, ...WIRES.chat.input("hi there, a short prompt") }), qPlain = quote({ model: PLAIN, ...WIRES.chat.input("hi there, a short prompt") });
  ok(Number.isFinite(q) && q >= qPlain && qPlain > 0, `the metered route quotes the ":tee" row (${q} beside ${qPlain})`);
  const bigQ = quote({ model: TEE, ...WIRES.chat.input(LONG) });
  for (const name of Object.keys(WIRES)) {
    const req = { ...REQ(), creditsSettled: true, __meteredQuoteUsd: bigQ };
    const r = await call(name, "v1-chat-metered", { model: TEE }, { text: LONG, req });
    const headers = {};
    const amount = r.out && applyMeteredSettlement({ result: r.out, req, tool: { slug: `v1-chat-metered${WIRES[name].suffix}`, price: "$0.001" }, res: { headersSent: false, setHeader: (k, v) => { headers[k] = v; } }, enabled: true, setOverrides() {} });
    ok(amount > 0.0004 && amount <= bigQ && headers["X-Metered-Usd"] === amount.toFixed(6) && !("__meterUpstreamUsd" in r.out), `${name}: a metered ":tee" answer settles at its usage, inside the quote (${amount} of ${bigQ}; ${r.err?.message || "served"})`);
  }
}
// ---- the documented rule ------------------------------------------------------------
for (const s of ["v1-chat", "v1-chat-metered"]) {
  const d = JSON.stringify(LLM_GATEWAY_TOOLS.find((t) => t.slug === s).discovery?.inputSchema || LLM_GATEWAY_TOOLS.find((t) => t.slug === s));
  ok(d.includes("never answered by another model") && d.includes("naming the metered route"), `${s}: the schema states both halves of the rule`);
}
const wiki = readFileSync(new URL("../wiki/LLM-Gateway-Options.md", import.meta.url), "utf8");
ok(/`:tee`[^\n]*never answered by another model[^\n]*refused with 400 before payment/.test(wiki) && Object.values(WIRES).every((w) => wiki.includes(`\`${w.metered}\``)), "the gateway options page states both, with every wire's route");

// ---- a booted, paid server: the 400 comes where the 402 would ----------------------------
const SEED = randomBytes(6).toString("hex");
const LIGHTNING = { MPP_SECRET_KEY: randomBytes(16).toString("hex"), MPP_LIGHTNING: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${SEED}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_MINT_MAX_PER_IP_MIN: "200", LIGHTNING_TEST_RATE_USD: "60000" };
const preimageFor = (hash) => { for (let n = 1; n < 500; n++) { const p = fakePreimageFor(SEED, n); if (createHash("sha256").update(Buffer.from(p, "hex")).digest("hex") === hash) return p; } return null; };
const dir = mkdtempSync(join(tmpdir(), "a402-tee-"));
let srv;
try {
  const file = join(dir, "costs.json");
  writeFileSync(file, JSON.stringify(TABLE));
  srv = await bootPaidServer({ label: "gateway-tee", env: { UPSTREAM_COSTS_FILE: file, UPSTREAM_COSTS_B64: "", OPENROUTER_API_KEY: "test-key", TRUST_PROXY_HOPS: "1", ...LIGHTNING } });
  const paths = { chat: "/v1/chat/completions", messages: "/v1/messages", responses: "/v1/responses", gemini: "/v1/gemini" };
  const post = async (name, model, text, headers = {}) => {
    const r = await fetch(`${srv.url}${paths[name]}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ model, ...WIRES[name].input(text) }) });
    return { status: r.status, asks: !!r.headers.get("payment-required"), j: await r.json().catch(() => null) };
  };
  for (const [name, w] of Object.entries(WIRES)) {
    const fits = await post(name, TEE, "hi"), plain = await post(name, PLAIN, LONG), long = await post(name, TEE, LONG);
    ok(fits.status === 402 && plain.status === 402, `${name}: a prompt that fits, and a model without the tag, get the 402 (${fits.status}, ${plain.status})`);
    ok(long.status === 400 && !long.asks && long.j?.meteredRoute === w.metered && /Nothing was charged/.test(long.j?.error?.message || ""), `${name}: a ":tee" prompt over the flat price is a 400 with no payment asked (${long.status} ${JSON.stringify(long.j)?.slice(0, 200)})`);
    const paying = await post(name, TEE, LONG, { authorization: "Bearer a402_notarealkey0" });
    ok(paying.status === 400 && paying.j?.meteredRoute === w.metered, `${name}: the same with a payment attached (${paying.status})`);
  }
  // A paid Lightning invoice, its proof sent with a body refused before any gate.
  const NOT_SPENT = "The Lightning invoice this proof names was not spent for this request.";
  const send = (path, body, headers = {}) => fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const proofFor = async (wire, path, body) => {
    const h = (await send(path, body)).headers.get("www-authenticate") || "";
    const l402 = /L402 macaroon="([^"]+)", invoice="([^"]+)"/.exec(h);
    const pre = l402 && preimageFor(decodeBolt11(l402[2]).paymentHash);
    if (!pre) return null;
    if (wire === "l402") return { authorization: `L402 ${l402[1]}:${pre}` };
    const challenge = Challenge.deserializeList(h).find((c) => c.method === "lightning");
    return { authorization: Credential.serialize(Credential.from({ challenge, payload: { preimage: pre } })) };
  };
  for (const wire of ["l402", "mpp"]) {
    for (const [name, w] of Object.entries(WIRES)) {
      const flat = { model: TEE, ...w.input("hi") }, proof = await proofFor(wire, paths[name], flat);
      ok(!!proof, `${wire} ${name}: the 402 for a short prompt offers a Lightning invoice, and it is paid`);
      for (const [what, path, body] of [
        ["a flat \":tee\" prompt that is too long", paths[name], { model: TEE, ...w.input(LONG) }],
        ["a metered input over the cap", w.metered, { model: PLAIN, ...w.input("x".repeat(1_000_000)) }],
      ]) {
        const r = await send(path, body, proof || {}), text = await r.text(), j = JSON.parse(text);
        ok(r.status === 400 && j.error?.message?.includes(NOT_SPENT) && !/nothing was charged/i.test(text) && !("charged" in j), `${wire} ${name}: ${what} says the invoice was not spent (${r.status} ${String(j.error?.message || text).slice(-190)})`);
      }
      if (name !== "chat") continue;
      const spent = await send(paths[name], flat, proof || {});
      ok(proof && spent.status !== 402 && spent.status !== 400, `${wire}: the same proof still pays for the short prompt (${spent.status})`);
    }
  }
  {
    const proof = await proofFor("mpp", paths.chat, { model: TEE, ...WIRES.chat.input("hi") });
    const r = await send("/api/image-animate", { prompt: "x" }, { ...proof, prefer: "respond-async", "x-agent402-notify-url": "not a url" }), text = await r.text();
    ok(r.status === 400 && /notify_url_refused/.test(text) && text.includes(NOT_SPENT) && !/nothing was charged/i.test(text), `mpp: a job request refused before its gate says the same (${r.status} ${text.slice(0, 260)})`);
  }
} catch (e) { ok(false, `paid boot: ${e.message}`); } finally { await srv?.stop(); rmSync(dir, { recursive: true, force: true }); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
