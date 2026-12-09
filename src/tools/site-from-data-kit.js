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
// itself) refuses the template with a 400. Page paths are built from slugged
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
// Elements whose text is not HTML: escaping does not hold inside them.
const RAW_TEXT = new Set(["script", "style", "iframe", "noembed", "noframes", "noscript", "xmp", "plaintext", "template", "object", "embed", "svg", "math"]);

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

/** The template as segments: literal text, an escaped value in text, or an
 *  attribute value holding values. Refuses a placeholder where escaping
 *  cannot hold. One pass over the template. */
export function compileTemplate(t) {
  const segs = [];
  let lit = "";
  let count = 0;
  const names = new Set();
  const flush = () => { if (lit) { segs.push({ lit }); lit = ""; } };
  const refuse = (where) => bad(`"template": a {{placeholder}} ${where}, where an escaped value could still run as code. Put values in text or in a quoted attribute value.`);
  const take = (p) => { if (++count > L.placeholders) throw bad(`"template" holds more than ${L.placeholders} placeholders`); names.add(p.name); return p.name; };
  let i = 0;
  const n = t.length;
  while (i < n) {
    const c = t[i];
    if (c === "{") {
      const p = placeholderAt(t, i);
      if (p) {
        // Right after "<", "</", "<!" or "<?", a value would open a tag.
        if (/<[/!?]?$/.test(t.slice(Math.max(0, i - 2), i))) throw refuse("comes right after \"<\"");
        flush(); segs.push({ text: take(p) }); i = p.end; continue;
      }
      lit += c; i++; continue;
    }
    if (c === "<" && t.startsWith("<!--", i)) {
      const end = t.indexOf("-->", i + 4);
      const stop = end < 0 ? n : end + 3;
      // A comment's text is escaped like any text: a value cannot close it.
      let from = i;
      for (let j = i; j < stop;) {
        const p = t[j] === "{" ? placeholderAt(t, j) : null;
        if (p && p.end <= stop) { lit += t.slice(from, j); flush(); segs.push({ text: take(p) }); j = from = p.end; continue; }
        j++;
      }
      lit += t.slice(from, stop);
      i = stop;
      continue;
    }
    if (c === "<" && /[A-Za-z/]/.test(t[i + 1] || "")) {
      // A tag: its name, then attributes up to ">".
      const closing = t[i + 1] === "/";
      let j = i + (closing ? 2 : 1);
      const nameStart = j;
      while (j < n && /[A-Za-z0-9:-]/.test(t[j])) j++;
      const tag = t.slice(nameStart, j).toLowerCase();
      lit += t.slice(i, j);
      while (j < n && t[j] !== ">") {
        if (t[j] === "{" && placeholderAt(t, j)) throw refuse("is inside a tag, outside a quoted attribute value");
        if (/\s|\//.test(t[j])) { lit += t[j]; j++; continue; }
        // An attribute name, then an optional value.
        const aStart = j;
        while (j < n && !/[\s/>=]/.test(t[j])) {
          if (t[j] === "{" && placeholderAt(t, j)) throw refuse("is inside a tag, outside a quoted attribute value");
          j++;
        }
        const attr = t.slice(aStart, j).toLowerCase();
        lit += t.slice(aStart, j);
        let k = j;
        while (k < n && /\s/.test(t[k])) k++;
        if (t[k] !== "=") continue;
        lit += t.slice(j, k + 1);
        j = k + 1;
        while (j < n && /\s/.test(t[j])) { lit += t[j]; j++; }
        const q = t[j];
        if (q !== '"' && q !== "'") {
          // Unquoted: a value could add an attribute after a space.
          const vStart = j;
          while (j < n && !/[\s>]/.test(t[j])) {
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
            if (/^on/.test(attr)) throw refuse(`is in the event handler attribute ${attr}`);
            if (attr === "style" || attr === "srcdoc") throw refuse(`is in the ${attr} attribute`);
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
      if (j < n) { lit += ">"; j++; }
      i = j;
      // Raw text: no placeholder until the element closes.
      if (!closing && RAW_TEXT.has(tag)) {
        const closeRe = new RegExp(`</${tag}`, "gi");
        closeRe.lastIndex = i;
        const end = closeRe.exec(t)?.index ?? -1;
        const body = end < 0 ? t.slice(i) : t.slice(i, end);
        for (let m = 0; m < body.length; m++) if (body[m] === "{" && placeholderAt(body, m)) throw refuse(`is inside a <${tag}> element`);
        lit += body;
        i += body.length;
      }
      continue;
    }
    lit += c; i++;
  }
  flush();
  return { segs, names };
}

// A value for a link attribute: the assembled address, judged as a browser
// reads it (control characters and spaces dropped, character references in
// the template's own text decoded).
const decodeRefs = (s) => s.replace(/&#(x[0-9a-f]{1,6}|\d{1,7});?/gi, (_, n) => {
  const code = n[0] === "x" || n[0] === "X" ? parseInt(n.slice(1), 16) : parseInt(n, 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}).replace(/&(colon|tab|newline);/gi, (_, w) => ({ colon: ":", tab: "\t", newline: "\n" })[w.toLowerCase()]);
function safeAddress(parts, row) {
  const raw = parts.map((p) => (p.value ? valueOf(row, p.value) : decodeRefs(p.lit))).join("");
  const seen = raw.replace(/[\u0000- \u007f-\u009f]/g, "").toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(seen);
  return !scheme || SAFE_SCHEMES.has(scheme[1]);
}

const valueOf = (row, name) => (Object.hasOwn(row, name) ? row[name] : "");

function render(compiled, row) {
  let out = "";
  for (const s of compiled.segs) {
    if (s.lit !== undefined) out += s.lit;
    else if (s.text !== undefined) out += escapeHtml(valueOf(row, s.text));
    else {
      const ok = !s.url || safeAddress(s.parts, row);
      out += s.open + (ok ? s.parts.map((p) => (p.value ? escapeHtml(valueOf(row, p.value)) : p.lit)).join("") : "#") + s.quote;
    }
  }
  return out;
}

// Letters NFKD cannot decompose, then marks dropped, then [a-z0-9-] only.
const TRANSLIT = { "ß": "ss", "æ": "ae", "ø": "o", "œ": "oe", "đ": "d", "ł": "l", "þ": "th", "ð": "d" };
export function slugOf(v) {
  return String(v).toLowerCase().replace(/[ßæøœđłþð]/g, (c) => TRANSLIT[c]).normalize("NFKD")
    .replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, L.slugChars).replace(/-+$/, "");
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
  if (raw.length > 2048) throw bad('"baseUrl" is at most 2048 characters');
  let u;
  try { u = new URL(raw.trim()); } catch { throw bad('"baseUrl" must be an absolute http(s) address, e.g. "https://example.com"'); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw bad('"baseUrl" must be an http(s) address with no user name, query or fragment');
  return u.href.replace(/\/+$/, "");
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
  const siteTitle = optString(input, "siteTitle", 200, "Pages");
  const siteDescription = optString(input, "siteDescription", 500);
  const lang = optString(input, "lang", 35, "en");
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
      `Build a static site zip from rows of data and a page template. Send "rows" (a JSON array of objects, or CSV text with a header row), a "template" (the HTML of each page's body, with {{field}} where a row's value goes), a "urlPattern" such as "/resorts/{{slug}}/" and the "baseUrl" the site will live at. The zip holds one page per row at a clean folder path (resorts/crown-reef/index.html, so the address needs no .html), each with its own title, meta description, canonical link and share tags from "titleField" and "descriptionField", plus index.html linking every page, sitemap.xml and robots.txt. Every value is HTML-escaped where it goes, a link attribute that would get a script address gets "#", and a template that puts a value inside a script, a style or an event handler is refused, so a row can never add code. Up to ${L.rows.toLocaleString("en-US")} rows, ${L.valueChars.toLocaleString("en-US")} characters a value, a ${L.templateChars.toLocaleString("en-US")}-character template and an ${L.zipBytes / (1024 * 1024)} MB zip. Deterministic, no network; nothing is hosted.`,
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
          { slug: "crown-reef", name: "Crown Reef", title: "Crown Reef Resort", description: "Oceanfront rooms, two pools and a lazy river.", rate: "189" },
          { slug: "sea-glass", name: "Sea Glass Inn", title: "Sea Glass Inn", description: "A quiet inn two blocks from the beach.", rate: "129" },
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
          template: { type: "string", description: `The HTML of each page's body. {{field}} is replaced by that field of the row, HTML-escaped; a field a row lacks is empty. A placeholder may sit in text or in a quoted attribute value, never inside a script or style element, an on... or style attribute, or an unquoted value. Up to ${L.templateChars.toLocaleString("en-US")} characters and ${L.placeholders} placeholders` },
          urlPattern: { type: "string", description: 'Each page\'s folder, starting and ending with "/", with at least one {{field}}; values are slugged to a-z, 0-9 and "-" (default "/{{slug}}/"). Every row must give its own address' },
          baseUrl: { type: "string", description: "The http(s) address the site will live at, for the sitemap, robots.txt and canonical links" },
          titleField: { type: "string", description: 'The field holding each page\'s title (default "title"); every row needs one' },
          descriptionField: { type: "string", description: 'The field holding each page\'s meta description (default "description"); an empty one is left out' },
          siteTitle: { type: "string", description: 'The index page\'s title (default "Pages")' },
          siteDescription: { type: "string", description: "The index page's meta description (optional)" },
          css: { type: "string", description: `Optional CSS put in a <style> element on every page (up to ${L.cssChars.toLocaleString("en-US")} characters)` },
          lang: { type: "string", description: 'The pages\' language tag (default "en")' },
        },
        required: ["rows", "template", "baseUrl"],
      },
      output: { example: "(raw application/zip bytes, not JSON: index.html, sitemap.xml, robots.txt and resorts/<slug>/index.html for each row)" },
    },
    handler: (input) => buildSiteZip(input),
  },
];
