// The sponsored listings switch and the names its copy reads, with no imports,
// so a page module (/terms, /privacy, /llms.txt) can read them without loading
// the campaign store or the payment modules (src/sponsored-listing.js).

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
/** The countries whose businesses may order a seller ad. The United States only
 *  for now: an EU or UK order needs its VAT number, its card's country and the
 *  card processor's record of it handled first (src/seller-ads.js still runs one
 *  when it is handed those countries, as its suite does). */
export const SELLER_AD_COUNTRIES = Object.freeze(["US"]);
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
let recordsHeld = false, usdcRecordsHeld = false;
/** The store (src/seller-ads.js) says whether it holds any order or ad, and any whose checkout offered USDC, each time it is read or written. */
export const noteSellerAdRecords = (held, usdc = false) => { recordsHeld = held === true; usdcRecordsHeld = usdc === true; };
/** What the terms and /privacy say of USDC is served while it is offered, and after that while a record of one is held. */
export const sellerAdUsdcTextsServed = (env = process.env) => sellerAdsUsdc(env) || usdcRecordsHeld;
/** The /privacy item, the advertising terms and the private page are served: while ads may run, and after that while any record is held. */
export const sellerAdTextsServed = (env = process.env) => sellerAdsShown(env) || recordsHeld;
/** A seller ad can be bought: the switch, the card checkout with its signed
 *  webhook, and the mail that carries the receipt. Copy that offers one reads this. */
export function sellerAdsForSale(env = process.env) {
  const set = (k) => Boolean(String(env?.[k] ?? "").trim());
  return sellerAdsMode(env) === "on" && set("STRIPE_SECRET_KEY") && (set("STRIPE_WEBHOOK_SECRET") || set("STRIPE_WEBHOOK_SECRET_NEXT"))
    && set("EMAIL_FROM") && (set("ZEPTOMAIL_TOKEN") || set("RESEND_API_KEY"));
}
/** Any ad (a sponsored tool or a seller ad) may be shown. */
export const anyAdsShown = (env = process.env) => sponsoredListingsEnabled(env) || sellerAdsShown(env);
/** Seller ads that may run at once: SELLER_ADS_MAX (a whole number of at least 1), default 5. */
export const SELLER_ADS_MAX_DEFAULT = 5;
export function sellerAdsMax(env = process.env) {
  const raw = String(env?.SELLER_ADS_MAX ?? "").trim();
  const n = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  return n >= 1 ? n : SELLER_ADS_MAX_DEFAULT;
}
