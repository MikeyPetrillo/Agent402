#!/usr/bin/env node
// Per-sub-question source ranking in the research reports
// (src/tools/research-deep-kit.js rankBySubQuestion, behind the runtime switch
// RESEARCH_SUBQUESTION_RERANK, on the tiers that declare `perSubRerank`).
//
// Ranking every pooled source against the top-level question keeps the
// sources that answer the question as a whole and drops those that answer one
// narrow sub-question. This drives the real handlers with every upstream call
// stubbed at fetch (planner, grounded searches, rerank, synthesis) and a
// rerank stub that, like the real one, scores a source by how well it matches
// the query it is given. It proves:
//   - the control: with the switch off, research-pro ranks against the
//     question and the last sub-questions reach the report with no source;
//   - with it on, every sub-question keeps sources, each rerank call is asked
//     with its own sub-question, the list takes turns across sub-questions and
//     stops at the tier's topK, and meta names the ranking used;
//   - a tier that does not declare it (research) is unchanged with the switch on;
//   - one failed sub-question rerank keeps that sub-question in search order;
//     every one failing falls back to the question ranking;
//   - each call's spend is the upstream's own figure.
// No network and no paid upstream.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)

process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "test-key-not-real";
const { RESEARCH_DEEP_TOOLS, RESEARCH_TIERS, rankBySubQuestion } = await import("../src/tools/research-deep-kit.js");
const { RUNTIME_FLAGS } = await import("../src/feature-flags.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const PER_SEARCH = 7;
const SUBS = ["alpha topic", "beta topic", "gamma topic", "delta topic", "epsilon topic", "zeta topic"];
const subOfUrl = (url) => Number(/sub(\d+)/.exec(url)?.[1]);
// The rerank stub: a source scores high against a sub-question it belongs to,
// and against the top-level question the first sub-questions' sources score
// highest (they read most like the question as a whole).
const scoreFor = (query, doc) => {
  const sub = Number(/SUB(\d+)/.exec(doc)?.[1]);
  const pos = Number(/POS(\d+)/.exec(doc)?.[1]);
  const asked = SUBS.indexOf(query);
  if (asked >= 0) return asked === sub ? 1 - pos / 100 : 0.01;
  return 1 - sub / 10 - pos / 1000;
};

function stub({ failRerankFor = new Set(), failAllSub = false } = {}) {
  const calls = { rerank: [], searches: 0 };
  const reply = (content, annotations) => new Response(JSON.stringify({ choices: [{ message: { content, annotations }, finish_reason: "stop" }], usage: { cost: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).includes("/rerank")) {
      calls.rerank.push({ query: body.query, n: body.documents.length, top_n: body.top_n });
      const isSub = SUBS.includes(body.query);
      if ((isSub && failAllSub) || failRerankFor.has(body.query)) return new Response(JSON.stringify({ error: { message: "down" } }), { status: 503, headers: { "content-type": "application/json" } });
      const results = body.documents.map((d, index) => ({ index, relevance_score: scoreFor(body.query, d) })).sort((a, b) => b.relevance_score - a.relevance_score).slice(0, body.top_n);
      return new Response(JSON.stringify({ results, usage: { cost: 0.0004 } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (body.response_format) return reply(JSON.stringify({ sub_questions: SUBS, outline: [] }));
    if (body.plugins) {
      calls.searches++;
      const q = body.messages[0].content;
      const sub = SUBS.findIndex((s) => q.endsWith(`Question: ${s}`));
      return reply(`Facts about ${SUBS[sub]}.`, Array.from({ length: PER_SEARCH }, (_, i) => ({ type: "url_citation", url_citation: { url: `https://sub${sub}.example/p${i}`, title: `SUB${sub} POS${i}`, content: `Source on ${SUBS[sub]} number ${i}.` } })));
    }
    return reply("# Report\n\nA grounded report [1].");
  };
  return { fn, calls };
}

async function run(slug, env, opts) {
  const s = stub(opts);
  const realFetch = globalThis.fetch;
  const saved = process.env.RESEARCH_SUBQUESTION_RERANK;
  if (env === undefined) delete process.env.RESEARCH_SUBQUESTION_RERANK; else process.env.RESEARCH_SUBQUESTION_RERANK = env;
  globalThis.fetch = s.fn;
  try {
    const tool = RESEARCH_DEEP_TOOLS.find((x) => x.slug === slug);
    const out = await tool.handler({ query: "What is the whole story?", format: "json" }, null, { fetchBody: async () => ({ text: "" }) });
    return { out, calls: s.calls };
  } finally {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.RESEARCH_SUBQUESTION_RERANK; else process.env.RESEARCH_SUBQUESTION_RERANK = saved;
  }
}
const subsCovered = (out) => new Set(out.sources.map((s) => subOfUrl(s.url)));

// ---- the switch is declared, off by default ----------------------------------
ok(RUNTIME_FLAGS.RESEARCH_SUBQUESTION_RERANK?.default === true, "RESEARCH_SUBQUESTION_RERANK is a declared runtime switch, on by default (research-max A/B, 2026-12-13)");
ok(RESEARCH_TIERS["research-pro"].perSubRerank === true && RESEARCH_TIERS["research-max"].perSubRerank === true, "research-pro and research-max declare per-sub-question ranking");
ok(!RESEARCH_TIERS.research.perSubRerank && !RESEARCH_TIERS["market-brief"].perSubRerank, "research and market-brief do not");
const topK = RESEARCH_TIERS["research-pro"].topK;
ok(SUBS.length * PER_SEARCH > topK, `control: the fixture pools more sources (${SUBS.length * PER_SEARCH}) than research-pro keeps (${topK}), so ranking decides what is dropped`);

// ---- control: switch off, ranked against the question -------------------------
{
  const { out, calls } = await run("research-pro", "off");
  ok(calls.rerank.length === 1 && calls.rerank[0].query === "What is the whole story?", `switch off: one rerank call, against the question (${calls.rerank.length})`);
  ok(out.sources.length === topK, `switch off: topK sources kept (${out.sources.length})`);
  const covered = subsCovered(out);
  ok(covered.size < SUBS.length, `control: ranked against the question, ${SUBS.length - covered.size} sub-question(s) reach the report with no source (covered ${[...covered].sort().join(",")})`);
  ok(out.meta.source_ranking === "question", "meta names the question ranking");
}
// ---- unset: the default, on ------------------------------------------------------
{
  const { out, calls } = await run("research-pro", undefined);
  ok(calls.rerank.length === SUBS.length && out.meta.source_ranking === "sub-question" && subsCovered(out).size === SUBS.length, `switch unset: the default ranks per sub-question (${calls.rerank.length} rerank calls)`);
}

// ---- on: per sub-question, by turns ---------------------------------------------
{
  const { out, calls } = await run("research-pro", "on");
  const queries = calls.rerank.map((c) => c.query).sort();
  ok(calls.rerank.length === SUBS.length && JSON.stringify(queries) === JSON.stringify([...SUBS].sort()), `switch on: one rerank call per sub-question, each asked with its own sub-question (${calls.rerank.length})`);
  ok(calls.rerank.every((c) => c.n === PER_SEARCH), "each call ranks only that sub-question's own sources");
  ok(subsCovered(out).size === SUBS.length, `every sub-question keeps sources (${subsCovered(out).size} of ${SUBS.length})`);
  ok(out.sources.length === topK, `still stops at the tier's topK (${out.sources.length})`);
  const firstTurn = out.sources.slice(0, SUBS.length);
  ok(new Set(firstTurn.map((s) => subOfUrl(s.url))).size === SUBS.length && firstTurn.every((s) => s.url.endsWith("/p0")), "the first turn is every sub-question's best source");
  ok(out.sources.every((s, i) => s.n === i + 1), "sources are numbered in their new order");
  ok(new Set(out.sources.map((s) => s.url)).size === out.sources.length, "no source is listed twice");
  ok(out.meta.source_ranking === "sub-question", "meta names the sub-question ranking");
  ok(!("rerankSpend" in out.meta) && !JSON.stringify(out).includes("0.0004"), "no cost reaches the buyer");
}

// ---- a tier without it is unchanged with the switch on -------------------------
{
  const { calls, out } = await run("research", "on");
  ok(calls.rerank.length === 1 && calls.rerank[0].query === "What is the whole story?", "research (no perSubRerank) still ranks against the question with the switch on");
  ok(out.meta.source_ranking === "question", "and says so");
}

// ---- failures -------------------------------------------------------------------
{
  const { out, calls } = await run("research-pro", "on", { failRerankFor: new Set([SUBS[2]]) });
  ok(calls.rerank.length === SUBS.length, "one failed sub-question rerank: no extra question rerank");
  const fromFailed = out.sources.filter((s) => subOfUrl(s.url) === 2).map((s) => Number(/p(\d+)$/.exec(s.url)[1]));
  ok(fromFailed.length > 0 && fromFailed.every((p, i) => p === i), `the failed sub-question keeps its turns in search order (${fromFailed.join(",")})`);
  ok(out.meta.source_ranking === "sub-question", "the ranking is still per sub-question");
}
{
  const { out, calls } = await run("research-pro", "on", { failAllSub: true });
  ok(calls.rerank.length === SUBS.length + 1 && calls.rerank.at(-1).query === "What is the whole story?", "every sub-question rerank failing falls back to one question rerank");
  ok(out.meta.source_ranking === "question" && out.sources.length === topK, "and the report is built as before");
}

// ---- the helper on its own: spend and dedupe ---------------------------------
{
  const groups = [
    { q: "a", sources: [{ url: "u1", title: "t", snippet: "s" }, { url: "u2", title: "t", snippet: "s" }] },
    { q: "b", sources: [{ url: "u2", title: "t", snippet: "s" }, { url: "u3", title: "t", snippet: "s" }, { url: "u4", title: "t", snippet: "s" }] },
    { q: "c", sources: [{ url: "u1", title: "t", snippet: "s" }] },
  ];
  const asked = [];
  const r = await rankBySubQuestion(groups, 10, undefined, async (q, docs, n) => { asked.push([q, docs.length]); return { results: Array.from({ length: n }, (_, i) => ({ index: n - 1 - i, relevance_score: 1 })), usage: { cost: 0.25 } }; });
  ok(JSON.stringify(asked) === JSON.stringify([["a", 2], ["b", 2]]), `a URL seen in an earlier search is ranked only there; a group left with nothing is skipped (${JSON.stringify(asked)})`);
  ok(r.spent === 0.5 && r.calls === 2, `spend is the upstream's own figure per call (${r.spent})`);
  ok(JSON.stringify(r.sources.map((s) => s.url)) === JSON.stringify(["u2", "u4", "u1", "u3"]), `turns across the ranked lists (${r.sources.map((s) => s.url).join(",")})`);
  ok((await rankBySubQuestion(groups, 10, undefined, async () => { throw new Error("down"); })) === null, "no successful call answers null (the caller ranks against the question)");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
