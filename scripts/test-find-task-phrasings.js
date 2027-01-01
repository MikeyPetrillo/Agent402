// Plain task wordings a first-time agent types for the tools agents buy most,
// each expecting the tool that does the task among /api/find's first three rows.
// The wordings do not repeat the tool's slug: they are how the task is said
// before the catalog's names are known ("convert a web page to clean text" for
// the page reader). A case marked `served` must also read as an answer (no
// weak rows, no miss hint). A wording that fails here is fixed where search
// reads a task (src/phrase-aliases.js, src/find-synonyms.js, src/find.js),
// never by a rule for one exact query. The controls at the end hold the
// neighbors: a task that only shares words with one of these stays with its
// own tool, and a task the catalog does not do stays a miss.
//
//   node scripts/test-find-task-phrasings.js
//
// A booted free-mode server with the real catalog (port 0, its own stores, no
// network read: /api/find ranks from the catalog in memory).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// [task, [slugs that do it], { served }]
const CASES = [
  ["convert a web page to clean text", ["extract"], { served: true }],
  ["turn this article link into readable text", ["extract"]],
  ["get the main content of a blog post without the menus and ads", ["extract"]],
  ["scrape a website and give me the text", ["extract"], { served: true }],
  ["read a news story from its link as plain text", ["extract"]],
  ["grab the readable article from a link", ["extract"]],
  ["load a page that needs javascript and return its content", ["render"]],
  ["read a single page app that only shows content after scripts run", ["render"]],
  ["take a picture of how a website looks", ["screenshot"]],
  ["capture an image of a web page", ["screenshot"]],
  ["turn a pdf link into markdown", ["pdf-to-markdown"], { served: true }],
  ["read a pdf document from a link so my model can use it", ["pdf-to-markdown", "pdf"]],
  ["get the words out of a pdf file", ["pdf", "pdf-to-markdown"]],
  ["look something up on the internet", ["search"]],
  ["find recent pages about a topic online", ["search"]],
  ["what are today's headlines about the election", ["search-news"]],
  ["give me a short version of this long article", ["summarize"]],
  ["shorten a long report into key points", ["summarize", "pdf-summarize"]],
  ["check a spreadsheet export for broken rows", ["csv-lint"]],
  ["turn comma separated rows into a list of objects", ["csv-to-json"]],
  ["column totals and averages for a table of numbers", ["csv-aggregate"]],
  ["will it rain tomorrow in Chicago", ["weather-daily", "weather-forecast", "weather-hourly"], { served: true }],
  ["temperature outside right now in Paris", ["weather-current"]],
  ["company latest annual filing facts", ["edgar-company-facts", "company-financials", "edgar-filings"], { served: true }],
  ["revenue and net income of a public company from its reports", ["company-financials", "edgar-company-facts"]],
  ["most recent 10-K for a ticker", ["edgar-filings"]],
  ["unemployment rate history as a data series", ["us-macro-series"]],
  ["inflation number for the US this year", ["cpi-yoy"]],
  ["turn a voice recording into written words", ["transcribe", "transcribe-pro"]],
  ["write down what is said in an mp3", ["transcribe", "transcribe-pro"]],
  ["read the words in a scanned picture", ["image-ocr"]],
  ["pull the writing out of a photo of a receipt", ["image-ocr"]],
  ["change html into markdown", ["html-to-markdown"]],
  ["remove the tags from an html snippet and keep the words", ["html-strip"]],
  ["is this json well formed", ["json-lint", "json-format", "json-validate"]],
  ["fix broken json from a model reply", ["json-repair"]],
  ["pick one value out of a nested json document", ["json-query", "json-pointer"]],
  ["what are the mail servers for a domain", ["dns", "dns-lookup"]],
  ["who registered this domain and when does it expire", ["whois"]],
  ["is this email address real", ["email-validate"]],
  ["how many euros is 100 dollars", ["fx-rate"]],
  ["what is bitcoin worth right now", ["crypto-price"]],
  ["make a scannable square code for a link", ["qr"]],
  ["sha256 fingerprint of a string", ["hash"]],
  ["read some text out loud as an audio file", ["tts", "tts-lite", "tts-hd"]],
  ["how many tokens is this prompt", ["token-count"]],
  ["what time is it in Tokyo", ["time"]],
  ["is my website up", ["http-check"]],
  ["when does the ssl certificate of a site expire", ["tls-cert"]],
  ["list all the links on a site", ["site-map", "sitemap", "html-links"]],
  ["hide phone numbers and emails in a text", ["redact"]],
  ["miles to kilometers", ["unit-convert"]],
  ["yaml config as json", ["yaml-to-json"]],
];
// Both halves of the task come back: the structure check and the column statistics.
const BOTH = [
  ["validate and summarize a CSV", ["csv-lint", "csv-aggregate"]],
];
// Neighbors: [task, the slug that stays first].
const FIRST = [
  ["fetch a web page and summarize it", "summarize"],
  ["web page text change", "page-change"],
  ["convert page text to speech", "tts"],
  ["validate a csv against an import schema", "csv-schema-map"],
  ["shorten a link", null],
];
// What /api/route leads this host's rows with: the first five were another
// tool's before the two searches shared their reading, the rest are controls.
const ROUTED = [
  ["convert 100 USD to EUR", "fx-rate"],
  ["convert dollars to euros", "fx-rate"],
  ["usd to gbp rate", "fx-rate"],
  ["rupees to pesos", "fx-rate"],
  ["pounds to kilograms", "unit-convert"],
  ["convert mp3 to wav", "audio-convert"],
  ["yaml config as json", "yaml-to-json"],
  ["who registered this domain and when does it expire", "whois"],
  // No row shares a word with these two: the tool /api/find leads with is the answer.
  ["screnshot a webpage", "screenshot"],
  ["vulnerabilities for log4j", "cve-lookup"],
];
// Tasks the catalog does not do: still a miss.
const MISSES = ["order me a pizza", "book a flight to Tokyo tomorrow", "send a text message to my phone"];

ok(CASES.length + BOTH.length >= 30, `at least 30 task wordings (${CASES.length + BOTH.length})`);
const seen = new Set();
for (const [q] of [...CASES, ...BOTH]) { ok(!seen.has(q), `"${q}" is listed once`); seen.add(q); }

const srv = await bootServer({
  stores: "find-task-phrasings",
  env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", X402_SYNC_ON_START: "false" },
});
try {
  const find = async (q) => (await fetch(`${srv.url}/api/find?q=${encodeURIComponent(q)}`)).json();
  const isMiss = (j) => !j.results?.length || j.weakMatches === true || j.rarestTermCovered === false || j.results[0]?.weak === true;
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const live = new Set((pricing.endpoints || []).map((e) => e.slug));
  // A wording counts for the tools this boot lists: one that is switched off
  // without its key is left out of the expected set, and a case with no
  // listed tool is skipped by name.
  const listed = (slugs) => slugs.filter((s) => live.has(s));

  for (const [q, slugs, opts] of CASES) {
    const want = listed(slugs);
    if (!want.length) { console.log(`skip - "${q}": ${slugs.join(", ")} not listed on this boot`); continue; }
    const j = await find(q);
    const top = (j.results || []).slice(0, 3).map((r) => r.slug);
    ok(top.some((s) => want.includes(s)), `"${q}" finds ${want.join(" or ")} in the first three (got ${top.join(", ") || "none"})`);
    if (opts?.served) ok(!isMiss(j), `"${q}" reads as an answer, not a miss`);
  }
  for (const [q, slugs] of BOTH) {
    const j = await find(q);
    const top = (j.results || []).slice(0, 3).map((r) => r.slug);
    ok(listed(slugs).every((s) => top.includes(s)), `"${q}" finds ${slugs.join(" and ")} in the first three (got ${top.join(", ") || "none"})`);
    ok(!isMiss(j), `"${q}" reads as an answer, not a miss`);
  }
  for (const [q, slug] of FIRST) {
    const j = await find(q);
    const first = j.results?.[0]?.slug;
    if (slug === null) ok(first !== "summarize", `"${q}" is not the summarizer's (got ${first || "none"})`);
    else if (live.has(slug)) ok(first === slug, `"${q}" stays with ${slug} (got ${first || "none"})`);
  }
  // /api/route reads a task as /api/find does: this host's first row there is
  // one /api/find ranks near the task, and never another job that shares a
  // word with it ("convert" led every conversion with a media converter).
  const routed = async (q) => ((await (await fetch(`${srv.url}/api/route?q=${encodeURIComponent(q)}&include=local`)).json()).results || []).map((r) => r.slug);
  for (const [q, want] of ROUTED) {
    const got = await routed(q);
    ok(got[0] === want, `/api/route "${q}" leads with ${want} (got ${got.slice(0, 3).join(", ") || "none"})`);
  }
  for (const q of MISSES) ok(isMiss(await find(q)), `"${q}" is still a miss`);
} finally {
  await srv.stop();
}
// A server that cannot run the tool (here no Chromium, as on a host that never
// installed it): both searches still name it, and both mark it unavailable.
{
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const empty = mkdtempSync(join(tmpdir(), "no-browsers-"));
  const bare = await bootServer({
    stores: "find-task-phrasings-bare",
    env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", X402_SYNC_ON_START: "false", PLAYWRIGHT_BROWSERS_PATH: empty, RENDER_WORKER_URL: "", RENDER_WORKER_TOKEN: "" },
  });
  try {
    for (const q of ["screnshot a webpage", "screenshot of a web page"]) for (const path of ["find", "route"]) {
      const r = (await (await fetch(`${bare.url}/api/${path}?q=${encodeURIComponent(q)}`)).json()).results?.[0];
      ok(r?.slug === "screenshot" && r.available === false, `with no browser installed, /api/${path} "${q}" names screenshot and marks it unavailable (got ${r?.slug || "none"}, ${r?.available})`);
    }
    const plain = (await (await fetch(`${bare.url}/api/route?q=pounds%20to%20kilograms`)).json()).results?.[0]; // plain arithmetic: no program or package a host can lack
    ok(plain?.slug === "unit-convert" && !("available" in plain), `CONTROL a tool this server can run carries no such mark (got ${plain?.slug || "none"}, ${plain?.available})`);
  } finally { await bare.stop(); rmSync(empty, { recursive: true, force: true }); }
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
