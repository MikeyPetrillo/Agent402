#!/usr/bin/env node
// The shell's own passes over a rendered page (the page head marks and the
// off-site link marks, src/ledger-chrome.js) read tags with the linear
// readers in src/html-tags.js, never with an expression built from the page
// or one retried at every "<".
//
//   1. Each reader answers exactly what the expression it stands for answers,
//      over many short strings drawn from the characters that decide a tag
//      (quotes, comments, raw elements, names that run on).
//   2. Hostile pages (unclosed comments, quotes, tags, raw elements and
//      anchors, a run of "<", a deep meta line) are marked in bounded time,
//      and the marks a page should get are still made (controls).
//
//   node scripts/test-html-tags.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { htmlTagReader, textOutsideTags, textPartsOutsideTags, trailingArrow } from "../src/html-tags.js";
import { markPageHead, markExternalLinks } from "../src/ledger-chrome.js";
import { timeOurs } from "./lib/ours-clock.js";
// The reference for the text readers: the pieces between tag spans, a span
// being a "<" to the first ">" after it (what /<[^>]*>/g matched), read by a
// scan of the string rather than a pattern replace.
function tagSpansCut(s) {
  const parts = [];
  let piece = "", i = 0;
  while (i < s.length) {
    if (s[i] === "<") {
      const close = s.indexOf(">", i + 1);
      if (close >= 0) { parts.push(piece); piece = ""; i = close + 1; continue; }
    }
    piece += s[i++];
  }
  parts.push(piece);
  return parts;
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// 1. Each reader against the expression it stands for (the reference, on short strings only).
{
  const TAG = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>/g;
  const RAW = /<(script|style|textarea|title|pre)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi;
  const ANCHOR = /<a\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
  const OPEN_OR_CLOSE = { div: /<(\/?)div\b[^>]*>/gi, span: /<(\/?)span\b[^>]*>/gi };
  const bits = ["<", ">", '"', "'", "a", "A", "/", "!", "-", " ", "_", "1", "<a", "<!--", "-->", "<div", "</div", "<SPAN ", "</span>", "<script>", "</script >", "</SCRIPT>", "<pre", "</pre>", "<title>", "</a>", "\n", "x"];
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const miss = { tag: 0, raw: 0, anchor: 0, openOrClose: 0, text: 0, parts: 0 };
  const RUNS = 60_000;
  for (let i = 0; i < RUNS; i++) {
    let s = "";
    for (let k = 1 + rand(12); k > 0; k--) s += bits[rand(bits.length)];
    const r = htmlTagReader(s);
    const want = (re) => [...s.matchAll(re)];
    const tags = []; for (let t, f = 0; (t = r.nextTag(f)); f = t.end) tags.push(`${t.index},${t.end},${t.closing},${t.name}`);
    if (tags.join("|") !== want(TAG).map((m) => `${m.index},${m.index + m[0].length},${Boolean(m[1])},${m[2] ?? null}`).join("|")) miss.tag++;
    const raws = []; for (let t, f = 0; (t = r.nextRawOrComment(f)); f = t.end) raws.push(`${t.index},${t.end}`);
    if (raws.join("|") !== want(RAW).map((m) => `${m.index},${m.index + m[0].length}`).join("|")) miss.raw++;
    const anchors = []; for (let t, f = 0; (t = r.nextAnchor(f)); f = t.end) anchors.push(`${t.index},${t.end}`);
    if (anchors.join("|") !== want(ANCHOR).map((m) => `${m.index},${m.index + m[0].length}`).join("|")) miss.anchor++;
    for (const name of ["div", "span"]) {
      const from = rand(s.length + 1);
      const re = OPEN_OR_CLOSE[name];
      re.lastIndex = from;
      const exp = []; for (let m; (m = re.exec(s)); ) exp.push(`${m.index},${m.index + m[0].length},${Boolean(m[1])}`);
      const got = []; for (let t, f = from; (t = r.nextOpenOrClose(name, f)); f = t.end) got.push(`${t.index},${t.end},${t.closing}`);
      if (exp.join("|") !== got.join("|")) miss.openOrClose++;
    }
    if (textOutsideTags(s) !== tagSpansCut(s).join("")) miss.text++;
    if (JSON.stringify(textPartsOutsideTags(s)) !== JSON.stringify(tagSpansCut(s))) miss.parts++;
  }
  // The trailing arrow a link trades for the off-site one.
  const ARROW = /(?:\s|&#160;|&nbsp;)*(?:→|&rarr;|&#8594;)(\s*(?:<\/[a-z]+>\s*)*)$/i;
  const arrowBits = [" ", "\n", "\u00a0", "→", "&rarr;", "&RARR;", "&#8594;", "&#160;", "&NBSP;", "&nbsp;", "</b>", "</B>", "</>", "<", "/", ">", "b", ";", "&", "</b1>", "<b>"];
  miss.arrow = 0;
  for (let i = 0; i < RUNS; i++) {
    let s = "";
    for (let k = 1 + rand(9); k > 0; k--) s += arrowBits[rand(arrowBits.length)];
    const m = ARROW.exec(s), g = trailingArrow(s);
    if ((m ? `${m.index}|${m[1]}` : "null") !== (g ? `${g.index}|${g.tail}` : "null")) miss.arrow++;
  }
  for (const [k, v] of Object.entries(miss)) ok(v === 0, `the ${k} reader answers what its expression answers over ${RUNS} strings (${v} differ)`);
}

// 2. Hostile pages, in bounded time, with the marks still made.
{
  const N = 50_000;
  const BOUND_MS = 1500; // the expressions these readers replaced took seconds on each of these at this size
  const nav = '<nav aria-label="Breadcrumb"><a href="/">Home</a></nav>';
  const runs = {
    "unclosed comments": "<!--".repeat(N),
    "unclosed double quotes": '<a "'.repeat(N),
    "unclosed single quotes": "<a '".repeat(N),
    "a run of <": "<".repeat(4 * N),
    "tags that never close": "<a ".repeat(N),
    "raw elements that never close": "<script>".repeat(N),
    "anchors that never close": '<pre><a href="https://x.example/">'.repeat(N / 4),
    "a deep meta line": '<div class="meta">' + "<div>".repeat(N),
    "anchors with no address": "<a ".repeat(N) + "<a x>",
  };
  // Read on the ours clock (scripts/lib/ours-clock.js): a loaded host does not inflate it.
  const timed = (f) => { const { value, ms } = timeOurs(f); return [value, ms]; };
  for (const [name, junk] of Object.entries(runs)) {
    const [ext, extMs] = timed(() => markExternalLinks(`<main><p><a href="https://x.example/y">y</a></p>${junk}</main>`, ""));
    ok(extMs < BOUND_MS && ext.includes('<a rel="noopener" href="https://x.example/y">y<span class="ml-out"'), `off-site link marks, ${name}: bounded (${Math.round(extMs)} ms) and the link before it is marked`);
    const [before, beforeMs] = timed(() => markPageHead(`<main>${junk}${nav}<h1>Title</h1><p>Lede</p></main>`));
    ok(beforeMs < BOUND_MS && typeof before === "string", `page head, ${name} before the trail: bounded (${Math.round(beforeMs)} ms)`);
    const [between, betweenMs] = timed(() => markPageHead(`<main>${nav}${junk}<h1>Title</h1><p>Lede</p></main>`));
    ok(betweenMs < BOUND_MS && typeof between === "string", `page head, ${name} between the trail and the h1: bounded (${Math.round(betweenMs)} ms)`);
    const [after, afterMs] = timed(() => markPageHead(`<main>${nav}<h1>Title</h1><div class="meta"><span>x</span></div><p>Lede</p>${junk}</main>`));
    ok(afterMs < BOUND_MS && /<h1 class="ml-ph-h1">/.test(after) && /class="ml-ph-meta meta"/.test(after) && /<p class="ml-ph-lede">/.test(after), `page head, ${name} after the lede: bounded (${Math.round(afterMs)} ms) and the h1, meta line and lede are marked`);
  }
  // A link whose text is a long run of spaces (or no-break spaces) before its end: bounded, still marked.
  for (const [name, run] of [["spaces", " ".repeat(4 * N)], ["no-break spaces", "&#160;".repeat(N)], ["spaces before the on-site arrow", " ".repeat(4 * N) + "→"]]) {
    const [out, ms] = timed(() => markExternalLinks(`<main><a href="https://x.example/">a${run}b</a></main>`, ""));
    ok(ms < BOUND_MS && /<span class="ml-out" aria-hidden="true">&#160;↗<\/span><\/a><\/main>$/.test(out), `an off-site link whose text holds ${name}: bounded (${Math.round(ms)} ms) and marked`);
  }
  // Controls: a page with no hostile part is marked as before.
  const plain = markPageHead(`<main>${nav}<h1>Title</h1><div class="meta"><span>a</span><span>b</span></div><p>Lede</p></main>`);
  ok(/<nav class="ml-ph-trail" aria-label="Breadcrumb">/.test(plain) && /<h1 class="ml-ph-h1">/.test(plain) && /<p class="ml-ph-lede">/.test(plain), "control: a plain page's trail, h1 and lede are marked");
  const deep = markPageHead(`<main>${nav}<h1>Title</h1><div class="meta"><div><span>a</span></div></div><p>Lede</p></main>`);
  ok(/<div class="ml-ph-meta meta"><div><span>a<\/span><\/div><\/div><p class="ml-ph-lede">/.test(deep), "control: a meta line with deeper markup is closed by depth and marked, and the lede after it");
  const odd = markPageHead(`<main>${nav}<h1>Title</h1><div class="meta">(.*)+$<div>[</div></div><p>Lede</p></main>`);
  ok(/<p class="ml-ph-lede">/.test(odd), "a meta line whose text reads as pattern syntax is closed by depth like any other");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
