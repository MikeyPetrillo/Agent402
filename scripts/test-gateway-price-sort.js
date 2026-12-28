// Price sort on the base tier (offline, stubbed fetch, invented cost rows):
//   - a model in the tier's priceSortModels list, and its tagged variants, is
//     sent with provider.sort "price" on the chat, Messages and Responses
//     wires, buffered and streamed, decided per link of the failover chain;
//   - every other model (the default included), a call whose caller named a
//     provider order (":nitro"), and the pro tier are sent without it;
//   - the bound itself is unchanged and no provider filter is added, so every
//     provider that could serve a call before still can;
//   - the live guard's rule for a flat tier (flatRowFit) accepts an endpoint
//     above the row only with the sort sent and an endpoint that fits, says how
//     to list a new one, and names a listed model that no longer needs it.
//
//   node scripts/test-gateway-price-sort.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
process.env.OPENROUTER_API_KEY = "test-key";
delete process.env.OPENROUTER_PROVIDER_SORT;
delete process.env.OPENROUTER_FLEX;

const { setUpstreamCostsForTest } = await import("../src/upstream-costs.js");
const K = await import("../src/tools/llm-gateway-kit.js");
const { makeMessagesHandler } = await import("../src/tools/llm-messages-kit.js");
const { makeResponsesHandler } = await import("../src/tools/llm-responses-kit.js");
const { TIERS, LLM_GATEWAY_TOOLS, priceSortFor, flatRowFit } = K;
const { describeDearEndpoint, removablePriceSorts } = await import("./lib/cost-row-drift.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const BASE = TIERS["v1-chat"], bound = BASE.maxPrice, LIST = BASE.priceSortModels || [];
const LISTED = "deepseek/deepseek-v3.2", OTHER = "deepseek/deepseek-v4.1-flash", FALLBACK = "openai/gpt-6-luna";
// Invented rows, set from the tier's own bound.
const example = JSON.parse(readFileSync(new URL("../docs/example-upstream-costs.json", import.meta.url), "utf8"));
const far = { prompt: bound.prompt / 10, completion: bound.completion / 10 };
setUpstreamCostsForTest({ ...example, models: [[LISTED, far], [OTHER, far], [FALLBACK, far], ["openai/gpt-6.1-terra", far], ...example.models.filter(([id]) => ![LISTED, OTHER, FALLBACK, "openai/gpt-6.1-terra"].includes(id))] });

ok(typeof priceSortFor === "function" && LIST.length > 0 && LIST.every((e) => /^[a-z0-9-]+\/[a-z0-9.-]+$/.test(e.id) && e.dearEndpoint && /^\d{4}-\d{2}-\d{2}$/.test(e.read)), "each listed model names its id, the dear endpoint and the day it was read");
ok(!Object.entries(TIERS).some(([s, t]) => s !== "v1-chat" && t.priceSortModels), "only base keeps such a list");
if (typeof priceSortFor === "function") {
  ok(LIST.every((e) => priceSortFor(BASE, e.id) && priceSortFor(BASE, `${e.id}:tee`)), "a listed model and its tagged variants prefer cheaper hosts");
  ok([OTHER, FALLBACK, BASE.defaultModel, "deepseek/deepseek-v3.2-exp", "google/gemini-3.1-flash-lite"].every((m) => !priceSortFor(BASE, m)), "no other model does: not the default, not a sibling whose id begins the same way");
  ok(!priceSortFor(BASE, `${LISTED}:nitro`) && !priceSortFor(BASE, `${LISTED}:exacto`), "a caller who names a provider order keeps it");
  ok(!priceSortFor(TIERS["v1-chat-pro"], LISTED) && !priceSortFor(TIERS["v1-chat-premium"], LISTED) && !priceSortFor(TIERS["v1-chat-metered"], LISTED), "pro, premium and metered never sort");
  ok(["v1-chat-nano", "v1-chat-auto", "v1-chat-grounded"].every((s) => priceSortFor(TIERS[s], OTHER)), "the tiers that always sorted still do, for every model");
  process.env.OPENROUTER_PROVIDER_SORT = "off";
  ok(!priceSortFor(BASE, LISTED) && !priceSortFor(TIERS["v1-chat-nano"], LISTED), "OPENROUTER_PROVIDER_SORT=off turns it off");
  delete process.env.OPENROUTER_PROVIDER_SORT;
}

const realFetch = globalThis.fetch;
const fakeRes = () => {
  const res = new EventEmitter();
  Object.assign(res, { headersSent: false, destroyed: false, writableEnded: false, setHeader() {}, removeHeader() {}, writeHead() { res.headersSent = true; }, flushHeaders() {}, write() { return true; }, end() { res.writableEnded = true; } });
  return res;
};
const sse = (frame) => (async function* () { yield Buffer.from(`data: ${JSON.stringify(frame)}\n\n`); yield Buffer.from("data: [DONE]\n\n"); })();
const wiresFor = (slug) => [
  { name: "chat", run: (i) => LLM_GATEWAY_TOOLS.find((t) => t.slug === slug).handler({ ...i, messages: [{ role: "user", content: "hi" }], max_tokens: 64 }),
    body: (b) => ({ id: "g", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }), frame: { choices: [{ delta: { content: "tokens" } }] } },
  { name: "messages", run: (i) => makeMessagesHandler(slug)({ ...i, messages: [{ role: "user", content: "hi" }], max_tokens: 64 }),
    body: (b) => ({ id: "m", type: "message", role: "assistant", model: b.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), frame: { type: "content_block_delta", delta: { type: "text_delta", text: "tokens" } } },
  { name: "responses", run: (i) => makeResponsesHandler(slug)({ ...i, input: "hi", max_output_tokens: 64 }),
    body: (b) => ({ id: "r", object: "response", status: "completed", model: b.model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }], usage: { input_tokens: 1, output_tokens: 1 } }), frame: { type: "response.output_text.delta", delta: "tokens" } },
];
// Every body sent upstream; the models in `down` answer 503.
async function sent(wire, input, { stream = false, down = [] } = {}) {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body); seen.push(b);
    if (down.includes(b.model)) return { ok: false, status: 503, text: async () => "{}" };
    return stream ? { ok: true, status: 200, body: sse(wire.frame) } : { ok: true, status: 200, text: async () => JSON.stringify(wire.body(b)) };
  };
  const out = await wire.run({ ...input, ...(stream ? { stream: true } : {}) });
  if (stream) await out.__sse(fakeRes());
  return seen;
}
const FILTERS = ["only", "ignore", "order", "quantizations", "allow_fallbacks"];
for (const w of wiresFor("v1-chat")) for (const stream of [false, true]) {
  const how = `${w.name} ${stream ? "streamed" : "buffered"}`;
  const [a] = await sent(w, { model: LISTED }, { stream });
  ok(a?.model === LISTED && a.provider?.sort === "price", `${how}: a listed model is sent with the price sort`);
  ok(JSON.stringify(a.provider.max_price) === JSON.stringify(bound) && FILTERS.every((f) => !(f in a.provider)), `${how}: the bound is unchanged and no provider filter is added, so nobody served before is refused`);
  const chain = await sent(w, { model: LISTED }, { stream, down: [LISTED] });
  const first = chain.find((b) => b.model === LISTED), next = chain.find((b) => b.model === FALLBACK);
  ok(first && next && first.provider.sort === "price" && next.provider.sort === undefined, `${how}: each link of the chain is judged by its own model (${chain.map((b) => `${b.model}:${b.provider?.sort || "none"}`).join(" -> ")})`);
}
for (const w of wiresFor("v1-chat-pro")) {
  const [p] = await sent(w, { model: "openai/gpt-6.1-terra" });
  ok(p?.provider?.max_price && p.provider.sort === undefined, `${w.name}: pro is still not sorted by price`);
}
globalThis.fetch = realFetch;

ok(typeof flatRowFit === "function", "the flat tier's row rule is exported for the guard");
if (typeof flatRowFit === "function") {
  const E = (prompt, completion, tools = true) => ({ prompt, completion, tools });
  const row = E(4, 8);
  const why = (eps, sorted) => flatRowFit(row, eps, { sorted });
  ok(why([E(2, 6), E(4, 8)], false).accepted, "every endpoint under the row passes with or without the sort");
  const dear = [E(2, 6), E(5, 20)];
  ok(why(dear, true).accepted && !why(dear, true).covered, "a dear endpoint passes when the sort is sent and another fits");
  ok(!why(dear, false).accepted && why(dear, false).reasons.join() === "not_sorted" && !flatRowFit(row, dear).accepted, "the same endpoints fail without the sort");
  ok(!why([E(5, 20)], true).accepted && why([E(5, 20)], true).reasons.includes("none_fit"), "nothing under the row fails even when sorted");
  ok(!why([E(2, 6, false), E(5, 20)], true).accepted, "a tool call that only the dear endpoint can take fails even when sorted");
}
{
  const say = (o) => describeDearEndpoint({ tierSlug: "v1-chat", id: "vendor/new-model:tee", ...o });
  ok(/add \{ id: "vendor\/new-model", dearEndpoint: .*priceSortModels of "v1-chat" in src\/tools\/llm-gateway-kit\.js/.test(say({ reasons: ["not_sorted"] })), "a new dear endpoint on an unlisted model says how to list it");
  ok(/OPENROUTER_PROVIDER_SORT/.test(say({ reasons: ["not_sorted"], listed: true })), "a listed model whose sort is not sent names the switch instead");
  ok(/cost row of its own/.test(say({ reasons: ["not_sorted", "none_fit"] })) && !/add \{/.test(say({ reasons: ["none_fit"], listed: true })), "with nothing that fits, listing is not offered as the answer");
  const list = [{ id: "vendor/a" }, { id: "vendor/b" }, { id: "vendor/c" }, { id: "vendor/d" }];
  const gone = removablePriceSorts(list, [
    { id: "vendor/a", read: true, above: false }, { id: "vendor/a:tee", read: true, above: true },
    { id: "vendor/b", read: true, above: false }, { id: "vendor/b:tee", read: true, above: false },
    { id: "vendor/c", read: false, above: false },
  ]).map((e) => e.id).join();
  ok(gone === "vendor/b,vendor/d", `an entry is removable once no variant has a dear endpoint or the model is gone, never on an unread list (${gone})`);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
