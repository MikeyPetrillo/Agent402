// The sponsored listings switch and the names its copy reads, with no import but the ad countries (which has none),
// so a page module (/terms, /privacy, /llms.txt) can read them without loading
// the campaign store or the payment modules (src/sponsored-listing.js).
import { AD_COUNTRIES } from "./ad-countries.js";

/** Off unless SPONSORED_LISTINGS is exactly "on". */
export const sponsoredListingsEnabled = (env = process.env) => String(env?.SPONSORED_LISTINGS ?? "").trim() === "on";
export const AD_LABEL = "Ad";
export const SPONSORED_POLICY_PATH = "/sponsored";
export const ADVERTISING_TERMS_PATH = "/advertising-terms";
/** How long a served sponsored redemption's (tool, wallet) record is kept. */
export const REDEMPTION_KEEP_MONTHS = 13;
/** How long an advertiser's records (legal name, country, domain, VAT ID,
 *  payment reference) are kept after its campaign ends: tax and accounting
 *  records, the same seven years the credits records keep (CREDITS_STUB_YEARS). */
export const ADVERTISER_RECORD_KEEP_YEARS = 7;
/** The DNS TXT record an advertiser publishes on its domain to verify it. */
export const DOMAIN_VERIFICATION_PREFIX = "agent402-site-verification=";

/** Did the caller turn ads off? HTTP sponsored=off|false|0|no, MCP false. */
export function sponsoredOptOut(v) {
  if (v === false || v === 0) return true;
  return typeof v === "string" && ["off", "false", "0", "no"].includes(v.trim().toLowerCase());
}

// Seller ads (src/seller-ads.js): an outside seller buys one labeled ad for its
// own service. SELLER_ADS is "on" (sold and shown), "closing" (ads already paid
// for run to their end, none is sold) or anything else (off: nothing is sold or
// shown, and an ad still running is held, then ended with its unused days
// owed back).
// A paid ad is read by us before it starts (sellerAdsReadFirst): until then it
// is shown nowhere, holds its place and its days have not begun.
export const SELLER_ADS_PATH = "/sell/ads";
/** The countries whose businesses may order a seller ad: every one but those
 *  src/ad-countries.js names, with the reason and the source for each. */
export const SELLER_AD_COUNTRIES = AD_COUNTRIES;
export const SELLER_AD_MANAGE_PATH = "/sell/manage";
export const SELLER_AD_LINK_PATH = "/sponsored/go";
export const SELLER_AD_CENTS = 1000;
export const SELLER_AD_DAYS = 7;
export const SELLER_AD_PRICE = `$${SELLER_AD_CENTS / 100}`;
/** An ad we paused is ended, its unused days owed back, after this many days. */
export const SELLER_AD_PAUSE_MAX_DAYS = 7;
/** An unpaid draft is deleted after this many days. */
export const SELLER_AD_DRAFT_KEEP_DAYS = 7;
/** An advertiser's email is deleted this many days after its ad ends. */
export const SELLER_AD_EMAIL_KEEP_DAYS = 90;
/** A paid ad not read by us this many days after its payment does not start, and its whole price is owed back. */
export const SELLER_AD_REVIEW_MAX_DAYS = 3;
export const sellerAdsMode = (env = process.env) => { const v = String(env?.SELLER_ADS ?? "").trim(); return v === "on" || v === "closing" ? v : "off"; };
/** A paid ad waits until we have read it, and starts then: so unless SELLER_ADS_REVIEW is "off", which starts an ad at its payment. */
export const sellerAdsReadFirst = (env = process.env) => String(env?.SELLER_ADS_REVIEW ?? "").trim() !== "off";
/** Paid seller ads are shown, and their copy is served. */
export const sellerAdsShown = (env = process.env) => sellerAdsMode(env) !== "off";
/** USDC beside the card on a seller ad's checkout: SELLER_ADS_USDC is exactly "on", ads are sold, and each is read before it starts (an ad paid in USDC never starts by itself). */
export const sellerAdsUsdc = (env = process.env) => sellerAdsMode(env) === "on" && String(env?.SELLER_ADS_USDC ?? "").trim() === "on" && sellerAdsReadFirst(env);
/** Free weeks given by invitation, at most this many in all (src/seller-ad-free.js). */
export const SELLER_AD_FREE_MAX = 5;
let recordsHeld = false, usdcRecordsHeld = false, freeRecordsHeld = false;
/** The store (src/seller-ads.js) says whether it holds any order or ad, any whose checkout offered USDC, and any placed with an invitation, each time it is read or written. */
export const noteSellerAdRecords = (held, usdc = false, free = false) => { recordsHeld = held === true; usdcRecordsHeld = usdc === true; freeRecordsHeld = free === true; };
/** What the terms and /privacy say of USDC is served while it is offered, and after that while a record of one is held. */
export const sellerAdUsdcTextsServed = (env = process.env) => sellerAdsUsdc(env) || usdcRecordsHeld;
/** The /privacy item, the advertising terms and the private page are served: while ads may run, and after that while any record is held. */
export const sellerAdTextsServed = (env = process.env) => sellerAdsShown(env) || recordsHeld;
let termsPublished = true;
/** The server says once, at boot, whether the terms a buyer accepts with an order are published here: always on the
 *  hosted service, and on another operator's server only where OPERATOR_TERMS_URL is set (src/server.js works it out:
 *  this module imports nothing that could). False: no ad is for sale. Until the server says otherwise, they are. */
export const setSellerAdTermsPublished = (published) => { termsPublished = published !== false; };
/** A seller ad can be bought: the switch, terms published for the buyer to accept, the card checkout with its signed
 *  webhook, and the mail that carries the receipt. Copy that offers one reads this. */
export function sellerAdsForSale(env = process.env) {
  const set = (k) => Boolean(String(env?.[k] ?? "").trim());
  return termsPublished && sellerAdsMode(env) === "on" && set("STRIPE_SECRET_KEY") && (set("STRIPE_WEBHOOK_SECRET") || set("STRIPE_WEBHOOK_SECRET_NEXT"))
    && set("EMAIL_FROM") && (set("ZEPTOMAIL_TOKEN") || set("RESEND_API_KEY"));
}
/** Invitations to a free week are made and taken: SELLER_ADS_FREE_WEEKS is exactly "on", ads are sold, and each is read before it starts. */
export const sellerAdsFreeWeeks = (env = process.env) => String(env?.SELLER_ADS_FREE_WEEKS ?? "").trim() === "on" && sellerAdsReadFirst(env) && sellerAdsForSale(env);
/** What the pages say of a free week is served while one can be had, and after that while a record of one is held. */
export const sellerAdFreeTextsServed = (env = process.env) => sellerAdsFreeWeeks(env) || freeRecordsHeld;
let placesFull = () => false;
/** The server hands in its store's reading of the board (src/seller-ads.js board): is every ad place taken now? */
export const setSellerAdPlacesFull = (fn) => { placesFull = typeof fn === "function" ? fn : () => false; };
/** A seller ad can be bought and a place for it is free now. A page that points a seller at the ad reads this. */
export const sellerAdPlaceForSale = (env = process.env) => sellerAdsForSale(env) && placesFull() !== true;
/** Any ad (a sponsored tool or a seller ad) may be shown. */
export const anyAdsShown = (env = process.env) => sponsoredListingsEnabled(env) || sellerAdsShown(env);
/** Seller ads that may run at once: SELLER_ADS_MAX (a whole number of at least 1), default 5. */
export const SELLER_ADS_MAX_DEFAULT = 5;
export function sellerAdsMax(env = process.env) {
  const raw = String(env?.SELLER_ADS_MAX ?? "").trim();
  const n = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  return n >= 1 ? n : SELLER_ADS_MAX_DEFAULT;
}
