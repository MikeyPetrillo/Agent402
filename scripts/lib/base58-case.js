// Case flips for base58 negative checks. Base58 has no I, O or l, so a flipped
// letter can leave the alphabet: an "o" upper-cased is not base58 at all, and a
// check that expects "another casing is another address" then reads a shape
// refusal instead. These helpers say which flip a check means.
export const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const IN = new Set(BASE58_ALPHABET);
const flip = (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
const isLetter = (c) => /^[A-Za-z]$/.test(c);

/** True when every character of s is in the base58 alphabet. */
export function isBase58(s) {
  return typeof s === "string" && s.length > 0 && [...s].every((c) => IN.has(c));
}

/**
 * s with its first letter whose other case is also base58 flipped: a valid,
 * different base58 string. Throws when s has no such letter.
 */
export function otherCaseBase58(s) {
  const i = [...s].findIndex((c) => isLetter(c) && IN.has(c) && IN.has(flip(c)));
  if (i < 0) throw new Error("no letter of this string has a base58 other case");
  return s.slice(0, i) + flip(s[i]) + s.slice(i + 1);
}

/**
 * s with its first letter whose other case is NOT base58 flipped (o or i
 * upper-cased, L lower-cased): no longer base58. Null when s has none.
 */
export function otherCaseOutsideBase58(s) {
  const i = [...s].findIndex((c) => isLetter(c) && IN.has(c) && !IN.has(flip(c)));
  return i < 0 ? null : s.slice(0, i) + flip(s[i]) + s.slice(i + 1);
}
