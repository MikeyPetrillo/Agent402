// secp256k1 public-key recovery and compact signing, in BigInt with no
// dependency. A BOLT11 invoice is signed by its payee's node key with a
// recoverable signature: the key is recovered from the signature (or read from
// the invoice's `n` field and checked against it). src/bolt11.js reads it.
//
// Recovery verifies a signature: the key recovered from (r, s, recid) over a
// message digest is the one key whose signature it is. Signing (signCompact)
// exists for the in-memory test wallet and the suites, which mint invoices of
// their own; no production path signs with it.
import { randomBytes } from "node:crypto";

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

const mod = (a, m = P) => { const r = a % m; return r >= 0n ? r : r + m; };
function powMod(b, e, m) {
  let r = 1n; b = mod(b, m);
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}
const inv = (a, m = P) => powMod(a, m - 2n, m);

// Jacobian points [X, Y, Z]; Z = 0 is the point at infinity.
const INF = [0n, 1n, 0n];
function dbl([X, Y, Z]) {
  if (Z === 0n || Y === 0n) return INF;
  const YY = mod(Y * Y), S = mod(4n * X * YY), M = mod(3n * X * X);
  const X3 = mod(M * M - 2n * S);
  return [X3, mod(M * (S - X3) - 8n * YY * YY), mod(2n * Y * Z)];
}
function add(p, q) {
  if (p[2] === 0n) return q;
  if (q[2] === 0n) return p;
  const Z1Z1 = mod(p[2] * p[2]), Z2Z2 = mod(q[2] * q[2]);
  const U1 = mod(p[0] * Z2Z2), U2 = mod(q[0] * Z1Z1);
  const S1 = mod(p[1] * q[2] * Z2Z2), S2 = mod(q[1] * p[2] * Z1Z1);
  if (U1 === U2) return S1 === S2 ? dbl(p) : INF;
  const H = mod(U2 - U1), R = mod(S2 - S1), HH = mod(H * H), HHH = mod(H * HH), V = mod(U1 * HH);
  const X3 = mod(R * R - HHH - 2n * V);
  return [X3, mod(R * (V - X3) - S1 * HHH), mod(H * p[2] * q[2])];
}
function mul(pt, k) {
  let r = INF, a = pt;
  k = mod(k, N);
  while (k > 0n) { if (k & 1n) r = add(r, a); a = dbl(a); k >>= 1n; }
  return r;
}
function affine([X, Y, Z]) {
  if (Z === 0n) return null;
  const zi = inv(Z), zi2 = mod(zi * zi);
  return [mod(X * zi2), mod(Y * zi2 * zi)];
}
const G = [GX, GY, 1n];

const toBig = (buf) => BigInt(`0x${Buffer.from(buf).toString("hex") || "0"}`);
const to32 = (n) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");

/** The 33-byte compressed key of an affine point. */
function compress([x, y]) {
  return Buffer.concat([Buffer.from([y & 1n ? 3 : 2]), to32(x)]);
}

/** The affine point of a 33-byte compressed key, or null when it is not one. */
export function decompressPublicKey(key) {
  const b = Buffer.isBuffer(key) ? key : Buffer.from(String(key || ""), "hex");
  if (b.length !== 33 || (b[0] !== 2 && b[0] !== 3)) return null;
  const x = toBig(b.subarray(1));
  if (x >= P) return null;
  const y2 = mod(x * x * x + 7n);
  let y = powMod(y2, (P + 1n) / 4n, P);
  if (mod(y * y) !== y2) return null;
  if ((y & 1n) !== BigInt(b[0] & 1)) y = P - y;
  return [x, y];
}

/** True when `hex` is a valid 66-character lowercase compressed key. */
export function isCompressedPublicKeyHex(hex) {
  return typeof hex === "string" && /^0[23][0-9a-f]{64}$/.test(hex) && decompressPublicKey(hex) !== null;
}

/**
 * The compressed public key (hex) whose signature (r||s, 64 bytes) with
 * recovery id `recid` (0..3) is over the 32-byte `digest`, or null when the
 * signature names no key. Never throws.
 */
export function recoverPublicKey(digest, sig64, recid) {
  try {
    const d = Buffer.from(digest), s64 = Buffer.from(sig64);
    if (d.length !== 32 || s64.length !== 64 || !Number.isInteger(recid) || recid < 0 || recid > 3) return null;
    const r = toBig(s64.subarray(0, 32)), s = toBig(s64.subarray(32));
    if (r <= 0n || r >= N || s <= 0n || s >= N) return null;
    const x = recid & 2 ? r + N : r;
    if (x >= P) return null;
    const R = decompressPublicKey(Buffer.concat([Buffer.from([recid & 1 ? 3 : 2]), to32(x)]));
    if (!R) return null;
    const e = mod(toBig(d), N), ri = inv(r, N);
    const Q = affine(add(mul([R[0], R[1], 1n], mod(s * ri, N)), mul(G, mod(N - mod(e * ri, N), N))));
    return Q ? compress(Q).toString("hex") : null;
  } catch { return null; }
}

/** The compressed public key (hex) of a 32-byte private key. */
export function publicKeyOf(priv) {
  const d = toBig(priv);
  if (d <= 0n || d >= N) throw new Error("private key out of range");
  return compress(affine(mul(G, d))).toString("hex");
}

/**
 * A recoverable compact signature over a 32-byte digest: { sig: 64 bytes,
 * recid }, low-S. The nonce is random (the test wallet and suites only).
 */
export function signCompact(digest, priv) {
  const d = toBig(priv), e = mod(toBig(digest), N);
  for (;;) {
    const k = mod(toBig(randomBytes(32)), N);
    if (k === 0n) continue;
    const R = affine(mul(G, k));
    const r = mod(R[0], N);
    if (r === 0n) continue;
    let s = mod(inv(k, N) * (e + r * d), N);
    if (s === 0n) continue;
    let recid = Number(R[1] & 1n) | (R[0] >= N ? 2 : 0);
    if (s > N / 2n) { s = N - s; recid ^= 1; }
    return { sig: Buffer.concat([to32(r), to32(s)]), recid };
  }
}
