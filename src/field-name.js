// The one rule a seller-written field name is published by, shared by the
// request contract (src/request-contract.js) and the response contract
// (src/response-contract.js), so both publish the same names: the identifier
// charset, then the identifier rule (identifierNameOk, src/listing-text.js:
// at most IDENTIFIER_MAX_WORDS words, no host, no directive word by position).
// A dotted path is read per name and whole, so a directive spelled one word
// per nesting level is no path.
import { identifierNameOk, identifierPathDirects } from "./listing-text.js";

// An identifier: a letter or "_" first, then letters, digits, "_", ".", "-"
// and array indexes ("items[0]"), at most 64 characters (a real response
// field name runs past 41: "domain_mx_amazon_ses_migration_observation").
export const SAFE_NAME = /^[A-Za-z_](?:[A-Za-z0-9_.\-]|\[\d{0,4}\]){0,63}$/;
// Names that address an object's prototype rather than a property on it. The
// charset allowlist passes them, and a caller that walks these names into an
// object (probeBodyFor did) writes onto Object.prototype for the whole process.
export const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/** A name we are willing to publish, or null. Anything else is dropped rather
 *  than escaped or truncated: a name that does not look like a name is not
 *  evidence. */
export function safeName(n) {
  if (typeof n !== "string" || !SAFE_NAME.test(n) || RESERVED_NAMES.has(n)) return null;
  return identifierNameOk(n) ? n : null;
}
/** Whether a path, as its names joined so far, reads as a directive. */
export const pathDirects = (parts) => identifierPathDirects(parts);
/** A dotted path whose every name is a safe name and which reads as no
 *  directive whole, else null. */
export function safeBodyPath(p, nameOk = safeName) {
  if (typeof p !== "string") return null;
  const parts = p.split(".");
  return parts.every((seg) => nameOk(seg)) && !identifierPathDirects(parts) ? p : null;
}
