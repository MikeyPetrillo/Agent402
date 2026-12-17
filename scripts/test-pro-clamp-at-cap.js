// The margin clamp on the pro chat tier when a model's output price sits
// exactly on the tier's price bound (its `maxPrice.completion`, the figure the
// request sends upstream as provider.max_price).
//
// Every rate here comes from this suite's own fixture, built from the tier's
// own public bounds: no private rate is read and none is typed. The private
// table is not loaded.
//   - at the bound the clamp prices output at exactly the bound and lowers the
//     output cap so the worst case stays inside the margin share of the price,
//     to the last token: one token more would not fit;
//   - a model priced above the bound is clamped identically (the bound is what
//     an admitted endpoint can bill), and one priced below it keeps more;
//   - the request a buyer sends (validateRequest) leaves with that cap.
//
//   node scripts/test-pro-clamp-at-cap.js      (offline)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
delete process.env.UPSTREAM_COSTS_JSON;
delete process.env.UPSTREAM_COSTS_FILE;
const U = await import("../src/upstream-costs.js");
const G = await import("../src/tools/llm-gateway-kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SLUG = "v1-chat-pro";
const TIER = G.TIERS[SLUG];
const BOUND = TIER.maxPrice;
// A model the pro tier admits by its own id, so the fixture row below is the
// row the clamp reads for it (longest prefix: the exact id).
const MODEL = "google/gemini-4-neon";
// Gemini 4 cache writes bill at the private table's multiple from
// GEMINI4_CACHE_WRITE_FROM, which this fixture does not carry (that day a
// table without it refuses the call, 503). The clamp's output arithmetic is
// the subject here, so the cache-write date is read the day before it, on
// any day the suite runs (scripts/test-upstream-costs.js checks the date
// itself).
const dayBefore = Date.parse(`${G.GEMINI4_CACHE_WRITE_FROM}T00:00:00Z`) - 86_400_000;
G.setCacheWriteClockForTest(() => dayBefore);
ok(G.tierAllows(SLUG, MODEL) && BOUND.completion > 0 && BOUND.prompt > 0 && TIER.maxTokens > 0, `control: ${MODEL} is admitted on the pro tier, which has a price bound and an output cap`);

// The fixture: one row for the model. Its prompt rate is half the tier's prompt
// bound in every case, so only the output rate moves.
const rowAt = (completion) => Object.fromEntries([["prompt", BOUND.prompt / 2], ["completion", completion]]);
const install = (completion) => U.setUpstreamCostsForTest({ models: [[MODEL, rowAt(completion)]] });
const request = () => ({ model: MODEL, messages: [{ role: "user", content: "Summarize the history of payment protocols in three paragraphs." }], max_tokens: TIER.maxTokens });
const budgetUsd = TIER.price * G.MARGIN;
const micro = (usd) => Math.round(usd * 1e9); // compared as whole nano-dollars, so an exact boundary is equal

const clampedAt = (completion) => {
  install(completion);
  ok(G.costFor(MODEL).completion === completion, `the clamp reads the fixture row (${completion === BOUND.completion ? "at the bound" : completion > BOUND.completion ? "above the bound" : "below the bound"})`);
  const body = request();
  G.clampToMargin(body, TIER, 0);
  return { body, worst: G.worstCaseUpstreamCost(body, TIER) };
};

// ---- below the bound: the control ----
const below = clampedAt(BOUND.completion / 4);
ok(below.body.max_tokens === TIER.maxTokens, `control: at a quarter of the bound the full output cap fits and is left alone (${below.body.max_tokens})`);
ok(below.worst.cost.completion === BOUND.completion / 4 && micro(below.worst.totalUsd) <= micro(budgetUsd), "control: its worst case is priced at its own rate, inside the margin share");

// ---- exactly at the bound ----
const at = clampedAt(BOUND.completion);
ok(at.worst.cost.completion === BOUND.completion && at.worst.cost.prompt === BOUND.prompt / 2, "at the bound the output is priced at exactly the bound (the min of two equal figures), the prompt at its own rate");
ok(Number.isInteger(at.body.max_tokens) && at.body.max_tokens > 0 && at.body.max_tokens < TIER.maxTokens, `at the bound the clamp lowers the output cap below the tier's ${TIER.maxTokens} (to ${at.body.max_tokens})`);
ok(micro(at.worst.totalUsd) <= micro(budgetUsd), "the clamped worst case is inside the margin share of the price");
{
  // The last token: the cap the clamp chose is the largest that fits.
  const more = { ...at.body, max_tokens: at.body.max_tokens + 1 };
  ok(micro(G.worstCaseUpstreamCost(more, TIER).totalUsd) > micro(budgetUsd), "one output token more would not fit");
  // The same figure, derived here from the worst case's own parts.
  const expected = Math.floor(((budgetUsd - at.worst.inUsd - at.worst.fixedUsd) * 1e6) / BOUND.completion);
  ok(at.body.max_tokens === expected, `the cap is the whole tokens the budget left after the input buys at the bound (${expected})`);
  ok(at.worst.outTokens === at.body.max_tokens && micro(at.worst.outUsd) === micro((at.body.max_tokens / 1e6) * BOUND.completion), "and the output side of the worst case is that cap at the bound");
}

// ---- above the bound: clamped as at the bound ----
for (const factor of [1.0001, 2]) {
  const above = clampedAt(BOUND.completion * factor);
  ok(above.worst.cost.completion === BOUND.completion && above.body.max_tokens === at.body.max_tokens, `a model listed at ${factor} times the bound is priced at the bound and clamped to the same cap (${above.body.max_tokens})`);
}
// ---- just below: never less than at the bound ----
{
  const just = clampedAt(BOUND.completion * 0.9999);
  ok(just.body.max_tokens >= at.body.max_tokens && just.body.max_tokens <= TIER.maxTokens && micro(just.worst.totalUsd) <= micro(budgetUsd), `just under the bound the cap is at least the bound's (${just.body.max_tokens})`);
}

// ---- the caller path: the request a buyer sends leaves with that cap ----
{
  install(BOUND.completion);
  const out = G.validateRequest(request(), SLUG);
  ok(out.max_tokens === at.body.max_tokens && out.model === MODEL, `validateRequest on the pro route answers the same clamped cap (${out.max_tokens})`);
  const small = G.validateRequest({ ...request(), max_tokens: 64 }, SLUG);
  ok(small.max_tokens === 64, "a request already under the clamped cap keeps its own");
  install(BOUND.completion / 4);
  ok(G.validateRequest(request(), SLUG).max_tokens === TIER.maxTokens, "control: the same request below the bound keeps the tier's full cap");
}

// ---- no row at all: the tier's bound is the price ----
{
  U.setUpstreamCostsForTest(null);
  const body = request();
  G.clampToMargin(body, TIER, 0);
  const w = G.worstCaseUpstreamCost(body, TIER);
  ok(w.cost.completion === BOUND.completion && w.cost.prompt === BOUND.prompt && micro(w.totalUsd) <= micro(budgetUsd) && body.max_tokens <= at.body.max_tokens, "without a row the call is priced at the tier's bound on both sides and still fits the margin share");
}

U.setUpstreamCostsForTest(null);
G.setCacheWriteClockForTest(null);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
