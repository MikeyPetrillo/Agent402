#!/usr/bin/env node
// Retrieval eval for the research reports: how much of what a question needs
// reaches the synthesis material, before and after the retrieval steps in
// src/research-retrieval.js (canonical URLs, passage selection, the reranker
// reading a page's best passage, the per-site cap).
//
//   node scripts/eval-research-retrieval.mjs            offline, from the recorded
//                                                       fixture; fails under a floor
//   node scripts/eval-research-retrieval.mjs --report   the same, every question printed
//   OPENROUTER_API_KEY=... node scripts/eval-research-retrieval.mjs --record --max-usd 6
//                                                       records the fixture (paid: one
//                                                       grounded search per sub-question
//                                                       and two rerank calls per question)
//
// The fixture (scripts/fixtures/research-retrieval-eval.json.gz) holds, per
// question, the gold facts, the recorded searches (answer and cited sources),
// the text of each page read (Wikipedia articles, text under CC BY-SA 4.0,
// each with its URL; cut to PAGE_KEEP_CHARS) and the two recorded rankings
// (the reranker on title + snippet, and on title + best passage), as URL
// orders. Nothing here calls a model or the network offline.
//
// Measured, over the gold facts a recorded page or search holds (a fact no
// recorded text holds is reported and left out of the rates):
//   recall@K   a fact is in the material the synthesis would get: the page
//              text of the top BODIES sources, the snippets of the rest of the
//              top K
//   supported  the share of the search answers' sentences whose names and
//              dates (checkCitedClaims) the material contains
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { REPORT_GROUND_MODEL } from "../src/report-synth-model.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "scripts", "fixtures", "research-retrieval-eval.json.gz");
const RECORD = process.argv.includes("--record");
const REPORT = process.argv.includes("--report");
const R = await import("../src/research-retrieval.js");
const { checkCitedClaims } = await import("../src/report-grounding.js");

// The eval's own report shape: a small tier, so the cut matters.
const TOP_K = 6, BODIES = 3, BODY_CHARS = 6000, PAGE_KEEP_CHARS = 16_000;
const rerankDocBefore = (s) => `${s.title}\n${s.snippet}`.slice(0, 1500);
const rerankDocAfter = (s) => `${s.title}\n${s.snippet}${s.passage ? `\n${s.passage}` : ""}`.slice(0, 1500);

// Each question: three sub-questions (the planner's role; the third asks for a
// detail most articles hold past their opening) and gold facts, each fact a
// list of accepted spellings.
const QUESTIONS = [
  { q: "When did the Brooklyn Bridge open and how long is its main span? Who supervised the Brooklyn Bridge's construction after Washington Roebling fell ill?", subs: ["When did the Brooklyn Bridge open to traffic?", "How long is the main span of the Brooklyn Bridge?", "Who supervised the Brooklyn Bridge's construction after Washington Roebling fell ill?"], gold: [["1883"], ["1,595.5", "486.3"], ["Emily"]] },
  { q: "When was the Hoover Dam dedicated and how much concrete does it contain? How many deaths are officially associated with building the Hoover Dam?", subs: ["When was the Hoover Dam dedicated?", "How much concrete was used to build the Hoover Dam?", "How many deaths are officially associated with building the Hoover Dam?"], gold: [["1935"], ["3.25 million cubic yards", "2.48 million cubic metres", "2,480,000 m3", "3,250,000 cu yd"], ["112"]] },
  { q: "When did the Panama Canal open and how long is it? How many workers died during the French attempt to build the Panama Canal?", subs: ["When did the Panama Canal open?", "How long is the Panama Canal?", "How many workers died during the French attempt to build the Panama Canal?"], gold: [["1914"], ["82 km", "51 mi", "82 kilometres"], ["22,000"]] },
  { q: "When was Mount Everest first climbed and how tall is it? Who reached the summit of Everest first by the north ridge, and in what year?", subs: ["Who first reached the summit of Mount Everest and when?", "What is the official height of Mount Everest?", "Who reached the summit of Everest first by the north ridge, and in what year?"], gold: [["1953"], ["8,848.86", "8,849"], ["1960"]] },
  { q: "What was the Apollo 11 lunar module called and when did it land on the Moon? When did Apollo 11 splash down?", subs: ["What was the name of the Apollo 11 lunar module?", "On what date did Apollo 11 land on the Moon?", "When did Apollo 11 splash down?"], gold: [["Eagle"], ["July 20, 1969", "20 July 1969"], ["July 24, 1969", "24 July 1969"]] },
  { q: "How many lifeboats did the Titanic carry and when did it sink? How many people could the Titanic's lifeboats carry?", subs: ["How many lifeboats did RMS Titanic carry?", "On what date did the Titanic sink?", "How many people could the Titanic's lifeboats carry?"], gold: [["20 lifeboats", "twenty lifeboats"], ["15 April 1912", "April 15, 1912"], ["1,178"]] },
  { q: "Who created Python and when was it first released? When was Python 3.0 released?", subs: ["Who created the Python programming language?", "When was Python first released?", "When was Python 3.0 released?"], gold: [["Guido van Rossum"], ["1991"], ["2008"]] },
  { q: "When was the Hubble Space Telescope launched and how large is its primary mirror? When was the last Hubble servicing mission?", subs: ["When was the Hubble Space Telescope launched?", "What is the diameter of Hubble's primary mirror?", "When was the last Hubble servicing mission?"], gold: [["1990"], ["2.4 m", "2.4-meter", "2.4 metre", "94.5 in"], ["2009"]] },
  { q: "When did the James Webb Space Telescope launch and how wide is its mirror? How much did the James Webb Space Telescope cost?", subs: ["When was the James Webb Space Telescope launched?", "What is the diameter of the James Webb Space Telescope's primary mirror?", "How much did the James Webb Space Telescope cost?"], gold: [["25 December 2021", "December 25, 2021"], ["6.5 m", "6.5-meter", "6.5 metre", "6.5-metre"], ["10 billion", "$10 billion", "US$10 billion"]] },
  { q: "Who designed the Sydney Opera House and when did it open? What did the Sydney Opera House finally cost?", subs: ["Which architect designed the Sydney Opera House?", "When was the Sydney Opera House formally opened?", "What did the Sydney Opera House finally cost?"], gold: [["Utzon"], ["1973"], ["$102 million", "102 million"]] },
  { q: "How tall is the Burj Khalifa and when did it open? How many floors does the Burj Khalifa have?", subs: ["What is the height of the Burj Khalifa?", "When did the Burj Khalifa officially open?", "How many floors does the Burj Khalifa have?"], gold: [["828"], ["2010"], ["163"]] },
  { q: "When did the Suez Canal open and how long is it? When did the Suez Canal reopen after its 1967 closure?", subs: ["When was the Suez Canal opened?", "What is the length of the Suez Canal?", "When did the Suez Canal reopen after its 1967 closure?"], gold: [["1869"], ["193.30 km", "193.3 km", "120.11 mi"], ["1975"]] },
  { q: "When did the Chernobyl disaster happen and which reactor exploded? How large is the Chernobyl Exclusion Zone?", subs: ["On what date did the Chernobyl disaster occur?", "Which reactor at the Chernobyl plant exploded?", "How large is the Chernobyl Exclusion Zone?"], gold: [["26 April 1986", "April 26, 1986"], ["No. 4", "Reactor 4", "reactor No. 4", "unit 4", "Unit 4"], ["2,600", "1,000 sq mi", "1,004"]] },
  { q: "When was the Bitcoin genesis block mined and who created Bitcoin? How many bitcoins were paid for two pizzas in 2010?", subs: ["When was the Bitcoin genesis block mined?", "Who is credited with creating Bitcoin?", "How many bitcoins were paid for two pizzas in 2010?"], gold: [["3 January 2009", "January 3, 2009"], ["Satoshi Nakamoto"], ["10,000"]] },
  { q: "When did Ethereum launch and who proposed it? What was The DAO and when was it hacked?", subs: ["When did the Ethereum network go live?", "Who conceived Ethereum?", "What was The DAO and when was it hacked?"], gold: [["30 July 2015", "July 30, 2015"], ["Vitalik Buterin"], ["2016"]] },
  { q: "When was the first module of the International Space Station launched and what was it called? When did the first long-duration crew arrive on the ISS?", subs: ["What was the first module of the International Space Station?", "When was the first ISS module launched?", "When did the first long-duration crew arrive on the ISS?"], gold: [["Zarya"], ["1998"], ["2 November 2000", "November 2, 2000", "November 2000"]] },
  { q: "When did Voyager 1 launch and when did it enter interstellar space? What record does Voyager 1 carry?", subs: ["When was Voyager 1 launched?", "When did Voyager 1 cross the heliopause into interstellar space?", "What record does Voyager 1 carry?"], gold: [["September 5, 1977", "5 September 1977"], ["2012"], ["Golden Record"]] },
  { q: "When was the Mona Lisa stolen from the Louvre and who stole it? When was the stolen Mona Lisa recovered?", subs: ["When was the Mona Lisa stolen?", "Who stole the Mona Lisa from the Louvre?", "When was the stolen Mona Lisa recovered?"], gold: [["1911"], ["Peruggia"], ["1913"]] },
  { q: "When was the Statue of Liberty dedicated and who designed it? Which 1916 explosion damaged the Statue of Liberty's torch?", subs: ["When was the Statue of Liberty dedicated?", "Who was the sculptor of the Statue of Liberty?", "Which 1916 explosion damaged the Statue of Liberty's torch?"], gold: [["October 28, 1886", "28 October 1886"], ["Bartholdi"], ["Black Tom"]] },
  { q: "When did the Channel Tunnel open and how long is it? What did the Channel Tunnel cost to build?", subs: ["When did the Channel Tunnel open?", "How long is the Channel Tunnel?", "What did the Channel Tunnel cost to build?"], gold: [["1994"], ["50.46 km", "50.45 km", "50.5 km", "31.35 mi", "31.4 mi"], ["£4.65 billion", "£9 billion", "4.65 billion", "£9.5 billion"]] },
  { q: "Who proposed the World Wide Web and what was the address of the first website? Which browser popularized the World Wide Web in 1993?", subs: ["Who invented the World Wide Web and when was it proposed?", "What was the first website on the World Wide Web?", "Which browser popularized the World Wide Web in 1993?"], gold: [["Tim Berners-Lee"], ["info.cern.ch"], ["Mosaic"]] },
  { q: "How big is the Large Hadron Collider and when did it first circulate a beam? What happened to the Large Hadron Collider on 19 September 2008?", subs: ["What is the circumference of the Large Hadron Collider?", "When did the first beam circulate in the Large Hadron Collider?", "What happened to the Large Hadron Collider on 19 September 2008?"], gold: [["27 km", "27 kilometres", "27-kilometre", "27 kilometers"], ["10 September 2008", "September 10, 2008"], ["quench", "helium"]] },
  { q: "When was the discovery of the Higgs boson announced and at which laboratory? When was the Nobel Prize awarded for the Higgs mechanism?", subs: ["When was the Higgs boson discovery announced?", "Which laboratory announced the discovery of the Higgs boson?", "When was the Nobel Prize awarded for the Higgs mechanism?"], gold: [["4 July 2012", "July 4, 2012"], ["CERN"], ["2013"]] },
  { q: "Where and when was the transistor invented? When did the inventors of the transistor receive the Nobel Prize?", subs: ["Where was the first working transistor invented?", "When was the point-contact transistor invented?", "When did the inventors of the transistor receive the Nobel Prize?"], gold: [["Bell Labs", "Bell Telephone Laboratories"], ["1947"], ["1956"]] },
  { q: "When did the Perseverance rover land on Mars and in which crater? What helicopter did Perseverance carry to Mars?", subs: ["When did the Perseverance rover land on Mars?", "In which crater did Perseverance land?", "What helicopter did Perseverance carry to Mars?"], gold: [["18 February 2021", "February 18, 2021"], ["Jezero"], ["Ingenuity"]] },
  { q: "When was the Eiffel Tower completed and who was its chief engineer's company? How many rivets hold the Eiffel Tower together?", subs: ["When was the Eiffel Tower completed?", "Whose company designed and built the Eiffel Tower?", "How many rivets hold the Eiffel Tower together?"], gold: [["1889"], ["Gustave Eiffel"], ["2.5 million", "2,500,000"]] },
  { q: "When did the Berlin Wall fall and when was its construction begun? How many people were killed trying to cross the Berlin Wall?", subs: ["When did the Berlin Wall fall?", "When did construction of the Berlin Wall begin?", "How many people were killed trying to cross the Berlin Wall?"], gold: [["9 November 1989", "November 9, 1989"], ["13 August 1961", "August 13, 1961"], ["140"]] },
  { q: "When was the Rosetta Stone discovered and where is it displayed? How much does the Rosetta Stone weigh?", subs: ["When was the Rosetta Stone found?", "Which museum displays the Rosetta Stone?", "How much does the Rosetta Stone weigh?"], gold: [["1799"], ["British Museum"], ["760 kilograms", "760 kg", "1,680 pounds", "1,680 lb"]] },
  { q: "When was penicillin discovered and by whom? When did Alexander Fleming share the Nobel Prize for penicillin?", subs: ["Who discovered penicillin?", "In what year was penicillin discovered?", "When did Alexander Fleming share the Nobel Prize for penicillin?"], gold: [["Alexander Fleming"], ["1928"], ["1945"]] },
  { q: "How deep is the Mariana Trench and what is its deepest point called? When did the bathyscaphe Trieste reach the bottom of the Challenger Deep?", subs: ["What is the maximum known depth of the Mariana Trench?", "What is the deepest point of the Mariana Trench called?", "When did the bathyscaphe Trieste reach the bottom of the Challenger Deep?"], gold: [["10,9", "10,994", "10,935", "10,984"], ["Challenger Deep"], ["1960"]] },
];

const norm = (t) => String(t ?? "").replace(/\s+/g, " ").toLowerCase();
const factIn = (fact, hay) => fact.some((alt) => hay.includes(norm(alt)));

// ---- the two pipelines, offline ---------------------------------------------------
function poolOf(rec, canonical) {
  const seen = new Set();
  return rec.searches.map((r) => r.sources.filter((s) => {
    const key = canonical ? R.canonicalUrl(s.url) : s.url;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((s) => ({ ...s, subQ: r.q })));
}
function inOrder(sources, urlOrder) {
  const at = new Map(urlOrder.map((u, i) => [u, i]));
  return [...sources].sort((a, b) => (at.get(a.url) ?? 1e9) - (at.get(b.url) ?? 1e9));
}
function before(rec) {
  const sources = poolOf(rec, false).flat();
  const ranked = inOrder(sources, rec.rerank.before).slice(0, TOP_K);
  return ranked.map((s, i) => {
    const page = i < BODIES ? rec.pages[s.url] : null;
    return { ...s, material: page?.text && page.text.length >= 200 ? page.text.slice(0, BODY_CHARS) : s.snippet };
  });
}
export function afterPassages(rec, query) {
  const groups = poolOf(rec, true);
  const read = new Set();
  const readOne = (s) => {
    if (read.has(s.url)) return;
    read.add(s.url);
    const page = rec.pages[s.url];
    if (page?.text && page.text.length >= 200) {
      const p = R.selectPassages(page.text, [s.subQ, query], BODY_CHARS);
      s.body = p.text; s.passage = p.best;
    }
  };
  const cands = [];
  for (let turn = 0; cands.length < BODIES + Math.ceil(BODIES / 2) && groups.some((g) => g.length > turn); turn++) for (const g of groups) if (g[turn] && cands.length < BODIES + Math.ceil(BODIES / 2)) cands.push(g[turn]);
  cands.forEach(readOne);
  return groups.flat();
}
function after(rec, query) {
  const sources = afterPassages(rec, query);
  let ranked = inOrder(sources, rec.rerank.after);
  ranked = R.capPerDomain(ranked, R.domainCapFor(TOP_K)).slice(0, TOP_K);
  return ranked.map((s, i) => {
    if (i < BODIES && !s.body) {
      const page = rec.pages[s.url];
      if (page?.text && page.text.length >= 200) s.body = R.selectPassages(page.text, [s.subQ, query], BODY_CHARS).text;
    }
    return { ...s, material: i < BODIES && s.body ? s.body : s.snippet };
  });
}

function measure(fixture) {
  const rows = [];
  for (const rec of fixture.questions) {
    const everything = norm([...Object.values(rec.pages).map((p) => p.text), ...rec.searches.flatMap((r) => r.sources.map((s) => s.snippet))].join(" "));
    const reachable = rec.gold.filter((f) => factIn(f, everything));
    const sides = {};
    for (const [name, fn] of [["before", before], ["after", after]]) {
      const mat = fn(rec, rec.q);
      const hay = norm(mat.map((s) => s.material).join(" "));
      const found = reachable.filter((f) => factIn(f, hay)).length;
      // Supported share: each search answer sentence, read as if it cited the material.
      const text = mat.map((s) => s.material).join(" ");
      const answers = rec.searches.map((r) => r.answer).join(" ").replace(/\[[^\]]*\]\([^)]*\)/g, " ").split(/(?<=[.!?])\s+/).filter((x) => x.length > 20).map((x) => `${x.replace(/[.!?]?$/, "")} [1].`).join(" ");
      const c = checkCitedClaims(answers, (n) => (n === 1 ? text : null));
      // Facts found only through a page's text past its first BODY_CHARS
      // characters (the same sources with each page cut to its opening do not hold them).
      const opening = norm(mat.map((s, i) => (i < BODIES && rec.pages[s.url]?.text?.length >= 200 ? rec.pages[s.url].text.slice(0, BODY_CHARS) : s.snippet)).join(" "));
      const deep = reachable.filter((f) => factIn(f, hay) && !factIn(f, opening)).length;
      sides[name] = { found, deep, checked: c.checked, supported: c.checked - c.unsupportedCount };
    }
    rows.push({ q: rec.q, gold: rec.gold.length, reachable: reachable.length, ...sides });
  }
  const sum = (side, k) => rows.reduce((a, r) => a + r[side][k], 0);
  const reach = rows.reduce((a, r) => a + r.reachable, 0);
  const out = {};
  for (const side of ["before", "after"]) out[side] = { deep: sum(side, "deep"), recall: reach ? sum(side, "found") / reach : 0, supported: sum(side, "checked") ? sum(side, "supported") / sum(side, "checked") : 0, found: sum(side, "found"), checked: sum(side, "checked") };
  return { rows, reach, gold: rows.reduce((a, r) => a + r.gold, 0), ...out };
}

// ---- recording (paid; run by hand) -------------------------------------------------
async function record() {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("--record needs OPENROUTER_API_KEY");
  const maxUsd = Number(process.argv[process.argv.indexOf("--max-usd") + 1]);
  if (!(maxUsd > 0)) throw new Error("--record needs --max-usd <dollars>");
  const { extractArticle } = await import("../src/tools/extract.js");
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  let spent = 0;
  const post = async (path, body) => {
    const r = await fetch(`https://openrouter.ai/api/v1${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(`${path} ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
    spent += Number(j?.usage?.cost) || 0;
    return j;
  };
  const questions = [];
  const limit = process.argv.includes("--limit") ? Number(process.argv[process.argv.indexOf("--limit") + 1]) : QUESTIONS.length;
  for (const item of QUESTIONS.slice(0, limit)) {
    if (spent > maxUsd) { console.log(`stopping: spend cap reached after ${questions.length} questions`); break; }
    const searches = [];
    for (const sq of item.subs) {
      const d = await post("/chat/completions", {
        model: REPORT_GROUND_MODEL, reasoning: { effort: "low" }, max_tokens: 900,
        messages: [{ role: "user", content: `Search the web and answer this with SPECIFIC, verifiable facts - figures, statistics, dates, prices, named products/organizations, and concrete examples where the sources provide them - and attach a citation to each fact. Do not state a number unless a source supports it. Question: ${sq}` }],
        plugins: [{ id: "web", engine: "exa", max_results: 5, include_domains: ["en.wikipedia.org"] }],
      });
      const anns = d?.choices?.[0]?.message?.annotations || [];
      searches.push({ q: sq, answer: String(d?.choices?.[0]?.message?.content || ""), sources: anns.map((a) => a.url_citation || a).filter((c) => /^https:\/\/en\.wikipedia\.org\//.test(String(c?.url))).map((c) => ({ url: c.url, title: String(c.title || "").slice(0, 200), snippet: String(c.content || "").slice(0, 500) })) });
    }
    const rec = { q: item.q, gold: item.gold, searches, pages: {}, rerank: {} };
    const all = poolOf(rec, false).flat();
    for (const s of all) {
      if (rec.pages[s.url]) continue;
      try {
        const a = await extractArticle(s.url, { dates: true });
        const text = String(a?.markdown || "").replace(/\s+/g, " ").trim();
        rec.pages[s.url] = { text: text.slice(0, PAGE_KEEP_CHARS), chars: text.length, ...(a?.publishedDate ? { publishedDate: a.publishedDate } : {}) };
      } catch { /* unreadable: the snippet stands */ }
    }
    if (all.length > 1) {
      const rb = await post("/rerank", { model: "cohere/rerank-v3.5", query: item.q, documents: all.map(rerankDocBefore), top_n: all.length });
      rec.rerank.before = rb.results.map((x) => all[x.index].url);
      const withPassages = afterPassages(rec, item.q);
      const ra = await post("/rerank", { model: "cohere/rerank-v3.5", query: item.q, documents: withPassages.map(rerankDocAfter), top_n: withPassages.length });
      rec.rerank.after = ra.results.map((x) => withPassages[x.index].url);
    } else { rec.rerank.before = all.map((s) => s.url); rec.rerank.after = all.map((s) => s.url); }
    // Keep only the pages either pipeline reads (the fixture stays small).
    const readBy = new Set();
    for (const fn of [before, after]) for (const s of fn(rec, item.q).slice(0, BODIES)) readBy.add(s.url);
    for (const u of Object.keys(rec.pages)) if (!readBy.has(u)) delete rec.pages[u];
    questions.push(rec);
    console.log(`recorded ${questions.length}/${QUESTIONS.length}: ${all.length} sources, ${Object.keys(rec.pages).length} pages`);
  }
  const fixture = {
    _note: "Recorded by scripts/eval-research-retrieval.mjs --record. Page text is from English Wikipedia (each page's URL is its source), available under the Creative Commons Attribution-ShareAlike 4.0 License; each page is cut to its first PAGE_KEEP_CHARS characters.",
    recorded: new Date().toISOString().slice(0, 10),
    config: { TOP_K, BODIES, BODY_CHARS, PAGE_KEEP_CHARS },
    questions,
  };
  withFloors(compact(fixture));
  writeFileSync(process.env.EVAL_FIXTURE_OUT || FIXTURE, gzipSync(JSON.stringify(fixture), { level: 9 }));
  console.log(`spent ${spent.toFixed(4)} USD (the upstream's own figures)`);
  console.log(`wrote ${process.env.EVAL_FIXTURE_OUT || FIXTURE} (${questions.length} questions)`);
  return fixture;
}

// A page only the before pipeline reads keeps only what it reads (its first
// BODY_CHARS characters); a page the after pipeline reads keeps PAGE_KEEP_CHARS.
function compact(fx) {
  for (const rec of fx.questions) {
    const afterReads = new Set(after(rec, rec.q).slice(0, BODIES).map((s) => s.url));
    for (const [u, p] of Object.entries(rec.pages)) if (!afterReads.has(u)) p.text = p.text.slice(0, BODY_CHARS);
  }
  return fx;
}
// Floors: the rates the recorded fixture reaches, less a margin (one fact in
// recall, one point in the supported share). Raise them when a change lifts
// the rates; never lower one to pass.
function withFloors(fx) {
  const m = measure(fx);
  fx.floors = { recall: Math.floor(((m.after.found - 1) / m.reach) * 1000) / 1000, supported: Math.floor((m.after.supported - 0.01) * 1000) / 1000 };
  return fx;
}

let fixture;
if (RECORD) fixture = await record();
else if (process.argv.includes("--compact")) {
  fixture = withFloors(compact(JSON.parse(gunzipSync(readFileSync(FIXTURE)).toString("utf8"))));
  writeFileSync(FIXTURE, gzipSync(JSON.stringify(fixture), { level: 9 }));
}
else {
  if (!existsSync(FIXTURE)) { console.log(`FAIL - the recorded fixture is missing (${FIXTURE})`); process.exit(1); }
  fixture = JSON.parse(gunzipSync(readFileSync(FIXTURE)).toString("utf8"));
}
const m = measure(fixture);
const pct = (x) => `${(100 * x).toFixed(1)}%`;
if (REPORT || RECORD) for (const r of m.rows) console.log(`  ${r.before.found}/${r.reachable} -> ${r.after.found}/${r.reachable}  ${r.q}`);
console.log(`questions ${m.rows.length}, gold facts ${m.gold} (${m.reach} held by a recorded page or snippet)`);
console.log(`recall@${TOP_K} (top ${BODIES} as page text): before ${pct(m.before.recall)} (${m.before.found}), after ${pct(m.after.recall)} (${m.after.found})`);
console.log(`facts found only past a page's first ${BODY_CHARS} characters: before ${m.before.deep}, after ${m.after.deep}`);
console.log(`supported claim share (search answers' names and dates found in the material): before ${pct(m.before.supported)} of ${m.before.checked}, after ${pct(m.after.supported)} of ${m.after.checked}`);
if (RECORD) process.exit(0);

let pass = 0, fail = 0;
const ok = (c, msg) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${msg}`); };
const floors = fixture.floors || {};
ok(m.rows.length >= 25 && m.reach >= 40, `the fixture holds enough questions and reachable facts (${m.rows.length}, ${m.reach})`);
ok(m.after.recall >= m.before.recall, `recall after the retrieval steps is not under before (${pct(m.after.recall)} vs ${pct(m.before.recall)})`);
ok(m.after.supported >= m.before.supported, `the supported share is not under before (${pct(m.after.supported)} vs ${pct(m.before.supported)})`);
ok(m.after.deep >= 1 && m.before.deep === 0, `the after pipeline finds a fact past a page's opening that the before pipeline cannot (${m.after.deep}, before ${m.before.deep})`);
ok(Number.isFinite(floors.recall) && m.after.recall >= floors.recall, `recall holds its floor (${pct(m.after.recall)} >= ${pct(floors.recall ?? NaN)})`);
ok(Number.isFinite(floors.supported) && m.after.supported >= floors.supported, `supported share holds its floor (${pct(m.after.supported)} >= ${pct(floors.supported ?? NaN)})`);
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
