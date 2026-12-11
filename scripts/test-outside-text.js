#!/usr/bin/env node
// Text written outside this server (a fetched page, a feed, an API answer, a
// seller's price list, a caller's field) is read in time that grows with the
// text, whatever it holds.
//
//   node scripts/test-outside-text.js
//
// 1. Ordinary text reads as it always did.
// 2. Each reader below takes a long text of every shape in the corpus inside
//    the bound. A reader of outside text that is exported belongs on the list.
// 3. Every regular expression in src/ is timed on texts built out of its own
//    parts (scripts/lib/pattern-growth.js). One that outgrows its text fails,
//    unless scripts/lib/accepted-patterns.json lists it for that file under the
//    reason its text is short. A run anchored to what follows it is one pass
//    when it cannot start inside itself: /(?<!\/)\/+$/ for /\/+$/.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { baselineMs, bound, freshBound, leastOurs, OURS_READING } from "./lib/ours-clock.js";
import { growthOf, regexLiterals } from "./lib/pattern-growth.js";
import { sitemapBlocks, sitemapTexts, sitemapsDeclared } from "../src/tools/sitemap-scan.js";
import { extractLinks, parseSitemap, sitemapDeclarations } from "../src/tools/crawl-kit.js";
import { replaceLabelled, runTail, withoutElements, withoutNestedTags, withoutTags } from "../src/linear-text.js";
import { extractClaims, sanitizeReportProse, stripInlineCites, cleanSourceTitle } from "../src/report-grounding.js";
import { parseRobots } from "../src/tools/kit.js";
import { priceToMicroUsd } from "../src/price-usd.js";
import { paymentFieldsFromAccepts, sellerKeyParts, normalizeSellerKey } from "../src/x402-index.js";
import { freeBodyByStructure } from "../src/tool-judge.js";
import { isPaymentVerdictReason } from "../src/settle-verdict.js";
import { refusalReason } from "../src/refusal-reason.js";
import { textFromHtml } from "../src/facilitator-diagnostics.js";
import { cleanSnippet } from "../src/tools/search.js";
import { parseDataSetIndex } from "../src/tools/edgar-13f-datasets.js";
import { upstreamRefusalText } from "../src/tools/llm-gateway-kit.js";
import { __testOutsideText as enrich } from "../src/tools/enrich-kit.js";
import { __testOutsideText as tech } from "../src/tools/network-kit2.js";
import { __testOutsideText as solidity } from "../src/tools/contract-kit.js";
import { scrubSql } from "../src/tools/sql-guard.js";
import { cappedSql, SQL_MAX_CHARS } from "../src/tools/cdp-kit.js";
import { normDomain } from "../src/tools/domain-audit-kit.js";
import { linksOf as policyLinks, faqLines as policyFaq, htmlDates as policyDates, pageKey as policyPageKey } from "../src/tools/policy-finder-kit.js";
import { sellerFieldReadings } from "./lib/seller-fields.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- 1. ordinary text ---------------------------------------------------------
{
  const xml = "<urlset>\n<url>\n<loc> https://a.example/ </loc><lastmod>2026-01-02</lastmod></url><URL><LOC>https://a.example/b</LOC></URL></urlset>";
  ok(same(sitemapBlocks(xml).map((b) => [sitemapTexts(b, "loc")[0], sitemapTexts(b, "lastmod")[0] ?? null]), [["https://a.example/", "2026-01-02"], ["https://a.example/b", null]]), "a sitemap's urls and dates are read, in any case and spacing");
  ok(same(sitemapBlocks("<sitemap><loc>x</loc></sitemap><sitemap><loc>y</loc></sitemap>", 1), ["<loc>x</loc>"]), "a sitemap index is read, and the cap holds");
  ok(same(parseSitemap("<urlset><url><loc>https://a.example/?a=1&amp;b=2</loc></url></urlset>"), { index: false, locs: ["https://a.example/?a=1&b=2"] }), "entities are decoded once");
  ok(same(sitemapsDeclared("User-agent: *\r\n  Sitemap : https://a.example/s.xml\r\nsitemap:https://a.example/t.xml\n# sitemap: no"), ["https://a.example/s.xml", "https://a.example/t.xml"]), "robots.txt names its sitemaps");
  ok(same(extractLinks('<base href="/x/"><a class="b" href="y">1</a><a\nhref=\'/z\'>2</a>', "https://a.example/"), ["https://a.example/x/y", "https://a.example/z"]), "links are read against the page's base");
  // policy-finder's links: a tag ends at its own ">" or the next "<", so an
  // ordinary page's anchors (their text, spacing and quoting) read as before.
  ok(same(policyLinks('<p><a href="/a" class=x>Refund <b>policy</b></a> <a\nhref=\'/b\'>Terms</a> <a href=/c >C</a><a\thref="/d">D', "https://a.example/"),
    [{ href: "https://a.example/a", text: "Refund policy" }, { href: "https://a.example/b", text: "Terms" }, { href: "https://a.example/c", text: "C" }, { href: "https://a.example/d", text: "" }]), "policy-finder reads a page's anchors and their text");
  ok(withoutTags("a <b>c</b> < d") === "a  c  < d" && withoutTags("no tags <") === "no tags <", "tags are removed, an unclosed one is left");
  ok(withoutElements("a<script x>b</script>c<style>d", ["script", "style"]) === "a c<style>d", "whole elements are removed, an unclosed one is left");
  ok(withoutNestedTags("<scr<b>ipt>x</scr</b>ipt> 1 < 2 > 0") === "x 1 < 2 > 0", "a tag that appears once another is removed goes too");
  ok(replaceLabelled("a [b](c) [d] [[e](f)", "[", runTail(/\(/y, /\)/g, /\)/y), (m, label, v) => `<${label}|${v}>`) === "a <b|c> [d] <[e|f>", "a labelled target is read from its first bracket");
  const src = [{ url: "https://ok.example/" }];
  ok(sanitizeReportProse("See [a](https://ok.example/x), [b](https://no.example/y) [3](https://no.example) ![i](https://no.example/i.png) https://no.example/z.", src) === "See [a](https://ok.example/x), b [3]  no.example.", "a report keeps links to its sources only");
  ok(stripInlineCites("It rose [a.com](https://a.com/x) by 3 [b.com].") === "It rose a.com by 3 .", "inline cites are removed");
  ok(priceToMicroUsd("$1.50") === 1_500_000 && priceToMicroUsd(".5") === 500_000 && priceToMicroUsd("1.") === null && priceToMicroUsd("1 or 2.5.6") === null, "a price is one number");
  ok(same(paymentFieldsFromAccepts([{ network: "base" }, { network: "eip155:8453" }, { network: "polygon" }]).networks, ["eip155:8453", "eip155:137"]), "each network is listed once, in order");
  ok(same(sellerKeyParts("https://a.example/x//"), { origin: "https://a.example", prefix: "/x" }), "a seller's path loses its closing slashes");
  ok(tech.generatorOf('<meta charset=utf-8><meta name="generator" content="WordPress 6.5" />') === "wordpress 6.5" && tech.generatorOf("<meta name='viewport' content='x'>") === "", "a page's generator is read from its own tag");
  ok(enrich.parseDeclaredIcons('<link rel="icon" sizes="32x32" href="/i.png"><link rel=stylesheet href=a.css>', "https://a.example/").length === 1, "a page's icons are read");
  ok(solidity.scanSolidity("a.call{value: 1}(x); // tx.origin\n").findings.every((f) => f.rule !== "tx-origin") && solidity.scanSolidity("a.call{value: 1}(x);").findings.some((f) => f.rule === "unchecked-low-level-call"), "a contract's comments are not read as code");
  ok(cappedSql("SELECT 1 ; ;\n").inner === "SELECT 1" && cappedSql("SELECT ';'").inner === "SELECT ';'", "a query's closing semicolons are dropped");
}

// --- 2. readers of outside text -----------------------------------------------
const FLOOR_MS = Number(process.env.OUTSIDE_TEXT_BOUND_MS) || 250, K = 12;
const BOUND = bound(FLOOR_MS, K);
// A reading over the bound is judged again beside a baseline timed at that
// moment (freshBound), three times: where the ours clock is thread CPU, the
// same work costs more on the slower core a loaded host moves the thread to,
// and the process's own baseline was timed on whatever core it had then. A
// reader whose time outgrows its text is over the bound beside every
// baseline; one the host slowed is inside it beside the baseline the host
// slowed alike. The fastest ratio of reading to bound decides.
function slowReading(fn, first) {
  if (first <= BOUND.ms) return null;
  let best = { ms: first, bound: BOUND.ms };
  for (let round = 0; round < 3; round++) {
    const b = freshBound(FLOOR_MS, K);
    const { ms } = leastOurs(fn, { attempts: 1 });
    if (ms <= b.ms) return null;
    if (ms / b.ms < best.ms / best.bound) best = { ms, bound: b.ms };
  }
  return best;
}
const MB = 1_000_000;
{
  const U = "https://a.example/", noThrow = (fn) => (t) => { try { fn(t); } catch { /* a refusal is an answer */ } };
  // [reader, the most text it is given]
  const READERS = {
    parseSitemap: [parseSitemap, MB], sitemapBlocks: [(t) => { for (const b of sitemapBlocks(t)) sitemapTexts(b, "loc"); }, MB],
    sitemapDeclarations: [sitemapDeclarations, MB / 2], parseRobots: [parseRobots, MB / 2], extractLinks: [(t) => extractLinks(t, U), MB],
    withoutTags: [withoutTags, MB], withoutElements: [(t) => withoutElements(t, ["script", "style"]), MB], withoutNestedTags: [withoutNestedTags, MB],
    textFromHtml: [textFromHtml, MB], cleanSnippet: [cleanSnippet, MB / 4], parseDataSetIndex: [parseDataSetIndex, MB / 2],
    sanitizeReportProse: [(t) => sanitizeReportProse(t, [{ url: U }]), MB / 4], stripInlineCites: [stripInlineCites, MB / 4], extractClaims: [extractClaims, MB / 4], cleanSourceTitle: [cleanSourceTitle, MB / 10],
    priceToMicroUsd: [priceToMicroUsd, MB], sellerKeyParts: [(t) => sellerKeyParts(U + t), MB], normalizeSellerKey: [(t) => normalizeSellerKey(U + t), MB / 2],
    freeBodyByStructure: [(t) => freeBodyByStructure(JSON.stringify({ state: t, message: t })), MB / 4],
    isPaymentVerdictReason: [isPaymentVerdictReason, MB], refusalReason: [(t) => refusalReason(t, 400), MB], upstreamRefusalText: [upstreamRefusalText, MB / 4],
    pageTech: [(t) => tech.detectTech({}, t), 2 * MB], pageIcons: [(t) => enrich.pickIcon(enrich.parseDeclaredIcons(t, U)), MB], scanSolidity: [solidity.scanSolidity, 512 * 1024],
    scrubSql: [scrubSql, 95_000], cappedSql: [cappedSql, SQL_MAX_CHARS], normDomain: [noThrow((t) => normDomain({ domain: t })), 95_000],
    // policy-finder's page reads: a page up to its 3 MB cap, a link up to 2 KB.
    policyLinks: [(t) => policyLinks(t, U), 3 * MB], policyFaq: [policyFaq, 3 * MB], policyDates: [policyDates, 3 * MB], policyPageKey: [(t) => policyPageKey(U + t), 2048],
  };
  // [before, repeated, after]
  const SHAPES = [
    ...["a", "1", "0", " ", "\n", ".", "/", "-", "#", "=", "<", ">", "\"", "[", "(", "{", "&", ",", ";", "`", "*", "\\", "$1 "].flatMap((u) => [["", u, ""], ["", u, " x"]]),
    ...["<a ", "<a href=\"", "<a href='x' ", "<link ", "<link rel=icon sizes=\"1", "<meta ", "<meta name=\"generator\" ", "<title>", "<script", "<script>", "<style>", "<!--", "<usage>", "</", "<a<", "id=\"app\"", "<url>", "<loc>", "<base ",
      "[a](", "![a](", "](", "][", "[[", "https://a.a/ ", "a@a.", "over the ", "balance ", "nonce ", "x-a-", "//", "/*", ".call{", "COPY ", "SET ", "ALTER TABLE ", "; ", "To learn more", "User-agent: *\n", "Disallow: /*a\n", "Sitemap: "].map((u) => ["", u, ""]),
    ["<urlset><url><loc>", " ", "<</url></urlset>"], ["", "application/ld+json", ""], ["<a href=\"/p\">", "<a ", ""],
    // Many anchors sharing one ">": each anchor's tag ends at the next "<".
    ["", "<a\thref\t\t\t=\t\t\t ".repeat(132) + ">", ""], ["<link rel=icon href=/a sizes=\"", "1", "\">"], ["Sitemap:", "\n", ""], ["a.example", "/", "\nx"], ["SELECT 1;", " ", "x"],
    // An anchor whose text (or tag) is a run of "<" with no ">": each window's
    // tag strip fails every start at the next "<".
    ["", "<a href=x>" + "<".repeat(600), "</a>"], ["", "<a href=x" + "<".repeat(600), "></a>"],
    // Meta tags that never close and never name content=.
    ["", "<meta og:updated_time ", ""], ["", "<meta article:published_time ", ""],
    // FAQPage blocks whose question and answer are long runs of "<".
    ["", `<script type="application/ld+json">${JSON.stringify({ "@type": "FAQPage", mainEntity: [{ "@type": "Question", name: "<".repeat(95_000), acceptedAnswer: { text: "<".repeat(95_000) } }] })}</script>`, ""],
  ];
  const slow = [];
  let worst = { ms: 0, label: "" };
  for (const [name, [read, cap]] of Object.entries(READERS)) {
    for (const [lead, unit, tail] of SHAPES) {
      const text = lead + unit.repeat(Math.floor((cap - lead.length - tail.length) / unit.length)) + tail;
      const { ms } = leastOurs(() => read(text), { enough: BOUND.ms, giveUp: BOUND.ms * 6 });
      const label = `${name} on ${JSON.stringify(lead + unit)} x ${Math.round(cap / 1000)} KB: ${Math.round(ms)} ms`;
      if (ms > worst.ms) worst = { ms, label };
      const over = slowReading(() => read(text), ms);
      if (over) { slow.push(`${label}; ${Math.round(over.ms)} ms against a bound of ${over.bound} ms beside a fresh baseline`); break; }
    }
  }
  for (const s of slow) console.error(`  slow: ${s}`);
  ok(slow.length === 0, `${Object.keys(READERS).length} readers take ${SHAPES.length} shapes of text at the most they are given inside ${BOUND.ms} ms (${OURS_READING}; longest: ${worst.label})`);
  const accepts = Array.from({ length: 60_000 }, (_, i) => ({ network: `n${i}` }));
  const { ms } = leastOurs(() => paymentFieldsFromAccepts(accepts), { enough: BOUND.ms });
  const overList = slowReading(() => paymentFieldsFromAccepts(accepts), ms);
  ok(!overList, `a payment list of 60,000 networks is read in ${Math.round(ms)} ms${overList ? ` (${Math.round(overList.ms)} ms against ${overList.bound} ms beside a fresh baseline)` : ""}`);

  // A seller writes every field of its documents: each in turn is a long text.
  const readings = sellerFieldReadings(), late = [];
  let runs = 0;
  for (const { label, run } of readings) {
    for (const unit of ["a", "1", " ", "\n", ".", "/", "-", "<a ", "[a](", "{a}", "$1 "]) {
      const text = unit.repeat(Math.floor(200_000 / unit.length)) + "!";
      const t = leastOurs(() => run(text), { enough: BOUND.ms, giveUp: BOUND.ms * 6 }).ms;
      runs++;
      const over = slowReading(() => run(text), t);
      if (over) { late.push(`${label} of ${JSON.stringify(unit)}: ${Math.round(over.ms)} ms against ${over.bound} ms beside a fresh baseline`); break; }
    }
  }
  for (const s of late) console.error(`  slow: ${s}`);
  ok(readings.length > 300 && late.length === 0, `${readings.length} readings of a seller's fields take 200 KB in any one of them inside ${BOUND.ms} ms (${runs} runs)`);
}

// --- 3. every pattern in src/ ---------------------------------------------------
{
  const accepted = JSON.parse(readFileSync(new URL("./lib/accepted-patterns.json", import.meta.url), "utf8"));
  const floorMs = Math.max(6, baselineMs() * 0.4); // the same work on a slower machine
  // A pattern found to outgrow its text is timed again, three times, each
  // against a floor from a baseline timed at that moment: where the clock is
  // thread CPU, a loaded host moves the thread to a slower core, so the
  // process's first baseline no longer says what this host's "slow" is. A
  // pattern that outgrows its text grows on every core; one the host slowed
  // reads under the floor beside the baseline it slowed alike.
  const confirmedGrowth = (source, flags) => {
    let g = growthOf(source, flags, { floorMs });
    for (let round = 0; g && round < 3; round++) g = growthOf(source, flags, { floorMs: Math.max(6, freshBound(0, 1).baselineMs * 0.4) });
    return g;
  };
  const listed = new Map(); // "file pattern" -> reason
  for (const [reason, files] of Object.entries(accepted)) for (const [file, patterns] of Object.entries(files)) for (const p of patterns) listed.set(`${file} ${p}`, reason);
  // Controls: the guard finds the shapes it is for, and passes their one-pass forms.
  // A control that outgrows its text is found in one of three rounds, each
  // against a floor timed at that moment (a loaded host can slow one round's
  // longer text alone); a one-pass form is found in none (confirmedGrowth).
  const foundOnce = (s, f) => Boolean(growthOf(s, f, { floorMs })) || [0, 1, 2].some(() => Boolean(growthOf(s, f, { floorMs: Math.max(6, freshBound(0, 1).baselineMs * 0.4) })));
  ok([["\\/+$", ""], ["<a\\s+[^>]*href=\"", "gi"], ["^\\s*sitemap\\s*:", "gim"], ["(\\d+)x(\\d+)", "i"], ["\\[([^\\]]+)\\]\\(x\\)", "g"]].every(([s, f]) => foundOnce(s, f)), "control: patterns that outgrow their text are found");
  ok([["(?<!\\/)\\/+$", ""], ["^[ \\t]*sitemap[ \\t]*:", "gim"], ["<loc>([^<]*)<\\/loc>", "gi"], ["(?<!\\d)(\\d+)x(\\d+)", "i"]].every(([s, f]) => !confirmedGrowth(s, f)), "control: the one-pass forms are not");
  const read = regexLiterals("const a = b / c / d; /* /x+/ */ f(/a[/]b+/gi); if (x) /c+/.test(`/d+/ ${/e+/}`); return /g+/u; // /h+/").map((r) => `/${r.source}/${r.flags}`);
  ok(same(read, ["/a[/]b+/gi", "/c+/", "/e+/", "/g+/u"]), "control: literals are told from divisions, strings and comments");

  const root = new URL("..", import.meta.url);
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "src"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => /\.(?:js|mjs|cjs)$/.test(f));
  const grown = new Map(), found = new Set(), slow = [];
  let patterns = 0;
  for (const file of files) {
    let text; try { text = readFileSync(new URL(file, root), "utf8"); } catch { continue; } // deleted in the working tree
    for (const { source, flags, line } of regexLiterals(text)) {
      patterns++;
      const p = `/${source}/${flags}`;
      if (listed.has(`${file} ${p}`)) { found.add(`${file} ${p}`); continue; }
      if (!grown.has(p)) grown.set(p, confirmedGrowth(source, flags));
      const g = grown.get(p);
      if (g) slow.push(`${file}:${line} ${p.slice(0, 120)} on ${JSON.stringify(g.lead + g.unit)} repeated, then ${JSON.stringify(g.tail)}`);
    }
  }
  for (const s of slow) console.error(`  outgrows its text: ${s}`);
  ok(patterns > 4000 && slow.length === 0, `${patterns} patterns in ${files.length} modules read their text in one pass or are listed with the reason it is short (${listed.size})`);
  const stale = [...listed.keys()].filter((k) => !found.has(k));
  for (const s of stale) console.error(`  no longer in the file: ${s}`);
  ok(stale.length === 0, "every listed pattern is still in its file");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
