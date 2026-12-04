// The seller's own published example request, used for the unpaid probes of
// that seller's own route (the quote probe and the paywall probe) and for
// nothing else: as the JSON body of a POST, or as the query of a GET.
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
// Map handed to the probe. It is never put on a tool row, the crawl cache, the
// persisted index, a log line, an API, page or MCP answer, or an agent's
// context.
//
// One copy outlives the crawl, in process memory only: ProbeExampleMemo below
// keeps the last crawl's examples per seller origin (not the documents), so a
// later crawl answered 304 for the OpenAPI, and a re-registration re-price,
// probe with the same body the first crawl did. It is a module-private
// instance in x402-index.js: no exported binding, no persist, snapshot, state
// DB or replica path reads it, and it is bounded in bytes and emptied for an
// origin that is removed. A process restart drops it.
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
 *  `example`. Bounded; null when none passes. */
export function manifestEntryExample(raw, method = null) {
  if (!isRecord(raw)) return null;
  const pay = isRecord(raw.payment) ? raw.payment : null;
  for (const v of [pay ? pay.exampleRequest : undefined, raw.exampleRequest, raw.example, ...declaredInputExamples(raw, method)]) {
    const text = boundedProbeExample(v);
    if (text) return text;
  }
  return null;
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
 *  `examples[*].value`. Bounded; null when none passes. */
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
    if (ex && Object.hasOwn(ex, "value")) return boundedProbeExample(ex.value);
  }
  return null;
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

const mapBytes = (m) => {
  let n = 0;
  if (m instanceof Map) for (const [k, v] of m) n += Buffer.byteLength(k, "utf8") + Buffer.byteLength(v, "utf8");
  return n;
};

export const MEMO_MAX_BYTES = 8 * 1024 * 1024;
export const MEMO_MAX_ORIGIN_BYTES = 256 * 1024;

/**
 * The last crawl's examples per seller origin, in process memory only, split by
 * source: `manifest` (read from /.well-known/x402) and `openapi` (from
 * /openapi.json). Least recently written origin evicted first past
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
    if (this.#onDrop) for (const part of ["manifest", "openapi"]) if (e[part]) { try { this.#onDrop(origin, part); } catch { /* best-effort */ } }
  }
  /** Replace one source's examples for an origin (an empty or null Map
   *  clears it). Returns false when they were not kept (over the per-origin
   *  bound); onDrop has then run for that part. */
  set(origin, part, examples) {
    if (typeof origin !== "string" || (part !== "manifest" && part !== "openapi")) return false;
    const cur = this.#byOrigin.get(origin);
    const next = { manifest: cur?.manifest ?? null, openapi: cur?.openapi ?? null, bytes: 0 };
    next[part] = examples instanceof Map && examples.size ? new Map(examples) : null;
    next.bytes = mapBytes(next.manifest) + mapBytes(next.openapi);
    let kept = true;
    if (next.bytes > this.#maxOrigin) {
      next[part] = null;
      next.bytes = mapBytes(next.manifest) + mapBytes(next.openapi);
      kept = false;
      if (this.#onDrop) { try { this.#onDrop(origin, part); } catch { /* best-effort */ } }
    }
    if (cur) { this.#byOrigin.delete(origin); this.#bytes -= cur.bytes; }
    if (next.manifest || next.openapi) {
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
  /** Forget every origin `match` accepts, with no onDrop (the origin is gone). */
  purge(match) {
    for (const [o, e] of [...this.#byOrigin]) if (match(o)) { this.#byOrigin.delete(o); this.#bytes -= e.bytes; }
  }
  /** Counts only, never content. */
  stats() { return { origins: this.#byOrigin.size, bytes: this.#bytes }; }
}
