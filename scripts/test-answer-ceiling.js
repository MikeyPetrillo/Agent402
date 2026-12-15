// The web answer's output ceiling (src/tools/search.js, THE OUTPUT CEILING).
// The upstream documents no field that caps the answer's length, so the route
// holds the cost ceiling itself: a stubbed upstream that ignores every cap and
// streams without end is cut at ANSWER_CUT_TOKENS (counted in o200k tokens and
// scaled, at most the ANSWER_MAX_TOKENS the worst case prices), the stream is
// cancelled, and the answer keeps its fields, says it was cut (truncated,
// maxTokens) and holds no half-written tag. A
// caller's max_tokens cuts lower; a short answer is served whole (the control).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { countTokens } from "gpt-tokenizer/model/gpt-4o";

delete process.env.UPSTREAM_COSTS_JSON;
delete process.env.UPSTREAM_COSTS_FILE;
const S = await import("../src/tools/search.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const tool = S.SEARCH_TOOLS.find((t) => t.slug === "answer");
const enc = new TextEncoder();
const frame = (content) => enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);

// An upstream that ignores the cap: `next(i)` gives the i-th delta, forever.
// Records the request body, how many frames were pulled and whether the
// stream was cancelled.
function endless(next) {
  const seen = { body: null, pulls: 0, cancelled: false };
  const fetchStub = async (_url, init) => {
    seen.body = JSON.parse(String(init?.body || "{}"));
    let i = 0;
    const stream = new ReadableStream({
      pull(c) { seen.pulls++; c.enqueue(frame(next(i++))); },
      cancel() { seen.cancelled = true; },
    }, { highWaterMark: 0 });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { seen, fetchStub };
}
function finite(deltas) {
  const seen = { body: null, cancelled: false };
  const fetchStub = async (_url, init) => {
    seen.body = JSON.parse(String(init?.body || "{}"));
    const stream = new ReadableStream({
      start(c) { for (const d of deltas) c.enqueue(frame(d)); c.enqueue(enc.encode("data: [DONE]\n\n")); c.close(); },
      cancel() { seen.cancelled = true; },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { seen, fetchStub };
}

const realFetch = globalThis.fetch, realKey = process.env.BRAVE_API_KEY;
process.env.BRAVE_API_KEY = "test-key";
const run = async (stub, input) => { globalThis.fetch = stub.fetchStub; try { return await tool.handler(input); } finally { globalThis.fetch = realFetch; } };
const keysOf = (o) => Object.keys(o).sort().join(",");

try {
  ok(S.ANSWER_CUT_TOKENS * S.ANSWER_TOKENIZER_FACTOR <= S.ANSWER_MAX_TOKENS && S.ANSWER_TOKENIZER_FACTOR >= 1.5, `the cut, scaled for another tokenizer and the tail after it, is inside the output the price assumes (${S.ANSWER_CUT_TOKENS} x ${S.ANSWER_TOKENIZER_FACTOR} <= ${S.ANSWER_MAX_TOKENS})`);
  const src = readFileSync(new URL("../src/tools/search.js", import.meta.url), "utf8");
  const wc = src.slice(src.indexOf("export function searchWorstCaseUsd"), src.indexOf("export function searchWorstCaseUsd") + 900);
  ok(/ANSWER_INPUT_TOKENS_BOUND \+ ANSWER_MAX_TOKENS/.test(wc), "the route's worst case prices ANSWER_MAX_TOKENS of output, the bound the cut holds");

  // The control: a short answer with a citation and a usage tag is served whole.
  const short = finite(["x402 is an open standard for ", "paying per request over HTTP.", '<citation>{"url":"https://www.x402.org/","snippet":"x402","number":1}</citation>', ' It uses the 402 status code.<usage>{"X-Request-Tokens-Out":20}</usage>']);
  const base = await run(short, { q: "what is x402?" });
  ok(!short.seen.cancelled && base.answer === "x402 is an open standard for paying per request over HTTP. It uses the 402 status code." && base.citationCount === 1, "CONTROL: a short answer is read to its end and served whole, citations parsed");
  ok(short.seen.body.max_completion_tokens === 1024 && short.seen.body.max_tokens === 1024, "the documented max_completion_tokens is sent beside max_tokens");

  // Freshness (ANSWER_FRESHNESS_NOT_SENT): the Answers request schema has no
  // freshness, date-range or recency field, so none is sent; a caller who
  // sends the web search's filter reads in fields that it was not applied.
  ok(base.freshness === undefined, "CONTROL: an answer asked without freshness carries no freshness field");
  const fresh = finite(["Rates were held this week."]);
  const withFresh = await run(fresh, { q: "fed rate decision", freshness: "pw" });
  const sentKeys = Object.keys(fresh.seen.body);
  ok(!sentKeys.some((k) => /fresh|recen|date|time|since|after|before/i.test(k)), `the answer request carries no freshness field the upstream does not document (${sentKeys.join(",")})`);
  ok(withFresh.answer === "Rates were held this week." && withFresh.freshness?.requested === "pw" && withFresh.freshness?.applied === false && withFresh.freshness?.appliedBy?.includes("search"), "a sent freshness is answered as not applied, naming the tools that apply it");
  ok(!("freshness" in (tool.discovery.inputSchema.properties || {})), "the answer's input schema does not offer a freshness filter");

  // An upstream that ignores every cap and streams English without end.
  const prose = endless((i) => `Sentence ${i} explains how agents pay for tools per call. `);
  const t0 = Date.now();
  const long = await run(prose, { q: "explain x402 at length" });
  const n = countTokens(long.answer);
  ok(prose.seen.cancelled === true && prose.seen.pulls < 2000, `the endless stream is cancelled after ${prose.seen.pulls} frames (${Date.now() - t0} ms)`);
  ok(n <= S.ANSWER_CUT_TOKENS && n >= S.ANSWER_CUT_TOKENS * 0.85, `the answer stops at the ceiling (${n} tokens counted, cut at ${S.ANSWER_CUT_TOKENS})`);
  ok(Math.ceil(n * S.ANSWER_TOKENIZER_FACTOR) <= S.ANSWER_MAX_TOKENS, "scaled, what was read stays inside the output the price assumes");
  ok(keysOf(long) === keysOf({ ...base, truncated: true, maxTokens: 0 }) && long.truncated === true && long.maxTokens === S.ANSWER_CUT_TOKENS && typeof long.answer === "string" && Array.isArray(long.citations), `the cut answer keeps the route's fields and says it was cut (${keysOf(long)})`);
  ok(/[.!?]$/.test(long.answer) || !/\s\S{0,3}$/.test(long.answer), "the cut answer ends on a whole word");

  // Dense text (one token or more per character) is held the same way.
  const dense = endless(() => "漢字の文章を要約します。");
  const d = await run(dense, { q: "dense" });
  ok(dense.seen.cancelled && countTokens(d.answer) <= S.ANSWER_CUT_TOKENS, `dense text is cut at the ceiling too (${countTokens(d.answer)} tokens)`);

  // A cut inside a citation tag leaves no raw tag text in the answer.
  const tagged = endless((i) => (i % 3 === 2 ? `<citation>{"url":"https://example.com/${i}","snippet":"${"s".repeat(400)}","number":${i}}</citation>` : `Part ${i} of the answer text continues here. `));
  const tg = await run(tagged, { q: "cited" });
  ok(tagged.seen.cancelled && !/<\/?citation|"snippet"|<usage|<enum_item/.test(tg.answer) && tg.citations.every((c) => typeof c.url === "string"), "a stream cut mid-tag leaves no half-written tag in the answer");

  // The caller's max_tokens cuts below the ceiling.
  const capped = endless((i) => `Line ${i} of a long answer. `);
  const c = await run(capped, { q: "short please", max_tokens: 100 });
  ok(capped.seen.cancelled && countTokens(c.answer) <= 100 && countTokens(c.answer) >= 60 && capped.seen.body.max_completion_tokens === 100, `a caller's max_tokens cuts the answer there (${countTokens(c.answer)} tokens)`);

  const report = S.answerUsageReport();
  ok(report.cutsSinceBoot?.ceiling === 3 && report.cutsSinceBoot?.caller === 1, `the operator report counts the cuts (${JSON.stringify(report.cutsSinceBoot)})`);
} finally {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = realKey;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
