// The BUYER behind a Solana x402 payment, read from the signed transaction.
//
// verify_failed's derived payer id fell back to the CREDENTIAL for SVM
// payloads ("SVM/Stellar payloads carry no readable payer"), and a credential
// is a signed transaction with a fresh memo nonce every time - so one wallet
// retrying is one id per attempt. Measured 2026-09-03/04: ~200 Solana verify
// failures an hour, every one `simulation failed ... Custom:1` (the token
// program's InsufficientFunds), and 197 distinct payer ids for 197 events. The
// question the id exists to answer - one empty wallet looping, or two hundred
// wallets hitting a fault of ours - could not be asked.
//
// The payload's `transaction` is the base64 wire transaction the buyer
// PARTIALLY signed (the facilitator's fee payer signs later). Its static
// account keys open with the required signers: the fee payer first, then the
// buyer whose token account the transfer debits (solana-buyer.js builds ours
// in exactly that order; @x402/svm's scheme client does the same). So the
// buyer is the first required signer that is not the accept's `extra.feePayer`.
//
// Dependency-free: a compact-u16 reader, a legacy/v0/v1 message walk and a
// base58 encoder for the comparison, no RPC, no @solana/kit. Version 1 is the
// message-first envelope the installed @solana/kit writes and @x402/svm
// accepts (@solana/transactions, @solana/transaction-messages codecs/v1):
//   0x81, header (3 bytes), config mask (u32 LE), lifetime token (32 bytes),
//   instruction count (u8), static key count (u8), static keys, the config
//   values the mask selects (priority fee u64 when bits 0-1 are both set,
//   compute limit, loaded-accounts limit and heap size u32 each, bits 2-4),
//   one 4-byte header per instruction (program u8, account count u8, data
//   length u16 LE), each instruction's account indices and data, and then
//   one 64-byte signature per required signer with no count prefix. It holds
//   no lookup tables. Pure, bounded,
// never throws: null whenever the bytes are not the shape described, because a
// wrong payer id is worse than none. svmSignedTransfer also checks the
// transfer authority's ed25519 signature with node:crypto.
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { base64BytesOf } from "./base64-bytes.js";

// The largest wire transaction read, on its decoded bytes (src/base64-bytes.js),
// so characters the decoder skips cannot push one transaction past it.
// A version-1 transaction may be up to 4096 bytes (@solana/transactions
// V1_TRANSACTION_SIZE_LIMIT); legacy and v0 stop at 1232.
const MAX_WIRE_BYTES = 4096;
function wireBytesOf(txBase64) {
  const bytes = base64BytesOf(txBase64);
  return bytes && bytes.length <= MAX_WIRE_BYTES ? bytes : null;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** base58 of a byte array (Bitcoin alphabet, the Solana address form). */
export function base58Encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}

/** Solana's compact-u16 (shortvec): 1-3 bytes, 7 bits each, little-endian. */
function readCompactU16(bytes, at) {
  let value = 0, shift = 0, pos = at;
  for (let i = 0; i < 3; i++) {
    if (pos >= bytes.length) return null;
    const b = bytes[pos++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value, next: pos };
    shift += 7;
  }
  return null;
}

// The config words a version-1 mask selects, and the bits it may carry.
const V1_CONFIG_BITS = 0x1f;
const V1_FIXED_BYTES = 1 + 3 + 4 + 32 + 1 + 1;

// A version-1 (message-first) envelope, in readMessage's shape. Null unless
// every byte is accounted for: the message's instructions end exactly where
// the header's count of signatures begins.
function readV1Message(bytes) {
  if (bytes.length < V1_FIXED_BYTES || bytes[0] !== 0x81) return null;
  const numRequiredSignatures = bytes[1];
  if (numRequiredSignatures < 1 || numRequiredSignatures > 8) return null;
  const mask = bytes.readUInt32LE(4);
  if ((mask & ~V1_CONFIG_BITS) !== 0) return null;
  const priority = mask & 3;
  if (priority === 1 || priority === 2) return null; // the kit refuses one bit alone
  const numInstructions = bytes[40];
  const keyCount = bytes[41];
  if (keyCount < 1 || keyCount > 64 || numInstructions > 16) return null;
  const keysAt = V1_FIXED_BYTES;
  let p = keysAt + 32 * keyCount;
  p += (priority === 3 ? 8 : 0) + (mask & 4 ? 4 : 0) + (mask & 8 ? 4 : 0) + (mask & 16 ? 4 : 0);
  const headersAt = p;
  p += 4 * numInstructions;
  if (p > bytes.length) return null;
  const instructions = [];
  for (let i = 0; i < numInstructions; i++) {
    const h = headersAt + 4 * i;
    const program = bytes[h], accountCount = bytes[h + 1], dataLen = bytes.readUInt16LE(h + 2);
    if (p + accountCount + dataLen > bytes.length) return null;
    const accountIdx = [...bytes.subarray(p, p + accountCount)];
    p += accountCount;
    instructions.push({ program, accountIdx, tag: dataLen > 0 ? bytes[p] : -1, dataAt: p, dataLen });
    p += dataLen;
  }
  if (bytes.length - p !== 64 * numRequiredSignatures) return null;
  const keyBytes = (i) => bytes.subarray(keysAt + 32 * i, keysAt + 32 * (i + 1));
  return { bytes, sigCount: numRequiredSignatures, sigsAt: p, messageStart: 0, messageEnd: p, numRequiredSignatures, keyCount, keyBytes, instructions };
}

/**
 * The required signers of a wire transaction, as base58 addresses, in
 * account-key order (fee payer first). Null on any shape mismatch.
 * @param {string} txBase64
 */
export function svmRequiredSigners(txBase64) {
  try {
    const bytes = wireBytesOf(txBase64);
    if (!bytes) return null;
    if (bytes[0] === 0x81) {
      const m = readV1Message(bytes);
      if (!m || m.numRequiredSignatures > m.keyCount) return null;
      const out = [];
      for (let i = 0; i < m.numRequiredSignatures; i++) out.push(base58Encode(m.keyBytes(i)));
      return out;
    }
    const sigs = readCompactU16(bytes, 0);
    if (!sigs || sigs.value < 1 || sigs.value > 8) return null;
    let at = sigs.next + 64 * sigs.value; // skip the signatures
    if (at >= bytes.length) return null;
    // Versioned messages carry a version prefix byte with the high bit set;
    // a legacy message begins directly with the 3-byte header.
    if ((bytes[at] & 0x80) !== 0) {
      const version = bytes[at] & 0x7f;
      if (version !== 0) return null; // v1 is message-first, read above
      at += 1;
    }
    if (at + 3 > bytes.length) return null;
    const numRequiredSignatures = bytes[at];
    at += 3;
    if (numRequiredSignatures < 1 || numRequiredSignatures !== sigs.value) return null;
    const keys = readCompactU16(bytes, at);
    if (!keys || keys.value < numRequiredSignatures || keys.value > 64) return null;
    at = keys.next;
    if (at + 32 * keys.value > bytes.length) return null;
    const out = [];
    for (let i = 0; i < numRequiredSignatures; i++) out.push(base58Encode(bytes.subarray(at + 32 * i, at + 32 * (i + 1))));
    return out;
  } catch { return null; }
}

// The SPL token programs (classic and Token-2022) and TransferChecked's tag.
const TOKEN_PROGRAMS = new Set([
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
]);
const IX_TRANSFER_CHECKED = 12;

// The walk of a wire message: its signatures, header, static account keys and
// every instruction (program index, account indices, data span). An account
// index at or past the static key count names an address-lookup-table entry
// (v0), which only an RPC can resolve, or nothing at all (v1). The signed
// message is bytes[messageStart, messageEnd). Null on any shape mismatch.
function readMessage(txBase64) {
  const bytes = wireBytesOf(txBase64);
  if (!bytes) return null;
  if (bytes[0] === 0x81) return readV1Message(bytes);
  const sigs = readCompactU16(bytes, 0);
  if (!sigs || sigs.value < 1 || sigs.value > 8) return null;
  const messageStart = sigs.next + 64 * sigs.value;
  let at = messageStart;
  if (at >= bytes.length) return null;
  if ((bytes[at] & 0x80) !== 0) {
    if ((bytes[at] & 0x7f) !== 0) return null;
    at += 1;
  }
  if (at + 3 > bytes.length) return null;
  const numRequiredSignatures = bytes[at];
  at += 3;
  const keys = readCompactU16(bytes, at);
  if (!keys || keys.value < 1 || keys.value > 64) return null;
  at = keys.next;
  if (at + 32 * keys.value > bytes.length) return null;
  const keysAt = at;
  const keyBytes = (i) => bytes.subarray(keysAt + 32 * i, keysAt + 32 * (i + 1));
  let p = at + 32 * keys.value + 32; // past the keys and the recent blockhash
  const count = readCompactU16(bytes, p);
  if (!count || count.value > 16) return null;
  p = count.next;
  const instructions = [];
  for (let i = 0; i < count.value; i++) {
    if (p >= bytes.length) return null;
    const program = bytes[p++];
    const accts = readCompactU16(bytes, p);
    if (!accts || accts.next + accts.value > bytes.length) return null;
    const accountIdx = [...bytes.subarray(accts.next, accts.next + accts.value)];
    p = accts.next + accts.value;
    const data = readCompactU16(bytes, p);
    if (!data || data.next + data.value > bytes.length) return null;
    const tag = data.value > 0 ? bytes[data.next] : -1;
    instructions.push({ program, accountIdx, tag, dataAt: data.next, dataLen: data.value });
    p = data.next + data.value;
  }
  return { bytes, sigCount: sigs.value, sigsAt: sigs.next, messageStart, messageEnd: bytes.length, numRequiredSignatures, keyCount: keys.value, keyBytes, instructions };
}

// The System program, and its AdvanceNonceAccount instruction tag.
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const IX_ADVANCE_NONCE = 4;

/**
 * The recent blockhash a wire transaction's lifetime rests on, as base58, or
 * null: the bytes do not parse, the message is v1, or the transaction is a
 * durable-nonce one (its first instruction advances a nonce account), whose
 * "blockhash" is a nonce value that never expires on a clock. A blockhash
 * transaction cannot land once that blockhash has expired.
 * @param {string} txBase64
 */
export function svmLifetimeBlockhash(txBase64) {
  try {
    const bytes = wireBytesOf(txBase64);
    if (!bytes || bytes[0] === 0x81) return null;
    const m = readMessage(txBase64);
    if (!m) return null;
    const first = m.instructions[0];
    if (first && first.program < m.keyCount && base58Encode(m.keyBytes(first.program)) === SYSTEM_PROGRAM && first.tag === IX_ADVANCE_NONCE) return null;
    // The blockhash sits right after the static keys: key slot `keyCount`.
    const hash = m.keyBytes(m.keyCount);
    return hash.length === 32 ? base58Encode(hash) : null;
  } catch { return null; }
}

/** A TransferChecked of a token program (its program id is always a static key). */
function isTransferChecked(m, ix) {
  return ix.tag === IX_TRANSFER_CHECKED && ix.accountIdx.length >= 4
    && ix.program < m.keyCount && TOKEN_PROGRAMS.has(base58Encode(m.keyBytes(ix.program)));
}

// The transfer instruction of a wire transaction, with what checking its
// signature needs: the account-key indices, the amount (TransferChecked's u64
// after its tag), the signatures and the serialized message they sign (every
// byte after the signatures section, version prefix included). Null on any
// shape mismatch, or when any of its four accounts sits in a lookup table.
function readTransfer(txBase64, index) {
  const m = readMessage(txBase64);
  if (!m || m.instructions.length <= index) return null;
  const ix = m.instructions[index];
  if (!isTransferChecked(m, ix) || ix.accountIdx.slice(0, 4).some((k) => k >= m.keyCount)) return null;
  const amount = ix.dataLen >= 9 ? m.bytes.readBigUInt64LE(ix.dataAt + 1) : null;
  return { bytes: m.bytes, sigCount: m.sigCount, sigsAt: m.sigsAt, messageStart: m.messageStart, messageEnd: m.messageEnd, numRequiredSignatures: m.numRequiredSignatures, keyBytes: m.keyBytes, accountIdx: ix.accountIdx.slice(0, 4), amount };
}

/**
 * The transfer authority of a Solana payment: account 3 of its TransferChecked
 * instruction(s), read only when that index is a static account key. A signing
 * authority is the wallet itself, and signers always sit in the static keys (a
 * v0 lookup table holds no signer), so it reads with no RPC even when the
 * source, mint or destination is a lookup-table entry. A static key that does
 * not sign is an SPL multisig account, a stable address for its owner. Never a
 * co-signer the transfer does not name.
 *   - `{ found: false }`: the transaction parses and holds no TransferChecked of
 *     a token program, so the caller may fall back to the signer order;
 *   - `{ found: true, authority }`: every TransferChecked names this one key;
 *   - `{ found: true, authority: null }`: a transfer's authority sits in a
 *     lookup table or the transfers disagree, so no key stands in for it;
 *   - null: the bytes do not parse, or the header claims more signers than
 *     there are static keys.
 * @param {string} txBase64
 */
export function svmTransferAuthority(txBase64) {
  try {
    const m = readMessage(txBase64);
    if (!m) return null;
    if (m.numRequiredSignatures < 1 || m.numRequiredSignatures !== m.sigCount) return null;
    // The signers are the first static keys, so a header that claims more
    // signers than there are static keys is malformed: index 3 would read
    // past the keys into the blockhash.
    if (m.numRequiredSignatures > m.keyCount) return null;
    const transfers = m.instructions.filter((ix) => isTransferChecked(m, ix));
    if (transfers.length === 0) return { found: false, authority: null };
    const names = new Set();
    for (const ix of transfers) {
      const a = ix.accountIdx[3];
      // A signer is the wallet itself; a static key that does not sign is an
      // SPL multisig account (its member signers follow in the instruction),
      // a stable address for the same payer. A lookup-table entry cannot be
      // read without an RPC.
      if (a >= m.keyCount) return { found: true, authority: null };
      names.add(base58Encode(m.keyBytes(a)));
    }
    return { found: true, authority: names.size === 1 ? [...names][0] : null };
  } catch { return null; }
}

/**
 * The paying wallet of a Solana x402 payment (v1 or v2 payload): the transfer
 * authority (svmTransferAuthority). Only a transaction that holds no
 * TransferChecked at all falls back to the signer order (svmPayerFromPayload);
 * one whose transfer authority cannot be read gives null, never a co-signer
 * that the transfer does not debit.
 * @param {object} paymentPayload
 * @param {{feePayer?: string}} [opts]
 * @returns {string|null}
 */
export function svmPaymentAuthority(paymentPayload, { feePayer } = {}) {
  try {
    const tx = paymentPayload?.payload?.transaction ?? paymentPayload?.transaction;
    const t = svmTransferAuthority(tx);
    if (!t) return null;
    if (t.found) return t.authority;
    return svmPayerFromPayload(paymentPayload, { feePayer: typeof feePayer === "string" && feePayer ? feePayer : undefined });
  } catch { return null; }
}

/**
 * Every address the sanctions screen must check for a Solana payment: the
 * authority of each TransferChecked whose authority is a static key, plus
 * every required signer except the fee payer (the accept's `extra.feePayer`,
 * or, when none is named, the first signer, which Solana makes the fee
 * payer). Unlike svmPaymentAuthority this never narrows to one payer: an
 * authority in a lookup table (an SPL multisig) or two transfers that name
 * different authorities still leave every signing wallet on the list, and a
 * signer is a wallet that authorized the transaction. Null when the bytes do
 * not parse (the caller decides what an unreadable payment means).
 * @param {object} paymentPayload
 * @param {{feePayer?: string}} [opts]
 * @returns {string[]|null}
 */
export function svmScreenAddresses(paymentPayload, { feePayer } = {}) {
  try {
    const tx = paymentPayload?.payload?.transaction ?? paymentPayload?.transaction;
    const m = readMessage(tx);
    if (!m) return null;
    if (m.numRequiredSignatures < 1 || m.numRequiredSignatures !== m.sigCount || m.numRequiredSignatures > m.keyCount) return null;
    const fp = typeof feePayer === "string" && feePayer ? feePayer : null;
    const out = new Set();
    for (const ix of m.instructions) {
      if (isTransferChecked(m, ix) && ix.accountIdx[3] < m.keyCount) out.add(base58Encode(m.keyBytes(ix.accountIdx[3])));
    }
    for (let i = 0; i < m.numRequiredSignatures; i++) {
      const signer = base58Encode(m.keyBytes(i));
      if (fp ? signer !== fp : i !== 0) out.add(signer);
    }
    return [...out];
  } catch { return null; }
}

// The x402 v1 network names of Solana (@x402/svm V1_TO_V2_NETWORK_MAP); v2
// payloads carry the CAIP-2 `solana:<genesis>` id.
const SVM_V1_NETWORKS = new Set(["solana", "solana-devnet", "solana-testnet"]);

/** Whether an x402 network string (v2 CAIP-2 or a v1 name) is Solana. */
export function isSvmNetwork(network) {
  const n = typeof network === "string" ? network : "";
  return n.startsWith("solana:") || SVM_V1_NETWORKS.has(n);
}

/**
 * The accounts of the token transfer in an exact-scheme Solana payment: the
 * instruction at `index` (2 in the scheme's fixed layout: compute limit,
 * compute price, TransferChecked), read from the static account keys. Null
 * unless that instruction is a TransferChecked of a token program whose four
 * accounts all sit in the static keys (an address-table account cannot be
 * read without an RPC, and a guess is worse than nothing). This reads what the
 * transaction NAMES; svmSignedTransfer reads what its authority signed.
 * @param {string} txBase64
 * @returns {{source:string, mint:string, destination:string, authority:string}|null}
 */
export function svmTransferAccounts(txBase64, { index = 2 } = {}) {
  try {
    const t = readTransfer(txBase64, index);
    if (!t) return null;
    const [source, mint, destination, authority] = t.accountIdx.map((k) => base58Encode(t.keyBytes(k)));
    return { source, mint, destination, authority };
  } catch { return null; }
}

// An ed25519 public key as SPKI DER: the fixed 12-byte prefix, then the 32 bytes.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * The token transfer of a Solana payment, only when its authority SIGNED it:
 * the authority is one of the message's required signers and its ed25519
 * signature over the serialized message verifies here, with no RPC. A
 * transaction that only names a wallet as authority (no signer slot, a zero
 * or wrong signature) reads as null. `amount` is the transfer's base units
 * (a BigInt). Pure, bounded, never throws.
 * @param {string} txBase64
 * @returns {{source:string, mint:string, destination:string, authority:string, amount:bigint}|null}
 */
export function svmSignedTransfer(txBase64, { index = 2 } = {}) {
  try {
    const t = readTransfer(txBase64, index);
    if (!t || t.amount == null) return null;
    if (t.numRequiredSignatures < 1 || t.numRequiredSignatures !== t.sigCount) return null;
    const authIdx = t.accountIdx[3];
    if (authIdx >= t.numRequiredSignatures) return null; // not a signer of this message
    const sig = t.bytes.subarray(t.sigsAt + 64 * authIdx, t.sigsAt + 64 * (authIdx + 1));
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, t.keyBytes(authIdx)]), format: "der", type: "spki" });
    if (!cryptoVerify(null, t.bytes.subarray(t.messageStart, t.messageEnd), key, sig)) return null;
    const [source, mint, destination, authority] = t.accountIdx.map((k) => base58Encode(t.keyBytes(k)));
    return { source, mint, destination, authority, amount: t.amount };
  } catch { return null; }
}

/**
 * What a wire transaction does, as far as its own bytes say: each instruction
 * with its program, data and accounts (null where a lookup table holds the
 * address), and `signedBy(address)`: true or false for a required signer whose
 * ed25519 signature over the message does or does not verify, null for an
 * address that is not a required signer or is the fee payer (it signs last, at
 * the facilitator). Null when the bytes do not parse. Pure, no RPC.
 * @param {string} txBase64
 */
export function svmStructureOf(txBase64) {
  try {
    const m = readMessage(txBase64);
    if (!m || m.numRequiredSignatures < 1 || m.numRequiredSignatures !== m.sigCount || m.numRequiredSignatures > m.keyCount) return null;
    const at = (i) => (i < m.keyCount ? base58Encode(m.keyBytes(i)) : null);
    const signers = Array.from({ length: m.numRequiredSignatures }, (_, i) => at(i));
    return {
      instructions: m.instructions.map((ix) => ({ program: at(ix.program), accounts: ix.accountIdx.map(at), data: m.bytes.subarray(ix.dataAt, ix.dataAt + ix.dataLen) })),
      signedBy(address) {
        const i = address === null ? -1 : signers.indexOf(address);
        if (i < 1) return null;
        const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, m.keyBytes(i)]), format: "der", type: "spki" });
        return cryptoVerify(null, m.bytes.subarray(m.messageStart, m.messageEnd), key, m.bytes.subarray(m.sigsAt + 64 * i, m.sigsAt + 64 * (i + 1)));
      },
    };
  } catch { return null; }
}

/**
 * The buyer's address for an SVM x402 payment: the first required signer that
 * is not the fee payer named by the accept (`requirements.extra.feePayer`).
 * When no fee payer is known, a two-signer transaction still resolves to its
 * second signer (the scheme's fixed layout); a single-signer one to that
 * signer. Null when the payload carries no readable transaction.
 * @param {object} paymentPayload the decoded x402 payload ({payload:{transaction}})
 * @param {{feePayer?: string}} [opts]
 */
export function svmPayerFromPayload(paymentPayload, { feePayer } = {}) {
  try {
    const tx = paymentPayload?.payload?.transaction ?? paymentPayload?.transaction;
    const signers = svmRequiredSigners(tx);
    if (!signers) return null;
    const fp = typeof feePayer === "string" && feePayer ? feePayer : null;
    if (fp) {
      const buyer = signers.find((s) => s !== fp);
      return buyer || null;
    }
    return signers.length >= 2 ? signers[1] : signers[0];
  } catch { return null; }
}
