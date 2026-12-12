// A copy of src/base64-bytes.js: this package has its own lockfile and never
// imports outside facilitator/ (scripts/test-ci-facilitator-scope.js). The
// function is held equal to the server's by scripts/test-base64-reader-spellings.js.
//
/**
 * The bytes an encoded transaction field stands for, read the way the
 * facilitators read it. Node's base64 decoder (which @x402/avm uses, and
 * which our Stellar readers decode with before stellar-sdk 17's XDR reader,
 * whose own base64 reader refuses what Node's skips) skips every character
 * outside the alphabet, reads "-" and "_" as "+" and "/", stops at the first
 * "=", and reads each UTF-16 code unit by its low byte; @solana/kit's decoder
 * accepts a subset of those spellings and yields the same bytes for each. So
 * many texts spell one transaction, and only the decoded bytes are its
 * identity: a size cap, a hash or a decode is applied to these bytes, never to
 * the text's own length or characters.
 */

/**
 * The decoded bytes of `text`, or null when it is not a non-empty string or
 * decodes to nothing. `maxBytes` is not applied here: a caller decides what an
 * over-size transaction means, measured on the bytes this returns.
 * @param {unknown} text
 * @returns {Buffer|null}
 */
export function base64BytesOf(text) {
  if (typeof text !== "string" || !text) return null;
  // Each code unit is read by its low byte first ("latin1"), then decoded:
  // the reading above, held whatever Node's own decoder does with a code unit
  // past 0xFF (Node 24.24.0's skips it where earlier ones read its low byte),
  // so one transaction keeps one identity on every Node this server runs.
  const bytes = Buffer.from(Buffer.from(text, "latin1").toString("latin1"), "base64");
  return bytes.length ? bytes : null;
}
