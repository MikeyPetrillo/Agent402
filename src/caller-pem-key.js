// A PEM public key that came from outside the process (a caller's input, a
// fetched listing) becomes a KeyObject only through here.
//
// An encrypted PEM (an "ENCRYPTED PRIVATE KEY" block, or a traditional block
// whose RFC 1421 headers say "Proc-Type: 4,ENCRYPTED" / "DEK-Info") asks
// OpenSSL for a passphrase. A Node release before 24.24.0 could block the
// event loop on that prompt (CVE-2026-143948). Two layers, so neither alone
// is load-bearing:
//   1. such a PEM is refused before any crypto call: no BEGIN label names
//      ENCRYPTED, and no armor block carries a header line (a public key
//      block never has one);
//   2. the key is read with an explicit empty passphrase, so OpenSSL never
//      reaches its prompt callback; an encrypted key that slipped past (1)
//      fails to decrypt instead of waiting.
// The armored text is all a caller can control here, so the check reads
// only it; a KeyObject passed in by our own code is returned as is.
import { createPublicKey, KeyObject } from "node:crypto";

const BEGIN_RE = /-----BEGIN ([^-\r\n]*)-----/g;

/** Why this PEM text is refused as an encrypted key, or null. */
export function pemEncryptionReason(pem) {
  const text = String(pem ?? "");
  for (const m of text.matchAll(BEGIN_RE)) {
    if (/ENCRYPTED/i.test(m[1])) return `an "${m[1].trim()}" block is encrypted`;
  }
  if (/^[ \t]*Proc-Type[ \t]*:/im.test(text)) return "the PEM carries a Proc-Type header (an encrypted key)";
  if (/^[ \t]*DEK-Info[ \t]*:/im.test(text)) return "the PEM carries a DEK-Info header (an encrypted key)";
  // Any RFC 1421 header line inside an armor block: a public key has none.
  const blocks = text.split(/-----BEGIN [^-\r\n]*-----/).slice(1);
  for (const b of blocks) {
    const body = b.split(/-----END /)[0];
    if (/^[ \t]*[A-Za-z][A-Za-z0-9-]*[ \t]*:/m.test(body)) return "the PEM carries header lines (an encrypted key)";
  }
  return null;
}

/** An Error marking an encrypted PEM; `field` names the input it came from. */
export class EncryptedPemError extends Error {
  constructor(reason, field) {
    super(field ? `"${field}" is an encrypted PEM; pass an unencrypted public key (${reason})` : `encrypted PEM refused (${reason})`);
    this.code = "pem_encrypted";
    this.field = field || null;
  }
}

/**
 * The public KeyObject for an outside PEM. Throws EncryptedPemError before any
 * crypto call for an encrypted PEM, and the crypto error for an unusable one.
 */
export function publicKeyFromOutsidePem(pem, { field } = {}) {
  if (pem instanceof KeyObject) return pem;
  const reason = pemEncryptionReason(pem);
  if (reason) throw new EncryptedPemError(reason, field);
  return createPublicKey({ key: String(pem), format: "pem", passphrase: "" });
}
