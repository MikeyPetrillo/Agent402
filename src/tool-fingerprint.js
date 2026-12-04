// One MCP tool definition's fingerprint: sha256 over the RFC 8785 (JCS)
// canonical JSON of the fields a client approves, with the list price of a
// priced tool. The hosted connector (src/mcp-fingerprints.js) and the stdio
// package list the same value for the same definition, so this module imports
// only node:crypto and mcp/ ships a byte-identical copy
// (scripts/test-mcp-fingerprints.js).
import { createHash } from "node:crypto";

/** The `_meta` key a tools/list entry carries its fingerprint under. */
export const FINGERPRINT_META_KEY = "tools.agent402/fingerprint";
/** The definition fields a fingerprint covers, in the order the docs name them. */
export const FINGERPRINT_FIELDS = Object.freeze(["name", "title", "description", "inputSchema", "outputSchema", "annotations", "price"]);

/** "sha256:<hex>" of a text. */
export const sha256 = (text) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

/**
 * The RFC 8785 (JCS) form of a JSON value: object keys sorted by UTF-16 code
 * units, no whitespace, strings and numbers as JSON.stringify writes them
 * (which JCS adopts). Members whose value is undefined are left out, as JSON
 * leaves them out. Depth is bounded at 64: a listing never nests this deep.
 */
export function canonicalJson(value, depth = 0) {
  if (depth > 64) throw new Error("canonicalJson: nested too deep");
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return "null";
    const s = JSON.stringify(value);
    return s === undefined ? "null" : s;
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v, depth + 1)).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined && typeof value[k] !== "function").sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k], depth + 1)}`).join(",")}}`;
}

/** The fields of a listed tool a fingerprint covers (FINGERPRINT_FIELDS),
 *  with `price` the tool's list price when it has one. */
export function fingerprintInput(tool, price = null) {
  const out = {};
  for (const f of FINGERPRINT_FIELDS) {
    if (f === "price") continue;
    if (tool && tool[f] !== undefined) out[f] = tool[f];
  }
  if (typeof price === "string" && price) out.price = price;
  return out;
}

/** One tool's fingerprint: "sha256:<hex>" over canonicalJson(fingerprintInput). */
export function toolFingerprint(tool, price = null) {
  return sha256(canonicalJson(fingerprintInput(tool, price)));
}

/** A listing with each entry's fingerprint in its _meta (other _meta keys kept). */
export function withFingerprints(tools, priceOf = () => null) {
  return tools.map((t) => {
    const { _meta, ...def } = t;
    return { ...t, _meta: { ...(_meta && typeof _meta === "object" ? _meta : {}), [FINGERPRINT_META_KEY]: toolFingerprint(def, priceOf(t.name)) } };
  });
}
