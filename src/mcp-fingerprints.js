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
