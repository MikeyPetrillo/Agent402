// The long-context judgment route (POST /v1/judge/long-context,
// src/tools/judge-kit.js): Jev's long context, opted into by calling this
// route, priced from the body, and /v1/judge left exactly as it was.
//
//   1. the route is offered only with TypeSafe's key, its own cost row
//      (vendor.decisions.jevLongContext) and the meter markup; without the
//      row it is neither offered nor quoted above the list price;
//   2. the quote: the list price for a small body, one token per byte of the
//      body sent upstream at the row's rate times the markup above it, rounded
//      up to the micro-dollar, capped at the model's long-context bound, and a
//      body the route refuses quotes the list price; the published maximum is
//      the cap's price;
//   3. the upstream call carries TypeSafe's long-context header, sends the
//      pinned Jev version, and settles first on an armed run before it is sent;
//      /v1/judge never sends the header;
//   4. the bounds: a state past /v1/judge's cap is served here, one past this
//      route's cap or a body past its byte bound is a 400 before any call, and
//      jev-preview is not offered;
//   5. the server wiring: the catalog filter, the large-body route and its
//      parser, the wallet-only and metered lists, the required cost row and
//      the example table's placeholder.
// Offline: the upstream is a stub fetch; the cost table is the example table
// (placeholder numbers, never a rate).
//
//   node scripts/test-judge-long-context.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serverSource } from "./lib/server-source.js";

const EXAMPLE = fileURLToPath(new URL("../docs/example-upstream-costs.json", import.meta.url));
delete process.env.OPENROUTER_API_KEY;
delete process.env.UPSTREAM_COSTS_JSON;
process.env.UPSTREAM_COSTS_FILE = EXAMPLE;
process.env.TYPESAFE_API_KEY = "test-typesafe-key";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const kit = await import("../src/tools/judge-kit.js");
const { JUDGE_TOOLS, JUDGE_LONG_SLUG, JUDGE_LONG_ROUTE, LONG_CONTEXT_HEADER, LONG_CONTEXT_TOKENS, LONG_LIMITS, LIMITS, JUDGE_PRICE_USD, JEV_PINNED, judgeLongOffered, judgeLongQuote, judgeLongPriceUsd, judgeLong, judge, validateJudgeLongRequest } = kit;
const { upstreamCosts, setUpstreamCostsForTest } = await import("../src/upstream-costs.js");
const sf = await import("../src/settle-first.js");
const T = JSON.parse(readFileSync(EXAMPLE, "utf8"));
const RATE = T.vendor.decisions.jevLongContext, MARKUP = T.meter.markup;
const tool = JUDGE_TOOLS.find((t) => t.slug === JUDGE_LONG_SLUG);
const plain = JUDGE_TOOLS.find((t) => t.slug === "judge");
const q1 = { a: { type: "noul", instructions: "Does this describe a software defect?" } };
const body = (state, questions = q1) => ({ state, questions });
const bytesOf = (input) => Buffer.byteLength(JSON.stringify(validateJudgeLongRequest(input)));
const expectUsd = (tokens) => Math.max(JUDGE_PRICE_USD, Math.ceil(Math.round(((Math.min(tokens, LONG_CONTEXT_TOKENS) * RATE * MARKUP) / 1e6) * 1e9) / 1e3) / 1e6);

// --- 1. offered only with the key, the row and the markup -------------------------
ok(tool && tool.route === JUDGE_LONG_ROUTE && tool.route === "POST /v1/judge/long-context" && tool.price === "$0.001" && typeof tool.quote === "function", "the route is its own catalog entry, quoted per request from its body, listed at the judge's price");
ok(typeof plain.quote !== "function" && typeof plain.tierQuote !== "function" && plain.price === "$0.001" && plain.route === "POST /v1/judge", "control: /v1/judge stays a fixed-price route with no quote");
ok(upstreamCosts().vendor.decisions.jevLongContext === RATE && judgeLongOffered(), "with TypeSafe's key and the example table's row, the route is offered");
{
  const key = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  ok(!judgeLongOffered(), "without TypeSafe's key it is not offered");
  process.env.TYPESAFE_API_KEY = key;
  const noRow = structuredClone(T); delete noRow.vendor.decisions.jevLongContext;
  setUpstreamCostsForTest(noRow);
  const big = body("x".repeat(200_000));
  ok(!judgeLongOffered() && judgeLongQuote(big).usd === JUDGE_PRICE_USD && judgeLongPriceUsd(LONG_CONTEXT_TOKENS) === JUDGE_PRICE_USD, "without its row it is not offered and quotes nothing above the list price");
  let refused = null;
  try { await judgeLong(body("x")); } catch (e) { refused = e; }
  ok(refused?.statusCode === 503, `a call while it is not offered is a 503 before any upstream call (${refused?.statusCode})`);
  setUpstreamCostsForTest(null);
  ok(judgeLongOffered(), "control: with the row back, it is offered again");
}

// --- 2. the quote -----------------------------------------------------------------
{
  const small = body("The export button crashes the settings page in Safari.");
  ok(tool.quote(small) === JUDGE_PRICE_USD && tool.quote(tool.fromInput) === JUDGE_PRICE_USD, "a small body (and the published fromInput) quotes the list price");
  for (const n of [50_000, 120_000, 400_000]) {
    const b = body("y".repeat(n));
    const bytes = bytesOf(b);
    const q = judgeLongQuote(b);
    ok(q.bytes === bytes && q.tokens === Math.min(bytes, LONG_CONTEXT_TOKENS) && q.usd === expectUsd(bytes) && tool.quote(b) === q.usd, `${n} characters: the body's ${bytes} bytes are priced as ${q.tokens} tokens at the row's rate times the markup ($${q.usd})`);
  }
  const wide = body("字".repeat(100_000));
  ok(judgeLongQuote(wide).bytes === bytesOf(wide) && judgeLongQuote(wide).bytes > 300_000 && judgeLongQuote(wide).tokens === LONG_CONTEXT_TOKENS, "a multibyte state is priced by its bytes, one token per byte, up to the model's bound");
  ok(judgeLongQuote(body("y".repeat(400_000))).usd === judgeLongPriceUsd(LONG_CONTEXT_TOKENS) && tool.quoteMaxUsd === judgeLongPriceUsd(LONG_CONTEXT_TOKENS) && tool.quoteMaxUsd > JUDGE_PRICE_USD, `a body past the model's ${LONG_CONTEXT_TOKENS}-token bound quotes the bound, the published maximum ($${tool.quoteMaxUsd})`);
  ok(tool.quoteMinUsd === JUDGE_PRICE_USD, "the published minimum is the list price");
  const a = judgeLongQuote(body("y".repeat(100_000))).usd, b = judgeLongQuote(body("y".repeat(100_001))).usd;
  ok(b >= a, "a longer body never quotes less");
  for (const [why, input] of [["no questions", { state: "x" }], ["an empty state", body("")], ["a state past the cap", body("z".repeat(LONG_LIMITS.stateChars + 1))], ["a named preview model", { ...body("x"), model: "jev-preview" }], ["no body", undefined]]) {
    ok(tool.quote(input) === JUDGE_PRICE_USD && tool.quoteBasis(input) === null, `${why}: the route refuses it, so it quotes the list price and states no basis`);
  }
  const basis = tool.quoteBasis(body("y".repeat(10_000)));
  ok(basis && basis.bytes === bytesOf(body("y".repeat(10_000))) && basis.tokensPriced === basis.bytes, `the quote's basis names the bytes and the tokens priced (${JSON.stringify(basis)})`);
}

// --- 3. the upstream call ---------------------------------------------------------
const calls = [];
const stub = (status = 200, payload = null) => async (url, init) => {
  const sent = JSON.parse(init.body);
  calls.push({ url: String(url), headers: init.headers, sent });
  const answers = Object.fromEntries(Object.keys(sent.questions).map((id) => [id, { type: "noul", noul: 0.8 }]));
  return new Response(JSON.stringify(payload || { model: JEV_PINNED, answers, usage: { input_tokens: 70_000, output_tokens: 3 } }), { status, headers: { "content-type": "application/json" } });
};
{
  calls.length = 0;
  const long = body("w".repeat(120_000));
  const out = await judgeLong(long, { fetchImpl: stub() });
  const c = calls[0];
  ok(calls.length === 1 && /api\.typesafe\.ai\/v1\/systemone$/.test(c.url) && c.headers[LONG_CONTEXT_HEADER] === "true" && LONG_CONTEXT_HEADER === "TypeSafe-Danger-Zone-Long-Context", `one call to TypeSafe's endpoint, carrying ${LONG_CONTEXT_HEADER}: true`);
  ok(c.sent.model === JEV_PINNED && c.sent.state.length === 120_000 && c.headers.authorization === "Bearer test-typesafe-key", `it sends the pinned Jev version (${c.sent.model}) and the whole state`);
  ok(out.longContext === true && out.model === JEV_PINNED && out.answers.a.noul === 0.8 && out.usage.input_tokens === 70_000 && typeof out.note === "string", "the answer is the judge's shape, marked longContext, with the usage the upstream billed");
  // /v1/judge never sends it.
  calls.length = 0;
  await judge(body("short"), { fetchImpl: stub() });
  ok(calls.length === 1 && !Object.keys(calls[0].headers).some((h) => h.toLowerCase() === LONG_CONTEXT_HEADER.toLowerCase()), "control: /v1/judge sends no long-context header");
  // An upstream refusal (a request past the model's bound) is a 400: uncharged, no other model tried.
  calls.length = 0;
  let e400 = null;
  try { await judgeLong(long, { fetchImpl: stub(400, { error: "too long" }) }); } catch (e) { e400 = e; }
  ok(e400?.statusCode === 400 && calls.length === 1, `the model refusing the request is a 400 and no other backend is asked (${e400?.statusCode}, ${calls.length} call)`);
  let e503 = null;
  calls.length = 0;
  try { await judgeLong(long, { fetchImpl: stub(500, { error: "x" }) }); } catch (e) { e503 = e; }
  ok(e503 && e503.statusCode >= 500 && calls.length === 1, `an upstream failure is a 5xx with no fallback model (${e503?.statusCode})`);
  // Settle first: an armed run settles once, before the upstream call.
  const order = [];
  const armed = {};
  sf.armSettleFirst(armed, { reason: "never-settled", run: async () => { order.push("settle"); } });
  sf.setSettleFirstAmbient(() => armed);
  try { await judgeLong(long, { fetchImpl: async (u, i) => { order.push("upstream"); return stub()(u, i); } }); } finally { sf.setSettleFirstAmbient(null); sf.disarmSettleFirst(armed); }
  ok(order.join(">") === "settle>upstream", `an armed run settles before the upstream call (${order.join(" > ")})`);
  // A refused body never reaches the settle point or the upstream.
  const order2 = [];
  const armed2 = {};
  sf.armSettleFirst(armed2, { reason: "never-settled", run: async () => { order2.push("settle"); } });
  sf.setSettleFirstAmbient(() => armed2);
  let refused = null;
  try { await judgeLong(body("z".repeat(LONG_LIMITS.stateChars + 1)), { fetchImpl: async (u, i) => { order2.push("upstream"); return stub()(u, i); } }); } catch (e) { refused = e; } finally { sf.setSettleFirstAmbient(null); sf.disarmSettleFirst(armed2); }
  ok(refused?.statusCode === 400 && order2.length === 0, "a refused body settles nothing and calls nothing");
}

// --- 4. the bounds ----------------------------------------------------------------
{
  const over = body("v".repeat(LIMITS.stateChars + 1));
  let plainRefused = null;
  try { kit.validateJudgeRequest(over); } catch (e) { plainRefused = e; }
  ok(plainRefused?.statusCode === 400 && validateJudgeLongRequest(over).state.length === LIMITS.stateChars + 1, "a state past /v1/judge's cap is refused there and accepted here");
  const rejects = (input) => { try { validateJudgeLongRequest(input); return null; } catch (e) { return e.statusCode; } };
  ok(rejects(body("z".repeat(LONG_LIMITS.stateChars + 1))) === 400, `a state past ${LONG_LIMITS.stateChars} characters is a 400`);
  ok(rejects(body("字".repeat(400_000))) === 400, `a body past ${LONG_LIMITS.bodyBytes} bytes is a 400 (the byte bound, read on the body sent)`);
  ok(rejects({ ...body("x"), model: "jev-preview" }) === 400 && rejects({ ...body("x"), model: "gpt-6-luna" }) === 400 && rejects({ ...body("x"), model: "jev-latest" }) === null, "only jev-latest is offered");
  ok(LONG_LIMITS.questions === LIMITS.questions && LONG_LIMITS.instructionChars === LIMITS.instructionChars, "the question bounds are the judge's");
  ok(tool.discovery.inputSchema.properties.state.maxLength === LONG_LIMITS.stateChars && tool.discovery.inputSchema.properties.model.enum.join() === "jev-latest", "the input schema states the route's own bounds");
  ok(/Model-backed, not deterministic\./.test(tool.description) && !/\$\d/.test(tool.description), "the description says it is model-backed and types no price");
}

// --- 5. server wiring -------------------------------------------------------------
{
  const src = serverSource();
  ok(/const JUDGE_TOOLS_ENABLED = judgeEnabled\(\) \? JUDGE_TOOLS\.filter\(\(t\) => t\.slug !== JUDGE_LONG_SLUG \|\| judgeLongOffered\(\)\) : \[\];/.test(src), "server.js lists the route only while it is offered");
  ok(/\["\/v1\/judge\/long-context", LONG_CONTEXT_PARSER_BYTES\]/.test(src) && /app\.use\("\/v1\/judge\/long-context", unlessBodyUnread\(express\.json\(\{ limit: LONG_CONTEXT_PARSER_BYTES, inflate: false \}\)\)\);/.test(src), "the route is a large-body route with its own parser (its unpaid body is read under the large-body gate's limiter)");
  const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
  const { METERED_SLUGS } = await import("../src/metered-slugs.js");
  ok(WALLET_ONLY_SLUGS.has(JUDGE_LONG_SLUG) && METERED_SLUGS.has(JUDGE_LONG_SLUG), "it is wallet-only and metered (CI holds no key)");
  const { settleFirstSlugs } = await import("../src/settle-first-tools.js");
  ok(settleFirstSlugs([]).has(JUDGE_LONG_SLUG), "it is on the settle-first list with the judge");
  const costs = readFileSync(new URL("../src/upstream-costs.js", import.meta.url), "utf8");
  ok(/\["vendor", "decisions", "jevLongContext"\]/.test(costs) && typeof T.vendor.decisions.jevLongContext === "number", "the row is required (a table without it reads partial) and the example table holds a placeholder");
}

console.log(fail ? `FAILED: ${fail} (${pass} passed)` : `OK: ${pass} passed`);
process.exit(fail ? 1 : 0);
