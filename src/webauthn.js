// WebAuthn (passkey) verification for the operator sign-in, on node:crypto
// alone: ES256 (P-256) and EdDSA (Ed25519) keys, attestation "none" (an
// enrolled key is trusted because a signed-in operator enrolled it, never for
// its make), user verification required.
//
// No package: the maintained server library pulls a certificate and ASN.1
// stack for attestation formats this sign-in never accepts, and a global
// metadata polyfill, into the process that guards every operator route. What
// is needed here is small and bounded: a CBOR reader for the attestation
// object and the COSE key (definite lengths only, no tags, no floats, a depth
// and size bound), the authenticator data layout and two signature checks.
//
// Every check is a refusal with a reason (for the access record, never shown
// to the caller in more than one word): wrong type, challenge, origin or rpId
// hash, a missing user-presence or user-verification flag, an unknown key
// type, a bad signature, a counter that did not move forward.
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";

export const COSE_ES256 = -7;
export const COSE_EDDSA = -8;
export const SUPPORTED_ALGS = Object.freeze([COSE_ES256, COSE_EDDSA]);
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;
/** Size bounds on what a browser sends. */
export const MAX_CLIENT_DATA = 2048;
export const MAX_ATTESTATION = 8192;
export const MAX_AUTH_DATA = 2048;
export const MAX_SIGNATURE = 256;
export const MAX_CREDENTIAL_ID = 1023;

export const b64u = (buf) => Buffer.from(buf).toString("base64url");
/** Strict base64url (no padding, no other characters), bounded; null when it is not. */
export function fromB64u(s, max = 16384) {
  if (typeof s !== "string" || !s || s.length > Math.ceil((max * 4) / 3) + 4 || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const b = Buffer.from(s, "base64url");
  return b.length && b.length <= max ? b : null;
}
const sha256 = (b) => createHash("sha256").update(b).digest();

class Refused extends Error { constructor(reason) { super(reason); this.reason = reason; } }
const refuse = (reason) => { throw new Refused(reason); };

// ---- a bounded CBOR reader -------------------------------------------------------
// Major types 0 to 5 and the simple values false, true and null. Definite
// lengths only; map keys are integers or text. Returns { value, end }.
export function decodeCbor(buf, start = 0, { maxDepth = 6, maxItems = 128 } = {}) {
  let items = 0;
  const need = (pos, n) => { if (pos + n > buf.length) refuse("cbor-truncated"); };
  function readLen(info, pos) {
    if (info < 24) return [info, pos];
    if (info === 24) { need(pos, 1); return [buf[pos], pos + 1]; }
    if (info === 25) { need(pos, 2); return [buf.readUInt16BE(pos), pos + 2]; }
    if (info === 26) { need(pos, 4); return [buf.readUInt32BE(pos), pos + 4]; }
    if (info === 27) {
      need(pos, 8);
      const v = buf.readBigUInt64BE(pos);
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) refuse("cbor-length");
      return [Number(v), pos + 8];
    }
    return refuse("cbor-indefinite");
  }
  function item(pos, depth) {
    if (depth > maxDepth) refuse("cbor-depth");
    if (++items > maxItems) refuse("cbor-items");
    need(pos, 1);
    const ib = buf[pos++];
    const major = ib >> 5, info = ib & 31;
    if (major === 7) {
      if (info === 20) return [false, pos];
      if (info === 21) return [true, pos];
      if (info === 22) return [null, pos];
      return refuse("cbor-simple");
    }
    if (major === 6) refuse("cbor-tag");
    let len;
    [len, pos] = readLen(info, pos);
    switch (major) {
      case 0: return [len, pos];
      case 1: return [-1 - len, pos];
      case 2: need(pos, len); return [Buffer.from(buf.subarray(pos, pos + len)), pos + len];
      case 3: {
        need(pos, len);
        const s = buf.subarray(pos, pos + len).toString("utf8");
        return [s, pos + len];
      }
      case 4: {
        if (len > maxItems) refuse("cbor-items");
        const out = [];
        for (let i = 0; i < len; i++) { let v; [v, pos] = item(pos, depth + 1); out.push(v); }
        return [out, pos];
      }
      case 5: {
        if (len > maxItems) refuse("cbor-items");
        const out = new Map();
        for (let i = 0; i < len; i++) {
          let k, v;
          [k, pos] = item(pos, depth + 1);
          if (typeof k !== "number" && typeof k !== "string") refuse("cbor-key");
          if (out.has(k)) refuse("cbor-duplicate-key");
          [v, pos] = item(pos, depth + 1);
          out.set(k, v);
        }
        return [out, pos];
      }
      default: return refuse("cbor-type");
    }
  }
  if (!Buffer.isBuffer(buf)) refuse("cbor-input");
  const [value, end] = item(start, 0);
  return { value, end };
}

// ---- authenticator data ------------------------------------------------------------
/** Parse authenticator data: rpIdHash, flags, signCount, and (AT) the credential. */
export function parseAuthData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37 || buf.length > MAX_AUTH_DATA) refuse("auth-data-size");
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);
  let pos = 37;
  let credential = null;
  if (flags & FLAG_AT) {
    if (buf.length < pos + 18) refuse("auth-data-size");
    const aaguid = buf.subarray(pos, pos + 16); pos += 16;
    const idLen = buf.readUInt16BE(pos); pos += 2;
    if (!idLen || idLen > MAX_CREDENTIAL_ID || buf.length < pos + idLen) refuse("credential-id");
    const id = Buffer.from(buf.subarray(pos, pos + idLen)); pos += idLen;
    const { value: cose, end } = decodeCbor(buf, pos, { maxDepth: 2, maxItems: 16 });
    pos = end;
    credential = { aaguid: Buffer.from(aaguid), id, cose };
  }
  if (flags & FLAG_ED) {
    const { end } = decodeCbor(buf, pos, { maxDepth: 4, maxItems: 64 });
    pos = end;
  }
  if (pos !== buf.length) refuse("auth-data-trailing");
  return { rpIdHash: Buffer.from(rpIdHash), flags, signCount, credential, up: Boolean(flags & FLAG_UP), uv: Boolean(flags & FLAG_UV) };
}

/** A COSE public key as the JWK node:crypto reads and the store keeps, with its alg. */
export function coseToJwk(cose) {
  if (!(cose instanceof Map)) refuse("cose-key");
  const kty = cose.get(1), alg = cose.get(3), crv = cose.get(-1), x = cose.get(-2), y = cose.get(-3);
  if (kty === 2 && alg === COSE_ES256 && crv === 1 && Buffer.isBuffer(x) && x.length === 32 && Buffer.isBuffer(y) && y.length === 32) {
    return { alg: COSE_ES256, jwk: { kty: "EC", crv: "P-256", x: b64u(x), y: b64u(y) } };
  }
  if (kty === 1 && alg === COSE_EDDSA && crv === 6 && Buffer.isBuffer(x) && x.length === 32) {
    return { alg: COSE_EDDSA, jwk: { kty: "OKP", crv: "Ed25519", x: b64u(x) } };
  }
  return refuse("unsupported-key");
}
const keyOf = (jwk) => { try { return createPublicKey({ key: jwk, format: "jwk" }); } catch { return refuse("bad-key"); } };

// ---- client data -----------------------------------------------------------------------
function checkClientData(raw, { type, challenge, origin }) {
  const buf = fromB64u(raw, MAX_CLIENT_DATA);
  if (!buf) refuse("client-data");
  let cd;
  try { cd = JSON.parse(buf.toString("utf8")); } catch { refuse("client-data"); }
  if (!cd || typeof cd !== "object") refuse("client-data");
  if (cd.type !== type) refuse("type");
  if (typeof cd.challenge !== "string" || cd.challenge !== challenge) refuse("challenge");
  if (cd.origin !== origin) refuse("origin");
  if (cd.crossOrigin === true) refuse("cross-origin");
  return { buf, challenge: cd.challenge };
}
/** The challenge a response's client data names (to look its issue up), or null. */
export function challengeOf(response) {
  try {
    const buf = fromB64u(response?.clientDataJSON, MAX_CLIENT_DATA);
    const c = buf ? JSON.parse(buf.toString("utf8"))?.challenge : null;
    return typeof c === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(c) ? c : null;
  } catch { return null; }
}

const result = (fn) => { try { return { ok: true, ...fn() }; } catch (e) { if (e instanceof Refused) return { ok: false, reason: e.reason }; return { ok: false, reason: "malformed" }; } };

/**
 * Verify a registration (navigator.credentials.create) response.
 * `credential`: { id, rawId, type, response: { clientDataJSON, attestationObject } }
 * Returns { ok, id (base64url), alg, jwk, signCount, fmt } or { ok: false, reason }.
 */
export function verifyRegistration(credential, { challenge, origin, rpId }) {
  return result(() => {
    if (!credential || typeof credential !== "object" || credential.type !== "public-key") refuse("credential");
    const resp = credential.response || {};
    checkClientData(resp.clientDataJSON, { type: "webauthn.create", challenge, origin });
    const att = fromB64u(resp.attestationObject, MAX_ATTESTATION);
    if (!att) refuse("attestation");
    const { value: obj, end } = decodeCbor(att, 0, { maxDepth: 4, maxItems: 64 });
    if (end !== att.length || !(obj instanceof Map)) refuse("attestation");
    const fmt = obj.get("fmt"), attStmt = obj.get("attStmt"), authData = obj.get("authData");
    // "none" is what a browser sends for attestation: "none"; "packed" is
    // accepted only for an authenticator that sends it anyway, and its
    // statement is never read or trusted.
    if (fmt !== "none" && fmt !== "packed") refuse("attestation-format");
    if (!(attStmt instanceof Map) || (fmt === "none" && attStmt.size)) refuse("attestation");
    if (!Buffer.isBuffer(authData)) refuse("attestation");
    const ad = parseAuthData(authData);
    if (!ad.rpIdHash.equals(sha256(Buffer.from(rpId, "utf8")))) refuse("rp-id");
    if (!ad.up) refuse("user-presence");
    if (!ad.uv) refuse("user-verification");
    if (!ad.credential) refuse("no-credential");
    const id = b64u(ad.credential.id);
    if (credential.id !== id || (credential.rawId !== undefined && credential.rawId !== id)) refuse("credential-id");
    const { alg, jwk } = coseToJwk(ad.credential.cose);
    keyOf(jwk);
    return { id, alg, jwk, signCount: ad.signCount, fmt };
  });
}

/**
 * Verify an assertion (navigator.credentials.get) response against a stored
 * credential { alg, jwk, signCount }.
 * Returns { ok, signCount } or { ok: false, reason } ("counter" on a counter
 * that did not move forward: a cloned authenticator).
 */
export function verifyAssertion(credential, stored, { challenge, origin, rpId }) {
  return result(() => {
    if (!credential || typeof credential !== "object" || credential.type !== "public-key") refuse("credential");
    if (!stored || !SUPPORTED_ALGS.includes(stored.alg)) refuse("unknown-credential");
    const resp = credential.response || {};
    const { buf: cdBuf } = checkClientData(resp.clientDataJSON, { type: "webauthn.get", challenge, origin });
    const authData = fromB64u(resp.authenticatorData, MAX_AUTH_DATA);
    const sig = fromB64u(resp.signature, MAX_SIGNATURE);
    if (!authData || !sig) refuse("assertion");
    const ad = parseAuthData(authData);
    if (!ad.rpIdHash.equals(sha256(Buffer.from(rpId, "utf8")))) refuse("rp-id");
    if (!ad.up) refuse("user-presence");
    if (!ad.uv) refuse("user-verification");
    const signed = Buffer.concat([authData, sha256(cdBuf)]);
    const key = keyOf(stored.jwk);
    const good = stored.alg === COSE_ES256
      ? cryptoVerify("sha256", signed, { key, dsaEncoding: "der" }, sig)
      : cryptoVerify(null, signed, key, sig);
    if (!good) refuse("signature");
    const prev = Number(stored.signCount) || 0;
    if ((ad.signCount !== 0 || prev !== 0) && ad.signCount <= prev) refuse("counter");
    return { signCount: ad.signCount };
  });
}
