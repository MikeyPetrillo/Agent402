// USDC as a second way to pay for a seller ad (src/seller-ads.js), through the
// same card processor checkout as the card. Off unless SELLER_ADS_USDC=on, and
// then only while ads are sold and read before they start
// (sellerAdsUsdc, src/sponsored-switch.js).
//
// WHO IS OFFERED IT. A business in the United States, outside New York. Three
// things say so, and the first two are read here, when the checkout opens (its
// method list is fixed then): the country the order states, and the country
// and state the CDN places the request in (src/buyer-location.js: read only on
// a request the CDN carried, never a header a client chose). The third is the
// person who reads the ad before it starts, who is told both and the billing
// address the payment named. A request with no proven US state is offered the
// card alone, and so is a seller an earlier ad's billing address places where
// the method is withheld (src/credits-crypto-region.js names the states). The
// card is offered to every buyer, whatever this reads.
import { cleanBuyerRegion } from "./buyer-location.js";
import { cryptoWithheldRegion, cryptoWithheldRegionOfBilling } from "./credits-crypto-region.js";
import { sellerAdsUsdc } from "./sponsored-switch.js";

const billedWithheld = (ad) => Boolean(ad.billedWithheld) || cryptoWithheldRegionOfBilling(ad.billing && { country: ad.billing.country, postal: ad.billing.postalCode }) !== null;

/** The US state a request is proven to come from when USDC may be offered to it ("US-NC"), else null. */
export function usdcRegionOf(location, env = process.env) {
  if (!sellerAdsUsdc(env) || location?.buyerCountry !== "US") return null;
  const region = cleanBuyerRegion(location.buyerRegion);
  return region && region.startsWith("US-") && !cryptoWithheldRegion(region) ? region : null;
}
/** The state a checkout of `ad` is opened from when it offers USDC, else null (card only). `past`: the seller's other ads. */
export const usdcOfferedAt = (ad, location, past = [], env = process.env) => (ad.country === "US" && !past.some(billedWithheld) ? usdcRegionOf(location, env) : null);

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
