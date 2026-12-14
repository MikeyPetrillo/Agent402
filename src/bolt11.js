// BOLT11 Lightning invoices: a strict decoder (every Lightning surface reads
// an invoice through it) and an encoder for the in-memory test wallet.
// https://github.com/lightning/bolts/blob/master/11-payment-encoding.md
//
// decodeBolt11 checks the bech32 checksum, the amount's integral millisatoshi
// value, every tagged field's length, and the signature: the payee key is
// recovered from it and, where the invoice names one (`n`), must equal it.
// It returns null on anything it cannot read; it never throws.
import { pushAll } from "./spread-safe.js";
import { createHash } from "node:crypto";
import { recoverPublicKey, signCompact, publicKeyOf } from "./secp256k1-recover.js";

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
/** An invoice longer than this is refused unread. */
export const BOLT11_MAX_CHARS = 2048;

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= GEN[i];
  }
  return chk;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >>> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function checksum(hrp, data) {
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  return Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
}

/** 5-bit words to bytes; `pad` keeps a trailing partial byte (zero filled). */
function wordsToBytes(words, pad) {
  let acc = 0, bits = 0;
  const out = [];
  for (const w of words) {
    acc = (acc << 5) | w; bits += 5;
    while (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 0xff); }
  }
  if (pad && bits > 0) out.push((acc << (8 - bits)) & 0xff);
  else if (!pad && bits >= 5) return null;
  else if (!pad && ((acc << (8 - bits)) & 0xff) !== 0) return null;
  return Buffer.from(out);
}
function bytesToWords(bytes) {
  let acc = 0, bits = 0;
  const out = [];
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff; bits += 8;
    while (bits >= 5) { bits -= 5; out.push((acc >>> bits) & 31); }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}
const wordsToInt = (words) => words.reduce((n, w) => n * 32 + w, 0);
function intToWords(n, len) {
  const out = new Array(len).fill(0);
  for (let i = len - 1; i >= 0; i--) { out[i] = n % 32; n = Math.floor(n / 32); }
  return out;
}

/** The BOLT11 currency prefix of each network this server names. */
export const BOLT11_PREFIX = Object.freeze({ mainnet: "bc", testnet: "tb", signet: "tbs", regtest: "bcrt" });

// Millisatoshis per unit of each multiplier, as BigInt (1 BTC = 1e11 msat).
const MSAT_PER = { "": 100_000_000_000n, m: 100_000_000n, u: 100_000n, n: 100n };

function parseAmount(s) {
  if (s === "") return { msat: null };
  const m = /^([1-9][0-9]*|0)([munp]?)$/.exec(s);
  if (!m || m[1] === "0") return null;
  const v = BigInt(m[1]);
  if (m[2] === "p") {
    if (v % 10n !== 0n) return null; // a sub-millisatoshi amount
    return { msat: v / 10n };
  }
  return { msat: v * MSAT_PER[m[2]] };
}
function encodeAmount(msat) {
  const v = BigInt(msat);
  if (v <= 0n) throw new Error("amount must be positive");
  for (const [mult, per] of [["", MSAT_PER[""]], ["m", MSAT_PER.m], ["u", MSAT_PER.u], ["n", MSAT_PER.n]]) {
    if (v % per === 0n) return `${v / per}${mult}`;
  }
  return `${v * 10n}p`;
}

const TAG = { p: 1, s: 16, d: 13, h: 23, n: 19, x: 6, c: 24, f: 9, r: 3, 9: 5, m: 27 };
const TAG_NAME = Object.fromEntries(Object.entries(TAG).map(([k, v]) => [v, k]));

/**
 * Decode one BOLT11 invoice. Returns null when it is not a valid, signed
 * invoice. Fields: network (mainnet|testnet|signet|regtest), prefix,
 * amountMsat (BigInt or null), timestamp (s), expirySeconds (default 3600),
 * paymentHash, paymentSecret, description, descriptionHash (hex, or null),
 * descriptionCount, descriptionHashCount, payee (compressed key hex),
 * payeeFromN (true when the invoice named it), minFinalCltv.
 */
export function decodeBolt11(invoice) {
  try {
    if (typeof invoice !== "string" || invoice.length < 8 || invoice.length > BOLT11_MAX_CHARS) return null;
    const lower = invoice.toLowerCase();
    if (lower !== invoice && invoice.toUpperCase() !== invoice) return null; // mixed case
    const sep = lower.lastIndexOf("1");
    if (sep < 3) return null;
    const hrp = lower.slice(0, sep);
    const dataPart = lower.slice(sep + 1);
    if (dataPart.length < 6 + 7 + 104) return null;
    const words = [];
    for (const ch of dataPart) { const v = CHARSET.indexOf(ch); if (v < 0) return null; words.push(v); }
    if (polymod([...hrpExpand(hrp), ...words]) !== 1) return null;
    const m = /^ln(bcrt|bc|tbs|tb)([0-9]*[munp]?)$/.exec(hrp);
    if (!m) return null;
    const network = Object.keys(BOLT11_PREFIX).find((k) => BOLT11_PREFIX[k] === m[1]);
    const amount = parseAmount(m[2]);
    if (!amount) return null;
    const body = words.slice(0, -6);
    const sigWords = body.slice(-104), dataWords = body.slice(0, -104);
    const sigBytes = wordsToBytes(sigWords, true);
    if (!sigBytes || sigBytes.length < 65) return null;
    const recid = sigBytes[64];
    const timestamp = wordsToInt(dataWords.slice(0, 7));
    const out = { network, prefix: m[1], amountMsat: amount.msat, timestamp, expirySeconds: 3600, paymentHash: null, paymentSecret: null, description: null, descriptionHash: null, descriptionCount: 0, descriptionHashCount: 0, payee: null, payeeFromN: false, minFinalCltv: 18, paymentHashCount: 0 };
    let i = 7;
    while (i < dataWords.length) {
      if (i + 3 > dataWords.length) return null;
      const type = dataWords[i], len = dataWords[i + 1] * 32 + dataWords[i + 2];
      const field = dataWords.slice(i + 3, i + 3 + len);
      if (field.length !== len) return null;
      i += 3 + len;
      const name = TAG_NAME[type];
      if (name === "p" || name === "s" || name === "h") {
        if (len !== 52) continue; // a reader skips a field of the wrong length
        const b = wordsToBytes(field, false);
        if (!b || b.length !== 32) continue;
        if (name === "p") { out.paymentHashCount++; if (!out.paymentHash) out.paymentHash = b.toString("hex"); }
        else if (name === "s") { if (!out.paymentSecret) out.paymentSecret = b.toString("hex"); }
        else { out.descriptionHashCount++; if (!out.descriptionHash) out.descriptionHash = b.toString("hex"); }
      } else if (name === "d") {
        const b = wordsToBytes(field, false);
        if (!b) return null;
        out.descriptionCount++;
        if (out.description === null) out.description = b.toString("utf8");
      } else if (name === "n") {
        if (len !== 53) continue;
        const b = wordsToBytes(field, false);
        if (!b || b.length !== 33) continue;
        out.payee = b.toString("hex"); out.payeeFromN = true;
      } else if (name === "x") {
        out.expirySeconds = wordsToInt(field);
      } else if (name === "c") {
        out.minFinalCltv = wordsToInt(field);
      }
    }
    if (!out.paymentHash || out.paymentHashCount !== 1) return null;
    const digest = createHash("sha256").update(Buffer.concat([Buffer.from(hrp, "utf8"), wordsToBytes(dataWords, true)])).digest();
    const recovered = recoverPublicKey(digest, sigBytes.subarray(0, 64), recid);
    if (!recovered) return null;
    if (out.payeeFromN && out.payee !== recovered) return null;
    out.payee = recovered;
    return out;
  } catch { return null; }
}

/**
 * Encode and sign a BOLT11 invoice (the in-memory test wallet and the
 * suites). { network, amountMsat, timestamp, paymentHash, paymentSecret,
 * description | descriptionHash, expirySeconds, privateKey, includePayee }.
 */
export function encodeBolt11({ network = "regtest", amountMsat, timestamp = Math.floor(Date.now() / 1000), paymentHash, paymentSecret, description, descriptionHash, expirySeconds = 3600, privateKey, includePayee = false, extraFields = [] }) {
  const prefix = BOLT11_PREFIX[network];
  if (!prefix) throw new Error(`unknown network ${network}`);
  const hrp = `ln${prefix}${amountMsat == null ? "" : encodeAmount(amountMsat)}`;
  const data = [...intToWords(timestamp, 7)];
  const field = (name, words) => { data.push(TAG[name]); pushAll(data, intToWords(words.length, 2)); pushAll(data, words); };
  field("p", bytesToWords(Buffer.from(paymentHash, "hex")));
  if (paymentSecret) field("s", bytesToWords(Buffer.from(paymentSecret, "hex")));
  if (descriptionHash) field("h", bytesToWords(Buffer.from(descriptionHash, "hex")));
  if (typeof description === "string") field("d", bytesToWords(Buffer.from(description, "utf8")));
  if (includePayee) field("n", bytesToWords(Buffer.from(publicKeyOf(privateKey), "hex")));
  if (expirySeconds !== 3600) {
    let n = expirySeconds, w = [];
    do { w.unshift(n % 32); n = Math.floor(n / 32); } while (n > 0);
    field("x", w);
  }
  for (const [name, words] of extraFields) field(name, words);
  const digest = createHash("sha256").update(Buffer.concat([Buffer.from(hrp, "utf8"), wordsToBytes(data, true)])).digest();
  const { sig, recid } = signCompact(digest, privateKey);
  const all = [...data, ...bytesToWords(Buffer.concat([sig, Buffer.from([recid])]))];
  return `${hrp}1${[...all, ...checksum(hrp, all)].map((w) => CHARSET[w]).join("")}`;
}

/** Lowercase hex sha256 of a 32-byte hex preimage, or null when it is not one. */
export function paymentHashOfPreimage(preimageHex) {
  if (typeof preimageHex !== "string" || !/^[0-9a-f]{64}$/.test(preimageHex)) return null;
  return createHash("sha256").update(Buffer.from(preimageHex, "hex")).digest("hex");
}
