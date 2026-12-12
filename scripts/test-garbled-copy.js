// Public text carries no doubled word and no sentence said twice in one
// paragraph.
//
// Why: review rounds kept finding the same slips in shipped copy: a sentence
// stated twice in one paragraph, a word typed twice across an edit seam, a
// clause repeated after a rewrite. Each was fixed by hand and the next batch
// shipped another. Grammar is a reviewer's job; these two shapes are not, they
// are mechanical:
//   1. a doubled common word ("the the", "is is") in any source or markdown
//      file a reader can see (page modules, tool descriptions, docs, wiki,
//      package READMEs, comments included: they are public too);
//   2. the same sentence (30+ characters) twice in one markdown paragraph.
// A value followed by the same word ("=on on this server") is not a doubled
// word and passes.
//
//   node scripts/test-garbled-copy.js
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const WORDS = "the|a|an|and|or|to|of|in|on|is|for|it|that|with|by|as|at|be|this|from|not|are|its|can|you|your|we|our|was|has|have|if|when|then|than|which|who|will|no|but|so|do|does";
// Same case only: "with WITH" names a keyword and passes. A word right after "="
// is a value ("=on on this server").
const DOUBLED = new RegExp(String.raw`(?<![\w$.=-])(${WORDS})\s+\1(?![\w$-])`, "g");
export const doubledWords = (line) => [...line.matchAll(DOUBLED)].map((m) => m[0]);

export function repeatedSentences(markdown) {
  const out = [];
  const text = markdown.replace(/```[\s\S]*?```/g, "");
  for (const para of text.split(/\n\s*\n/)) {
    if (/^\s*(?:\||#|- |\* |\d+\.)/.test(para)) continue; // tables, headings and lists repeat on purpose
    const seen = new Set();
    for (const s of para.replace(/\s+/g, " ").split(/(?<=[.!?])\s+(?=[A-Z])/).map((x) => x.trim()).filter((x) => x.length >= 30)) {
      if (seen.has(s)) out.push(s);
      seen.add(s);
    }
  }
  return out;
}

// ---- controls ------------------------------------------------------------------
{
  ok(doubledWords("Pay with the the card you saved.").length === 1, "control: a planted doubled word is caught");
  ok(doubledWords("a refund is\n").length === 0 && doubledWords("whichever origins it registers").length === 0, "control: ordinary text passes");
  ok(doubledWords("set ${LINK_ENV_ON}=on on this MCP server").length === 0, "control: a value followed by the same word passes");
  ok(doubledWords("A query opening with WITH, then").length === 0, "control: a keyword in capitals beside the same word passes");
  ok(repeatedSentences("Global Privacy Control loads nothing on any page. It also hides the strip. Global Privacy Control loads nothing on any page.\n").length === 1, "control: a sentence said twice in one paragraph is caught");
  ok(repeatedSentences("Global Privacy Control loads nothing on any page.\n\nGlobal Privacy Control loads nothing on any page.\n").length === 0, "control: the same sentence in two paragraphs passes (a shared sentence may recur)");
  ok(repeatedSentences("| a long table cell that repeats itself. | a long table cell that repeats itself. |\n").length === 0, "control: a table passes");
}

// ---- the tracked files a reader sees --------------------------------------------
const SCAN = /^(?:src|docs|wiki|mcp|tollbooth|client|adapters|openclaw|services|workers|facilitator)\/.*\.(?:m?js|md|html?)$|^(?:README|CHANGELOG|SECURITY|CONTRIBUTING)\.md$/;
const SKIP = /(?:^|\/)(?:node_modules|dist|vendor|generated)\/|(?:^|\/)test[^/]*\.m?js$|\.test\.m?js$/;
const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => SCAN.test(f) && !SKIP.test(f));
ok(files.length > 500, `scanned ${files.length} tracked files`);
let doubled = 0, repeated = 0;
for (const f of files) {
  let text;
  try { text = readFileSync(join(ROOT, f), "utf8"); } catch { continue; }
  for (const [i, line] of text.split("\n").entries()) {
    for (const d of doubledWords(line)) { doubled++; ok(false, `${f}:${i + 1} doubles a word: "${d}"`); }
  }
  if (f.endsWith(".md")) for (const s of repeatedSentences(text)) { repeated++; ok(false, `${f} says one sentence twice in a paragraph: "${s.slice(0, 90)}"`); }
}
ok(doubled === 0, "no doubled word in public text");
ok(repeated === 0, "no sentence said twice in one markdown paragraph");

console.log(`\n${fail ? "FAIL" : "PASS"} - ${pass} passed, ${fail} failed (garbled copy)`);
process.exit(fail ? 1 : 0);
