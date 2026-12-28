// The request body a priced POST route publishes on /openapi.json, and the one
// reader every script uses to get it back.
//
// Most routes take JSON. A route whose discovery says bodyType "form-data"
// (the OpenAI transcription wire) takes multipart/form-data only, so its body
// is published under that media type: a buyer that follows the document sends
// what the route parses, and a JSON body there answers 400. The example keeps
// the route's discovery input, whose file part is a placeholder string naming
// the multipart part.
import { urlCapProperties } from "./url-input-cap.js";

/** Where the whole document is served; /openapi.json is the short one (src/openapi-compact.js). */
export const OPENAPI_FULL_PATH = "/openapi-full.json";
export const JSON_TYPE = "application/json";
export const MULTIPART_TYPE = "multipart/form-data";


// The pointer that stands in for a sample output too large for the 402. It is
// recognized by its note, never by a "truncated" field alone: a tool's own
// sample output often carries one (a paged list), and that is not the pointer.
// It names the whole document, and in a 402 the tool's own (withToolPointers);
// /openapi.json itself holds no answers (src/openapi-compact.js). The last form
// is what a server from before that split sends.
const EXAMPLE_POINTER_RE = /^full example(?:: \/openapi(?:\.json\?tool=[a-z0-9-]+|-full\.json)| in \/openapi\.json)$/;
export const isExamplePointerNote = (note) => typeof note === "string" && EXAMPLE_POINTER_RE.test(note);
export const examplePointer = () => ({ truncated: true, note: `full example: ${OPENAPI_FULL_PATH}` });
export const isExamplePointer = (ex) => !!ex && typeof ex === "object" && ex.truncated === true && isExamplePointerNote(ex.note);
// A long string of an input example gives way the same way, naming its length.
const SHORTENED_EXAMPLE_RE = /^<(\d+) characters; (?:the )?(full example.*)>$/;
/** The length a shortened example string states, or null when `v` is not one. */
export function shortenedExampleLength(v) {
  const m = typeof v === "string" ? SHORTENED_EXAMPLE_RE.exec(v) : null;
  return m && isExamplePointerNote(m[2].replace("example is in", "example in")) ? Number(m[1]) : null;
}
export const isShortenedExampleString = (v) => shortenedExampleLength(v) !== null;
/** A discovery block whose pointers name `slug`'s own document, a few KB. */
export function withToolPointers(v, slug) {
  if (typeof v === "string") return isExamplePointerNote(v) || isShortenedExampleString(v) ? v.replace(OPENAPI_FULL_PATH, `/openapi.json?tool=${slug}`) : v;
  if (Array.isArray(v)) return v.map((x) => withToolPointers(x, slug));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withToolPointers(x, slug)]));
  return v;
}

/** True when a tool's discovery block declares a multipart body. */
export const isMultipartDiscovery = (discovery) => discovery?.bodyType === "form-data";

/** The OpenAPI requestBody for a POST tool from its discovery block. A URL
 *  field states the URL cap every route enforces (src/url-input-cap.js). */
export function openapiRequestBody(discovery) {
  const props = urlCapProperties(discovery?.inputSchema?.properties ?? {});
  const required = discovery?.inputSchema?.required ?? [];
  const schema = { type: "object", properties: props, required: required.length ? required : undefined };
  const media = isMultipartDiscovery(discovery) ? MULTIPART_TYPE : JSON_TYPE;
  return { required: true, content: { [media]: { schema, example: discovery?.input ?? {} } } };
}

/** The request example an operation publishes and its media type, JSON first.
 *  `{ contentType, example, schema }`, or null when the operation has neither. */
export function requestExampleOf(op) {
  const content = op?.requestBody?.content;
  if (!content || typeof content !== "object") return null;
  for (const contentType of [JSON_TYPE, MULTIPART_TYPE]) {
    const media = content[contentType];
    if (media && typeof media === "object") return { contentType, example: media.example, schema: media.schema };
  }
  return null;
}

/** True when an operation's published body is multipart/form-data. */
export const isMultipartOperation = (op) => requestExampleOf(op)?.contentType === MULTIPART_TYPE;

/** A FormData body for a multipart example: the file bytes as the `file` part,
 *  every other scalar field of the example as a text part. */
export function multipartBodyFrom(fields, { bytes, type = "application/octet-stream", filename = "file" }) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type }), filename);
  for (const [k, v] of Object.entries(fields || {})) if (k !== "file" && v != null && typeof v !== "object") form.append(k, String(v));
  return form;
}
