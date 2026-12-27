// The `payment` block of a first-contact 402 body: what this call costs in
// dollars and what a caller with no x402 client can do next.
//
// The offer itself (x402Version, resource, accepts, extensions) is the
// PAYMENT-REQUIRED header, mirrored into the body by
// src/payment-required-body.js; its amounts are atomic units per network.
// This block is beside it, body only, and adds nothing an x402 client reads:
//   price     the dollar price of THIS request on `network` (the list price,
//             or the per-request quote, through the same per-network funnel
//             the accept is priced through, so it equals that accept's amount)
//   network   the network that price is for, by its public name
//   how       one sentence that holds on every accept
//   quote     on a route quoted from its body: the model the caller named,
//             the request size and the output cap the caller sent, and what
//             the tool's own quote read from that body (its `quoteBasis`:
//             characters, units, a tier or depth word). Only the caller's
//             own inputs and the total; no rate, cost or markup.
//   noWallet  on a proof-of-work tool: the free path and where its flow is
//             (and `trial`, while this caller has one left: the same URL
//             with ?trial=1 runs once with no payment and no puzzle, inside
//             the stated limits; the URL is the X-Trial-Available header's)
//   credits   while prepaid credits are on sale, on a route a credits key
//             pays: the one header that pays with no signing, and that a
//             person buys the key (a card checkout in a browser, so an agent
//             asks its operator for one). The page is the body's own
//             `cardCredits` link (src/payment-required-body.js), decided by
//             the same two conditions, so it is not repeated here.
//             (the example answer is not linked here: the mirrored offer
//             already carries it at extensions.bazaar.info.output.example,
//             and a link did not fit the byte bound on this body's own fields,
//             scripts/test-bazaar-contracts.js)
//   docs, howToPay, mcp   the index, the pay section of /agents.md, and the
//             hosted connector
//   refundTerms  what happens to a payment that does not deliver, per rail
//             (src/refund-terms-doc.js)
//
// Pure: every figure and switch is passed in by server.js, which reads them
// from the catalog, the request and the live offer.
import { AGENTS_MD_PATH, POW_LIST_PATH } from "./front-door.js";
import { REFUND_TERMS_PATH } from "./refund-terms-path.js";
import { CREDITS_HEADER, creditsBuyerNote } from "./no-wallet-paths.js";

/** The /agents.md heading the pay instructions live under, and its anchor. */
export const PAY_HEADING = "Pay";
export const HOW_TO_PAY_PATH = `${AGENTS_MD_PATH}#${PAY_HEADING.toLowerCase()}`;
export const HOW_SENTENCE = "Sign one accepts[] entry with an x402 client (its amount is that network's price in the asset's atomic units) and resend this request with the PAYMENT-SIGNATURE header.";

/** "$0.0105" for a dollar figure: micro-dollar precision, trailing zeros cut
 *  (the same spelling src/payments.js gives a per-request quote). */
export function usdText(usd) {
  return "$" + Number(usd).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

// A model id is echoed only in the shape model ids have; anything else is left out.
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;
const positiveInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);

/** What the quote was computed from, in the caller's own terms. `input` is the
 *  object the handler would be served; `requestBytes` the request's length. */
export function quoteInputs(input, requestBytes, basis = null) {
  const out = {};
  if (typeof input?.model === "string" && MODEL_RE.test(input.model)) out.model = input.model;
  const bytes = positiveInt(Number(requestBytes));
  if (bytes) out.requestBytes = bytes;
  const cap = positiveInt(input?.max_tokens) ?? positiveInt(input?.max_completion_tokens) ?? positiveInt(input?.max_output_tokens) ?? positiveInt(input?.generationConfig?.maxOutputTokens);
  if (cap) out.maxOutputTokens = cap;
  return { ...out, ...quoteBasis(basis) };
}

// What a quoted tool says its quote read from the caller's body (its
// `quoteBasis(input)`): counts, switches and short option words only, so no text the
// caller sent is echoed and the block stays inside its byte budget.
const BASIS_KEY_RE = /^[a-z][A-Za-z]{0,23}$/;
const BASIS_WORD_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const BASIS_RESERVED = new Set(["model", "requestBytes", "maxOutputTokens"]);
export const MAX_BASIS_KEYS = 4;
/** The fields of a tool's quote basis that are safe to state: at most
 *  MAX_BASIS_KEYS, each a positive integer, a boolean (an on/off option such
 *  as a clip's sound) or a short lowercase word. */
export function quoteBasis(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const k of Object.keys(raw)) {
    if (Object.keys(out).length >= MAX_BASIS_KEYS) break;
    if (!BASIS_KEY_RE.test(k) || BASIS_RESERVED.has(k)) continue;
    const v = raw[k];
    if (positiveInt(v) || typeof v === "boolean" || (typeof v === "string" && BASIS_WORD_RE.test(v))) out[k] = v;
  }
  return out;
}

/**
 * @param {object} o
 * @param {string} o.price       "$0.010": this request's price on `network`
 * @param {string} o.network     public network name ("base")
 * @param {string} o.baseUrl     the server's public origin
 * @param {object|null} [o.quote]   quoteInputs() on a route quoted from its body
 * @param {boolean} [o.powEligible] the tool takes proof-of-work
 * @returns {object|null} the block, or null when there is no price to state
 * @param {{url: string, limits: string}|null} [o.trial] the free trial this caller has left on this tool
 * @param {boolean} [o.credits]  credits are on sale and a credits key pays this route
 */
export function paymentGuide({ price, network, baseUrl, quote = null, powEligible = false, trial = null, credits = false } = {}) {
  if (typeof price !== "string" || !/^\$\d+(\.\d+)?$/.test(price) || !network) return null;
  const origin = String(baseUrl || "").replace(/\/+$/, "");
  return {
    price,
    network,
    how: HOW_SENTENCE,
    ...(quote ? { quote } : {}),
    ...(powEligible ? { noWallet: { method: "proof-of-work", price: "free", how: `${origin}${POW_LIST_PATH}`, ...(trial && trial.url && trial.limits ? { trial: { url: trial.url } } : {}) } } : {}),
    ...(credits ? { credits: { header: CREDITS_HEADER, note: creditsBuyerNote(origin) } } : {}),
    docs: `${origin}/llms.txt`,
    howToPay: `${origin}${HOW_TO_PAY_PATH}`,
    mcp: `${origin}/mcp`,
    refundTerms: `${origin}${REFUND_TERMS_PATH}`,
  };
}
