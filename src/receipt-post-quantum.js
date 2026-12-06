// A second signature on signed receipts: ML-DSA-65 (FIPS 204), beside the
// Ed25519 one every receipt carries (src/receipt-signing.js).
//
// Off unless RECEIPT_PQ_SIGNING_KEY is set, and nothing about the receipt
// itself changes when it is: the header, the record, the Ed25519 signature,
// the `keys` list and the `valid` verdict are the same bytes and words.
//
// Where it travels: never in a response header. The signature is 3,309 bytes
// (4,412 in base64url), and Node clients refuse a response whose headers
// reach 16,384 bytes in all. It is made when a receipt is kept
// (src/receipt-store.js), after the answer was sent, and is kept in the
// receipt's own row, so it goes wherever the receipt goes: POST
// /api/receipts/verify answers it for a kept receipt, and GET
// /api/receipt/<token> answers it beside a streamed one. A receipt the store
// does not keep has none.
//
// It is only ever made from the receipt this server just issued, never on
// request: signing what a caller submits, on the strength of its Ed25519
// signature, would turn a forged Ed25519 signature into a second valid one.
//
// Format: a compact JWS with a detached payload (RFC 7515, Appendix F),
// `<header>..<signature>`. The payload is the receipt's own middle part, so
// the signing input is `<header>.<receipt payload>`. The header names alg
// ML-DSA-65, the kid and the typ below.
//
// Key settings (this module is the only reader; a value that does not read
// leaves the second signature off, with the reason logged and never the
// value, and the Ed25519 receipt goes on as before):
//   RECEIPT_PQ_SIGNING_KEY       a PKCS8 ML-DSA-65 private key in PEM, the
//                                whole PEM base64-encoded as one line
//   RECEIPT_PQ_SIGNING_KEY_ID    the key id (1-32 of A-Z a-z 0-9 . _ -)
//   RECEIPT_PQ_SIGNING_KEY_VALID_FROM  optional ISO date it is valid from
//   RECEIPT_PQ_RETIRED_KEYS      optional JSON array of earlier public keys
//                                [{ kid, pub, validFrom, validUntil }] (pub:
//                                the raw 1952-byte key, base64url)
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

export const RECEIPT_PQ_ALG = "ML-DSA-65";
export const RECEIPT_PQ_TYP = "agent402-receipt-pq+jws";
const KEY_TYPE = "ml-dsa-65";
const PUB_BYTES = 1952;
const SIG_BYTES = 3309;
/** The longest detached signature read. */
export const RECEIPT_PQ_MAX_CHARS = 6000;
const KID_RE = /^[A-Za-z0-9._-]{1,32}$/;
const b64u = (v) => Buffer.from(v).toString("base64url");

function isoOrNull(v, name) {
  if (v == null || v === "") return null;
  const t = Date.parse(String(v));
  if (!Number.isFinite(t)) throw new Error(`${name} is not a date`);
  return new Date(t).toISOString();
}
const publicKeyOf = (pub) => createPublicKey({ key: { kty: "AKP", alg: RECEIPT_PQ_ALG, pub }, format: "jwk" });

/** Parse the settings: { signer, keys, error }. Never throws, never quotes a value. */
export function loadPostQuantumKeys(env = process.env) {
  const text = (name) => (typeof env[name] === "string" ? env[name].trim() : "");
  const raw = text("RECEIPT_PQ_SIGNING_KEY");
  let retired = [];
  let retiredRead = false;
  try {
    if (text("RECEIPT_PQ_RETIRED_KEYS")) {
      let list;
      try { list = JSON.parse(env.RECEIPT_PQ_RETIRED_KEYS); } catch { throw new Error("RECEIPT_PQ_RETIRED_KEYS is not JSON"); }
      if (!Array.isArray(list)) throw new Error("RECEIPT_PQ_RETIRED_KEYS is not a JSON array");
      for (const k of list) {
        if (!k || typeof k !== "object" || !KID_RE.test(String(k.kid || ""))) throw new Error("RECEIPT_PQ_RETIRED_KEYS has an entry without a usable kid");
        const pub = String(k.pub || "");
        if (Buffer.from(pub, "base64url").length !== PUB_BYTES) throw new Error(`RECEIPT_PQ_RETIRED_KEYS ${k.kid}: pub is not a ${PUB_BYTES}-byte base64url key`);
        let publicKey;
        try { publicKey = publicKeyOf(pub); } catch { throw new Error(`RECEIPT_PQ_RETIRED_KEYS ${k.kid}: pub does not read as an ${RECEIPT_PQ_ALG} key here`); }
        retired.push({ kid: k.kid, pub, publicKey, validFrom: isoOrNull(k.validFrom, `RECEIPT_PQ_RETIRED_KEYS ${k.kid} validFrom`), validUntil: isoOrNull(k.validUntil, `RECEIPT_PQ_RETIRED_KEYS ${k.kid} validUntil`), status: "retired" });
      }
    }
    retiredRead = true;
    if (!raw) return { signer: null, keys: retired, error: null };
    const kid = text("RECEIPT_PQ_SIGNING_KEY_ID");
    if (!KID_RE.test(kid)) throw new Error("RECEIPT_PQ_SIGNING_KEY_ID is missing or not 1-32 of A-Z a-z 0-9 . _ -");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error("RECEIPT_PQ_SIGNING_KEY is not one line of base64");
    let privateKey;
    try { privateKey = createPrivateKey({ key: Buffer.from(raw, "base64").toString("utf8").trim(), format: "pem" }); } catch { throw new Error("RECEIPT_PQ_SIGNING_KEY does not decode to a PKCS8 PEM private key this Node reads"); }
    if (privateKey.asymmetricKeyType !== KEY_TYPE) throw new Error(`RECEIPT_PQ_SIGNING_KEY is a ${privateKey.asymmetricKeyType} key, not ${RECEIPT_PQ_ALG}`);
    if (retired.some((k) => k.kid === kid)) throw new Error("RECEIPT_PQ_SIGNING_KEY_ID is also listed in RECEIPT_PQ_RETIRED_KEYS");
    const validFrom = isoOrNull(env.RECEIPT_PQ_SIGNING_KEY_VALID_FROM, "RECEIPT_PQ_SIGNING_KEY_VALID_FROM");
    const publicKey = createPublicKey(privateKey);
    const { pub } = publicKey.export({ format: "jwk" });
    return { signer: { kid, privateKey }, keys: [{ kid, pub, publicKey, validFrom, validUntil: null, status: "current" }, ...retired], error: null };
  } catch (e) {
    // A list that read stays published, so what its keys signed still verifies.
    if (!retiredRead) retired = [];
    return { signer: null, keys: retired, error: String(e?.message || "RECEIPT_PQ_SIGNING_KEY is unusable").replace(/[\r\n]/g, " ").slice(0, 200) };
  }
}

let LOADED = null;
/** The process's settings, read once. */
export function postQuantumKeys() { if (!LOADED) LOADED = loadPostQuantumKeys(); return LOADED; }
/** Test hook: re-read the settings from `env`. */
export function resetPostQuantumKeys(env) { LOADED = env ? loadPostQuantumKeys(env) : null; return postQuantumKeys(); }
/** True while this server publishes a post-quantum receipt key. */
export function postQuantumPublished() { return postQuantumKeys().keys.length > 0; }

const RECEIPT_PQ_FORMAT = `A second signature (${RECEIPT_PQ_ALG}) on receipts this server keeps: a compact JWS with a detached payload, <header>..<signature>, over <header>.<the receipt's payload part>. The verify address answers it for a kept receipt; no response header carries it.`;
/** The part of the receipt key document that names these keys, or null. The
 *  signed offers (src/offer-signing.js) publish their own keys through the
 *  same shape: `loaded` is their settings and `format` their sentence. */
export function postQuantumKeyDocument({ loaded = postQuantumKeys(), format = RECEIPT_PQ_FORMAT } = {}) {
  const { signer, keys } = loaded;
  if (!keys.length) return null;
  return {
    signing: !!signer,
    format,
    keys: keys.map((k) => ({ kid: k.kid, kty: "AKP", alg: RECEIPT_PQ_ALG, use: "sig", pub: k.pub, status: k.status, validFrom: k.validFrom, validUntil: k.validUntil })),
  };
}

const payloadPartOf = (receipt) => {
  const parts = typeof receipt === "string" ? receipt.trim().split(".") : [];
  return parts.length === 3 && parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p)) ? parts[1] : null;
};

// What signing did in this process: counts and whether the last attempt
// failed, for the status word below. Never a receipt or a key. Only receipt
// signatures count (a signed offer's second signature uses its own typ).
const signCounts = { signed: 0, failed: 0, lastFailed: false };

/** The second signature over a receipt this server issued, or null (off, or
 *  it could not sign). Never throws. `typ` and `tag` let a signed offer
 *  (src/offer-signing.js) use the same signer under its own typ and log tag. */
export function signPostQuantum(receipt, signer = postQuantumKeys().signer, { typ = RECEIPT_PQ_TYP, tag = "receipts" } = {}) {
  const counted = typ === RECEIPT_PQ_TYP;
  try {
    const payload = signer ? payloadPartOf(receipt) : null;
    if (!payload) return null;
    const head = b64u(JSON.stringify({ alg: RECEIPT_PQ_ALG, kid: signer.kid, typ }));
    const out = `${head}..${b64u(sign(null, Buffer.from(`${head}.${payload}`), signer.privateKey))}`;
    if (counted) { signCounts.signed++; signCounts.lastFailed = false; }
    return out;
  } catch (e) {
    if (counted) { signCounts.failed++; signCounts.lastFailed = true; }
    console.warn(`[${tag}] second signature not made: ${String(e?.message || e).slice(0, 120)}`);
    return null;
  }
}

/**
 * The `receiptPostQuantum` word on /api/gateway-status:
 *   off          RECEIPT_PQ_SIGNING_KEY unset, no key published
 *   verify-only  no signing key, earlier keys still published (a rollback)
 *   on           signing, and the last attempt signed
 *   attention    a setting was refused at boot (the second signature is
 *                off), the key is set while receipts themselves are not
 *                signed (so it has nothing to sign over), or the last
 *                attempt to sign failed
 * `receiptSigning` is whether the Ed25519 receipt is signed
 * (src/receipt-signing.js reads this module, so the caller passes it in).
 * The operator also gets the key id and the counts; never a key.
 */
export function postQuantumStatus({ receiptSigning, full = false, env = process.env } = {}) {
  const { signer, keys, error } = postQuantumKeys();
  const set = typeof env.RECEIPT_PQ_SIGNING_KEY === "string" && env.RECEIPT_PQ_SIGNING_KEY.trim() !== "";
  const status = error || (signer && (receiptSigning === false || signCounts.lastFailed)) ? "attention"
    : signer ? "on"
      : keys.length ? "verify-only"
        : set ? "attention" : "off";
  if (!full) return { status };
  return { status, kid: signer?.kid ?? null, published: keys.map((k) => k.kid), reason: error || null, receiptSigning: receiptSigning !== false, signed: signCounts.signed, failed: signCounts.failed };
}

// A receipt's iat is an ISO time; an offer's is unix seconds (its own issuedAtMs).
const receiptIssuedAtMs = (record) => Date.parse(record?.iat);
/** Check a detached second signature against the receipt it came with: {
 *  valid, reason, alg, kid }. Never throws. `typ` and `issuedAtMs` (the
 *  record's issue time in ms) let a signed offer be checked the same way. */
export function verifyPostQuantum(receipt, signature, { keys = postQuantumKeys().keys, typ = RECEIPT_PQ_TYP, issuedAtMs = receiptIssuedAtMs } = {}) {
  let kid = null;
  const out = (valid, reason) => ({ valid, reason, alg: RECEIPT_PQ_ALG, kid });
  const payload = payloadPartOf(receipt);
  const m = typeof signature === "string" && signature.length <= RECEIPT_PQ_MAX_CHARS ? /^([A-Za-z0-9_-]+)\.\.([A-Za-z0-9_-]+)$/.exec(signature.trim()) : null;
  if (!payload || !m) return out(false, "not_a_detached_jws");
  let head, record;
  try { head = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")); record = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return out(false, "unreadable"); }
  if (!head || head.alg !== RECEIPT_PQ_ALG || head.typ !== typ || typeof head.kid !== "string" || !KID_RE.test(head.kid)) return out(false, "unexpected_header");
  kid = head.kid;
  const key = keys.find((k) => k.kid === kid);
  if (!key) return out(false, "unknown_kid");
  const sig = Buffer.from(m[2], "base64url");
  let good = false;
  try { good = sig.length === SIG_BYTES && verify(null, Buffer.from(`${m[1]}.${payload}`), key.publicKey, sig); } catch { good = false; }
  if (!good) return out(false, "bad_signature");
  let iat = NaN;
  try { iat = issuedAtMs(record); } catch { iat = NaN; }
  const inWindow = Number.isFinite(iat) && (!key.validFrom || iat >= Date.parse(key.validFrom)) && (!key.validUntil || iat < Date.parse(key.validUntil));
  return inWindow ? out(true, null) : out(false, "key_not_valid_at_issue");
}

/**
 * The `postQuantum` field of a receipt check: the signature the caller kept
 * (`submitted`) checked, or the one kept with the receipt (`kept`, a lookup
 * made only for a receipt whose own signature verified) with its check.
 * Undefined (no field) while no key is published; null when none is kept.
 */
export async function postQuantumVerdict({ receipt, submitted, receiptValid, kept }) {
  if (!postQuantumPublished()) return undefined;
  if (typeof submitted === "string") return verifyPostQuantum(receipt, submitted);
  if (!receiptValid) return undefined;
  let signature;
  try { signature = await kept(receipt); } catch { return { valid: null, reason: "store_unavailable", alg: RECEIPT_PQ_ALG, kid: null }; }
  return signature ? { ...verifyPostQuantum(receipt, signature), signature } : null;
}
