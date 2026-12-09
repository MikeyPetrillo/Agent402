// The coarse shape of an x402 payment header that did not decode, for the
// payment refusal record (src/payment-refusals.js) and the malformed-header
// 402's detail (src/payment-reject.js).
//
// Two words from closed sets, never any part of the value: the encoding the
// bytes look like (HEADER_SHAPES) and a length band (HEADER_LENGTH_BANDS).
// Neither holds a character the caller chose, so a row can be read by the
// operator and kept 90 days like the rest of the record. Pure; never throws.

export const HEADER_SHAPES = Object.freeze([
  "empty",             // nothing but whitespace
  "raw-json",          // JSON text sent as is ({...} or [...]), not base64
  "url-encoded",       // percent-escapes (%XX) in the value
  "scheme-prefixed",   // a word, a space, then a token ("Bearer ...", "x402 ...")
  "jwt-like",          // three dot-separated base64url parts
  "hex",               // hex digits, with or without 0x
  "base64url",         // the URL-safe alphabet (- or _), not one JSON object
  "base64-of-non-json", // the standard alphabet, not one JSON object
  "other",             // none of the above
]);
export const HEADER_LENGTH_BANDS = Object.freeze(["lt64", "64-511", "512-2047", "2048-8191", "8192+"]);

/** The length band of a value of `n` characters. */
export function headerLengthBand(n) {
  const len = Number.isFinite(n) && n > 0 ? n : 0;
  return len < 64 ? "lt64" : len < 512 ? "64-511" : len < 2048 ? "512-2047" : len < 8192 ? "2048-8191" : "8192+";
}

// Each test reads at most this many characters, so a long value costs a
// bounded scan (the header itself is already held to the server's limit).
const SCAN_MAX = 16_384;

/** The shape word of a header value that did not decode. */
export function paymentHeaderShapeOf(value) {
  try {
    if (typeof value !== "string") return "other";
    const s = value.slice(0, SCAN_MAX).replace(/^(?:﻿|ï»¿)/, "").trim();
    if (!s) return "empty";
    if (s[0] === "{" || s[0] === "[") return "raw-json";
    if (/%[0-9A-Fa-f]{2}/.test(s)) return "url-encoded";
    if (/^[A-Za-z][A-Za-z0-9_-]{0,31} +\S+$/.test(s)) return "scheme-prefixed";
    if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(s)) return "jwt-like";
    if (/^(?:0[xX])?[0-9a-fA-F]+$/.test(s) && (s.length - (/^0[xX]/.test(s) ? 2 : 0)) % 2 === 0) return "hex";
    const compact = s.replace(/[\t\n\f\r ]+/g, "");
    if (/^[A-Za-z0-9_-]+={0,2}$/.test(compact) && /[-_]/.test(compact)) return "base64url";
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return "base64-of-non-json";
    return "other";
  } catch { return "other"; }
}

/** `{ shape, lengthBand }` for a header value that did not decode. */
export function paymentHeaderShape(value) {
  const len = typeof value === "string" ? value.length : 0;
  return { shape: paymentHeaderShapeOf(value), lengthBand: headerLengthBand(len) };
}

// ---- the structure of a header that was refused unread -----------------------
// For the refusal record only: what a header that could not be read as a
// payment (malformed-header), or one that named another x402 version, was
// built of. Which header carried it, the encoding its bytes read as, the
// NAMES of its top-level keys, its x402Version, and the scheme and network it
// names when it names them. Never a value from inside `payload` (no
// signature, authorization, transaction, address, amount or nonce): the
// readers below look at the top level and the `accepted` block's scheme and
// network only. Every word is held to a narrow pattern; anything else is not
// kept.
export const HEADER_ENCODINGS = Object.freeze(["base64", "json", "url-encoded", "quoted", "other"]);
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const WORD_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const NETWORK_RE = /^[a-z0-9][a-z0-9-]{0,31}(?::[A-Za-z0-9_-]{1,64})?$/;
export const STRUCTURE_MAX_KEYS = 12;
const objectOf = (text) => {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
};
const fromBase64 = (s) => {
  const t = s.replace(/[\t\n\f\r ]+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!t || t.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(t)) return null;
  try { return objectOf(Buffer.from(t, "base64").toString("utf8")); } catch { return null; }
};
/** The parsed top-level object of `value` and the encoding it was read in. */
function readStructure(value) {
  let s = value.slice(0, SCAN_MAX).replace(/^(?:﻿|ï»¿)/, "").trim();
  if (!s) return { encoding: "other", obj: null };
  if (s[0] === "{") return { encoding: "json", obj: objectOf(s) };
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    s = s.slice(1, -1).trim();
    return { encoding: "quoted", obj: s[0] === "{" ? objectOf(s) : fromBase64(s) };
  }
  if (/%[0-9A-Fa-f]{2}/.test(s)) {
    let u = null;
    try { u = decodeURIComponent(s).trim(); } catch { u = null; }
    return { encoding: "url-encoded", obj: u ? (u[0] === "{" ? objectOf(u) : fromBase64(u)) : null };
  }
  const b = fromBase64(s);
  if (b) return { encoding: "base64", obj: b };
  return { encoding: /^[A-Za-z0-9+/_-]+={0,2}$/.test(s.replace(/[\t\n\f\r ]+/g, "")) ? "base64" : "other", obj: null };
}
/**
 * `{ header, encoding, keys, otherKeys, x402Version, scheme, network }` for a
 * payment header value. `header` is the header name it came in (when one of
 * the two payment headers), `keys` the sorted top-level key names that fit
 * the pattern (at most STRUCTURE_MAX_KEYS), `otherKeys` how many more there
 * were; the rest null when absent. Pure; never throws.
 */
export function paymentHeaderStructure(value, { header = null } = {}) {
  const out = { header: header === "payment-signature" || header === "x-payment" ? header : null, encoding: "other", keys: [], otherKeys: 0, x402Version: null, scheme: null, network: null };
  try {
    if (typeof value !== "string") return out;
    const { encoding, obj } = readStructure(value);
    out.encoding = encoding;
    if (!obj) return out;
    const names = Object.keys(obj);
    const kept = names.filter((k) => KEY_RE.test(k)).sort();
    out.keys = kept.slice(0, STRUCTURE_MAX_KEYS);
    out.otherKeys = names.length - out.keys.length;
    const v = obj.x402Version;
    out.x402Version = Number.isInteger(v) && v >= 0 && v <= 99 ? v : v === undefined ? null : "other";
    const acc = obj.accepted && typeof obj.accepted === "object" && !Array.isArray(obj.accepted) ? obj.accepted : null;
    const scheme = acc?.scheme ?? obj.scheme;
    const network = acc?.network ?? obj.network;
    out.scheme = typeof scheme === "string" && WORD_RE.test(scheme) ? scheme : null;
    out.network = typeof network === "string" && NETWORK_RE.test(network) ? network : null;
    return out;
  } catch { return out; }
}
