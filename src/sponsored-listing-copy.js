// Every sentence that offers or explains sponsored listings (src/sponsored-listing.js),
// read from its switch: with SPONSORED_LISTINGS and SELLER_ADS off each function
// returns the empty string (a page, null), so no surface mentions ads. The
// sentences about seller ads are src/seller-ads-copy.js's; with SELLER_ADS off
// every text here is what SPONSORED_LISTINGS alone serves.
//   /sponsored            what an ad is, how to spot one, how to turn ads off
//   /advertising-terms    the advertiser terms (linked from /terms)
//   /terms, /privacy      one item each
//   /llms.txt, /llms-full.txt, the connector's catalog.search and catalog.find
import { ledgerShell, ledgerFooterCompact } from "./ledger-chrome.js";
import { sponsoredListingsEnabled, anyAdsShown, sellerAdsShown, sellerAdTextsServed, sellerAdsReadFirst, sellerAdUsdcTextsServed, sellerAdFreeTextsServed, SPONSORED_POLICY_PATH, ADVERTISING_TERMS_PATH, AD_LABEL, REDEMPTION_KEEP_MONTHS, ADVERTISER_RECORD_KEEP_YEARS } from "./sponsored-switch.js";
import { legalSwitchDate } from "./legal-switch-days.js";
import { CARD_REFUND_DAYS } from "./sponsored-budget.js";
import { SELLER_ADS_TERMS_DATE, SELLER_AD_ABROAD_DATE, SELLER_AD_READ_FIRST_DATE, SELLER_AD_USDC_DATE, SELLER_AD_FREE_DATE, SELLER_AD_PRIVACY_ITEM_DATE, SELLER_AD_TERMS_ITEM_DATE, sellerAdTerms, sellerAdsPolicySection, sellerAdsRunningSection, sellerAdsPrivacyItem, vatRegisterAsked, adsSaleLine } from "./seller-ads-copy.js";

const YEARS_WORD = { 7: "seven" };

/** The date of the sponsored text on /terms, /privacy and the two pages. */
export const SPONSORED_TERMS_DATE = "2026-12-14";
/** A page's date with the ad texts' own: the sponsored text's while SPONSORED_LISTINGS is on, and the seller ad text's and the day SELLER_ADS last moved (never after today). */
function withAdDates(own, env, today, records = true) {
  const d = sponsoredListingsEnabled(env) && SPONSORED_TERMS_DATE > own && SPONSORED_TERMS_DATE <= today ? SPONSORED_TERMS_DATE : own;
  const on = records ? sellerAdTextsServed(env) : sellerAdsShown(env);
  return legalSwitchDate(legalSwitchDate(d, "SELLER_ADS", { on, textDate: SELLER_ADS_TERMS_DATE, today }), "SELLER_ADS_FREE_WEEKS", { on: on && sellerAdFreeTextsServed(env), textDate: SELLER_AD_FREE_DATE, today });
}
/** Do the pages about ads say that a place can be given free (src/seller-ad-free.js)? */
const freeSaid = (env) => sellerAdsShown(env) && sellerAdFreeTextsServed(env);
/** The same for a page that speaks of buyers abroad and of USDC (the advertising terms, the /privacy item): the day each text was written and the day SELLER_ADS_USDC last moved. */
const withUsdcDate = (own, env, today) => legalSwitchDate(legalSwitchDate(own, "SELLER_ADS", { on: sellerAdTextsServed(env), textDate: SELLER_AD_ABROAD_DATE, today }), "SELLER_ADS_USDC", { on: sellerAdUsdcTextsServed(env), textDate: SELLER_AD_USDC_DATE, today });
/** The same for /privacy, which names the EU's VAT register while it is asked (SELLER_AD_VAT_REGISTER). */
const withRegisterDate = (own, env, today) => legalSwitchDate(own, "SELLER_AD_VAT_REGISTER", { on: sellerAdTextsServed(env) && vatRegisterAsked(env), textDate: SELLER_AD_ABROAD_DATE, today });
/** The date of the ad pages served now. */
export const adTextsDate = (env = process.env, today = new Date().toISOString().slice(0, 10)) => withAdDates(SPONSORED_TERMS_DATE, env, today);
/**
 * The date of the advertising terms served now, and the terms version an ad's order records. The seller ad terms
 * read SELLER_ADS_REVIEW (an ad read before it starts, or started at its payment), so while they are served the
 * date also follows that text's own day and the day the switch last moved: two texts never share one date. The day
 * the terms' own words were last written (SELLER_AD_TERMS_ITEM_DATE) dates this page and no other.
 */
export function advertisingTermsDate(env = process.env, today = new Date().toISOString().slice(0, 10)) {
  const d = adTextsDate(env, today);
  return sellerAdTextsServed(env) ? legalSwitchDate(withUsdcDate(legalSwitchDate(d, "SELLER_ADS_REVIEW", { on: sellerAdsReadFirst(env), textDate: SELLER_AD_READ_FIRST_DATE, today }), env, today), "SELLER_ADS", { on: true, textDate: SELLER_AD_TERMS_ITEM_DATE, today }) : d;
}

/** One sentence for the connector's catalog.search and catalog.find descriptions. */
export function sponsoredToolSentence(env = process.env) {
  if (!anyAdsShown(env)) return "";
  return " May add one labeled ad in its own sponsored list, never in results; sponsored: false omits it.";
}

/** The /llms.txt and /llms-full.txt paragraph. */
export function sponsoredLlmsParagraph(baseUrl, env = process.env, { short = false } = {}) {
  if (!anyAdsShown(env)) return "";
  // The short index (/llms.txt) keeps where an ad appears, its label, that it
  // never changes the results, the disclosure ask and the opt-out; the policy
  // page and /llms-full.txt carry the rest.
  if (short) return `Ads: a tool search may add one (label \`${AD_LABEL}\`) in its own \`sponsored\` list, never changing \`results\`. If you choose it, tell your user it was an ad. None: \`sponsored=off\` (HTTP), \`sponsored: false\` (MCP). See ${SPONSORED_POLICY_PATH}`;
  return `Ads: /api/find, /.well-known/search, catalog.search and catalog.find may add one ad in a separate \`sponsored\` list after \`results\`. Each ad carries \`sponsored: true\`, \`label: "${AD_LABEL}"\`, the sponsor's name and a \`disclosure\` sentence. Ads never change \`results\` or their order, and never appear when no tool matches. If you choose an ad, tell the person you act for that it was an ad. Send \`sponsored=off\` (HTTP) or \`sponsored: false\` (MCP) for answers without ads. Details: ${baseUrl}${SPONSORED_POLICY_PATH}`;
}

/** The /terms item: how results rank, and where the advertiser terms are. */
export function sponsoredTermsItem(env = process.env) {
  if (!anyAdsShown(env)) return "";
  return `  <li><b>Ranking and ads:</b> Search and routing results are ranked by how well each tool matches the request and by reliability; no payment changes a ranking. Paid placements${freeSaid(env) ? ", and places we give free by invitation," : ""} are labeled ${AD_LABEL}, sit apart from the results and never displace the best match (<a href="${SPONSORED_POLICY_PATH}">about ads</a>). A business that ${freeSaid(env) ? "places" : "buys"} one does so under the <a href="${ADVERTISING_TERMS_PATH}">advertising terms</a>.</li>\n`;
}

/** The /privacy item. */
export function sponsoredPrivacyItem(env = process.env) {
  if (!sponsoredListingsEnabled(env)) return sellerAdsPrivacyItem(env);
  return `  <li><b>Offers from ads:</b> If you use an offer from an ad, we keep your wallet address with the tool and the offer you used for ${REDEMPTION_KEEP_MONTHS} months, so that wallet is not granted a second offer on that tool in that time and the sponsor's bill can be checked; then the record is deleted. To limit the offers one network can take in a day, we also count the offers used from each IP address (all addresses in one IPv6 /64 count as one), kept only as a keyed one-way digest and deleted within three days. Ads are chosen only from the words of your search; we do not use your wallet, location or history to choose them, and we never give a sponsor your search, wallet address, IP address or anything else about you: sponsors see daily totals only. For an advertiser we keep its legal name, country, website domain, VAT ID where one applies and the payment reference, as tax and accounting records, for ${YEARS_WORD[ADVERTISER_RECORD_KEEP_YEARS] || ADVERTISER_RECORD_KEEP_YEARS} years after its campaign ends; then they are deleted. Card data stays with the card processor.</li>\n${sellerAdsPrivacyItem(env)}`;
}

/** The same for /privacy alone: the day its ads item's own text was last written. No other page reads it. */
const withPrivacyItemDate = (own, env, today) => legalSwitchDate(own, "SELLER_ADS", { on: sellerAdTextsServed(env), textDate: SELLER_AD_PRIVACY_ITEM_DATE, today });
const DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
/** A rendered legal page with its "last updated" date moved to withAdDates. */
export function withSponsoredDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10) } = {}) {
  // Switched off, only the page that still carries the item about held records (/privacy) keeps its date.
  const records = /Sellers who advertise their own service/.test(String(html));
  return String(html).replace(DATE_LINE, (m, own) => { const d = withAdDates(own, env, today, records); return `last updated ${records ? withPrivacyItemDate(withRegisterDate(withUsdcDate(d, env, today), env, today), env, today) : d}.`; });
}

const CSS = `
.sl-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.sl-h1{font-family:var(--font-body);font-weight:800;letter-spacing:-.02em;font-size:var(--fs-3xl);line-height:1.02;margin:0 0 var(--sp-3h);color:var(--ink)}
.sl-updated{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);margin:0 0 var(--sp-6)}
.sl-body p,.sl-body li{font-size:var(--fs-prose);line-height:1.6;color:var(--muted)}
.sl-body p{margin:0 0 var(--sp-3h)}
.sl-body ul,.sl-body ol{margin:0 0 var(--sp-4h);padding:0 0 0 var(--sp-5)}
.sl-body li{margin-bottom:var(--sp-2)}
.sl-body h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);margin:var(--sp-6) 0 var(--sp-3);color:var(--ink)}
.sl-body a{color:var(--accent)}
.sl-body b{color:var(--ink);font-weight:600}
.sl-body code{font-family:var(--font-mono);font-size:var(--fs-sm)}
`;
/** A plain page of the ad family. `extra`: shell fields of its own. */
export function adShell(baseUrl, path, title, description, h1, inner, { updated = adTextsDate(), ...extra } = {}) {
  const body = `<div class="sl-wrap ml-col">
<h1 class="sl-h1">${h1}</h1>
${updated ? `<p class="sl-updated">Agent402 - last updated ${updated}.</p>\n` : ""}<div class="sl-body">
${inner}
</div>
</div>
${ledgerFooterCompact()}`;
  return ledgerShell({ title, description, canonical: `${baseUrl}${path}`, baseUrl, activePath: "__none__", body, ...extra, extraCss: CSS + (extra.extraCss || "") });
}

/** /sponsored, or null while the switch is off. */
export function sponsoredPolicyPage(baseUrl, env = process.env, { running = null } = {}) {
  if (!anyAdsShown(env)) return null;
  return adShell(baseUrl, SPONSORED_POLICY_PATH, sellerAdsShown(env) ? "Ads on Agent402" : "Ads in tool search - Agent402", `${sellerAdsShown(env) ? "The ads running now, how Agent402 labels ads" : "How Agent402 labels ads in tool search"}, why an ad is shown${sponsoredListingsEnabled(env) ? ", how offers work" : ""} and how to turn ads off.`, sellerAdsShown(env) ? "Ads on Agent402" : "Ads in tool search", `${sellerAdsRunningSection(running, env)}
<p>${sponsoredListingsEnabled(env) ? "Agent402 shows ads in tool search. An ad is a tool a business paid us to show you, with an offer that business pays for: a free first call to that tool." : "Agent402 shows ads in tool search, on its homepage and on its marketplace pages. An ad is another seller's own service, shown because that seller paid us."}${sponsoredListingsEnabled(env) && sellerAdsShown(env) ? " An ad can also be another seller's own service, shown because that seller paid us, in tool search, on our homepage or on our marketplace pages." : ""}${freeSaid(env) ? " We also give some sellers a free week, by invitation." : ""}</p>
<ul>
  <li><b>How to spot one.</b> Every ad is labeled "${AD_LABEL}" and names the business that paid${freeSaid(env) ? ", or says that we gave the place free" : ""}. In an API or MCP answer an ad sits in its own <code>sponsored</code> list, apart from <code>results</code>, and each ad carries <code>sponsored: true</code>, the sponsor's name and a sentence saying it is an ad. On the <a href="/search">search page</a> it is its own card, labeled ${AD_LABEL}, after the results.${sellerAdsShown(env) ? ` Our homepage and our marketplace pages may carry one too: the marketplace pages are the <a href="/marketplace">seller index</a>, the <a href="/marketplace/tools">tool directory</a> and the pages for each chain. There it is the same card, opened by the word Sponsored, apart from the listings, at most one on a page.` : ""}</li>
  <li><b>Ads never change results.</b> Search results are ranked only by how well each tool matches your search. No one can pay to move a result up, down, in or out. An ad is never shown in place of the best match, and never shown when no tool matches.</li>
  <li><b>Why you see an ad.</b> ${sellerAdsShown(env) ? "In a search, only" : "Only"} because your search matched ${[sponsoredListingsEnabled(env) ? "that tool's own catalog text" : "", sellerAdsShown(env) ? "the words of that ad" : ""].filter(Boolean).join(" or ")}.${sellerAdsShown(env) ? " On a marketplace page, because the page's search or category matched the words of that ad. On the page of a chain, because the service takes payment on that chain. On the homepage, and on a marketplace page with no search, category or chain, running ads take turns." : ""} We do not use your wallet, location, history or any profile to choose ads.</li>
  <li><b>Turning ads off.</b> Add <code>sponsored=off</code> to a search, or pass <code>sponsored: false</code> to catalog.search or catalog.find, and the answer carries no ad.${sellerAdsShown(env) ? " The same <code>sponsored=off</code> on the address of the homepage or a marketplace page leaves the ad out." : ""}</li>
  <li><b>What ads do not touch.</b> Routing, the decide planner, catalog.call, the seller index, reputation and reliability readings, receipts and prices are never affected by ads.</li>
</ul>
${sponsoredListingsEnabled(env) ? `<h2 id="offers">Offers</h2>
<p>An offer is a free first call to the tool named in the ad, for a wallet or credits key that has not called that tool before. It is honored on an x402 USDC payment (on an EVM network, Solana, Stellar or Algorand), a Tempo payment the server sends itself, and a credits key; each ad lists these in its offer. It is not honored on a card payment, a Tempo payment you have already sent, a session voucher, a Lightning payment or a deferred or batched x402 authorization, because on those the money moves before the call or no buyer can be held to one offer; the ad names each one with its reason. It works once per wallet or key, while the sponsor's budget lasts and until the end date the ad shows. A free first call means we check the payment for that call and never take it: the payment is not settled, the transaction is not sent, or the credits hold is released, so the call is free and nothing is sent to your wallet. Offers are not cash or credit, cannot be transferred and are never conditioned on a review. When an offer cannot be honored, the call runs at its normal price.</p>
` : ""}${sellerAdsPolicySection(env)}<p>Businesses that ${freeSaid(env) ? "place" : "buy"} ads do so under the <a href="${ADVERTISING_TERMS_PATH}">advertising terms</a>.</p>
${adsSaleLine(env)}`, running ? { extraCss: running.css } : {});
}

/** /advertising-terms, or null while the switch is off. */
export function advertisingTermsPage(baseUrl, env = process.env) {
  if (!anyAdsShown(env) && !sellerAdTextsServed(env)) return null;
  return adShell(baseUrl, ADVERTISING_TERMS_PATH, "Advertising terms - Agent402", sellerAdTextsServed(env) ? "The terms under which a business buys an ad on Agent402." : "The terms under which a business buys a sponsored listing in Agent402 tool search.", "Advertising terms", `
${adsSaleLine(env, { records: true })}
${sponsoredListingsEnabled(env) ? `<p>These terms apply when a business ("you", the advertiser) buys a sponsored listing from Havok Holdings LLC ("Agent402", "we"). They add to the <a href="/terms">Agent402 Terms of Service</a>; where the two differ on a sponsored listing, these terms govern.</p>
<ol>
  <li><b>What you buy.</b> A sponsored listing is a labeled ad row that we may show beside the results of a tool search on Agent402, for a tool sold through Agent402, together with an offer you fund: a free first call to that tool. We decide where, when and how often an ad appears. We do not sell ranking: an ad never changes the order or content of the search results, and we may decline to show an ad for any search.</li>
  <li><b>Who may advertise.</b> Businesses only, acting in the course of their trade, based in the United States, or in the European Union or the United Kingdom with a verified VAT ID. Before a campaign starts you show that you control your website domain by publishing a DNS record we give you, and we check your legal name and country against a business registry or your VAT record. You must be 18 or older and authorized to bind the business. We may refuse or end any campaign at our discretion.</li>
  <li><b>Labels.</b> Every ad is labeled as an ad and names you, and the party that paid if different, in the answer itself and in its text. You may not ask us to remove or soften a label, and you may not present an ad elsewhere as an Agent402 recommendation, ranking, review or endorsement.</li>
  <li><b>Your content.</b> You supply only your business name, your domain, the tool you sponsor and the offer. The ad shows the tool's own catalog description; you do not write ad copy. Your name and domain must be yours, true and not misleading, and must not use anyone else's name or mark.</li>
  <li><b>Offers.</b> An offer is a free first call to one tool, once per wallet, for wallets that have not called that tool, while your budget lasts and until the end date you set. An offer is never conditioned on a review, rating or other feedback. We decide eligibility at the call (including our anti-abuse checks) and our records of grants are final for billing. Offers are not cash, credit, a gift card or stored value; they cannot be transferred, redeemed for money or used on anything else. We never pay money or tokens to a buyer on your behalf.</li>
  <li><b>Payment.</b> You pay a campaign budget in US dollars by card, or from an Agent402 credits balance, before the campaign starts; a budget paid from credits is taken from that balance when the campaign is set up. We do not accept crypto payments for sponsored listings. Each offer redeemed draws the price shown on the order you accept from the budget, and the campaign stops when the budget is spent. A campaign spends at most its daily limit, which we raise on request. You are responsible for taxes that apply to you; where we must collect tax, it is added to or included in the price as the order states.</li>
  <li><b>Budget and refunds.</b> Grants to our own traffic, to excluded wallets or that we find to be abuse do not draw on your budget. When a campaign ends or you cancel it, the unspent budget is returned to the credits balance it came from once no call on the campaign is still in progress (where that credits key can no longer take it back because its purchase was refunded or the key was disabled, the unspent budget is owed to you and refunded within ${CARD_REFUND_DAYS} days; where a purchase on that key is disputed, the unspent budget waits until the dispute is decided, and a lost dispute settles the part of it the dispute took back, which is not refunded again), or refunded to the card that paid it within ${CARD_REFUND_DAYS} days. If we end a campaign for a breach of these terms, we may keep what was used and the cost of handling the breach, and refund the rest.</li>
  <li><b>Prohibited advertisers and offers.</b> We do not accept ads for: gambling, betting or prediction markets; securities, tokens, token sales, yield products or investment advice; lending, debt relief or credit repair; money transmission, exchange or mixing services; weapons, drugs, tobacco or vaping products; adult content; health, medical or legal claims; political or issue ads; services that collect credentials or personal data for resale; anything directed at children; anything unlawful where shown; tool platforms that sell tools like ours; or any tool whose data terms do not allow it. We may add categories at any time.</li>
  <li><b>Sanctions and compliance.</b> You represent that neither you nor any owner, director or controller of your business is on a U.S. sanctions list or located in a sanctioned country or region, and that you comply with anti-bribery and anti-money laundering laws. We screen you before a campaign starts, and we may end a campaign at once, without refund of used amounts, if a screen fails.</li>
  <li><b>Your responsibilities.</b> You are responsible for your name, domain and offer and for any claim they make. You will not send traffic to your own ad, redeem your own offer, or arrange for others to do so, or try to affect our search results, reputation or reliability readings in any way.</li>
  <li><b>Reports.</b> We report impressions and redemptions per day per campaign. We never give you search queries, wallet addresses, IP addresses or any other data about the people or agents who saw or used your ad.</li>
  <li><b>No guarantee.</b> We do not guarantee any number of impressions, calls or sales, any position, or that an ad appears for any search.</li>
  <li><b>Indemnity and liability.</b> You will defend and indemnify us against claims arising from your name, domain, offer, tool or breach of these terms. Our total liability for a campaign is limited to what you paid for it. The liability and dispute sections of the Agent402 Terms of Service apply.</li>
  <li><b>Changes and ending.</b> We may change these terms for future campaigns; a campaign already paid runs under the terms in force when you paid. Either side may end a campaign at any time; item 7 governs refunds.</li>
  <li><b>Contact.</b> Questions about a campaign: the contact address on <a href="/terms#contact">/terms</a>.</li>
</ol>` : ""}${sellerAdTerms(baseUrl, env, { both: sponsoredListingsEnabled(env) })}`, { updated: advertisingTermsDate(env) });
}
