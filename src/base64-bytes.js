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
 *
 * Since a payment whose transaction text holds any character outside the
 * strict alphabet is refused at intake (isStrictBase64Text, read by
 * src/payment-header.js before any verify or settle), every transaction text a
 * reader sees is canonical ASCII, on which this reader, Node's own decoder on
 * every version and the rails' decoders yield the same bytes. This reader
 * stays for the replay key and the readers no rail consumes, where collapsing
 * spellings is the point; a reader whose answer must name what a rail
 * verifies (the Algorand payer and expiry) decodes the way that rail does.
 */

// Standard base64 only: A-Z a-z 0-9 + /, then at most two "=" at the end. No
// rail this server accepts encodes a transaction in base64url, and no
// whitespace, "-", "_", inner "=" or character past 0x7F is ever read.
const STRICT_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/**
 * Whether `text` is a transaction's base64 in the one spelling every decoder
 * reads alike: a non-empty string of the standard alphabet, padded to a
 * multiple of four when it carries "=", and never one character past a
 * multiple of four (which spells no byte). Pure.
 * @param {unknown} text
 * @returns {boolean}
 */
export function isStrictBase64Text(text) {
  if (typeof text !== "string" || !text || !STRICT_BASE64.test(text)) return false;
  return text.includes("=") ? text.length % 4 === 0 : text.length % 4 !== 1;
}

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
