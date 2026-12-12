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
  const text = String(html).replace(RAW, (m) => {
    // Keep the opening tag of a raw element (its own attributes count), drop its body.
    const open = m.match(/^<(script|style|textarea|title)\b[^>]*>/i);
    return open ? open[0] : "";
  });
  const out = [];
  for (const t of text.matchAll(TAG)) {
    for (const a of t[2].matchAll(ATTR)) {
      if (a[1].toLowerCase() === "style") { out.push(t[0].slice(0, 120)); break; }
    }
  }
  return out;
}
