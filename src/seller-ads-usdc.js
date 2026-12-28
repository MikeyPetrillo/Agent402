// USDC as a second way to pay for a seller ad (src/seller-ads.js), through the
// same card processor checkout as the card. Off unless SELLER_ADS_USDC=on, and
// then only while ads are sold and read before they start
// (sellerAdsUsdc, src/sponsored-switch.js).
//
// WHO IS OFFERED IT. A business in any country ads are sold to, but where the
// method is withheld: New York (src/credits-crypto-region.js), and the
// countries whose own rules bar paying with crypto (AD_USDC_WITHHELD,
// src/ad-countries.js). The processor takes it from customers anywhere but
// sanctioned places; that the account is a US company is what it asks of us,
// not of the buyer. The place is read when the checkout opens (its method list
// is fixed then): where the CDN places the request (src/buyer-location.js: read
// only on a request the CDN carried, never a header a client chose) must be the
// country the order states. In the United States the state must be known too.
// A request with no proven place is offered the card alone, and so is a seller
// an earlier ad's billing address places where the method is withheld. The
// person who reads the ad before it starts is told all of it. The card is
// offered to every buyer, whatever this reads.
import { AD_USDC_WITHHELD, adSameCountry } from "./ad-countries.js";
import { cleanBuyerRegion, cleanBuyerCountry } from "./buyer-location.js";
import { cryptoWithheldRegion, cryptoWithheldRegionOfBilling } from "./credits-crypto-region.js";
import { sellerAdsUsdc } from "./sponsored-switch.js";

const billedWithheld = (ad) => Boolean(ad.billedWithheld) || cryptoWithheldRegionOfBilling(ad.billing && { country: ad.billing.country, postal: ad.billing.postalCode }) !== null;

/** The place a request is proven to come from when USDC may be offered to it: a US state ("US-NC") or another country ("DE"), else null. */
export function usdcRegionOf(location, env = process.env) {
  const country = cleanBuyerCountry(location?.buyerCountry);
  if (!sellerAdsUsdc(env) || !country || AD_USDC_WITHHELD.includes(country)) return null;
  if (country !== "US") return country;
  const region = cleanBuyerRegion(location.buyerRegion);
  return region && region.startsWith("US-") && !cryptoWithheldRegion(region) ? region : null;
}
/** The place a checkout of `ad` is opened from when it offers USDC, else null (card only): the business's own country. `past`: the seller's other ads. */
export function usdcOfferedAt(ad, location, past = [], env = process.env) {
  if (AD_USDC_WITHHELD.includes(ad.country) || past.some(billedWithheld)) return null;
  const place = usdcRegionOf(location, env);
  return place && adSameCountry(place.slice(0, 2), ad.country) ? place : null;
}

/** Did this checkout offer USDC: only then is the method that paid it read. */
export const sessionOffersUsdc = (s) => s?.metadata?.pay_with === "card_usdc" || (Array.isArray(s?.allowed_payment_method_types) && s.allowed_payment_method_types.includes("crypto"));

/**
 * A payment as the processor holds it now: its amount, what was refunded, and
 * `coin` (wallet, network, token, the wallet's screen) when it was made in a
 * stablecoin, null for a card; `disputed`: whether it was ever disputed. Throws while it cannot be read.
 */
export async function readPayment(stripe, pi, coinOf) {
  if (!pi) throw new Error("the session named no payment");
  const c = (await stripe.paymentIntents.retrieve(pi, { expand: ["latest_charge"] }))?.latest_charge;
  if (!c || typeof c !== "object" || typeof c.payment_method_details?.type !== "string") throw new Error("the payment shows no completed charge yet");
  return { coin: coinOf(c.payment_method_details), cents: Math.max(0, Number(c.amount) || 0), currency: String(c.currency || "").toLowerCase(), refunded: Math.max(0, Number(c.amount_refunded) || 0), disputed: c.disputed === true };
}
