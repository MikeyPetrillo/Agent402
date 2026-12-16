// A software WebAuthn authenticator for tests: it makes the bytes a browser
// and an authenticator make (client data JSON, authenticator data, a COSE
// key in an attestation object of format "none", a signature over
// authenticatorData || SHA-256(clientDataJSON)), with a P-256 (ES256) or an
// Ed25519 (EdDSA) key, so a test can drive the operator passkey sign-in end
// to end and bend one field at a time (origin, rpId, flags, counter).
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const b64u = (b) => Buffer.from(b).toString("base64url");
const sha256 = (b) => createHash("sha256").update(b).digest();

// ---- a minimal CBOR writer (what the reader in src/webauthn.js reads) ----------
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
export function cbor(v) {
  if (v === false) return Buffer.from([0xf4]);
  if (v === true) return Buffer.from([0xf5]);
  if (v === null) return Buffer.from([0xf6]);
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === "string") { const b = Buffer.from(v, "utf8"); return Buffer.concat([head(3, b.length), b]); }
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("cbor: unsupported value");
}

/**
 * createSoftAuthenticator({ alg: "ES256" | "EdDSA" })
 *   .create(options, { origin, rpId?, flags?, type? })  -> a registration credential (JSON form)
 *   .get(options, { origin, rpId?, flags?, counter?, type? }) -> an assertion credential (JSON form)
 * `options` is the server's publicKey object (challenge as base64url).
 * Flags default to UP|UV (and AT on create); the counter counts up by one per
 * get unless `counter` is given.
 */
export function createSoftAuthenticator({ alg = "ES256" } = {}) {
  const ed = alg === "EdDSA";
  const { privateKey, publicKey } = ed ? generateKeyPairSync("ed25519") : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = ed
    ? new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, "base64url")]])
    : new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]);
  const credId = randomBytes(32);
  let counter = 0;
  const authData = ({ rpId, flags, count, attested }) => {
    const parts = [sha256(Buffer.from(rpId, "utf8")), Buffer.from([flags]), Buffer.alloc(4)];
    parts[2].writeUInt32BE(count >>> 0, 0);
    if (attested) {
      const len = Buffer.alloc(2); len.writeUInt16BE(credId.length, 0);
      parts.push(Buffer.alloc(16), len, credId, cbor(cose));
    }
    return Buffer.concat(parts);
  };
  const clientData = (type, challenge, origin, extra = {}) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }), "utf8");
  return {
    id: b64u(credId),
    create(options, { origin, rpId = options?.rp?.id, flags = 0x45, type = "webauthn.create", clientExtra = {} } = {}) {
      const cd = clientData(type, options.challenge, origin, clientExtra);
      const ad = authData({ rpId, flags, count: counter, attested: true });
      const att = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", ad]]));
      return { id: b64u(credId), rawId: b64u(credId), type: "public-key", response: { clientDataJSON: b64u(cd), attestationObject: b64u(att) } };
    },
    get(options, { origin, rpId = options?.rpId, flags = 0x05, counter: fixed = null, type = "webauthn.get", challenge = options?.challenge, id = b64u(credId) } = {}) {
      const count = fixed === null ? ++counter : fixed;
      const cd = clientData(type, challenge, origin);
      const ad = authData({ rpId, flags, count, attested: false });
      const signed = Buffer.concat([ad, sha256(cd)]);
      const sig = ed ? sign(null, signed, privateKey) : sign("sha256", signed, privateKey);
      return { id, rawId: id, type: "public-key", response: { clientDataJSON: b64u(cd), authenticatorData: b64u(ad), signature: b64u(sig), userHandle: null } };
    },
  };
}
