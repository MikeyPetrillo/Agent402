// What a seller's OpenAPI GUARANTEES about a paid route's response.
//
// A route can be discoverable, priced and payable while its declared contract
// does not promise the field a buyer actually needs. That is a buyer's problem
// before they spend, and we already hold the evidence: we crawl seller OpenAPI
// documents and throw this part away.
//
// This REPORTS. It never re-ranks, never gates payment, and never claims a
// response was delivered - every projection carries runtimeVerified:false,
// because a schema is a promise and we have not tested it.
//
// The conservative rule that makes the report worth anything: a path counts as
// guaranteed only when EVERY explicit 2xx variant guarantees it. A route whose
// 200 requires `data` and whose 201 does not, guarantees nothing - reporting
// `data` there would tell a buyer they are safe on a success path where they
// are not, which is worse than reporting nothing at all.

// We deliberately do NOT resolve $ref, and that decision buys two things. A
// composed schema is refused rather than half-understood, so we never report a
// guarantee we inferred from a fragment we did not read; and because an OpenAPI
// document reaches us through JSON.parse it is a tree, so with no ref
// resolution there is no cycle to defend against and no visited-set to get
// wrong. The bound is depth and breadth alone.
import { storableName, storableBodyPath } from "./field-name.js";
import { sellerProvided } from "./listing-text.js";
import { keyMemo } from "./key-memo.js";

export const UNSUPPORTED = new Set([
  "$ref", "$dynamicRef", "allOf", "anyOf", "oneOf", "not",
  "if", "then", "else", "dependentSchemas", "patternProperties", "unevaluatedProperties",
]);

const MAX_DEPTH = 8;         // deeper than any real payload nests
const MAX_PATHS = 64;        // a report, not a schema dump
const MAX_FIELD_CHARS = 128; // a field name, not a document
const MAX_VARIANTS = 8;      // explicit 2xx variants worth reading
const MAX_PATH_CHARS = MAX_FIELD_CHARS * (MAX_DEPTH + 1) + MAX_DEPTH; // a stored path, read back

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const typesOf = (schema) => {
  const t = schema?.type;
  return new Set(Array.isArray(t) ? t.map(String) : t === undefined ? [] : [String(t)]);
};

/** True when anything in this schema is a construct we refuse to interpret, or
 *  when the schema is too large for us to have read all of it.
 *
 *  This walks the raw OBJECT GRAPH, not schema nesting - one schema level costs
 *  at least two steps (`properties`, then the named child), plus a step per
 *  array element. So it must NOT share MAX_DEPTH with requiredPaths: doing that
 *  exhausted the budget at about four schema levels and refused ordinary
 *  documents, while the test that was supposed to prove the deep-schema bound
 *  passed for the wrong reason because it only ever asserted the refusal.
 *
 *  A node BUDGET is the right bound for a flat scan looking for forbidden keys.
 *  Exhausting it refuses the schema, on the same principle as everything else
 *  here: we do not report on a document we stopped reading.
 *
 *  request-contract.js refuses with this same scan and keyword set. */
const MAX_SCAN_NODES = 20000;   // far beyond any real response schema
const MAX_SCAN_DEPTH = 64;      // a backstop; the node budget is the real bound

export function hasUnsupported(node, state = { seen: 0 }, depth = 0) {
  if (depth > MAX_SCAN_DEPTH) return true;
  if (++state.seen > MAX_SCAN_NODES) return true;
  // A loop, not node.some with a closure: a closure over these parameters
  // makes the engine allocate a context on every call, one per node.
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) if (i in node && hasUnsupported(node[i], state, depth + 1)) return true;
    return false;
  }
  if (!isRecord(node)) return false;
  // Own keys in Object.entries' order, without an entry pair per key (run
  // on every node of every operation's schema each time a document is read).
  for (const k in node) {
    if (!Object.hasOwn(node, k)) continue;
    if (UNSUPPORTED.has(k)) return true;
    if (hasUnsupported(node[k], state, depth + 1)) return true;
  }
  return false;
}

/** Dotted paths a schema REQUIRES, descending only into required objects.
 *
 *  Reports TRUNCATION rather than silently returning a short list. Hitting a
 *  cap means we stopped reading, and a caller that treats a truncated walk as a
 *  complete one publishes "these paths are guaranteed" about a document it only
 *  partly read - the same half-report this module refuses everywhere else.
 *  Truncation makes the variant inadmissible, exactly like a composed schema. */
function requiredPaths(schema, prefix = "", depth = 0, out = [], state = { truncated: false }) {
  if (!isRecord(schema)) return { paths: out, truncated: state.truncated };
  if (depth > MAX_DEPTH) { state.truncated = true; return { paths: out, truncated: true }; }
  const props = isRecord(schema.properties) ? schema.properties : {};
  for (const raw of Array.isArray(schema.required) ? schema.required : []) {
    if (out.length >= MAX_PATHS) { state.truncated = true; break; }
    const name = typeof raw === "string" ? raw.trim() : "";
    if (!name || name.length > MAX_FIELD_CHARS) continue;
    const child = props[name];
    if (!isRecord(child)) continue;          // required but undescribed: not a guarantee we can name
    // A field name is seller text: kept when it fits the identifier charset
    // (storableName), and served in the sellerProvided envelope by
    // the field-name rule on the way out (unpackResponseContract).
    // A required name we will not keep is a guarantee we did not relay: the
    // other paths are still guaranteed, but the contract reads partial.
    if (!storableName(name)) { state.refused = true; continue; }
    const path = prefix ? `${prefix}.${name}` : name;
    out.push(path);
    if (typesOf(child).has("object")) requiredPaths(child, path, depth + 1, out, state);
  }
  return { paths: out, truncated: state.truncated, refused: !!state.refused };
}

/** The JSON schema of one response variant, or null. */
function jsonSchemaOf(variant) {
  const content = isRecord(variant?.content) ? variant.content : null;
  if (!content) return null;
  // Exact media type only. A seller writing `application/vnd.x+json` may well
  // return JSON, but guessing at media types is how a report starts asserting
  // things the document did not say.
  const entry = content["application/json"];
  return isRecord(entry?.schema) ? entry.schema : null;
}

/** What a seller's OpenAPI operation guarantees on success:
 *  `{ state: "declared"|"partial"|"absent", source: "seller_openapi",
 *     successVariants, jsonSchemas, guaranteedPaths, runtimeVerified: false }`.
 *  A path is guaranteed only when every explicit 2xx variant (read up to
 *  MAX_VARIANTS; more than that is never complete evidence) requires it. */
export function responseContractOf(operation) {
  const report = (state, successVariants, jsonSchemas, guaranteedPaths) =>
    ({ state, source: "seller_openapi", successVariants, jsonSchemas, guaranteedPaths, runtimeVerified: false });
  if (!isRecord(operation) || !isRecord(operation.responses)) return report("absent", 0, 0, []);
  const keys = Object.keys(operation.responses).filter((k) => /^2\d\d$/.test(k) || k === "2XX");
  if (!keys.length) return report("absent", 0, 0, []);
  keys.sort();
  const read = keys.slice(0, MAX_VARIANTS);
  let allAdmissible = keys.length <= MAX_VARIANTS;
  let jsonSchemas = 0;
  let common = null;
  let refused = false;
  for (const k of read) {
    const schema = jsonSchemaOf(operation.responses[k]);
    if (!schema || hasUnsupported(schema)) { allAdmissible = false; continue; }
    jsonSchemas++;
    const { paths, truncated, refused: r } = requiredPaths(schema);
    if (truncated) { allAdmissible = false; continue; }
    if (r) refused = true;
    const set = new Set(paths);
    common = common === null ? set : new Set([...common].filter((p) => set.has(p)));
  }
  const guaranteedPaths = allAdmissible && common ? [...common].sort() : [];
  const state = jsonSchemas === 0 ? "absent" : allAdmissible && !refused && guaranteedPaths.length ? "declared" : "partial";
  return report(state, keys.length, jsonSchemas, guaranteedPaths);
}

/** Compact tuple for the crawl cache. The public object repeats a constant
 *  source string and a constant false on every row; a cache holding tens of
 *  thousands of rows should not carry either. */
export function packResponseContract(c) {
  if (!c || c.state === "absent") return null;
  return [c.state, c.successVariants, c.jsonSchemas, c.guaranteedPaths];
}

// The served contract per stored tuple: its paths are held to the field-name
// charset again on the way out (a row an earlier build stored was written
// before the rule), once per tuple. A tuple is never changed in place (a
// re-crawl stores a new one), and the served object is shared, so it is
// read-only. Kept on the tuple itself (src/key-memo.js), not in a WeakMap:
// an ephemeron per row lengthened every full collection's pause.
const UNPACKED = keyMemo("responseContract.unpacked");
// Every stored path per tuple, for this server's own delivery checks
// (responseContractPathsOf); never served. On the tuple too.
const ALL_PATHS = keyMemo("responseContract.allPaths");
/** Test figure: tuples whose memo could not be kept on the tuple. */
export function _keyMemoFallbacksForTest() { return UNPACKED.fallbacks + ALL_PATHS.fallbacks; }
/** Rehydrate for a public projection. Anything unrecognised reads as absent
 *  rather than throwing: a stale cache entry must not break a listing. */
export function unpackResponseContract(t) {
  let v;
  try {
    const d = t !== null && typeof t === "object" ? Object.getOwnPropertyDescriptor(t, "responseContract") : undefined;
    v = d && "value" in d ? d.value : undefined;
  } catch { return null; }
  if (!Array.isArray(v) || v.length !== 4) return null;
  if (UNPACKED.has(v)) return UNPACKED.get(v);
  const [state, successVariants, jsonSchemas, guaranteedPaths] = v;
  if (state !== "declared" && state !== "partial") return null;
  // Every stored path is a seller's words, so every one is served inside the
  // contract's sellerProvided envelope (`fields`), labeled and fenced as
  // data, and counted; no path is a visible value of ours.
  const paths = [];
  for (const p of (Array.isArray(guaranteedPaths) ? guaranteedPaths : []).slice(0, MAX_PATHS)) {
    if (typeof p !== "string" || p.length > MAX_PATH_CHARS || !storableBodyPath(p) || paths.includes(p)) continue;
    paths.push(p);
  }
  const env = paths.length ? sellerProvided({ fields: paths }) : null;
  if (env && Array.isArray(env.fields)) Object.freeze(env.fields);
  const served = env && Array.isArray(env.fields) ? env.fields.length : 0;
  const c = Object.freeze({
    state,
    source: "seller_openapi",
    successVariants: Number(successVariants) || 0,
    jsonSchemas: Number(jsonSchemas) || 0,
    ...(served ? { fieldsInSellerProvided: served, sellerProvided: env } : {}),
    runtimeVerified: false,
  });
  UNPACKED.set(v, c);
  ALL_PATHS.set(v, Object.freeze(paths));
  return c;
}

/** Every path a stored contract guarantees, for this server's own delivery
 *  checks (the router's paid leg and the seller verification), never for an
 *  answer: [] when there is none. */
export function responseContractPathsOf(t) {
  if (!unpackResponseContract(t)) return [];
  return ALL_PATHS.get(Object.getOwnPropertyDescriptor(t, "responseContract").value) || [];
}

/** The paths a SERVED response contract carries (in its sellerProvided
 *  envelope), each held to the path charset again: [] when there is none. A
 *  reader of a served row takes them here, never from a visible field. */
export function responseContractPaths(c) {
  const f = c && typeof c === "object" && c.sellerProvided && typeof c.sellerProvided === "object" ? c.sellerProvided.fields : null;
  return Array.isArray(f) ? f.filter((p) => typeof p === "string" && storableBodyPath(p) !== null).slice(0, MAX_PATHS) : [];
}

/** Spread into a public tool row: `{ responseContract }` or nothing at all.
 *  One helper so the three surfaces cannot drift, and so a row is not
 *  rehydrated twice to answer "is there one?" and then "what is it?". */
export function responseContractProjection(t) {
  const c = unpackResponseContract(t);
  return c ? { responseContract: c } : {};
}
