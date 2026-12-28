// What a buyer must SEND to a paid route, from the seller's own OpenAPI.
//
// A route can be discoverable, priced and payable while a buyer still cannot
// construct the request. That was observed live as `missing_required_input` on
// an external x402 call: the index said "here is a payable endpoint" and the
// caller had no way to know what it wanted. We already crawl the document that
// answers it.
//
// Sibling of response-contract.js and deliberately the same vocabulary
// (declared / partial / absent / unknown), the same refusal of composed
// schemas, and the same runtimeVerified:false. Reporting only: it never
// re-ranks and never gates payment.

// WE REPORT THE SHAPE, NOT THE SAMPLE.
//
// A seller-authored example is friendlier and carries every risk in this file:
// people paste live API keys into their specs, examples contain personal data,
// and an example string is third-party text heading for an agent's context. The
// alternative is to detect secrets by signature and hope, which is a losing
// game against a corpus nobody controls.
//
// So no example VALUES are projected, ever. Names and locations are enough to
// construct a request, they are already public in the seller's document, and
// they are cheap to constrain: a legitimate parameter or JSON field name fits a
// tiny charset, so an allowlist bounds them structurally rather than by
// pattern-matching what an attacker chose to write.
//
// The one private use of a sample is the unpaid quote probe: a seller's own
// example request may be sent, bounded, as the probe body to that seller's own
// route (src/probe-example.js, probeAttemptsFor). It is never
// projected; a paid POST route's is kept in a private record for the router's
// own unpaid request (src/seller-example-store.js). This file still projects no
// sample.

// The composed-schema refusal is response-contract.js's own scan and keyword
// set, so the two contracts refuse exactly the same constructs.
import { UNSUPPORTED, hasUnsupported } from "./response-contract.js";
import { identifierWords, IDENTIFIER_MAX_WORDS, sellerProvided } from "./listing-text.js";
import { storableName, storableBodyPath } from "./field-name.js";
import { keyMemo } from "./key-memo.js";
export { storableName, storableBodyPath };
// A name read as words (identifierWords: split at separators, digits and case
// changes), as MPP path segments are read (src/mpp-index.js).
export const NAME_MAX_WORDS = IDENTIFIER_MAX_WORDS;
export const nameWords = identifierWords;
const LOCATIONS = ["path", "query", "header", "cookie"];
const MAX_PER_LOCATION = 16;
const MAX_BODY_DEPTH = 6;

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const typesOf = (s) => new Set(Array.isArray(s?.type) ? s.type.map(String) : s?.type === undefined ? [] : [String(s.type)]);

/** Dotted paths a request body REQUIRES. Truncation is reported, never
 *  returned as a short list - the sibling module shipped that bug once. */
function requiredBodyPaths(schema, prefix = "", depth = 0, out = [], state = { truncated: false }) {
  if (!isRecord(schema)) return { paths: out, truncated: state.truncated };
  if (depth > MAX_BODY_DEPTH) { state.truncated = true; return { paths: out, truncated: true }; }
  const props = isRecord(schema.properties) ? schema.properties : {};
  for (const raw of Array.isArray(schema.required) ? schema.required : []) {
    if (out.length >= MAX_PER_LOCATION) { state.truncated = true; break; }
    // Kept when it fits the identifier charset; served visibly or in the
    // sellerProvided envelope by the field-name rule (unpackRequestContract).
    const name = storableName(typeof raw === "string" ? raw.trim() : "");
    // A required name we will not keep is evidence we did not relay: the
    // contract reads partial, as a refused parameter name does, never
    // declared (or absent) on a short list.
    if (!name) { state.refused = true; continue; }
    const child = props[name];
    const path = prefix ? `${prefix}.${name}` : name;
    out.push(path);
    if (isRecord(child) && typesOf(child).has("object")) requiredBodyPaths(child, path, depth + 1, out, state);
  }
  return { paths: out, truncated: state.truncated, refused: !!state.refused };
}

// Optional inputs a buyer MAY send, by location: query parameters and the
// JSON body's top-level properties. Kept beside the required names so a
// planner can fill a parameter the seller declared but did not require (a
// route whose inputs are all optional is not a route that takes no input).
const OPTIONAL_LOCATIONS = ["query", "body"];
function optionalBodyNames(schema, required) {
  const out = [];
  if (!isRecord(schema?.properties)) return out;
  for (const raw of Object.keys(schema.properties)) {
    const n = storableName(raw);
    if (!n || required.includes(raw)) continue;
    if (out.length >= MAX_PER_LOCATION) break;
    out.push(n);
  }
  return out;
}

/**
 * What this operation requires a buyer to send.
 *
 * @returns {{state:"declared"|"partial"|"absent"|"unknown", source:"seller_openapi",
 *            required:object, runtimeVerified:false}}
 */
export function requestContractOf(operation) {
  // UNKNOWN is not ABSENT. No operation to read means we never looked; an
  // operation we DID read that requires nothing is a real and useful answer
  // ("just call it"). Collapsing the two would tell a buyer a route needs no
  // input when the truth is that we have no idea.
  const unknown = { state: "unknown", source: "seller_openapi", required: {}, runtimeVerified: false };
  if (!isRecord(operation)) return unknown;
  const hasEvidence = Array.isArray(operation.parameters) || isRecord(operation.requestBody);
  if (!hasEvidence) return unknown;

  const required = {};
  let partial = false;

  for (const loc of LOCATIONS) {
    const names = [];
    for (const p of Array.isArray(operation.parameters) ? operation.parameters : []) {
      if (!isRecord(p) || p.required !== true || String(p.in) !== loc) continue;
      if (isRecord(p) && hasUnsupported(p)) { partial = true; continue; }
      const n = storableName(p.name);
      if (!n) { partial = true; continue; }   // a name we will not keep is evidence we did not relay
      if (names.length >= MAX_PER_LOCATION) { partial = true; break; }
      if (!names.includes(n)) names.push(n);
    }
    if (names.length) required[loc] = names;
  }
  const optional = {};
  {
    const names = [];
    for (const p of Array.isArray(operation.parameters) ? operation.parameters : []) {
      if (!isRecord(p) || p.required === true || String(p.in) !== "query") continue;
      const n = storableName(p.name);
      if (!n || names.includes(n) || names.length >= MAX_PER_LOCATION) continue;
      names.push(n);
    }
    if (names.length) optional.query = names;
  }

  const body = operation.requestBody;
  if (isRecord(body)) {
    // Exact media type only, same rule as the response side.
    const schema = isRecord(body.content?.["application/json"]?.schema)
      ? body.content["application/json"].schema : null;
    if (!schema) {
      // A body the seller declared but described in a form we do not read.
      if (body.required === true) partial = true;
    } else if (hasUnsupported(schema)) {
      partial = true;
    } else {
      const walk = requiredBodyPaths(schema);
      if (walk.truncated || walk.refused) partial = true;
      if (!walk.truncated && walk.paths.length) required.body = walk.paths;
      const opt = optionalBodyNames(schema, Array.isArray(schema.required) ? schema.required : []);
      if (opt.length) optional.body = opt;
    }
  }

  const any = Object.keys(required).length > 0;
  const state = any ? (partial ? "partial" : "declared") : (partial ? "partial" : "absent");
  return screened({ state, source: "seller_openapi", required, ...(Object.keys(optional).length ? { optional } : {}), runtimeVerified: false });
}

/**
 * The same contract, read from a JSON Schema a seller declares beside a route
 * in its /.well-known/x402 manifest (`input_schema` / `inputSchema`). The
 * manifest does not say where the fields go, so a GET/HEAD/DELETE route's
 * top-level required names are query parameters and any other verb's are the
 * JSON body (nested required objects walked, as on the OpenAPI side).
 */
function looksLikeJsonSchema(schema) {
  if (Array.isArray(schema.required)) return true;
  // A composed schema is still a schema; it reads as partial below.
  if (Object.keys(schema).some((k) => UNSUPPORTED.has(k))) return true;
  if (isRecord(schema.properties) && Object.values(schema.properties).every(isRecord)) return true;
  return typesOf(schema).has("object") && schema.properties === undefined;
}

export function requestContractFromInputSchema(schema, method = "POST") {
  const unknown = { state: "unknown", source: "seller_manifest", required: {}, runtimeVerified: false };
  if (!isRecord(schema)) return unknown;
  // Only a JSON Schema is evidence. A map of field names to prose (issue
  // #1503's first manifest) has no `required` list and would otherwise read
  // as "requires nothing", which is a claim the seller never made.
  if (!looksLikeJsonSchema(schema)) return unknown;
  if (hasUnsupported(schema)) return { state: "partial", source: "seller_manifest", required: {}, runtimeVerified: false };
  const required = {};
  let partial = false;
  const optionalNames = optionalBodyNames(schema, Array.isArray(schema.required) ? schema.required : []);
  const isQuery = ["GET", "HEAD", "DELETE"].includes(String(method).toUpperCase());
  const optional = optionalNames.length ? { [isQuery ? "query" : "body"]: optionalNames } : null;
  if (isQuery) {
    const names = [];
    for (const raw of Array.isArray(schema.required) ? schema.required : []) {
      const n = storableName(typeof raw === "string" ? raw.trim() : "");
      if (!n) { partial = true; continue; }
      if (names.length >= MAX_PER_LOCATION) { partial = true; break; }
      if (!names.includes(n)) names.push(n);
    }
    if (names.length) required.query = names;
  } else {
    const walk = requiredBodyPaths(schema);
    if (walk.truncated || walk.refused) partial = true;
    if (!walk.truncated && walk.paths.length) required.body = walk.paths;
  }
  const any = Object.keys(required).length > 0;
  return screened({ state: any ? (partial ? "partial" : "declared") : (partial ? "partial" : "absent"), source: "seller_manifest", required, ...(optional ? { optional } : {}), runtimeVerified: false });
}

const SOURCES = new Set(["seller_openapi", "seller_manifest"]);

/** Compact tuple for the crawl cache. `unknown` stores nothing, so a row with
 *  no tuple is one we have no evidence about. `absent` IS stored: a route the
 *  seller declared as needing no input is a different answer from a route the
 *  seller said nothing about, and a row without the field cannot tell them
 *  apart. */
export function packRequestContract(c) {
  const t = packTuple(c);
  // A contract our own readers built: its served form is taken now, so no
  // lookup screens its names again.
  if (t && SCREENED.has(c)) remember(t);
  return t;
}
function packTuple(c) {
  if (!c || c.state === "unknown") return null;
  const required = c.state === "absent" ? {} : c.required;
  // A fourth element carries optional names (the source is then always
  // written). A third element names a source other than OpenAPI; two elements
  // stay the OpenAPI form every cache written before it holds.
  if (isRecord(c.optional) && Object.keys(c.optional).length) return [c.state, required, c.source || "seller_openapi", c.optional];
  return c.source && c.source !== "seller_openapi" ? [c.state, required, c.source] : [c.state, required];
}

// The contracts requestContractOf and requestContractFromInputSchema built
// (every name passed storableName).
const SCREENED = new WeakSet();
const screened = (c) => { SCREENED.add(c); return c; };
// The unpacked contract per stored tuple: a seller lookup serves up to 500
// rows, and the names are screened once per tuple, not once per lookup. A
// tuple is never changed in place (a re-crawl stores a new one). Kept on the
// tuple itself (src/key-memo.js): a WeakMap entry per row made the full
// collection's pause settle hundreds of thousands of ephemerons.
const UNPACKED = keyMemo("requestContract.unpacked");
// How many stored contracts have been screened (cache misses): read by tests
// to prove a warm start screens its rows before any lookup does.
let contractsScreened = 0;
export function requestContractsScreened() { return contractsScreened; }
// At most this many names are served from one contract, across locations.
export const MAX_NAMES_PER_CONTRACT = 64;
export function unpackRequestContract(t) {
  let v;
  try {
    const d = t !== null && typeof t === "object" ? Object.getOwnPropertyDescriptor(t, "requestContract") : undefined;
    v = d && "value" in d ? d.value : undefined;
  } catch { return null; }
  if (!Array.isArray(v) || v.length < 2 || v.length > 4) return null;
  if (UNPACKED.has(v)) return UNPACKED.get(v);
  contractsScreened++;
  return remember(v);
}
// Every stored name of a tuple, visible and moved alike, per tuple: read only
// by our own unpaid probes, which send the names to the seller that wrote them
// and never show them to anyone (requestContractNamesOf). On the tuple too.
const ALL_NAMES = keyMemo("requestContract.allNames");
/** Test figure: tuples whose memo could not be kept on the tuple. */
export function _keyMemoFallbacksForTest() { return UNPACKED.fallbacks + ALL_NAMES.fallbacks; }
function remember(v) {
  const [served, all] = unpackTuple(v) || [null, null];
  const c = deepFreeze(served);
  UNPACKED.set(v, c);
  if (all) ALL_NAMES.set(v, deepFreeze(all));
  return c;
}
/** Every name a stored contract holds, the ones served in its sellerProvided
 *  envelope included: `{ state, required, optional }` or null. For a request
 *  this server sends to the seller's own route (the unpaid quote and paywall
 *  probes); never for an answer. */
export function requestContractNamesOf(t) {
  if (!unpackRequestContract(t)) return null;
  const d = Object.getOwnPropertyDescriptor(t, "requestContract");
  return ALL_NAMES.get(d.value) || null;
}
// The memoized contract is shared by every reader, so it is read-only.
function deepFreeze(o) {
  // Walks into a node already frozen too: the envelope freezes its top level only.
  if (o && typeof o === "object") { if (!Object.isFrozen(o)) Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
  return o;
}
// Every stored name is a seller's word, so every one is served inside the
// contract's sellerProvided envelope (`fields`: { required, optional }, each
// a record of lists by location), labeled seller-provided and fenced as data,
// and counted in `fieldsInSellerProvided`, never dropped. No field name is a
// visible value of ours: no word list decides which names a reader sees bare.
// A caller reads them back with requestContractFields.
function unpackTuple(v) {
  const [state, required] = v;
  const source = v.length >= 3 ? v[2] : "seller_openapi";
  if (!SOURCES.has(source)) return null;
  if (state !== "declared" && state !== "partial" && state !== "absent") return null;
  if (!isRecord(required)) return null;
  const req = {}, opt = {};
  let budget = MAX_NAMES_PER_CONTRACT;
  for (const loc of [...LOCATIONS, "body"]) {
    const names = Array.isArray(required[loc]) ? required[loc] : null;
    if (!names) continue;
    // Re-validate on the way OUT as well as in. A cache file is state we
    // persist and reload, and a value that was safe when written is not
    // self-evidently safe when read back by a later version of this code.
    const kept = [];
    for (const n of names.slice(0, MAX_PER_LOCATION)) {
      if (budget <= 0) break;
      budget--;
      const keep = loc === "body" ? storableBodyPath(n) : storableName(n);
      if (keep && !kept.includes(keep)) kept.push(keep);
    }
    if (kept.length) req[loc] = kept;
  }
  // An absent contract carries no required names; one that arrives with them
  // is not what we wrote.
  if (state === "absent" && Object.keys(req).length) return null;
  if (v.length === 4) {
    if (!isRecord(v[3])) return null;
    for (const loc of OPTIONAL_LOCATIONS) {
      const names = Array.isArray(v[3][loc]) ? v[3][loc] : null;
      if (!names) continue;
      const kept = [];
      for (const n of names.slice(0, MAX_PER_LOCATION)) {
        if (budget <= 0) break;
        budget--;
        const keep = storableName(n);
        if (!keep || (req[loc] || []).includes(keep) || kept.includes(keep)) continue;
        kept.push(keep);
      }
      if (kept.length) opt[loc] = kept;
    }
  }
  const fields = {
    ...(Object.keys(req).length ? { required: req } : {}),
    ...(Object.keys(opt).length ? { optional: opt } : {}),
  };
  const env = Object.keys(fields).length ? sellerProvided({ fields }) : null;
  const count = env ? countFields(env.fields) : 0;
  return [
    { state, source, ...(count ? { fieldsInSellerProvided: count, sellerProvided: env } : {}), runtimeVerified: false },
    { state, required: req, optional: opt },
  ];
}
const countFields = (f) => {
  let n = 0;
  for (const g of Object.values(isRecord(f) ? f : {})) for (const list of Object.values(isRecord(g) ? g : {})) if (Array.isArray(list)) n += list.length;
  return n;
};

/** The field names a SERVED request contract carries (in its sellerProvided
 *  envelope), as { required: { loc: [names] }, optional: { loc: [names] } }:
 *  every name held to the identifier charset again. A reader of a served row
 *  (route-execute, the decision export, the seller sweep) takes its names
 *  here, never from a visible field. */
export function requestContractFields(c) {
  const out = { required: {}, optional: {} };
  const f = isRecord(c) && isRecord(c.sellerProvided) && isRecord(c.sellerProvided.fields) ? c.sellerProvided.fields : null;
  if (!f) return out;
  for (const group of ["required", "optional"]) {
    const g = isRecord(f[group]) ? f[group] : {};
    for (const loc of group === "required" ? [...LOCATIONS, "body"] : OPTIONAL_LOCATIONS) {
      if (!Array.isArray(g[loc])) continue;
      const kept = g[loc].filter((n) => (loc === "body" && group === "required" ? storableBodyPath(n) : storableName(n)) !== null).slice(0, MAX_PER_LOCATION);
      if (kept.length) out[group][loc] = kept;
    }
  }
  return out;
}

/** Screen a stored row's contract now (memoized on its tuple), so the first
 *  lookup after a warm start does not: called by the warm-start passes, which
 *  yield between slices. */
export function prewarmRequestContract(t) { unpackRequestContract(t); }

/** How much a stored tuple tells a buyer: 0 nothing, 1 "requires nothing",
 *  2 required names (or a declaration we could only partly read). A merge
 *  that fills gaps must not let a "requires nothing" block a list of names. */
export function requestContractStrength(t) {
  if (!Array.isArray(t)) return 0;
  // Optional names (a fourth element) are more to go on than none at the same state.
  const base = t[0] === "absent" ? 1 : (t[0] === "declared" || t[0] === "partial") ? 2 : 0;
  return base && t.length === 4 ? base + 0.5 : base;
}

/** Spread into a public tool row, or nothing. */
export function requestContractProjection(t) {
  const c = unpackRequestContract(t);
  return c ? { requestContract: c } : {};
}
