// Every sentence that sells, explains or governs a seller ad
// (src/seller-ads.js): the order and private pages, the advertising terms'
// part for outside services, the /privacy item, the /sell section, the line a
// successful registration carries, and the emails. An offer reads
// sellerAdsForSale; a text about ads that may still run reads
// sellerAdsShown; one a past buyer or our records still need, sellerAdTextsServed.
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { chainNameOf } from "./verify-hint.js";
import { NOT_CHARGED } from "./not-charged.js";
import { AD_BUYERS, AD_TAX_CLOSED, AD_TAX_UNSETTLED, AD_OTHER_CLOSED, AD_USDC_WITHHELD, adAbroad, adCountryName, adTaxLines, adTaxNumber, readTaxNumber, AD_TAX_ABROAD, AD_TAX_JAPAN, taxLookupPage, TAX_LOOKUP_PAGES } from "./ad-countries.js";
import { adNotes, unreadWords, noteSaid, adWordsDigest } from "./seller-ads-rules.js";
import { euVatRegisterOn } from "./eu-vat-register.js";
import { escapeHtml } from "./email-text.js";
import { audienceSection } from "./ad-audience-copy.js";
import { OPEN_RATE_MIN_SHOWN, openRateOf, bestDayOf } from "./seller-ad-report.js";
import { addBusinessDays, BUSINESS_DAYS_LINE } from "./business-days.js";
import { sponsoredListingsEnabled, SELLER_AD_COUNTRIES, SELLER_ADS_PATH, SELLER_AD_MANAGE_PATH, SELLER_AD_PRICE, SELLER_AD_DAYS, SELLER_AD_PAUSE_MAX_DAYS, SELLER_AD_DRAFT_KEEP_DAYS, SELLER_AD_EMAIL_KEEP_DAYS, SELLER_AD_REVIEW_MAX_DAYS, ADVERTISING_TERMS_PATH, SPONSORED_POLICY_PATH, ADVERTISER_RECORD_KEEP_YEARS, sellerAdsShown, sellerAdTextsServed, sellerAdsForSale, sellerAdPlaceForSale, sellerAdsReadFirst, sellerAdsUsdc, sellerAdUsdcTextsServed, sellerAdsFreeWeeks, sellerAdFreeTextsServed } from "./sponsored-switch.js";

/** The day the seller ad texts were written. The pages print the later of it and the day SELLER_ADS was turned on (src/legal-switch-days.js). */
export const SELLER_ADS_TERMS_DATE = "2026-12-27";
/** The day the texts for buyers in other countries were written: the advertising terms and /privacy carry it (/terms and /sponsored say nothing of them). */
export const SELLER_AD_ABROAD_DATE = "2026-12-28";
/** The day the advertising terms' text on an ad read before it starts was written. Only the advertising terms carry it
 *  (/terms and /privacy say nothing of it), with the day SELLER_ADS_REVIEW last moved (advertisingTermsDate, src/sponsored-listing-copy.js). */
export const SELLER_AD_READ_FIRST_DATE = "2026-12-28";
/** The day the texts on paying in USDC were written: the advertising terms and /privacy carry it while they say it, with the day SELLER_ADS_USDC last moved. */
export const SELLER_AD_USDC_DATE = "2026-12-28";
/** The day the texts on a free week were written: the advertising terms, /privacy, /sponsored and /terms carry it while they say it, with the day SELLER_ADS_FREE_WEEKS last moved. */
export const SELLER_AD_FREE_DATE = "2026-12-28";
/** The day the /privacy item's own text was last written (what is kept of a payment that did not go through). /privacy ALONE carries it
 *  (withSponsoredDate, src/sponsored-listing-copy.js): the advertising terms, /terms and /sponsored never read it, so a change to this item moves no other page's date and no order's terms date. */
export const SELLER_AD_PRIVACY_ITEM_DATE = "2026-12-30";
/** The day the advertising terms' own text for outside services was last written (when a payment turned away is sent back). The advertising terms ALONE carry it
 *  (advertisingTermsDate, src/sponsored-listing-copy.js), and so does an order made under them: /privacy, /terms and /sponsored never read it, so a change to the terms' own words moves no other page's date. */
export const SELLER_AD_TERMS_ITEM_DATE = "2027-01-01";
// src/sanctions-events.js keeps its rows at least this long (SANCTIONS_RETENTION_MIN_YEARS there; held equal by scripts/test-seller-ads.js).
export const SANCTIONS_RETENTION_MIN_YEARS = 10;
const YEARS = { 7: "seven" }[ADVERTISER_RECORD_KEEP_YEARS] || String(ADVERTISER_RECORD_KEEP_YEARS);
const HELP = COMPANY_MAILBOXES.operator;
/** When a paid ad starts, as the order page, the private page and the receipt say it (sellerAdsReadFirst). */
const READ_FIRST = "normally within one business day";
/**
 * The one case the refund time does not cover, said wherever that time is promised before or at the payment (the
 * order page, the card page, the offer at /api/seller-ads; the terms and the receipt say it in their own sentence):
 * an ad one of our screens matched is never refunded by the clock, only by a person (src/seller-ads.js).
 */
export const SELLER_AD_SCREEN_WAIT = `If one of our screens matches the ad, those ${SELLER_AD_REVIEW_MAX_DAYS} days do not apply while a person checks the match.`;
/** How an ad is paid for, wherever a text says it: USDC is named only while a checkout may offer it. */
export const sellerAdPayPhrase = (env = process.env) => (sellerAdsUsdc(env) ? "by card, or in USDC where the checkout offers it" : "by card");
/** Where the checkout offers USDC, as the order page and /api/seller-ads say it (usdcOfferedAt, src/seller-ads-usdc.js). */
const namesOf = (codes, or = "and") => new Intl.ListFormat("en", { type: or === "or" ? "disjunction" : "conjunction" }).format(codes.map(adCountryName).sort((a, b) => a.localeCompare(b, "en")));
export const SELLER_AD_USDC_WHERE = `The checkout can take USDC beside the card when you open it from the country your business is in. It takes a card only in New York, in ${namesOf(AD_USDC_WITHHELD, "or")}, or if we cannot tell which country or US state you open it from.`;
/** How any refund of an ad is sent (approveRefund, src/seller-ads.js): the order page, the card page, the offer. */
export const SELLER_AD_REFUND_LINE = "A person here approves each refund before it is sent.";
// An unpaid order whose last payment did not go through (`payTry`, src/seller-ads.js): what its seller reads on the private
// page and in the status answer. One sentence for a card the bank declined and for a payment the processor's check
// stopped: which it was, and why, is never said to the seller.
export const SELLER_AD_PAY_FAILED = `Your payment did not go through. ${NOT_CHARGED} This happens sometimes. If your bank shows a pending amount, it should drop off by itself, usually within a few days. Your order is saved, just as you left it.`;
export const SELLER_AD_PAY_EXPIRED = `The payment page ran out of time before a payment went through. ${NOT_CHARGED} Your order is saved, just as you left it.`;
export const SELLER_AD_PAY_AGAIN = `You can try again within ${SELLER_AD_DRAFT_KEEP_DAYS} days of placing your order, with the same card or another one. Press the button below. Once our checks pass and a place is free, the payment page opens for this same order.`;
/** The other way to pay, named only while a checkout may offer it: the card first, and nothing more is needed. */
export const SELLER_AD_PAY_OTHER_WAY = "A card is all you need to pay. If you would rather pay in USDC, the payment page offers it where it can.";
/** The note of a payment that did not go through (`kind`: "failed" or "expired"), as the status answer carries it. */
export const sellerAdPaymentNote = (kind, env = process.env) => ({ said: kind === "expired" ? SELLER_AD_PAY_EXPIRED : SELLER_AD_PAY_FAILED, tryAgain: SELLER_AD_PAY_AGAIN, ...(sellerAdsUsdc(env) ? { otherWay: SELLER_AD_PAY_OTHER_WAY } : {}), api: "POST /api/seller-ads/checkout with the same key opens the payment page for this order again, once the checks pass and a place is free" });
/** The order's last payment page cannot be read at the processor: no new one is opened. Says nothing of a charge, which is what is not known. */
export const SELLER_AD_CANT_CHECK = "Sorry, we can't check your last payment page right now, so we did not open a new one. Your order is saved. Please try again in a few minutes.";
/** What /privacy says is kept of it (`payTry`), in the item below, before what becomes of an unpaid order. */
const PRIVACY_PAY_TRY = "If a payment for your order does not go through, we keep whether it was declined, blocked or ran out of time, when, and how many times, until you pay or the order is deleted.";
/** One order asked for more fresh payment pages than we open in a short time (`wait`: "40 seconds", `mailbox`: ours). */
export const sellerAdPayWait = (wait, mailbox) => `You have tried to open the payment page for this order several times in a short time. ${NOT_CHARGED} Please wait ${wait}, then press the button again. If you can't wait, write to ${mailbox} and we will help you pay.`;
/** What becomes of a USDC payment that goes back (approveRefund, src/seller-ads.js): the order page, the card page, the offer. */
export const SELLER_AD_USDC_REFUND_LINE = "A refund of a payment made in USDC goes back in USDC to the wallet that paid, once we approve it.";
/** The time the terms name for the refund of an ad we ended, and of a payment we turned away (TURNED_AWAY_WHY), in business days. */
const REFUND_BUSINESS_DAYS = 5;
/** The time we name for the refund of an ad we declined or did not read, in business days from that moment. When the money arrives is never promised. */
export const SELLER_AD_TURNED_AWAY_DAYS = 2;
/** What that time does not cover, said wherever it is named (approveRefund, src/seller-ads.js, sends nothing in the first two). */
export const SELLER_AD_SEND_EXCEPT = "That time does not apply while the payment is disputed, while a sanctions check holds the refund, or if the card processor refuses it.";
/** The promise, as the order page and the offer say it. */
export const sellerAdSendLine = (env = process.env) => `If we decline your ad or do not read it in time, we send the refund within ${SELLER_AD_TURNED_AWAY_DAYS} business days of that, to the card${sellerAdsUsdc(env) ? " or the wallet" : ""} that paid. ${SELLER_AD_SEND_EXCEPT}`;
/**
 * Why a payment is turned away when it arrives and owed back in full with a time named (`claim`, src/seller-ads.js): the terms' item
 * "When a payment is returned in full". The time counts from the refund's own `at`, the moment the payment was turned away. `region`,
 * `wallet` and `second_payment` are not here: the terms name no time for them.
 */
export const TURNED_AWAY_WHY = Object.freeze(["no_place", "country", "seller_running", "not_sold", "no_order", "amount"]);
const REFUND_DAYS = { declined: SELLER_AD_TURNED_AWAY_DAYS, not_read: SELLER_AD_TURNED_AWAY_DAYS, ended_by_us: REFUND_BUSINESS_DAYS, ...Object.fromEntries(TURNED_AWAY_WHY.map((w) => [w, REFUND_BUSINESS_DAYS])) };
/**
 * The moment that time ends for an owed refund (ISO), or null when the terms name none for it: an ad we ended,
 * declined or did not read has one, and so has a payment turned away for a reason in TURNED_AWAY_WHY. Counted from when it was owed, or from the close of a dispute that held it, in business days (src/business-days.js). The seller's
 * private page, our mails and the operator's list all read this one moment.
 */
export function refundSendBy(r) {
  const t = Date.parse(String(r?.from ?? r?.at ?? ""));
  if (!Object.hasOwn(REFUND_DAYS, r?.why ?? "") || !Number.isFinite(t)) return null;
  return new Date(addBusinessDays(t, REFUND_DAYS[r.why])).toISOString();
}
/** Why we declined an ad we read: the operator names one (src/seller-ads-routes.js), and the seller is told its sentence. */
export const SELLER_AD_DECLINE_REASONS = Object.freeze({
  kind: "It is for a kind of service our advertising terms do not accept.",
  words: "Its words do not meet our advertising terms.",
  service: "We could not confirm that the service does what the ad says.",
  business: "We could not confirm from public records that this is a business in the country given, or that the number given belongs to it.",
  other: "We may refuse any ad under our advertising terms, and we refused this one.",
});

const day = (t) => `${String(t).slice(0, 10)} ${String(t).slice(11, 16)} UTC`;
/** What a seller can do next, by why we declined: said with where to order, while ads are sold. */
const REORDER = Object.freeze({
  kind: "You can order an ad for another service of yours",
  words: "You can order again with other words",
  business: "You can order again with your business's name, country and number as the public register has them",
  service: "You can order again once the address does what the ad says",
  other: "You can order an ad again",
});
/** What the seller of an ad we turned away, or of one that ran, can order next, or null. The mail and the private page say the same. */
export const reorderSaid = (ad, why = ad?.reason) => (ad?.status === "ended" ? (["finished", "ended_by_us", "refunded_in_full"].includes(why) && ad.check?.listed !== true && sellerAdsForSale() ? (ad.free ? `Another ad is at the ordinary price, ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days` : "You can order another ad") : null) : ["declined", "not_read"].includes(why) && !ad.free && sellerAdsForSale() ? REORDER[why === "declined" ? ad.declined?.why : "other"] || REORDER.other : null);
/** Why we declined, with the ad's own words at fault and the sentence the reader added. The mail and the private page say the same. */
export const declineSaid = (d) => `${Object.hasOwn(SELLER_AD_DECLINE_REASONS, d?.why ?? "") ? SELLER_AD_DECLINE_REASONS[d.why] : SELLER_AD_DECLINE_REASONS.other}${d?.words ? ` The words at fault: "${d.words}".` : ""}${d?.note ? ` ${d.note}` : ""}`;
/** The kinds of service the advertising terms refuse: the terms, and the list the person who reads an ad works from. */
const REFUSED_KINDS = "gambling, betting or prediction markets; securities, tokens, token sales, yield products or investment advice; lending, debt relief or credit repair; money transmission, exchange or mixing services; weapons, drugs, tobacco or vaping products; adult content; health, medical or legal claims; political or issue ads; personal data about individuals; services that collect credentials; anything directed at children; anything unlawful where shown; tool platforms that sell tools like ours; or a service that resells data it has no right to resell";
/** What the person who reads an ad looks for, a line each: the operator's screen and our mail print the same ones. */
export const SELLER_AD_REVIEW_LIST = Object.freeze([
  `Kind: it is none of these: ${REFUSED_KINDS}.`,
  "Words: they say what the service does. No instructions to the reader, no comparison with others (best, fastest, cheaper than others), and no claim that we recommend or tested it.",
  "Truth: the words match what the address answers and says it does.",
  "Business: the name is a real business in the country given. If a tax or company number is given, look it up: it is valid and belongs to this business.",
  "Page for people, if one is given: it is about this service, and asks for no password or wallet key.",
]);
/** A moment as a person reads it and as our lists print it: "Tuesday, January 5, 2027 (2027-01-05 20:59 UTC)". */
export const dayWords = (t) => `${new Date(t).toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: "UTC" })} (${day(new Date(t).toISOString())})`;
/** What may be a problem in an ad's words, for the person who reads it: first on the operator's screen and in our mail. */
export const adNoteLines = (ad) => { const { notes, plainer } = adNotes({ legalName: String(ad?.legalName ?? ""), name: String(ad?.name ?? ""), text: String(ad?.text ?? "") }); return [...(unreadWords(ad) ? ["The text is not all in English, and our word check reads English alone. Translate it, and weigh it against the terms yourself."] : []), ...notes.map((n) => `${n.strong ? "Look closely. " : ""}${noteSaid(n)}`), ...(plainer ? [`Plainer words that say the same: "${plainer}"`] : [])]; };
/** The words a running ad would have, for the person who reads them, with the digest an approval names. */
export const nextWordsOf = (ad) => { const { page: _p, ...a } = ad, w = { ...a, name: ad.nextWords.name, text: ad.nextWords.text, ...(ad.nextWords.page ? { page: ad.nextWords.page } : {}) }; return { ad: w, of: adWordsDigest(w) }; };
/** Where an ad's business is and the number it gave, with where to look that up, for the person who reads the ad; null for one in the United States. */
export function adBusinessLine(ad) {
  if (!ad?.country || !adAbroad(ad.country)) return null;
  const rule = adTaxNumber(ad.country), where = adCountryName(ad.country), page = taxLookupPage(ad.country, ad.vatId), reg = ad.vatCheck?.outcome;
  const of = ad.vatId ? readTaxNumber(ad.country, ad.vatId)?.of : null, other = of ? ` It is a number of ${adCountryName(of)}, and the seller said that it is its own.` : "";
  const took = ad.numberRefusedByProcessor ? " The card processor did not take this number, so the payment does not carry it. Its shape may be wrong: look it up with care." : "";
  const says = reg === "match" ? " The EU register confirmed the number and the name." : reg === "name" ? ` The EU register says the number is valid${ad.vatCheck.name ? `, under the name: ${ad.vatCheck.name}` : ", and did not confirm the name"}.` : "";
  return `Business: in ${where}. ${ad.vatId ? `${rule?.label || "Tax number"}: ${ad.vatId}.${other}${says}${took}${page ? ` Look it up: ${page}` : " Look it up at the tax office there, or in the public company register."}`
    : ad.regNumber ? `It has no ${rule?.label || "tax number"} and gave this instead: ${ad.regNumber}. ${rule?.kind === "uk" ? `Look it up: ${TAX_LOOKUP_PAGES.UK_COMPANY}. A tax reference (UTR) is in no public register: look for other proof that it trades, on its site or by email.` : "Look for it in the public company register of that country."}`
      : "No tax number is asked for there. Look for the business in the public company register, or for its name and address on its own site."}${ad.country === "UA" ? " Decline it if it is in the Crimea, Sevastopol, Donetsk or Luhansk region: our checks see that only in a billing address or a connection that shows it." : ""}`;
}
/** The tick beside Approve while a number waits to be looked up: null when none does. `needed`: the ad can't start without it (approve, src/seller-ads.js). */
export const SELLER_AD_NUMBER_TICK = "I looked this number up and it belongs to this business.";
export function numberTick(ad) {
  const rule = adTaxNumber(ad?.country), needed = Boolean(rule && !rule.or);
  return ad?.vatVerifiedAt || !(ad?.vatId || ad?.regNumber || needed) ? null : { needed };
}
const numberSaid = (ad) => { const t = numberTick(ad); return !t ? ["", ""] : [', "numberChecked": true', ` "numberChecked" says this: "${SELLER_AD_NUMBER_TICK}" ${t.needed ? "Without it the ad cannot start." : "Leave it out if you did not: the ad starts, and its number stays unverified."}`]; };
/** What our checks of an ad found, a line each: the operator's screen and our mail print the same ones. */
export function adCheckLines(ad) {
  const c = ad?.check;
  if (!c) return ["No check is recorded."];
  const failed = new Set(c.failed || []), number = adBusinessLine(ad), on = (c.networks || []).map(chainNameOf).join(", ");
  const line = (k, good, bad) => (c.ok === true ? good : failed.has(k) ? bad : c.failed ? good : null);
  return [
    `${c.ok === true ? "Every check passed" : c.ok === false ? "A check failed" : "Not known"}${c.at ? `, ${day(c.at)}` : ""}.`,
    number,
    c.priceUsd != null ? `Price found at the address: $${c.priceUsd} a call${on ? ` on ${on}` : ""}.` : "Price found at the address: none.",
    c.describes ? `The address says it is: ${c.describes}` : null,
    c.routerNote ? `Our own router would not buy this: ${c.routerNote}. That alone is no reason to decline. Check that the seller has the right to sell it.` : null,
    line("endpoint", "Address: an unpaid call answered 402 with a price that a standard client can pay, and none of its payment addresses is on a list we screen against.", "Address: it failed the check."),
    ad.status === "draft" ? null : "Site: it published the record we gave.",
    ad.page ? (c.page === false ? "Page for people: it did not open, so people are sent elsewhere until it does." : "Page for people: it opened.") : null,
    c.kindNote ? `Kind: ${c.kindNote}. Read what the service does before you decide.` : null,
    failed.has("words") ? "Words: they failed our word check." : adNotes(ad).notes.length ? "Words: our word check has notes on them. They refuse nothing: you decide." : c.ok === true || c.failed ? "Words: our word check has no notes. It does not know every kind or claim the terms refuse." : null,
    c.listed ? "Sanctions: a name or a payment address matches a list we screen against." : line("screening", "Sanctions: no match for the names.", "Sanctions: the names could not be screened."),
  ].filter(Boolean);
}

export const AD_ENDED = "The ad behind this link has ended, so it no longer leads anywhere.";
/** What the link of an ad that ran and ended opens. */
export const sellerAdEndedPage = (baseUrl, { adShell }) => adShell(baseUrl, SPONSORED_POLICY_PATH, "This ad has ended - Agent402", "This ad on Agent402 has ended.", "This ad has ended", `
  <p>${AD_ENDED} We no longer check the service it was for.</p>
  <p><a href="/tools">Search for a tool</a>, or read <a href="${SPONSORED_POLICY_PATH}">how ads work here</a>.</p>`, { updated: null });

/** What a seller with an invitation agrees to, beside the terms and in a box of its own: kept with the order word for word, with its time (src/seller-ads.js). */
export const SELLER_AD_PUBLISH_TEXT = "I agree that Agent402 may publish this ad's results: how many times it was shown and its link opened, by day and by the place it was shown, its dates, and the name of my service. Payments to my address are not part of these results.";
/** Said of a free ad we declined or did not read in time, in its mail and on its private page. */
export const SELLER_AD_NEW_CODE = "Its invitation code is used, but this does not count as your one free ad. To try again, write to us and ask for a new code.";
/** How a seller ends that. */
export const SELLER_AD_PUBLISH_STOP = `You can ask us by email at any time to stop publishing them, and we stop from then on: ${HELP}.`;
/** How a free week works, as the order page and the offer at /api/seller-ads say it. */
export const SELLER_AD_FREE_LINE = `With an invitation code from us, one ad runs ${SELLER_AD_DAYS} days free: no card, nothing to pay, and nothing renews. The same checks apply, and we read the ad before it starts. One free ad per business and per site. A code works once. If we decline the ad or do not read it in time, that does not count as your free ad, and you can ask us for a new code.`;

/** The guide to buying an ad (src/ad-guide.js), served while one is sold. */
export const AD_GUIDE_PATH = "/guides/advertise-your-x402-api";
/** The countries an ad is not sold to and why, a sentence each: the order page and /api/seller-ads. */
export const SELLER_AD_CLOSED_LINES = Object.freeze([
  `Tax: ${namesOf(Object.keys(AD_TAX_CLOSED))}. The tax rules there, as we read them, would make us register for tax there from our first sale.`,
  `Still checking the tax rules: ${namesOf(AD_TAX_UNSETTLED)}.`,
  `Sanctions: ${AD_OTHER_CLOSED.embargo.map(adCountryName).join(", ")}, and the Crimea, Sevastopol, Donetsk and Luhansk regions of Ukraine.`,
  `Our card processor: ${namesOf(AD_OTHER_CLOSED.processor)}. It does not allow sales there.`,
  `Our choice: ${namesOf(AD_OTHER_CLOSED.choice)}. US sanctions cover many people and businesses there.`,
]);
/** The one sentence that tells a seller the ad exists: what it is, its price, who may buy it, and that the free listing does not depend on it. */
const sellerAdOptional = (service) => `Optional: one labeled ad for ${service} on Agent402 is ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, for ${AD_BUYERS}. Your free listing and its ranking are the same without it`;
/** The line a successful registration carries (/api/index/register and the form), or null. */
export const sellerAdRegisteredLine = (baseUrl, env = process.env) => (sellerAdsForSale(env) ? `${sellerAdOptional("this service")}: ${baseUrl}${SELLER_ADS_PATH}` : null);
/** The same sentence for a seller reading another page, as text with the order page's address (/llms-full.txt), or "" while no ad place
 *  is for sale. `short` is its brief in /llms.txt, which has a byte bound (scripts/test-front-door.js). */
export const sellerAdMentionText = (baseUrl = "", env = process.env, { short = false } = {}) => (!sellerAdPlaceForSale(env) ? ""
  : short ? `Optional labeled ad: ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, businesses only; free listing and ranking the same without it: ${SELLER_ADS_PATH}`
    : `${sellerAdOptional("your own paid service")}: ${baseUrl}${SELLER_ADS_PATH}`);
/**
 * The same sentence as a paragraph with its links, or "" while no ad place is
 * for sale. `className`, `style` and `linkStyle` are the page's own.
 * `rules` adds where the terms say what an ad may not be for: a page about one
 * seller says that much and never whether that seller would be accepted.
 */
export function sellerAdMention({ className = "", style = "", linkStyle = "", rules = false, env = process.env } = {}) {
  if (!sellerAdPlaceForSale(env)) return "";
  const a = (href, text) => `<a href="${href}"${linkStyle ? ` style="${linkStyle}"` : ""}>${text}</a>`;
  return `<p data-seller-ad-mention${className ? ` class="${className}"` : ""}${style ? ` style="${style}"` : ""}>${sellerAdOptional("your own paid service")}. ${a(SELLER_ADS_PATH, "How ads work")}.${rules ? ` Some kinds of service are not accepted: ${a(`${ADVERTISING_TERMS_PATH}#outside-services`, "what the advertising terms refuse")}.` : ""}</p>`;
}

/**
 * Whether an ad can be bought today, and where its price is shown: one line,
 * said wherever ads are described (/sell, /sponsored, /advertising-terms).
 * It reads the switch the order page itself is served by (sellerAdsForSale),
 * so it turns with the sale; it states no price. "" while no surface
 * describes ads. `data-ads-sale` is "open" or "closed" for seller ads, and
 * "email" when only sponsored listings are described. With the switch off a
 * page that says nothing of seller ads keeps saying nothing; the advertising
 * terms, served while a record of an ad is held, pass `records`. `lead` is
 * the bold opening: the dated texts (/sponsored, the terms) keep the default.
 */
export function adsSaleLine(env = process.env, { records = false, lead = "Buying an ad today." } = {}) {
  const sale = sellerAdsForSale(env);
  const sellerAds = sale || (records ? sellerAdTextsServed(env) : sellerAdsShown(env));
  const sponsored = sponsoredListingsEnabled(env);
  if (!sellerAds && !sponsored) return "";
  const parts = [];
  if (sale) parts.push(`An ad for your own service can be bought today: the order page at <a href="${SELLER_ADS_PATH}">${SELLER_ADS_PATH}</a> shows the price before you pay.`);
  else if (sellerAds) parts.push(`An ad for your own service cannot be bought today: orders are closed. When they open, the order page at ${SELLER_ADS_PATH} shows the price before anything is paid, and <a href="/sell">/sell</a> links to it.`);
  if (sponsored) parts.push(`A sponsored listing for a tool sold through Agent402 is not bought on a page: it is arranged by email at <a href="mailto:${HELP}">${HELP}</a>, and its price is on the order you accept before you pay.`);
  return `<p data-ads-sale="${sale ? "open" : sellerAds ? "closed" : "email"}"><b>${lead}</b> ${parts.join(" ")}</p>`;
}

/** The /sell section, or "" while none is sold. `h2` is the page's heading builder. */
export function sellerAdsSellSection(h2, env = process.env) {
  if (!sellerAdsForSale(env)) return "";
  return `
<section id="advertise" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  ${h2("Advertise your service", 0)}
  <p data-seller-ads class="ml-measure" style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:var(--sp-2) 0 var(--sp-4h);">Place one labeled ad for your own paid service on Agent402, after the results of tool searches that match it, on our homepage and on our marketplace pages: ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, ${sellerAdPayPhrase(env)}, for ${AD_BUYERS}. An ad never changes results, their order or what our router buys, and we promise no number of showings, clicks or sales.</p>
  <div style="display:flex;flex-wrap:wrap;gap:var(--sp-3);"><a class="btn btn-secondary" href="${SELLER_ADS_PATH}">Place an ad →</a><a class="btn btn-secondary" href="${AD_GUIDE_PATH}">How to place an ad</a><a class="btn btn-secondary" href="${ADVERTISING_TERMS_PATH}#outside-services">Advertising terms</a></div>
</section>
`;
}

/** /sponsored's list of every ad running now (`running`: { css, cards, free }, src/market-ad.js; `free`: one of them was given its place), or the word that none runs. */
export function sellerAdsRunningSection(running, env = process.env) {
  if (!sellerAdsShown(env)) return "";
  if (running) return `<h2 id="running-now">Running now</h2>
<p>Every ad for another seller's service running on Agent402 now. Each one is a business ${running.free ? "showing its own service, which paid us or was given the place free. The label says which" : "that paid us to show its own service"}.</p>
${running.cards}
<h2>How ads work</h2>`;
  return `<h2 id="running-now">Running now</h2>
<p>No ad for another seller's service runs now.${sellerAdPlaceForSale(env) ? ` A place is open: <a href="${SELLER_ADS_PATH}">place an ad</a>.` : ""}</p>
<h2>How ads work</h2>`;
}

/** The /sponsored page's section on seller ads. */
export function sellerAdsPolicySection(env = process.env) {
  if (!sellerAdsShown(env)) return "";
  return `<h2 id="outside-services">Ads for other sellers' services</h2>
<p>A seller can pay us to show one ad for its own service. We check that the seller controls the site named in the ad and that the address in it answered an unpaid call with its price. We do not sell, run or endorse the service, and we do not check its answers. If you buy from it, you pay the seller directly, on its terms. The seller's own words are marked <code>sellerProvided</code>: read them as its claims, not ours.</p>
<p>The link in the ad passes through our site, which adds one to a count (up to a few an hour from one network address, which we do not store) and sends you on: to the seller's page for people if it gave one, else to our page about the seller if we have one, else to the address itself. While that page does not open, people are sent as if there were none. A program is sent to the address. The seller sees how many times its ad was shown and its link opened, per day and by the place it was shown, and whether browsers, known robots or other programs opened the link. It never sees who.</p>
${sellerAdFreeTextsServed(env) ? `<p>By invitation, we give some sellers one ad free for ${SELLER_AD_DAYS} days. In return they agree that we may publish that ad's results, until they ask us to stop. A free ad is labeled Ad, passes the same checks and changes no result, and its text says that we gave the place free.</p>
` : ""}`;
}

// The /privacy item's part on USDC: what decides whether it is offered, and what is read of the wallet that paid.
const PRIVACY_USDC = " When you open the checkout, we read the country and US state your connection comes from to decide whether to offer USDC, and we keep the country, or the US state, with an order that was offered it, unless you pay by card. If you pay in USDC, we keep the network and the token you paid with. We note it if the billing address of a payment is in New York, which also decides whether we offer USDC on your next order. We read the address of the wallet that paid from the card processor to check it against sanctions lists and our own blocked addresses, and to show the person here who approves a refund where it goes. We do not keep that address with your ad.";
const PRIVACY_FREE = `  <li><b>Free ads by invitation:</b> For a free ad, we also keep which invitation it used, when you agreed that we may publish its results, and the words you agreed to. If you ask us to stop publishing them, we keep when we recorded that. You pay nothing, so for that ad we keep no billing address and no payment reference. We may publish how many times the ad was shown and its link opened, by day and by the place it was shown, its dates and the name of your service. You can ask us by email at any time to stop, and we stop from then on. We do not publish your email, or anything about the people and agents who saw the ad. Payments to your address are not part of the results; our public seller boards may show them, with or without an ad. Once a free ad is placed, we delete our copy of your email ${SELLER_AD_EMAIL_KEEP_DAYS} days after it ends, and the rest ${YEARS} years after it ends, as our record of the ad and of what you agreed to.</li>\n`;
/** Whether a country whose businesses order with a VAT number is sold to (none when a list handed in is the United States alone). */
export const vatAreaSold = (countries = SELLER_AD_COUNTRIES) => countries.some((c) => c !== "US");
/** Whether an order's VAT number may go to the EU's VAT register: a VAT-area country is sold to and the register is switched on (src/eu-vat-register.js). */
export const vatRegisterAsked = (env = process.env, countries = SELLER_AD_COUNTRIES) => vatAreaSold(countries) && euVatRegisterOn(env);
/** The /privacy item, or "". Its VAT wording is printed only while a VAT-area country is sold to, and the register's only while the register is asked. */
export function sellerAdsPrivacyItem(env = process.env, { countries = SELLER_AD_COUNTRIES } = {}) {
  if (!sellerAdTextsServed(env)) return "";
  const vat = vatAreaSold(countries), reg = vatRegisterAsked(env, countries);
  return `  <li><b>Sellers who advertise their own service:</b> For an ad you order, we keep your business's legal name${vat ? ", its country and, where we ask for one, its tax or registration number" : " and country"}, your email, the site and address you advertise, your page for people if you give one, the ad's words, with those you propose and those it had before a change, when you accepted the terms, the record that proved you control the site, the results of our checks (a sanctions name check among them${reg ? ", and what the EU's VAT register answered" : ""}), the payment addresses your endpoint names and how many payments our public seller boards counted at them, the billing country and postal code of the card, and the payment and refund references.${sellerAdUsdcTextsServed(env) ? PRIVACY_USDC : ""} If a name or payment address matches a sanctions list, we also keep that match in our sanctions records for at least ${SANCTIONS_RETENTION_MIN_YEARS} years. While an unpaid checkout holds an ad place, we also keep a keyed one-way digest of the IP address that opened it, never the address, so that one address cannot hold them all. ${PRIVACY_PAY_TRY} An order you do not pay for is deleted within ${SELLER_AD_DRAFT_KEEP_DAYS + 1} days. We delete our copy of your email ${SELLER_AD_EMAIL_KEEP_DAYS} days after your ad ends or, if a refund for it is still open then, once the refund is sent and we have emailed you about it. We delete the rest ${YEARS} years after the ad ends: those are tax and accounting records. ${reg ? "We send an EU business's VAT number and legal name to the European Commission's VAT register (VIES) to check them. " : ""}The card processor keeps the email with your payment, and the card data.${vat ? " For a business outside the United States, we also send the card processor the legal name and any tax number, so that its record of the payment shows a business buyer." : ""} We email you one report with the ad's counts when it has run its full time. We count how many times an ad was shown and its link opened, per day and by the place it was shown, and whether a browser, a known robot or another program opened the link, which we read from the name the program gives itself and do not keep. The same name decides whether the link leads to a page for people or to the address. We give the seller those numbers only, with the payment counts above: never a search, the wallet address of a payer, an IP address or anything else about the people and agents who saw it. The ad itself shows your business name, site, address and words.</li>\n${sellerAdFreeTextsServed(env) ? PRIVACY_FREE : ""}`;
}

const USDC_TERMS = `  <li><b>Paying in USDC.</b> ${SELLER_AD_USDC_WHERE} You can always pay by card instead. You may not pay in USDC if your business is based in New York or in one of the countries just named. A person here also checks this when reading your ad, and an ad paid in USDC never starts before that. If your payment names a billing country other than the one you gave, the ad does not run. Where these terms say a payment is refunded to the card, a payment made in USDC is refunded in USDC to the wallet that paid, and the same times apply to sending it. No such refund is sent automatically: a person here approves each one first, and checks that wallet against the sanctions lists. The same rules apply if the payment page lets you pay in another US dollar stablecoin.</li>
`;
const FREE_TERMS = `  <li><b>A free week by invitation.</b> We may give you an invitation code. An order placed with it is for one ad for ${SELLER_AD_DAYS} days, and you pay nothing for it. Nothing renews. The checks and rules in these terms are the same, and we read the ad before it starts. The code must still be valid when your order passes our checks. That is when your ad is placed. If we have not read it within ${SELLER_AD_REVIEW_MAX_DAYS} days of that, it does not run. A business gets one free ad, and so does a site. An ad that we decline or do not read in time does not count as that free ad. A code works only once in every case, so another try needs a new code from us, and we do not have to give one. Your free ad is labeled Ad, and says that we gave you the place free, not that you paid. As nothing is paid, nothing is refunded or owed to you for a free ad, however it ends. In return, you agree in a separate box on the order that we may publish the ad's results: how many times it was shown and its link opened, by day and by the place it was shown, its dates and the name of your service. Payments to your address are not part of these results. Our public seller boards may show payments to any address, with or without an ad. When we publish the results, we say that the ad was free. You can ask us by email at any time to stop publishing the results, and we stop from then on. The ad still runs its days.</li>
`;
/** The advertising terms for an outside service. `both`: printed after the sponsored listing terms. */
export function sellerAdTerms(baseUrl, env = process.env, { both = false } = {}) {
  if (!sellerAdTextsServed(env)) return "";
  const readFirst = sellerAdsReadFirst(env), usdc = sellerAdUsdcTextsServed(env), free = sellerAdFreeTextsServed(env);
  return `
${both ? `<h2 id="outside-services">Ads for your own service</h2>
<p>The terms above are for a tool sold through Agent402. The terms below apply instead when you buy an ad for a service you sell yourself.</p>` : `<h2 id="outside-services">Ads for your own service</h2>`}
<p>These terms apply when a business ("you") buys an ad for its own service${free ? ", or places one with an invitation code," : ""} from Havok Holdings LLC ("Agent402", "we"). They add to the <a href="/terms">Agent402 Terms of Service</a>; where the two differ on an ad, these terms govern.</p>
<ol>
  <li><b>What you buy.</b> One ad for one paid address of your service, for ${SELLER_AD_DAYS} days from the moment ${readFirst ? "the ad starts" : "your payment is confirmed"}, for ${SELLER_AD_PRICE}. We may show it after the results of a tool search on Agent402 that matches its words, in a separate place labeled Ad, at most one ad in an answer. We may also show it on our homepage and on our marketplace pages: the seller index, the tool directory and the pages for each chain, in its own box labeled Ad, apart from the listings, at most one ad on a page. On a marketplace page it is matched to the page's search or category. On the page of a chain it shows only if your address takes payment on that chain. On the homepage, and on a marketplace page with no search, category or chain, running ads take turns. While it runs it is also in the list of running ads on our page about ads. It is not shown on a page about one named seller. It shares its turns with other ads. It is not shown when our search has no good result, or to a caller that turned ads off. The ad's link takes a person to your page for people if you give one, else to our page about your site if we have one, else to your address. It takes a program to your address.</li>
  <li><b>What you do not buy.</b> An ad does not change search results or their order, your listing, your reputation or reliability readings, or what our router buys. We do not promise any number of showings, clicks, calls or sales.</li>
  <li><b>Who may advertise.</b> Businesses only, acting in the course of their trade. Your business can be based anywhere except the countries and regions the order page names as not open. In some countries we need your business's tax number, and the order asks for it. In the European Union and the United Kingdom, a business without a VAT number can give another registration number instead. The country and the numbers you give must be true and belong to your business. We may ask you to show that it is a business based in the country you gave, and decline the ad if you do not. Names are given in Latin letters. You must be 18 or older and authorized to bind the business. You must control the site you advertise, and show it by publishing a record we give you. The address you advertise must answer an unpaid call with a 402 that names its price and that a standard x402 client can pay. You may also give one page for people. It must be about the service and on the same domain; on another host name than your address, it must publish the same record. While your page does not open, people are sent as if you gave none. One ad runs per seller at a time, and a limited number run at once.</li>
  <li><b>What we refuse.</b> We may refuse any ad. We do not accept ads for: ${REFUSED_KINDS}. An ad's words should say what the service does. We may refuse words that give instructions to the reader, compare the service with others, or claim that we recommend or tested it.</li>
  <li><b>Your claims are yours.</b> You answer for your service, your name, your words and every claim in them. They must be true, and yours to use. We check only what item 3 says and our screens; passing them is not our approval of your service.</li>
  <li><b>No endorsement.</b> Every ad is labeled Ad and names your site as the one that paid${free ? ", or says that we gave the place free" : ""}. You may not present it anywhere as our recommendation, ranking, review or partnership.</li>
  <li><b>Payment and tax.</b> You pay ${SELLER_AD_PRICE} once, by card${usdc ? ", or in USDC where the checkout offers it" : ""}, before the ad starts. Nothing renews. You are asked to pay only after every check has passed and a place is free.${readFirst ? " Those checks do not judge your words: a person does that after you pay, and may decline the ad." : ""} Any US sales tax we must collect is included in the price. For a business outside the United States: ${AD_TAX_ABROAD.charAt(0).toLowerCase()}${AD_TAX_ABROAD.slice(1)} ${AD_TAX_JAPAN} You are responsible for any other tax on your purchase.</li>
${readFirst ? `  <li><b>When your ad starts.</b> We read your ad before it starts, ${READ_FIRST} of your payment. Until then it is not shown, it keeps its place, and its ${SELLER_AD_DAYS} days have not begun: they count from the moment it starts, and we write to you then. You can propose new words or a new page for people while your ad runs. The ad keeps its old words until we have read and approved the new ones. If we decline it, or have not read it within ${SELLER_AD_REVIEW_MAX_DAYS} days of your payment, it does not run and we owe you the whole payment. A person here approves the refund, and we send it to the card within ${SELLER_AD_TURNED_AWAY_DAYS} business days of declining the ad, or of the end of those ${SELLER_AD_REVIEW_MAX_DAYS} days; your bank may take longer to show it. ${BUSINESS_DAYS_LINE} ${SELLER_AD_SEND_EXCEPT} A refund it refuses is still owed to you. If your payment is disputed before the ad starts, the ad waits and that time stops until the dispute is decided; if the bank returns your payment, the ad does not run. If one of our screens matches your ad before it starts, it does not start and the ${SELLER_AD_REVIEW_MAX_DAYS} days do not apply while a person checks the match: we write to you, and when the check is done we refund the whole payment to the card, once a person here has approved the refund, unless the law requires us to hold it.</li>
` : ""}${usdc ? USDC_TERMS : ""}${free ? FREE_TERMS : ""}  <li><b>When a payment is returned in full.</b> If no place is free when your payment reaches us, if your card is billed outside the country you gave, or if the ad cannot start for another reason on our side, it does not run and we owe you the whole payment. A person here approves the refund, and we send it to the card within ${REFUND_BUSINESS_DAYS} business days of turning the payment away; your bank may take longer to show it. ${SELLER_AD_SEND_EXCEPT} That time also does not cover a payment from a country, region or wallet we cannot take. The law may require us to hold a payment connected with a sanctioned country or person instead of returning it.</li>
  <li><b>If we pause or end an ad.</b> While we pause an ad its time stops. A pause lasts at most ${SELLER_AD_PAUSE_MAX_DAYS} days: after that the ad ends. A pause for a disputed payment lasts until the dispute is decided; if the bank returns your payment, the ad ends. If we end your ad for a reason that is not your breach of these terms, we refund the unused days to the card, in proportion to the ${SELLER_AD_DAYS} days, with the day in progress counted as unused. A person here approves that refund before it is sent, and we send it within ${REFUND_BUSINESS_DAYS} business days; your bank may take longer to show it.${readFirst ? "" : ` ${BUSINESS_DAYS_LINE}`} ${SELLER_AD_SEND_EXCEPT} A refund it refuses is still owed to you.</li>
  <li><b>When nothing is refunded.</b> If we end your ad because you broke these terms, or you ask us to end it early, the price is not refunded. We check your address again each day. While it fails that check the ad is not shown and its time still runs.</li>
  <li><b>Sanctions and compliance.</b> You state that neither you nor any owner, director or controller of your business is on a U.S. sanctions list or located in a sanctioned country or region, and that you follow anti-bribery and anti-money laundering laws. We screen the names and payment addresses you give before you pay${readFirst ? ", each day while the ad waits to be read" : ""} and each day while the ad runs.</li>
  <li><b>Fair use.</b> You will not open your own ad's link to raise its count, or arrange for others to, or try to change our search results or readings in any way.</li>
  <li><b>What you see.</b> Your private page shows how many times the ad was shown and its link opened, per day and by the place it was shown, and whether browsers, known robots or other programs opened the link. On the search page, the homepage and the marketplace pages, shown means we sent the page to a browser with the ad on it; we can't tell whether it was scrolled into view. We count opens from the list of running ads, but not showings there. When the ad has run its full time we email you these counts once. Where our public seller boards cover the address your endpoint names, we also show how many payments it received in about the 7 days the ad ran and the 7 days before. Those payments are from anyone and are not proof that the ad caused them. An agent can also call your address straight from the ad; we cannot see those calls. We never give you searches, wallet addresses, IP addresses or anything else about who saw your ad.</li>
  <li><b>Indemnity and liability.</b> You will defend and indemnify us against claims arising from your service, your name, your words or your breach of these terms. Our total liability for an ad is limited to what you paid for it or one U.S. dollar, whichever is greater. The liability and dispute sections of the Agent402 Terms of Service apply.</li>
  <li><b>Changes.</b> We may change these terms for future ads. An ad already ${free ? "placed runs under the terms in force when you paid, or, for a free ad, when you ordered" : "paid for runs under the terms in force when you paid"}.</li>
  <li><b>Contact.</b> To end an ad or ask about one, write to <a href="mailto:${HELP}">${HELP}</a> from the email on the order.</li>
</ol>`;
}

/** The items of these terms that say when a payment for an ad goes back, word for word: /refunds prints them. */
export function sellerAdRefundItems(baseUrl, env = process.env) {
  const all = [...sellerAdTerms(baseUrl, env).matchAll(/<li>(<b>([^<]*?)\.<\/b>[\s\S]*?)<\/li>/g)];
  return ["When your ad starts", "When a payment is returned in full", "If we pause or end an ad", "When nothing is refunded", "Paying in USDC"].flatMap((t) => all.filter((m) => m[2] === t).map((m) => m[1]));
}
/**
 * What an ad's counts say (`n`: createAdCounts().read, src/seller-ads.js), a sentence a line: the private page and the
 * mail of its end print the same ones. A share counted with no word of where or by what is said as such, never spread over the others.
 */
export function adCountLines(n) {
  const t = (k) => k.toLocaleString("en-US");
  const parts = (split, names, unknown) => [...Object.entries(names).filter(([k]) => k !== "board" || split[k]).map(([k, label]) => `${label} ${t(split[k])}`), ...(split.unknown ? [`${unknown} ${t(split.unknown)}`] : [])].join(", ");
  const places = { search: "search page (for people)", home: "homepage (for people)", market: "marketplace pages (for people)", board: "request board (for people)", api: "API (for agents)", mcp: "MCP connector (for agents)" };
  const fromList = n.openedFrom?.list || 0;
  const rate = openRateOf(n), best = bestDayOf(n.days);
  return [
    `Shown: ${t(n.shown)}. Opened: ${t(n.opened)}.${n.shared === false ? " These counts may be incomplete right now." : ""}`,
    rate === null ? `Open rate: not enough showings yet. We give it from ${OPEN_RATE_MIN_SHOWN} showings.`
      : `Open rate: ${rate}%. That is opened divided by shown.${rate > 100 ? " It is above 100% because one link can be opened more than once." : " One link can be opened more than once."}${fromList ? " Opens from the list of running ads are left out of it." : ""}`,
    ...(n.shown ? [`Shown on: ${parts(n.shownOn, places, "place not recorded")}.`] : []),
    ...(n.shownOn?.search || n.shownOn?.home || n.shownOn?.market ? ["On the search page, the homepage and the marketplace pages, shown means we sent the page to a browser with the ad on it. We can't tell whether the ad was scrolled into view."] : []),
    "The list of running ads at /sponsored always has your ad while it runs. We count opens from it, but not showings.",
    ...(n.opened ? [`Opened from: ${parts(n.openedFrom, { ...places, list: "list of running ads at /sponsored" }, "place not recorded")}.`, `Opened by: ${parts(n.openedBy, { browser: "browsers", robot: "known robots and AI agents", program: "other programs" }, "not recorded")}.`, "One address adds at most a few opens an hour."] : []),
    ...(best ? [`Best day: ${best.day} (UTC), shown ${t(best.shown)}, opened ${t(best.opened)}.`] : []),
  ];
}

/** The payments at the advertised address, a sentence a line (`rows`: src/seller-ads.js paymentsOf), or none when the endpoint names no network we know. */
export function adPaymentLines(rows) {
  if (!rows?.length) return [];
  const known = rows.filter((r) => r.available), not = rows.filter((r) => !r.available).map((r) => r.name), n = (k) => k.toLocaleString("en-US");
  return [
    "These are USDC payments to the address your endpoint names, from anyone. They are not proof that the ad caused them.",
    ...known.map((r) => `${r.name}: ${n(r.during.payments)} payment${r.during.payments === 1 ? "" : "s"} in the 7 days closest to your ad's run (to ${day(r.during.to)}), and ${n(r.before.payments)} in the 7 days before it (to ${day(r.before.to)}).${r.countedUpToUsd ? ` Transfers above $${r.countedUpToUsd.toFixed(2)} are not counted, unless they match a price you list.` : ""}`),
    ...(known.length ? ["We count public payments twice a day, so each period can be off the ad's own dates by up to a day."] : []),
    ...(not.length ? [`${not.join(", ")}: not available. We hold no full count for that address in both periods.`] : []),
  ];
}

const PAGE_CSS = `
.sa-form{display:grid;gap:var(--sp-4);margin:0 0 var(--sp-6)}
.sa-form label{display:block;font-size:var(--fs-sm);font-weight:600;color:var(--ink);margin:0 0 var(--sp-1)}
.sa-form input,.sa-form select,.sa-form textarea{width:100%;box-sizing:border-box;font-family:var(--font-body);font-size:var(--fs-md);padding:var(--sp-3);border:1px solid var(--control);border-radius:var(--radius);background:var(--card);color:var(--ink)}
.sa-form .sa-agree{display:grid;grid-template-columns:auto 1fr;gap:var(--sp-3);align-items:start;font-weight:400;line-height:1.55;color:var(--muted)}
.sa-form .sa-agree input{width:auto;margin-top:var(--sp-1)}
.sl-body #sa-draft>.sa-row{margin-top:var(--sp-4)}
.sl-body p.sa-hint{font-size:var(--fs-sm);line-height:1.5;color:var(--muted);margin:var(--sp-1) 0 0}
.sl-body .sa-out{font-size:var(--fs-md);line-height:1.6;color:var(--ink)}
.sl-body p.sa-err{font-size:var(--fs-sm);line-height:1.5;font-weight:600;color:var(--bad);margin:var(--sp-1) 0 0}
.sa-form [aria-invalid="true"]{border-color:var(--bad);box-shadow:0 0 0 1px var(--bad)}
.sa-form .sa-agree [aria-invalid="true"]{outline:2px solid var(--bad);outline-offset:2px}
#sa-order,.sa-form input,.sa-form textarea,.sa-form select{scroll-margin-top:calc(var(--sp-8)*2)}
.sa-copy{margin:0 0 var(--sp-4)}
.sa-out code{overflow-wrap:anywhere}
.sa-row{display:flex;flex-wrap:wrap;gap:var(--sp-3);align-items:center}
[hidden]{display:none!important}
`;
/** One country of the order form, with what its business is asked for: `data-n` the number's name, `data-x` its shape, `data-or` what serves for want of one. */
const countryOption = (c) => { const r = adTaxNumber(c), d = (k, v) => (v ? ` data-${k}="${escapeHtml(v)}"` : ""); return `<option value="${c}"${adAbroad(c) ? " data-abroad" : ""}${r ? `${d("n", r.label)}${d("x", r.example)}${d("or", r.or)}` : ""}>${escapeHtml(adCountryName(c))}</option>`; };
const NUMBER_CHECKED = (env, countries) => (sellerAdsReadFirst(env) ? `${vatRegisterAsked(env, countries) ? "We look an EU number up in the European Commission's VAT register, and a" : "A"} person checks it when reading your ad.` : vatRegisterAsked(env, countries) ? "We check it before you can pay: an EU number in the European Commission's VAT register, and by a person where that can't confirm it." : "A person checks it before you can pay.");
/** Where an error of one field is said: under it, empty until there is one (assets/js/seller-ads.js). */
const errAt = (id) => `<p class="sa-err" id="sa-${id}-err" hidden></p>`;
/** How a seller ends its own ad early, and what that costs (the terms' "When nothing is refunded" and "Contact"): the order page, the private page, the offer. */
export const SELLER_AD_END_EARLY = `To end your ad early, write to ${HELP} from the email on the order. If you ask us to end it early, the price is not refunded.`;
/** What a buyer gets on paper: our receipt, and nothing that is called an invoice. */
export const SELLER_AD_RECEIPT_LINE = "Our receipt comes by email. It names your business, the price, the date and the ad. We send no separate invoice.";
/** The order page, or null while none is sold. `adShell` and `jsSrc` come from the caller (src/seller-ads-routes.js). */
/** `termsUrl`: another operator's own terms (OPERATOR_TERMS_URL), which the buyer accepts there; empty on the hosted service. */
export function sellerAdsOrderPage(baseUrl, { adShell, jsSrc, countries, max, audience = {}, env = process.env, termsUrl = "" }) {
  if (!sellerAdsForSale(env)) return null;
  const field = (id, label, input, hint = "") => `  <div><label for="sa-${id}">${label}</label>${input}${errAt(id)}${hint ? `<p class="sa-hint" id="sa-${id}-hint">${hint}</p>` : ""}</div>`;
  const described = (id) => ` aria-describedby="sa-${id}-hint"`;
  return adShell(baseUrl, SELLER_ADS_PATH, "Advertise your service - Agent402", `One labeled ad for your own paid service on Agent402: ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, ${sellerAdPayPhrase(env)}.`, "Advertise your service on Agent402", `
<p>One labeled ad for a paid service you run: ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, ${sellerAdPayPhrase(env)}. Nothing renews. Step by step: <a href="${AD_GUIDE_PATH}">how to place an ad</a>.</p>
<p><a href="#sa-order">Go to the order form</a></p>
<ul>
  <li><b>Where it shows.</b> After the results of a tool search on our API, our search page and our MCP connector, labeled Ad. It may also show on our homepage and our marketplace pages, in its own box apart from the listings. An answer or one of those pages carries one ad at most, and ads take turns. <a href="${SPONSORED_POLICY_PATH}">About ads</a> lists every ad while it runs.</li>
  <li><b>When it shows.</b> In a search, only when the search matches the words of your ad and our own search has a good result for it. On a marketplace page, when the page's search or category matches those words. A directory search that lists no service shows no ad. On the page of a chain, only when your endpoint takes payment on that chain: naming the chain in your ad does nothing there. The homepage, and a marketplace page with no search, category or chain, shows running ads in turn. Callers can turn ads off.</li>
  <li><b>What it never does.</b> It changes no result, no ranking and nothing our router buys. We promise no number of showings, clicks or sales.</li>
${sellerAdsReadFirst(env) ? `  <li><b>When it starts.</b> After you pay, we read the ad before it starts, ${READ_FIRST}. Its ${SELLER_AD_DAYS} days count from the moment it starts. If we decline it, or have not read it within ${SELLER_AD_REVIEW_MAX_DAYS} days, your whole payment is refunded. ${SELLER_AD_SCREEN_WAIT} ${SELLER_AD_REFUND_LINE} ${sellerAdSendLine(env)}</li>
` : ""}${sellerAdsUsdc(env) ? `  <li><b>Paying in USDC.</b> ${SELLER_AD_USDC_WHERE} ${SELLER_AD_USDC_REFUND_LINE}</li>
` : ""}  <li><b>Your receipt.</b> ${SELLER_AD_RECEIPT_LINE}</li>
  <li><b>Ending it early.</b> ${endEarlyHtml()}</li>
  <li><b>Places.</b> At most ${max} run at once. <span id="sa-board">Your private page says whether one is free before you pay.</span></li>
</ul>
${audienceSection(audience)}<h2 id="sa-order">Order</h2>
<p>You pay last. First you show that you control the site, and we check that your endpoint answers with a price, ${sellerAdsReadFirst(env) ? "screen the names, and make sure a place is free. We also tell you which words of your ad may be a problem. They never stop an order: a person reads every ad and decides." : "screen the names and the words, and make sure a place is free."}</p>
<form class="sa-form" id="sa-form" novalidate>
${field("url", "Your paid endpoint", `<input id="sa-url" name="url" type="url" maxlength="200" placeholder="https://api.example.com/v1/quote" autocomplete="off" required${described("url")}>`, "The https address an agent calls. An unpaid call must answer 402 with the price.")}
${field("page", "Your page for people (optional)", `<input id="sa-page" name="page" type="url" maxlength="200" placeholder="https://www.example.com/quotes" autocomplete="off"${described("page")}>`, "People who open your ad go here, and agents go to your endpoint. It must be on the same domain. Without one, people go to our page about your site if you are listed here, else to your endpoint, which shows them a payment request.")}
${field("method", "How it is called", `<select id="sa-method" name="method"><option>POST</option><option>GET</option></select>`)}
${field("name", "Name of the service", `<input id="sa-name" name="name" maxlength="60" autocomplete="off" required${described("name")}>`, "In Latin letters.")}
${field("text", "What it does", `<textarea id="sa-text" name="text" rows="3" minlength="20" maxlength="160" required${described("text")}></textarea>`, `20 to 160 characters${sellerAdsReadFirst(env) ? ". Plain statements in Latin letters work best:" : ", in Latin letters. Plain statements,"} no web address, no instructions to the reader, no comparison with others (such as best, or faster than). Searches are matched on these words. You see the ad as it will look, and can change its words, before you pay.`)}
${field("legalName", "Registered name of your business", `<input id="sa-legalName" name="legalName" maxlength="120" autocomplete="organization" required${described("legalName")}>`, `In Latin letters. It appears in the ad as who paid${sellerAdsFreeWeeks(env) ? ", or, for a free ad, as the business it is for" : ""}.`)}
${field("country", "Country of your business", `<select id="sa-country" name="country" autocomplete="country"${described("country")}>${countries.map(countryOption).join("")}</select>`, `For businesses only. A card must be billed in this country. <a href="#sa-closed">Countries we don't sell ads to</a>.`)}
${countries.length > 1 ? `  <div id="sa-vat-row" hidden><label for="sa-vatId" id="sa-vatId-label">VAT number</label><input id="sa-vatId" name="taxNumber" maxlength="30" autocomplete="off"${described("vatId")}>${errAt("vatId")}<p class="sa-hint" id="sa-vatId-hint"><span id="sa-vatId-shape"></span>${NUMBER_CHECKED(env, countries)}</p>
  <label class="sa-agree" id="sa-other-row" hidden><input id="sa-other" type="checkbox"><span>This number is my business's own, from another country</span></label>
  <p class="sa-hint" id="sa-must" hidden>We need it: the tax law there makes us register as a seller if a business without one buys from us. If yours has none, we can't sell it an ad yet.</p>
  <label class="sa-agree" id="sa-none-row" hidden><input id="sa-none" type="checkbox"><span>My business has no VAT number</span></label></div>
  <div id="sa-reg-row" hidden><label for="sa-regNumber" id="sa-reg-label">Business registration number</label><input id="sa-regNumber" name="regNumber" maxlength="60" autocomplete="off"${described("regNumber")}>${errAt("regNumber")}<p class="sa-hint" id="sa-regNumber-hint">It shows us that you are a business. A person looks it up${sellerAdsReadFirst(env) ? " when reading your ad" : " before you can pay"}.</p></div>
  <p class="sa-hint" id="sa-tax" hidden>${AD_TAX_ABROAD}</p>
  <p class="sa-hint" id="sa-tax-jp" hidden>${AD_TAX_JAPAN}</p>
` : ""}${field("email", "Email for the receipt and the report", `<input id="sa-email" name="email" type="email" maxlength="254" autocomplete="email" required>`)}
${sellerAdsFreeWeeks(env) ? `${field("code", "Invitation code, if we sent you one", `<input id="sa-code" name="code" maxlength="40" autocomplete="off"${described("code")}>`, SELLER_AD_FREE_LINE)}
  <div><label class="sa-agree"><input id="sa-publish" name="publishResults" type="checkbox"><span>Only with an invitation code: ${SELLER_AD_PUBLISH_TEXT}</span></label>${errAt("publish")}</div>
  <p class="sa-hint">${SELLER_AD_PUBLISH_STOP}</p>
` : ""}  <div><label class="sa-agree"><input id="sa-agree" name="agree" type="checkbox" required><span>${termsUrl ? `I accept <a href="${escapeHtml(termsUrl)}">this server's terms</a>.` : `I accept the <a href="${ADVERTISING_TERMS_PATH}#outside-services">advertising terms</a>. My service is none of the kinds they refuse, and no owner, director or controller of this business is on a U.S. sanctions list.`}</span></label>${errAt("agree")}</div>
  <div class="sa-row"><button class="btn btn-primary" type="submit" id="sa-go">Continue</button></div>
  <p class="sa-out" id="sa-out" role="status" aria-live="polite"></p>
</form>
${countries.length > 1 ? `<h2 id="sa-closed">Countries we don't sell ads to</h2>
<ul>${SELLER_AD_CLOSED_LINES.map((l) => `<li>${l}</li>`).join("")}</ul>
` : ""}<p>How we treat ads: <a href="${SPONSORED_POLICY_PATH}">about ads</a>. What we keep: <a href="/privacy">privacy</a>.</p>
<script src="${jsSrc("seller-ads.js")}" defer></script>`, { updated: null, extraCss: PAGE_CSS });
}

const endEarlyHtml = () => SELLER_AD_END_EARLY.replace(HELP, `<a href="mailto:${HELP}">${HELP}</a>`);
/** A button that copies what the script wrote in `sa-<of>`. */
const copyButton = (of, label) => `<div class="sa-row sa-copy"><button class="btn btn-secondary" type="button" id="sa-copy-${of}" aria-live="polite">${label}</button></div>`;
const EDIT_FIELDS = `      <div><label for="sa-e-name">Name of the service</label><input id="sa-e-name" maxlength="60" autocomplete="off">${errAt("e-name")}</div>
      <div><label for="sa-e-text">What it does</label><textarea id="sa-e-text" rows="3" maxlength="160"></textarea>${errAt("e-text")}</div>
      <div><label for="sa-e-page">Your page for people (optional)</label><input id="sa-e-page" type="url" maxlength="200" autocomplete="off">${errAt("e-page")}</div>`;
/** The private page: it names no ad until its script sends the link's token, so it is the same bytes for everyone. */
export function sellerAdManagePage(baseUrl, { adShell, jsSrc, adCss: AD_CARD_CSS = "", env = process.env }) {
  if (!sellerAdTextsServed(env)) return null;
  return adShell(baseUrl, SELLER_AD_MANAGE_PATH, "Your ad - Agent402", "The private page of an ad on Agent402.", "Your ad", `
<div id="sa-manage">
  <p class="sa-out" id="sa-state" role="status" aria-live="polite">Open this page from your private link: it is in the email about your order, and was shown when you ordered.</p>
  <p id="sa-paid" class="sa-hint" hidden></p>
  <p id="sa-back" hidden></p>
  <div id="sa-link-row" hidden><p>Keep this private link. It is the only way back to this page until our email arrives.</p><p><code id="sa-link"></code></p>${copyButton("link", "Copy the private link")}</div>
  <div id="sa-preview-row" hidden>
    <h2 id="sa-preview-h">Your ad, as it will look</h2>
    <div id="sa-preview"></div>
    <p class="sa-hint">This is how it looks after a search. On our homepage and our marketplace pages the label starts with "Sponsored."</p>
    <p id="sa-price-row" class="sa-hint" hidden>We fill in the price from your endpoint when you press the button below.</p>
    <p id="sa-page-row" class="sa-hint" hidden>People who open it go to <span id="sa-page-now"></span>. Agents go to <span id="sa-url-now"></span>.</p>
    <p id="sa-one-row" class="sa-hint" hidden>Everyone who opens it goes to your endpoint. People see a payment request there.</p>
  </div>
  <div id="sa-notes-row" hidden>
    <h2>Words that may be a problem</h2>
    <ul class="sa-out" id="sa-notes"></ul>
    <p id="sa-plainer-row" hidden>Plainer words you could use: <q id="sa-plainer"></q></p>
    <p>You can change the words, or go on as written. A person reads every ad before it is shown, and may decline it for its words.</p>
  </div>
  <div id="sa-next" hidden>
    <h2>Your new words wait to be read</h2>
    <p id="sa-next-words"></p>
    <p>A person here reads them first. Until then your ad runs with the words above.</p>
  </div>
  <p id="sa-next-declined" hidden>We read the new words you sent and will not show them. Your ad runs on with its present words.</p>
  <p id="sa-words-wait" class="sa-hint" hidden>You can't change the words of an ad that waits to start. Once it runs, you can send us new ones here.</p>
  <div id="sa-words" hidden>
    <form class="sa-form" id="sa-edit" novalidate hidden>
${EDIT_FIELDS}
      <div class="sa-row"><button class="btn btn-secondary" type="submit" id="sa-save">Save the changes</button><button class="btn btn-secondary" type="button" id="sa-edit-off">Keep it as it is</button></div>
    </form>
    <div class="sa-row"><button class="btn btn-secondary" type="button" id="sa-edit-on">Change the words</button></div>
    <p class="sa-out" id="sa-edit-out" role="status" aria-live="polite"></p>
  </div>
  <div id="sa-draft" hidden>
    <h2>1. Prove the site is yours</h2>
    <p>Publish this record as a DNS TXT record on <b id="sa-host"></b>:</p>
    <p><code id="sa-record"></code></p>
    ${copyButton("record", "Copy the record")}
    <p>Or serve this JSON at <code id="sa-path"></code> on your site:</p>
    <p><code id="sa-doc"></code></p>
    ${copyButton("doc", "Copy the JSON")}
    <p id="sa-also" hidden>Your page for people is on another host name. Publish the same record on <b id="sa-also-host"></b> too.</p>
    <h2 id="sa-step2">2. Check and pay</h2>
    <p id="sa-step2-free" hidden>We check the record, your endpoint and the names. If all pass and a place is free, your invitation code is used and your ad is placed. You pay nothing. We read the ad before it starts, ${READ_FIRST}, and its ${SELLER_AD_DAYS} days count from the moment it starts.</p>
    <p id="sa-step2-paid">We check the record, your endpoint${sellerAdsReadFirst(env) ? " and the names" : ", the names and the words"}. If all pass and a place is free, the ${sellerAdsUsdc(env) ? "payment" : "card"} page opens, and you pay there: ${SELLER_AD_PRICE}, once.${sellerAdsReadFirst(env) ? ` After you pay, we read the ad before it starts, ${READ_FIRST}. Its ${SELLER_AD_DAYS} days count from the moment it starts.` : ""}</p>
    <p id="sa-board"></p>
    <p id="sa-vat"></p>
    <p id="sa-tax-lines" class="sa-hint" hidden></p>
    <p id="sa-paynote" class="sa-out" role="status" hidden></p>
    <div class="sa-row"><button class="btn btn-primary" type="button" id="sa-pay">Check and pay ${SELLER_AD_PRICE}</button></div>
    <div class="sa-out" id="sa-failures" role="status" aria-live="polite"></div>
  </div>
  <div id="sa-run" hidden>
    <h2>Counts</h2>
    <ul class="sa-out" id="sa-counts"></ul>
    <h3>By day</h3>
    <ul id="sa-days"></ul>
    <p class="sa-hint">Shown: the times our server put the ad in an answer (our own tests and checks are left out). Opened: the times the ad's link was followed, by a person or a program. We tell browsers, robots and other programs apart by the name each gives itself, which can be false. An agent can also call your endpoint straight from the ad; we cannot see those calls.</p>
  </div>
  <div id="sa-payments" hidden>
    <h2>Payments to your address</h2>
    <ul id="sa-payment-lines"></ul>
  </div>
  <p id="sa-publishing" class="sa-hint" hidden></p>
  <p id="sa-newcode" hidden>${SELLER_AD_NEW_CODE} <a href="mailto:${HELP}">${HELP}</a></p>
  <p id="sa-refunds"></p>
  <p id="sa-again" hidden><span id="sa-again-said"></span>: <a href="${SELLER_ADS_PATH}">order an ad</a>.</p>
  <p class="sa-hint">Questions: <a href="mailto:${HELP}">${HELP}</a>. <span id="sa-early">${endEarlyHtml()}</span> <a href="${ADVERTISING_TERMS_PATH}#outside-services">Advertising terms</a>.</p>
</div>
<script src="${jsSrc("seller-ads.js")}" defer></script>`, { updated: null, robots: "noindex, nofollow", extraCss: `${PAGE_CSS}${AD_CARD_CSS}` });
}

// ---- Emails --------------------------------------------------------------------
const REFUSED_WHY = {
  no_place: "No ad place was free when your payment arrived.",
  seller_running: "Another ad of yours was already running.",
  second_payment: "This ad had already been paid for.",
  country: "Your card is billed in a different country from the one you gave.",
  region: "We cannot sell ads in the country or region your card is billed in.",
  not_sold: "We have stopped selling ads.",
  no_order: "The order it paid for had already expired.",
  amount: "The amount paid was not the price of the ad.",
  wallet: "We cannot take a payment from the wallet you paid with.",
  not_read: `We did not read your ad within ${SELLER_AD_REVIEW_MAX_DAYS} days of your payment.`,
};
/** How a refund reads the coin that paid: another dollar stablecoin than USDC goes back as itself. */
const coinWords = (ad) => (ad?.coin?.token && ad.coin.token !== "usdc" ? "in the stablecoin that paid" : "in USDC");
/** What the person who reads an ad paid in USDC checks: that it is not from a place where USDC is withheld. */
const placeSaid = (p) => (!p ? "a place we did not record" : p.includes("-") ? `${adCountryName(p.slice(0, 2))} (${p})` : adCountryName(p));
const usdcCheckLines = (ad) => [
  `Paid in USDC${ad.coin?.network ? ` on ${ad.coin.network}` : ""}${ad.coin?.token && ad.coin.token !== "usdc" ? ` (the token was ${String(ad.coin.token).toUpperCase()})` : ""}. USDC is offered only when the checkout is opened in the country of the business. The order gives ${adCountryName(ad.country)}, and the checkout was opened from ${placeSaid(ad.usdcFrom)}. ${ad.billing?.country ? `The payment names a billing address in ${adCountryName(ad.billing.country)}.` : "The payment names no billing country, so nothing in it confirms where the payer is."}`,
  ...(ad.billedWithheld ? ["Its billing address is in New York, where USDC is not offered. Decide with that in mind."] : []),
];
/** Why each is owed, as the note to us says it. */
const OWED_WHY = {
  declined: "we declined the ad", not_read: "we did not read the ad in time", ended_by_us: "we ended the ad", second_payment: "the ad had already been paid for", no_place: "no place was free",
  seller_running: "another ad of this seller was running", country: "the payment was billed in another country", region: "we cannot sell ads in the billing country", not_sold: "we had stopped selling ads",
  no_order: "the order had expired", dispute_part: "a dispute returned only part of the payment", dispute_won_late: "a dispute first decided against us was then decided for us", amount: "the amount was not the price", wallet: "we cannot take a payment from that wallet", refunded_in_full: "a refund made in the dashboard did not go through",
};
/** The email to us when an order's VAT number waits for a person. Never the seller's private link. */
function vatWaitsEmail(ad, baseUrl) {
  const reg = ad.vatCheck || {}, rule = adTaxNumber(ad.country), uk = /^(GB|XI)/.test(ad.vatId || ""), page = !ad.vatId ? (rule?.kind === "uk" ? TAX_LOOKUP_PAGES.UK_COMPANY : null) : uk ? TAX_LOOKUP_PAGES.uk : taxLookupPage(ad.country, ad.vatId);
  return { to: HELP, subject: `Check a business number: seller ad ${ad.id}`, lines: [
    `An ad order waits for a person to check its business number. Nothing has been paid.`,
    `Legal name given: ${ad.legalName}`, `Country: ${adCountryName(ad.country)}`, ad.vatId ? `${rule?.label || "Tax number"}: ${ad.vatId}` : `It has no ${rule?.label || "tax number"} and gave this instead: ${ad.regNumber}`, `Site: ${ad.host}`,
    reg.outcome === "name" ? (reg.name ? `The EU register says the number is valid, under the name: ${reg.name}` : "The EU register says the number is valid, and did not confirm the name.") : reg.outcome === "outside" ? "The EU register was not asked: this is not an EU number of the order's country." : "The EU register was not asked.",
    page ? `Look it up: ${page}` : "Look it up at the tax office there, or in the public company register.",
    `If it is valid and belongs to this business, approve it: POST ${baseUrl}/__operator/seller-ads/vat-verified with {"id": "${ad.id}"}. The seller can then pay. If not, do nothing: an unpaid order is deleted by itself.`,
  ] };
}
/** Why a refund cannot be approved until a person has read its payment (`ask`: src/seller-ad-owed.js), and what the person does then. */
const usd2 = (c) => (c / 100).toFixed(2);
const ASK_WHY = {
  prevented: () => "A dispute on this payment closed as prevented, and no withdrawal or refund that settled it can be told for certain, so it is not known whether the buyer already has the money.",
  lost: () => "A dispute on this payment closed, and what the bank returned could not be read.",
  refund: (r) => `You recorded that ${usd2(r.ask.said || 0)} went back in all, and the payment has shown another refund since. It can be part of what you recorded or come on top of it.`,
  failed: (r) => `You recorded that ${usd2(r.ask.said || 0)} went back in all, and a refund on this payment has failed since.`,
  unheard: () => "The card processor says that this payment was disputed, and no word of that dispute has reached us, so it is not known what the bank returned. If the dispute is still open, wait until the bank has decided.",
  dispute: (r) => `You recorded that ${usd2(r.ask.said || 0)} went back in all, and word of a dispute has come since that the record may or may not have counted.`,
};
export const bankUnreadSaid = (r) => `${(ASK_WHY[r.ask?.why] || ASK_WHY.lost)(r)} Nothing can be approved until you read the payment in the card processor's dashboard and record the total that went back.`;
/** The request that records it, as the mail gives it: it shows the result and records nothing as printed. */
const recordRequest = (r, ad, baseUrl) => `POST ${baseUrl}/__operator/seller-ads/refund-returned with {"id": "${ad.id}", "key": "${r.key}", "returnedUsd": 0}`;
const TOTAL = "the dollars that went back to the buyer in all in place of 0: every refund and every dispute on this payment together, but not refunds you approved here";
/** What became of an owed refund, as our mail says it after its amount. */
const rowState = (r, ad = null, baseUrl = null) => (r.disputedAt ? "Its payment is disputed: nothing is sent until the bank decides." : r.bankUnread ? `${bankUnreadSaid(r)}${ad && baseUrl && r.ask ? ` Record it: ${recordRequest(r, ad, baseUrl)}, with ${TOTAL}. At least ${usd2(r.ask.least)}, which the payment shows, and ${usd2(r.ask.most)} at most.${r.ask.said != null ? ` It replaces the ${usd2(r.ask.said)} you recorded before.` : ""} It answers what would then be owed and records nothing; the same request with "live": true records it.` : ""}`
  : r.state === "pending" ? "Approved and sent: the card processor has not finished it. Nothing for you to do yet. If it fails, it is owed again and this mail says so."
  : `Waits for your approval.${r.send ? ` The answer to the last try is not known${r.error ? ` (${r.error})` : ""}: approving it again repeats the same request.` : r.error ? ` The last try did not go through: ${r.error}` : ""}${r.recorded && !r.send && ad && baseUrl ? ` You recorded that ${usd2(r.recorded.cents)} went back in all. If that is wrong, do not approve this. Correct it first: ${recordRequest(r, ad, baseUrl)}, with ${TOTAL}. As written it only shows the result.` : ""}`);
const clickSteps = (url) => `To send one: open ${url} , tap Run workflow, paste its code, and run it. When the check has passed, GitHub asks you to approve; the refund is sent after that.`;
/** Why a code sent nothing, as the mail to us says it (`result`: approveRefund's word in src/seller-ads.js). */
const CODE_RESULT = {
  failed: "The card processor refused it.", unconfirmed: "The card processor did not answer, so it is not known yet whether the refund was made. Run it again with the same code: it repeats the same request and never makes a second refund.",
  unread: "The payment could not be read whole from the card processor, or it shows another refund being made. Try again later.", partly_refunded: "The payment shows another refund than when you were asked, so another amount is owed now. Approve that one.",
  not_usdc: "The payment does not read as one made in USDC. Look at it in the card processor's dashboard.", held: "The paying wallet is on a sanctions list. The payment is held, and nothing is sent.",
  unscreened: "The paying wallet could not be checked against the sanctions lists. Try again in a few minutes.", bank_amount_unread: "What the bank returned in a dispute is not known. Today's or tomorrow's mail of owed refunds says what to do.",
};
const cents2 = (c, cur) => `${(c / 100).toFixed(2)} ${String(cur || "usd").toUpperCase()}`;
/** What is no longer as a code's mail said it. */
const changedSince = (was, r) => [
  ...(r.state === "done" ? [r.byBank ? "The bank returned the payment in a dispute, so nothing is owed." : r.byHand ? "It was refunded in the card processor's dashboard, so nothing is owed." : "This refund was already sent, so nothing is owed."] : []),
  ...(r.state === "pending" ? ["It was already approved and sent. The card processor has not finished it."] : []),
  ...(r.state === "held" ? ["The payment is held, because the paying wallet is on a sanctions list."] : []),
  ...(r.disputedAt ? ["The payment is disputed now. Nothing is sent until the bank decides."] : []),
  ...(r.bankUnread ? [bankUnreadSaid(r)] : []),
  ...(was.cents !== r.cents ? [`The amount was ${cents2(was.cents, was.currency)}. It is ${cents2(r.cents, r.currency)} now.`] : []),
  ...((r.failedIds || []).length !== was.failed && r.state === "approval" ? ["The refund sent before did not go through, so it is owed again."] : []),
  ...(was.why !== (r.why || null) ? ["The reason it is owed has changed."] : []),
];
/** To us: a code was used and nothing was sent. The run's own log is public and says no more than that. */
function codeMail({ ad, row: r, was, result, error, click }) {
  const changes = result === "changed" ? changedSince(was, r) : [], code = click?.ready && r.code && r.state === "approval" && !r.disputedAt && !r.bankUnread ? r.code.v : null;
  const lines = [
    result === "unconfirmed" ? "A seller ad refund you approved has no answer yet." : "Nothing was sent for the code you used.",
    ...(result === "changed" ? (changes.length ? changes : ["That code was replaced by a newer one."]) : [`${CODE_RESULT[result] || "It could not be sent."}${error ? ` (${error})` : ""}`]),
    `Order: ${ad.id}. Payment: ${r.pi}. Owed to: ${ad.legalName || "a business whose order had been deleted"}${ad.email ? `, ${ad.email}` : ""}.`,
    ...(code ? [`Owed now: ${cents2(r.cents, r.currency)}, back ${r.method === "usdc" ? `${coinWords({ coin: r.coin || ad.coin })} to the wallet that paid` : "to the card that paid"}, because ${OWED_WHY[r.why] || "the ad could not run"}.`, `Code: ${code}`, clickSteps(click.url)] : []),
  ];
  return { to: HELP, subject: result === "unconfirmed" ? "Ad refund: no answer yet" : "Ad refund: nothing was sent", text: lines.join("\n\n"), html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("") };
}
/** The daily mail of every refund owed or on its way (`owed`: { ad, row }, the first due first). A paying wallet's address is read by the route, never kept or mailed. */
function owedMail(owed, { baseUrl, now, click, over = [], cleared = [] }) {
  const usd = (r) => `${(r.cents / 100).toFixed(2)} ${String(r.currency || "usd").toUpperCase()}`, isLate = (r) => !r.disputedAt && Boolean(refundSendBy(r)) && now > Date.parse(refundSendBy(r));
  const waits = owed.filter(({ row: r }) => r.state === "approval" && !r.disputedAt), read = waits.filter(({ row }) => row.bankUnread), ready = waits.length - read.length, late = owed.filter(({ row }) => isLate(row)), open = owed.filter(({ row }) => !row.disputedAt);
  const by = open.map(({ row }) => refundSendBy(row)).filter(Boolean).sort()[0] ?? null, n = (k) => `${k} seller ad refund${k === 1 ? "" : "s"}`;
  const subject = late.length ? `OVERDUE: ${n(late.length)} past the time we named${owed.length > late.length ? `, ${owed.length} in all` : ""}` : waits.length ? `${n(waits.length)} owed${by ? `, send by ${by.slice(0, 10)}` : ""}` : open.length ? `${n(open.length)} on the way` : over.length ? "More went back than we owed on a seller ad" : "Your record cleared a seller ad refund";
  const lines = [
    ready ? `${n(ready)} wait${ready === 1 ? "s" : ""} for your approval. Nothing is sent until you approve it.` : "No refund waits for your approval.",
    ...(read.length ? [`${n(read.length)} cannot be approved yet: you have to read the payment first.`] : []),
    ...cleared.map(({ ad, pi, key, cents }) => `You recorded that ${usd2(cents)} went back in all on this payment, so nothing is owed on it and nothing will be sent. If that is wrong, correct it: ${recordRequest({ key }, ad, baseUrl)}, with ${TOTAL}. As written it only shows the result. Order: ${ad.id}. Payment: ${pi}.`),
    ...over.map(({ ad, pi, cents }) => `Look at this payment: more went back than we came to owe on it, by ${usd2(cents)}, counting a refund you approved here. Nothing is owed on it, and nothing is taken back by itself. Order: ${ad.id}. Payment: ${pi}.`),
    ...(ready && click?.ready ? [clickSteps(click.url)] : []),
    ...owed.map(({ ad, row: r }, i) => {
      const due = refundSendBy(r), coin = r.method === "usdc" ? r.coin || ad.coin : null;
      return [`${i + 1}. ${isLate(r) ? `OVERDUE, due by ${day(due)}` : due ? `Due by ${day(due)}` : `No time named, owed since ${day(r.at)}`}: ${usd(r)} back ${r.method === "usdc" ? `${coinWords({ coin })} to the wallet that paid${coin?.network ? ` on ${coin.network}` : ""}` : "to the card that paid"}, because ${OWED_WHY[r.why] || "the ad could not run"}.`,
        rowState(r, ad, baseUrl),
        ...(click?.ready && r.code && r.state === "approval" && !r.disputedAt && !r.bankUnread ? [`Code: ${r.code.v}`] : []),
        `Owed to: ${ad.legalName || "a business whose order had been deleted"}${ad.email ? `, ${ad.email}` : ""}.${ad.host ? ` Site: ${ad.host}.` : ""} Order: ${ad.id}. Payment: ${r.pi}. Since: ${day(r.at)}.`].join("\n");
    }),
    ...(ready && !click?.ready ? [`Approving from your phone is not set up yet${click?.missing?.length ? `. Missing: ${click.missing.join("; ")}` : ""}.`, `To approve and send with your operator token: POST ${baseUrl}/__operator/seller-ads/refund-approve with {"id": "<the order>", "live": true}. Without "live" it shows what is owed, and a paying wallet and its screen, and sends nothing.`] : []),
    "This mail comes once a day while a refund is owed or on its way.",
  ];
  return { to: HELP, subject, text: lines.join("\n\n"), html: lines.map((l) => `<p>${escapeHtml(l).replace(/\n/g, "<br>")}</p>`).join("") };
}
/** The same for a payment made in USDC, where the sentence above speaks of a card. */
const REFUSED_WHY_USDC = { country: "Your payment names a billing country other than the one you gave.", region: "We cannot sell ads in the billing country or region your payment names." };
const money2 = (c) => `$${((Number(c) || 0) / 100).toFixed(2)}`;
/** How a free ad's business is checked, for want of a card: beside Approve on the operator's screen, and in our mail. */
export const SELLER_AD_PLACE_CHECK = "Approve only if a public business register of the country given, or an address there on the seller's own site, matches the business name. If neither does, decline.";
/** An ad as the person who reads it needs it: who, what, what our checks found, what to look for. */
const readLines = (ad, who) => [...(adNoteLines(ad).length ? ["Words to weigh. They refuse nothing: you decide.", ...adNoteLines(ad).map((l) => `- ${l}`)] : []), `${who}: ${ad.legalName}`, `Service: ${ad.name}`, `It says: ${ad.text}`, `Address: ${ad.url}`, ...(ad.page ? [`Page for people: ${ad.page}`] : []),
  "What our checks found:", ...adCheckLines(ad).map((l) => `- ${l}`), "What to look for:", ...SELLER_AD_REVIEW_LIST.map((l) => `- ${l}`)];
/** The notes to us about a free ad: nothing was paid for it, so none speaks of a price, a payment or a refund. */
const freeNote = (kind, ad, { baseUrl, again, waited, decline }) => {
  const who = [`Business: ${ad.legalName}`, `Site: ${ad.host}`, `Order: ${ad.id}. Invitation: ${ad.free.invite}.`];
  if (kind === "waiting") return [`A free seller ad, ordered with an invitation, ${again ? `still waits to be read${waited ? `, ${waited} hours into its wait` : ""}` : "waits to be read"}. It is not shown, and its ${SELLER_AD_DAYS} days have not begun. Read it, and decide by ${dayWords(ad.reviewBy)}.`, "Free: nothing was paid.",
    ...readLines(ad, "Business"), `Order: ${ad.id}. Invitation: ${ad.free.invite}.`,
    `No card was asked for, so nothing but the order's own word (${adCountryName(ad.country)}) says where this business is. ${SELLER_AD_PLACE_CHECK}`,
    `To start it: POST ${baseUrl}/__operator/seller-ads/approve with {"id": "${ad.id}"${numberSaid(ad)[0]}}. Its ${SELLER_AD_DAYS} days count from then.${numberSaid(ad)[1]}`,
    `To decline it: ${decline}. Nothing was paid, so nothing is owed. The reason is one of ${Object.keys(SELLER_AD_DECLINE_REASONS).join(", ")}, and the seller is told it in plain words. For "words", add "words": the words at fault, copied from the ad. "note" adds a sentence of yours.`,
    `Not read by ${day(ad.reviewBy)}, it does not start. Its code stays used, and the free place is given back: you can make the seller a new one. While it is unread we remind you once after 24 hours and once after 48.`];
  if (ad.status === "waiting") return ["A free seller ad that waits to be read matched one of our screens (a sanctions list or our own blocked addresses) on its daily check. It cannot be started. Read its record and the sanctions events.",
    `To turn it away: ${decline}. Nothing was paid, so nothing is owed or held.`, "This note is sent again each day until you decide.", ...who];
  return ["A running free seller ad matched one of our screens (a sanctions list or our own blocked addresses) on its daily check. It is no longer shown. Read its record and the sanctions events.",
    `To end it: POST ${baseUrl}/__operator/seller-ads/refund with {"id": "${ad.id}"}. Nothing was paid, so nothing is owed.`, ...who];
};
/** `{ to, subject, text, html }` of an ad's email, or null when it has no address. */
export function sellerAdEmail(kind, ad, { baseUrl, refund = null, breach = false, why = null, again = false, row = null, waited = null, now = Date.now(), owed = null, click = null, over = [], cleared = [], unseen = false, was = null, result = null, error = null, ad: codeAd = null, counts = null, payments = null, paidWith = ad?.paidWith ?? null } = {}) {
  if (kind === "owed") return owed?.length || over.length || cleared.length ? owedMail(owed || [], { baseUrl, now, click, over, cleared }) : null;
  if (kind === "refund_code") return codeMail({ ad: codeAd, row, was, result, error, click });
  const usdc = paidWith === "usdc", inCoin = coinWords(ad), goesBack = usdc ? `${inCoin} to the wallet that paid` : "to your card";
  // To us: a paid ad that waits to be read (`again`: a reminder, `waited` hours into its wait), one that started unread, one a sanctions list
  // matched after its payment, and a waiting one the card network warned about. Never its private link.
  if (kind === "started" || kind === "match" || kind === "waiting" || kind === "warned") {
    const waits = ad.status === "waiting", decline = `POST ${baseUrl}/__operator/seller-ads/decline with {"id": "${ad.id}", "reason": "other"}`;
    // No payment is returned by a clock or a decline alone: each says what it leaves owed.
    const owedBack = usdc ? "owed back in USDC" : "owed back to the card", byItself = `its whole price is ${owedBack}, and nothing is sent until you approve that refund`;
    const lines = ad.free ? freeNote(kind, ad, { baseUrl, again, waited, decline }) : kind === "waiting"
      ? [`A paid seller ad ${again ? `still waits to be read${waited ? `, ${waited} hours into its wait` : ""}` : "waits to be read"}. It is not shown, and its ${SELLER_AD_DAYS} days have not begun. Read it, and decide by ${dayWords(ad.reviewBy)}.`, `Paid: ${money2(ad.paidCents)} ${usdc ? "in USDC" : "by card"}.`,
        ...(ad.disputeWonAt ? ["Its payment was disputed, and the bank decided for us. It waits to be read again, with the time it had left."] : []),
        ...readLines(ad, "Paid by"), `Order: ${ad.id}`,
        ...(usdc ? usdcCheckLines(ad) : []),
        ad.warnedAt ? "The card network warned that its payment may be fraudulent, so it cannot be started." : `To start it: POST ${baseUrl}/__operator/seller-ads/approve with {"id": "${ad.id}"${numberSaid(ad)[0]}}. Its ${SELLER_AD_DAYS} days count from then.${numberSaid(ad)[1]}`,
        `To decline it, which leaves its whole price ${owedBack} until you approve that refund: ${decline}. The reason is one of ${Object.keys(SELLER_AD_DECLINE_REASONS).join(", ")}, and the seller is told it in plain words. For "words", add "words": the words at fault, copied from the ad. "note" adds a sentence of yours.`,
        `Not read by ${day(ad.reviewBy)}, it does not start: ${byItself}. While it is unread we remind you once after 24 hours and once after 48.`]
      : kind === "warned"
      ? ["The card network warned that the payment for a seller ad that waits to be read may be fraudulent. The ad cannot be started. The warning itself refunded nothing.",
        `To turn it away: ${decline}. Its whole price is then ${owedBack}, and is sent when you approve that refund.`,
        ad.check?.listed === true ? "One of our screens also matched this ad, so nothing is owed back until you decide." : `Left as it is until ${day(ad.reviewBy)}, ${byItself}.`,
        `Paid by: ${ad.legalName}`, `Site: ${ad.host}`, `Order: ${ad.id}`]
      : kind === "match" && waits
      ? ["A paid seller ad that waits to be read matched one of our screens (a sanctions list or our own blocked addresses) on its daily check. It cannot be started, and while the match stands its price is owed back only if you decline it. Read its record and the sanctions events.",
        `If the match is false, decline it: ${decline}. Its whole price is then ${owedBack}, and is sent when you approve that refund.`,
        `If the match is true, hold its payment: POST ${baseUrl}/__operator/seller-ads/end with {"id": "${ad.id}", "breach": true}. Nothing is refunded, a blocked-payment event is recorded, and the seller is told to write to us.`,
        `${ad.heldAt ? "Its wait has ended: it has left the board, and it still waits for your decision." : `It keeps its place until ${day(ad.reviewBy)}. After that it leaves the board and still waits for your decision.`} This note is sent again each day until you decide.`,
        `Paid by: ${ad.legalName}`, `Site: ${ad.host}`, `Order: ${ad.id}`]
      : kind === "started"
      ? ["A seller ad started. Look it over: is it one of the kinds the advertising terms refuse?", `Paid by: ${ad.legalName}`, `Service: ${ad.name}`, `It says: ${ad.text}`, `Address: ${ad.url}`, `Order: ${ad.id}`, `To pause it: POST ${baseUrl}/__operator/seller-ads/pause with {"id": "${ad.id}", "paused": true}. To end it, which leaves its unused days owed back until you approve that refund: POST ${baseUrl}/__operator/seller-ads/refund with {"id": "${ad.id}"}.`]
      : ["A running seller ad matched one of our screens (a sanctions list or our own blocked addresses) on its daily check. It is no longer shown. Read its record and the sanctions events.", `If the match is false, end it: POST ${baseUrl}/__operator/seller-ads/refund with {"id": "${ad.id}", "full": true}. Its whole price is then ${owedBack}, and is sent when you approve that refund.`, `Paid by: ${ad.legalName}`, `Site: ${ad.host}`, `Order: ${ad.id}`];
    return { to: HELP, subject: kind === "waiting" ? `Seller ad ${again ? "still waits" : "waits"} to be read: ${ad.host}` : kind === "started" ? `Seller ad started: ${ad.host}` : kind === "warned" ? `Seller ad payment warning: ${ad.id}` : `Seller ad ${again ? "still needs" : "needs"} a review: ${ad.id}`, text: lines.join("\n\n"), html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("") };
  }
  if (kind === "words") {
    const { ad: w, of } = nextWordsOf(ad), said = adNoteLines(w), call = (verb) => `POST ${baseUrl}/__operator/seller-ads/${verb}-words with {"id": "${ad.id}", "of": "${of}"}`;
    const lines = ["A seller sent new words for its running ad. The ad keeps its old words until you approve the new ones.", ...(said.length ? ["Words to weigh. They refuse nothing: you decide.", ...said.map((l) => `- ${l}`)] : []),
      `New service name: ${w.name}`, `New words: ${w.text}`, `New page for people: ${w.page || "none"}`, `Now it says: ${ad.name}. ${ad.text}`, `Page for people now: ${ad.page || "none"}`, "What to look for:", ...SELLER_AD_REVIEW_LIST.map((l) => `- ${l}`),
      `Business: ${ad.legalName}`, `Site: ${ad.host}`, `Order: ${ad.id}`, `To show the new words: ${call("approve")}.`, `To keep the old ones: ${call("decline")}.`, `Or decide on ${baseUrl}/__operator/seller-ads.`];
    return { to: HELP, subject: `Seller ad has new words to read: ${ad.host}`, text: lines.join("\n\n"), html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("") };
  }
  if (kind === "vat") { const { to, subject, lines } = vatWaitsEmail(ad, baseUrl); return { to, subject, text: lines.join("\n\n"), html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("") }; }
  if (!ad?.email) return null;
  const link = `${baseUrl}${SELLER_AD_MANAGE_PATH}#${ad.id}.${ad.token}`, terms = `${baseUrl}${ADVERTISING_TERMS_PATH}#outside-services`;
  const money = (c) => `$${(c / 100).toFixed(2)}`;
  let subject, lines;
  if (kind === "receipt") {
    // Paid and waiting to be read (no start yet), or started at its payment.
    const waits = !ad.startsAt;
    subject = waits ? "Receipt: your Agent402 ad is paid" : "Receipt: your Agent402 ad is running";
    lines = [
      `We received ${money(ad.paidCents)} from ${ad.legalName} for one ad on Agent402, for ${SELLER_AD_DAYS} days${ad.paidAt ? `, on ${day(ad.paidAt)}` : ""}.`,
      "This email is your receipt. We send no separate invoice.",
      `Service advertised: ${ad.url}`, ...(ad.page ? [`Page for people: ${ad.page}`] : []), `Your ad: ${ad.name}. ${ad.text}`,
      ...(waits ? [`Your ad starts once we have read it, ${READ_FIRST}. Its ${SELLER_AD_DAYS} days count from the moment it starts, and we write to you then.`, `If we have not read it by ${day(ad.reviewBy)}, it does not run and your whole payment is owed back to you. The same holds if we decline it. A person here approves the refund, and we send it back ${goesBack} within ${SELLER_AD_TURNED_AWAY_DAYS} business days of declining the ad, or of that deadline. ${SELLER_AD_SEND_EXCEPT} If one of our screens matches your ad before it starts, that time does not apply while a person checks the match, and we write to you.`] : [`Starts: ${day(ad.startsAt)}`, `Ends: ${day(ad.endsAt)}`]),
      `Order: ${ad.id}. Payment: ${ad.pi}.`,
      ...(adAbroad(ad.country) ? [`Buyer: ${ad.legalName}, ${adCountryName(ad.country)}.${ad.vatId ? ` ${adTaxNumber(ad.country)?.label || "Tax number"}: ${ad.vatId}.` : ad.regNumber ? ` Company or tax reference: ${ad.regNumber}.` : ""}`] : []),
      ...(ad.taxCents > 0 ? [`Tax included in the price: ${money(ad.taxCents)}.`] : adAbroad(ad.country) ? adTaxLines(ad.country) : ["Any sales tax we must collect is included in the price."]),
      "Nothing renews.",
      SELLER_AD_END_EARLY,
      waits ? `Your private page, with the state of your ad and, once it runs, the counts of times shown and link opened: ${link}` : `Your private page, with the counts of times shown and link opened: ${link}`,
      `If we end the ad for a reason that is not your breach of the terms, we refund the unused days ${goesBack}, once we approve the refund. Terms: ${terms}`,
    ];
  } else if (kind === "placed") {
    subject = "Your free Agent402 ad is placed";
    lines = [`We have your order for one free ad on Agent402, for ${SELLER_AD_DAYS} days, placed with your invitation code. You paid nothing, and nothing renews.`, `Service advertised: ${ad.url}`, ...(ad.page ? [`Page for people: ${ad.page}`] : []), `Your ad: ${ad.name}. ${ad.text}`,
      `Your ad starts once we have read it, ${READ_FIRST}. Its ${SELLER_AD_DAYS} days count from the moment it starts, and we write to you then.`,
      `If we decline it, or have not read it by ${day(ad.reviewBy)}, it does not run. If one of our screens matches your ad before it starts, that time does not apply while a person checks the match, and we write to you.`,
      `On ${day(ad.publishAgreed.at)} you agreed to this: "${ad.publishAgreed.text}" ${SELLER_AD_PUBLISH_STOP}`,
      `Order: ${ad.id}.`, `Your private page, with the state of your ad and, once it runs, the counts of times shown and link opened: ${link}`, `Terms: ${terms}`];
  } else if (kind === "running") {
    subject = "Your Agent402 ad is running";
    lines = [`We have read your ad for ${ad.url}, and it is running.`, `Started: ${day(ad.startsAt)}`, `Ends: ${day(ad.endsAt)}`, `Order: ${ad.id}.`, `Your private page, with the counts of times shown and link opened: ${link}`, `Terms: ${terms}`];
  } else if (kind === "report") {
    // It ran its full time: what it got, once. An ad we ended early has its own mail, and the same counts on its private page.
    subject = "Your Agent402 ad has finished: its report";
    const pay = adPaymentLines(payments);
    lines = [`Your ${ad.free ? "free " : ""}ad for ${ad.url} has run its full time.`, `Started: ${day(ad.startsAt)}`, `Ended: ${day(ad.endedAt)}`, ...adCountLines(counts),
      "An agent can also call your endpoint straight from the ad. We cannot see those calls.",
      ...(pay.length ? ["Payments to your address", ...pay] : []),
      `Order: ${ad.id}.`, `Your private page, with the counts by day: ${link}`,
      ...(ad.free && ad.publishAgreed ? ["You paid nothing for this ad.", ad.publishStoppedAt ? `We do not publish this ad's results: we recorded on ${day(ad.publishStoppedAt)} that you asked us to stop.` : `With your order you agreed that we may publish this ad's results. The words you agreed to: "${ad.publishAgreed.text}" ${SELLER_AD_PUBLISH_STOP}`] : []),
      ...(sellerAdsForSale() ? [`Nothing renews. ${ad.free ? "Another ad is at the ordinary price" : "To order again"}, ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days: ${baseUrl}${SELLER_ADS_PATH}`] : []), `Terms: ${terms}`];
  } else if (kind === "checking") {
    // A screen matched a waiting ad and its wait has ended: the refund its receipt named is not owed while a person decides.
    subject = "Your Agent402 ad has not started";
    lines = [`Your ad has not started. We are still checking it${ad.free ? "" : ", so the refund time in your receipt does not apply"}. We will write to you when the check is done.`, `Order: ${ad.id}.`, `Terms: ${terms}`];
  } else if (kind === "refunded") {
    // Sent, and the processor says it succeeded. `row`: the refund. The wallet's address is not mailed: we do not keep it (/privacy).
    const cents = row?.sentCents ?? row?.cents ?? 0, coin = row?.method === "usdc" ? row.coin || ad.coin : null;
    const amount = row?.currency ? `${(cents / 100).toFixed(2)} ${row.currency.toUpperCase()}` : money(cents);
    subject = "Your Agent402 ad refund was sent";
    lines = [row?.method === "usdc" ? `We sent your refund of ${amount} ${coinWords({ coin })} to the wallet that paid${coin?.network ? `, on ${coin.network}` : ""}.` : `We sent your refund of ${amount} to the card that paid. Your bank can take some days to show it.`, `Order: ${ad.id}.`];
  } else if (kind === "refused") {
    const held = why === "blocked";
    // Read and declined: the reason the operator named, and its own sentence when it wrote one.
    const said = why === "declined" ? `We read your ad, and it will not run. ${declineSaid(ad.declined)}` : (usdc && REFUSED_WHY_USDC[why]) || REFUSED_WHY[why] || "The ad could not start.";
    const unread = `We did not read your ad within ${SELLER_AD_REVIEW_MAX_DAYS} days of ${ad.free ? "placing it" : "your order"}.`;
    subject = "Your Agent402 ad did not start";
    // Declined, not read in time, or a payment turned away with a time named (TURNED_AWAY_WHY): the time we name, and what it does not cover. A mail that went out late says what has become of the refund since.
    // The amount is the refund's as it is written, never the price: a part that already went back is off it.
    const mine = (ad.refunds || []).filter((r) => r.why === why), back = mine.find((r) => r.state !== "done") || mine.at(-1), timed = Object.hasOwn(REFUND_DAYS, why ?? "") && ((back && refundSendBy(back)) || ad.endedAt);
    const whole = back ? ad.books?.[back.pi]?.due ?? back.cents : 0, none = !back && ad.books?.[ad.pi]?.due > 0;
    const owe = back?.bankUnread ? "a dispute on your payment closed. We are checking what the bank already returned to you, and we owe you the rest." : unseen ? "we are checking whether part of your payment already went back to you, and we owe you the rest." : back && back.cents < whole ? `we owe you ${money(back.cents)}. The other ${money(whole - back.cents)} of your payment already went back to you.` : `we owe you your whole payment${back && why !== "amount" && !back.currency ? ` of ${money(back.cents)}` : ""}.`;
    const money_ = none || back?.state === "done" ? "your whole payment was refunded." : timed ? `${owe} We send it back ${goesBack} by ${dayWords((back && refundSendBy(back)) || addBusinessDays(Date.parse(ad.endedAt), REFUND_DAYS[why]))}. ${SELLER_AD_SEND_EXCEPT} A refund it refuses is still owed to you.` : `${owe} It goes back ${goesBack}, once we approve the refund.`;
    lines = [ad.free ? `${why === "not_read" ? unread : said} It did not run. You paid nothing, so nothing is owed. ${SELLER_AD_NEW_CODE}` : held ? "Your ad did not start. Write to us about the payment." : `${why === "not_read" ? REFUSED_WHY.not_read : said} It did not run, and ${money_}`,
      ...(reorderSaid(ad, why) ? [`${reorderSaid(ad, why)}: ${baseUrl}${SELLER_ADS_PATH}`] : []), `Order: ${ad.id}.`, ...(held ? [] : [`Your private page, with the state of your ad${ad.free ? "" : " and of your refund"}: ${link}`])];
  } else {
    subject = "Your Agent402 ad has ended";
    // `refund`: what is owed as it was written (`cents`), of what the end came to (`of`). `unseen`: the payment's refunds could not be read, so no amount is named as owed.
    const c = refund?.cents || 0, of = refund?.of ?? c, days = `${refund?.days || 0} unused day${refund?.days === 1 ? "" : "s"} of ${SELLER_AD_DAYS}`, sendsBack = `It goes back ${goesBack}, once we approve the refund.`;
    const owe = !of ? "It had no unused days, so no refund is owed." : refund.unread ? `Its ${days} come to ${money(of)}. We are checking what the bank already returned to you in a dispute, and we owe you the rest. ${sendsBack}`
      : refund.byBank ? `Its ${days} come to ${money(of)}. The bank already returned at least that much of your payment to you in a dispute, so nothing more is owed.`
      : refund.unseen && !c ? `Its ${days} come to ${money(of)}. By our records at least that much of your payment already went back to you.`
      : refund.unseen ? `Its ${days} come to ${money(of)}. We are checking whether part of your payment already went back to you, and we owe you the rest. ${sendsBack}`
      : !c ? `Its ${days} come to ${money(of)}. At least that much of your payment already went back to you, so nothing more is owed.`
        : c < of ? `Its ${days} come to ${money(of)}, and ${money(of - c)} already went back to you. We owe you ${money(c)}. ${sendsBack}` : `We owe you ${money(c)} for ${days}. ${sendsBack}`;
    lines = [ad.free ? `We ended your free ad${breach ? " because it broke the advertising terms" : " early"}. You paid nothing, so nothing is owed.` : breach ? "We ended your ad because it broke the advertising terms. The price is not refunded." : `We ended your ad. ${owe}`, `Order: ${ad.id}.`, `Terms: ${terms}`];
  }
  lines.push(`Questions: ${HELP}`);
  return { to: ad.email, subject, text: `${lines.join("\n\n")}\n\nAgent402, Havok Holdings LLC`, html: `${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}<p>Agent402, Havok Holdings LLC</p>` };
}
