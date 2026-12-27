// research-deep — grounded multi-search + rerank + synthesis report tools.
// One request, one payment, one cited report. Tiers priced per report in
// RESEARCH_TIERS below. Payable like any paid route (crypto/x402/MPP or card).
//
// Composes gateway primitives in-process (never loopback HTTP to our own paid
// routes): fetchOpenRouter for plan/search/synthesis, OpenRouter's `web` (Exa)
// plugin for grounding, and the cohere/rerank-v3.5 router for relevance.
// The pipeline shape is FIXED per tier and a per-tier upstream cap is the
// circuit breaker, so no input can blow the per-call cost bound. NOT
// deterministic (LLM + live web) → WALLET_ONLY, lenient
// NETWORK test set, never cached (the web moves). Gated on OPENROUTER_API_KEY
// (503 without it), independent of Stripe keys.
import { completeSynthesis, reportChat, costOf, textOf, reportReasoning } from "../report-synthesis.js";
import { reportStepMs } from "../report-deadline.js";
import { checkedReportProse } from "../report-rewrite.js";
import { checkReportGrounding, checkCitedClaims, sanitizeReportProse, quotedMaterial, quotedSource, sourceLine, nameWithholder, QUOTED_MATERIAL_RULE, SOURCE_METADATA_RULE, stripInlineCites, webSourcesFrom } from "../report-grounding.js";
import { fetchOpenRouter, throwUpstreamError, RERANK_MODEL, bad, upstreamUserId } from "./llm-gateway-kit.js";
import { extractArticle } from "./extract.js";
import { stepProgress } from "../job-progress.js";
import { recordCompositeUsage } from "../composite-spend-guard.js";
import { testSeamOn } from "../test-seams.js";
import { notChargedHere } from "../not-charged.js";
import { flagEnabled } from "../feature-flags.js";
import { upstreamCosts } from "../upstream-costs.js";
import { canonicalUrl, capPerDomain, domainCapFor, selectPassages, recencyCutoff, byRecency, todayIso } from "../research-retrieval.js";
import { densifyCitations } from "../report-citations.js";

// Per-buyer OpenRouter `user` id, so one abusive buyer can't get our whole
// account provider-blocked (matches every gateway tier). Never throws.
function safeUser(req) { try { return req ? upstreamUserId(req) : undefined; } catch { return undefined; } }

import { reportSynthModel, REPORT_SYNTH_MODELS, REPORT_GROUND_MODEL } from "../report-synth-model.js";
import { relaysStrangersText } from "./provenance.js";

const RERANK_URL = "https://openrouter.ai/api/v1/rerank";

// Models: all already in the gateway's live-catalog guard tables (gemini flex
// table; claude reasoning table) so they can't silently die untested.
const M = {
  plan: "google/gemini-3.1-flash-lite",  // cheap planner (2.5-flash-lite expires upstream 2026-10-20)
  ground: REPORT_GROUND_MODEL,           // grounded search + read (src/report-synth-model.js); reasons by default, so the call passes reasoning:low
  synthStd: "anthropic/claude-sonnet-5", // circuit-breaker downgrade only (see below)
  // Synthesis on ALL tiers: the shared report model, decided per call by the
  // private table's row for it (src/report-synth-model.js).
  get synthPrem() { return reportSynthModel(); },
};

// synthMaxTokens carries GENEROUS headroom over the word target, because the
// synthesis model is verbose and fills whatever budget it is given (measured:
// a "~1,500 word" target produced ~1,750 words and truncated mid-sentence at a
// 4,000 cap). Each budget carries at least 3.5 output tokens per target word
// (scripts/test-report-synthesis.js): near 3 tokens/word the first synthesis
// stopped for length and paid for a retry. The prompt also tells the model to
// finish over reaching length; the source list is appended in code, so none of
// this budget is spent retyping URLs.
// ALL tiers synthesize with Opus (synthPrem). A 10-query evaluation (fair Opus judge +
// deterministic grounding audit) showed Opus beats Sonnet on every dimension for
// this task - citation quality, depth, would-pay, and zero fabricated numbers -
// and the fixed per-tier upstream cap keeps it well bounded, so the entry
// product is top-quality too. Tiers differentiate by research breadth
// (searches/sources/length), not model.
export const RESEARCH_TIERS = {
  "research": { price: "$0.60", maxUpstreamUsd: 0.35, subQ: 3, searches: 3, topK: 15, bodies: 5, synthMaxTokens: 6000, words: "~1,500" },
  "research-pro": { price: "$0.85", maxUpstreamUsd: 0.5, subQ: 6, searches: 8, topK: 30, bodies: 8, synthMaxTokens: 8800, words: "~2,200", perSubRerank: true },
  "research-max": { price: "$1.10", maxUpstreamUsd: 0.65, subQ: 12, searches: 12, topK: 40, bodies: 10, synthMaxTokens: 11200, words: "~2,800", perSubRerank: true },
  // Market / competitor brief: the research pipeline with a competitive-
  // intelligence PLAN frame and a fixed brief structure (thesis product #3).
  "market-brief": { price: "$0.85", maxUpstreamUsd: 0.5, subQ: 6, searches: 8, topK: 30, bodies: 8, synthMaxTokens: 8800, words: "~2,200",
    planFrame: "You are a competitive-intelligence analyst planning a MARKET / COMPETITOR BRIEF. Cover, across the sub-questions: how the market is defined and sized; the key players and what each offers; pricing and packaging; recent moves (funding, launches, M&A, partnerships, exits); how the players differentiate and what switching costs exist; risks, regulation and open questions.",
    synthFrame: "Structure the brief as: MARKET AT A GLANCE (definition, size/growth only where sourced), KEY PLAYERS (one short grounded paragraph or bullet per player: what it does, who it serves, pricing where sourced), RECENT MOVES, HOW THEY DIFFER (positioning, moat, switching costs), RISKS & OPEN QUESTIONS, BOTTOM LINE (2-4 sentences). Only include a player or a number the sources support." },
};
// Models this kit routes to — exported so the live-catalog guard checks them.
export const RESEARCH_MODELS = [M.plan, M.ground, M.synthStd, ...REPORT_SYNTH_MODELS];

const MAX_QUERY_CHARS = 2000;
// Page bodies for the top-ranked sources: the synthesis used to see 500-char
// snippets and was told to treat them as its only knowledge, so "the source
// is silent" meant "the excerpt is silent". extractArticle is the existing
// SSRF-guarded, size-capped reader; bodies are capped so the added synthesis
// input stays ~1.5k tokens per source, which fits every tier's cap. A page
// longer than the cap is cut to the passages that answer the source's own
// sub-question and the question (selectPassages, src/research-retrieval.js):
// a fact past the page's first BODY_CHARS characters used to be lost.
export const BODY_CHARS = 6_000;
const BODY_TIMEOUT_MS = 15_000;
// Every tier's bodies are read at once (at most 10, each a plain guarded fetch
// to a different site; HTML parsing stays bounded by the parse pool), so the
// step takes one page's time instead of one per round of three: up to 60 s
// fell to 15 s on research-max.
const BODY_CONCURRENCY = 10;
/** Read each source's page (at most BODY_CONCURRENCY at once, each under
 *  BODY_TIMEOUT_MS) and keep its passages for `query` (the source's own
 *  sub-question first, then the question): `body` (packed to BODY_CHARS),
 *  `passage` (the best window, the text the reranker reads), `published`
 *  (the page's own calendar day, when it states one). A page already read is
 *  not read again; a failed read leaves the snippet (labeled EXCERPT ONLY). */
export async function readBodies(targets, query, fetchBody = extractArticle) {
  const todo = targets.filter((s) => s && !s.bodyRead);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(BODY_CONCURRENCY, todo.length) }, async () => {
    while (i < todo.length) {
      const s = todo[i++];
      s.bodyRead = true;
      let timer;
      try {
        const a = await Promise.race([fetchBody(s.url, { dates: true }), new Promise((_, r) => { timer = setTimeout(() => r(new Error("timeout")), BODY_TIMEOUT_MS); })]);
        const text = String(a?.markdown || a?.text || "").replace(/\s+/g, " ").trim();
        if (typeof a?.publishedDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.publishedDate)) s.published = a.publishedDate;
        if (text.length >= 200) {
          const picked = selectPassages(text, [s.subQ, query].filter(Boolean), BODY_CHARS);
          s.body = picked.text; s.bodyTruncated = picked.selected; s.bodyChars = text.length; s.passage = picked.best;
        }
      } catch { /* the snippet stands; the label says EXCERPT ONLY */ } finally { clearTimeout(timer); }
    }
  }));
  return targets;
}
/** The sources whose pages are read before ranking: turns across the
 *  searches (each search's own order), `n` at most. */
export function bodyCandidates(groups, n) {
  const out = [];
  const seen = new Set();
  for (let turn = 0; out.length < n && groups.some((g) => g.length > turn); turn++) {
    for (const g of groups) {
      const s = g[turn];
      if (s && !seen.has(s) && out.length < n) { seen.add(s); out.push(s); }
    }
  }
  return out;
}
// Post-check, deterministic: strip [n] tags outside the source range (a
// hallucinated number would point a reader at the wrong source), and count
// which sources the prose actually cites - `sources_cited` used to be the
// LISTED count. Numeric claims: a sentence carrying [n] and a number whose
// digits appear in neither source n's text nor the sub-answers is recorded
// in meta (never silently rewritten). A page's title is its publisher's
// words about the page, not its text: it supports no number.
export function auditCitations(prose, sources, subAnswersText = "") {
  const max = sources.length;
  const cited = new Set();
  let stripped = 0;
  const out = String(prose || "").replace(/\[(\d{1,3})(?:\s*[-,–]\s*(\d{1,3}))?\]/g, (m, a, b) => {
    const nums = b ? Array.from({ length: Math.max(0, Number(b) - Number(a) + 1) }, (_, k) => Number(a) + k) : [Number(a)];
    const ok = nums.filter((n) => n >= 1 && n <= max);
    if (!ok.length) { stripped++; return ""; }
    ok.forEach((n) => cited.add(n));
    return ok.map((n) => `[${n}]`).join("");
  });
  const unverified = [];
  const norm = (t) => String(t || "").replace(/[,\s]/g, "").toLowerCase();
  const pool = norm(subAnswersText);
  for (const sent of out.split(/(?<=[.!?])\s+/)) {
    const tags = [...sent.matchAll(/\[(\d{1,3})\]/g)].map((m) => Number(m[1]));
    // A citation marker is not a claim: [12] would read as the number 12.
    const nums = [...sent.replace(/\[\d{1,3}\]/g, " ").matchAll(/\$?\d[\d,]*(?:\.\d+)?%?/g)].map((m) => m[0]).filter((x) => x.replace(/\D/g, "").length >= 2);
    if (!tags.length || !nums.length) continue;
    const hay = tags.map((n) => norm(`${sources[n - 1]?.body || ""} ${sources[n - 1]?.snippet || ""}`)).join(" ") + " " + pool;
    const missing = nums.filter((x) => !hay.includes(norm(x).replace(/^\$/, "").replace(/%$/, "")));
    if (missing.length && unverified.length < 40) unverified.push({ sentence: sent.trim().slice(0, 240), numbers: [...new Set(missing)].slice(0, 6), sources: tags });
  }
  return { prose: out, cited: [...cited].sort((a, b) => a - b), stripped, unverified };
}
const SEARCH_TIMEOUT_MS = 60_000;
const SYNTH_TIMEOUT_MS = 120_000;

async function rerankCall(query, documents, topN, user) {
  const res = await fetchOpenRouter({ model: RERANK_MODEL, query, documents, top_n: topN, ...(user ? { user } : {}) }, { url: RERANK_URL, timeoutMs: reportStepMs(30_000) });
  if (!res.ok) await throwUpstreamError(res);
  return res.json();
}
/** What one rerank call cost: the upstream's own figure, else the cost table's unit. */
function rerankSpendOf(rr) {
  const own = Number(rr?.usage?.cost);
  if (own > 0) return own;
  let unit = NaN;
  try { unit = Number(upstreamCosts()?.fees?.rerankPerUnit); } catch { unit = NaN; }
  return Number.isFinite(unit) && unit > 0 ? unit : 0.002;
}
// What the reranker reads of a source: its title, its search snippet (the
// search engine's own highlight for the sub-question) and, when the page was
// read, the page's best passage. Held to 1,500 characters as before (a title
// of at most 200, a snippet of at most 500, a passage of at most 800), so a
// call is billed as before.
export const rerankDoc = (s) => `${s.title}\n${s.snippet}${s.passage ? `\n${s.passage}` : ""}`.slice(0, 1500);

/**
 * Per-sub-question ranking (tiers with `perSubRerank`, while the runtime
 * switch RESEARCH_SUBQUESTION_RERANK is on). Ranking every pooled source
 * against the top-level question keeps the sources that answer the question
 * as a whole and drops those that answer one narrow sub-question, so on the
 * tiers that plan six or more sub-questions a whole sub-question could reach
 * the report with no source. Here each search's own sources (deduplicated by
 * URL, first search wins, as the pool is) are ranked against ITS sub-question,
 * and the list is built by turns: every sub-question's best source, then
 * every one's second, and so on, up to `topK`. A sub-question whose rerank
 * failed takes its turns in search order. Answers null when no rerank call
 * succeeded (the caller then ranks against the question as before), else
 * { sources, spent, calls }. Every call goes through fetchOpenRouter, so it
 * sits behind the route's settle point like the rest of the run.
 */
export async function rankBySubQuestion(groups, topK, user, rerank = rerankCall) {
  const seen = new Set();
  const lists = groups.map((g) => {
    const own = [];
    for (const s of g.sources) { const key = s && s.url ? canonicalUrl(s.url) : null; if (key && !seen.has(key)) { seen.add(key); own.push(s); } }
    return { q: g.q, own };
  }).filter((g) => g.own.length);
  let spent = 0, ok = 0;
  const ranked = await Promise.all(lists.map(async (g) => {
    if (g.own.length < 2) return g.own;
    try {
      const rr = await rerank(g.q, g.own.map(rerankDoc), g.own.length, user);
      spent += rerankSpendOf(rr);
      const out = (rr?.results || []).map((x) => (g.own[x.index] ? { ...g.own[x.index], rank: Number(x.relevance_score) || null } : null)).filter(Boolean);
      if (!out.length) return g.own;
      ok++;
      const got = new Set(out.map((s) => s.url));
      return [...out, ...g.own.filter((s) => !got.has(s.url))];
    } catch { return g.own; }
  }));
  if (!ok) return null;
  const sources = [];
  for (let turn = 0; sources.length < topK && ranked.some((l) => l.length > turn); turn++) {
    for (const l of ranked) { if (l[turn] && sources.length < topK) sources.push(l[turn]); }
  }
  return { sources, spent, calls: lists.filter((g) => g.own.length >= 2).length };
}


function makeResearchHandlerInner(tierSlug) {
  const t = RESEARCH_TIERS[tierSlug];
  return async (input, req, deps = {}) => {
    if (!input || typeof input !== "object") throw bad('Body must be a JSON object: {"query": "…"}');
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query) throw bad('"query" (string) is required: the research question to investigate');
    if (query.length > MAX_QUERY_CHARS) throw bad(`"query" too long (${query.length} chars; max ${MAX_QUERY_CHARS})`);
    const focus = Array.isArray(input.focus) ? input.focus.filter((x) => typeof x === "string").slice(0, 8) : [];
    const recency = ["week", "month", "year", "any"].includes(input.recency) ? input.recency : "any";
    const cutoff = recencyCutoff(recency, deps.now ?? Date.now());
    const today = todayIso(deps.now ?? Date.now());
    const format = input.format === "json" ? "json" : "markdown";
    const user = safeUser(req);

    let spent = 0;
    // Job progress (src/job-progress.js): five steps; a no-op outside a job.
    const steps = stepProgress(5, req);
    steps.next("planning");

    // 1) PLAN — decompose into sub-questions (bounded to the tier's subQ).
    const planPrompt = `${t.planFrame || "You are a research planner."} Break this question into ${t.subQ} focused, non-overlapping web-search sub-questions that together fully answer it. Return ONLY a JSON object: {"sub_questions": ["…"], "outline": ["section titles for the final report"]}.\n\nQuestion: ${query}${focus.length ? `\nEmphasize: ${focus.join(", ")}` : ""}${recency !== "any" ? `\nPrefer sources from the last ${recency}.` : ""}`;
    let plan, planError = null;
    try {
      const pd = await reportChat({ model: M.plan, messages: [{ role: "user", content: planPrompt }], max_tokens: 600, response_format: { type: "json_object" }, reasoning: reportReasoning(M.plan) }, 45_000, user);
      spent += costOf(pd);
      plan = JSON.parse(textOf(pd) || "{}");
    } catch (e) {
      // KEEP THE REASON. This catch used to be empty, so an upstream 429, a
      // timeout and a malformed JSON body were indistinguishable from each
      // other and from "the planner had nothing to say" - and the only visible
      // symptom was a report built on one search. Found 2026-09-11 by reading
      // a $1.10 research-max whose meta said searches_run 1.
      plan = null;
      planError = String(e?.message || e).slice(0, 160);
      console.warn(`[research] ${tierSlug}: planner failed (${planError}) - falling back to the raw question`);
    }
    let subQuestions = Array.isArray(plan?.sub_questions) ? plan.sub_questions.filter((s) => typeof s === "string" && s.trim()).slice(0, t.subQ) : [];
    const plannerFellBack = !subQuestions.length;
    if (plannerFellBack) subQuestions = [query]; // planner failed → search the question itself
    // A tier that PLANS more than one sub-question and got none is a pipeline
    // failure, not a thin-evidence answer, and it must not be sold as the
    // former. Before this, the fallback collapsed subQuestions to 1, `need`
    // below is a THIRD of that, so one search cleared the evidence floor and a
    // $1.10 report shipped on five sources instead of forty - less work than
    // the $0.60 tier plans, at full price. The same failure that gutted the
    // report also disarmed the guard meant to catch it. A >= 400 cancels
    // settlement, so refusing here costs the buyer nothing and they retry.
    if (plannerFellBack && t.subQ > 1) {
      throw bad(`Research planning failed for this question, so the ${t.subQ}-part decomposition this tier is priced for could not be built${planError ? ` (${planError})` : ""}.${notChargedHere()} Please retry.`, 502);
    }
    const outline = Array.isArray(plan?.outline) ? plan.outline.filter((s) => typeof s === "string").slice(0, 8) : [];

    // 2) GROUNDED SEARCH — one Exa-grounded call per sub-question (concurrent,
    // capped at the tier's `searches`). A failed leg drops to null, not fatal.
    const toRun = subQuestions.slice(0, t.searches);
    steps.next("searching");
    const searchBody = (q) => ({
      model: M.ground,
      reasoning: { effort: "low" },
      // Pull CONCRETE facts (figures, dates, named examples) with citations, so
      // the synthesis step has real specifics to ground on and never needs to
      // invent them. Each fact must carry its source.
      // The web plugin takes no date filter (its documented fields are the
      // engine, mode, result count, search prompt and domain lists), so the
      // recency window is asked for here and applied to the pages' own
      // published dates after they are read (byRecency below).
      messages: [{ role: "user", content: `Search the web and answer this with SPECIFIC, verifiable facts - figures, statistics, dates, prices, named products/organizations, and concrete examples where the sources provide them - and attach a citation to each fact. Do not state a number unless a source supports it.${cutoff ? ` Prefer sources published on or after ${cutoff}.` : ""} Question: ${q}` }],
      max_tokens: 900,
      plugins: [{ id: "web", engine: "exa", max_results: 5 }],
    });
    const results = await Promise.all(toRun.map((q) => reportChat(searchBody(q), SEARCH_TIMEOUT_MS, user).then(
      (d) => ({ q, answer: textOf(d), sources: webSourcesFrom(d).map((s) => ({ ...s, subQ: q })), cost: costOf(d) }),
      () => null,
    )));
    const answered = results.filter(Boolean);
    for (const r of answered) spent += r.cost;
    // Minimum evidence, counted as EVIDENCE: a search counts only if it came
    // back with at least one cited source carrying text - a call that returned
    // "I could not find" with no annotations used to count as success, and on
    // the base tier one such survivor of three could carry a charged report.
    const good = answered.filter((r) => r.sources.some((s) => s.url && s.snippet) && r.answer);
    const need = Math.max(1, Math.ceil(toRun.length / 3));
    // Dedupe sources by page across all searches (canonicalUrl: one entry
    // for a URL written with tracking parameters, a fragment, "www." or a
    // trailing slash); the first search's entry stands. Each search keeps its
    // own list of the pooled entries, for the page reads and the ranking.
    const byUrl = new Map();
    const groups = good.map((r) => {
      const own = [];
      for (const s of r.sources) {
        if (!s.url) continue;
        const key = canonicalUrl(s.url);
        if (!byUrl.has(key)) { byUrl.set(key, s); own.push(s); }
      }
      return { q: r.q, sources: own };
    });
    if (good.length < need || byUrl.size < Math.min(3, toRun.length)) throw bad(`Only ${good.length} of ${toRun.length} grounded searches returned cited evidence (${byUrl.size} distinct sources) - not enough for this report.${notChargedHere()} Please retry.`, 502);
    let sources = [...byUrl.values()];
    const fetchBody = deps.fetchBody || extractArticle;

    // 3a) PAGE BODIES first, for the sources most likely to be kept (turns
    // across the searches, each in its own order; half again the tier's body
    // count, read BODY_CONCURRENCY at a time as before): the ranking then
    // reads each read page's best passage instead of the search snippet
    // (rerankDoc), at the same number of rerank calls and the same document
    // size. Page reads are plain guarded fetches, not
    // paid upstream calls.
    steps.next("reading pages");
    const nBodies = t.bodies || 0;
    if (nBodies) await readBodies(bodyCandidates(groups.map((g) => g.sources), nBodies + Math.ceil(nBodies / 2)), query, fetchBody);

    // 3) RERANK the pooled sources and keep top-K: per sub-question by turns
    // on the tiers that plan many (rankBySubQuestion, behind its switch),
    // else against the ORIGINAL question.
    steps.next("ranking sources");
    let ranking = "question";
    if (sources.length > 3 && t.perSubRerank && good.length > 1 && flagEnabled("RESEARCH_SUBQUESTION_RERANK")) {
      const bySub = await rankBySubQuestion(groups, Math.max(t.topK, sources.length), user, deps.rerank || rerankCall);
      if (bySub) { sources = bySub.sources; spent += bySub.spent; ranking = "sub-question"; }
    }
    if (ranking === "question" && sources.length > 3) {
      try {
        const docs = sources.map(rerankDoc);
        const rr = await (deps.rerank || rerankCall)(query, docs, Math.min(t.topK, sources.length), user);
        const ranked = (rr?.results || []).map((x) => ({ ...sources[x.index], rank: Number(x.relevance_score) || null })).filter((x) => x.url);
        if (ranked.length) {
          // The reranker answers its top_n; the rest of the pool follows in
          // pool order, so the site cap below can still fill the top K.
          const got = new Set(ranked.map((x) => x.url));
          sources = [...ranked, ...sources.filter((x) => !got.has(x.url))];
        }
        spent += rerankSpendOf(rr);
      } catch { /* rerank is best-effort; keep the unranked pooled sources */ }
    }
    // 3c) Before the top-K cut: at most domainCapFor(topK) sources per site in
    // front (the rest move behind, never dropped), and with a recency window,
    // a page whose own published date is before it moves behind the rest.
    sources = capPerDomain(sources, domainCapFor(t.topK));
    const recent = byRecency(sources, cutoff);
    sources = recent.sources.slice(0, t.topK).map((s, i) => ({ n: i + 1, ...s }));
    // 3d) Bodies for the top-ranked sources only (the rest stay excerpts, and
    // are LABELLED as such so "the source is silent" is never said of a
    // snippet): a top source not read above is read now, and a page read
    // above that ranked below the body count goes back to its snippet, so
    // the synthesis input is as large as before.
    if (nBodies) await readBodies(sources.slice(0, nBodies), query, fetchBody);
    for (const s of sources.slice(nBodies)) { delete s.body; delete s.bodyTruncated; delete s.bodyChars; }
    steps.next("writing report");

    // 4) SYNTHESIZE — cited long-form report. Downgrade to the cheaper model if
    // we've already spent past the tier's upstream cap (circuit breaker; the
    // fixed pipeline shape means this effectively never fires).
    const synthModel = spent > t.maxUpstreamUsd ? M.synthStd : M.synthPrem;
    // A page's title and URL are its publisher's words: each sits inside the
    // source's quoted block, and the copy of the prompt the grounding check
    // reads withholds them (quotedSource).
    // A page's own published date rides inside its quoted block as a plain
    // calendar day; the grounding check's copy leaves it out (page metadata
    // supports no figure, like the title).
    const sourceBlockOf = (withheld) => sources.map((s) => `[${s.n}]${s.body ? ` FULL TEXT${s.bodyTruncated ? ` (the passages that answer this question: ${BODY_CHARS.toLocaleString("en-US")} of ${Number(s.bodyChars).toLocaleString("en-US")} chars, "[...]" between passages)` : ""}` : " EXCERPT ONLY (a short search snippet; the page says more than this)"}\n${quotedSource(s, `${s.published && !withheld ? `Published: ${s.published}\n` : ""}${s.body || s.snippet}`, { withheld })}`).join("\n\n");
    // The search answers restate fetched pages, so they are quoted material too.
    const subAnswers = quotedMaterial("SUB-ANSWERS", good.map((r, i) => `Q${i + 1}: ${r.q}\n${stripInlineCites(r.answer)}`).join("\n\n"));
    // The model writes the PROSE only; we append the "## Sources" list in code
    // from the structured `sources` array (below). Asking the model to retype
    // every [n] title/url wastes output tokens (it truncated the list at [11]
    // of 13 in testing) and risks hallucinated URLs — the list we append is
    // always complete, correct, and matches the structured `sources` field.
    const promptOf = (sourceBlock) => `You are writing a research report that will be SOLD to a paying customer, so factual accuracy is paramount and fabrication is the worst possible failure. Answer: "${query}".
Today's date is ${today}.${cutoff ? ` The buyer asked for sources from the last ${recency} (published on or after ${cutoff}): lead with what those sources say, and say so when a point rests only on older or undated material.` : ""} Where a source states when it was published, give dates and "latest" figures as of that source, never as of today.

=== ABSOLUTE GROUNDING RULES (a fabricated or overstated fact fails the whole report) ===
1. Use ONLY the information in the SUB-ANSWERS and SOURCES below. Treat them as your only knowledge on this topic.
2. Every SPECIFIC fact - statistics, numbers, percentages, dates, prices, benchmark scores, product or version names, company actions, quotes - MUST appear in the provided material. NEVER introduce a specific figure, benchmark, name, or claim from your own training/memory. If the material does not give a number, describe it qualitatively ("substantially faster", "a majority") rather than inventing a precise one.
3. CITATIONS: attach an inline [n] to every substantive claim, and ONLY to a numbered source that DIRECTLY supports that exact claim. If several sources support it, cite each; if only one does, cite only that one - do not spread one source's claim across several [n]. Never attach a citation to something no single source states. Use only plain [n] tags whose number exists in the source list - never a malformed tag (e.g. "[13-adjacent]") and never cite "the material" or an unnumbered source. Cite every paragraph and every list item on its own: a list item does not borrow its lead-in's [n], and an analytical paragraph (the opening takeaway, a comparison, a reconciliation, an implication or a recommendation) carries the [n] of each source whose facts it draws on, at the point it draws on them. A paragraph that rests on no numbered source does not belong in the report, except the closing "Not covered by the material" note.
4. PRECISION - do not overstate: state magnitudes, dates, and comparisons EXACTLY as the sources give them (if a source says "more than tripled", do not write "nearly quadrupled"; reproduce dates exactly as sourced). Do NOT add evaluative characterizations ("well-powered", "rigorous", "landmark", "well-conducted", "robust") unless a source explicitly makes that judgment. Present overlapping or uncertain ranges as uncertain, not as settled fact.
5. STRUCTURE: only write a section or heading you can fill with grounded material - never create a heading (a region, subtopic, or comparison) you have no sources for and then leave it empty or padded.
6. Where sources disagree or are silent, say so plainly. Being less specific is always better than stating something you cannot ground.
8. ${QUOTED_MATERIAL_RULE} ${SOURCE_METADATA_RULE}
7. MATERIAL vs SUBJECT: what you were given is EVIDENCE COLLECTED, not the whole record. A source marked EXCERPT ONLY is a search snippet - you have a fragment of that page. If something is missing from the material, write "the material provided here does not include X" - NEVER "X is not disclosed", "unclear", "unexplained" or "could not be determined", and never list a gap in the material as a risk or a finding about the subject. Reserve those words for a FULL TEXT source that addresses the point and says it is unknown. Put unresolved gaps in one short "Not covered by the material" note at the end, not in the analysis.
9. NO COMPUTED OR UNCITABLE FIGURES: never compute a figure the sources do not state (a percentage change, a growth rate or CAGR, a difference, a ratio, a share or a combined total); give the sourced figures side by side, each with its [n]. Never take a figure from a source's title. A fact that only the SUB-ANSWERS give, with no numbered source holding it, is left out or named once in the closing "Not covered by the material" note: never write a paragraph about what the sub-answers say that the sources do not.

${t.synthFrame ? `${t.synthFrame}\n\n` : ""}Write a thorough, well-structured, well-organized report of up to ${t.words} words${outline.length && !t.synthFrame ? `, following this outline where the material supports it: ${outline.join("; ")}` : ""}. Open with a short, direct answer to the question (the key takeaway in 2-3 sentences), then develop it. Go BEYOND summarizing each source in turn: compare and reconcile what the sources say, weigh the strength and limits of the evidence, draw out the implications, and make the trade-offs and disagreements explicit - this analytical synthesis is what the report is being paid for. Do NOT pad toward the word count with invented specifics - a shorter fully-grounded report is the goal, and the length is a ceiling, not a target. Prioritize COMPLETING the report (finish your final sentence and closing paragraph) over length. Do NOT write a "Sources" or "References" section - a complete source list is appended automatically, so end with your final analytical paragraph.\n\n=== SUB-ANSWERS ===\n${subAnswers}\n\n=== SOURCES ===\n${sourceBlock}`;
    const synthPrompt = promptOf(sourceBlockOf(false));
    // reasoning OFF: the synthesis models (Claude Sonnet/Opus) reason by
    // default, and reasoning tokens would eat the max_tokens budget before the
    // report is written (smoke test 2026-08-20: a 76-char "I'll write the
    // report now…" stub that still 200'd). We want every token on the report.
    const { sd, calls: synthCalls, cutShort, tookMs } = await completeSynthesis((note) => reportChat({ model: synthModel, messages: [{ role: "user", content: synthPrompt + note }], max_tokens: t.synthMaxTokens, reasoning: reportReasoning(synthModel) }, SYNTH_TIMEOUT_MS, user), t.words);
    spent += synthCalls.reduce((a, c) => a + costOf(c), 0);
    // One draft's steps, from the model's text to the checked prose.
    const finishDraft = (prose0) => {
      if (!prose0) return { prose: "" };
      // Citation density, in code with no model call (src/report-citations.js):
      // a list stays with the sentence that introduces it, a sentence that
      // repeats a figure or a quote gets the [n] whose source text holds it, and
      // the paragraphs that still cite nothing are counted in meta.
      const dense = densifyCitations(prose0, (n) => (sources[n - 1] ? `${sources[n - 1].body || ""} ${sources[n - 1].snippet || ""}` : null), sources.length);
      const audit = auditCitations(dense.prose, sources, good.map((r) => r.answer).join(" "));
      // Links only to listed sources, no images or HTML (src/report-grounding.js).
      const prose = sanitizeReportProse(audit.prose, sources);
      // Every number the model wrote, traced to the material it was given (src/report-grounding.js).
      const wh = nameWithholder();
      return { prose, dense, audit, grounding: checkReportGrounding(prose, promptOf(sourceBlockOf(wh)), { withheldNames: wh.names }) };
    };
    // Figures the check cannot find get one rewrite inside the tier's
    // ceilings (src/report-rewrite.js).
    const checked = await checkedReportProse({
      sd, cutShort, tookMs, prompt: synthPrompt, spentUsd: spent, capUsd: t.maxUpstreamUsd, maxTokens: t.synthMaxTokens, timeoutMs: SYNTH_TIMEOUT_MS, slug: tierSlug,
      call: (messages, max_tokens) => reportChat({ model: synthModel, messages, max_tokens, reasoning: reportReasoning(synthModel) }, SYNTH_TIMEOUT_MS, user),
      finish: finishDraft,
      empty: () => bad(`Synthesis produced no report.${notChargedHere()}`, 502),
    });
    spent += checked.spentUsd;
    const { prose, dense, audit, grounding } = checked;
    // Names and dates in each cited sentence, traced to the text of the
    // sources it cites (src/report-grounding.js checkCitedClaims): listed,
    // never rewritten.
    const cited = checkCitedClaims(prose, (n) => (sources[n - 1] ? `${sources[n - 1].body || ""} ${sources[n - 1].snippet || ""}` : null));
    grounding.citedClaimsChecked = cited.checked;
    grounding.unsupportedClaimCount = cited.unsupportedCount;
    grounding.unsupportedClaims = cited.unsupported;
    // Append the complete, deterministic source list from the structured array
    // (the model was told not to write one). Always complete and correct, never
    // truncated by the token budget.
    const sourceList = sources.map((s) => sourceLine(s, s.body ? "" : " (excerpt only)")).join("\n");
    const report = sourceList ? `${prose}\n\n## Sources\n${sourceList}` : prose;

    const meta = { disclaimer: "Research assembled from public sources and summarized by a model. Not investment, legal or professional advice. Check the cited sources before relying on any figure.", tier: tierSlug, searches_run: good.length, sources_consulted: byUrl.size, sources_listed: sources.length, sources_cited: audit.cited.length, sources_with_full_text: sources.filter((s) => s.body).length, source_ranking: ranking,
      ...(cutoff ? { recency_from: cutoff, sources_dated_before_window: recent.outside } : {}),
      citations_stripped: audit.stripped, citations_added: dense.added, uncited_paragraphs: dense.uncited, ...(dense.uncited ? { uncited_paragraphs_detail: dense.uncitedDetail } : {}), unverified_numeric_claims: audit.unverified.length, ...(audit.unverified.length ? { unverified_numeric_claims_detail: audit.unverified } : {}), synthesis_model: synthModel };
    // Cost is NEVER returned to the buyer (same rule as the gateway).
    const pubSources = sources.map(({ body, bodyTruncated, bodyChars, passage, subQ, bodyRead, ...rest }) => ({ ...rest, fullText: !!body, ...(bodyChars ? { bodyChars } : {}) }));
    const out = format === "json"
      ? { report, sources: pubSources, sub_questions: subQuestions, outline, meta, grounding }
      : { report, sources: pubSources, sub_questions: subQuestions, meta, grounding };
    // Debug seam (never in prod): expose the grounding material so an eval can
    // check that every specific in the report traces to retrieved content.
    if (testSeamOn("RESEARCH_DEBUG")) out._debug = { subAnswers: good.map((r) => ({ q: r.q, answer: r.answer })), snippets: sources.map((s) => ({ n: s.n, snippet: s.snippet })) };
    // A composite that CALLS this in-process passes `accountAs` (a function -
    // never reachable from a JSON body) so the spend is booked once against the
    // product the buyer paid for, the way ticker-pack folds the dossier.
    if (typeof input.accountAs === "function") input.accountAs(spent);
    else recordCompositeUsage({ slug: tierSlug, upstreamUsd: spent, ok: true, priceUsd: priceUsdOf(RESEARCH_TIERS[tierSlug]) });
    return out;
  };
}

// ---- Catalog registration ----
const SCHEMA = {
  type: "object",
  required: ["query"],
  properties: {
    query: { type: "string", maxLength: 2000, description: "The research question to investigate (<= 2000 chars)." },
    focus: { type: "array", items: { type: "string" }, description: "Optional aspects to emphasize (<= 8)." },
    recency: { type: "string", enum: ["week", "month", "year", "any"], description: "Prefer sources from this window (default any)." },
    format: { type: "string", enum: ["markdown", "json"], description: "Response shape (default markdown report)." },
  },
};
const EXAMPLE = { query: "What are the leading agentic-payment protocols in 2026 and how do they differ?", recency: "year" };
const OUT_EXAMPLE = {
  report: "# Leading agentic-payment protocols (2026)\n\nThe field splits into stablecoin rails and card rails [1]…\n\n## Sources\n[1] … - https://…",
  sources: [{ n: 1, title: "…", url: "https://…", snippet: "…", rank: 0.94 }],
  sub_questions: ["What stablecoin agent-payment protocols exist?", "…"],
  meta: { tier: "research", searches_run: 3, sources_consulted: 14, sources_cited: 12, synthesis_model: "anthropic/claude-sonnet-5" },
};

export const RESEARCH_DEEP_TOOLS = [
  {
    route: "POST /v1/research", name: "Deep research report (grounded, cited)", slug: "research", category: "llm", price: RESEARCH_TIERS["research"].price,
    description: "Hand over a whole research question and get one cited report back. The gateway plans sub-questions, runs multiple live web searches, reranks the sources by relevance, and synthesizes a ~1,500-word report with inline [n] citations and a source list: one payment, one outcome: one call returns one finished report. Payable in USDC (x402/MPP) or by card over MPP (card charges start at $0.50; this clears it). Not cached (the web moves). Information, not investment advice.",
    tags: ["llm", "research", "web-search", "grounded", "citations", "deep-research", "agent", "premium"],
    discovery: { bodyType: "json", input: EXAMPLE, inputSchema: SCHEMA, output: { example: OUT_EXAMPLE } },
    handler: makeResearchHandler("research"),
  },
  {
    route: "POST /v1/research/pro", name: "Deep research report: PRO (premium synthesis)", slug: "research-pro", category: "llm", price: RESEARCH_TIERS["research-pro"].price,
    description: "The deeper research tier: more sub-questions, more grounded searches, wider reranked source set, and a premium (Claude Opus class) synthesis into a ~2,200-word cited report with structured findings. For questions worth a real dossier. USDC or card (Stripe). Not cached. Information, not investment advice.",
    tags: ["llm", "research", "web-search", "grounded", "citations", "deep-research", "agent", "premium"],
    discovery: { bodyType: "json", input: EXAMPLE, inputSchema: SCHEMA, output: { example: { ...OUT_EXAMPLE, meta: { ...OUT_EXAMPLE.meta, tier: "research-pro", synthesis_model: "anthropic/claude-opus-5.5" } } } },
    handler: makeResearchHandler("research-pro"),
  },
  {
    route: "POST /v1/research/max", name: "Deep research report: MAX (exhaustive)", slug: "research-max", category: "llm", price: RESEARCH_TIERS["research-max"].price,
    description: "The exhaustive tier: up to a dozen sub-questions and grounded searches, the widest reranked source set, premium synthesis into a ~2,800-word cited report with a full source table. Our most thorough single-call research report. USDC or card (Stripe). Not cached. Information, not investment advice.",
    tags: ["llm", "research", "web-search", "grounded", "citations", "deep-research", "agent", "premium"],
    discovery: { bodyType: "json", input: EXAMPLE, inputSchema: SCHEMA, output: { example: { ...OUT_EXAMPLE, meta: { ...OUT_EXAMPLE.meta, tier: "research-max", synthesis_model: "anthropic/claude-opus-5.5" } } } },
    handler: makeResearchHandler("research-max"),
  },
  {
    route: "POST /v1/research/market-brief", name: "Market / competitor brief (grounded)", slug: "market-brief", category: "llm", price: RESEARCH_TIERS["market-brief"].price,
    description: "Name a market, category or company and get one cited, model-backed MARKET / COMPETITOR BRIEF: how the market is defined and sized, the key players and what each offers, pricing, recent moves, how they differ, risks and a bottom line, every claim from live web research with citations, nothing from memory. The research pipeline with a competitive-intelligence plan. USDC (x402/MPP) or card (Stripe). Not cached. Information, not investment advice.",
    tags: ["llm", "research", "web-search", "grounded", "citations", "deep-research", "agent", "premium"],
    discovery: { bodyType: "json", input: EXAMPLE, inputSchema: SCHEMA, output: { example: { ...OUT_EXAMPLE, meta: { ...OUT_EXAMPLE.meta, tier: "market-brief", synthesis_model: "anthropic/claude-opus-5.5" } } } },
    handler: makeResearchHandler("market-brief"),
  },
];

// Upstream-usage telemetry wrapper: a successful run records its exact spend at
// the return site; a failed run (thrown >= 400, not charged) is recorded here
// so the burn on failures is visible too (spend unknown at this point -> 0).
const priceUsdOf = (t) => Number(String(t?.price ?? "").replace(/[^0-9.]/g, "")) || null;
export function makeResearchHandler(tierSlug) {
  const run = makeResearchHandlerInner(tierSlug);
  // `deps` (tests and the retrieval eval only: page reader, reranker, clock);
  // the server calls a handler with (input, req).
  return async (input, req, deps) => {
    try { return await run(input, req, deps); }
    catch (e) { try { recordCompositeUsage({ slug: tierSlug, upstreamUsd: 0, ok: false, priceUsd: priceUsdOf(RESEARCH_TIERS[tierSlug]) }); } catch { /* never mask the real error */ } throw e; }
  };
}

// What others wrote (the titles and passages of the pages read) is marked as data (provenance.js).
relaysStrangersText(RESEARCH_DEEP_TOOLS);
