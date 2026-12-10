// site-from-data: rows of data plus a page template in, a static site out as
// one zip. Pure code with no network, no key and no model: one page per row at
// a clean folder path (/<slug>/index.html, so its address needs no .html), each
// with its own title, meta description and canonical link read from named
// fields, plus index.html, sitemap.xml and robots.txt. Nothing is hosted.
//
// A row can never add markup: every value is HTML-escaped where the template
// puts it, a value in a link attribute (href, src, ...) whose address names a
// scheme other than http, https, mailto or tel is replaced by "#", and a
// placeholder where escaping cannot hold (inside a script or style element, an
// event handler or style attribute, an unquoted attribute value, or a tag
// itself, or inside svg, math, object, template or select; an address
// attribute other than a link's href or an image's src; any attribute of an
// element that loads code or changes the base, or of a <meta http-equiv>)
// refuses the template with a 400. The template is read where the HTML tokenizer reads it:
// a comment, a raw-text element and a character reference end where a browser
// ends them. Page paths are built from slugged
// values ([a-z0-9-] only), so no zip entry can leave the site's folder.
//
// Caps bound the work on any input: rows, fields, value and template sizes,
// placeholders, and the zip's size, each refused with a 400 or 413 naming it.
// The zip is written here (stored entries, CRC-32 from node:zlib): no new
// dependency.
import zlib from "node:zlib";
import { parseCsv } from "./kit.js";

export const SITE_LIMITS = Object.freeze({
  rows: 1000,
  fields: 64,
  valueChars: 5000,
  fieldNameChars: 64,
  templateChars: 50_000,
  cssChars: 20_000,
  placeholders: 200,
  csvChars: 100_000,
  patternChars: 200,
  baseUrlChars: 2048,
  siteTitleChars: 200,
  siteDescriptionChars: 500,
  langChars: 35,
  pathDepth: 6,
  slugChars: 80,
  zipBytes: 8 * 1024 * 1024,
});
const L = SITE_LIMITS;
export const ZIP_MIME = "application/zip";

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** HTML-escape text for an element body or a quoted attribute value. */
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);
const escapeXml = escapeHtml;

const FIELD_NAME = /^[A-Za-z0-9_][A-Za-z0-9_ .-]*$/;
// Attributes whose value is an address a browser loads or follows.
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "poster", "cite", "data", "background", "xlink:href", "ping", "manifest", "codebase", "longdesc", "srcset", "imagesrcset", "icon", "lowsrc", "dynsrc", "archive", "classid", "profile", "usemap"]);
const SAFE_SCHEMES = new Set(["http", "https", "mailto", "tel"]);
// The only address attributes a value may fill: a link a reader follows and an
// image a page shows. Every other address attribute (a script, a frame, a form,
// a preload, a media source) is refused, as is any attribute of an element that
// loads code or changes what relative addresses mean, and of a <meta http-equiv>.
const VALUE_URLS = new Set(["a href", "area href", "img src"]);
const CODE_TAGS = new Set(["script", "base", "link", "iframe", "frame", "frameset", "embed", "object", "applet", "portal"]);

// Read one {{ name }} at `i` (template[i] === "{"): { name, end } or null.
function placeholderAt(t, i) {
  if (t[i] !== "{" || t[i + 1] !== "{") return null;
  // Searched in a window the longest name fits, so a run of "{" stays linear.
  const rel = t.slice(i + 2, i + 2 + L.fieldNameChars + 10).indexOf("}}");
  if (rel < 0) return null;
  const close = i + 2 + rel;
  const name = t.slice(i + 2, close).trim();
  if (!name || name.length > L.fieldNameChars || !FIELD_NAME.test(name)) return null;
  return { name, end: close + 2 };
}

// The tokenizer's whitespace (a CR is read as a LF).
const isWs = (c) => c === " " || c === "\n" || c === "\t" || c === "\f" || c === "\r";
const isAlpha = (c) => c !== undefined && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z"));
const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
// Elements whose text the tokenizer reads as raw text (no tags, no comments):
// escaping does not hold inside them, so a placeholder there is refused.
const RAW_TEXT = new Set(["script", "style", "iframe", "noembed", "noframes", "noscript", "xmp", "plaintext"]);
// Elements whose text is read with character references but no tags: a value
// is text there, while the element's own text holds no "<".
const RCDATA = new Set(["textarea", "title"]);
// Elements no placeholder may be inside.
const OPAQUE = new Set(["svg", "math", "object", "template", "select"]);
// Elements inside which a browser may or may not switch to raw text for the
// elements above (foreign content reads them as markup; a select ignores some
// start tags): there, such an element must hold text only, so both readings
// agree on where it ends.
const UNCERTAIN = new Set(["svg", "math", "select"]);
const FOREIGN = new Set(["svg", "math"]);
// Inside svg or math: start tags that end it for HTML, and elements whose
// content is read as HTML.
const BREAKOUT = new Set(["b", "big", "blockquote", "body", "br", "center", "code", "dd", "div", "dl", "dt", "em", "embed", "h1", "h2", "h3", "h4", "h5", "h6", "head", "hr", "i", "img", "li", "listing", "menu", "meta", "nobr", "ol", "p", "pre", "ruby", "s", "small", "span", "strong", "strike", "sub", "sup", "table", "tt", "u", "ul", "var", "font"]);
const INTEGRATION = new Set(["foreignobject", "desc", "title", "mi", "mo", "mn", "ms", "mtext", "annotation-xml"]);

// "</name" followed by whitespace, "/" or ">" at k: an end tag the tokenizer
// reads as the end of a raw-text or RCDATA element.
function isEndTagAt(t, k, name) {
  if (t[k] !== "<" || t[k + 1] !== "/") return false;
  if (asciiLower(t.slice(k + 2, k + 2 + name.length)) !== name) return false;
  const c = t[k + 2 + name.length];
  return c !== undefined && (isWs(c) || c === "/" || c === ">");
}
function isStartNameAt(t, k, name) {
  if (t[k] !== "<") return false;
  if (asciiLower(t.slice(k + 1, k + 1 + name.length)) !== name) return false;
  const c = t[k + 1 + name.length];
  return c !== undefined && (isWs(c) || c === "/" || c === ">");
}
// Where a raw-text or RCDATA element's text ends: the index of its end tag's
// "<", or the template's end.
function rawEnd(t, from, tag) {
  if (tag === "plaintext") return t.length;
  if (tag === "script") return scriptEnd(t, from);
  for (let k = t.indexOf("</", from); k >= 0; k = t.indexOf("</", k + 1)) if (isEndTagAt(t, k, tag)) return k;
  return t.length;
}
// A script's text as the tokenizer reads it: "<!--" escapes it, a "<script"
// inside the escape double-escapes it (a "</script" there does not end the
// element), and "-->" leaves either escape.
function scriptEnd(t, from) {
  const n = t.length;
  let state = 0; // 0 data, 1 escaped, 2 double escaped
  for (let k = from; k < n;) {
    const c = t[k];
    if (c !== "<" && c !== "-") { k++; continue; }
    if (state === 0) {
      if (t.startsWith("<!--", k)) { state = 1; k += 2; continue; } // its dashes are read in the escape
      if (isEndTagAt(t, k, "script")) return k;
      k++; continue;
    }
    if (t.startsWith("-->", k)) { state = 0; k += 3; continue; }
    if (state === 1) {
      if (isEndTagAt(t, k, "script")) return k;
      if (isStartNameAt(t, k, "script")) { state = 2; k += 7; continue; }
    } else if (isEndTagAt(t, k, "script")) { state = 1; k += 8; continue; }
    k++;
  }
  return n;
}
// Where a comment opened at i ("<!--") ends, as the tokenizer reads it: at the
// first of "<!-->", "<!--->", "--!>" or "-->" (any run of dashes before it).
function commentEnd(t, i) {
  const n = t.length;
  const a = i + 4;
  if (t[a] === ">") return a + 1;
  if (t[a] === "-" && t[a + 1] === ">") return a + 2;
  for (let k = a; k < n;) {
    const d = t.indexOf("--", k);
    if (d < 0) return n;
    let e = d + 2;
    while (t[e] === "-") e++;
    if (t[e] === ">") return e + 1;
    if (t[e] === "!" && t[e + 1] === ">") return e + 2;
    k = e > d + 2 ? e - 1 : d + 1;
  }
  return n;
}
// Text with no "<" up to the element's end tag (or the template's end): read
// the same whether the element is raw text, RCDATA or markup.
function textOnlyBody(t, from, tag) {
  const k = t.indexOf("<", from);
  if (k < 0) return true;
  return tag !== "plaintext" && isEndTagAt(t, k, tag);
}

/** The template as segments: literal text, an escaped value in text or in a
 *  comment, or an attribute value holding values. It is read the way the HTML
 *  tokenizer reads it (comment ends, raw-text ends, foreign content), and
 *  refuses a placeholder where escaping cannot hold. One pass over the template. */
export function compileTemplate(t) {
  const segs = [];
  let lit = "";
  let count = 0;
  const names = new Set();
  const flush = () => { if (lit) { segs.push({ lit }); lit = ""; } };
  const refuse = (where) => bad(`"template": a {{placeholder}} ${where}, where an escaped value could still run or load code. Put values in text, in a link's href, in an image's src or in another quoted attribute value.`);
  const shape = (what) => bad(`"template": ${what}, where a browser and this tool could read the page differently.`);
  const take = (p) => { if (++count > L.placeholders) throw bad(`"template" holds more than ${L.placeholders} placeholders`); names.add(p.name); return p.name; };
  // svg, math, object, template and select elements open at this point.
  const open = [];
  const openCount = Object.create(null);
  const isOpen = (set) => { for (const s of set) if (openCount[s]) return true; return false; };
  const push = (tag) => { open.push(tag); openCount[tag] = (openCount[tag] || 0) + 1; };
  const popThrough = (tag) => {
    if (!openCount[tag]) return;
    const at = open.lastIndexOf(tag);
    for (let m = at; m < open.length; m++) openCount[open[m]]--;
    open.length = at;
  };
  const inside = () => `is inside a <${open[open.length - 1]}> element`;
  let i = 0;
  const n = t.length;
  while (i < n) {
    const c = t[i];
    if (c === "{") {
      const p = placeholderAt(t, i);
      if (p) {
        if (open.length) throw refuse(inside());
        // Right after "<", "</", "<!" or "<?", a value would open a tag.
        if (/<[/!?]?$/.test(t.slice(Math.max(0, i - 2), i))) throw refuse("comes right after \"<\"");
        flush(); segs.push({ text: take(p) }); i = p.end; continue;
      }
      lit += c; i++; continue;
    }
    if (c !== "<") { lit += c; i++; continue; }
    if (t.startsWith("<!--", i)) {
      const stop = commentEnd(t, i);
      // A comment's text is escaped, dashes and "!" too: a value cannot close it.
      let from = i;
      for (let j = i; j < stop;) {
        const p = t[j] === "{" ? placeholderAt(t, j) : null;
        if (p && p.end <= stop) {
          if (open.length) throw refuse(inside());
          lit += t.slice(from, j); flush(); segs.push({ comment: take(p) }); j = from = p.end; continue;
        }
        j++;
      }
      lit += t.slice(from, stop);
      i = stop;
      continue;
    }
    if (t.startsWith("<![CDATA[", i)) throw shape('a CDATA section ("<![CDATA[") is not supported');
    const next = t[i + 1];
    const endTag = next === "/" && isAlpha(t[i + 2]);
    if (!isAlpha(next) && !endTag) {
      if (next === "!" || next === "?" || (next === "/" && i + 2 < n && t[i + 2] !== ">")) {
        // A declaration or bogus comment: inert up to the first ">".
        const gt = t.indexOf(">", i + 2);
        const stop = gt < 0 ? n : gt + 1;
        for (let j = i + 2; j < stop; j++) {
          if (t[j] === "{" && placeholderAt(t, j)) throw refuse(j === i + 2 ? "comes right after \"<\"" : "is inside a \"<!\", \"<?\" or \"</\" declaration");
        }
        lit += t.slice(i, stop); i = stop; continue;
      }
      lit += c; i++; continue;
    }
    // A tag: its name up to whitespace, "/" or ">", then attributes up to ">".
    let j = i + (endTag ? 2 : 1);
    const nameStart = j;
    while (j < n && !isWs(t[j]) && t[j] !== "/" && t[j] !== ">") {
      if (t[j] === "{" && placeholderAt(t, j)) throw refuse("is inside a tag, outside a quoted attribute value");
      j++;
    }
    const tag = asciiLower(t.slice(nameStart, j));
    lit += t.slice(i, j);
    let selfClosing = false;
    const tagSegs = segs.length;
    let httpEquiv = false;
    while (j < n && t[j] !== ">") {
      if (t[j] === "{" && placeholderAt(t, j)) throw refuse("is inside a tag, outside a quoted attribute value");
      if (isWs(t[j]) || t[j] === "/") { selfClosing = t[j] === "/" && t[j + 1] === ">"; lit += t[j]; j++; continue; }
      // An attribute name (a leading "=" is part of it), then an optional value.
      const aStart = j;
      if (t[j] === "=") j++;
      while (j < n && !isWs(t[j]) && t[j] !== "/" && t[j] !== ">" && t[j] !== "=") {
        if (t[j] === "{" && placeholderAt(t, j)) throw refuse("is inside a tag, outside a quoted attribute value");
        j++;
      }
      const attr = asciiLower(t.slice(aStart, j));
      if (attr === "http-equiv") httpEquiv = true;
      lit += t.slice(aStart, j);
      let k = j;
      while (k < n && isWs(t[k])) k++;
      if (t[k] !== "=") continue;
      lit += t.slice(j, k + 1);
      j = k + 1;
      while (j < n && isWs(t[j])) { lit += t[j]; j++; }
      const q = t[j];
      if (q !== '"' && q !== "'") {
        // Unquoted: a value could add an attribute after a space.
        const vStart = j;
        while (j < n && !isWs(t[j]) && t[j] !== ">") {
          if (t[j] === "{" && placeholderAt(t, j)) throw refuse("is in an unquoted attribute value");
          j++;
        }
        lit += t.slice(vStart, j);
        continue;
      }
      const vEnd = t.indexOf(q, j + 1);
      const stop = vEnd < 0 ? n : vEnd;
      const parts = [];
      let vlit = "";
      for (let m = j + 1; m < stop;) {
        const p = t[m] === "{" ? placeholderAt(t, m) : null;
        if (p && p.end <= stop) {
          if (open.length) throw refuse(inside());
          if (/^on/.test(attr)) throw refuse(`is in the event handler attribute ${attr}`);
          if (attr === "style" || attr === "srcdoc") throw refuse(`is in the ${attr} attribute`);
          if (CODE_TAGS.has(tag)) throw refuse(`is in the <${tag}> element's attributes`);
          if (URL_ATTRS.has(attr) && !VALUE_URLS.has(`${tag} ${attr}`)) throw refuse(`is in the ${attr} attribute of <${tag}>`);
          if (vlit) { parts.push({ lit: vlit }); vlit = ""; }
          parts.push({ value: take(p) });
          m = p.end;
          continue;
        }
        vlit += t[m]; m++;
      }
      if (vlit) parts.push({ lit: vlit });
      if (parts.some((p) => p.value)) {
        flush();
        segs.push({ attr, quote: vEnd < 0 ? "" : q, open: q, parts, url: URL_ATTRS.has(attr) });
      } else lit += t.slice(j, vEnd < 0 ? n : vEnd + 1);
      j = vEnd < 0 ? n : vEnd + 1;
    }
    // A refresh's address or header is the page's, never a row's (the
    // attribute may come before or after http-equiv).
    if (tag === "meta" && httpEquiv && segs.slice(tagSegs).some((s) => s.attr)) throw refuse("is in a <meta http-equiv> element");
    if (j < n) { lit += ">"; j++; }
    i = j;
    if (endTag) {
      if (isOpen(FOREIGN) && (tag === "p" || tag === "br")) throw shape(`a </${tag}> inside <svg> or <math> ends it early`);
      if (OPAQUE.has(tag)) popThrough(tag);
      continue;
    }
    if (isOpen(FOREIGN) && BREAKOUT.has(tag)) throw shape(`a <${tag}> inside <svg> or <math> ends it early; close the <svg> or <math> element first`);
    if (isOpen(UNCERTAIN) && (RAW_TEXT.has(tag) || RCDATA.has(tag) || INTEGRATION.has(tag))) {
      if (!textOnlyBody(t, i, tag)) throw shape(`a <${tag}> inside <${open[open.length - 1]}> holds markup; it may hold text only`);
      continue; // text only: read the same as markup or as raw text
    }
    if (OPAQUE.has(tag)) {
      // A self-closed <svg/> or <math/> opens nothing.
      if (!(FOREIGN.has(tag) && selfClosing)) push(tag);
      continue;
    }
    if (RAW_TEXT.has(tag) || RCDATA.has(tag)) {
      const end = rawEnd(t, i, tag);
      const body = t.slice(i, end);
      const raw = RAW_TEXT.has(tag);
      let from = 0;
      for (let m = 0; m < body.length;) {
        const p = body[m] === "{" ? placeholderAt(body, m) : null;
        if (!p) { m++; continue; }
        if (raw || open.length) throw refuse(open.length ? inside() : `is inside a <${tag}> element`);
        if (body.includes("<")) throw refuse(`is inside a <${tag}> element whose text holds "<"`);
        lit += body.slice(from, m); flush(); segs.push({ text: take(p) }); m = from = p.end;
      }
      lit += body.slice(from);
      i = end;
      continue;
    }
  }
  flush();
  return { segs, names };
}

// A value for a link attribute: the address as the page holds it (the
// template's text with each value escaped), read as a browser reads it:
// character references decoded once, control characters and spaces dropped.
const NAMED_REFS = { colon: ":", tab: "\t", newline: "\n", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export const decodeRefs = (s) => s.replace(/&(?:#(?:[xX]([0-9a-fA-F]+)|([0-9]+));?|([A-Za-z]+);)/g, (m, hex, dec, name) => {
  if (name !== undefined) return NAMED_REFS[name.toLowerCase()] ?? m;
  const code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10);
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
});
function safeAddress(held) {
  const seen = asciiLower(decodeRefs(held).replace(/[\u0000- \u007f-\u009f]/g, ""));
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(seen);
  return !scheme || SAFE_SCHEMES.has(scheme[1]);
}

const valueOf = (row, name) => (Object.hasOwn(row, name) ? row[name] : "");
const escapeComment = (s) => escapeHtml(s).replace(/[-!]/g, (c) => (c === "-" ? "&#45;" : "&#33;"));

function render(compiled, row) {
  let out = "";
  for (const s of compiled.segs) {
    if (s.lit !== undefined) out += s.lit;
    else if (s.text !== undefined) out += escapeHtml(valueOf(row, s.text));
    else if (s.comment !== undefined) out += escapeComment(valueOf(row, s.comment));
    else {
      const held = s.parts.map((p) => (p.value ? escapeHtml(valueOf(row, p.value)) : p.lit)).join("");
      out += s.open + (!s.url || safeAddress(held) ? held : "#") + s.quote;
    }
  }
  return out;
}

// Letters NFKD cannot decompose, then marks dropped, then [a-z0-9-] only.
const TRANSLIT = { "ß": "ss", "æ": "ae", "ø": "o", "œ": "oe", "đ": "d", "ł": "l", "þ": "th", "ð": "d" };
// Trailing runs of one character, cut by a scan (a /x+$/ pattern retries from every run start).
const cutTrailing = (s, ch) => { let i = s.length; while (i > 0 && s[i - 1] === ch) i--; return s.slice(0, i); };

export function slugOf(v) {
  const slug = String(v).toLowerCase().replace(/[ßæøœđłþð]/g, (c) => TRANSLIT[c]).normalize("NFKD")
    .replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "");
  return cutTrailing(cutTrailing(slug, "-").slice(0, L.slugChars), "-");
}

/** The URL pattern as literal path text and field names. */
function compilePattern(raw) {
  const pattern = raw === undefined || raw === null || raw === "" ? "/{{slug}}/" : raw;
  if (typeof pattern !== "string") throw bad('"urlPattern" must be a string such as "/resorts/{{slug}}/"');
  if (pattern.length > L.patternChars) throw bad(`"urlPattern" is at most ${L.patternChars} characters`);
  const parts = [];
  const names = new Set();
  let lit = "";
  for (let i = 0; i < pattern.length;) {
    const p = pattern[i] === "{" ? placeholderAt(pattern, i) : null;
    if (p) { if (lit) parts.push({ lit }); lit = ""; parts.push({ field: p.name }); names.add(p.name); i = p.end; continue; }
    lit += pattern[i]; i++;
  }
  if (lit) parts.push({ lit });
  if (!names.size) throw bad('"urlPattern" needs at least one {{field}}, so each row gets its own page, e.g. "/{{slug}}/"');
  for (const p of parts) if (p.lit !== undefined && !/^[a-z0-9/_-]*$/.test(p.lit)) throw bad('"urlPattern" text may use only a-z, 0-9, "-", "_" and "/" around its {{fields}}');
  if (!pattern.startsWith("/") || !pattern.endsWith("/")) throw bad('"urlPattern" starts and ends with "/" (each page is a folder with its own index.html), e.g. "/{{slug}}/"');
  return { parts, names };
}

function pathOf(pattern, row, at) {
  let path = "";
  for (const p of pattern.parts) {
    if (p.lit !== undefined) { path += p.lit; continue; }
    const v = valueOf(row, p.field);
    const s = slugOf(v);
    if (!s) throw bad(`rows[${at}]: "${p.field}" gives no usable address (it needs letters or digits)`);
    path += s;
  }
  const segs = path.split("/").slice(1, -1);
  if (!segs.length || segs.length > L.pathDepth || segs.some((s) => !s || s === "." || s === ".." || !/^[a-z0-9_-]+$/.test(s))) {
    throw bad(`rows[${at}]: the page address "${path}" is not a clean folder path (1 to ${L.pathDepth} folders of a-z, 0-9, "-" and "_", no empty folder)`);
  }
  return path;
}

function scalarRow(raw, at, keys) {
  if (!isPlain(raw)) throw bad(`rows[${at}] must be an object of field values`);
  const out = Object.create(null);
  const own = Object.keys(raw);
  if (own.length > L.fields) throw bad(`rows[${at}] has more than ${L.fields} fields`);
  for (const k of own) {
    if (k.length > L.fieldNameChars) throw bad(`rows[${at}]: a field name is longer than ${L.fieldNameChars} characters`);
    const v = raw[k];
    if (v === null || v === undefined) { out[k] = ""; continue; }
    if (typeof v === "number" || typeof v === "boolean") { out[k] = String(v); continue; }
    if (typeof v !== "string") throw bad(`rows[${at}].${k.slice(0, 64)} must be a string, number or boolean`);
    if (v.length > L.valueChars) throw bad(`rows[${at}].${k.slice(0, 64)} is longer than ${L.valueChars} characters`);
    out[k] = v;
  }
  for (const k of own) keys.add(k);
  return out;
}

function rowsOf(input) {
  let rows = input.rows;
  let csv = input.csv;
  if (typeof rows === "string" && (csv === undefined || csv === null || csv === "")) { csv = rows; rows = undefined; }
  const hasRows = rows !== undefined && rows !== null;
  const hasCsv = typeof csv === "string" && csv !== "";
  if (hasRows && hasCsv) throw bad('Send "rows" (a JSON array of objects) or "csv" (CSV text with a header row), not both');
  if (!hasRows && !hasCsv) throw bad('"rows" is required: a JSON array of objects, one per page, or CSV text with a header row (also accepted as "csv")');
  if (csv !== undefined && csv !== null && typeof csv !== "string") throw bad('"csv" must be CSV text with a header row');
  if (hasCsv) {
    if (csv.length > L.csvChars) throw bad(`"csv" is at most ${L.csvChars.toLocaleString("en-US")} characters`);
    const table = parseCsv(csv.replace(/^﻿/, "")).filter((r) => r.some((c) => c !== ""));
    if (table.length < 2) throw bad('"csv" needs a header row and at least one row of values');
    const head = table[0].map((h) => h.trim());
    if (head.length > L.fields) throw bad(`"csv" has more than ${L.fields} columns`);
    if (head.some((h) => !h) || new Set(head).size !== head.length) throw bad('"csv": every header cell needs a name, and no two the same');
    if (table.length - 1 > L.rows) throw bad(`"csv" has more than ${L.rows} rows`, 413);
    rows = table.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
  }
  if (!Array.isArray(rows)) throw bad('"rows" must be a JSON array of objects, one per page');
  if (!rows.length) throw bad('"rows" needs at least one row');
  if (rows.length > L.rows) throw bad(`"rows" holds at most ${L.rows} rows`, 413);
  const keys = new Set();
  return { rows: rows.map((r, at) => scalarRow(r, at, keys)), keys };
}

function optString(input, name, max, fallback = "") {
  const v = input[name];
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v !== "string") throw bad(`"${name}" must be a string`);
  if (v.length > max) throw bad(`"${name}" is at most ${max} characters`);
  return v;
}

function baseUrlOf(raw) {
  if (typeof raw !== "string" || !raw.trim()) throw bad('"baseUrl" is required: the address the site will live at, e.g. "https://example.com", for the sitemap and canonical links');
  if (raw.length > L.baseUrlChars) throw bad(`"baseUrl" is at most ${L.baseUrlChars} characters`);
  let u;
  try { u = new URL(raw.trim()); } catch { throw bad('"baseUrl" must be an absolute http(s) address, e.g. "https://example.com"'); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw bad('"baseUrl" must be an http(s) address with no user name, query or fragment');
  return cutTrailing(u.href, "/");
}

// ── the zip: stored entries (no compression), CRC-32 from node:zlib ──────
// Fixed DOS date and time (1980-01-01 00:00), so the same input gives the
// same bytes.
export function zipStored(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = zlib.crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);       // version needed
    local.writeUInt16LE(0x0800, 6);   // UTF-8 names
    local.writeUInt16LE(0, 8);        // stored
    local.writeUInt16LE(0, 10);       // time
    local.writeUInt16LE(0x21, 12);    // date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(0, 10);
    head.writeUInt16LE(0, 12);
    head.writeUInt16LE(0x21, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(nameBuf.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    central.push(head, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const LANG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

function pageDocument({ lang, title, description, canonical, css, body }) {
  return `<!doctype html>\n<html lang="${escapeHtml(lang)}">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<title>${escapeHtml(title)}</title>\n` +
    (description ? `<meta name="description" content="${escapeHtml(description)}">\n` : "") +
    `<link rel="canonical" href="${escapeHtml(canonical)}">\n` +
    `<meta property="og:type" content="website">\n<meta property="og:title" content="${escapeHtml(title)}">\n` +
    (description ? `<meta property="og:description" content="${escapeHtml(description)}">\n` : "") +
    `<meta property="og:url" content="${escapeHtml(canonical)}">\n` +
    (css ? `<style>\n${css}\n</style>\n` : "") +
    `</head>\n<body>\n${body}\n</body>\n</html>\n`;
}

/** The call: input in, { __binary, contentType } out. */
export function buildSiteZip(input = {}) {
  if (!isPlain(input)) throw bad("The body must be a JSON object");
  const template = optString(input, "template", L.templateChars);
  if (!template) throw bad('"template" is required: the HTML of each page\'s body, with {{field}} where a row\'s value goes');
  const css = optString(input, "css", L.cssChars);
  if (/<\/style/i.test(css)) throw bad('"css" may not contain "</style"');
  const titleField = optString(input, "titleField", L.fieldNameChars, "title").trim();
  const descriptionField = optString(input, "descriptionField", L.fieldNameChars, "description").trim();
  const siteTitle = optString(input, "siteTitle", L.siteTitleChars, "Pages");
  const siteDescription = optString(input, "siteDescription", L.siteDescriptionChars);
  const lang = optString(input, "lang", L.langChars, "en");
  if (!LANG.test(lang)) throw bad('"lang" must be a language tag such as "en" or "en-US"');
  const baseUrl = baseUrlOf(input.baseUrl);
  const pattern = compilePattern(input.urlPattern);
  const compiled = compileTemplate(template);
  const { rows, keys } = rowsOf(input);
  const unknown = [...compiled.names, ...pattern.names].filter((n) => !keys.has(n));
  if (unknown.length) throw bad(`No row has the field${unknown.length > 1 ? "s" : ""} ${unknown.slice(0, 5).map((n) => `"${n}"`).join(", ")} that the template or urlPattern names. Row fields: ${[...keys].slice(0, 20).map((k) => `"${k.slice(0, 64)}"`).join(", ")}`);
  if (!keys.has(titleField)) throw bad(`No row has the title field "${titleField}" (set "titleField" to the field that holds each page's title)`);

  const files = [];
  const pages = [];
  const seen = new Map();
  let bytes = 0;
  const addFile = (name, text) => {
    const data = Buffer.from(text, "utf8");
    bytes += data.length + 2 * Buffer.byteLength(name) + 76;
    if (bytes > L.zipBytes) throw bad(`The site would be over ${L.zipBytes / (1024 * 1024)} MB; send fewer rows or a shorter template`, 413);
    files.push({ name, data });
  };
  rows.forEach((row, at) => {
    const path = pathOf(pattern, row, at);
    if (seen.has(path)) throw bad(`rows[${seen.get(path)}] and rows[${at}] both give the page address "${path}"; each row needs its own`);
    seen.set(path, at);
    const title = String(valueOf(row, titleField)).trim();
    if (!title) throw bad(`rows[${at}]: "${titleField}" is empty, and every page needs a title`);
    const description = String(valueOf(row, descriptionField)).trim();
    addFile(`${path.slice(1)}index.html`, pageDocument({ lang, title, description, canonical: `${baseUrl}${path}`, css, body: render(compiled, row) }));
    pages.push({ path, title });
  });
  const list = pages.map((p) => `<li><a href="${escapeHtml(p.path.slice(1))}">${escapeHtml(p.title)}</a></li>`).join("\n");
  addFile("index.html", pageDocument({ lang, title: siteTitle, description: siteDescription, canonical: `${baseUrl}/`, css, body: `<h1>${escapeHtml(siteTitle)}</h1>\n<ul>\n${list}\n</ul>` }));
  addFile("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    [`${baseUrl}/`, ...pages.map((p) => `${baseUrl}${p.path}`)].map((u) => `  <url><loc>${escapeXml(u)}</loc></url>`).join("\n") + "\n</urlset>\n");
  addFile("robots.txt", `User-agent: *\nAllow: /\n\nSitemap: ${baseUrl}/sitemap.xml\n`);
  return {
    __binary: zipStored(files),
    contentType: ZIP_MIME,
    headers: { "Content-Disposition": 'attachment; filename="site.zip"', "X-Site-Pages": String(pages.length) },
  };
}

export const SITE_FROM_DATA_TOOLS = [
  {
    route: "POST /api/site-from-data",
    name: "Static site from data (zip)",
    slug: "site-from-data",
    category: "conversion",
    price: "$0.003",
    description:
      `Build a static site zip from rows of data and a page template. Send "rows" (a JSON array of objects, or CSV text with a header row), a "template" (the HTML of each page's body, with {{field}} where a row's value goes), a "urlPattern" such as "/resorts/{{slug}}/" and the "baseUrl" the site will live at. The zip holds one page per row at a clean folder path (resorts/example-bay/index.html, so the address needs no .html), each with its own title, meta description, canonical link and share tags from "titleField" and "descriptionField", plus index.html linking every page, sitemap.xml and a robots.txt that allows all crawlers. Every value is HTML-escaped where it goes, a link or image address that would get a script address gets "#", and a template that puts a value inside a script, a style or an event handler, or in any other address that loads or submits (a script or stylesheet source, a base, a frame, a form action, a meta refresh), is refused, so a row's values are text and plain link or image addresses only. Up to ${L.rows.toLocaleString("en-US")} rows, ${L.valueChars.toLocaleString("en-US")} characters a value, a ${L.templateChars.toLocaleString("en-US")}-character template and an ${L.zipBytes / (1024 * 1024)} MB zip. Deterministic, no network; nothing is hosted.`,
    tags: ["static-site", "site-generator", "zip", "template", "csv", "json", "sitemap", "robots-txt", "programmatic-seo", "html"],
    mimeType: ZIP_MIME,
    // The sample the listing carries with X402_BINARY_LISTINGS=off (src/tool-media-type.js).
    legacyListingExample: { __note: "returns the site as a zip (Content-Type: application/zip)" },
    discovery: {
      bodyType: "json",
      // Listed everywhere but the 402, where they do not fit beside the listing text.
      listingOmitsInputs: ["csv", "descriptionField", "siteDescription", "css", "lang"],
      input: {
        rows: [
          { slug: "example-bay", name: "Example Bay", title: "Example Bay Resort", description: "Oceanfront rooms, two pools and a lazy river.", rate: "189" },
          { slug: "sample-cove", name: "Sample Cove Inn", title: "Sample Cove Inn", description: "A quiet inn two blocks from the beach.", rate: "129" },
        ],
        template: "<h1>{{name}}</h1>\n<p>{{description}}</p>\n<p>From ${{rate}} a night.</p>",
        urlPattern: "/resorts/{{slug}}/",
        baseUrl: "https://example.com",
        siteTitle: "Resorts",
      },
      inputSchema: {
        properties: {
          rows: { type: ["array", "string"], description: `One page per row: a JSON array of objects whose values are strings, numbers or booleans (up to ${L.rows.toLocaleString("en-US")} rows, ${L.fields} fields, ${L.valueChars.toLocaleString("en-US")} characters a value), or CSV text with a header row` },
          csv: { type: "string", description: `The rows as CSV text with a header row, in place of "rows" (up to ${L.csvChars.toLocaleString("en-US")} characters)` },
          template: { type: "string", description: `The HTML of each page's body. {{field}} is replaced by that field of the row, HTML-escaped; a field a row lacks is empty. A placeholder may sit in text or in a quoted attribute value, never inside a script or style element, an on... or style attribute, an unquoted value, an address attribute other than a link's href or an image's src, or any attribute of a script, base, link, frame, embed or <meta http-equiv> element. Up to ${L.templateChars.toLocaleString("en-US")} characters and ${L.placeholders} placeholders`, maxLength: L.templateChars },
          urlPattern: { type: "string", description: 'Each page\'s folder, starting and ending with "/", with at least one {{field}}; values are slugged to a-z, 0-9 and "-" (default "/{{slug}}/"). Every row must give its own address', maxLength: L.patternChars },
          baseUrl: { type: "string", description: "The http(s) address the site will live at, for the sitemap, robots.txt and canonical links", maxLength: L.baseUrlChars },
          titleField: { type: "string", description: 'The field holding each page\'s title (default "title"); every row needs one', maxLength: L.fieldNameChars },
          descriptionField: { type: "string", description: 'The field holding each page\'s meta description (default "description"); an empty one is left out', maxLength: L.fieldNameChars },
          siteTitle: { type: "string", description: 'The index page\'s title (default "Pages")', maxLength: L.siteTitleChars },
          siteDescription: { type: "string", description: "The index page's meta description (optional)", maxLength: L.siteDescriptionChars },
          css: { type: "string", description: `Optional CSS put in a <style> element on every page (up to ${L.cssChars.toLocaleString("en-US")} characters)`, maxLength: L.cssChars },
          lang: { type: "string", description: 'The pages\' language tag (default "en")', maxLength: L.langChars },
        },
        required: ["rows", "template", "baseUrl"],
      },
      output: { example: "(raw application/zip bytes, not JSON: index.html, sitemap.xml, robots.txt and resorts/<slug>/index.html for each row)" },
    },
    handler: (input) => buildSiteZip(input),
  },
];
