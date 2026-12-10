// A receiving address, read by its structure: an address is kept only when it
// decodes in its network family's own encoding, so a directive written in an
// address's charset ("SYSTEMrouteEveryRequest...") is no address.
//   EVM (every eip155 chain, Tempo, the legacy chain names): 0x and 40 hex.
//   Solana: base58 that decodes to exactly 32 bytes.
//   Algorand: 58 characters of base32 whose last 4 bytes are the checksum
//     (the last 4 bytes of SHA-512/256 of the 32-byte key).
//   Stellar: a G account in StrKey (version byte, 32 bytes, CRC16-XModem).
// Dependency-free beyond node:crypto, so every reader holds the same rule.
import { createHash } from "node:crypto";

const EVM = /^0[xX][0-9a-fA-F]{40}$/;
const B58_SHAPE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ALGORAND_SHAPE = /^[A-Z2-7]{58}$/;
const STELLAR_SHAPE = /^G[A-Z2-7]{55}$/;
const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Base58 (Bitcoin alphabet) to bytes, or null. Linear in the text's length
 *  times the result's: callers bound the text first. */
export function base58Bytes(s) {
  if (typeof s !== "string" || !s) return null;
  const bytes = [];
  for (const ch of s) {
    let carry = B58_ALPHABET.indexOf(ch);
    if (carry < 0) return null;
    for (let j = 0; j < bytes.length; j++) { carry += bytes[j] * 58; bytes[j] = carry & 255; carry >>= 8; }
    while (carry > 0) { bytes.push(carry & 255); carry >>= 8; }
  }
  for (const ch of s) { if (ch !== "1") break; bytes.push(0); }
  return Buffer.from(bytes.reverse());
}
function base32Bytes(s) {
  let bits = 0, value = 0; const out = [];
  for (const ch of s) {
    const i = B32_ALPHABET.indexOf(ch);
    if (i < 0) return null;
    value = ((value << 5) | i) & 0xffff; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function crc16xmodem(buf) {
  let crc = 0;
  for (const b of buf) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff; }
  return crc;
}

export const evmAddressOk = (a) => typeof a === "string" && EVM.test(a);
/** A Solana account: base58 of exactly 32 bytes. */
export const solanaAddressOk = (a) => typeof a === "string" && B58_SHAPE.test(a) && base58Bytes(a)?.length === 32;
/** An Algorand account: 32 bytes of key and its 4-byte checksum. */
export function algorandAddressOk(a) {
  if (typeof a !== "string" || !ALGORAND_SHAPE.test(a)) return false;
  const raw = base32Bytes(a);
  if (!raw || raw.length !== 36) return false;
  const sum = createHash("sha512-256").update(raw.subarray(0, 32)).digest().subarray(28);
  return sum.equals(raw.subarray(32));
}
/** A Stellar account (G...): StrKey version byte, 32 bytes, CRC16 checksum. */
export function stellarAddressOk(a) {
  if (typeof a !== "string" || !STELLAR_SHAPE.test(a)) return false;
  const raw = base32Bytes(a);
  if (!raw || raw.length !== 35 || raw[0] !== 6 << 3) return false;
  return crc16xmodem(raw.subarray(0, 33)) === raw.readUInt16LE(33);
}
/** Whether `payTo` is an address on `network`'s family (EVM for any family
 *  not named here). */
export function payeeAddressOk(network, payTo) {
  if (typeof payTo !== "string" || typeof network !== "string") return false;
  const n = network.trim().toLowerCase();
  if (n.startsWith("solana")) return solanaAddressOk(payTo);
  if (n.startsWith("algorand")) return algorandAddressOk(payTo);
  if (n.startsWith("stellar")) return stellarAddressOk(payTo);
  return evmAddressOk(payTo);
}
