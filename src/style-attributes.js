// A page body's style attributes, moved into the page's stylesheet, so the
// served markup carries none and a style-src-attr policy can be strict.
//
// moveStyleAttributes(html) renames each `style="..."` on an element to
// `data-style="..."` (the same text, so a selector that reads an attribute's
// text, such as [data-style*="border"], keeps working) and returns one rule
// per distinct value, keyed on that attribute:
//
//   [data-style="color:var(--ink)"]:not(#_s):not(#_s):not(#_s){color:var(--ink)}
//
// The three :not(#_s) give the rule the weight of three ids, above any rule
// the site writes, so it wins where the attribute won; an !important rule
// still wins over it, as it won over the attribute; a script that sets
// el.style still wins over it, as the attribute's own value is still the
// element's inline style. What differs: a script that clears el.style to
// reveal the rule's value (the attribute's value is no longer there to
// clear), so such an element is hidden with the `hidden` attribute instead.
//
// Only element tags are read: script, style, textarea and title bodies and
// comments pass through as they are. A value is moved only when it is plain
// declarations: one that holds a brace, an angle bracket, a backslash, a
// comment, an unknown character reference or an unbalanced quote stays where
// it is, so no value can end the rule or the style element it is written into.
// Each kind's closer is a fixed pattern, never one built from the page.
const RAW_CLOSE = new Map([
  ["script", /<\/script\s*>/gi],
  ["style", /<\/style\s*>/gi],
  ["textarea", /<\/textarea\s*>/gi],
  ["title", /<\/title\s*>/gi],
]);
// The spans passed through: a script, style, textarea or title element and a
// comment, each from its opening to its first closer. Found in one pass: an
// opening with no closer after it means no later opening of that kind has one
// either, so it is not looked for again.
function* rawSpans(src) {
  const RAW_OPEN = /<(?:(script|style|textarea|title)\b[^<>]*>|!--)/gi;
  const unclosed = new Set();
  let m;
  while ((m = RAW_OPEN.exec(src))) {
    const kind = m[1] ? m[1].toLowerCase() : "!--";
    const after = m.index + m[0].length;
    let end = -1;
    if (!unclosed.has(kind)) {
      if (kind === "!--") { const at = src.indexOf("-->", after); if (at >= 0) end = at + 3; }
      else { const close = RAW_CLOSE.get(kind); close.lastIndex = after; const c = close.exec(src); if (c) end = c.index + c[0].length; }
      if (end < 0) unclosed.add(kind);
    }
    if (end < 0) { RAW_OPEN.lastIndex = m.index + 1; continue; }
    yield { index: m.index, text: src.slice(m.index, end) };
    RAW_OPEN.lastIndex = end;
  }
}
// A start tag, its attributes read one by one, so text inside another
// attribute's quoted value (an example payload that holds "style=") is never
// taken for an attribute. An attribute name holds no "<", so a tag that never
// closes is read once up to the next one, and a run of spaces is read from its
// first: both read the page in one pass.
const TAG = /<[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/g;
const ATTRS = /(?<!\s)(\s+)([^\s"'<>\/=]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const REFS = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", "#39": "'", "#x27": "'", "#34": '"', "#x22": '"' };

// The attribute's value as the parser reads it, or null when it holds an
// ampersand that is not one of the few references the site's escaping writes.
function decode(value) {
  let bad = false;
  const out = value.replace(/&([^;&\s]*);?/g, (m, name) => {
    const k = name.toLowerCase();
    if (m.endsWith(";") && Object.hasOwn(REFS, k)) return REFS[k];
    bad = true;
    return m;
  });
  return bad ? null : out;
}

function balanced(s) {
  let q = "";
  for (const c of s) {
    if (q) { if (c === q) q = ""; }
    else if (c === '"' || c === "'") q = c;
  }
  return q === "";
}

// The value as a CSS string inside double quotes.
const cssString = (s) => s.replace(/[\\"]/g, (c) => `\\${c}`).replace(/\n/g, "\\a ").replace(/\r/g, "\\d ").replace(/\f/g, "\\c ");

function movable(decoded) {
  if (decoded == null) return false;
  if (!decoded.trim()) return false;
  if (/[{}<>\\]|\/\*|\*\//.test(decoded)) return false;
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(decoded)) return false;
  return balanced(decoded);
}

const STYLE_TEXT = /style/i;

export const STYLE_RULE_WEIGHT = ":not(#_s):not(#_s):not(#_s)";

// One tag's move, read from the tag's text alone: null when it keeps its
// attribute, else the tag with data-style, the value and its rule. A page's
// rows repeat the same tags, so each distinct tag (at most MOVED_TAG_MAX_CHARS
// long) is read once and kept; the output is the same as reading it again.
// At MOVED_TAGS_MAX distinct tags the kept set is emptied at once and starts
// again (never one dropped per tag read). What is kept is copied out of the
// page's text first, so a kept tag never holds a rendered page in memory.
const MOVED_TAGS_MAX = 4000;
const MOVED_TAG_MAX_CHARS = 512;
const movedTags = new Map();
const own = (s) => Buffer.from(s, "utf16le").toString("utf16le");
function readTag(tag) {
  if (/^<(?:html|head|body)\b/i.test(tag)) return null;
  const name = tag.match(/^<[a-zA-Z][a-zA-Z0-9-]*/)[0];
  const attrs = [...tag.slice(name.length).matchAll(ATTRS)];
  const lower = attrs.map((a) => a[2].toLowerCase());
  const at = lower.indexOf("style");
  if (at < 0 || lower.includes("data-style")) return null;
  const a = attrs[at];
  if (a[4] === undefined) return null; // only a double-quoted value is moved
  const decoded = decode(a[4]);
  if (!movable(decoded)) return null;
  const start = name.length + a.index;
  return {
    tag: `${tag.slice(0, start)}${a[1]}data-style${a[3]}"${a[4]}"${tag.slice(start + a[0].length)}`,
    decoded,
    rule: `[data-style="${cssString(decoded)}"]${STYLE_RULE_WEIGHT}{${decoded}}`,
  };
}
function movedTag(tag) {
  if (tag.length > MOVED_TAG_MAX_CHARS) return readTag(tag);
  const kept = movedTags.get(tag);
  if (kept !== undefined) return kept;
  const read = readTag(tag);
  const moved = read && { tag: own(read.tag), decoded: own(read.decoded), rule: own(read.rule) };
  if (movedTags.size >= MOVED_TAGS_MAX) movedTags.clear();
  movedTags.set(own(tag), moved);
  return moved;
}
/** The distinct tags read and kept (for a test). */
export const movedTagsKept = () => movedTags.size;

export function moveStyleAttributes(html, rules = new Map()) {
  const src = String(html ?? "");
  // A tag or a span whose text holds no "style" has no attribute to move, so
  // it is passed through unread (the same output, without reading its
  // attributes one by one).
  const moveTags = (chunk) => (!STYLE_TEXT.test(chunk) ? chunk : chunk.replace(TAG, (tag) => {
    if (!STYLE_TEXT.test(tag)) return tag;
    const moved = movedTag(tag);
    if (moved === null) return tag;
    if (!rules.has(moved.decoded)) rules.set(moved.decoded, moved.rule);
    return moved.tag;
  }));
  let out = "", last = 0;
  for (const m of rawSpans(src)) {
    out += moveTags(src.slice(last, m.index)) + m.text;
    last = m.index + m.text.length;
  }
  out += moveTags(src.slice(last));
  return { html: out, rules };
}

// The rules as one stylesheet text, in first-seen order.
export const styleRulesCss = (rules) => [...rules.values()].join("\n");
