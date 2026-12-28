// The seller's own published example request, used for the unpaid probes of
// that seller's own route (the quote probe, the paywall probe, the live check
// and the router's second opening request, src/router-probe.js) and for nothing else: as the JSON body of a POST, or as the query of a GET.
//
// A route that validates its input before its paywall answers a bare probe
// (no parameters, `{}`, or the name-shaped placeholders of probeBodyFor) with
// a 400, so the 402 that names its price and chains is never read. The
// seller's own example request is the one input that route is documented to
// accept. A paywall verdict records the route's URL without the query an
// example added.
//
// PRIVATE BY CONSTRUCTION. request-contract.js projects the shape and never the
// sample, for every projection. This module is the one private use of a
// sample: the example is read from the seller's document during a crawl into a
// Map handed to the probe. It is never put on a tool row, the crawl cache, an
// index row, a log line, an API, page or MCP answer, or an agent's
// context.
//
// One copy outlives the crawl, in process memory only: ProbeExampleMemo below
// keeps the last crawl's examples per seller origin (not the documents), so a
// later crawl answered 304 for the OpenAPI, and a re-registration re-price,
// probe with the same body the first crawl did. It is a module-private
// instance in x402-index.js: no exported binding, snapshot or replica path
// reads it, and it is bounded in bytes and emptied for an origin that is
// removed. A process restart drops it.
//
// A second copy, of paid POST routes' bodies alone, is a private record in the
// state database (src/seller-example-store.js: size, row and age bounds), read
// only for the router's second unpaid request to a seller that refused `{}`.
//
// Bounded: a JSON object only (never an array or a scalar), at most
// MAX_EXAMPLE_BYTES serialized and MAX_EXAMPLE_DEPTH deep, no
// prototype-addressing or credential-named key anywhere, at most MAX_EXAMPLES
// routes per seller; a query example is flat and bounded again
// (probeQueryFromExample). Anything
// outside the bounds is refused whole, never trimmed into something the seller
// did not write.

export const MAX_EXAMPLE_BYTES = 8 * 1024;
export const MAX_EXAMPLE_DEPTH = 6;
export const MAX_EXAMPLES = 500;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
// A key that names a credential: a seller that pasted a live key into its
// published example gets the example refused, never echoed back in a probe.
// Matched on the key lowercased with separators removed; a key such as
// `token` (a coin symbol on many routes) is not one.
const CREDENTIAL_KEYS = new Set([
  "apikey", "xapikey", "apisecret", "secret", "secretkey", "clientsecret", "password", "passwd", "passphrase",
  "privatekey", "accesstoken", "refreshtoken", "idtoken", "authtoken", "authorization", "bearer",
  "mnemonic", "seedphrase", "sessiontoken", "cookie", "xpayment", "paymentsignature",
]);
export function isCredentialKey(k) {
  return typeof k === "string" && CREDENTIAL_KEYS.has(k.toLowerCase().replace(/[^a-z0-9]/g, ""));
}
const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Depth counts containers: `{}` is depth 1, `{a:{}}` depth 2, `{a:[{}]}` depth 3.
function withinBounds(v, depth) {
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "object") return false;
  if (depth > MAX_EXAMPLE_DEPTH) return false;
  if (Array.isArray(v)) return v.every((x) => withinBounds(x, depth + 1));
  // Own keys only, the reserved names refused wherever they sit. JSON.parse
  // makes "__proto__" an own key, so this sees it.
  for (const k of Reflect.ownKeys(v)) {
    if (typeof k !== "string" || RESERVED.has(k) || isCredentialKey(k)) return false;
    if (!withinBounds(v[k], depth + 1)) return false;
  }
  return true;
}

/** The probe body for a seller example: its JSON text when the value is an
 *  object inside every bound, else null. */
export function boundedProbeExample(value) {
  if (!isRecord(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  if (!withinBounds(value, 1)) return null;
  let text;
  try { text = JSON.stringify(value); } catch { return null; }
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_EXAMPLE_BYTES) return null;
  return text;
}

/** The example request a manifest catalogue entry publishes: its payment
 *  block's `exampleRequest`, else the entry's own `exampleRequest` or
 *  `example`, else the discovery extension's input, else values the entry's
 *  input schema declares for its required fields (exampleFromJsonSchema).
 *  An example written as the whole request (`{ method, url, body }`, naming
 *  this entry's own path; requestEnvelopePart) gives its body or query, never
 *  itself. `path` and `origin` are the entry's route path and the seller's
 *  origin: without them no example is read as a request. Bounded; null when
 *  none passes. */
export function manifestEntryExample(raw, method = null, { path = null, origin = null } = {}) {
  if (!isRecord(raw)) return null;
  const pay = isRecord(raw.payment) ? raw.payment : null;
  const schema = isRecord(raw.input_schema) ? raw.input_schema : isRecord(raw.inputSchema) ? raw.inputSchema : null;
  for (const v of [pay ? pay.exampleRequest : undefined, raw.exampleRequest, raw.example, ...declaredInputExamples(raw, method)]) {
    const part = requestEnvelopePart(v, method, path, origin);
    if (part === ENVELOPE_EMPTY) continue;
    const text = boundedProbeExample(part === NOT_ENVELOPE ? v : part);
    if (text) return text;
  }
  return schema ? boundedProbeExample(exampleFromJsonSchema(schema, null)) : null;
}

// An example a seller wrote as the whole request rather than its input:
// `{ "method": "GET", "url": "https://host/route?a=1" }` or
// `{ "method": "POST", "url": "...", "content_type": "application/json", "body": {...} }`.
// Read literally it is sent as the body (or its keys as the query), which the
// route refuses, so the paywall is never read. It is read as a request only
// when every key is a request key and its URL (or path) names the entry's own
// path on the seller's own host; any other object is an input as before.
const ENVELOPE_KEYS = new Set(["method", "url", "path", "endpoint", "content_type", "contentType", "headers", "body", "query", "queryParams", "params"]);
const NOT_ENVELOPE = Symbol("not-envelope");
const ENVELOPE_EMPTY = Symbol("envelope-empty");
/** The input part of a request-shaped example for `method` (a GET's query
 *  as a flat object, a POST's body), NOT_ENVELOPE when `v` is not one, or
 *  ENVELOPE_EMPTY when it is one with nothing for this verb (or for another
 *  verb), so it is never sent as an input. Headers are never read. */
export function requestEnvelopePart(v, method, path, origin) {
  if (!isRecord(v) || typeof path !== "string" || !path || typeof origin !== "string" || !origin) return NOT_ENVELOPE;
  const keys = Object.keys(v);
  if (!keys.length || !keys.every((k) => ENVELOPE_KEYS.has(k))) return NOT_ENVELOPE;
  const locator = [v.url, v.endpoint, v.path].find((x) => typeof x === "string" && x);
  if (!locator) return NOT_ENVELOPE;
  let base, u;
  try { base = new URL(origin); u = new URL(locator, base); } catch { return NOT_ENVELOPE; }
  if (u.host.toLowerCase() !== base.host.toLowerCase() || probeExamplePath(u.pathname) !== probeExamplePath(path)) return NOT_ENVELOPE;
  if (Object.hasOwn(v, "method") && typeof v.method !== "string") return ENVELOPE_EMPTY;
  const asked = method ? String(method).toUpperCase() : null;
  const own = typeof v.method === "string" ? v.method.toUpperCase() : null;
  if (asked && own && asked !== own) return ENVELOPE_EMPTY;
  const verb = asked || own;
  const query = () => {
    for (const k of ["query", "queryParams", "params"]) if (isRecord(v[k])) return v[k];
    const out = {};
    for (const [k, val] of u.searchParams) {
      if (Object.hasOwn(out, k) || RESERVED.has(k)) return null;
      out[k] = val;
    }
    return Object.keys(out).length ? out : null;
  };
  const body = () => {
    if (isRecord(v.body)) return v.body;
    if (typeof v.body === "string" && v.body.length <= MAX_EXAMPLE_BYTES) {
      try { const b = JSON.parse(v.body); return isRecord(b) ? b : null; } catch { return null; }
    }
    return null;
  };
  const got = verb === "GET" || verb === "HEAD" ? query() : verb ? body() : (body() ?? query());
  return got ?? ENVELOPE_EMPTY;
}

const MAX_SCHEMA_FIELDS = 64;
const MAX_SCHEMA_DEPTH = 3;
/** One field's value as the seller's schema declares it: its `example`, the
 *  first of its `examples`, its `default`, its `const` or the first of its
 *  `enum`; for an object field, its own required fields the same way.
 *  undefined when the schema declares none: no value is ever made up. */
function declaredFieldValue(node, doc, depth) {
  const p = deref(node, doc);
  if (!p) return undefined;
  if (Object.hasOwn(p, "example")) return p.example;
  if (Array.isArray(p.examples) && p.examples.length) return p.examples[0];
  if (Object.hasOwn(p, "default")) return p.default;
  if (Object.hasOwn(p, "const")) return p.const;
  if (Array.isArray(p.enum) && p.enum.length) return p.enum[0];
  if (depth < MAX_SCHEMA_DEPTH && isRecord(p.properties)) {
    const inner = exampleFromJsonSchema(p, doc, depth + 1);
    if (inner) return inner;
  }
  return undefined;
}
/** An input built from a JSON Schema the seller published (an OpenAPI request
 *  body schema, a manifest entry's input schema): the schema's own `example`
 *  when it is an object, else each REQUIRED field's declared value
 *  (declaredFieldValue). Null when the schema names no required field, or any
 *  required field has no declared value, or a field name is reserved or names
 *  a credential: the probe then sends what it sent before. Unbounded here;
 *  every caller bounds the result (boundedProbeExample). */
export function exampleFromJsonSchema(schema, doc, depth = 1) {
  const s = deref(schema, doc);
  if (!s) return null;
  if (isRecord(s.example)) return s.example;
  const required = Array.isArray(s.required) ? s.required : [];
  const props = isRecord(s.properties) ? s.properties : null;
  if (!required.length || !props || required.length > MAX_SCHEMA_FIELDS) return null;
  const out = {};
  for (const name of required) {
    if (typeof name !== "string" || RESERVED.has(name) || isCredentialKey(name) || !Object.hasOwn(props, name)) return null;
    const val = declaredFieldValue(props[name], doc, depth);
    if (val === undefined) return null;
    out[name] = val;
  }
  return out;
}

/** The example input an entry declares in the discovery extension's shape:
 *  `extensions.bazaar.info.input` (and `discovery.input`), whose `queryParams`
 *  is a GET's example query and `body` a POST's example body, then
 *  `discovery.example`. The verb picks the part; an entry that names no verb
 *  offers the body first. */
function declaredInputExamples(raw, method) {
  const out = [];
  const ext = isRecord(raw.extensions) && isRecord(raw.extensions.bazaar) ? raw.extensions.bazaar : null;
  const info = ext && isRecord(ext.info) ? ext.info : null;
  const disc = isRecord(raw.discovery) ? raw.discovery : null;
  const m = method ? String(method).toUpperCase() : null;
  const parts = m === "GET" || m === "HEAD" ? ["queryParams"] : m ? ["body"] : ["body", "queryParams"];
  for (const input of [info ? info.input : null, disc ? disc.input : null]) {
    if (!isRecord(input)) continue;
    for (const part of parts) if (isRecord(input[part])) out.push(input[part]);
  }
  if (disc && Object.hasOwn(disc, "example")) out.push(disc.example);
  return out;
}

export const MAX_QUERY_PARAMS = 16;
export const MAX_QUERY_VALUE_CHARS = 256;
export const MAX_QUERY_CHARS = 2048;
const QUERY_NAME = /^[A-Za-z0-9_.\-[\]]{1,64}$/;
const queryNameOk = (k) => typeof k === "string" && QUERY_NAME.test(k) && !RESERVED.has(k) && !isCredentialKey(k);
const queryValueText = (x) => (typeof x === "string" ? x
  : typeof x === "number" && Number.isFinite(x) ? String(x)
    : typeof x === "boolean" ? String(x) : null);

/** A GET probe's query from an example (bounded JSON text): the [name, value]
 *  pairs to set, or null. Flat only: each value a string, a finite number or a
 *  boolean; each name a plain parameter name (no prototype or credential
 *  name); at most MAX_QUERY_PARAMS pairs, MAX_QUERY_VALUE_CHARS per value and
 *  MAX_QUERY_CHARS in all. `allow` (a Set of the names the route declares)
 *  keeps only the declared fields. Anything else refuses the example whole. */
export function probeQueryFromExample(text, { allow = null } = {}) {
  if (typeof text !== "string" || !text || text.length > MAX_EXAMPLE_BYTES) return null;
  let v;
  try { v = JSON.parse(text); } catch { return null; }
  if (boundedProbeExample(v) == null) return null;
  const pairs = [];
  let chars = 0;
  for (const k of Object.keys(v)) {
    if (!queryNameOk(k)) return null;
    const s = queryValueText(v[k]);
    if (s == null || s.length > MAX_QUERY_VALUE_CHARS) return null;
    if (allow instanceof Set && allow.size && !allow.has(k)) continue;
    pairs.push([k, s]);
    chars += encodeURIComponent(k).length + encodeURIComponent(s).length + 2;
    if (pairs.length > MAX_QUERY_PARAMS || chars > MAX_QUERY_CHARS) return null;
  }
  return pairs.length ? pairs : null;
}

/** The example query an OpenAPI GET operation publishes: each `in: query`
 *  parameter's `example`, else its schema's `example`, else the first of its
 *  `examples[*].value` (path-level parameters included, the operation's own
 *  winning by name). Bounded JSON text of the flat object, or null when no
 *  parameter carries one or the whole is outside the query bounds. */
export function openapiQueryExample(op, pathItem, doc) {
  if (!isRecord(op)) return null;
  const params = new Map();
  for (const list of [isRecord(pathItem) ? pathItem.parameters : null, op.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list.slice(0, 64)) {
      const p = deref(raw, doc);
      if (p && p.in === "query" && typeof p.name === "string") params.set(p.name, p);
    }
  }
  const out = {};
  let n = 0;
  for (const [name, p] of params) {
    let val;
    const schema = deref(p.schema, doc);
    if (Object.hasOwn(p, "example")) val = p.example;
    else if (schema && Object.hasOwn(schema, "example")) val = schema.example;
    else if (isRecord(p.examples)) {
      const first = Object.keys(p.examples)[0];
      const ex = first != null ? deref(p.examples[first], doc) : null;
      if (ex && Object.hasOwn(ex, "value")) val = ex.value;
    }
    // A required parameter with no example: the value its schema declares
    // (a default, a const, the first of its enum or examples), never one made up.
    if (val === undefined && p.required === true && schema) val = declaredFieldValue(schema, doc, MAX_SCHEMA_DEPTH);
    if (val === undefined) continue;
    if (!queryNameOk(name) || queryValueText(val) == null) return null;
    out[name] = val;
    if (++n > MAX_QUERY_PARAMS) return null;
  }
  if (!n) return null;
  const text = boundedProbeExample(out);
  return text && probeQueryFromExample(text) ? text : null;
}

// One local "#/..." reference, walked by own keys only, a few hops at most.
function deref(node, doc) {
  for (let hops = 0; hops < 4 && isRecord(node) && typeof node.$ref === "string"; hops++) {
    const ref = node.$ref;
    if (!ref.startsWith("#/")) return null;
    let cur = doc;
    for (const raw of ref.slice(2).split("/")) {
      const seg = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      if (RESERVED.has(seg) || !isRecord(cur) || !Object.hasOwn(cur, seg)) return null;
      cur = cur[seg];
    }
    node = cur;
  }
  return isRecord(node) ? node : null;
}

/** The example request an OpenAPI operation publishes for a JSON body:
 *  `requestBody.content["application/json"].example`, else the first of its
 *  `examples[*].value`, else the values its schema declares for its required
 *  fields (exampleFromJsonSchema). Bounded; null when none passes. */
export function openapiOperationExample(op, doc) {
  if (!isRecord(op)) return null;
  const rb = deref(op.requestBody, doc);
  const content = rb && isRecord(rb.content) ? rb.content : null;
  const media = content && Object.hasOwn(content, "application/json") ? deref(content["application/json"], doc) : null;
  if (!media) return null;
  if (Object.hasOwn(media, "example")) {
    const text = boundedProbeExample(media.example);
    if (text) return text;
  }
  if (isRecord(media.examples)) {
    const first = Object.keys(media.examples)[0];
    const ex = first != null ? deref(media.examples[first], doc) : null;
    if (ex && Object.hasOwn(ex, "value")) {
      const text = boundedProbeExample(ex.value);
      if (text) return text;
    }
  }
  // No example: the values the body schema declares for its required fields.
  return media.schema ? boundedProbeExample(exampleFromJsonSchema(media.schema, doc)) : null;
}

/** The path a probe example is matched on: the route without its query and
 *  without trailing slashes (the root stays "/"). The index keys a merge by
 *  pathname (mergeManifestIntoTools), so a row from OpenAPI or a registry may
 *  carry a query string, or a slash, the manifest entry did not. */
export function probeExamplePath(route) {
  const p = String(route ?? "").split("?")[0].split("#")[0].replace(/(?<!\/)\/+$/, "");
  return p || "/";
}

// A key is "<METHOD> <route>" (one example) or "<METHOD> ~<path>" (the same
// example's path alias). MAX_EXAMPLES bounds the examples, so each kind of key
// is counted on its own: the cap is MAX_EXAMPLES routes, not half that.
const isPathKey = (k) => k.charAt(k.indexOf(" ") + 1) === "~";
function keyCounts(map) {
  const c = { route: 0, path: 0 };
  for (const k of map.keys()) c[isPathKey(k) ? "path" : "route"]++;
  return c;
}
function addCounted(map, counts, k, v) {
  if (map.has(k)) return;
  const kind = isPathKey(k) ? "path" : "route";
  if (counts[kind] >= MAX_EXAMPLES) return;
  map.set(k, v);
  counts[kind]++;
}

/** Record one example under its route. First writer wins, so a seller's own
 *  manifest (read first) is preferred over its OpenAPI. Keys are
 *  "<METHOD> <route>", plus "* <route>" for an entry that names no verb; each
 *  is recorded under the exact route and under its normalized path. At most
 *  MAX_EXAMPLES examples (routes) are kept. */
export function noteProbeExample(map, method, route, text) {
  if (!(map instanceof Map) || !text || typeof route !== "string" || !route || route.startsWith("~")) return;
  const m = method ? String(method).toUpperCase() : "*";
  const exact = `${m} ${route}`;
  const counts = keyCounts(map);
  // A route past the cap is not recorded at all, alias included.
  if (!map.has(exact) && counts.route >= MAX_EXAMPLES) return;
  addCounted(map, counts, exact, text);
  addCounted(map, counts, `${m} ~${probeExamplePath(route)}`, text);
}

/** The example for a probe of `route` on `method`, or null: the exact route
 *  first, then the same path with any query string or trailing slash. */
export function probeExampleFor(map, method, route) {
  if (!(map instanceof Map) || !map.size) return null;
  const r = String(route || "");
  const m = String(method || "").toUpperCase();
  const p = `~${probeExamplePath(r)}`;
  return map.get(`${m} ${r}`) ?? map.get(`* ${r}`) ?? map.get(`${m} ${p}`) ?? map.get(`* ${p}`) ?? null;
}

/** Copy `from`'s entries into `into` where `into` has none (first writer
 *  wins), within MAX_EXAMPLES routes (and as many path aliases). Returns `into`. */
export function mergeProbeExamples(into, from) {
  if (!(into instanceof Map) || !(from instanceof Map)) return into;
  const counts = keyCounts(into);
  for (const [k, v] of from) {
    if (counts.route >= MAX_EXAMPLES && counts.path >= MAX_EXAMPLES) break;
    addCounted(into, counts, k, v);
  }
  return into;
}

/** The example body or query a live 402 publishes for its own route in the
 *  discovery extension (extensions.bazaar.info.input), or null. */
export function challengeExample(challenge, method) {
  return isRecord(challenge) && isRecord(challenge.extensions) ? manifestEntryExample({ extensions: challenge.extensions }, method) : null;
}

const mapBytes = (m) => {
  let n = 0;
  if (m instanceof Map) for (const [k, v] of m) n += Buffer.byteLength(k, "utf8") + Buffer.byteLength(v, "utf8");
  return n;
};

export const MEMO_MAX_BYTES = 8 * 1024 * 1024;
export const MEMO_MAX_ORIGIN_BYTES = 256 * 1024;
const MEMO_PARTS = Object.freeze(["manifest", "openapi", "live402"]);
const partsBytes = (e) => MEMO_PARTS.reduce((n, part) => n + mapBytes(e[part]), 0);

/**
 * The last crawl's examples per seller origin, in process memory only, split by
 * source: `manifest` (read from /.well-known/x402), `openapi` (from
 * /openapi.json) and `live402` (from a route's own 402, read by lookup() alone,
 * so a crawl probes with what the documents publish as before). Least recently written origin evicted first past
 * MEMO_MAX_BYTES; an origin whose examples exceed MEMO_MAX_ORIGIN_BYTES is not
 * kept. `onDrop(origin, part)` runs for each part that leaves (evicted or
 * refused), so the caller can make the next read of that document
 * unconditional: a 304 is then answered only while its examples are here.
 * Holds no document, no row and nothing else about the seller.
 */
export class ProbeExampleMemo {
  #byOrigin = new Map();
  #bytes = 0;
  #onDrop;
  #max;
  #maxOrigin;
  constructor({ onDrop = null, maxBytes = MEMO_MAX_BYTES, maxOriginBytes = MEMO_MAX_ORIGIN_BYTES } = {}) {
    this.#onDrop = typeof onDrop === "function" ? onDrop : null;
    this.#max = maxBytes;
    this.#maxOrigin = maxOriginBytes;
  }
  #drop(origin, e) {
    this.#byOrigin.delete(origin);
    this.#bytes -= e.bytes;
    if (this.#onDrop) for (const part of MEMO_PARTS) if (e[part]) { try { this.#onDrop(origin, part); } catch { /* best-effort */ } }
  }
  /** Replace one source's examples for an origin (an empty or null Map
   *  clears it). Returns false when they were not kept (over the per-origin
   *  bound); onDrop has then run for that part. */
  set(origin, part, examples) {
    if (typeof origin !== "string" || !MEMO_PARTS.includes(part)) return false;
    const cur = this.#byOrigin.get(origin);
    const next = { manifest: cur?.manifest ?? null, openapi: cur?.openapi ?? null, live402: cur?.live402 ?? null, bytes: 0 };
    next[part] = examples instanceof Map && examples.size ? new Map(examples) : null;
    next.bytes = partsBytes(next);
    let kept = true;
    if (next.bytes > this.#maxOrigin) {
      next[part] = null;
      next.bytes = partsBytes(next);
      kept = false;
      if (this.#onDrop) { try { this.#onDrop(origin, part); } catch { /* best-effort */ } }
    }
    if (cur) { this.#byOrigin.delete(origin); this.#bytes -= cur.bytes; }
    if (next.manifest || next.openapi || next.live402) {
      this.#byOrigin.set(origin, next);
      this.#bytes += next.bytes;
    }
    for (const [o, e] of this.#byOrigin) {
      if (this.#bytes <= this.#max || o === origin) break;
      this.#drop(o, e);
    }
    return kept;
  }
  /** One source's examples for an origin, or null. */
  get(origin, part) { return this.#byOrigin.get(origin)?.[part] ?? null; }
  /** Both sources merged, manifest first, into a new Map. */
  merged(origin) {
    const e = this.#byOrigin.get(origin);
    const out = new Map();
    if (e) { mergeProbeExamples(out, e.manifest); mergeProbeExamples(out, e.openapi); }
    return out;
  }
  /** The example for one route: the manifest's, the OpenAPI's, then its last 402's. */
  lookup(origin, method, route) {
    const e = this.#byOrigin.get(origin);
    if (!e) return null;
    for (const part of MEMO_PARTS) { const text = probeExampleFor(e[part], method, route); if (text != null) return text; }
    return null;
  }
  /** Forget every origin `match` accepts, with no onDrop (the origin is gone). */
  purge(match) {
    for (const [o, e] of [...this.#byOrigin]) if (match(o)) { this.#byOrigin.delete(o); this.#bytes -= e.bytes; }
  }
  /** Counts only, never content. */
  stats() { return { origins: this.#byOrigin.size, bytes: this.#bytes }; }
}
