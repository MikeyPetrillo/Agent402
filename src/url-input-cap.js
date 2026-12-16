// A URL a caller sends is at most URL_INPUT_MAX_CHARS characters.
//
// A tool or skill pack that takes a URL quotes it: in a step's error, in the
// pack's joined failure message, in a fetch's refusal. A 98,000-character URL
// was carried through six steps' messages and every scrub of them, holding the
// event loop for a fifth of a second on one request. No page address is that
// long (browsers, CDNs and this server's own answers bound a URL to a few
// thousand characters), so a longer one is refused as the caller's 400, with
// the field named, before any work: input-aliases.js shapeRefusal reads it,
// which the catalog's route, the paid gates' pre-check, the bespoke contents
// routes and the connector's free calls all call (the pdf, meta and
// screenshot routes read it directly).
//
// Read: every top-level field whose name says it holds URLs (`url`, `urls`,
// `imageUrl`, `callback_url`...), a string or a list of strings. A data: URL
// is a picture's bytes, not an address, and is bounded by each tool's own
// inline-size rule, so it is not read here.
//
// Pure module: no imports.

export const URL_INPUT_MAX_CHARS = 8192;
const URL_FIELD_RE = /^(?:urls?|[A-Za-z0-9_]*[a-z0-9](?:Urls?|URLs?)|[A-Za-z0-9_]*_urls?)$/;
const isDataUrl = (s) => /^\s*data:/i.test(s.slice(0, 64));

/** The field name that holds URLs, by its name. */
export function isUrlField(key) {
  return typeof key === "string" && URL_FIELD_RE.test(key);
}

/** { field, length } for the first URL field value over the cap, or null. */
export function overlongUrlAt(input, max = URL_INPUT_MAX_CHARS) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  for (const key of Object.keys(input)) {
    if (!isUrlField(key)) continue;
    const v = input[key];
    if (typeof v === "string") {
      if (v.length > max && !isDataUrl(v)) return { field: key, length: v.length };
    } else if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const e = v[i];
        if (typeof e === "string" && e.length > max && !isDataUrl(e)) return { field: `${key}[${i}]`, length: e.length };
      }
    }
  }
  return null;
}

/** The 400 message for an over-long URL in `input`, or null. */
export function overlongUrlRefusal(input, max = URL_INPUT_MAX_CHARS) {
  const at = overlongUrlAt(input, max);
  if (!at) return null;
  return `"${at.field}" is ${at.length.toLocaleString("en-US")} characters long; a URL may be at most ${max.toLocaleString("en-US")} characters`;
}
