// What a seller wrote in its 402, as this package's own sentences may repeat
// it. A seller's network and scheme names, and an error that quotes its offer,
// reach the model as OUR words, outside the part marked as the seller's. So a
// name is printed only when it has the shape of one, lists are cut, and an
// error that carries the seller's free text is replaced by a plain sentence.
import { NETWORK_NAMES } from "./known-assets.js";

export const UNRECOGNIZED_NETWORK = "an unrecognized network";
export const UNRECOGNIZED_SCHEME = "an unrecognized scheme";
/** The most of a seller's networks (or offers), and of its schemes, one answer lists. */
export const MAX_NETWORKS_LISTED = 12;
export const MAX_SCHEMES_LISTED = 6;
const KNOWN_NETWORKS = new Set(Object.entries(NETWORK_NAMES).flatMap(([name, ids]) => [name, ...ids]));
const CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;

/** A seller's network as printed: a known one or a CAIP-2 id as it is, else UNRECOGNIZED_NETWORK. */
export function shownNetwork(network) {
  return typeof network === "string" && (KNOWN_NETWORKS.has(network) || CAIP2.test(network)) ? network : UNRECOGNIZED_NETWORK;
}
/** A seller's scheme (or MPP method or intent) as printed, else UNRECOGNIZED_SCHEME. */
export function shownScheme(scheme) {
  return typeof scheme === "string" && /^[a-z0-9-]{1,24}$/.test(scheme) ? scheme : UNRECOGNIZED_SCHEME;
}
/** The networks a 402 offers, as printed: once each, at most MAX_NETWORKS_LISTED. */
export const shownNetworks = (networks) => [...new Set(networks.map(shownNetwork))].slice(0, MAX_NETWORKS_LISTED);

// Text with only its letters and digits, so a quote that was escaped, cased or
// spaced another way is still found.
const bare = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
// An address, a transaction or a network id is no free text.
const isIdentifier = (s) => /^0x[0-9a-fA-F]{1,130}$/.test(s) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) || shownNetwork(s) === s;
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
export const OFFER_NOT_USABLE = "the signer could not use what this 402 asks for";
/** An error's message as printed, or OFFER_NOT_USABLE when it quotes free text
 *  of `offer` (a signing library names the value it could not read). */
export function withoutSellerText(message, offer) {
  const said = bare(String(message));
  for (const quote of freeTextIn(offer)) if (said.includes(quote)) return OFFER_NOT_USABLE;
  return String(message);
}
