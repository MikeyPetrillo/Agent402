// The one rule that reads a percent-escaped path template back as written.
//
// A seller's manifest that names a templated route ("/v1/orders/{order_id}/pay")
// reaches us through new URL(), which escapes the braces
// ("/v1/orders/%7Border_id%7D/pay"), while its OpenAPI keeps the path as
// written; the two descriptions of one route were then keyed apart and listed
// as two rows. Only a whole path segment that is exactly "%7B<name>%7D" is
// read back, where <name> is 1 to 40 letters, digits, "_" or "-" (starting
// with a letter, digit or "_"): no other escape is ever decoded, so a "%2F"
// never becomes a slash, a segment holding any other escape, a dot or part of
// a word stays as written, and two routes that differ in any byte but the
// braces stay apart. A client sends "{" as "%7B" anyway, so the two spellings
// name one request on the wire.
const ESCAPED_TEMPLATE_SEGMENT = /^%7[Bb]([A-Za-z0-9_][A-Za-z0-9_-]{0,39})%7[Dd]$/;
const ESCAPED_OPEN = /%7[Bb]/;

/** `path` (a URL path, no query) with each whole segment "%7B<name>%7D" read
 *  as "{<name>}"; every other byte as written. "" for a missing path. */
export function unescapeTemplateSegments(path) {
  const s = typeof path === "string" ? path : (path == null ? "" : String(path));
  if (!ESCAPED_OPEN.test(s)) return s;
  return s.split("/").map((seg) => {
    const m = seg.length <= 46 ? ESCAPED_TEMPLATE_SEGMENT.exec(seg) : null;
    return m ? `{${m[1]}}` : seg;
  }).join("/");
}
