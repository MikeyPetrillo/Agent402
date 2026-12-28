#!/usr/bin/env node
// Offline pins for the meta trims in src/seo-meta.js, then (with TARGET_URL)
// a booted sweep over the hand-written pages: every served page must carry a
// title <= 70 and a description <= 165 characters, exactly one H1, and a
// canonical. The reader pass of 2026-09-08 found 66 of 96 descriptions past
// Google's cut and nine titles past 70; this is the ratchet that keeps them
// from drifting back.
//
//   node scripts/test-seo-meta.js                      # offline unit
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-seo-meta.js   # + booted sweep
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { metaDescription, metaTitle, fitTitle, trimWords, sentenceFit, firstFit, META_DESCRIPTION_MIN, META_DESCRIPTION_MAX, META_TITLE_MAX, SERP_TITLE_MAX } from "../src/seo-meta.js";
import { guidePage, guideSlugs } from "../src/guides.js";
import { sampleMeta, SAMPLES } from "../src/sample-reports.js";
import { categoryPage, CATEGORIES } from "../src/pages.js";
import { docsPage, docsSlugs } from "../src/docs.js";
import { integrationPage, integrationSlugs } from "../src/integration-pages.js";
import { skillPackPage, skillSlugs } from "../src/skills.js";
import { blogPost, blogPosts } from "../src/blog.js";
import { learnPage, learnSlugs } from "../src/learn.js";
import { insiderPage, fundPage, dossierPage, SEED_TICKERS, SEED_MANAGERS } from "../src/programmatic-pages.js";
import { ORG_SAME_AS } from "../src/org-profiles.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// --- descriptions -------------------------------------------------------------
ok(metaDescription("Short and sweet.") === "Short and sweet.", "a description under the limit is returned unchanged");
const long = "Agent402 is the applied layer of Agentic Finance: the open index, Smart Order Router and on-chain ranking for agents that pay and get paid over x402 and MPP. Sell your API for USDC per call, or give your AI agent 585 pay-per-call tools. No signup, no API keys - the wallet is the identity.";
const d = metaDescription(long);
ok(d.length <= META_DESCRIPTION_MAX, `a long description is cut to <= ${META_DESCRIPTION_MAX} (got ${d.length})`);
ok(/[.!?]$/.test(d) && !/\b(and|or|the|of)\.$/.test(d), `when the first sentence end sits past the limit the cut closes a clause, never a cut word ("${d}")`);
const twoSentences = "Every paid call returns a receipt and a failed call is never charged. The metered gateway quotes each request from its own body and settles the actual usage under that ceiling with a receipt on every response.";
const d1 = metaDescription(twoSentences);
ok(d1 === "Every paid call returns a receipt and a failed call is never charged.", "the cut lands on a sentence end when one fits");
ok(!/\.\.\.$|…$/.test(d), "no ellipsis is added (search engines add their own)");
const noSentence = "word ".repeat(60).trim();
const d2 = metaDescription(noSentence);
ok(d2.length <= META_DESCRIPTION_MAX && /word\.$/.test(d2), "with no sentence end or clause the cut lands on a word boundary and closes the sentence");
ok(metaDescription("  spaced   out\n\ntext  ") === "spaced out text", "whitespace is normalised");
const priced = "Cited reports, $2 to $5 by card and $0.60 to $1.10 for an agent paying per call: deep research, company dossier, fund 13F, insider flow, market brief, SEC filings, domain security, Solana token risk evidence, FDA recalls.";
ok(/\$2 to \$5/.test(metaDescription(priced)), "the reports description keeps its prices after the cut (test-price-prose depends on it)");

// --- a full stop in an abbreviation is not a sentence end ------------------------
{
  const TAIL = " and then a clause that runs on well past the end of the space there is for it";
  for (const [text, want] of [
    ["Example Inc. (EX) from its SEC filings", ""], ["EXAMPLE CORP. holds shares", ""], ["Example and Co. files reports", ""], ["Example Ltd. of London", ""],
    ["Rates come from the U.S. Treasury each day", ""], ["J. P. Example runs it", ""], ["Example S.p.A. and Example N.V. file", ""], ["Read No. 5 first", ""],
    ["It opens. Example Inc. files next", "It opens."], ["Filed Dec. 31 by the fund. More here", "Filed Dec. 31 by the fund."],
    ["Names, dates, etc. are read. More here", "Names, dates, etc. are read."],
    ["The answer is no. It ends there", "The answer is no."], ["Runs on x402. Then more", "Runs on x402."], ["Is it up? Then more", "Is it up?"], ["It works! Then more", "It works!"],
  ]) ok(sentenceFit(text + TAIL, 80) === want, `cut at a sentence, not an abbreviation: "${text}" gives "${want}" (got "${sentenceFit(text + TAIL, 80)}")`);
  const second = "Example Inc. from its SEC filings, with annual results and a year of filings.";
  ok(firstFit([`Example Inc. ${"word ".repeat(40)}.`, second]) === second && firstFit(["Example Company. " + "word ".repeat(40), second]) === second, "a candidate that comes to a name alone gives way to the next one");
  ok(firstFit(["Too short."]) === "Too short." && firstFit([]) === "", "with nothing longer, the longest that fits is kept");
}

// --- every page type that fits its description from candidates --------------------
{
  const B = "https://agent402.tools", ENT = { amp: "&", quot: '"', "#39": "'", lt: "<", gt: ">" };
  const descOf = (html) => ((html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "").replace(/&(amp|quot|#39|lt|gt);/g, (_, e) => ENT[e]);
  const says = (kind, rows) => {
    const bad = rows.filter(([, d]) => d.length < META_DESCRIPTION_MIN || d.length > META_DESCRIPTION_MAX || !/[.!?]["')]?$/.test(d));
    ok(rows.length > 0 && bad.length === 0, `${kind}: every description is whole and ${META_DESCRIPTION_MIN} to ${META_DESCRIPTION_MAX} characters (${rows.length} pages)${bad.length ? `: ${JSON.stringify(bad.slice(0, 5))}` : ""}`);
  };
  says("guides", guideSlugs().map((s) => [s, descOf(guidePage(B, s))]));
  says("docs", docsSlugs().map((s) => [s, descOf(docsPage(B, s))]));
  says("integrations", integrationSlugs().map((s) => [s, descOf(integrationPage(B, s, {}))]));
  says("skill packs", skillSlugs().map((s) => [s, descOf(skillPackPage(B, s, {}))]));
  says("blog posts", blogPosts().map((p) => [p.slug, descOf(blogPost(B, p.slug))]));
  says("learn", learnSlugs().map((s) => [s, descOf(learnPage(B, s))]));
  says("report samples", Object.keys(SAMPLES).map((p) => [p, sampleMeta(p, B).description]));
  says("tool categories", Object.keys(CATEGORIES).map((c) => [c, descOf(categoryPage(B, { "POST /api/x": { name: "X", slug: "x", category: c, price: "$0.001", description: "x", tags: [] } }, c))]));
  // The report pages take the filer's name as filed: every way a name ends in
  // an abbreviation, short and long, on every ticker and fund we list.
  const NAMES = ["Example Inc.", "EXAMPLE & EXAMPLE INC.", "Example Holdings, Inc.", "Example Corp.", "Example & Co.", "Example Ltd.", "Example Bros. Holdings Co., Ltd.", "Example S.p.A.", "Example N.V.", "U.S. Example Bancorp", "J. P. Example & Co.", "Example International Business Machines Holdings Group, Inc.", "Example plc", "E"];
  const dossier = (name) => ({ name, cik: "0000320193", industry: "Electronic Computers and Related Peripheral Equipment", sic: "3571", exchanges: [], tickers: [], activity: { total: 174, byForm: [], reasons: [] }, financials: { rows: [{ revenue: 37.4e9, end: "2025-12-31" }] }, latest10K: { filingDate: "2026-02-14" } });
  const insider = (name) => ({ name, rows: [], filingsInWindow: 12, windowDays: 90 });
  const fund = (name) => ({ name, reportDate: "2026-09-30", filedDate: "2026-11-14", holdingsAvailable: true, totalHoldings: 4100, totalValueUsd: 9.1e10, rows: [], holdings: [] });
  const nameOnly = (rows) => rows.filter(([n, d]) => d.replace(/[.\s]+$/, "") === n.replace(/[.\s]+$/, ""));
  for (const [kind, slugs, page] of [
    ["company profiles", SEED_TICKERS, (t, name) => dossierPage({ ticker: t, data: name ? dossier(name) : null, baseUrl: B })],
    ["insider pages", SEED_TICKERS, (t, name) => insiderPage({ ticker: t, data: name ? insider(name) : null, baseUrl: B })],
    ["fund pages", SEED_MANAGERS.map((m) => m.slug), (s, name) => fundPage({ slug: s, data: name ? fund(name) : null, baseUrl: B })],
  ]) {
    const rows = slugs.flatMap((s, i) => [[null, i], [NAMES[i % NAMES.length], i], ...(i === 0 ? NAMES.map((n) => [n, i]) : [])].map(([n]) => [n || s, descOf(page(s, n))]));
    says(kind, rows);
    ok(nameOnly(rows).length === 0, `${kind}: no description is only a name (${slugs.length} listed, ${NAMES.length} kinds of name)`);
  }
}

// --- titles -------------------------------------------------------------------
ok(metaTitle("Pricing - Agent402") === "Pricing - Agent402", "a short title is unchanged");
const t = metaTitle("Agent hosts: Claude Code, Cursor, Continue, ElizaOS, any OpenAI SDK and Bedrock AgentCore - copy-paste blocks for models over /v1/metered and tools over MCP | Agent402");
ok(t.length <= META_TITLE_MAX, `a long title is cut to <= ${META_TITLE_MAX} (got ${t.length}: "${t}")`);
ok(!/[-:|·]\s*$/.test(t), "a cut title never ends on a dangling separator");
ok(metaTitle("x".repeat(90)).length <= META_TITLE_MAX, "a title with no separator or space is hard-cut");

// --- guide and report titles fit a search result --------------------------------
ok(fitTitle(["a".repeat(70), "short one"]) === "short one", "fitTitle picks the first candidate that fits");
ok(trimWords("Electric Vehicle Fast-Charging Networks in the United States", 46) === "Electric Vehicle Fast-Charging Networks", "trimWords cuts on a word and drops dangling short words");
for (const slug of guideSlugs()) {
  const title = (guidePage("https://agent402.tools", slug).match(/<title>([^<]*)/) || [])[1] || "";
  ok(title.length <= SERP_TITLE_MAX, `guide ${slug}: title <= ${SERP_TITLE_MAX} (${title.length})`);
}
for (const product of Object.keys(SAMPLES)) {
  const t2 = sampleMeta(product, "https://agent402.tools").title;
  ok(t2.length <= SERP_TITLE_MAX && t2.endsWith("(free sample)"), `sample ${product}: title <= ${SERP_TITLE_MAX} (${t2.length})`);
}

// --- structured data: breadcrumbs, @context on every block, brand profiles ------
const ldBlocks = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const crumbOf = (html) => ldBlocks(html).find((j) => j["@type"] === "BreadcrumbList");
{
  const guideHtml = guidePage("https://agent402.tools", guideSlugs()[0]);
  const docHtml = docsPage("https://agent402.tools", "Getting-Started");
  const catKey = Object.keys(CATEGORIES)[0];
  const catalog = { "POST /api/x": { name: "X", slug: "x", category: catKey, price: "$0.001", description: "x", tags: [] } };
  const catHtml = categoryPage("https://agent402.tools", catalog, catKey);
  for (const [label, html, n] of [["guide", guideHtml, 4], ["docs page", docHtml, 3], ["category page", catHtml, 3]]) {
    const b = crumbOf(html);
    ok(b && b.itemListElement.length === n && b.itemListElement.every((it, i) => it.position === i + 1 && /^https:\/\/agent402\.tools\//.test(it.item)), `${label}: BreadcrumbList with ${n} absolute items`);
    ok(ldBlocks(html).every((j) => j["@context"] === "https://schema.org"), `${label}: every JSON-LD block carries @context`);
  }
  const sameAs = new Set(ORG_SAME_AS);
  ok(sameAs.has("https://www.npmjs.com/package/agent402-mcp") && sameAs.has("https://x.com/Agent402Tools") && ORG_SAME_AS.some((u) => new URL(u).hostname === "github.com"), "Organization sameAs names the repo, the npm package and X");
}

// --- booted sweep ---------------------------------------------------------------
const TARGET = (process.env.TARGET_URL || "").replace(/\/$/, "");
if (TARGET) {
  const PAGES = ["/", "/101", "/agentic-finance", "/base", "/solana", "/company", "/faq", "/glossary", "/integrations", "/leaderboard",
    "/marketplace", "/marketplace/tools", "/markets", "/monitors", "/mpp-marketplace", "/pricing", "/proof", "/reports", "/revenue",
    "/security", "/listed", "/sell", "/skills", "/status", "/tollbooth", "/tools", "/what-is-mpp", "/what-is-x402", "/how-to-pay", "/speech", "/weather", "/ai-chat", "/images-and-video",
    "/docs", "/guides", "/guides/agent-hosts", "/blog", "/credits", "/changelog", "/quickstart", "/playground", "/recipes", "/search"];
  for (const p of PAGES) {
    let html;
    try { const r = await fetch(TARGET + p, { redirect: "follow" }); if (r.status !== 200) { ok(false, `${p}: HTTP ${r.status}`); continue; } html = await r.text(); }
    catch (e) { ok(false, `${p}: ${e.message}`); continue; }
    // Measure the TEXT a search engine shows, not the escaped source: "&amp;"
    // is one character on the page (a title can read 74 escaped, 70 real).
    // One pass over the five entities (a chained replace decodes "&amp;lt;"
    // twice - CodeQL js/double-escaping - and this measures, so it must not).
    const ENT = { "&amp;": "&", "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">" };
    const unesc = (s) => s.replace(/&(?:amp|quot|#39|lt|gt);/g, (m) => ENT[m]);
    const title = unesc((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
    const desc = unesc((html.match(/<meta name="description" content="([^"]*)"/i) || [])[1] || "");
    const h1 = (html.match(/<h1\b/gi) || []).length;
    const canon = /<link rel="canonical"/i.test(html);
    ok(title.length > 0 && title.length <= META_TITLE_MAX, `${p}: title ${title.length} chars (<= ${META_TITLE_MAX})`);
    ok(desc.length > 0 && desc.length <= 165, `${p}: description ${desc.length} chars (1..165)`);
    ok(h1 === 1, `${p}: exactly one H1 (got ${h1})`);
    ok(canon, `${p}: canonical present`);
  }
} else {
  console.log("(no TARGET_URL: offline unit only; the booted sweep runs in CI against the test server)");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
