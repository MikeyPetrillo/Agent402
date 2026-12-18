// The long-context judgment route (POST /v1/judge/long-context,
// src/tools/judge-kit.js): Jev's long context, opted into by calling this
// route, priced from the body, and /v1/judge left exactly as it was.
//
//   1. the route is offered only with TypeSafe's key, its own cost row
//      (vendor.decisions.jevLongContext) and the meter markup; without the
//      row it is neither offered nor quoted above the list price;
//   2. the quote: the list price for a small body; above it the upto CEILING,
//      one token per byte of the body sent upstream, and the exact ESTIMATE,
//      the body's quote count times the margin, never over the ceiling; both at the row's rate times the
//      markup, rounded up to the micro-dollar, capped at the model's
//      long-context bound; a body the route refuses quotes the list price; the
//      published maximum is the cap's price. The live call's body (measured
//      2026-12-14) is priced at or over what it was billed, and far under the
//      cap it was quoted at before;
//   2b. the measurement behind the margin: for prose, JSON, digits, random
//      letters and symbols, whitespace, CJK (common, rare, beyond the BMP),
//      Hangul, emoji and control characters, two tokenizers' counts of the body
//      stay at or under the estimate and the ceiling; the table prints bytes
//      per token for each;
//   2c. the charge: upto settles the billed tokens' price (never under the list
//      price, never over the ceiling signed), credits are debited it under the
//      estimate held, and an exact payment pays the estimate; no billed count
//      settles the authorized amount;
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
const { JUDGE_TOOLS, JUDGE_LONG_SLUG, JUDGE_LONG_ROUTE, LONG_CONTEXT_HEADER, LONG_CONTEXT_TOKENS, LONG_LIMITS, LIMITS, JUDGE_PRICE_USD, JEV_PINNED, LONG_TOKEN_MARGIN, judgeLongOffered, judgeLongQuote, judgeLongPriceUsd, judgeLong, judge, validateJudgeLongRequest } = kit;
const { quoteTokenCount } = await import("../src/tools/llm-gateway-kit.js");
const { countTokens: o200k } = await import("gpt-tokenizer/model/gpt-4o");
const { countTokens: cl100k } = await import("gpt-tokenizer/model/text-embedding-3-small");
const { applyActualCharge } = await import("../src/actual-charge.js");
const { upstreamCosts, setUpstreamCostsForTest } = await import("../src/upstream-costs.js");
const sf = await import("../src/settle-first.js");
const T = JSON.parse(readFileSync(EXAMPLE, "utf8"));
const RATE = T.vendor.decisions.jevLongContext, MARKUP = T.meter.markup;
const tool = JUDGE_TOOLS.find((t) => t.slug === JUDGE_LONG_SLUG);
const plain = JUDGE_TOOLS.find((t) => t.slug === "judge");
const q1 = { a: { type: "noul", instructions: "Does this describe a software defect?" } };
const body = (state, questions = q1) => ({ state, questions });
const textOf = (input) => JSON.stringify(validateJudgeLongRequest(input));
const bytesOf = (input) => Buffer.byteLength(textOf(input));
const ceilingOf = (input) => Math.min(bytesOf(input), LONG_CONTEXT_TOKENS);
const estimateOf = (input) => Math.min(ceilingOf(input), Math.ceil(quoteTokenCount(textOf(input)) * LONG_TOKEN_MARGIN));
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
  ok(tool.chargesActualSpend === true && typeof tool.uptoQuote === "function" && tool.uptoQuote(small) === JUDGE_PRICE_USD, "it settles the billed tokens (chargesActualSpend): upto accepts first, at the ceiling (uptoQuote)");
  for (const [n, ch] of [[50_000, "y"], [120_000, "y"], [400_000, "y"], [60_000, "the pump log reads normal. "]]) {
    const b = body(ch.repeat(Math.ceil(n / ch.length)).slice(0, n));
    const bytes = bytesOf(b);
    const q = judgeLongQuote(b);
    ok(q.bytes === bytes && q.ceilingTokens === ceilingOf(b) && q.tokens === estimateOf(b) && q.tokens <= q.ceilingTokens
      && q.usd === expectUsd(q.tokens) && q.ceilingUsd === expectUsd(q.ceilingTokens) && tool.quote(b) === q.usd && tool.uptoQuote(b) === q.ceilingUsd && q.usd <= q.ceilingUsd,
      `${n} characters of ${JSON.stringify(ch.slice(0, 8))}: ${bytes} bytes; the ceiling prices ${q.ceilingTokens} tokens ($${q.ceilingUsd}), the estimate ${q.tokens} ($${q.usd})`);
  }
  const wide = body("字".repeat(100_000));
  ok(judgeLongQuote(wide).bytes === bytesOf(wide) && judgeLongQuote(wide).bytes > 300_000 && judgeLongQuote(wide).ceilingTokens === LONG_CONTEXT_TOKENS && judgeLongQuote(wide).tokens <= LONG_CONTEXT_TOKENS, "a multibyte state's ceiling is its bytes, one token per byte, up to the model's bound");
  ok(judgeLongQuote(body("y".repeat(400_000))).ceilingUsd === judgeLongPriceUsd(LONG_CONTEXT_TOKENS) && tool.quoteMaxUsd === judgeLongPriceUsd(LONG_CONTEXT_TOKENS) && tool.quoteMaxUsd > JUDGE_PRICE_USD, `a body past the model's ${LONG_CONTEXT_TOKENS}-token bound has the bound as its ceiling, the published maximum ($${tool.quoteMaxUsd})`);
  ok(tool.quoteMinUsd === JUDGE_PRICE_USD, "the published minimum is the list price");
  const qa = judgeLongQuote(body("y".repeat(100_000))), qb = judgeLongQuote(body("y".repeat(100_001)));
  ok(qb.usd >= qa.usd && qb.ceilingUsd >= qa.ceilingUsd, "a longer body never quotes less, on either figure");
  for (const [why, input] of [["no questions", { state: "x" }], ["an empty state", body("")], ["a state past the cap", body("z".repeat(LONG_LIMITS.stateChars + 1))], ["a named preview model", { ...body("x"), model: "jev-preview" }], ["no body", undefined]]) {
    ok(tool.quote(input) === JUDGE_PRICE_USD && tool.uptoQuote(input) === JUDGE_PRICE_USD && tool.quoteBasis(input) === null, `${why}: the route refuses it, so it quotes the list price and states no basis`);
  }
  const basis = tool.quoteBasis(body("y".repeat(10_000)));
  ok(basis && basis.bytes === bytesOf(body("y".repeat(10_000))) && basis.tokensPriced === estimateOf(body("y".repeat(10_000))) && basis.tokensCeiling === ceilingOf(body("y".repeat(10_000))), `the quote's basis names the bytes, the tokens estimated and the ceiling (${JSON.stringify(basis)})`);
  // The live call's body (2026-12-14): 320,628 bytes billed 63,526 input tokens,
  // quoted before at the cap, 262,144 tokens.
  const para = (i) => `Section ${i}. The quarterly maintenance log records routine inspections of the pumps, valves and filters at the north plant, with readings taken each morning and filed by the duty engineer. `;
  let state = "";
  for (let i = 1; state.length < 320_000; i++) state += para(i);
  state += " Final note: the replacement part ordered for valve 17 is code BLUEFIN-42.";
  const live = { state, questions: {
    code_present: { type: "noul", instructions: "Does the log name a code for the replacement part ordered for valve 17?" },
    topic: { type: "choice", instructions: "What is this document mainly about?", criteria: { maintenance: "Equipment maintenance records.", finance: "Money, budgets or accounts.", other: "Anything else." } },
  } };
  const BILLED = 63_526;
  const lq = judgeLongQuote(live);
  ok(lq.bytes === 320_628 && lq.tokens >= BILLED && lq.tokens < LONG_CONTEXT_TOKENS / 2 && lq.ceilingTokens === LONG_CONTEXT_TOKENS,
    `the live call's body (${lq.bytes} bytes, billed ${BILLED} tokens): the estimate prices ${lq.tokens} tokens (${(lq.tokens / BILLED).toFixed(2)} times billed; ${(lq.tokens / LONG_CONTEXT_TOKENS).toFixed(3)} of the ${LONG_CONTEXT_TOKENS} quoted before), the upto ceiling ${lq.ceilingTokens}, and upto settles the ${BILLED} billed`);
}

// --- 2b. the measurement behind the margin ---------------------------------------
{
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => String.fromCodePoint(a + i));
  const N = 30_000;
  const fill = (unit, chars = N) => { let s = ""; while (s.length < chars) s += unit(); return s; };
  const WORDS = "the of and to in is was that for it with as on be at by had are but from or have an they which one you were all we her she there would their will when who him been has more if no out so said what up its about than into them can only other time new some could these two may first then do any like".split(" ");
  const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const corpora = {
    prose: () => fill(() => pick(WORDS) + (rnd() < 0.08 ? ". " : rnd() < 0.05 ? ", " : " ")),
    json: () => JSON.stringify(Array.from({ length: 400 }, () => ({ id: Math.floor(rnd() * 1e9), name: `${pick(WORDS)} ${pick(WORDS)}`, ok: rnd() < 0.5, score: +(rnd() * 100).toFixed(3), tags: [pick(WORDS), pick(WORDS)] }))),
    digits: () => fill(() => String(Math.floor(rnd() * 10))),
    "random letters": () => fill(() => pick(LETTERS)),
    "single letters": () => fill(() => pick(LETTERS) + " "),
    "random alphanumerics": () => fill(() => pick(LETTERS + "0123456789")),
    "random printable ASCII": () => fill(() => String.fromCharCode(33 + Math.floor(rnd() * 94))),
    whitespace: () => fill(() => pick([" ", "\n", "\t", "  ", "\r\n"])),
    "CJK common": ((a) => () => fill(() => pick(a), N / 3))(span(0x4e00, 0x4fff)),
    "CJK rare": ((a) => () => fill(() => pick(a), N / 3))(span(0x9f00, 0x9fa5)),
    "CJK beyond the BMP": ((a) => () => fill(() => pick(a), N / 4))(span(0x20000, 0x20fff)),
    Hangul: ((a) => () => fill(() => pick(a), N / 3))(span(0xac00, 0xd7a3)),
    emoji: ((a) => () => fill(() => pick(a), N / 4))(span(0x1f300, 0x1f6ff)),
    "random BMP": () => fill(() => String.fromCharCode(0x100 + Math.floor(rnd() * 0xd700)), N / 3),
    "control characters": () => fill(() => String.fromCharCode(1 + Math.floor(rnd() * 30)), N / 6),
  };
  const rows = [];
  let widest = 1, under = [];
  for (const [name, gen] of Object.entries(corpora)) {
    const b = body(`Log: ${gen()}`);
    const text = textOf(b);
    const q = judgeLongQuote(b);
    const a = o200k(text), c = cl100k(text);
    widest = Math.max(widest, a / c, c / a);
    rows.push({ content: name, bytes: q.bytes, o200k: a, cl100k: c, bytesPerToken: +(q.bytes / Math.max(a, c)).toFixed(2), estimated: q.tokens, ceiling: q.ceilingTokens, bytesPerEstimated: +(q.bytes / q.tokens).toFixed(2) });
    if (!(q.tokens >= Math.max(a, c) && q.ceilingTokens >= Math.max(a, c))) under.push(name);
  }
  console.table(rows);
  ok(under.length === 0, `every content class's estimate and ceiling are at or over both tokenizers' counts of its body${under.length ? ` (under: ${under.join(", ")})` : ""}`);
  ok(widest < LONG_TOKEN_MARGIN, `the two tokenizers read one body at most ${widest.toFixed(2)} times apart, under the estimate's margin of ${LONG_TOKEN_MARGIN}`);
  const prose = rows.find((r) => r.content === "prose"), rand = rows.find((r) => r.content === "random letters");
  ok(prose.bytesPerEstimated > 2.5 && rand.bytesPerEstimated < 2, `the estimate follows the content: prose ${prose.bytesPerEstimated} bytes per estimated token, random letters ${rand.bytesPerEstimated}`);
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

// --- 2c. the charge --------------------------------------------------------------
{
  const answersFor = (sent) => Object.fromEntries(Object.keys(sent.questions).map((id) => [id, { type: "noul", noul: 0.8 }]));
  const billing = (usage) => async (_u, init) => {
    const sent = JSON.parse(init.body);
    return new Response(JSON.stringify({ model: JEV_PINNED, answers: answersFor(sent), ...(usage === undefined ? {} : { usage }) }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const header = (scheme) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme, network: "eip155:8453", amount: "1" }, payload: {} })).toString("base64");
  const reqFor = (scheme, extra = {}) => { const h = header(scheme); return { headers: { "payment-signature": h }, header: (n) => (String(n).toLowerCase() === "payment-signature" ? h : undefined), ...extra }; };
  const settle = (out, req) => {
    const hdrs = {}; const set = [];
    const res = { headersSent: false, setHeader: (k, v) => { hdrs[k.toLowerCase()] = v; }, getHeader: (k) => hdrs[String(k).toLowerCase()] };
    const amount = applyActualCharge({ result: out, req, res, setOverrides: (_r, o) => set.push(o) });
    return { amount, set, hdrs };
  };
  const long = body("the pump log reads normal. ".repeat(4_000));
  const q = judgeLongQuote(long);
  ok(q.usd < q.ceilingUsd && q.usd > JUDGE_PRICE_USD, `the body used here: estimate $${q.usd}, ceiling $${q.ceilingUsd}`);
  // upto: the billed tokens' price.
  {
    const req = reqFor("upto", { __meteredQuoteUsd: q.ceilingUsd });
    const out = await judgeLong(long, { fetchImpl: billing({ input_tokens: 30_000, output_tokens: 2 }), req });
    const { amount, set, hdrs } = settle(out, req);
    ok(out.pricing.payment === "upto" && out.pricing.tokensBilled === 30_000 && out.pricing.chargedUsd === expectUsd(30_000) && amount === expectUsd(30_000)
      && set.length === 1 && set[0].amount === `$${expectUsd(30_000).toFixed(6)}` && hdrs["x-charged-usd"] === expectUsd(30_000).toFixed(6),
      `upto settles the 30,000 billed tokens ($${out.pricing.chargedUsd}), not the ${q.ceilingTokens}-token ceiling signed ($${q.ceilingUsd})`);
    ok(out.pricing.tokensEstimated === q.tokens && out.pricing.tokensCeiling === q.ceilingTokens && !JSON.stringify(out).includes("__actualCharge"), "the answer's pricing field names the tokens estimated, the ceiling, the billed tokens and the charge, and carries no internal figure");
  }
  {
    const req = reqFor("upto", { __meteredQuoteUsd: q.ceilingUsd });
    const out = await judgeLong(long, { fetchImpl: billing({ input_tokens: 5, output_tokens: 1 }), req });
    ok(out.pricing.chargedUsd === JUDGE_PRICE_USD && settle(out, req).amount === JUDGE_PRICE_USD, "upto with a handful of billed tokens settles the list price, never under it");
  }
  for (const [why, usage] of [["no usage", undefined], ["a usage with no input count", { output_tokens: 1 }], ["a negative count", { input_tokens: -4 }]]) {
    const req = reqFor("upto", { __meteredQuoteUsd: q.ceilingUsd });
    const out = await judgeLong(long, { fetchImpl: billing(usage), req });
    const { amount, set } = settle(out, req);
    ok(out.pricing.chargedUsd === q.ceilingUsd && amount === null && set.length === 0, `upto with ${why} settles the ceiling signed, as the payment authorized`);
  }
  {
    const req = reqFor("upto", { __meteredQuoteUsd: q.ceilingUsd });
    const out = await judgeLong(long, { fetchImpl: billing({ input_tokens: 999_999 }), req });
    ok(out.pricing.chargedUsd === q.ceilingUsd && settle(out, req).amount === null, "upto never settles over the ceiling signed, whatever the count says");
  }
  // credits: debited the billed price, under the estimate held.
  {
    const req = { headers: {}, creditsSettled: true, creditsPriceUsd: q.usd };
    const out = await judgeLong(long, { fetchImpl: billing({ input_tokens: 10_000 }), req });
    const { amount, set, hdrs } = settle(out, req);
    ok(out.pricing.payment === "credits" && out.pricing.chargedUsd === expectUsd(10_000) && amount === expectUsd(10_000) && set.length === 0 && hdrs["x-charged-usd"] === expectUsd(10_000).toFixed(6), `credits are debited the 10,000 billed tokens ($${out.pricing.chargedUsd}) under the estimate held ($${q.usd})`);
  }
  // exact: the estimate the payment fixed.
  {
    const req = reqFor("exact", { __meteredQuoteUsd: q.usd });
    const out = await judgeLong(long, { fetchImpl: billing({ input_tokens: 10_000 }), req });
    const { amount, set } = settle(out, req);
    ok(out.pricing.payment === "fixed" && out.pricing.chargedUsd === q.usd && amount === null && set.length === 0, `an exact payment pays the estimate it signed ($${q.usd}); nothing overrides it`);
  }
  // In process (no request): the estimate, nothing attached.
  {
    const out = await judgeLong(long, { fetchImpl: billing({ input_tokens: 10_000 }) });
    ok(out.pricing.payment === "fixed" && out.pricing.chargedUsd === q.usd, "an in-process call names the estimate and attaches no charge");
  }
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
  ok(rejects({ ...body("x"), model: "jev-preview" }) === 400 && rejects({ ...body("x"), model: "gpt-6-luna" }) === 400 && ["jev-latest", "jev-1.16.0", "jev-1.14.0"].every((model) => rejects({ ...body("x"), model }) === null), "jev-latest and the Jev versions a buyer may name are offered, no other model");
  ok(LONG_LIMITS.questions === LIMITS.questions && LONG_LIMITS.instructionChars === LIMITS.instructionChars, "the question bounds are the judge's");
  ok(tool.discovery.inputSchema.properties.state.maxLength === LONG_LIMITS.stateChars && tool.discovery.inputSchema.properties.model.enum.join() === "jev-latest,jev-1.16.0,jev-1.14.0", "the input schema states the route's own bounds");
  ok(/Model-backed, not deterministic\./.test(tool.description) && !/\$\d/.test(tool.description), "the description says it is model-backed and types no price");
}

// --- 5. server wiring -------------------------------------------------------------
{
  const src = serverSource();
  ok(/const JUDGE_TOOLS_ENABLED = judgeEnabled\(\) \? JUDGE_TOOLS\.filter\(\(t\) => t\.slug !== JUDGE_LONG_SLUG \|\| judgeLongOffered\(\)\) : \[\];/.test(src), "server.js lists the route only while it is offered");
  ok(/\["\/v1\/judge\/long-context", LONG_CONTEXT_PARSER_BYTES\]/.test(src) && /app\.use\("\/v1\/judge\/long-context", largeJson\("\/v1\/judge\/long-context", LONG_CONTEXT_PARSER_BYTES\)\);/.test(src) && /\["\/v1\/judge\/long-context", LONG_LIMITS\.stateChars \+ LARGE_JSON_MAX_TOKENS\]/.test(src), "the route is a large-body route with its own parser (its unpaid body is read under the large-body gate's limiter, its structure bounded by its state's length)");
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
