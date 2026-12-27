// Rendered prose keeps three copy rules a reader sees on every page:
//
//   1. A spaced hyphen is never used as a dash (" - " between words). A
//      sentence takes a colon, a comma or a second sentence instead.
//   2. "&" is spelled "and" in labels and prose. Names that carry "&" as
//      part of the name (NAMED_AMPERSANDS) are the one exception.
//   3. A route path (/api/..., /v1/..., /mcp, /.well-known/...) or a setting
//      name (UPPER_SNAKE) in prose is set as code, so a reader can tell the
//      literal from the sentence around it.
//
// It boots FREE_MODE on port 0, reads the pages below and every wiki page
// under /docs/<page>, and reads each page's text with code, pre, kbd, samp,
// script, style and the shared site chrome (header, nav, footer) left out:
// the chrome is checked where it is written, and code is where literals go.
// The markdown sources (wiki/*.md, docs/*.md) get rule 1 and 2 as written,
// outside fences and inline code. proseHtml (src/prose-html.js), the helper
// that sets literals as code in escaped prose, is checked offline first.
//
//   node scripts/test-rendered-copy.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { stripElements, decodeEntities } from "./lib/html-text.js";
import { proseHtml } from "../src/prose-html.js";
import { oursMs, OURS_READING } from "./lib/ours-clock.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// Names written with "&" as part of the name: a firm, a published SEC
// industry title, an organization. Matched as whole phrases.
const NAMED_AMPERSANDS = [/\bDodge & Cox\b/g, /\bMissing & Exploited\b/g, /\bAT&T\b/g, /\bS&P\b/g, /\bQ&A\b/g, /\bR&D\b/g, /\bM&A\b/g];

// Pages this guard reads. The home page, the marketplace and chain pages,
// /revenue, /decide and the report storefront are written in modules whose
// layout and copy are checked by their own suites, so they are not listed.
const PAGES = [
  "/101", "/accessibility", "/blog", "/company", "/contribute", "/crawler", "/docs", "/docs/adapters", "/docs/webhooks",
  "/faq", "/glossary", "/how-to-pay", "/integrations", "/learn", "/learn/x402", "/learn/mpp", "/leaderboard",
  "/markets", "/ai-chat", "/images-and-video", "/monitors", "/playground", "/pricing", "/proof", "/quickstart", "/refunds", "/security", "/listed", "/sell",
  "/skills", "/speech", "/start", "/status", "/tollbooth", "/tools", "/transparency", "/trust", "/weather",
  "/what-is-mpp", "/what-is-x402", "/workflows", "/changelog", "/changelog/archive",
];
// Pages read for rules 1 and 2 only: their prose quotes setting names and
// routes in places a code style would not help (a legal text, a data table).
const RULE3_EXEMPT = new Set(["/terms", "/privacy", "/dpa"]);

// Lines a page keeps for a reason of its own, by page.
const EXCEPT = {
  // The data processing addendum's date line is pinned with its text (scripts/test-legal-dates.js).
  "/dpa": [/^dash: Agent402 - last updated \d{4}-\d{2}-\d{2}\.$/],
};

const DASH = /[^\s|>(] - [^\s|]/;
const AMP = /\s&\s/;
const IDENT = /(?:^|[\s(])(\/(?:api|v1|mcp|\.well-known)(?![\w-])[\w/.{}-]*|[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])(?=$|[\s),.;:!?])/;

function proseLines(html, { links = true } = {}) {
  let s = html.replace(/<head\b[\s\S]*?<\/head\s*>/i, "");
  s = stripElements(s, ["script", "style", "title", "textarea", "svg", "noscript", "template"], "\n");
  s = s.replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ");
  s = stripElements(s, ["header", "nav", "footer"], "\n");
  s = stripElements(s, ["code", "pre", "kbd", "samp"], " CODE ");
  if (!links) s = stripElements(s, ["a"], " LINK ");
  s = s.replace(/<\/?(p|div|li|ul|ol|h[1-6]|tr|td|th|table|section|br|dd|dt|dl|summary|details|figcaption|blockquote|option|button|label|aside|main|article|span class="[^"]*sep[^"]*")\b[^>]*>/gi, "\n");
  s = s.replace(/<[^>]*>/g, "");
  return decodeEntities(s).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
}

// Rule 3 reads sentences (six words or more) with link text left out: a
// label, a table cell or a link is already set apart from the words around it.
const SENTENCE = (l) => l.split(" ").length >= 6;

function hits(lines, { rule3 = true, sentences = lines } = {}) {
  const out = [];
  for (const l of sentences) {
    const m = rule3 && SENTENCE(l) && l.match(IDENT);
    if (m) out.push(`not code (${m[1]}): ${l.slice(0, 140)}`);
  }
  for (const l of lines) {
    if (DASH.test(l)) out.push(`dash: ${l.slice(0, 140)}`);
    let amp = l; for (const re of NAMED_AMPERSANDS) amp = amp.replace(re, "");
    if (AMP.test(amp)) out.push(`ampersand: ${l.slice(0, 140)}`);
  }
  return out;
}

// --- proseHtml, offline ---
ok(proseHtml("Read GET /api/find first.") === "Read <code>GET /api/find</code> first.", "proseHtml sets a route with its method as code and leaves the full stop outside");
ok(proseHtml("Set PRICE_WEBHOOK_MAX_PER_PAYER, then restart.") === "Set <code>PRICE_WEBHOOK_MAX_PER_PAYER</code>, then restart.", "proseHtml sets a setting name as code");
ok(proseHtml("A <b> & /api/x?a=1&b=2.") === "A &lt;b&gt; &amp; <code>/api/x?a=1&amp;b=2</code>.", "proseHtml escapes first, then wraps the escaped path");
ok(proseHtml("Plain sentence, no literal. USDC on Base.") === "Plain sentence, no literal. USDC on Base.", "control: prose with no literal passes through escaped only");
ok(proseHtml("the /apis page and api/find") === "the /apis page and api/find", "control: a path that only starts like a route is left alone");
{
  const t0 = oursMs();
  proseHtml("/api/" + "a-".repeat(20000) + " " + "A_".repeat(20000) + "!");
  const held = oursMs() - t0;
  ok(held < 200, `proseHtml stays linear on a long hostile string (${held.toFixed(1)} ms, ${OURS_READING})`);
}

// --- the rule checks themselves ---
ok(hits(["Pay per call - no account."]).length === 1 && hits(["Pay per call: no account."]).length === 0, "the dash rule reads a spaced hyphen between words, and a colon passes");
ok(hits(["Crypto & DeFi"]).length === 1 && hits(["Dodge & Cox Stock Fund"]).length === 0, "the ampersand rule reads a bare &, and a named one passes");
ok(hits(["Call /api/find with a query first."]).length === 1 && hits(["Call CODE with a query first."]).length === 0 && hits(["Find (/api/find)"]).length === 0, "the code rule reads a bare route in a sentence, and one set as code or a short label passes");
ok(proseLines('<p>Read the <a href="/api/find">/api/find</a> answer for a task.</p>', { links: false })[0] === "Read the LINK answer for a task.", "the code rule leaves link text out");
ok(proseLines('<header><nav>x402 & MPP</nav></header><p>Read <code>/api/find</code> - now</p>').join("|") === "Read CODE - now", "the page text leaves the chrome and code out");
ok(hits(proseLines("<p>The protocol -\n  the draft</p>")).length === 1, "a dash that wraps across a source line is still read");

// --- markdown sources ---
{
  const found = [];
  for (const dir of ["wiki", "docs"]) {
    for (const f of readdirSync(join(ROOT, dir)).filter((n) => n.endsWith(".md"))) {
      let fence = false;
      const lines = readFileSync(join(ROOT, dir, f), "utf8").split("\n");
      lines.forEach((line, i) => {
        if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return; }
        if (fence) return;
        // A sentence wraps across source lines: read this line with the next one's start.
        const next = lines[i + 1] && lines[i + 1].trim() && !/^\s*([-*+] |\d+\. |\||#|```|~~~)/.test(lines[i + 1]) ? ` ${lines[i + 1].trim().split(" ").slice(0, 2).join(" ")}` : "";
        let t = line.trimEnd() + next.replace(/`[^`]*`/g, "CODE").replace(/<!--.*?-->/g, "").replace(/\]\([^)]*\)/g, "]");
        for (const re of NAMED_AMPERSANDS) t = t.replace(re, "");
        if (DASH.test(t)) found.push(`${dir}/${f}:${i + 1} dash`);
        if (AMP.test(t)) found.push(`${dir}/${f}:${i + 1} ampersand`);
      });
    }
  }
  ok(found.length === 0, `wiki and docs markdown: no spaced hyphen as a dash and no bare ampersand${found.length ? `: ${found.slice(0, 12).join("; ")}` : ""}`);
}

// --- rendered pages ---
const srv = await bootServer({
  stores: "rendered-copy",
  env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" },
});
try {
  const wiki = readdirSync(join(ROOT, "wiki")).filter((n) => n.endsWith(".md") && !n.startsWith("_")).map((n) => `/docs/${n.slice(0, -3)}`);
  let read = 0;
  for (const p of [...PAGES, ...RULE3_EXEMPT, ...wiki]) {
    const r = await fetch(srv.url + p, { redirect: "manual" });
    if (r.status !== 200) { // A wiki page whose feature is off on this boot (Lightning) is not served.
      if (wiki.includes(p) && (r.status === 404 || (r.status >= 300 && r.status < 400))) continue; ok(false, `${p} answers 200 (got ${r.status})`); continue; }
    read++;
    const html = await r.text();
    const h = hits(proseLines(html), { rule3: !RULE3_EXEMPT.has(p), sentences: proseLines(html, { links: false }) })
      .filter((x) => !(EXCEPT[p] || []).some((re) => re.test(x)));
    ok(h.length === 0, `${p}: no dash, bare ampersand or literal outside code${h.length ? `\n    ${h.slice(0, 6).join("\n    ")}` : ""}`);
  }
  ok(read >= PAGES.length + 40, `read ${read} pages (every listed page and the wiki)`);
} finally {
  await srv.stop();
}

console.log(`\ntest-rendered-copy: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
