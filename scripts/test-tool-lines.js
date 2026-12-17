#!/usr/bin/env node
// The one line a directory row shows for a tool (src/tool-lines.js, toolLine
// in src/pages.js): a whole sentence of at most TOOL_LINE_MAX_WORDS words,
// never a description cut at a length.
//
//   node scripts/test-tool-lines.js     (boots its own FREE_MODE server on port 0)
//
// Held here:
//   1. Every listed tool has a line within the budget that ends a sentence
//      and never ends in an ellipsis: its description's first sentence when
//      that is short, else its written line in TOOL_LINES. A tool with neither
//      fails by name, so a new tool with a long opening sentence gets a line.
//   2. Every written line is within the budget, belongs to a tool the catalog
//      lists with its switched families on, and is still needed: a tool whose
//      first sentence now fits shows that sentence, and its stale line is
//      removed.
//   3. Every category page shows exactly those lines, one per tool, and no
//      row ends in "..." or is over the budget; /markets cards show them too.
// Words are runs of non-space characters.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { stripTags, decodeEntities } from "./lib/html-text.js";
import { toolLine, firstSentence } from "../src/pages.js";
import { TOOL_LINES, TOOL_LINE_MAX_WORDS } from "../src/tool-lines.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const words = (s) => String(s || "").trim().split(/\s+/).filter(Boolean).length;
const ELLIPSIS = /(?:\.\.\.|…)\s*$/;
const wholeLine = (l) => words(l) > 0 && words(l) <= TOOL_LINE_MAX_WORDS && /[.!?]$/.test(l) && !ELLIPSIS.test(l);
const show = (list) => list.slice(0, 6).join("; ") + (list.length > 6 ? ` (+${list.length - 6} more)` : "");

// --- controls: the rule itself ------------------------------------------------
ok(TOOL_LINE_MAX_WORDS >= 10 && TOOL_LINE_MAX_WORDS <= 16, `the budget is a directory line (${TOOL_LINE_MAX_WORDS} words)`);
ok(wholeLine("Resolve an ENS name to its Ethereum address.") && !wholeLine("titles, publishing org, formats, and direct...") && !wholeLine("Read a page…") && !wholeLine("No end mark") && !wholeLine(Array(TOOL_LINE_MAX_WORDS + 1).fill("word").join(" ") + "."),
  "control: a short sentence passes; an ellipsis, a missing end mark and a line over the budget fail");
ok(toolLine({ slug: "no-such-tool", description: "Short and whole. A second sentence that is not shown." }) === "Short and whole.", "a short first sentence is the line, whole");
{
  const long = `${Array(TOOL_LINE_MAX_WORDS + 6).fill("word").join(" ")}.`;
  ok(toolLine({ slug: "no-such-tool", description: long }) === long, "a tool with a long first sentence and no written line shows the sentence whole, never a cut");
  const [slug, line] = Object.entries(TOOL_LINES)[0];
  ok(toolLine({ slug, description: long }) === line, "a written line replaces a long first sentence");
}

// --- the written lines ---------------------------------------------------------
{
  const entries = Object.entries(TOOL_LINES);
  const notWhole = entries.filter(([, l]) => !wholeLine(l)).map(([s, l]) => `${s} (${words(l)} words)`);
  ok(entries.length > 100 && notWhole.length === 0, `each of the ${entries.length} written lines is a sentence of at most ${TOOL_LINE_MAX_WORDS} words with no ellipsis${notWhole.length ? `: ${show(notWhole)}` : ""}`);
  const typed = entries.filter(([, l]) => /\$(?!1 peg)\d|\b\d{3,}\+? tools\b|—/.test(l)).map(([s]) => s);
  ok(typed.length === 0, `no written line types a price (the $1 peg is not one), a catalog count or an em dash${typed.length ? `: ${show(typed)}` : ""}`);
}

// --- the catalog and the pages -------------------------------------------------
// The switched tool families are listed (the stock adapter by a placeholder key
// that is never sent: nothing here calls a tool; the form inbox by its switch,
// a placeholder key and credits on sale), so a line for one is checked.
const srv = await bootServer({ stores: "tool-lines", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", KALSHI_TOOLS: "on", RUGCHECK_TOOLS: "on", CONTRACTOR_REPORT: "on", FORM_INBOX: "on", FORM_INBOX_KEY: "5e".repeat(32), CREDITS_SALES: "on", COINGECKO_API_KEY: "listing-only-not-a-key", STOCK_DATA_PROVIDER: "databento", DATABENTO_API_KEY: "listing-only-not-a-key", X402_UPTO_NETWORKS: "eip155:8453" } });
try {
  const tools = (await (await fetch(`${srv.url}/api/pricing`)).json()).endpoints || [];
  ok(tools.length >= 400, `the catalog is read (${tools.length} tools)`);
  const bySlug = new Map(tools.map((t) => [t.slug, t]));
  const without = tools.filter((t) => !wholeLine(toolLine(t))).map((t) => `${t.slug} (${words(toolLine(t))} words)`);
  ok(without.length === 0, `every listed tool has a line of at most ${TOOL_LINE_MAX_WORDS} words: a short first sentence or a written line${without.length ? `; write one in src/tool-lines.js for: ${show(without)}` : ""}`);
  const unknown = Object.keys(TOOL_LINES).filter((s) => !bySlug.has(s));
  ok(unknown.length === 0, `every written line names a listed tool${unknown.length ? `; remove or rename: ${show(unknown)}` : ""}`);
  const stale = Object.keys(TOOL_LINES).filter((s) => bySlug.has(s) && words(firstSentence(bySlug.get(s).description)) <= TOOL_LINE_MAX_WORDS);
  ok(stale.length === 0, `no written line shadows a first sentence that fits${stale.length ? `; remove: ${show(stale)}` : ""}`);
  const written = tools.filter((t) => Object.hasOwn(TOOL_LINES, t.slug)).length;
  console.log(`# ${written} of ${tools.length} listed tools show a written line; ${tools.length - written} show their first sentence`);

  const map = await (await fetch(`${srv.url}/sitemap.xml`)).text();
  const cats = [...new Set([...map.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname))].filter((p) => p.startsWith("/tools/category/"));
  ok(cats.length >= 10, `the category pages are read from the sitemap (${cats.length})`);
  let rows = 0;
  const bad = [], drift = [];
  for (const p of cats) {
    const html = await (await fetch(srv.url + p)).text();
    // One card per tool: the name links the tool page, the line is the card's paragraph.
    for (const m of html.matchAll(/<h3[^>]*><a href="\/tools\/([a-z0-9-]+)"[^>]*>[\s\S]*?<\/a><\/h3>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/g)) {
      rows++;
      const line = decodeEntities(stripTags(m[2])).replace(/\s+/g, " ").trim();
      if (!wholeLine(line)) bad.push(`${p} ${m[1]} (${words(line)} words)`);
      const tool = bySlug.get(m[1]);
      if (tool && line !== toolLine(tool).replace(/\s+/g, " ").trim()) drift.push(`${p} ${m[1]}`);
    }
  }
  ok(rows >= tools.length * 0.9, `the category pages carry a row for the catalog's tools (${rows} rows, ${tools.length} tools)`);
  ok(bad.length === 0, `no category row ends in "..." or runs past ${TOOL_LINE_MAX_WORDS} words${bad.length ? `: ${show(bad)}` : ""}`);
  ok(drift.length === 0, `every category row is the tool's line${drift.length ? `: ${show(drift)}` : ""}`);

  const markets = await (await fetch(`${srv.url}/markets`)).text();
  const blurbs = [...markets.matchAll(/<a class="mk-card(?: [^"]*)?"[\s\S]*?<p>([\s\S]*?)<\/p>/g)].map((m) => decodeEntities(stripTags(m[1])).replace(/\s+/g, " ").trim());
  const badBlurbs = blurbs.filter((b) => !wholeLine(b));
  ok(blurbs.length > 5 && badBlurbs.length === 0, `/markets cards show the same lines (${blurbs.length} cards)${badBlurbs.length ? `: ${show(badBlurbs)}` : ""}`);
} finally {
  await srv.stop();
}
console.log(`\ntest-tool-lines: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
