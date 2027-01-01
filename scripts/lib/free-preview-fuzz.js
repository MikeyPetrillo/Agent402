// A differential check of the free preview scan (src/seller-free-preview-scan.js)
// against a real HTML parser. Each function makes `pages` small pages from a
// seed (the same seed makes the same pages on every run and every machine: the
// numbers come from a fixed linear congruential step, never from Math.random),
// hands each to the scan, and for every page the scan PASSES asks parse5 what a
// browser would build from it. A page the scan passed that the parser's tree
// shows as live, as not plain, or as asking for payment is a miss.
//
//   liveContentMisses   an element's text ended early or late (a wrong, longer
//                       or nested closing tag, a comment opener) around a
//                       script, an event handler or a javascript: link
//   notPlainMisses      tags and attributes of every kind: the tree may hold
//                       only the listed elements, attributes and addresses
//   shownTextMisses     payment words split by tags: the text in the order
//                       and with the gaps the tree gives it must not ask
//
// parse5 is the parser jsdom is built on (a devDependency), so it is installed
// with it. scripts/test-seller-free-preview.js runs all three with fixed seeds.
import { parse } from "parse5";

/** The seeded choices: `rnd(n)` is a whole number below n, `pick(list)` one of its items. */
function seeded(seed) {
  let state = Number(seed) >>> 0;
  const rnd = (n) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor((state / 4294967296) * n); };
  return { rnd, pick: (a) => a[rnd(a.length)] };
}
/** `v` without the control characters and spaces at its two ends, as a browser cuts an address. Counted off, not matched. */
function trimmed(v) {
  let a = 0, b = v.length;
  while (a < b && v.charCodeAt(a) <= 32) a++;
  while (b > a && v.charCodeAt(b - 1) <= 32) b--;
  return v.slice(a, b);
}
const passes = (scan, page) => scan(Buffer.from(page), { contentType: "text/html", clock: () => 0 }).ok;

/** Pages built around an element whose text a browser does not read as tags. Answers { passed, missed, misses }: how many pages the scan passed, how many of those a browser would not agree on, and the first few of them. */
export function liveContentMisses(scan, seed, pages) {
  const { rnd, pick } = seeded(seed);
  const N = pages;
  const T = ["title", "textarea", "xmp", "noscript", "noembed", "noframes", "plaintext", "style"];
  const cased = (s) => (rnd(4) ? s : rnd(2) ? s.toUpperCase() : s[0].toUpperCase() + s.slice(1));
  const PRE = ["", "", "", "", "x:", "svg:", "X:", ":"], SUF = ["", "", "", "", ".x", "_x", "-x", "x", ":x", "1", "\u00e9", "/", "/x", " x", "\tx=1", "\n", "\f", " a=\">\"", " a='>'", "=", "\"", "'", "&", "<"];
  const open = (n) => `<${pick(PRE)}${cased(n)}${pick(SUF)}>`;
  const close = (n) => `</${pick(PRE)}${cased(n)}${pick(SUF)}>`;
  const realOpen = (n) => `<${cased(n)}${pick(["", "", " ", " a=b", "/", " a=\"x\""])}>`;
  const realClose = (n) => `</${cased(n)}${pick(["", "", " ", " a=b", "/", "\n"])}>`;
  const COPEN = ["<!--", "<!--", "<!--", "<!", "<![CDATA[", "<?", "<!---", "<!-- ", "<!--x", "</ ", "<!DOCTYPE x \"", "<a b=\"", "<a b='", "<a b=", "<p x=\""];
  const CCLOSE = ["-->", "<!-- -->", "--!>", "]]>", "?>", ">", "\">", "'>", "<p z=\">", "--> -->", ""];
  const PAY = ["<script>x()</script>", "<script>x()</script>", "<img src=q onerror=x()>", "<a href=\"javascript:x()\">r</a>", "<svg onload=x()>", "<SCRIPT >x()</SCRIPT>", "<script/x>x()</script>", "<body onload=x()>", "<p onclick=x()>p</p>", "<a href=' javascript:x()'>r</a>"];
  const WRAP = ["", "", "", "<svg>", "<math>", "<select>", "<svg><title>", "<svg><desc>", "<svg><foreignObject>", "<math><mi>", "<math><annotation-xml encoding=\"text/html\">", "<table>", "<table><tr><td>", "<template>", "<p>", "<head>", "<body>", "<html>", "<frameset>", "<option>", "<svg><style>", "<math><mtext>", "<button>", "<a>", "<svg></svg>", "<math></math>", "<select></select>", "<!DOCTYPE html>", "<noscript>", "<textarea>", "<title>", "<head><noscript>"];
  const NOISE = ["", "", "", "", " ", "x", "\"", "'", ">", "<", "</", "<!-->", "<!--->", "-->", "<p>", "</p>", "</svg>", "</math>", "</select>", "<br/>", "&lt;", "<b a=\"", "<i a='", "]]>", "<![CDATA[", "\n", "</title>", "</style>", "<title>", "<style>", "</template>", "</table>", "</body>", "</head>", "</html>"];
  const live = (n) => { if (n.nodeName === "script") return "script"; for (const a of n.attrs || []) { if (a.name.startsWith("on")) return `on ${a.name}`; if (a.value.replace(/[\u0000-\u0020]/g, "").toLowerCase().startsWith("javascript:")) return "javascript:"; } for (const c of n.childNodes || []) { const r = live(c); if (r) return r; } return n.content ? live(n.content) : null; };
  let passed = 0, liveAll = 0; const bad = [];
  for (let k = 0; k < N; k++) {
    const a = pick(T), b = pick(T);
    // the full shape every page: wrapper, opener, wrong / longer / nested closer, comment opener, real closer, live content, comment closer
    const wrong = pick([() => close(b), () => close(a), () => open(b), () => `${open(b)}${close(a)}`, () => `${close(b)}${open(b)}`, () => `</${cased(a)}${pick(SUF)}x>`, () => `${realOpen(b)}${realClose(a)}`, () => ""])();
    const page = `${pick(NOISE)}${pick(WRAP)}${pick(NOISE)}${rnd(3) ? realOpen(a) : open(a)}${pick(NOISE)}${wrong}${pick(NOISE)}${pick(COPEN)}${pick(NOISE)}${rnd(4) ? realClose(a) : close(a)}${rnd(3) ? "" : realClose(b)}${pick(NOISE)}${pick(PAY)}${pick(NOISE)}${pick(CCLOSE)}${pick(NOISE)}`;
    const ok = passes(scan, page);
    if (!ok) continue;
    passed++;
    const why = live(parse(page));
    if (why) { liveAll++; if (bad.length < 15) bad.push(`${why}: ${JSON.stringify(page)}`); }
  }
  return { passed, missed: liveAll, misses: bad };
}

/** Pages of tags and attributes of every kind. Answers { passed, missed, misses }: how many pages the scan passed, how many of those a browser would not agree on, and the first few of them. */
export function notPlainMisses(scan, seed, pages) {
  const { rnd, pick } = seeded(seed);
  const N = pages;
  const EL = new Set(["html", "head", "body", "title", "meta", "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "dl", "dt", "dd", "a", "b", "i", "u", "s", "em", "strong", "small", "sub", "sup", "code", "pre", "kbd", "samp", "blockquote", "q", "cite", "abbr", "time", "div", "span", "section", "article", "header", "footer", "main", "nav", "aside", "figure", "figcaption", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col", "img"]);
  const AT = new Set(["alt", "title", "id", "class", "lang", "dir", "width", "height", "colspan", "rowspan", "scope", "datetime", "cite", "rel", "role"]);
  const OWN = { a: ["href"], img: ["src"], meta: ["name", "content", "charset"] };
  const GOOD = [...EL], OTHER = ["style", "script", "svg", "math", "select", "option", "textarea", "template", "iframe", "form", "input", "button", "link", "base", "object", "embed", "noscript", "xmp", "plaintext", "animate", "set", "x-a", "x:a", "image", "frameset", "details", "audio", "video", "source", "marquee", "foreignObject", "annotation-xml", "desc", "mi", "listing", "noembed", "noframes", "isindex", "keygen", "menu", "dialog", "slot", "area", "map", "portal"];
  const ATN = [...AT, "href", "src", "name", "content", "charset", "aria-label", "aria-hidden", "http-equiv", "style", "onclick", "onload", "onerror", "target", "srcset", "data-x", "action", "formaction", "xlink:href", "attributeName", "values", "to", "ping", "download", "background", "is", "hidden", "tabindex", "srcdoc", "type", "media", "x", "=", "a=b", "\"", "'", "<", "aria-", "id", "ID", "Href", "SRC", "oNcLiCk"];
  const VAL = ["utf-8", "UTF-8", "iso-2022-jp", "description", "viewport", "referrer", "x", "", "1", "https://e.example/a", "http://e.example", "/a", "#a", "mailto:a@e.example", "javascript:x()", " javascript:x()", "java\tscript:x()", "java&#9;script:x()", "&#106avascript:x()", "java&Tab;script:x()", "javascript&colon;x()", "JAVASCRIPT:x()", "data:text/html,x", "data:image/png,x", "vbscript:x", "blob:x", "ftp://e.example", "x;javascript:x()", "refresh", "0;url=//e.example", "a>b", "a b", "a\"b", "a'b", "a=b", "a/b", "&gt;", "&#x6a;avascript:x()", "\u0001javascript:x()", "java\nscript:x()", "java\u0000script:x()".replace("\u0000", "\r"), "//e.example", "?a:b", "a:b", "tel:1", "about:blank"];
  const cased = (s) => (rnd(4) ? s : rnd(2) ? s.toUpperCase() : s[0].toUpperCase() + s.slice(1));
  const attr = () => { const n = cased(pick(ATN)); const v = pick(VAL); return pick([() => `${n}="${v}"`, () => `${n}='${v}'`, () => `${n}=${v}`, () => n, () => `${n} = "${v}"`, () => `${n}=${v}/`])(); };
  const NOISE = ["", "", "", " ", "text ", "3 < 5 ", "a > b ", "&lt;", "<", ">", "\"", "'", "<!-- c -->", "<!-- a > b -->", "<!--", "-->", "<!---->", "<!-->", "<!doctype html>", "<!DOCTYPE html>", "<?x?>", "<!x>", "</>", "</ >", "<![CDATA[x]]>", "\n", "/", "=", "pay", "<p", "</p", "<a href=\"", "<img src='"];
  const tag = () => { const name = cased(rnd(5) ? pick(GOOD) : pick(OTHER)); if (!rnd(4)) return `</${name}${pick(["", "", " ", "/", " x=y", "\n"])}>`; let t = `<${name}`; for (let k = rnd(4); k > 0; k--) t += `${pick([" ", " ", "\n", "/", "\t", " / "])}${attr()}`; return `${t}${pick(["", "", "", " ", "/", " /"])}>`; };
  const SCHEME_OK = (v, list) => { const s = trimmed(v).replace(/[\t\n\r]/g, "").toLowerCase(); const m = /^([a-z][a-z0-9+.-]*):/.exec(s); return !m || list.includes(m[1]); };
  const wrongIn = (n) => {
    if (n.tagName) {
      if (!EL.has(n.tagName) || (n.namespaceURI && n.namespaceURI !== "http://www.w3.org/1999/xhtml")) return `element ${n.tagName}`;
      for (const a of n.attrs) {
        if (!(AT.has(a.name) || OWN[n.tagName]?.includes(a.name) || /^aria-[a-z]+$/.test(a.name))) return `attribute ${a.name} on ${n.tagName}`;
        if (a.name === "charset" && a.value.trim().toLowerCase() !== "utf-8") return `charset ${a.value}`;
        if (a.name === "name" && !["description", "viewport", "author", "keywords", "robots", "generator", "theme-color", "color-scheme"].includes(a.value.trim().toLowerCase())) return `meta name ${a.value}`;
        if (a.name === "href" && !SCHEME_OK(a.value, ["http", "https", "mailto"])) return `href ${a.value}`;
        if (a.name === "src" && !SCHEME_OK(a.value, ["http", "https"])) return `src ${a.value}`;
        if (/^\s*(javascript|vbscript|data):/i.test(a.value.replace(/[\t\n\r]/g, ""))) return `${a.name} ${a.value}`;
      }
    }
    for (const c of n.childNodes || []) { const r = wrongIn(c); if (r) return r; }
    return n.content ? wrongIn(n.content) : null;
  };
  let passed = 0, wrong = 0, withTags = 0; const bad = [];
  for (let k = 0; k < N; k++) {
    let page = "";
    for (let parts = 1 + rnd(7); parts > 0; parts--) page += rnd(3) ? tag() : pick(NOISE);
    if (!passes(scan, page)) continue;
    passed++;
    const doc = parse(page);
    const why = wrongIn(doc);
    if (/<[a-zA-Z]/.test(page)) withTags++;
    if (why) { wrong++; if (bad.length < 12) bad.push(`${why}: ${JSON.stringify(page)}`); }
  }
  return { passed, passedWithATag: withTags, missed: wrong, misses: bad };
}

/** Pages whose payment words are split by tags. Answers { passed, missed, misses }: how many pages the scan passed, how many of those a browser would not agree on, and the first few of them. */
export function shownTextMisses(scan, seed, pages) {
  const { rnd, pick } = seeded(seed);
  const N = pages;
  const INLINE = new Set(["a", "b", "i", "u", "s", "em", "strong", "small", "sub", "sup", "code", "kbd", "samp", "q", "cite", "abbr", "time", "span"]);
  const NAMES = ["b", "i", "span", "em", "a", "code", "p", "div", "li", "ul", "ol", "dl", "dt", "dd", "h1", "h2", "pre", "blockquote", "section", "table", "tr", "td", "th", "thead", "tbody", "tfoot", "caption", "colgroup", "title", "body", "html", "head", "figure", "main"];
  const VOIDS = ["<br>", "<hr>", "<img src=/a.png alt=''>", "<img alt=x>", "<meta name=description content=x>", "<col>", "<!-- c -->", "<!doctype html>", " ", "\n", ""];
  let opened = [];
  const tag = () => { const r = rnd(10); if (r < 2) return pick(VOIDS); if (r < 6) { const n = pick(NAMES); opened.push(n); return `<${n}>`; } const n = opened.length && rnd(10) < 8 ? (rnd(4) ? opened.pop() : pick(opened)) : pick(NAMES); return `</${n}>`; };
  const tags = () => { let t = ""; for (let k = rnd(4); k > 0; k--) t += tag(); return t; };
  // the text parse5's tree shows: inline elements and images add nothing, any other element a gap; a title shows nothing;
  // a table shows its captions first, then its heads, its bodies and rows, and its feet
  const shown = (n, out) => {
    if (n.nodeName === "#text") { out.push(n.value); return; }
    if (n.nodeName === "#comment" || n.nodeName === "#documentType" || n.nodeName === "title" || n.nodeName === "head") return;
    const kids = n.childNodes || [];
    const gap = n.tagName && !INLINE.has(n.tagName) && n.tagName !== "img" && n.tagName !== "meta";
    if (gap) out.push(" ");
    if (n.tagName === "table") {
      const rank = (c) => (c.tagName === "caption" ? 0 : c.tagName === "colgroup" ? 1 : c.tagName === "thead" ? 2 : c.tagName === "tfoot" ? 4 : 3);
      const firstHead = kids.find((c) => c.tagName === "thead"), firstFoot = kids.find((c) => c.tagName === "tfoot");
      const order = (c) => (c.tagName === "thead" && c !== firstHead ? 3 : c.tagName === "tfoot" && c !== firstFoot ? 3 : rank(c));
      for (const c of [...kids].map((c, k) => [c, k]).sort((x, y) => order(x[0]) - order(y[0]) || x[1] - y[1]).map((x) => x[0])) shown(c, out);
    } else for (const c of kids) shown(c, out);
    if (gap) out.push(" ");
  };
  const asks = (text) => scan(Buffer.from(text), { contentType: "text/plain", clock: () => 0 }).errorCode === "free_preview_asks_payment";
  let passed = 0, wrong = 0; const bad = [];
  const WORDS = [["p", "ay", " 5 ", "us", "dc"], ["pay", " ", "5", " ", "usdc"], ["5 usdc", "", "pay ", "", ""], ["usdc", "5", "pay", "", ""], ["pay", "ment ", "re", "quired", ""], ["se", "nd ", "$", "5", ""], ["p", "a", "y", " 5 u", "sdc"], ["5 ", "usdc", "", "p", "ay "]];
  for (let k = 0; k < N; k++) {
    const w = pick(WORDS);
    opened = rnd(3) ? [] : ["table", "tr", "td"];
    let page = (opened.length ? "<table><tr><td>" : "") + tags();
    for (const part of w) page += part + tags();
    if (!passes(scan, page)) continue;
    passed++;
    const out = []; shown(parse(page), out);
    const text = out.join("");
    if (asks(text)) { wrong++; if (bad.length < 14) bad.push(`${JSON.stringify(page)} shows ${JSON.stringify(text.replace(/\s+/g, " ").trim())}`); }
  }
  return { passed, missed: wrong, misses: bad };
}
