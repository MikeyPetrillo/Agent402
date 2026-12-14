// The one rule a seller-written field name is kept by, shared by the request
// contract (src/request-contract.js) and the response contract
// (src/response-contract.js), so both keep the same names.
//
// A name is STORED when it fits the identifier charset (storableName). Every
// stored name is a seller's word: it is served only inside the contract's
// sellerProvided envelope (labeled seller-provided, fenced as data), never as
// a visible value of ours, and a decision prompt reads it only as a neutral
// token with the name fenced as seller data (services/decide/llm.js). No word
// list decides which names a reader sees bare. A dotted path is read per name.

// An identifier: a letter or "_" first, then letters, digits, "_", ".", "-"
// and array indexes ("items[0]"), at most 64 characters (a real response
// field name runs past 41: "domain_mx_amazon_ses_migration_observation").
export const SAFE_NAME = /^[A-Za-z_](?:[A-Za-z0-9_.\-]|\[\d{0,4}\]){0,63}$/;
// Names that address an object's prototype rather than a property on it. The
// charset allowlist passes them, and a caller that walks these names into an
// object (probeBodyFor did) writes onto Object.prototype for the whole process.
export const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/** A name we keep (the identifier charset, never a prototype key), or null.
 *  Anything else is dropped rather than escaped or truncated: a name that
 *  does not look like a name is not evidence. */
export function storableName(n) {
  return typeof n === "string" && SAFE_NAME.test(n) && !RESERVED_NAMES.has(n) ? n : null;
}
/** The longest body path kept: the longest token the seller's envelope
 *  serves as data (servedDataToken in src/listing-text.js), so a path kept
 *  here is never dropped there unseen; a longer one is dropped here, as any
 *  name that is not storable is. */
export const BODY_PATH_MAX = 256;
/** A dotted path whose every name is storable, at most BODY_PATH_MAX long, else null. */
export function storableBodyPath(p) {
  return typeof p === "string" && p.length <= BODY_PATH_MAX && p.split(".").every((seg) => storableName(seg)) ? p : null;
}
