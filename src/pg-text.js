// What Postgres takes as text: no imports, so a worker thread can load it alone.
//
// ---- text Postgres refuses ----------------------------------------------------
// Postgres stores no NUL (U+0000) in text or jsonb, and jsonb refuses a lone
// UTF-16 surrogate written as an escape; SQLite and the JSON files took both.
// Every parameter is cleaned here, once, before it is sent: a raw NUL is
// dropped, a lone surrogate becomes U+FFFD, and in JSON text the escape
// \u0000 is dropped and an escaped lone surrogate becomes \ufffd. Escapes are
// read pairwise, so an escaped backslash followed by "u0000" is left alone.
const JSON_BAD_ESC = /\\u(?:0000|[dD][89a-fA-F][0-9a-fA-F]{2})/;
const JSON_ESC_TOKENS = /\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})|\\[\s\S]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
function cleanJsonEscapes(s) {
  return s.replace(JSON_ESC_TOKENS, (m, hi, _lo, bad) => {
    if (hi) return m; // an escaped surrogate pair is one valid character
    if (bad !== undefined) return bad === "0000" ? "" : "\\ufffd";
    return m;
  });
}
/** A string as Postgres will take it (see above). Exported for stores that build SQL text themselves.
 *  `json: false` leaves JSON escapes alone: a TEXT column stores the six characters \u0000 as typed. */
export function cleanPgText(s, { json = true } = {}) {
  if (typeof s !== "string") return s;
  let out = s;
  if (out.indexOf("\u0000") !== -1) out = out.replaceAll("\u0000", "");
  if (typeof out.isWellFormed === "function" ? !out.isWellFormed() : LONE_SURROGATE.test(out)) {
    out = typeof out.toWellFormed === "function" ? out.toWellFormed() : out.replace(LONE_SURROGATE, "\ufffd");
  }
  if (json && out.indexOf("\\u") !== -1 && JSON_BAD_ESC.test(out)) {
    const c = out.trimStart()[0];
    if (c === "{" || c === "[" || c === "\"") out = cleanJsonEscapes(out);
  }
  return out;
}
/** Whether cleanPgText could change this JSON text (false: it returns the text
 *  as given). Conservative: a candidate escape that cleaning would keep still
 *  reads true. A caller that checks a long text in pieces cuts it never
 *  between the two halves of a surrogate pair, and overlaps each piece with
 *  the five characters before it (an escape is six). */
export function pgJsonTextMayChange(s) {
  if (typeof s !== "string") return true;
  if (s.indexOf("\u0000") !== -1) return true;
  if (typeof s.isWellFormed === "function" ? !s.isWellFormed() : LONE_SURROGATE.test(s)) return true;
  return s.indexOf("\\u") !== -1 && JSON_BAD_ESC.test(s);
}
