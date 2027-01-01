// What a seller wrote in its 402, as this package's own sentences may repeat
// it. A seller's network and scheme names, and an error that quotes its offer,
// reach the model as OUR words, outside the part marked as the seller's. So a
// name is printed only when it is one we know (never for its shape), lists are
// cut, and of an error only this package's own sentences are kept.
import { createHash, verify } from "node:crypto";
import { NETWORK_NAMES } from "./known-assets.js";

export const UNRECOGNIZED_NETWORK = "an unrecognized network";
export const UNRECOGNIZED_SCHEME = "an unrecognized scheme";
/** The most of a seller's networks (or offers), and of its schemes, one answer lists. */
export const MAX_NETWORKS_LISTED = 12;
export const MAX_SCHEMES_LISTED = 6;
const KNOWN_NETWORKS = new Set(Object.entries(NETWORK_NAMES).flatMap(([name, ids]) => [name, ...ids]));
// x402 schemes, MPP methods and MPP intents in use. A name not listed here is
// not printed, however it is spelled: letters and hyphens can spell a sentence.
const KNOWN_TERMS = new Set(["exact", "upto", "batch-settlement", "auth-capture", "deferred",
  "tempo", "stripe", "card", "lightning", "stellar", "solana", "evm", "algorand", "charge", "session", "subscription"]);

/** A network id of the EVM family: eip155: and a number. */
export const EVM_NETWORK_ID = /^eip155:\d{1,12}$/;
/** A seller's network as printed: one of the table, or an EVM chain number, else UNRECOGNIZED_NETWORK. */
export function shownNetwork(network) {
  return typeof network === "string" && (KNOWN_NETWORKS.has(network) || EVM_NETWORK_ID.test(network)) ? network : UNRECOGNIZED_NETWORK;
}
/** A seller's scheme (or MPP method or intent) as printed: one in use, else UNRECOGNIZED_SCHEME. */
export function shownScheme(scheme) {
  return typeof scheme === "string" && KNOWN_TERMS.has(scheme) ? scheme : UNRECOGNIZED_SCHEME;
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** How many bytes a base58 text holds, or -1 when it is none (or longer than any id here). */
export function base58Bytes(text) {
  if (typeof text !== "string" || !text || text.length > 100) return -1;
  let n = 0n, zeros = 0;
  for (const c of text) {
    const d = BASE58.indexOf(c);
    if (d < 0) return -1;
    if (n === 0n && d === 0) zeros++;
    n = n * 58n + BigInt(d);
  }
  return zeros + (n === 0n ? 0 : Math.ceil(n.toString(16).length / 2));
}
function base58Decode(text) {
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt(BASE58.indexOf(c));
  return Buffer.from(n.toString(16).padStart(base58Bytes(text) * 2, "0"), "hex");
}
/** An address a payment can go to on `network`: 0x and 40 hex digits, or a base58 text of 32 bytes on Solana. */
export function isPayee(network, address) {
  if (typeof address !== "string" || typeof network !== "string") return false;
  return network.startsWith("eip155:") ? /^0x[0-9a-fA-F]{40}$/.test(address) : network.startsWith("solana:") ? base58Bytes(address) === 32 : false;
}
/** What a card payment shows as its recipient: the seller's Stripe profile id
 *  is free text to us, so a receipt carries a short hash of it instead, the
 *  same one for each payment to that profile. */
export const CARD_PAYEE = "the seller's own Stripe profile (its id is not shown, since the seller writes it)";
const CARD_PAYEE_FORM = /^ fingerprint [0-9a-f]{12}$/;
const cardPayee = (id) => {
  const s = String(id ?? "");
  if (s.startsWith(CARD_PAYEE) && CARD_PAYEE_FORM.test(s.slice(CARD_PAYEE.length))) return s; // read back from the log
  return `${CARD_PAYEE} fingerprint ${createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12)}`;
};
/** The payee as printed or logged, for a payment on `network`. */
export const shownPayee = (network, address) => (network === "stripe" ? cardPayee(address) : isPayee(network, address) ? address : "an unrecognized address");
/** A settlement's id as printed or logged, in the exact form its network
 *  writes one, else null: a transaction hash (or a channel id) on an EVM
 *  network, Tempo included; a 64-byte signature on Solana; a Stripe payment
 *  intent. It is a label only: no cap, retry or verdict reads it. */
export function shownTransaction(network, id) {
  if (typeof id !== "string" || typeof network !== "string") return null;
  const ok = network.startsWith("eip155:") ? /^0x[0-9a-fA-F]{64}$/.test(id)
    : network.startsWith("solana:") ? base58Bytes(id) === 64
      : network === "stripe" && /^pi_[0-9][A-Za-z0-9]{23}$/.test(id);
  return ok ? id : null;
}
/** Said beside a Solana id this package could not check: 64 bytes of base58 can spell words. */
export const REPORTED_BY_SELLER = "as reported by the seller, not checked";
const ED25519_KEY = Buffer.from("302a300506032b6570032100", "hex"); // the SPKI header of a raw Ed25519 key
/** Whether `id` is the id of the Solana transaction this wallet signed
 *  (`signed`, base64): the fee payer's signature over that very message. The
 *  fee payer signs after us, so its signature is not known here, but it can be
 *  checked. false for anything that cannot be read. */
export function isOwnSolanaTransaction(id, signed) {
  if (typeof signed !== "string" || base58Bytes(id) !== 64) return false;
  try {
    const tx = Buffer.from(signed, "base64");
    const shortLength = (at) => { let n = 0, i = 0; for (;;) { const b = tx[at + i]; if (b === undefined || i > 2) throw new Error("length"); n |= (b & 127) << (7 * i++); if (!(b & 128)) return [n, at + i]; } };
    const [signatures, from] = shortLength(0);
    const message = tx.subarray(from + 64 * signatures);
    const head = tx.length - message.length + (message[0] & 128 ? 1 : 0) + 3; // past the version byte and the three counts
    const [keys, first] = shortLength(head);
    const payer = tx.subarray(first, first + 32);
    if (!keys || payer.length !== 32) return false;
    return verify(null, message, { key: Buffer.concat([ED25519_KEY, payer]), format: "der", type: "spki" }, base58Decode(id));
  } catch { return false; }
}
/** The networks a 402 offers, as printed: once each, at most MAX_NETWORKS_LISTED. */
export const shownNetworks = (networks) => [...new Set(networks.map(shownNetwork))].slice(0, MAX_NETWORKS_LISTED);

// Text with only its letters and digits, so a quote that was escaped, cased or
// spaced another way is still found.
const bare = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
// An address, a transaction or a network id is no free text.
const isIdentifier = (s) => /^0x[0-9a-fA-F]{1,130}$/.test(s) || base58Bytes(s) === 32 || shownNetwork(s) === s;
// The first letters of every free text in a document. Shorter text than this says too little to matter.
const QUOTE_LENGTH = 12;
function freeTextIn(value, out = new Set(), depth = 0) {
  if (typeof value === "string") {
    if (!isIdentifier(value)) { const b = bare(value); if (b.length >= QUOTE_LENGTH) out.add(b.slice(0, QUOTE_LENGTH)); }
  } else if (value && typeof value === "object" && depth < 12) {
    for (const [k, v] of Object.entries(value)) { freeTextIn(k, out, depth + 1); freeTextIn(v, out, depth + 1); }
  }
  return out;
}
export const OFFER_NOT_USABLE = "the payment could not be prepared for signing (the signing library's own error is not shown, since it may quote the seller)";
export const NETWORK_FAILED = "the network this payment is prepared on could not be reached; try again in a moment";
export const WALLET_SHORT = "the wallet holds too little to prepare this payment";
// Codes the runtime sets on a request that got no answer. A seller's text sets no code.
const NO_ANSWER = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]);
/** What a library's error says by its code or its class, never by its words, or "". */
function knownFailure(error) {
  for (let e = error, i = 0; e && typeof e === "object" && i < 8; e = e.cause, i++) {
    if (NO_ANSWER.has(e.code) || e.name === "TimeoutError" || (e.name === "HttpRequestError" && !e.status)) return NETWORK_FAILED;
    if (e.name === "InsufficientFundsError") return WALLET_SHORT;
    if (e.name === "TypeError" && e.message === "fetch failed") return NETWORK_FAILED;
  }
  return "";
}
// How this package's own errors around a signature begin, as it writes them.
// Any other error is a library's, which may quote the value it could not use.
const OWN_ERRORS = ["spending guard: ", "the selected payment option is not the one approved", "the payment asks $", "no Tempo signer is set", "no session signer",
  "the MPP credential could not be made", "the token to pay in is not one", "the Base RPC set in ", "Base's public RPC could not", "the Solana RPC set in ", "the public Solana RPC ",
  "AGENT_KEY is set but ", "AGENT402_WALLET_KEY is set but ", "EVM_PRIVATE_KEY is set but ", "SOLANA_AGENT_KEY is set but ", "the wallet key stored by ",
  "The wallet holds too little on every network", "AGENT402_NETWORKS matched none of ", "This route's 402 offers ", "Cannot find package ", "Cannot find module "];
/** An error's message as printed: one of this package's own, which quotes no
 *  free text of `offer`; else what its code says (knownFailure), else
 *  OFFER_NOT_USABLE. */
export function withoutSellerText(error, offer) {
  const message = error?.message || error, otherwise = knownFailure(error) || OFFER_NOT_USABLE;
  const text = String(message).replace(/^(Failed to create payment payload: )?Payment creation aborted: /, "");
  if (!OWN_ERRORS.some((s) => text.startsWith(s)) && ![OFFER_NOT_USABLE, NETWORK_FAILED, WALLET_SHORT].includes(text)) return otherwise;
  const said = bare(text);
  for (const quote of freeTextIn(offer)) if (said.includes(quote)) return otherwise;
  return String(message);
}
