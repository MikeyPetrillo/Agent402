// The one compare for a secret, a token, a signature or a MAC against the
// value a request presents. Both sides are hashed with SHA-256 first and the
// two digests compared with timingSafeEqual, so the time taken says nothing
// about either value, its length included (a length check before the compare
// returns early on a mismatch and so tells a prober the secret's length).
//
// src/ calls timingSafeEqual nowhere else, and never compares a secret with
// === or !== (scripts/test-secret-equal.js scans for both).
import { createHash, timingSafeEqual } from "node:crypto";

const bytesOf = (v) => (typeof v === "string" ? Buffer.from(v, "utf8") : Buffer.from(v.buffer, v.byteOffset, v.byteLength));
const digestOf = (v) => createHash("sha256").update(bytesOf(v)).digest();

/**
 * Whether two values are the same bytes, in time that depends on neither.
 * A string is read as UTF-8; a Buffer, Uint8Array or other typed array as its
 * bytes. Any other type (null, undefined, a number, an object) is never equal.
 */
export function secretEqual(a, b) {
  const ok = (v) => typeof v === "string" || ArrayBuffer.isView(v);
  if (!ok(a) || !ok(b)) return false;
  return timingSafeEqual(digestOf(a), digestOf(b));
}
