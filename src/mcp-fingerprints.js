// Tool-definition fingerprints for the hosted MCP connector (src/mcp-http.js).
//
// Each tool a connector lists gets one fingerprint: sha256 over the RFC 8785
// (JCS) canonical JSON of the definition a client approves (name, title,
// description, inputSchema, outputSchema, annotations, and the list price of
// a priced tool). The same value rides in the tool's tools/list entry under
// `_meta["tools.agent402/fingerprint"]` and on the free route
// `<connector>/fingerprints.json`, so a client that pinned a tool when its
// user approved it can tell when the definition changed and ask again.
//
// A fingerprint depends on the definition only: key order, the process and a
// restart never change it. The route's document is signed with the receipt
// key (src/receipt-signing.js signDocumentJws, typ FINGERPRINTS_JWS_TYP) while
// one is loaded; with no key it is served unsigned.

import { receiptKeys, signDocumentJws, RECEIPT_KEYS_PATH } from "./receipt-signing.js";
import { responseSchemaFor } from "./openapi-schema.js";
import { FINGERPRINT_META_KEY, FINGERPRINT_FIELDS, canonicalJson, sha256, toolFingerprint } from "./tool-fingerprint.js";
export { FINGERPRINT_META_KEY, FINGERPRINT_FIELDS, canonicalJson, fingerprintInput, toolFingerprint, withFingerprints } from "./tool-fingerprint.js";

/** The route under the connector's path that lists every fingerprint. */
export const FINGERPRINTS_SUBPATH = "/fingerprints.json";
/** The protected-header typ of the document's signature. */
export const FINGERPRINTS_JWS_TYP = "agent402-tool-fingerprints+jws";

/** The fingerprint of a whole listing: sha256 over the canonical [{name, fingerprint}] list. */
export function listFingerprint(rows) {
  return sha256(canonicalJson(rows.map((r) => ({ name: r.name, fingerprint: r.fingerprint }))));
}

/**
 * The published document for one listing (the entries tools/list returns,
 * fingerprints already in _meta). The signature is made once per listing per
 * process (`signed`, a bounded map the caller keeps), so its `iat` holds
 * while the listing holds.
 */
export function fingerprintsDocument({ tools, endpoint, baseUrl = "", plainNames = false, priceOf = () => null, signed = null, signer = receiptKeys().signer, now = Date.now }) {
  const rows = tools.map((t) => {
    const price = priceOf(t.name);
    return { name: t.name, fingerprint: t._meta?.[FINGERPRINT_META_KEY] ?? toolFingerprint(t, price), ...(price ? { price } : {}) };
  });
  const whole = listFingerprint(rows);
  const doc = {
    document: "agent402-tool-fingerprints",
    version: 1,
    endpoint,
    toolNames: plainNames ? "plain" : "dotted",
    algorithm: "sha256",
    canonicalization: "RFC 8785 (JCS)",
    covers: [...FINGERPRINT_FIELDS],
    metaKey: FINGERPRINT_META_KEY,
    use: `Each fingerprint is sha256 over the canonical JSON of the tool's listed fields named in covers (price only for a priced tool, as given here), and equals the tool's tools/list _meta["${FINGERPRINT_META_KEY}"]. Pin the fingerprint when a tool is approved and review the tool again when it changes.`,
    listFingerprint: whole,
    catalog: `${baseUrl}${CATALOG_FINGERPRINTS_PATH}`,
    tools: rows,
  };
  if (!signer) return doc;
  const key = `${signer.kid}|${endpoint}|${whole}`;
  let jws = signed?.get(key);
  if (!jws) {
    jws = signDocumentJws({ v: 1, iss: baseUrl || null, endpoint, iat: new Date(now()).toISOString(), listFingerprint: whole, tools: rows.map(({ name, fingerprint }) => ({ name, fingerprint })) }, FINGERPRINTS_JWS_TYP, signer);
    if (signed) {
      if (signed.size >= 8) signed.delete(signed.keys().next().value);
      signed.set(key, jws);
    }
  }
  return { ...doc, signature: { jws, typ: FINGERPRINTS_JWS_TYP, keys: `${baseUrl}${RECEIPT_KEYS_PATH}` } };
}

// ---------------------------------------------------------------------------
// Every catalog route's fingerprint (GET /api/tool-fingerprints): the same
// algorithm (sha256 over the RFC 8785 canonical JSON) over what an HTTP buyer
// relies on, so an agent that pinned a route can tell when it changed: the
// method and path, the price rule, the input schema, the 200 output schema
// /openapi-full.json publishes (responseSchemaFor, from the tool's documented
// example) and the description. Signed with the receipt key under its own
// typ while one is loaded, like the connector's document.

/** The free route that lists every catalog route's fingerprint. */
export const CATALOG_FINGERPRINTS_PATH = "/api/tool-fingerprints";
/** The protected-header typ of the catalog document's signature. */
export const CATALOG_FINGERPRINTS_JWS_TYP = "agent402-catalog-fingerprints+jws";
/** The fields a catalog route's fingerprint covers. */
export const CATALOG_FINGERPRINT_FIELDS = Object.freeze(["method", "path", "priceRule", "inputSchema", "outputSchema", "description"]);

/** How a route is priced: its list price, and whether a request is quoted
 *  from its body (`quoted`, with the published range) or priced by the model
 *  it names (`pricedByModel`). */
export function priceRuleOf(def) {
  const rule = { list: typeof def?.price === "string" ? def.price : null };
  if (typeof def?.quote === "function") {
    rule.quoted = true;
    if (def.quoteRange && typeof def.quoteRange === "object") rule.range = { minUsd: def.quoteRange.minUsd ?? null, maxUsd: def.quoteRange.maxUsd ?? null };
    if (typeof def.quoteFormula === "string") rule.formula = def.quoteFormula;
  }
  if (typeof def?.tierQuote === "function") rule.pricedByModel = true;
  return rule;
}

/** The fields of one catalog route a fingerprint covers (CATALOG_FINGERPRINT_FIELDS). */
export function catalogFingerprintInput(route, def) {
  const [method, path] = String(route || "").split(" ");
  const d = def?.discovery || {};
  return {
    method: method || null,
    path: path || null,
    priceRule: priceRuleOf(def),
    inputSchema: d.inputSchema && typeof d.inputSchema === "object" ? d.inputSchema : null,
    outputSchema: responseSchemaFor(path, d.output?.example, d.output?.optional),
    description: typeof def?.description === "string" ? def.description : null,
  };
}

/** One catalog route's fingerprint: "sha256:<hex>" over canonicalJson(catalogFingerprintInput). */
export function catalogFingerprint(route, def) {
  return sha256(canonicalJson(catalogFingerprintInput(route, def)));
}

/**
 * The published document for the catalog (`catalog`: route -> def). Rows are
 * one per route, in catalog order: slug, method, path and fingerprint.
 * `slug` narrows to that tool's rows (the whole-list fingerprint still covers
 * every route). The signature is made once per listing per process
 * (`signed`, a bounded map the caller keeps).
 */
export function catalogFingerprintsDocument({ catalog, baseUrl = "", slug = null, signed = null, signer = receiptKeys().signer, now = Date.now, rowsCache = null }) {
  const rows = rowsCache?.rows || Object.entries(catalog || {}).map(([route, def]) => {
    const [method, path] = route.split(" ");
    return { slug: def?.slug ?? null, method, path, fingerprint: catalogFingerprint(route, def) };
  });
  if (rowsCache && !rowsCache.rows) rowsCache.rows = rows;
  const whole = sha256(canonicalJson(rows.map((r) => ({ method: r.method, path: r.path, fingerprint: r.fingerprint }))));
  const shown = slug ? rows.filter((r) => r.slug === slug) : rows;
  const doc = {
    document: "agent402-catalog-fingerprints",
    version: 1,
    url: `${baseUrl}${CATALOG_FINGERPRINTS_PATH}`,
    algorithm: "sha256",
    canonicalization: "RFC 8785 (JCS)",
    covers: [...CATALOG_FINGERPRINT_FIELDS],
    use: "Each fingerprint is sha256 over the canonical JSON of the route's method, path, priceRule (list price; quoted from the body with its range; or priced by the model named), inputSchema, outputSchema (the 200 schema /openapi-full.json publishes) and description. Pin it when you approve a route and review the route again when it changes. ?slug=<slug> narrows the rows; listFingerprint covers every route.",
    connector: `${baseUrl}/mcp${FINGERPRINTS_SUBPATH}`,
    listFingerprint: whole,
    routes: rows.length,
    ...(slug ? { slug } : {}),
    tools: shown,
  };
  if (!signer) return doc;
  const key = `${signer.kid}|${whole}`;
  let jws = signed?.get(key);
  if (!jws) {
    jws = signDocumentJws({ v: 1, iss: baseUrl || null, iat: new Date(now()).toISOString(), listFingerprint: whole, tools: rows.map(({ method, path, fingerprint }) => ({ method, path, fingerprint })) }, CATALOG_FINGERPRINTS_JWS_TYP, signer);
    if (signed) {
      if (signed.size >= 4) signed.delete(signed.keys().next().value);
      signed.set(key, jws);
    }
  }
  return { ...doc, signature: { jws, typ: CATALOG_FINGERPRINTS_JWS_TYP, keys: `${baseUrl}${RECEIPT_KEYS_PATH}`, covers: "every route's method, path and fingerprint (the whole list, whatever ?slug= shows)" } };
}
