// The markdown copy of a page this server renders from code rather than
// from the docs wiki (/docs, /docs/api, /docs/api/explorer, /docs/adapters,
// /docs/scripts, /docs/webhooks, and the two pages a seller or a buyer's agent
// reads first, /sell and /how-to-pay): the text of the page's <main>, converted from
// the very HTML the page answers, so the copy never says something the page
// does not. Served the same two ways as every other copy
// (src/markdown-negotiation.js): its own `.md` path, and the page URL to an
// Accept that prefers text/markdown.
//
// The input is always this server's own rendered page, never a caller's or an
// outside page: the reader is a single linear pass over the tags (no
// backtracking pattern over the document), and what it does not know it
// reads as plain text. Left out of the copy: navigation (<nav>, the docs
// sidebar <aside>), controls (<button>, <input>, <select>), scripts and
// styles, the code blocks' label rows, and any element marked
// `data-md="skip"` (a live widget whose HTML is only a placeholder).
// scripts/test-page-markdown.js.
import { markdownPathOf, prefersMarkdown, sendMarkdown, markHtmlWithMarkdown } from "./markdown-negotiation.js";
import { pageRenderCache } from "./page-render-cache.js";
import { maxOf } from "./spread-safe.js";
import { lowerSameLength } from "./text-fold.js";

/** The rendered pages that have a converted copy, by page path. */
export const CONVERTED_DOC_PAGES = Object.freeze(["/docs", "/docs/api", "/docs/api/explorer", "/docs/adapters", "/docs/scripts", "/docs/webhooks"]);
/** The pages outside /docs with a converted copy: the two a seller or a buyer's agent reads first. */
export const CONVERTED_SITE_PAGES = Object.freeze(["/sell", "/how-to-pay"]);


const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title"]);
const SKIP = new Set(["script", "style", "nav", "aside", "button", "input", "select", "textarea", "svg", "noscript", "template", "iframe", "head", "footer", "form", "canvas", "dialog"]);
const BLOCK = new Set(["address", "article", "blockquote", "details", "div", "dl", "dd", "dt", "fieldset", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul"]);
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rarr: "→", larr: "←", uarr: "↑", darr: "↓", middot: "·", hellip: "…", times: "×", copy: "©", reg: "®", trade: "™", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", bull: "•", check: "✓", le: "≤", ge: "≥", deg: "°", para: "¶", sect: "§" };

/** Text with its character references decoded; an unknown name is left as written. */
export function decodeEntities(s) {
  return String(s).replace(/&(#\d{1,7}|#x[0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});/g, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return Object.hasOwn(ENTITIES, e) ? ENTITIES[e] : m;
  });
}

// The attributes of one tag, from the text between its name and its '>'.
function parseAttrs(s) {
  const attrs = {};
  const re = /([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  for (let m; (m = re.exec(s)); ) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return attrs;
}

/** One linear pass from HTML to a small tree: { tag, attrs, children } and text strings. */
export function parseHtml(html) {
  const src = String(html);
  const root = { tag: "#root", attrs: {}, children: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  // Folded once, on the first raw element, with the same indexes as src (src/text-fold.js).
  let lower = null;
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { top().children.push(src.slice(i)); break; }
    if (lt > i) top().children.push(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) { const end = src.indexOf("-->", lt + 4); i = end < 0 ? src.length : end + 3; continue; }
    if (src[lt + 1] === "!" || src[lt + 1] === "?") { const end = src.indexOf(">", lt); i = end < 0 ? src.length : end + 1; continue; }
    const closing = src[lt + 1] === "/";
    let j = lt + (closing ? 2 : 1);
    const nameStart = j;
    while (j < src.length && /[A-Za-z0-9-]/.test(src[j])) j++;
    const name = src.slice(nameStart, j).toLowerCase();
    if (!name) { top().children.push("<"); i = lt + 1; continue; }
    // The tag's end: the first '>' outside a quoted attribute value.
    let q = null, k = j;
    for (; k < src.length; k++) {
      const c = src[k];
      if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === ">") break;
    }
    const inner = src.slice(j, k);
    i = k + 1;
    if (closing) {
      let d = stack.length - 1;
      while (d > 0 && stack[d].tag !== name) d--;
      if (d > 0) stack.length = d;
      continue;
    }
    const node = { tag: name, attrs: parseAttrs(inner), children: [] };
    top().children.push(node);
    if (RAW.has(name)) {
      const end = (lower ??= lowerSameLength(src)).indexOf(`</${name}`, i);
      const stop = end < 0 ? src.length : end;
      node.children.push(src.slice(i, stop));
      const gt = end < 0 ? -1 : src.indexOf(">", end);
      i = gt < 0 ? src.length : gt + 1;
      continue;
    }
    if (!VOID.has(name) && !inner.trimEnd().endsWith("/")) stack.push(node);
  }
  return root;
}

const classOf = (n) => ` ${n.attrs?.class || ""} `;
const skipped = (n) => typeof n !== "string" && (SKIP.has(n.tag) || n.attrs["data-md"] === "skip" || Object.hasOwn(n.attrs, "hidden") || classOf(n).includes(" ml-code-head "));
const hasBlock = (n) => typeof n !== "string" && !skipped(n) && n.children.some((c) => typeof c !== "string" && (BLOCK.has(c.tag) || hasBlock(c)));
const textOf = (n) => (typeof n === "string" ? decodeEntities(n) : skipped(n) ? "" : n.tag === "br" ? "\n" : n.children.map(textOf).join(""));
const longestRun = (s, ch) => { let run = 0, best = 0; for (const c of s) { run = c === ch ? run + 1 : 0; if (run > best) best = run; } return best; };
// A code block's label as a fence's language: the shell, a language, or a file's type.
const FENCE_LANGS = { curl: "sh", shell: "sh", bash: "sh", python: "python", node: "js", javascript: "js", typescript: "ts", json: "json" };
const FENCE_EXT = { mjs: "js", js: "js", ts: "ts", py: "python", sh: "sh", json: "json" };
function fenceInfo(label) {
  const l = String(label || "").trim().toLowerCase();
  if (Object.hasOwn(FENCE_LANGS, l)) return FENCE_LANGS[l];
  const ext = /^[\w-]{1,40}\.([a-z]{1,4})$/.exec(l)?.[1];
  return ext && Object.hasOwn(FENCE_EXT, ext) ? FENCE_EXT[ext] : "";
}
const fenceFor = (s) => "`".repeat(Math.max(3, longestRun(s, "`") + 1));

/**
 * The markdown of a rendered page's <main> (or of the whole document when it
 * has none). `baseUrl` and `pagePath` make every site link absolute, a
 * fragment link included.
 */
export function htmlToMarkdown(html, { baseUrl = "", pagePath = "/" } = {}) {
  const tree = parseHtml(html);
  const findMain = (n) => { if (typeof n === "string") return null; if (n.tag === "main") return n; for (const c of n.children) { const m = findMain(c); if (m) return m; } return null; };
  const start = findMain(tree) || tree;
  const href = (h) => {
    const v = String(h || "").trim();
    if (!v || /^(javascript|data|vbscript):/i.test(v)) return null;
    const abs = v.startsWith("#") ? `${baseUrl}${pagePath}${v}` : v.startsWith("/") && !v.startsWith("//") ? `${baseUrl}${v}` : v;
    return abs.replace(/[\s()<>]/g, (c) => encodeURIComponent(c));
  };

  function inline(nodes, ctx) {
    let out = "", prevEl = false;
    for (const n of nodes) {
      if (typeof n === "string") { out += decodeEntities(n).replace(/\s+/g, " "); prevEl = false; continue; }
      if (skipped(n)) continue;
      let piece;
      switch (n.tag) {
        case "br": piece = "  \n"; break;
        case "code": case "kbd": case "samp": {
          const t = textOf(n).replace(/\s+/g, " ");
          const f = "`".repeat(longestRun(t, "`") + 1);
          const pad = t.startsWith("`") || t.endsWith("`") ? " " : "";
          piece = t.trim() ? `${f}${pad}${t}${pad}${f}` : "";
          break;
        }
        case "strong": case "b": { const t = inline(n.children, ctx).trim(); piece = t ? `**${t}**` : ""; break; }
        case "em": case "i": { const t = inline(n.children, ctx).trim(); piece = t ? `*${t}*` : ""; break; }
        case "img": piece = n.attrs.alt || ""; break;
        case "a": { const t = inline(n.children, ctx).trim(); const u = href(n.attrs.href); piece = t && u ? `[${t}](${u})` : t; break; }
        default: piece = inline(n.children, ctx);
      }
      // Two elements side by side (a link, then its note in a <span>) read as two words.
      if (n.tag === "span" && prevEl && out && !/\s$/.test(out) && piece && !/^\s/.test(piece)) out += " ";
      out += piece;
      prevEl = true;
    }
    return out;
  }
  const clean = (s) => s.split("  \n").map((l) => l.replace(/[ \t]+/g, " ").trim()).join("  \n").trim();

  function blocks(nodes, ctx) {
    const out = [];
    let run = [];
    const flush = () => { const t = clean(inline(run, ctx)); if (t) out.push(t); run = []; };
    for (const n of nodes) {
      if (typeof n === "string" || (!BLOCK.has(n.tag) && !hasBlock(n))) { run.push(n); continue; }
      if (skipped(n)) continue;
      flush();
      const b = block(n, ctx);
      if (b) out.push(b);
    }
    flush();
    return out.join("\n\n");
  }

  function block(n, ctx) {
    const t = n.tag;
    if (/^h[1-6]$/.test(t)) {
      let text = clean(inline(n.children, ctx));
      if (!text) return "";
      if (ctx.link && !ctx.link.used) { ctx.link.used = true; text = `[${text}](${ctx.link.href})`; }
      return `${"#".repeat(Number(t[1]))} ${text}`;
    }
    if (t === "a") {
      const u = href(n.attrs.href);
      return blocks(n.children, u ? { ...ctx, link: { href: u, used: false } } : ctx);
    }
    if (t === "hr") return "---";
    if (t === "pre") {
      const body = textOf(n).replace(/^\n/, "").replace(/(?<!\s)\s+$/, "");
      if (!body) return "";
      const f = fenceFor(body);
      const info = fenceInfo(ctx.codeName);
      return `${f}${info}\n${body}\n${f}`;
    }
    if (t === "ul" || t === "ol") {
      const items = n.children.filter((c) => typeof c !== "string" && c.tag === "li" && !skipped(c));
      return items.map((li, k) => {
        const mark = t === "ol" ? `${k + 1}. ` : "- ";
        const body = blocks(li.children, ctx);
        return body ? mark + body.split("\n").join(`\n${" ".repeat(mark.length)}`) : "";
      }).filter(Boolean).join("\n");
    }
    if (t === "table") {
      const rows = [];
      const walk = (x) => { for (const c of x.children) if (typeof c !== "string" && !skipped(c)) { if (c.tag === "tr") rows.push(c); else if (c.tag !== "table") walk(c); } };
      walk(n);
      const cells = rows.map((r) => r.children.filter((c) => typeof c !== "string" && (c.tag === "td" || c.tag === "th")).map((c) => clean(inline(c.children, ctx)).replace(/\s*\n\s*/g, " ").replace(/[\\|]/g, "\\$&")));
      const width = Math.max(0, maxOf(cells.map((r) => r.length)));
      if (!width) return "";
      const line = (r) => `| ${Array.from({ length: width }, (_, k) => r[k] || "").join(" | ")} |`;
      return [line(cells[0]), `|${" --- |".repeat(width)}`, ...cells.slice(1).map(line)].join("\n");
    }
    if (t === "blockquote") { const b = blocks(n.children, ctx); return b ? b.split("\n").map((l) => `> ${l}`.trimEnd()).join("\n") : ""; }
    // A code block's wrapper names its language or file (codeBlock's data-name).
    const code = classOf(n).includes(" ml-code") && n.attrs["data-name"] ? { ...ctx, codeName: n.attrs["data-name"] } : ctx;
    return blocks(n.children, code);
  }

  return blocks(start.children, {}).replace(/\n{3,}/g, "\n\n").trim();
}

/** A converted page's copy: its <main> as markdown, and the line naming the page. */
export function pageMarkdownCopy(baseUrl, pagePath, html, title = "") {
  const md = htmlToMarkdown(html, { baseUrl, pagePath });
  const head = /^# /.test(md) ? "" : `# ${title || pagePath}\n\n`;
  return `${head}${md}\n\nPage: ${baseUrl}${pagePath}\n`;
}

/**
 * Register a converted page: the page itself (HTML, or its copy to an Accept
 * that prefers markdown) and its `.md` path. `render()` returns the page's
 * HTML; `htmlCache(res, maxAge, swr)` sets the page's cache headers.
 */
export function registerConvertedPage(app, { path, baseUrl, render, htmlCache, title = "" }) {
  if (!CONVERTED_DOC_PAGES.includes(path) && !CONVERTED_SITE_PAGES.includes(path)) throw new Error(`page-markdown: ${path} is not in CONVERTED_DOC_PAGES or CONVERTED_SITE_PAGES`);
  const mdPath = markdownPathOf(path);
  const copy = (req) => pageRenderCache.rendered(req, "markdown", path, () => pageMarkdownCopy(baseUrl, path, render(), title));
  app.get(mdPath, (req, res) => sendMarkdown(req, res, copy(req), { pagePath: path, canonical: `${baseUrl}${path}` }));
  app.get(path, (req, res) => {
    if (prefersMarkdown(req)) return sendMarkdown(req, res, copy(req), { negotiated: true, pagePath: path, canonical: `${baseUrl}${path}` });
    const html = pageRenderCache.rendered(req, "html", path, render);
    markHtmlWithMarkdown(res, path);
    return htmlCache(res, 300, 900).send(html);
  });
}
