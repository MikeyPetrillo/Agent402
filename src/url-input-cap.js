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
// `imageUrl`, `callback_url`...), a string or a list of strings. A string in
// a plural field (`urls`, `pageUrls`, `image_urls`) may be a newline- or
// comma-separated list (skill-content-extraction documents that form), so
// each URL in it is held to the cap, never the list's whole length. A data:
// URL is a picture's bytes, not an address, and is bounded by each tool's own
// inline-size rule, so it is not read here.
//
// Pure module: no imports.

export const URL_INPUT_MAX_CHARS = 8192;
// A list of URLs sent as one string is walked part by part, so its whole
// length is bounded first, in constant time: a list longer than this is
// refused before any part is read, so a body of megabytes is never walked.
export const URL_LIST_MAX_CHARS = 20 * URL_INPUT_MAX_CHARS;
const URL_FIELD_RE = /^(?:urls?|[A-Za-z0-9_]*[a-z0-9](?:Urls?|URLs?)|[A-Za-z0-9_]*_urls?)$/;
const PLURAL_URL_FIELD_RE = /(?:urls|URLs)$/;
const isDataUrl = (s) => /^\s*data:/i.test(s.slice(0, 64));

/** The field name that holds URLs, by its name. */
export function isUrlField(key) {
  return typeof key === "string" && URL_FIELD_RE.test(key);
}

// The longest URL in a newline- or comma-separated list, in one pass: the
// parts are the runs between whitespace and commas, as the packs split them
// (skill-runner.js firstUrl). A data: URL carries its own comma, so a part
// that starts one runs to the next whitespace and is not read.
function longestListedUrl(v) {
  // JavaScript's \s, the class the packs split on: tab to carriage return and
  // space, then the Unicode spaces above 127.
  let longest = 0;
  const isSpace = (at) => {
    const k = v.charCodeAt(at);
    return (k >= 9 && k <= 13) || k === 32 || (k > 127 && /\s/.test(v[at]));
  };
  for (let i = 0; i < v.length;) {
    if (v.charCodeAt(i) === 44 || isSpace(i)) { i++; continue; }
    const data = isDataUrl(v.slice(i, i + 64));
    let j = i;
    while (j < v.length && !isSpace(j) && (data || v.charCodeAt(j) !== 44)) j++;
    if (!data && j - i > longest) longest = j - i;
    i = j;
  }
  return longest;
}

// A value as String() reads it; one that String() cannot read fails the
// consumer's own read the same way, so it is not read here.
function stringOf(v) {
  try { return String(v); } catch { return ""; }
}

/** { field, length, listed? } for the first URL field value over the cap, or null. */
export function overlongUrlAt(input, max = URL_INPUT_MAX_CHARS) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  for (const key of Object.keys(input)) {
    if (!isUrlField(key)) continue;
    const v = input[key];
    if (typeof v === "string") {
      if (v.length <= max || isDataUrl(v)) continue;
      if (!PLURAL_URL_FIELD_RE.test(key)) return { field: key, length: v.length };
      if (v.length > URL_LIST_MAX_CHARS) return { field: key, length: v.length, list: true };
      const longest = longestListedUrl(v);
      if (longest > max) return { field: key, length: longest, listed: true };
    } else if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const e = v[i];
        if (typeof e === "string") {
          if (e.length > max && !isDataUrl(e)) return { field: `${key}[${i}]`, length: e.length };
        } else if (e && typeof e === "object") {
          // A list inside the list: the packs read the field as String(value)
          // (skill-runner.js firstUrl), which joins it with commas, so it is
          // read here the same way, as a list string.
          const s = stringOf(e);
          if (s.length > URL_LIST_MAX_CHARS) return { field: `${key}[${i}]`, length: s.length, list: true };
          const longest = longestListedUrl(s);
          if (longest > max) return { field: `${key}[${i}]`, length: longest, listed: true };
        }
      }
    }
  }
  return null;
}

/** The 400 message for an over-long URL in `input`, or null. */
export function overlongUrlRefusal(input, max = URL_INPUT_MAX_CHARS) {
  const at = overlongUrlAt(input, max);
  if (!at) return null;
  const n = at.length.toLocaleString("en-US");
  if (at.list) return `"${at.field}" is ${n} characters long; a list of URLs sent as one string may be at most ${URL_LIST_MAX_CHARS.toLocaleString("en-US")} characters`;
  const lead = at.listed ? `"${at.field}" holds a URL ${n} characters long` : `"${at.field}" is ${n} characters long`;
  return `${lead}; a URL may be at most ${max.toLocaleString("en-US")} characters`;
}

// The cap stated where a caller reads a field's schema (/openapi.json): a URL
// field that takes no data: URL (its text names none) publishes maxLength
// URL_INPUT_MAX_CHARS, or keeps a tighter one it already states. A list of
// URLs states it on each item. A string in a plural field is a list of URLs
// (above), never one URL, so it states none; nor does a field that takes a
// data: URL, which the cap does not read.
const TAKES_DATA_URL_RE = /\bdata:/i;
const withCap = (schema, max) => (Number.isInteger(schema.maxLength) && schema.maxLength <= max ? schema : { ...schema, maxLength: max });

/** `schema` with the URL cap stated on it when field `key` holds URLs, else `schema` unchanged. */
export function urlCapSchema(key, schema, max = URL_INPUT_MAX_CHARS) {
  if (!isUrlField(key) || !schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  if (TAKES_DATA_URL_RE.test(String(schema.description ?? ""))) return schema;
  if (schema.type === "string") return PLURAL_URL_FIELD_RE.test(key) ? schema : withCap(schema, max);
  if (schema.type !== "array") return schema;
  // An item schema the field does not state reads as any value: maxLength
  // binds only a string, which is the one kind the cap reads.
  const items = schema.items === undefined ? {} : schema.items;
  if (!items || typeof items !== "object" || Array.isArray(items) || (items.type !== undefined && items.type !== "string") || TAKES_DATA_URL_RE.test(String(items.description ?? ""))) return schema;
  return { ...schema, items: withCap(items, max) };
}

/** An object schema's `properties` with the URL cap stated on each URL field (a new object; the input is not changed). */
export function urlCapProperties(props, max = URL_INPUT_MAX_CHARS) {
  if (!props || typeof props !== "object" || Array.isArray(props)) return props;
  let out = null;
  for (const [k, v] of Object.entries(props)) {
    const c = urlCapSchema(k, v, max);
    if (c !== v) (out ||= { ...props })[k] = c;
  }
  return out || props;
}
