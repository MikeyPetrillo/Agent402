#!/usr/bin/env node
// An index found in a case-folded copy of a string is an index into the
// original only when the fold keeps its length. toLowerCase() does not:
// U+0130 lower-cases to two code units, so a pass that searched
// `s.toLowerCase()` and sliced `s` at what it found cut the wrong place (the
// off-site link pass erased a link's "</a>" for a seller name holding one).
// Every such search goes through lowerSameLength (src/text-fold.js).
//
//   1. The helper: for every code point its fold has the original's length,
//      U+0130 and U+212A (Kelvin) stay as they are, and every other string
//      folds exactly as toLowerCase() does (so a page without them reads as
//      before).
//   2. The passes: U+0130, U+212A, U+1E9E, ß, ligatures, combining marks,
//      astral characters and mixed-case markup before, inside and after a
//      link or tag leave every tag intact and read exactly what the same page
//      with a plain letter in their place reads (the off-site link pass, the
//      page head, h1Text, the markdown parser, the policy finder's link,
//      sitemap and FAQ reads, the site identity read, the filing excerpts).
//   3. The scan: src/, mcp/, client/, tollbooth/, adapters/ and openclaw/
//      (tests excluded) hold no index search on a folded copy whose original
//      is sliced: neither `x.toLowerCase().indexOf(` inline nor
//      `const v = o.toLowerCase()` (or toUpperCase, normalize, replace)
//      followed in the same function by `v.indexOf(` and `o.slice(`.
//      Controls: the old code of each fixed pass is found, the fixed code and
//      a fold that replaces its own original are not.
//
//   node scripts/test-case-fold-indexes.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { lowerSameLength } from "../src/text-fold.js";
import { markExternalLinks, markPageHead, h1Text } from "../src/ledger-chrome.js";
import { parseHtml } from "../src/page-markdown.js";
import { linksOf, sitemapEntries, faqLines } from "../src/tools/policy-finder-kit.js";
import { readSiteIdentity } from "../src/tools/official-site-page.js";
import { extractFilingExcerpts } from "../src/tools/dossier-kit.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// 1. The helper.
{
  let lengthKept = true, sameAsNative = true;
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    const f = lowerSameLength(`A${c}Z`);
    if (f.length !== c.length + 2) lengthKept = false;
    if (cp !== 0x130 && cp !== 0x212a && f !== `A${c}Z`.toLowerCase()) sameAsNative = false;
  }
  ok(lengthKept, "every code point folds to its own length");
  ok(sameAsNative, "every code point but U+0130 and U+212A folds as toLowerCase() does");
  ok(lowerSameLength("İ\u212aA") === "İ\u212aa", "U+0130 and U+212A stay as they are; ASCII letters fold beside them");
  ok("İ".toLowerCase().length === 2, "control: toLowerCase() lengthens U+0130 (the defect this guards)");
  ok(lowerSameLength(null) === "" && lowerSameLength(42) === "42", "a non-string reads as its text");
}

// 2. The passes. Each odd text is checked against the same page with a plain
// letter of the same length in its place, which the passes read as before.
const ODD = ["İ", "İİİİ", "\u212a", "ẞ", "ß", "ﬁﬂ", "e\u0301\u0301", "😀", "𐐀", "Σ", "ŉ"];
const plain = (t) => "q".repeat(t.length);
const BASE = "http://127.0.0.1:3000";
const LINK = (t) => `<main><p>${t}<a href="https://seller.example/x">Name ${t} here</a>${t} and <a href="/tools">ours</a> then <A HREF="https://Other.Example/Y">${t}b</A></p><section><h2>${t}After</h2></section></main>`;
for (const t of ODD) {
  const odd = markExternalLinks(LINK(t), BASE), even = markExternalLinks(LINK(plain(t)), BASE);
  ok(odd === even.split(plain(t)).join(t), `off-site links with ${JSON.stringify(t)} before, inside and after a link read as with a plain letter`);
}
{
  const out = markExternalLinks(LINK("İİİİ"), BASE);
  ok((out.match(/<\/a>/gi) || []).length === 3 && (out.match(/class="ml-out"/g) || []).length === 2 && /Name İİİİ here<span class="ml-out" aria-hidden="true">&#160;↗<\/span><\/a>/.test(out) && /<h2>İİİİAfter<\/h2>/.test(out), "U+0130 in a seller's name: every </a> kept, the arrow inside its own link, exactly the two off-site links marked");
}
const HEAD = (t) => `<nav class="ml-crumb" aria-label="Breadcrumb"><a href="/">Home ${t}</a></nav><div class="date">${t} 2026</div><H1 class="x">Title ${t}</H1><p>Lede ${t}</p><a href="https://x.org/">${t}</a>`;
for (const t of ["İİ", "\u212a", "ẞß"]) {
  const swap = (s) => (s == null ? s : s.split(plain(t)).join(t));
  ok(markPageHead(HEAD(t)) === swap(markPageHead(HEAD(plain(t)))), `the page head with ${JSON.stringify(t)} reads as with a plain letter`);
  ok(h1Text(`<p>${t}</p><h1>A ${t}</h1>`) === `A ${t}`, `h1Text with ${JSON.stringify(t)} before and inside the h1`);
  const md = JSON.stringify(parseHtml(`<p>${t}</p><script>x="${t}"</SCRIPT><p>after</p>`));
  ok(md === swap(JSON.stringify(parseHtml(`<p>${plain(t)}</p><script>x="${plain(t)}"</SCRIPT><p>after</p>`))), `the markdown parser ends a raw element at its own close with ${JSON.stringify(t)} before it`);
  const links = linksOf(`<p>${t}</p><a href="/a">${t} one</a><A href="/b">two</A>`, "https://a.b/");
  ok(JSON.stringify(links) === swap(JSON.stringify(linksOf(`<p>${plain(t)}</p><a href="/a">${plain(t)} one</a><A href="/b">two</A>`, "https://a.b/"))), `the policy finder's links with ${JSON.stringify(t)}`);
  ok(JSON.stringify(sitemapEntries(`<!-- ${t} --><loc>https://a.b/${t}</loc><LOC>https://a.b/c</LOC>`)) === swap(JSON.stringify(sitemapEntries(`<!-- ${plain(t)} --><loc>https://a.b/${plain(t)}</loc><LOC>https://a.b/c</LOC>`))), `sitemap entries with ${JSON.stringify(t)}`);
  const faq = (x) => `<p>${x}</p><script type="application/ld+json">{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Q ${x}","acceptedAnswer":{"text":"A"}}]}</script>`;
  ok(JSON.stringify(faqLines(faq(t))) === swap(JSON.stringify(faqLines(faq(plain(t))))) && faqLines(faq(t)).length === 1, `FAQ lines with ${JSON.stringify(t)}`);
  const site = (x) => `<title>${x} Shop</title><meta property="og:site_name" content="S"><script type="application/ld+json">{"@type":"Store","name":"N${x}"}</script>`;
  // Its `text` is the page's words folded for the location check (not an index read), so it is left out.
  const identity = (x) => { const { text: _words, ...rest } = readSiteIdentity(site(x)); return JSON.stringify(rest); };
  ok(identity(t) === swap(identity(plain(t))), `the site identity read with ${JSON.stringify(t)}`);
  const filing = (x) => `${x} intro. ${"filler ".repeat(40)}Risk factors include going concern doubt. ${x}`;
  ok(JSON.stringify(extractFilingExcerpts(filing(t))) === swap(JSON.stringify(extractFilingExcerpts(filing(plain(t))))), `filing excerpts with ${JSON.stringify(t)}`);
}

// 3. The scan.
const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const TREES = ["src", "mcp", "client", "tollbooth", "adapters", "openclaw"];
const SOURCE = /\.(?:m|c)?js$/;
const TEST_FILE = /(?:^|\/)(?:test[^/]*|[^/]*\.test\.[^/]+|[^/]*\.spec\.[^/]+)$|(?:^|\/)(?:test|tests|__tests__|fixtures)\//;
const FOLD = "toLowerCase|toUpperCase|toLocaleLowerCase|toLocaleUpperCase|normalize";
const INLINE = new RegExp(`\\.(?:${FOLD})\\([^()]*\\)\\.(?:indexOf|lastIndexOf|search)\\(`);
// `const v = o.fold(`, `String(o).fold(`, `o.slice(..).fold(` and a replace (a replace that changes length moves indexes too).
const BINDING = new RegExp(`(?:const|let|var)\\s+(\\w+)\\s*=\\s*(?:String\\(\\s*)?(\\w+)(?:\\.slice\\([^()]*\\))?(?:\\s*(?:\\?\\?|\\|\\|)\\s*["'\`]{2})?\\)?\\.(?:${FOLD}|replace|replaceAll)\\(`, "g");
// Reviewed bindings whose fold keeps every index (file and variable, with the reason).
const ALLOWED = new Map([
  ["src/payments.js masked", "the mask swaps one character for one (\". \" to \"_ \"), so every index is the original's"],
]);
/** The findings in one file's text: [{ line, rule }]. */
export function findingsOf(text, file = "") {
  const out = [];
  const lineOf = (i) => text.slice(0, i).split("\n").length;
  text.split("\n").forEach((l, i) => { if (INLINE.test(l)) out.push({ line: i + 1, rule: "an index searched in an inline folded copy" }); });
  for (const m of text.matchAll(BINDING)) {
    const [, v, o] = m;
    if (v === o || ALLOWED.has(`${file} ${v}`)) continue;
    // The rest of the enclosing top-level function, after the binding's own line.
    const from = text.indexOf("\n", m.index);
    if (from < 0) continue;
    let rest = text.slice(from);
    const end = rest.search(/\n(?:export\s+)?(?:async\s+)?(?:function\b|\})/);
    if (end >= 0) rest = rest.slice(0, end);
    const searched = new RegExp(`(?<![\\w.])${v}\\.(?:indexOf|lastIndexOf|search)\\(|\\.(?:exec|matchAll)\\(\\s*${v}\\s*\\)`).test(rest);
    const sliced = new RegExp(`(?<![\\w.])${o}\\.(?:slice|substring|substr|charAt|charCodeAt|codePointAt)\\(|(?<![\\w.])${o}\\[`).test(rest);
    if (searched && sliced) out.push({ line: lineOf(m.index), rule: `an index searched in ${v}, a folded copy of ${o}, and ${o} sliced` });
  }
  return out;
}

// Controls: the old code of each fixed pass is found; the fixed code and a fold of the value itself are not.
{
  const old = [
    `function m(html) {\n  const s = String(html ?? "");\n  const lower = s.toLowerCase();\n  const close = lower.indexOf("</a>", 3);\n  let inner = s.slice(3, close);\n}\n`,
    `function h(s, head) {\n  const close = s.toLowerCase().indexOf("</h1>", head.h1At);\n}\n`,
    `function p(src, i) {\n  const end = src.toLowerCase().indexOf("</script", i);\n}\n`,
    `export function x(text) {\n  const t = String(text || "");\n  const lower = t.toLowerCase();\n  const i = lower.indexOf("risk");\n  return t.slice(i, i + 9);\n}\n`,
    `function l(html) {\n  const s = String(html ?? "").slice(0, 9);\n  const lower = s.toLowerCase();\n  for (let i = lower.indexOf("<a"); i !== -1; i = lower.indexOf("<a", i + 2)) out.push(s.slice(i, i + 2));\n}\n`,
    `function r(s) {\n  const t = s.normalize("NFKC");\n  const at = t.search(/x/);\n  return s.slice(at);\n}\n`,
  ];
  ok(old.every((c) => findingsOf(c).length === 1), "controls: the old code of each fixed pass (a bound fold, an inline fold, a normalize) is found");
  const fixed = [
    `function m(html) {\n  const s = String(html ?? "");\n  const lower = lowerSameLength(s);\n  const close = lower.indexOf("</a>", 3);\n  let inner = s.slice(3, close);\n}\n`,
    `function k(id) {\n  const s = String(id || "").toLowerCase();\n  return s.includes(":") ? s.slice(0, s.indexOf(":")) : s;\n}\n`,
    `function e(raw) {\n  const lower = raw.toLowerCase();\n  return lower.slice(lower.indexOf("x"));\n}\n`,
  ];
  ok(fixed.every((c) => findingsOf(c).length === 0), "controls: the fixed pass, a fold that replaces its own value and a copy sliced in itself are not found");
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (SOURCE.test(name)) yield p;
  }
}
{
  const found = [];
  let files = 0;
  for (const tree of TREES) {
    let st; try { st = statSync(join(ROOT, tree)); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const p of walk(join(ROOT, tree))) {
      const rel = relative(ROOT, p).split("\\").join("/");
      if (TEST_FILE.test(rel)) continue;
      files++;
      for (const f of findingsOf(readFileSync(p, "utf8"), rel)) found.push(`${rel}:${f.line}: ${f.rule}`);
    }
  }
  for (const f of found) console.error(`  ${f}`);
  ok(files > 100 && found.length === 0, `no index is searched in a folded copy and applied to its original (${files} files; ${found.length} found)`);
  for (const key of ALLOWED.keys()) {
    const [file, v] = key.split(" ");
    ok(new RegExp(`(?:const|let|var)\\s+${v}\\s*=`).test(readFileSync(join(ROOT, file), "utf8")), `the allowed binding ${key} still exists (drop it from the list once it is gone)`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
