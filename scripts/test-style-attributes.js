#!/usr/bin/env node
// The shell moves a page body's style attributes into the page's stylesheet
// (src/style-attributes.js), so the served markup carries none and a strict
// style-src-attr policy holds:
//   - each style="..." on an element becomes data-style="..." (the same text)
//     and one rule per distinct value, weighted above any rule the site writes;
//   - script, style, textarea and title bodies and comments are left alone;
//   - a value that could end the rule or the style element (a brace, an angle
//     bracket, a backslash, a comment, an unknown character reference, an
//     unbalanced quote) stays where it is;
//   - ledgerShell serves the body with no style attribute and the rules in
//     the head;
//   - every selector in src/ and assets/ that reads a style attribute's text
//     reads data-style's too, so a rule keyed on an inline value still finds it.
//
// Offline: no server, no network.
//   node scripts/test-style-attributes.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { moveStyleAttributes, styleRulesCss, STYLE_RULE_WEIGHT, movedTagsKept } from "../src/style-attributes.js";
import { ledgerShell } from "../src/ledger-chrome.js";
import { stripRawText } from "./lib/html-text.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const attrs = (html) => { let n = 0; for (const m of stripRawText(html).matchAll(/<[a-zA-Z][a-zA-Z0-9-]*((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g)) if ([...m[1].matchAll(/\s+([^\s"'>\/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g)].some((a) => a[1].toLowerCase() === "style")) n++; return n; };

// The move: same text in data-style, one rule per distinct value.
{
  const { html, rules } = moveStyleAttributes('<div style="color:var(--ink);margin:0"><a href="/x" style="color:var(--ink);margin:0">x</a><span style="font-weight:700">y</span></div>');
  ok(attrs(html) === 0, `every style attribute leaves the markup (${html})`);
  ok(html === '<div data-style="color:var(--ink);margin:0"><a href="/x" data-style="color:var(--ink);margin:0">x</a><span data-style="font-weight:700">y</span></div>', "each one becomes data-style with the same text, the rest of the tag as it was");
  ok(rules.size === 2, `one rule per distinct value (${rules.size})`);
  const css = styleRulesCss(rules);
  ok(css === `[data-style="color:var(--ink);margin:0"]${STYLE_RULE_WEIGHT}{color:var(--ink);margin:0}\n[data-style="font-weight:700"]${STYLE_RULE_WEIGHT}{font-weight:700}`, `the rules, in first-seen order (${css})`);
  ok(STYLE_RULE_WEIGHT === ":not(#_s):not(#_s):not(#_s)", "each rule carries the weight of three ids, above any rule the site writes");
}

// The parser's reading of the value is what the selector matches.
{
  const { html, rules } = moveStyleAttributes('<p style="font-family:&quot;Geist&quot;,sans-serif;content:&#39;a&#39;">t</p>');
  const css = styleRulesCss(rules);
  ok(html.includes('data-style="font-family:&quot;Geist&quot;,sans-serif;content:&#39;a&#39;"'), "the attribute keeps its escaped text");
  ok(css === `[data-style="font-family:\\"Geist\\",sans-serif;content:'a'"]${STYLE_RULE_WEIGHT}{font-family:"Geist",sans-serif;content:'a'}`, `the selector holds the decoded value as a CSS string (${css})`);
}

// Raw text and comments are left alone.
{
  const src = '<script>el.innerHTML = \'<b style="color:red">x</b>\';</script><style>.a{color:red}</style><textarea><i style="x:y"></i></textarea><title><b style="a:b"></b></title><!-- <i style="color:red"> --><em style="font-style:normal">e</em>';
  const { html, rules } = moveStyleAttributes(src);
  ok(html === src.replace('<em style="font-style:normal">', '<em data-style="font-style:normal">'), `script, style, textarea and title bodies and comments pass through (${html})`);
  ok(rules.size === 1, "only the element's own attribute makes a rule");
}

// A value that could end the rule or the style element stays where it is.
for (const v of ["color:red}body{display:none", "color:red;--x:{a}", "&lt;/style&gt;&lt;script&gt;", "background:url(a\\)", "color:red/*", "font-family:'Geist", "color:&nbsp;red", "color:red &amp x", " "]) {
  const { html, rules } = moveStyleAttributes(`<div style="${v}">x</div>`);
  ok(html === `<div style="${v}">x</div>` && rules.size === 0, `not moved: ${JSON.stringify(v)}`);
}
// Attributes are read one by one: text inside another attribute's value is never an attribute.
{
  const src = '<button data-run-body="{&quot;html&quot;:&quot;&lt;p style=\\&quot;display:none\\&quot;&gt;x&quot;}">run</button><i data-x=\'<b style="color:red">\' title="a style=b">i</i><b style=color:red>b</b>';
  const { html, rules } = moveStyleAttributes(src);
  ok(html === src && rules.size === 0, `a payload inside another attribute, a single-quoted value and an unquoted style stay as they are (${html})`);
  const two = moveStyleAttributes('<a title="has style=&quot;x&quot;" STYLE="color:var(--ink)" href="/">a</a>').html;
  ok(two === '<a title="has style=&quot;x&quot;" data-style="color:var(--ink)" href="/">a</a>', `the style attribute itself is moved wherever it sits in the tag, any case (${two})`);
  const long = "<a " + "b=c ".repeat(20000) + "d";
  const t0 = process.hrtime.bigint();
  moveStyleAttributes(long + long);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  ok(ms < 500, `a long unclosed tag is read in bounded time (${ms.toFixed(1)} ms)`);
}
{
  const { html } = moveStyleAttributes('<div style="a:b" data-style="c:d">x</div><body style="margin:0">');
  ok(html === '<div style="a:b" data-style="c:d">x</div><body style="margin:0">', "a tag that already carries data-style, and the html, head and body tags, are left alone");
}

// The shell: no style attribute in the body, the rules in the head's stylesheet.
{
  const page = ledgerShell({ title: "t", description: "d", canonical: "https://x.test/p", baseUrl: "https://x.test", body: '<div style="max-width:1180px;margin:0 auto;padding:0 30px"><a href="/a" style="color:var(--accent)">a</a></div><footer class="f"><span style="color:var(--faint)">f</span></footer>' });
  const head = page.slice(0, page.indexOf("</head>"));
  const body = page.slice(page.indexOf("<body"));
  ok(attrs(body) === 0, "ledgerShell serves the body with no style attribute");
  ok(body.includes('<div data-style="max-width:1180px;margin:0 auto;padding:0 30px">') && body.includes('<span data-style="color:var(--faint)">f</span>'), "main and the footer region are both moved");
  ok(head.includes(`[data-style="max-width:1180px;margin:0 auto;padding:0 30px"]${STYLE_RULE_WEIGHT}{max-width:1180px;margin:0 auto;padding:0 30px}`) && head.includes(`[data-style="color:var(--faint)"]${STYLE_RULE_WEIGHT}{color:var(--faint)}`), "the head's stylesheet holds one rule per value");
  const bare = ledgerShell({ title: "t", description: "d", canonical: "https://x.test/p", baseUrl: "https://x.test", body: "<p>x</p>" });
  ok(!bare.includes(STYLE_RULE_WEIGHT), "a page with no style attribute gains no rule");
}

// Every selector that reads a style attribute's text reads data-style's too.
{
  const files = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.(js|css|html)$/.test(f)) files.push(p); } };
  walk(join(ROOT, "src")); walk(join(ROOT, "assets"));
  const missing = [];
  let seen = 0;
  for (const f of files) {
    if (f.endsWith("style-attributes.js")) continue;
    const s = readFileSync(f, "utf8");
    for (const m of s.matchAll(/(?<![-\w])\[style([*^$~|]?=)(["'])([^"'\]]*)\2\]/g)) {
      seen++;
      const twin = `[data-style${m[1]}${m[2]}${m[3]}${m[2]}]`;
      if (!s.includes(twin)) missing.push(`${f.slice(ROOT.length + 1)}: ${m[0]}`);
    }
  }
  ok(seen > 0, `control: the scan finds the selectors that read a style attribute (${seen})`);
  ok(missing.length === 0, `each one has its data-style twin in the same file${missing.length ? ` - ${missing.join(" | ")}` : ""}`);
}

// Raw spans (script, style, textarea, title, comments) pass through, and the
// page is read in one pass whatever it holds: an opening with no closer is not
// looked for again, a tag that never closes stops at the next "<".
{
  const keep = '<script>a style="x"</script ><!-- <b style="color:red"> --><p style="color:var(--ink)">t</p><TITLE x>q</title><textarea>style="y"</textarea>';
  const r = moveStyleAttributes(keep).html;
  ok(r.includes('<script>a style="x"</script >') && r.includes('<!-- <b style="color:red"> -->') && r.includes('<textarea>style="y"</textarea>') && r.includes('<p data-style="color:var(--ink)">'), "raw spans pass through and a tag outside them moves its style");
  const unclosed = moveStyleAttributes('<script>x<p style="color:var(--ink)">y').html;
  ok(unclosed.includes('<p data-style="color:var(--ink)">'), "an opening with no closer is no raw span: the tags after it are read");
  const timed = (s) => { const t = process.hrtime.bigint(); moveStyleAttributes(s); return Number(process.hrtime.bigint() - t) / 1e6; };
  const shapes = ["<script>", "<!---", "<!--", "<script", "<a a", " ", "<style x", "<a style=\"x\""];
  const slow = [];
  for (const sh of shapes) {
    const small = timed(sh.repeat(5000)), big = timed(sh.repeat(80000));
    if (big > 40 * Math.max(small, 1) || big > 1500) slow.push(`${JSON.stringify(sh)} ${small.toFixed(0)}ms -> ${big.toFixed(0)}ms`);
  }
  ok(slow.length === 0, `a page of any repeated shape is read in time that grows with it (${slow.join("; ") || shapes.length + " shapes"})`);
}

// A page's rows repeat the same tags: each distinct tag is read once and kept,
// and a page read again (a render past the page cache) gives the same output
// and the same rules, in the same order, as its first read.
{
  const row = (i) => `<div class="r"><span style="color:var(--ink)">${i}</span><b STYLE="font-weight:700">x</b><i style="margin:0">y</i><a href="/t/${i}">t</a></div>`;
  const page = Array.from({ length: 500 }, (_, i) => row(i)).join("");
  const before = movedTagsKept();
  const first = moveStyleAttributes(page, new Map());
  const grew = movedTagsKept() - before;
  ok(grew === 3, `500 rows that share three styled tags keep three tags read (${grew})`);
  const again = moveStyleAttributes(page, new Map());
  ok(again.html === first.html && styleRulesCss(again.rules) === styleRulesCss(first.rules) && again.rules.size === 3, "a page read again from the kept tags gives the same markup and the same rules in the same order");
  ok(attrs(again.html) === 0 && again.html.includes('<b data-style="font-weight:700">'), "a kept tag is served with data-style, its attribute's case read as before");
  const order = moveStyleAttributes('<i style="margin:0">a</i><span style="color:var(--ink)">b</span>', new Map());
  ok([...order.rules.keys()].join("|") === "margin:0|color:var(--ink)", "rules follow the page's own order, not the order the tags were first kept");
  for (let i = 0; i < 9000; i++) moveStyleAttributes(`<p style="width:${i}px">x</p>`, new Map());
  ok(movedTagsKept() <= 4000, `the kept tags are bounded (${movedTagsKept()})`);
  const plain = moveStyleAttributes("<p>no attribute here</p>".repeat(100), new Map());
  ok(plain.rules.size === 0 && plain.html === "<p>no attribute here</p>".repeat(100), "a page with no style text passes through as it is");
}

// No pattern is built from the page: each raw span's closer is one of four
// fixed patterns, so a page full of regex metacharacters is read as text. A
// RegExp built at run time would pass through the global constructor, which
// this block counts.
{
  const hostile = '<script>a</script\\s*>(.*)+$</SCRIPT ><style>[^]{0,9}?</style\t><TextArea x="(?<n>.)\\1">*+?|</textarea><title>$&$1\\</title><p style="color:var(--ink)">(a+)+</p><script>[</script>';
  const Real = globalThis.RegExp;
  const built = [];
  globalThis.RegExp = new Proxy(Real, { construct(t, args) { built.push(String(args[0])); return Reflect.construct(t, args); }, apply(t, self, args) { built.push(String(args[0])); return Reflect.apply(t, self, args); } });
  let out;
  try { out = moveStyleAttributes(hostile, new Map()); } finally { globalThis.RegExp = Real; }
  ok(built.length === 0, `no RegExp is built from the page's text (${built.length}: ${built.slice(0, 4).join(" | ")})`);
  ok(out.html === hostile.replace('<p style="color:var(--ink)">', '<p data-style="color:var(--ink)">') && out.rules.size === 1, `raw spans with metacharacters pass through and the tag after them moves (${out.html})`);
  const control = [];
  globalThis.RegExp = new Proxy(Real, { construct(t, args) { control.push(String(args[0])); return Reflect.construct(t, args); } });
  try { new RegExp("x"); } finally { globalThis.RegExp = Real; }
  ok(control.length === 1, "control: the count sees a RegExp built at run time");
  ok(attrs('<SCRIPT>"<b style=1>"</SCRIPT ><!-- <i style="a"> --!><TEXTAREA><u style="b"></textarea><p style="x">') === 1, "control: the test's count skips raw spans in any case, a spaced closer and a --!> comment");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
