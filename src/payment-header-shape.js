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
