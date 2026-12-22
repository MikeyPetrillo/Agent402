// catalog.search's row text (src/search-summary.js): a description shortened
// to a whole sentence or whole words, never cut mid-word, and `covers` for a
// multi-check tool or a skill pack. Offline, then one booted search.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { searchSummary, searchCovers, SEARCH_SUMMARY_MAX } from "../src/search-summary.js";
import { LAUNCH_CHECK_COVERS } from "../src/tools/launch-check-kit.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
// A summary ends cleanly: it is a prefix of the text, and the text goes on
// with a space or a sentence's punctuation where the summary stops.
const endsClean = (summary, text) => {
  if (summary === text) return true;
  const base = summary.endsWith("…") ? summary.slice(0, -1) : summary;
  return text.startsWith(base) && /^[\s,;:(.-]/.test(text.slice(base.length));
};
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// Short text is whole.
ok(searchSummary("Hash a string.") === "Hash a string.", "a short description is kept whole");
ok(searchSummary(null) === "" && searchSummary(undefined) === "", "no description reads as empty");
// Long text ends at the last sentence inside the limit.
const two = `${"A first sentence that says what the tool does for the caller and ends here".padEnd(120, " x")}. Then a second one that runs well past the limit of the row and would be cut in the middle of a word.`;
const s1 = searchSummary(two);
ok(s1.endsWith(".") && s1.length <= SEARCH_SUMMARY_MAX && !s1.includes("Then"), `a long description ends at its last whole sentence (${s1.length} chars)`);
// A first sentence longer than the limit ends at a whole word with an ellipsis.
const one = "word ".repeat(80).trim();
const s2 = searchSummary(one);
ok(s2.endsWith("word…") && s2.length <= SEARCH_SUMMARY_MAX + 1, "one long sentence ends at a whole word with …");
// The case that was reported: launch-check's list was cut mid-word.
const lc = "Check a website before it goes live. One call reads the page, its https redirect and www address, certificate, robots.txt, sitemap, indexing rules, canonical link, title, description, phone layout, share card, icon, leftover test text, and SPF and DMARC mail records.";
const s3 = searchSummary(lc);
ok(endsClean(s3, lc) && s3.length <= SEARCH_SUMMARY_MAX + 1, `launch-check never ends mid-word (${s3})`);
// "robots.txt" is not a sentence end.
ok(!searchSummary(`${"x ".repeat(60)}robots.txt and more words here to go past the limit ${"y ".repeat(60)}`).endsWith("robots."), "a dot inside a word is not a sentence end");

// An abbreviation is not a sentence end (amortization's "vs.", unemployment's "U.S.", brotli's "e.g.").
for (const [abbr, rest] of [["vs.", "interest each month"], ["U.S.", "Bureau of Labor"], ["(e.g.", "large text)"], ["i.e.", "the default"], ["etc.", "and more"]]) {
  const t = `${"A long opening sentence about what this tool reads and returns for a caller, with the principal".padEnd(150, " x")} ${abbr} ${rest} ${"word ".repeat(40).trim()}.`;
  const out = searchSummary(t);
  ok(!out.endsWith(abbr) && endsClean(out, t), `"${abbr}" does not end the summary (${out.slice(-24)})`);
}
{
  const first = "Plain words that make a long enough first sentence for the row to keep it whole, with a few more words to pass the floor.";
  ok(searchSummary(`${first} Then the next one ${"goes on ".repeat(20)}.`) === first, "control: a real sentence end still ends it");
}

{
  const url = `Reads https://example.test/${"a".repeat(240)} and more`;
  const out = searchSummary(url);
  ok(out === "Reads…", `a long run with no space ends at the last space before it (${out.slice(0, 20)})`);
}

{
  const t = `${"word ".repeat(37)}tags, e.g. ${"x".repeat(220)} end.`;
  const out = searchSummary(t);
  ok(!/e\.g\.…$/.test(out) && out.endsWith("tags…"), `the word cut never ends on an abbreviation (${out.slice(-16)})`);
}

{
  const t = `${"word ".repeat(36)}tags, etc. e.g. ${"x".repeat(220)} end.`;
  const out = searchSummary(t);
  ok(out.endsWith("tags…"), `two abbreviations in a row are both dropped (${out.slice(-16)})`);
}

// covers: launch-check's ids are the ids the kit answers, in order.
const kit = readFileSync(join(ROOT, "src", "tools", "launch-check-kit.js"), "utf8");
const ids = [...kit.matchAll(/\b(?:add|text|record)\("([a-z0-9-]+)"/g)].map((m) => m[1]);
ok(ids.length >= 10 && JSON.stringify(ids) === JSON.stringify([...LAUNCH_CHECK_COVERS]), `LAUNCH_CHECK_COVERS matches the kit's checks (${ids.length})`);
ok(Object.isFrozen(LAUNCH_CHECK_COVERS), "the list is frozen");
const packs = new Map([["seo-audit", ["http-check", "meta"]]]);
ok(JSON.stringify(searchCovers({ slug: "skill-seo-audit", category: "skill-pack" }, packs)) === '["http-check","meta"]', "a skill pack covers its steps");
ok(searchCovers({ slug: "hash", category: "encoding" }, packs) === null && searchCovers(null, packs) === null, "control: a single tool has no covers");
ok(searchCovers({ slug: "skill-unknown", category: "skill-pack" }, packs) === null, "a pack with no known steps has no covers");

// Booted: catalog.search rows carry it.
const srv = await bootServer({
  stores: "search-summary",
  env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" },
});
try {
  const r = await fetch(`${srv.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.search", arguments: { query: "check my website before launch", limit: 10 } } }) });
  const t = await r.text();
  const line = t.split("\n").find((l) => l.startsWith("data:"));
  const body = JSON.parse(JSON.parse(line ? line.slice(5) : t).result.content[0].text);
  const row = body.results.find((x) => x.slug === "launch-check");
  ok(row && JSON.stringify(row.covers) === JSON.stringify([...LAUNCH_CHECK_COVERS]), "catalog.search lists launch-check's checks");
  ok(body.results.every((x) => x.description.length <= SEARCH_SUMMARY_MAX + 1), "every row's text fits the row");
  ok(body.results.every((x) => !x.description.endsWith("…") || / \S+…$/.test(x.description)), "a row cut at the limit ends after a whole word");
  const pack = body.results.find((x) => x.slug === "skill-launch-pack");
  ok(pack && Array.isArray(pack.covers) && pack.covers.includes("launch-check"), "the launch pack lists its steps");
  ok(body.results.filter((x) => !["launch-check"].includes(x.slug) && !x.slug.startsWith("skill-")).every((x) => !("covers" in x)), "control: other tools carry no covers");
} finally {
  await srv.close?.();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
