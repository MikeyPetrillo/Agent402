// The MPP methods this instance offers, in the order its 402 lists them.
//
// ONE description of the MPP offer, read by every surface that publishes it
// (/openapi.json x-payment-info, /llms.txt, /.well-known/x402), so none of
// them can promise a method, chain or currency the live 402 does not carry,
// or list them in a different order. The live 402 is assembled by three
// middlewares (src/mpp-tempo.js, src/mpp-stripe.js, src/mpp-shim.js); each
// helper here reads the SAME predicate and env its middleware reads:
//
//   1. tempo/charge - one challenge per TEMPO_CURRENCY entry, listed first
//      (tempoLeads), withheld on identity-bound and long-running routes
//      (tempoOfferedFor).
//   2. evm/charge - one challenge per EVM rail that is both accepted
//      (PAYMENT_NETWORKS) and challenge-enabled (MPP_CHALLENGE_NETWORKS).
//   3. stripe/charge - on routes whose price clears the card minimum, never
//      on identity-bound routes.
//   4. lightning/charge - sats over Lightning, paid before the tool runs, on
//      our own tools at or above the Lightning floor (src/lightning-rail.js).
//
// A client whose tempo credential the relay just refused sees evm first for a
// while (src/mpp-tempo.js tempoLeads); discovery documents the default order.

import { pushAll } from "./spread-safe.js";
import { tempoDiscoveryInfo, tempoOfferedFor } from "./mpp-tempo.js";
import { tempoTokenLabel, TEMPO_OUSD_ADDRESS } from "./tempo-currencies.js";
import { mppEvmDiscoveryRails } from "./mpp-shim.js";
import { stripeDiscoveryInfo } from "./mpp-stripe.js";
import { mppOfferGateClause, mppOfferGateSentence } from "./mpp-offer-gate.js";
import { mppLightningEnabled, lightningMinPriceUsd, lightningNetwork } from "./lightning-config.js";
import { hasLastingEffect } from "./hangup-forgiveness.js";
import { mppSessionRouteOffers } from "./mpp-sessions.js";

/** The Lightning method's discovery metadata, or null unless it is switched on
 *  (src/lightning-config.js, the same switch src/server.js mounts it on). */
export function lightningDiscoveryInfo() {
  if (!mppLightningEnabled()) return null;
  return { minUsd: lightningMinPriceUsd(), network: lightningNetwork(), currency: "sat" };
}
/** What a published Lightning offer says of its amount: the invoice is the
 *  route's dollar price in whole sats at the rate of the moment, rounded up. */
export const LIGHTNING_OFFER_DESCRIPTION = "Bitcoin over Lightning, paid before the tool runs: the 402's invoice is amountUsd in whole sats at the BTC/USD rate when it is issued, rounded up";
/** True when a route's 402 carries the lightning challenge (src/lightning-rail.js lightningOfferRefusal). */
export function lightningOfferedFor(item = {}) {
  const ln = lightningDiscoveryInfo();
  return !!ln && !item.identityBound && !item.longRunning && !item.paysThirdParty && !item.metered && !(item.slug && hasLastingEffect(item.slug)) && Number(item.priceUsd) >= ln.minUsd;
}

/** A readable name for a Tempo TIP-20 currency address. */
export function tempoCurrencyLabel(address) {
  return tempoTokenLabel(address) || String(address || "");
}

// The one sentence that names Visa CLI (plain text, no mark): its agents pay
// tempo/charge in OUSD, so it is said only while this instance's tempo
// challenges name OUSD (TEMPO_CURRENCY) AND the operator has seen such a
// payment settle here (VISA_CLI_PAYS=on): taking the token does not prove
// that client. Every surface reads it here.
export const VISA_CLI_MPP_SENTENCE = "Agents using Visa CLI can pay over MPP on Tempo.";
/** Do this instance's tempo challenges name OUSD? */
export function tempoOffersOusd() {
  return Boolean(tempoDiscoveryInfo()?.currencies.some((c) => String(c).toLowerCase() === TEMPO_OUSD_ADDRESS.toLowerCase()));
}
/** VISA_CLI_MPP_SENTENCE while VISA_CLI_PAYS is on and the tempo method offers OUSD, else "". */
export function visaCliMppSentence() {
  if (String(process.env.VISA_CLI_PAYS || "").trim().toLowerCase() !== "on") return "";
  return tempoOffersOusd() ? VISA_CLI_MPP_SENTENCE : "";
}

// The card price rule (server.js cardPriceFromQuote: def, quote -> card USD),
// registered at boot so the published card offer is decided on the price the
// card challenge carries. Unset (an offline caller), the list price is read.
let cardPricer = null;
export function setCardPricer(fn) { cardPricer = typeof fn === "function" ? fn : null; }

/** Ordered MPP offers for one route, as its 402 would list them.
 *  item: { priceUsd, identityBound, longRunning }. Each entry:
 *  { method, intent, currency, decimals, chainId?, atRate?, description }.
 *  `atRate`: the amount is set per 402 at an exchange rate (Lightning), so a
 *  document states it in dollars, never as a fixed amount in `currency`. */
export function mppOffersFor(item = {}) {
  const out = [];
  const tempo = tempoOfferedFor(item) ? tempoDiscoveryInfo() : null;
  if (tempo) {
    for (const currency of tempo.currencies) {
      out.push({ method: "tempo", intent: "charge", currency, decimals: tempo.decimals, chainId: 4217, rail: "Tempo", description: `${tempoCurrencyLabel(currency)} on Tempo` });
    }
  }
  for (const r of mppEvmDiscoveryRails()) {
    out.push({ method: "evm", intent: "charge", currency: r.currency, decimals: 6, chainId: r.chainId, rail: r.name, description: `${r.asset} on ${r.name}` });
  }
  const stripe = stripeDiscoveryInfo();
  // The card challenge's own test (src/mpp-stripe.js appender and gate): the
  // card price (a quoted route's floor with the card fee in it, through the
  // pricer server.js registers), never an identity-bound route or one that
  // buys from an outside seller.
  const cardUsd = item.def && cardPricer ? Number(cardPricer(item.def, Number(item.priceUsd))) : Number(item.priceUsd);
  if (stripe && !item.identityBound && !item.paysThirdParty && cardUsd >= stripe.minUsd) {
    out.push({ method: "stripe", intent: "charge", currency: "usd", decimals: 2, rail: "card", description: "Card via Stripe" });
  }
  if (lightningOfferedFor(item)) {
    // Priced in dollars and invoiced in sats at the rate read when each 402 is
    // issued (src/lightning-rail.js mintLightningOffer), so no document states
    // a fixed sat amount: `atRate` tells a publisher to give the dollar price
    // (amountUsd) and leave `amount` null, never the dollar price read as sats.
    out.push({ method: "lightning", intent: "charge", currency: "sat", decimals: 0, atRate: true, rail: "Lightning", description: LIGHTNING_OFFER_DESCRIPTION });
  }
  // MPP sessions (src/mpp-sessions.js), last as in the 402, where the caller
  // passes the catalog definition (`def`) the route's eligibility is read from.
  if (item.def) pushAll(out, mppSessionRouteOffers(item.def, item.priceUsd));
  return out;
}

/** The places one route's MPP offers settle, in 402 order, as prose
 *  ("Tempo, Base or Celo"); "" when the route carries no MPP offer. Read from
 *  mppOffersFor, so the phrase names exactly what that route's 402 lists. */
export function mppRailsPhrase(offers) {
  const rails = [];
  for (const o of offers || []) if (o.rail && !rails.includes(o.rail)) rails.push(o.rail);
  return listOr(rails);
}

/** Instance-wide summary of the MPP offer, for prose and manifests. */
export function mppMethodsSummary() {
  const tempo = tempoDiscoveryInfo();
  const evm = mppEvmDiscoveryRails();
  const stripe = stripeDiscoveryInfo();
  const lightning = lightningDiscoveryInfo();
  return {
    enabled: !!(tempo || evm.length || stripe || lightning),
    order: [...(tempo ? ["tempo"] : []), ...(evm.length ? ["evm"] : []), ...(stripe ? ["stripe"] : []), ...(lightning ? ["lightning"] : [])],
    tempo: tempo ? { currencies: tempo.currencies.map((c) => ({ address: c, label: tempoCurrencyLabel(c) })), chainId: 4217, withheldOn: ["identity-bound routes", "long-running routes"] } : null,
    evm: evm.length ? { rails: evm.map((r) => ({ chain: r.name, chainId: r.chainId, asset: r.asset, currency: r.currency })) } : null,
    stripe: stripe ? { minUsd: stripe.minUsd } : null,
    // Named only while it is on, so an instance without it never mentions it.
    ...(lightning ? { lightning: { minUsd: lightning.minUsd, currency: "sat", network: lightning.network, paidBeforeRun: true, withheldOn: ["identity-bound routes", "routes that buy from outside sellers", "routes whose effect outlives the answer", "long-running and metered routes"] } } : {}),
  };
}

/** The offer gate's clause and sentence (src/mpp-offer-gate.js: which
 *  clients get the x402 offer alone, and how they get the challenges back)
 *  when this instance sends MPP challenges at all; "" otherwise, so no
 *  surface offers a way back to challenges it never sends. */
export const mppOfferGateClauseIfOffered = (opts) => (mppMethodsSummary().enabled ? mppOfferGateClause(opts) : "");
export const mppOfferGateSentenceIfOffered = (opts) => (mppMethodsSummary().enabled ? mppOfferGateSentence(opts) : "");

const listOr = (xs) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);

/** One sentence naming the methods in 402 order, e.g.
 *  "tempo/charge (USDC.e or pathUSD on Tempo), then evm/charge (USDC on Base or Celo)".
 *  `short` (the /llms.txt form) leaves out how Tempo and evm settle and the
 *  Lightning refund claim's fields, which /llms-full.txt keeps. */
export function mppMethodsProse({ short = false } = {}) {
  const s = mppMethodsSummary();
  if (!s.enabled) return "";
  const parts = [];
  if (s.tempo) parts.push(`\`tempo\` charge (${listOr(s.tempo.currencies.map((c) => c.label))} on Tempo${short ? "" : ", settled natively via Tempo's own relay"}; not offered on identity-bound or long-running routes)`);
  if (s.evm) parts.push(`\`evm\` charge (USDC on ${listOr(s.evm.rails.map((r) => r.chain))}, EIP-3009${short ? "" : ", settles on-chain identically to x402"})`);
  if (s.stripe) parts.push(`\`stripe\` charge (card, on routes priced $${s.stripe.minUsd.toFixed(2)} or more)`);
  if (s.lightning) parts.push(`\`lightning\` charge (bitcoin in sats over Lightning on our own tools priced $${s.lightning.minUsd.toFixed(3)} or more; paid before the tool runs${short ? "; a failed run is repaid in sats on claim: /how-to-pay#lightning" : ", and a run that then fails is repaid in sats on your claim: POST /api/lightning/refund-claim with the preimage, an invoice for the sats and, as offerProof, the id of the challenge you paid"})`);
  return parts.join(", then ");
}

/** Short, instance-wide phrase for what MPP settles in, in 402 order, e.g.
 *  "USDC.e or pathUSD natively on Tempo, or USDC on Base or Celo"; "" when no
 *  MPP method is on. Same summary every other surface reads. */
export function mppOfferShortProse() {
  const s = mppMethodsSummary();
  if (!s.enabled) return "";
  const parts = [];
  if (s.tempo) parts.push(`${listOr(s.tempo.currencies.map((c) => c.label))} natively on Tempo`);
  if (s.evm) parts.push(`USDC on ${listOr(s.evm.rails.map((r) => r.chain))}`);
  if (s.stripe) parts.push(`a card on routes priced $${s.stripe.minUsd.toFixed(2)} or more`);
  if (s.lightning) parts.push(`bitcoin in sats over Lightning, paid before the tool runs`);
  return parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")}, or ${parts.at(-1)}`;
}
