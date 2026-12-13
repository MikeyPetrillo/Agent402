// One reading of an x402 payment header (PAYMENT-SIGNATURE, X-PAYMENT).
//
// It decodes a header the same way the paywall's own decoder does. Every
// reader of these headers goes through decodePaymentHeader, and the intake
// middleware rewrites each header to the canonical base64 of its parsed JSON
// before any other middleware runs, so every later reader, ours and the
// library's, sees the same bytes. A header that does not decode is removed,
// and the paywall answers its ordinary 402.

import { isStrictBase64Text } from "./base64-bytes.js";
import { markPaymentRefusal } from "./refusal-mark.js";

export const PAYMENT_HEADER_NAMES = Object.freeze(["payment-signature", "x-payment"]);

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const utf8 = new TextDecoder("utf-8"); // default: a leading BOM is dropped, as the paywall does

// The families whose payment is a signed transaction, by v1 name prefix. A
// CAIP-2 id is read by its namespace instead. scripts/test-payment-header-signed-fields.js
// holds this beside the server's own network table.
const NON_EVM_V1 = /^(?:solana|algorand|stellar)/i;
/** Whether a declared network settles an EIP-3009 authorization: an eip155
 *  CAIP-2 id, or a v1 name outside the transaction-signed families. */
export function isEvmNetworkName(network) {
  if (typeof network !== "string" || !network) return false;
  if (network.includes(":")) return network.startsWith("eip155:");
  return !NON_EVM_V1.test(network);
}

/** Remove the EVM authorization blocks no signature covers. A payload carries
 *  two: `authorization` (EIP-3009) and `permit2Authorization` (Permit2). The
 *  facilitator verifies one of them, and only on an EVM network: Permit2 when
 *  that block is present, EIP-3009 otherwise. On a network that settles a
 *  signed transaction it reads neither, so there both are whatever the sender
 *  typed, and both are removed; beside a Permit2 block the EIP-3009 block is
 *  removed. Every network the header names (v2 `accepted.network`, v1
 *  `network`, `payload.network`) must be an EVM one for a block to stay:
 *  whichever of them the paywall reads, it then verified that block. A header
 *  naming no network matches no offer and is never verified, so nothing
 *  downstream of a verify reads it. The same holds for the scheme: only
 *  `exact` (EIP-3009 or Permit2) and `upto` (Permit2) verify a top-level
 *  block. A payment channel (`batch-settlement`) signs its voucher over the
 *  channel and reads neither block, and its verifier ignores extra keys, so
 *  under it, or under any scheme this server never verifies, both blocks are
 *  removed too (every scheme the header names, v2 `accepted.scheme` and v1
 *  `scheme`, must be one that verifies them). Mutates and returns `decoded`. */
const BLOCK_SIGNING_SCHEMES = new Set(["exact", "upto"]);
export function dropUnsignedAuthorization(decoded) {
  const inner = decoded?.payload;
  if (!inner || typeof inner !== "object" || Array.isArray(inner)) return decoded;
  const has = (k) => Object.hasOwn(inner, k);
  if (!has("authorization") && !has("permit2Authorization")) return decoded;
  const named = [decoded?.accepted?.network, decoded?.network, inner.network].filter((n) => n !== undefined && n !== null);
  const schemes = [decoded?.accepted?.scheme, decoded?.scheme].filter((s) => s !== undefined && s !== null);
  if (!named.every(isEvmNetworkName) || !schemes.every((s) => typeof s === "string" && BLOCK_SIGNING_SCHEMES.has(s))) { delete inner.authorization; delete inner.permit2Authorization; return decoded; }
  if (inner.permit2Authorization !== undefined && inner.permit2Authorization !== null) delete inner.authorization;
  return decoded;
}

/** One spelling of a signed nonce: a decimal or 0x integer in its decimal
 *  form ("7", "07" and "0x7" are one nonce to the contract that consumes it),
 *  anything else lowercased as sent. Zero padding of any length is not part
 *  of the value: it is dropped as text from a plain decimal and from the hex
 *  digits after 0x, in one pass, before the length bound, so no integer is
 *  parsed from more than 600 characters. Empty stays empty. */
export function canonicalNonce(nonce) {
  let raw = String(nonce ?? "").trim();
  const hex = /^0[xX][0-9a-fA-F]+$/.test(raw);
  if (hex || /^[0-9]+$/.test(raw)) {
    const from = hex ? 2 : 0;
    let i = from;
    while (i < raw.length - 1 && raw.charCodeAt(i) === 48) i++;
    if (i > from) raw = raw.slice(0, from) + raw.slice(i);
  }
  // Every spelling BigInt reads as one non-negative integer (decimal, 0x, 0o,
  // 0b, a leading plus) is that integer: the settler parses the nonce the same way.
  if (raw && raw.length <= 600) { try { const n = BigInt(raw); if (n >= 0n) return n.toString(); } catch { /* not an integer: fall through */ } }
  return raw.toLowerCase();
}

/** The payment header's JSON object, or null when it does not decode to one.
 *  An authorization block no signature covers is removed (see
 *  dropUnsignedAuthorization), so no reader takes an identity, nonce or
 *  amount from it, and the intake rewrite below sends the header on without it.
 *  Accepts standard base64 or base64url, padded or not, with surrounding
 *  whitespace and a leading byte order mark on the value itself. Pure. */
export function decodePaymentHeader(value) {
  const parsed = parsePaymentHeader(value);
  return parsed ? dropUnsignedAuthorization(parsed) : null;
}
function parsePaymentHeader(value) {
  if (typeof value !== "string" || !value) return null;
  let s = value.replace(/^(?:﻿|ï»¿)/, "").replace(/[\t\n\f\r ]+/g, "");
  if (!s) return null;
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  if (s.length % 4 === 1) return null;
  if (!s.endsWith("=")) s += "=".repeat((4 - (s.length % 4)) % 4);
  if (s.length % 4 !== 0 || !BASE64_RE.test(s)) return null;
  try {
    const parsed = JSON.parse(utf8.decode(Buffer.from(s, "base64")));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// A payment sent in a safe variant of the standard encoding: the JSON itself
// (not base64), or a percent-escaped copy of either spelling. Read only when
// what it holds is a well-formed payment, so a variant never turns junk into
// a header; the intake rewrite then sends it on as the canonical base64, and
// every later reader (the paywall, the replay guard, the payer) reads those
// bytes. The value is never longer than VARIANT_MAX characters.
const VARIANT_MAX = 16_384;
/** Whether a parsed header is a well-formed x402 payment: an x402Version of
 *  1 or 2, a `payload` object, and a scheme and network as text where the
 *  paywall reads them (a v2 `accepted` block, else the top level). Pure. */
export function isWellFormedPayment(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  const v = p.x402Version;
  if (v !== 1 && v !== 2) return false;
  if (!p.payload || typeof p.payload !== "object" || Array.isArray(p.payload)) return false;
  const acc = p.accepted;
  const offer = v === 2 && acc && typeof acc === "object" && !Array.isArray(acc) ? acc : p;
  return typeof offer.scheme === "string" && offer.scheme !== "" && typeof offer.network === "string" && offer.network !== "";
}
function parseRawJson(s) {
  if (s[0] !== "{") return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}
/** A well-formed payment read from a safe variant of `value` (raw JSON, a
 *  percent-escaped copy of base64 or raw JSON, or either wrapped in one pair
 *  of double quotes), with the variant's name, or null. Pure. */
export function parsePaymentHeaderVariant(value) {
  if (typeof value !== "string" || !value || value.length > VARIANT_MAX) return null;
  let s = value.replace(/^(?:\uFEFF|\u00EF\u00BB\u00BF)/, "").trim();
  if (!s) return null;
  // One pair of double quotes around the whole value (a client that writes
  // the header as a quoted string): the bytes inside are read by the same
  // rules, and only a well-formed payment is taken.
  let quoted = false;
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"' && !s.slice(1, -1).includes('"')) { s = s.slice(1, -1).trim(); quoted = true; }
  if (!s) return null;
  if (quoted) {
    const inner = parsePaymentHeader(s);
    if (inner) return isWellFormedPayment(inner) ? { payload: inner, variant: "quoted" } : null;
  }
  const raw = parseRawJson(s);
  if (raw) return isWellFormedPayment(raw) ? { payload: raw, variant: "raw-json" } : null;
  if (!/%[0-9A-Fa-f]{2}/.test(s)) return null;
  let unescaped;
  try { unescaped = decodeURIComponent(s).trim(); } catch { return null; }
  const inner = parseRawJson(unescaped) || parsePaymentHeader(unescaped);
  return inner && isWellFormedPayment(inner) ? { payload: inner, variant: "url-encoded" } : null;
}

// A payment whose signed transaction is base64 text (Solana and Stellar
// `payload.transaction`, Algorand every `payload.paymentGroup` entry) is
// verified and settled by a rail that decodes that text itself, so the text
// must read as one byte string to every decoder: ours (the payer, the
// sanctions screen, the spend ceiling, the expiry and replay readers) and the
// rail's. Decoders differ on anything outside the strict alphabet (Node
// 24.24.0 skips a code unit past 0xFF that our replay reader takes by its low
// byte; some decoders read "-" or an inner "=" and others refuse it), so such a
// payment is refused at intake, before any verify or settle: nothing is
// charged. Read only on a payment that names a network outside the EVM
// families; an EVM verifier never reads these fields. Hex fields (Tempo's
// signed transaction) are read by one decoder that refuses a non-hex
// character, so they are not in this rule.
export const TRANSACTION_ENCODING_REASON = "transaction-encoding";
/** The field of a decoded payment whose transaction text is not strict
 *  base64 ("payload.transaction" or "payload.paymentGroup"), or null. Pure. */
export function transactionEncodingFault(decoded) {
  const inner = decoded?.payload;
  if (!inner || typeof inner !== "object" || Array.isArray(inner)) return null;
  const named = [decoded?.accepted?.network, decoded?.network, inner.network].filter((n) => n !== undefined && n !== null);
  if (!named.some((n) => !isEvmNetworkName(n))) return null;
  if (Object.hasOwn(inner, "transaction") && inner.transaction !== undefined && inner.transaction !== null && !isStrictBase64Text(inner.transaction)) return "payload.transaction";
  if (Object.hasOwn(inner, "paymentGroup") && Array.isArray(inner.paymentGroup)) {
    for (const entry of inner.paymentGroup) if (!isStrictBase64Text(entry)) return "payload.paymentGroup";
  }
  return null;
}
/** What to send instead, for a payment refused for its transaction text. */
export function transactionEncodingDetail(field) {
  const where = field === "payload.paymentGroup" ? "Every payload.paymentGroup entry" : "payload.transaction";
  return `${where} must be the signed transaction in standard base64: only A-Z, a-z, 0-9, + and /, with = padding only at the end, and no whitespace or other character. This payment was refused before it was verified, so it was not settled. Encode the signed transaction's bytes with standard base64, as an x402 client does, and send the payment again.`;
}

/** The canonical header value for a decoded payload: base64 of its JSON. */
export function encodePaymentHeader(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

// What intake removed, for the operator: a real client that sends one of
// these blocks where no signature covers it would show up here, by network
// family and block name, never by address. One line a minute at most.
const removed = new Map();
const REMOVED_MAX_KEYS = 32;
let removedLoggedAt = 0;
// A caller chooses the network text, so the family is cut to a short
// lowercase token before it is counted or printed.
const familyOf = (decoded) => {
  const raw = [decoded?.accepted?.network, decoded?.network, decoded?.payload?.network].find((n) => typeof n === "string" && n) ?? "none";
  const head = raw.includes(":") ? raw.slice(0, raw.indexOf(":")) : (isEvmNetworkName(raw) ? "evm-v1" : raw);
  return head.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 16) || "none";
};
function noteRemovedBlocks(parsed, now = Date.now(), log = console.log) {
  // Counting only: nothing here may fail a request.
  try {
    const inner = parsed?.payload;
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) return;
    const before = ["authorization", "permit2Authorization"].filter((k) => Object.hasOwn(inner, k));
    if (!before.length) return;
    const copy = { ...parsed, payload: { ...inner } };
    dropUnsignedAuthorization(copy);
    for (const k of before) {
      if (Object.hasOwn(copy.payload, k)) continue;
      let key = `${familyOf(parsed)}/${k}`;
      if (!removed.has(key) && removed.size >= REMOVED_MAX_KEYS) key = `other/${k}`;
      removed.set(key, (removed.get(key) || 0) + 1);
    }
    if (removed.size && now - removedLoggedAt >= 60_000) {
      removedLoggedAt = now;
      log(`[payment-header] unsigned blocks removed at intake: ${[...removed].map(([k, n]) => `${k}=${n}`).join(" ")}`);
      removed.clear();
    }
  } catch { /* a count that cannot be taken is skipped */ }
}
/** Counts not yet logged; test seam. */
export function __removedBlockCounts() { return Object.fromEntries(removed); }
export function __noteRemovedBlocksForTest(parsed, now, log) { return noteRemovedBlocks(parsed, now, log); }

/** Read every payment header on `req` once. Each one that decodes, in the
 *  standard encoding or a safe variant of it (parsePaymentHeaderVariant), is
 *  rewritten to its canonical value; when any present one does not decode, both are
 *  removed (the value as sent is kept on `req.__paymentHeaderAsSent` for the
 *  402's diagnostic hint). Returns "none" | "canonical" | "dropped". */
export function canonicalizePaymentHeaders(req) {
  const headers = req?.headers;
  if (!headers) return "none";
  let seen = false;
  const rewritten = [];
  for (const name of PAYMENT_HEADER_NAMES) {
    const raw = headers[name];
    if (raw == null || raw === "") continue;
    seen = true;
    const parsed = typeof raw === "string" ? (parsePaymentHeader(raw) || parsePaymentHeaderVariant(raw)?.payload || null) : null;
    if (parsed) noteRemovedBlocks(parsed);
    const payload = parsed ? dropUnsignedAuthorization(parsed) : null;
    // A transaction a rail would decode to other bytes than we do is refused
    // here, as a header that does not decode is (transactionEncodingFault).
    const fault = payload ? transactionEncodingFault(payload) : null;
    if (fault) {
      markPaymentRefusal(req, TRANSACTION_ENCODING_REASON);
      Object.defineProperty(req, "__paymentTransactionEncodingFault", { value: fault, configurable: true, enumerable: false, writable: true });
    }
    if (!payload || fault) {
      Object.defineProperty(req, "__paymentHeaderAsSent", { value: String(raw), configurable: true, enumerable: false, writable: true });
      Object.defineProperty(req, "__paymentHeaderAsSentName", { value: name, configurable: true, enumerable: false, writable: true });
      for (const n of PAYMENT_HEADER_NAMES) delete headers[n];
      return "dropped";
    }
    rewritten.push([name, encodePaymentHeader(payload)]);
  }
  for (const [name, value] of rewritten) headers[name] = value;
  // A version 2 payment sent under the older X-PAYMENT name alone: the
  // paywall reads PAYMENT-SIGNATURE only, so it is carried there too, the
  // same canonical bytes. It is verified, settled and attributed exactly as
  // one sent under PAYMENT-SIGNATURE; a v1 payload is left where it is (the
  // version check refuses it), and a request that names both keeps both.
  if (!headers["payment-signature"] && typeof headers["x-payment"] === "string") {
    const p = decodePaymentHeader(headers["x-payment"]);
    if (p && p.x402Version === 2) headers["payment-signature"] = headers["x-payment"];
  }
  return seen ? "canonical" : "none";
}
