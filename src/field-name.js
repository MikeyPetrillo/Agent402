// The one rule a seller-written field name is published by, shared by the
// request contract (src/request-contract.js) and the response contract
// (src/response-contract.js), so both publish the same names.
//
// Two tiers. A name is STORED when it fits the identifier charset
// (storableName). It is SERVED as a visible value only when it is data-shaped
// by a closed structural rule (safeName): the identifier rule
// (identifierNameOk, src/listing-text.js: no host, no directive word by
// position) AND at most FIELD_NAME_MAX_TOKENS words (identifierWords: split at
// separators, digits and case changes), each a word of the field vocabulary
// (src/field-vocabulary.js, drawn from real field names) or a short word of
// one or two letters. A sentence needs words a field name never uses, or more
// of them than a field name has; so a name is shown by what it is made of, not
// refused by the phrases it might spell. Every stored name the rule does not
// show is served inside the contract's sellerProvided envelope (untrusted),
// never dropped. A dotted path is read per name and whole.
import { identifierNameOk, identifierPathDirects, identifierWords } from "./listing-text.js";
import { FIELD_VOCABULARY } from "./field-vocabulary.js";

// An identifier: a letter or "_" first, then letters, digits, "_", ".", "-"
// and array indexes ("items[0]"), at most 64 characters (a real response
// field name runs past 41: "domain_mx_amazon_ses_migration_observation").
export const SAFE_NAME = /^[A-Za-z_](?:[A-Za-z0-9_.\-]|\[\d{0,4}\]){0,63}$/;
// Names that address an object's prototype rather than a property on it. The
// charset allowlist passes them, and a caller that walks these names into an
// object (probeBodyFor did) writes onto Object.prototype for the whole process.
export const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/** At most this many words in a name served as a visible value. */
export const FIELD_NAME_MAX_TOKENS = 4;
// One- and two-letter words that are pronouns, not data.
const SHORT_EXCLUDED = new Set(["me", "we"]);
const tokenOk = (t) => { const k = t.toLowerCase(); return k.length <= 2 ? !SHORT_EXCLUDED.has(k) : FIELD_VOCABULARY.has(k); };
/** Whether a name is data-shaped: at most FIELD_NAME_MAX_TOKENS words, each
 *  in the field vocabulary or one or two letters long. */
export function fieldNameDataShaped(n) {
  if (typeof n !== "string") return false;
  const words = identifierWords(n);
  return words.length <= FIELD_NAME_MAX_TOKENS && words.every(tokenOk);
}
/** A name we keep (the identifier charset, never a prototype key), or null.
 *  Anything else is dropped rather than escaped or truncated: a name that
 *  does not look like a name is not evidence. */
export function storableName(n) {
  return typeof n === "string" && SAFE_NAME.test(n) && !RESERVED_NAMES.has(n) ? n : null;
}
/** A name we serve as a visible value, or null (a storable name that is not
 *  is served in the sellerProvided envelope). */
export function safeName(n) {
  return storableName(n) && identifierNameOk(n) && fieldNameDataShaped(n) ? n : null;
}
/** A dotted path whose every name is storable, else null. */
export function storableBodyPath(p) {
  return typeof p === "string" && p.split(".").every((seg) => storableName(seg)) ? p : null;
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
