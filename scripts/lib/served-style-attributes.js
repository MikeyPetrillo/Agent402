// The style attributes in a served HTML page, read the way the parser reads
// it: script, style, textarea and title bodies and comments are text, not
// tags, and an attribute is read one by one, so "style=" inside another
// attribute's value is never taken for one. Returns each attribute found as
// `<tag style="...">` (cut to 120 characters), in page order.
//
// The page policy applies no style attribute (style-src names hashes only,
// src/style-hash.js), so a served one is a refused style: test-csp-violations.js
// reads every page it loads with this.
export { STYLE_MARK_NAME } from "../../src/style-hash.js";

const RAW = /<(script|style|textarea|title)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi;
const TAG = /<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g;
const ATTR = /\s+([^\s"'<>\/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;

export function styleAttributesIn(html) {
  // The page's markup, read only for its attributes (never served): a raw
  // element keeps its opening tag (its own attributes count) and drops its
  // body, and a comment drops whole.
  const page = String(html);
  const parts = [];
  let last = 0;
  for (const m of page.matchAll(RAW)) {
    const open = /^<(script|style|textarea|title)\b[^>]*>/i.exec(m[0]);
    parts.push(page.slice(last, m.index), open ? open[0] : "");
    last = m.index + m[0].length;
  }
  parts.push(page.slice(last));
  const text = parts.join("");
  const out = [];
  for (const t of text.matchAll(TAG)) {
    for (const a of t[2].matchAll(ATTR)) {
      if (a[1].toLowerCase() === "style") { out.push(t[0].slice(0, 120)); break; }
    }
  }
  return out;
}
