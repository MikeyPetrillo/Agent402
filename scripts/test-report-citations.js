#!/usr/bin/env node
// Citation density for the research reports (src/report-citations.js and its
// use in src/tools/research-deep-kit.js), offline:
//   1. the recorded research-max pair (rerank off and on, three questions each,
//      scripts/fixtures/research-max-citations.json: the reports as recorded
//      with every word a placeholder, digits, citations, quotes and markdown
//      as written, and each source's snippet in the same skeleton): the
//      paragraphs with no citation before and after, pinned, and every tag the
//      post-check adds proved by an independent reading of the same evidence;
//      the words never change
//   2. each rule with its control: a figure's citation follows it only where
//      the cited source's text holds it; a quote's only where one or two
//      sources hold it word for word; a list joins only a lead-in that ends
//      with a colon; the closing gap note, headings, tables and short
//      paragraphs are not counted
//   3. bounded and never throws
//   4. end to end, every upstream call stubbed at fetch: the synthesis prompt
//      asks for a citation in every paragraph and list item and for no
//      computed figure, and the answer carries the added tag and the counts in
//      meta
// No network and no paid upstream.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { oursMs } from "./lib/ours-clock.js";

process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "test-key-not-real";
const { densifyCitations, UNCITED_MIN_WORDS, CARRY_MAX_TAGS } = await import("../src/report-citations.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

// The A/B analyzer's measure, as the recorded comparison read it: a blank-line
// paragraph of more than 25 words, not a heading or a table, with no [n].
const measure = (prose) => {
  const paras = prose.split(/\n\s*\n/).filter((p) => p.split(/\s+/).filter(Boolean).length > 25 && !/^\s*[#|]/.test(p));
  return { uncited: paras.filter((p) => !/\[\d+\]/.test(p)).length, paragraphs: paras.length };
};
const words = (t) => t.replace(/ ?\[\d{1,3}\]/g, "").split(/\s+/).filter(Boolean).join(" ");
const tagsOf = (s) => [...s.matchAll(/\[(\d{1,3})\]/g)].map((m) => Number(m[1]));

// ---- 1. the recorded pair ------------------------------------------------------
{
  const fx = JSON.parse(readFileSync(new URL("./fixtures/research-max-citations.json", import.meta.url), "utf8"));
  ok(fx.reports.length === 6, "the fixture holds the six recorded reports");
  // Pinned from the recorded runs: [uncited before, paragraphs before, uncited after, paragraphs after, added, joined].
  const PINNED = {
    "off market": [2, 36, 2, 36, 1, 0], "off tech": [7, 42, 4, 44, 5, 15], "off policy": [2, 38, 2, 38, 1, 0],
    "on market": [3, 29, 3, 29, 1, 0], "on tech": [13, 46, 10, 45, 4, 14], "on policy": [8, 44, 8, 44, 3, 2],
  };
  const totals = { off: [0, 0], on: [0, 0] };
  for (const r of fx.reports) {
    const key = `${r.arm} ${r.question}`;
    const src = (n) => r.sources[n - 1] ?? null;
    const d = densifyCitations(r.prose, src, r.sources.length);
    const before = measure(r.prose), after = measure(d.prose);
    const got = [before.uncited, before.paragraphs, after.uncited, after.paragraphs, d.added, d.joined];
    ok(JSON.stringify(got) === JSON.stringify(PINNED[key]), `${key}: uncited paragraphs ${before.uncited}/${before.paragraphs} -> ${after.uncited}/${after.paragraphs}, ${d.added} sentences cited, ${d.joined} lists joined (${JSON.stringify(got)})`);
    totals[r.arm][0] += before.uncited; totals[r.arm][1] += after.uncited;
    ok(words(d.prose) === words(r.prose), `${key}: no word changes, only tags and the blank line under a lead-in`);
    // Every added tag, proved again from the evidence: the sentence repeats a
    // figure that the recorded report cites to that source elsewhere and the
    // source's text holds, or quotes three or more words that source holds.
    const inSentences = r.prose.split(/\n|(?<=[.!?])\s+/);
    const norm = (t) => String(t).replace(/[,\s]/g, "").toLowerCase();
    const flat = (t) => String(t).replace(/[“”]/g, "\"").replace(/\s+/g, " ").toLowerCase();
    let added = 0, proved = 0;
    for (const s of d.prose.split(/\n|(?<=[.!?])\s+/)) {
      if (inSentences.includes(s) || !tagsOf(s).length) continue;
      const plain = s.replace(/ ?\[\d{1,3}\]/g, "");
      if (!inSentences.some((x) => x.replace(/ ?\[\d{1,3}\]/g, "") === plain)) continue;
      for (const n of tagsOf(s)) {
        added++;
        const hay = norm(r.sources[n - 1] || "");
        const figures = [...plain.matchAll(/(?<![\p{L}\p{N}_.$])\$?\d[\d,]*(?:\.\d+)?%?(?![\p{L}\p{N}_])/gu)].map((m) => norm(m[0]).replace(/^\$/, "").replace(/%$/, ""));
        const viaFigure = figures.some((f) => hay.includes(f) && inSentences.some((x) => tagsOf(x).includes(n) && norm(x.replace(/\[\d{1,3}\]/g, " ")).includes(f)));
        const quotes = [...plain.matchAll(/["“]([^"“”\n]{3,400})["”]/g)].map((m) => flat(m[1]).trim()).filter((q) => q.split(" ").length >= 3);
        const viaQuote = quotes.some((q) => flat(r.sources[n - 1] || "").includes(q));
        if (viaFigure || viaQuote) proved++;
      }
    }
    ok(added > 0 ? proved === added : d.added === 0, `${key}: every added tag is proved by the source's own text (${proved} of ${added})`);
  }
  ok(totals.off.join() === "11,8" && totals.on.join() === "24,21", `uncited paragraphs across the three reports: off ${totals.off.join(" -> ")}, on ${totals.on.join(" -> ")}`);
}

// ---- 2. each rule with its control ---------------------------------------------
{
  const sources = [
    "Shipments reached $76.8 billion in 2025, up 12 percent.",
    "jsonb uses a decomposed binary format that is significantly faster to process.",
    "An unrelated page about pricing: 4,200 units.",
    "Another copy: a decomposed binary format.",
    "A third copy: a decomposed binary format.",
  ];
  const src = (n) => sources[n - 1] ?? null;
  const run = (prose) => densifyCitations(prose, src, sources.length);
  const filler = "This sentence adds enough plain words so that the paragraph clears the counting threshold for the measure here.";

  let d = run(`Shipments reached $76.8 billion [1].\n\nOn that basis the market held $76.8 billion of shipments.`);
  ok(d.prose.endsWith("held $76.8 billion of shipments [1].") && d.added === 1, `a repeated figure takes the citation its source holds (${JSON.stringify(d.prose)})`);
  d = run(`Shipments reached $76.8 billion [3].\n\nThe market held $76.8 billion of shipments.`);
  ok(d.added === 0, "control: a figure cited to a source whose text does not hold it carries nothing");
  d = run(`The market held $76.8 billion of shipments.`);
  ok(d.added === 0, "control: a figure no sentence cites carries nothing, though a source holds it");
  d = run(`Shipments reached $76.8 billion in 2025 [1].\n\nBy 2025 the market had grown.`);
  ok(d.added === 0, "control: a bare year is never carried");
  d = run(`Growth was 12 percent [1].\n\nIt grew 12 percent again.`);
  ok(d.added === 0, "control: a two-digit count with no sign is never carried");
  // A figure is matched in a source as a whole number, never inside a longer one.
  {
    const only = (text) => (prose) => densifyCitations(prose, (n) => (n === 1 ? text : null), 1);
    let e = only("The survey ran in 2015 and again in 2016.")(`Margins rose 15% [1].\n\nMargins rose 15% again.`);
    ok(e.added === 0, `"15%" is not carried to a source that holds only "2015" (${JSON.stringify(e.prose)})`);
    e = only("Shipments of 1,234 units.")(`They paid $234 each [1].\n\nThey paid $234 again.`);
    ok(e.added === 0, `"$234" is not carried to a source that holds only "1,234"`);
    e = only("Revenue was $15.5 million.")(`Revenue was $15 million [1].\n\nIt was $15 million again.`);
    ok(e.added === 0, `"$15" is not carried to a source that holds only "$15.5"`);
    e = only("Margins rose 15% in 2015.")(`Margins rose 15% [1].\n\nMargins rose 15% again.`);
    ok(e.added === 1, `control: a source that holds 15% as its own figure takes the citation (${JSON.stringify(e.prose)})`);
    e = only("Shipments of 1,234 units.")(`Shipments of 1,234 units [1].\n\nThey shipped 1234 units again.`);
    ok(e.added === 1, `control: 1,234 and 1234 are one figure (${JSON.stringify(e.prose)})`);
  }
  d = run(`Units: 4,200 [3].\n\nThe v4,200 build shipped.`);
  ok(d.added === 0, "control: digits glued to a word are not a figure");

  d = run(`The type uses "a decomposed binary format that is significantly faster" to process.`);
  ok(/faster" to process \[2\]\.$/.test(d.prose) && d.added === 1, `a quote one source holds word for word takes its citation (${JSON.stringify(d.prose)})`);
  d = run(`It uses "a decomposed binary format" for storage.`);
  ok(d.added === 0, "control: a quote three sources hold carries nothing (no single source)");
  d = run(`It uses "binary format" for storage.`);
  ok(d.added === 0, "control: a quote under three words carries nothing");
  d = run(`It uses "a composed binary format that is fast" for storage.`);
  ok(d.added === 0, "control: a quote no source holds carries nothing");
  d = run(`Shipments reached $76.8 billion [1].\n\n**It reached $76.8 billion.**`);
  ok(d.prose.endsWith("**It reached $76.8 billion [1].**"), `the tag goes before the closing mark and emphasis (${JSON.stringify(d.prose)})`);
  const many = Array.from({ length: 6 }, (_, i) => `S${i} ships $9,999,999 [${i + 1}].`).join(" ");
  const wide = densifyCitations(`${many}\n\nAgain $9,999,999 shipped.`, () => "it ships $9,999,999", 6);
  ok(tagsOf(wide.prose.split("\n\n")[1]).length === CARRY_MAX_TAGS, `at most ${CARRY_MAX_TAGS} tags are added to one sentence`);

  const list = "- one point of the list\n- another point of the list";
  d = run(`Logical replication supports [1]:\n\n${list}`);
  ok(d.joined === 1 && d.prose === `Logical replication supports [1]:\n${list}`, "a list joins the lead-in that introduces it with a colon");
  ok(run(`Logical replication is described below [1].\n\n${list}`).joined === 0, "control: a lead-in that does not end with a colon is not joined");
  ok(run(`## Options:\n\n${list}`).joined === 0 && run(`| a | b |\n\n${list}`).joined === 0, "control: a list under a heading or a table is not joined");
  ok(run(`- first list:\n\n${list}`).joined === 0, "control: two lists stay apart");

  const long = (s) => `${s} ${filler} ${filler}`;
  d = run(`${long("Uncited analysis paragraph.")}\n\n${long("Cited paragraph [1].")}\n\n**Not covered by the material:** ${filler} ${filler}\n\n## A heading ${filler} ${filler}\n\n| ${filler} ${filler} |\n\nShort uncited paragraph.`);
  ok(d.paragraphs === 3 && d.uncited === 1 && d.uncitedDetail.length === 1 && d.uncitedDetail[0].startsWith("Uncited analysis paragraph."), `the closing gap note, a heading, a table and a short paragraph are not counted (${d.uncited}/${d.paragraphs})`);
  ok(run(`The material provided here does not include ${filler} ${filler}`).uncited === 0, "a paragraph that opens by naming what the material lacks is a gap note");
  ok(run(Array.from({ length: UNCITED_MIN_WORDS }, () => "word").join(" ")).paragraphs === 0 && run(Array.from({ length: UNCITED_MIN_WORDS + 1 }, () => "word").join(" ")).uncited === 1, `a paragraph counts from ${UNCITED_MIN_WORDS + 1} words`);
}

// ---- 3. bounded, never throws ---------------------------------------------------
{
  for (const [p, f, c] of [[null, () => null, 0], [undefined, null, 3], ["Shipped $76.8 billion [1].\n\nAgain $76.8 billion.", () => { throw new Error("x"); }, 1], ["Text [1].", () => 7, 2], [{ a: 1 }, () => "", -4]]) {
    let threw = false, r;
    try { r = densifyCitations(p, f, c); } catch { threw = true; }
    ok(!threw && typeof r.prose === "string", `never throws (${JSON.stringify(p)}) -> ${JSON.stringify(r?.prose)?.slice(0, 40)}`);
  }
  const body = Array.from({ length: 3000 }, (_, i) => `Shipments reached $${i}.5 billion [${(i % 40) + 1}]. The market "held ${i} units of" it at $${i}.5 billion.`).join("\n\n");
  const t0 = oursMs();
  const r = densifyCitations(body.slice(0, 390_000), () => "held 1 units of it $1.5 billion ".repeat(500), 40);
  ok(typeof r.prose === "string" && oursMs() - t0 < 5000, `a long report with 40 sources is read within its bound (${Math.round(oursMs() - t0)} ms)`);
  ok(densifyCitations("x".repeat(400_001), () => "x", 1).added === 0, "a report past the read bound is answered unchanged");
}

// ---- 4. end to end ---------------------------------------------------------------
{
  const { RESEARCH_DEEP_TOOLS } = await import("../src/tools/research-deep-kit.js");
  const realFetch = globalThis.fetch;
  let synthPrompt = "";
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const reply = (content, annotations) => new Response(JSON.stringify({ choices: [{ message: { content, annotations }, finish_reason: "stop" }], usage: { cost: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
    if (String(url).includes("rerank")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
    if (body.response_format) return reply(JSON.stringify({ sub_questions: ["a", "b", "c"], outline: [] }));
    if (body.plugins) return reply("Acme shipped $76.8 billion.", [1, 2, 3].map((i) => ({ type: "url_citation", url_citation: { url: `https://src${i}.example/p`, title: `Source ${i}`, content: i === 1 ? "Acme shipped $76.8 billion in widgets." : "Acme makes widgets." } })));
    synthPrompt = body.messages?.[0]?.content || "";
    return reply(`# Acme\n\nAcme shipped $76.8 billion of widgets [1].\n\nThat $76.8 billion makes Acme the largest maker of widgets in the material, a lead that the other sources describe only in general terms without any figures of their own.`);
  };
  try {
    const tool = RESEARCH_DEEP_TOOLS.find((x) => x.slug === "research-max");
    const out = await tool.handler({ query: "Who is Acme?", format: "json" }, null, { fetchBody: async () => ({ text: "" }) });
    ok(/Cite every paragraph and every list item on its own/.test(synthPrompt) && /NO COMPUTED OR UNCITABLE FIGURES/.test(synthPrompt), "the synthesis prompt asks for a citation in every paragraph and list item, and for no computed figure");
    ok(/That \$76\.8 billion makes Acme[^\n]*figures of their own \[1\]\./.test(out.report), `the served report carries the citation its figure's source holds (${JSON.stringify(out.report.split("\n## Sources")[0])})`);
    ok(out.meta.citations_added === 1 && out.meta.uncited_paragraphs === 0 && !("uncited_paragraphs_detail" in out.meta), `meta counts the added citation and the uncited paragraphs (${JSON.stringify({ a: out.meta.citations_added, u: out.meta.uncited_paragraphs })})`);
    ok(out.meta.sources_cited === 1, "the cited-source count reads the final report");
  } finally { globalThis.fetch = realFetch; }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
