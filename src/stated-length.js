// The text length a tool states, held to the request body its parser takes.
//
// A length counts characters; the parser counts the bytes of the JSON request.
// Text in Chinese, Japanese or Korean takes three bytes a character, and JSON
// escaping makes a quote or a line break two, so a length is one the parser
// always takes only at BYTES_PER_CHAR times it. Where it is not (the
// proof-of-work tools, whose unpaid bodies are never read past the global
// limit), the request's own limit is stated beside it: withRequestLimit, for
// every tool by this property and never tool by tool.
import { maxOf } from "./spread-safe.js";
import { beforeAttributions } from "./data-attribution.js";

export const BYTES_PER_CHAR = 3;
const LEAST = 30_000; // shorter lengths fit any body
const LENGTH_RE = /(\d{2,3}(?:,\d{3})+|\d{5,8})[ -](?:characters|chars|bytes)\b/gi;

/** The longest text length `text` states, 0 when none. */
export const statedIn = (text) => Math.max(0, maxOf([...String(text ?? "").matchAll(LENGTH_RE)].map((m) => Number(m[1].replace(/,/g, "")))));
const fieldMax = (p) => Math.max(statedIn(p?.description), Number(p?.maxLength) || 0);
/** The longest text length a field of an input schema states, at any depth. */
export function statedMaxOf(schema) {
  if (!schema || typeof schema !== "object") return 0;
  const under = [...Object.values(schema.properties || {}), ...(schema.items ? [schema.items] : [])];
  return Math.max(fieldMax(schema), maxOf(under.map(statedMaxOf)));
}
/** Whether a body of `maxBytes` always takes a text of `chars` characters. */
export const fitsBody = (chars, maxBytes) => chars < LEAST || chars * BYTES_PER_CHAR <= maxBytes;

const kb = (n) => `${Math.floor(n / 1024)} KB`;
export const requestLimitSentence = (maxBytes) => `The whole request is at most ${kb(maxBytes)}.`;
const says = (text, maxBytes) => String(text ?? "").includes(kb(maxBytes));
const ended = (t) => (!t || /[.!?]$/.test(t) ? t : `${t}.`);

/** `def` with the request's limit stated beside each length its body may not hold. */
export function withRequestLimit(def, maxBytes) {
  const note = requestLimitSentence(maxBytes);
  const walk = (s) => {
    if (!s || typeof s !== "object") return s;
    const out = { ...s };
    if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, walk(v)]));
    if (s.items) out.items = walk(s.items);
    if (!fitsBody(fieldMax(s), maxBytes) && !says(s.description, maxBytes)) out.description = `${ended(s.description || "")} ${note}`.trim();
    return out;
  };
  const schema = def.discovery?.inputSchema;
  if (schema && !fitsBody(statedMaxOf(schema), maxBytes)) def.discovery = { ...def.discovery, inputSchema: walk(schema) };
  if (!fitsBody(statedIn(def.description), maxBytes) && !says(def.description, maxBytes)) def.description = beforeAttributions(def.description, note);
  return def;
}
