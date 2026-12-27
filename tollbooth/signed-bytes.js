// What a payer signed, out of the bytes of a signed transaction.
//
// A transaction travels with parts nobody signed: the signature a fee service
// has yet to add, further signatures, a sequence number its sender picks, bytes
// after its end. Any of them can be changed and the payment is still the same
// one. Each reader here answers the signed part alone, or null when the bytes
// are no transaction of its kind. Written out by hand: the gate depends on no
// chain library, and the edge gate uses this file too (no node:* imports).
import { keccak256Hex } from "./keccak.js";

/** A reader of bytes that throws at their end. */
function reader(b) {
  let at = 0;
  const skip = (n) => { if (!(n >= 0) || at + n > b.length) throw new RangeError("bytes end early"); at += n; };
  const take = (n) => { skip(n); return b.subarray(at - n, at); };
  const uint = (n) => { let v = 0n; for (const x of take(n)) v = (v << 8n) | BigInt(x); return v; };
  return { skip, take, uint, byte: () => take(1)[0], get at() { return at; } };
}
const hexOfBytes = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const attempt = (read) => { try { return read(); } catch (e) { if (e instanceof RangeError) return null; throw e; } };

/** The signed message of a Solana transaction (legacy, v0 and v1), as bytes.
 *  Legacy and v0 put their signatures first, v1 puts them last. */
export const solanaMessage = (b) => attempt(() => {
  const r = reader(b);
  if (b[0] === 0x81) {
    r.skip(1);
    if (!r.byte()) return null;
    r.skip(2);
    const mask = r.take(4)[0]; // lowest byte first; only its five low bits name values
    r.skip(32);
    const instructions = r.byte(), accounts = r.byte();
    r.skip(accounts * 32 + ((mask & 3) === 3 ? 8 : 0) + [4, 8, 16].filter((bit) => mask & bit).length * 4);
    let payload = 0;
    for (let i = 0; i < instructions; i++) { r.skip(1); payload += r.byte() + r.byte() + r.byte() * 256; }
    r.skip(payload);
    return b.subarray(0, r.at);
  }
  const count = () => { let n = 0; for (let shift = 0; shift < 21; shift += 7) { const x = r.byte(); n |= (x & 0x7f) << shift; if (!(x & 0x80)) return n; } throw new RangeError("a length that does not end"); };
  const signatures = count();
  r.skip(signatures * 64);
  const start = r.at;
  const versioned = (b[start] & 0x80) !== 0;
  if (versioned && r.byte() !== 0x80) return null;
  if (!signatures || r.byte() !== signatures) return null;
  r.skip(2);
  const keys = count();
  if (keys < signatures) return null;
  r.skip(keys * 32 + 32);
  for (let i = count(); i > 0; i--) { r.byte(); r.skip(count()); r.skip(count()); }
  if (versioned) for (let i = count(); i > 0; i--) { r.skip(32); r.skip(count()); r.skip(count()); }
  return b.subarray(start, r.at);
});

/** The authorizations signed in a Stellar transaction, each as the address
 *  that signed it and the nonce the chain takes once. The transaction around
 *  them (its source, sequence number, fee, memo and signatures) is written by
 *  whoever sends it. An empty list: a contract call nobody authorized so. */
export const stellarAuthorizations = (b) => attempt(() => {
  const r = reader(b);
  const u32 = () => Number(r.uint(4));
  const bytes = (n = u32()) => { r.skip(n); r.skip((4 - (n % 4)) % 4); };
  const list = (each) => { for (let n = u32(); n > 0; n--) each(); };
  const maybe = (each) => { const has = u32(); if (has > 1) throw new RangeError("not a flag"); if (has) each(); };
  const oneOf = (cases, tag = u32()) => { if (!Object.hasOwn(cases, tag)) throw new RangeError("a kind this does not know"); return cases[tag](); };
  const words = (n) => () => r.skip(4 * n), nothing = words(0);
  const deep = (depth) => { if (depth > 64) throw new RangeError("too deep"); return depth + 1; };
  const account = () => { if (u32() !== 0) throw new RangeError("not a key"); r.skip(32); };
  const muxed = () => oneOf({ 0: words(8), 256: words(10) });
  const address = () => { const start = r.at; oneOf({ 0: account, 1: words(8), 2: words(10), 3: words(9), 4: words(8) }); return hexOfBytes(b.subarray(start, r.at)); };
  const executable = () => oneOf({ 0: words(8), 1: nothing, 2: () => { address(); bytes(); } });
  const value = (depth) => {
    const next = deep(depth), inner = () => value(next), map = () => maybe(() => list(() => { inner(); inner(); }));
    oneOf({
      0: words(1), 1: nothing, 2: words(2), 3: words(1), 4: words(1), 5: words(2), 6: words(2), 7: words(2), 8: words(2), 9: words(4), 10: words(4), 11: words(8), 12: words(8),
      13: () => bytes(), 14: () => bytes(), 15: () => bytes(), 16: () => maybe(() => list(inner)), 17: map, 18: address, 19: () => { executable(); map(); }, 20: nothing, 21: words(2), 22: () => bytes(),
    });
  };
  const contractCall = () => { address(); bytes(); list(() => value(0)); };
  const create = () => { oneOf({ 0: () => { address(); r.skip(32); }, 1: () => oneOf({ 0: nothing, 1: () => { r.skip(4); account(); }, 2: () => { r.skip(12); account(); } }) }); executable(); };
  const createWith = () => { create(); list(() => value(0)); };
  const invocation = (depth) => { const next = deep(depth); oneOf({ 0: contractCall, 1: create, 2: createWith }); list(() => invocation(next)); };
  const delegate = (depth) => { const next = deep(depth); address(); value(0); list(() => delegate(next)); };
  const found = [];
  const signer = () => { const who = address(); found.push(`${who} ${r.uint(8).toString(16)}`); r.skip(4); value(0); };
  const entry = () => { oneOf({ 0: nothing, 1: signer, 2: signer, 3: () => { signer(); list(() => delegate(0)); } }); invocation(0); };
  const times = words(4);
  let kind = u32();
  if (kind === 5) { muxed(); r.skip(8); kind = u32(); if (kind !== 2) return null; } // another account pays the fee
  if (kind === 2) muxed(); else if (kind === 0) r.skip(32); else return null;
  r.skip(12);
  oneOf({ 0: nothing, 1: times, 2: () => { maybe(times); maybe(words(2)); maybe(words(2)); r.skip(12); list(() => oneOf({ 0: words(8), 1: words(8), 2: words(8), 3: () => { r.skip(32); bytes(); } })); } });
  oneOf({ 0: nothing, 1: () => bytes(), 2: words(2), 3: words(8), 4: words(8) });
  const operations = u32();
  if (!operations) return null;
  for (let n = operations; n > 0; n--) {
    maybe(muxed);
    if (u32() !== 24) { if (found.length) break; return null; } // the only kind that carries an authorization
    oneOf({ 0: contractCall, 1: create, 2: () => bytes(), 3: createWith });
    list(entry);
  }
  return found;
});

/** A value in MessagePack as text: the same text however its numbers, its
 *  strings and its order were written, with what is empty left out, as the
 *  chain itself reads one. */
function packed(r, depth = 0) {
  if (depth > 16) throw new RangeError("too deep");
  const c = r.byte();
  const size = (n) => Number(r.uint(n));
  const raw = (n) => { const h = hexOfBytes(r.take(n)); return h && `x${h}`; };
  const int = (v) => (v ? `n${v}` : "");
  const list = (n) => { const out = []; for (; n > 0; n--) out.push(packed(r, depth + 1)); return out.length ? `[${out.join()}]` : ""; };
  const map = (n) => {
    const out = new Map();
    for (; n > 0; n--) { const k = packed(r, depth + 1), v = packed(r, depth + 1); if (out.has(k)) throw new RangeError("a name twice"); out.set(k, v); }
    return out;
  };
  const text = (m) => { const rows = [...m].filter(([, v]) => v).sort(([a], [b]) => (a < b ? -1 : 1)); return rows.length ? `{${rows.map(([k, v]) => `${k}:${v}`).join()}}` : ""; };
  const mapped = (n) => (depth ? text(map(n)) : map(n));
  if (c < 0x80) return int(BigInt(c));
  if (c < 0x90) return mapped(c & 15);
  if (c < 0xa0) return list(c & 15);
  if (c < 0xc0) return raw(c & 31);
  if (c >= 0xe0) return int(BigInt(c - 256));
  switch (c) {
    case 0xc0: case 0xc2: return "";
    case 0xc3: return "true";
    case 0xc4: case 0xd9: return raw(size(1));
    case 0xc5: case 0xda: return raw(size(2));
    case 0xc6: case 0xdb: return raw(size(4));
    case 0xcc: case 0xcd: case 0xce: case 0xcf: return int(r.uint(1 << (c - 0xcc)));
    case 0xd0: case 0xd1: case 0xd2: case 0xd3: { const n = 1 << (c - 0xd0); return int(BigInt.asIntN(8 * n, r.uint(n))); }
    case 0xdc: return list(size(2));
    case 0xdd: return list(size(4));
    case 0xde: return mapped(size(2));
    case 0xdf: return mapped(size(4));
    default: throw new RangeError("not a value of a transaction");
  }
}
const named = (text) => `x${hexOfBytes(new TextEncoder().encode(text))}`;
/** One transaction of an Algorand group: { signed, says }. `says` is the
 *  transaction as its signer signed it, without the signature beside it. */
export const algorandTransaction = (b) => attempt(() => {
  const outer = packed(reader(b));
  if (!(outer instanceof Map)) return null;
  const says = outer.get(named("txn"));
  if (says) return { signed: ["sig", "msig", "lsig"].some((k) => outer.get(named(k))), says };
  const rows = [...outer].filter(([, v]) => v).sort(([a], [c]) => (a < c ? -1 : 1));
  return outer.has(named("type")) ? { signed: false, says: `{${rows.map(([k, v]) => `${k}:${v}`).join()}}` } : null;
});

// The wallet a secp256k1 signature is by, recovered from it (curve arithmetic
// in Jacobian coordinates). A changed signature recovers another wallet, which
// signed nothing and holds nothing. The twin of a signature (the other s, the
// other v) recovers the same one.
const P = 2n ** 256n - 2n ** 32n - 977n, N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n, 1n];
const mod = (a, m = P) => { const r = a % m; return r < 0n ? r + m : r; };
const inverse = (a, m) => { let [r0, r1, s0, s1] = [m, mod(a, m), 0n, 1n]; while (r1) { const q = r0 / r1; [r0, r1, s0, s1] = [r1, r0 - q * r1, s1, s0 - q * s1]; } return mod(s0, m); };
const twice = ([x, y, z]) => { if (!z || !y) return [0n, 1n, 0n]; const yy = mod(y * y), s = mod(4n * x * yy), m = mod(3n * x * x), x3 = mod(m * m - 2n * s); return [x3, mod(m * (s - x3) - 8n * yy * yy), mod(2n * y * z)]; };
const plus = (a, b) => {
  if (!a[2]) return b; if (!b[2]) return a;
  const za = mod(a[2] * a[2]), zb = mod(b[2] * b[2]), u = mod(a[0] * zb), h = mod(b[0] * za - u), s = mod(a[1] * zb * b[2]), d = mod(b[1] * za * a[2] - s);
  if (!h) return d ? [0n, 1n, 0n] : twice(a);
  const hh = mod(h * h), hhh = mod(h * hh), v = mod(u * hh), x = mod(d * d - hhh - 2n * v);
  return [x, mod(d * (v - x) - s * hhh), mod(h * a[2] * b[2])];
};
function signerOf(digest, r, s, v) {
  const odd = v >= 27 ? v - 27 : v;
  if (odd > 1 || !r || !s || r >= N || s >= N) return null;
  let y = 1n;
  for (let b = mod(r * r * r + 7n), e = (P + 1n) / 4n; e; e >>= 1n) { if (e & 1n) y = mod(y * b); b = mod(b * b); }
  if (mod(y * y - r * r * r - 7n)) return null;
  if (Number(y & 1n) !== odd) y = P - y;
  const ri = inverse(r, N), a = mod(-digest * ri, N), b = mod(s * ri, N), R = [r, y, 1n], both = plus(G, R);
  let q = [0n, 1n, 0n];
  for (let i = 255n; i >= 0n; i--) { q = twice(q); const x = (a >> i) & 1n, w = (b >> i) & 1n; if (x && w) q = plus(q, both); else if (x) q = plus(q, G); else if (w) q = plus(q, R); }
  if (!q[2]) return null;
  const z = inverse(q[2], P), zz = mod(z * z);
  return addressOf(bytes32(mod(q[0] * zz)), bytes32(mod(q[1] * zz * z)));
}
const number = (b) => BigInt(`0x${hexOfBytes(b) || "0"}`);
const bytes32 = (n) => Uint8Array.from(n.toString(16).padStart(64, "0").match(/../g), (x) => parseInt(x, 16));
const joined = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const addressOf = (x, y) => keccak256Hex(joined(x, y)).slice(-40);

/** What the payer signed in a Tempo transaction, and who that is: its first ten
 *  fields (chain, fees, calls, nonce, validity) and the sender. After those
 *  fields come the fee payer's part, the fee token it may choose, and the
 *  signatures, the sender's last. The sender stands nowhere else:
 *    a plain signature     recovered from it, over the bytes it signs
 *    a passkey (1 and 2)   the public key beside it, which it must verify with
 *    an access key (3, 4)  the account it states, which the chain checks lets
 *    owners (5)            that key, or those owners, sign for it */
export const tempoMessage = (b) => attempt(() => {
  const r = reader(b);
  if (![0x76, 0x78].includes(r.byte())) return null;
  const item = () => {
    const from = r.at, c = r.byte();
    if (c >= 0x80) { const at = c < 0xc0 ? 0x80 : 0xc0; r.skip(c - at < 56 ? c - at : Number(r.uint(c - at - 55))); }
    return b.subarray(from, r.at);
  };
  const c = r.byte();
  if (c < 0xc0) return null;
  const end = c > 0xf7 ? Number(r.uint(c - 0xf7)) + r.at : r.at + c - 0xc0;
  if (end > b.length) return null;
  const all = [];
  while (r.at < end) all.push(item());
  if (all.length < 14 || r.at !== end) return null;
  const message = joined(...all.slice(0, 10));
  const last = all[all.length - 1], head = last[0] < 0xb8 ? 1 : last[0] - 0xb7 + 1;
  let sig = last[0] < 0x80 || last[0] >= 0xc0 ? new Uint8Array() : last.subarray(head);
  if (sig.length > 97 && sig.subarray(-32).every((x) => x === 0x77)) sig = sig.subarray(0, -32); // a mark some clients add
  let sender = null;
  if (sig.length === 65) {
    // It signs the transaction with no signature in it, and with a fee
    // payer's part only noted as there: then the fee token is left open.
    const sponsored = !(all[11].length === 1 && all[11][0] === 0x80);
    const body = joined(message, sponsored ? Uint8Array.of(0x80, 0) : joined(all[10], all[11]), ...all.slice(12, -1));
    const size = []; for (let n = body.length; n; n >>= 8) size.unshift(n & 255);
    const digest = number(Uint8Array.from(keccak256Hex(joined(Uint8Array.of(0x76), body.length < 56 ? Uint8Array.of(0xc0 + body.length) : Uint8Array.of(0xf7 + size.length, ...size), body)).slice(2).match(/../g), (x) => parseInt(x, 16)));
    sender = signerOf(digest, number(sig.subarray(0, 32)), number(sig.subarray(32, 64)), sig[64]);
  } else if (sig[0] === 1 && sig.length === 130) sender = addressOf(sig.subarray(65, 97), sig.subarray(97, 129));
  else if (sig[0] === 2 && sig.length > 128) sender = addressOf(sig.subarray(-64, -32), sig.subarray(-32));
  else if ((sig[0] === 3 || sig[0] === 4) && sig.length > 21) sender = hexOfBytes(sig.subarray(1, 21));
  else if (sig[0] === 5) { const at = sig[1] > 0xf7 ? sig[1] - 0xf7 + 2 : 2; if (sig[at] === 0x94) sender = hexOfBytes(sig.subarray(at + 1, at + 21)); }
  return { message, sender };
});
