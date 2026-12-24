// Every sentence that sells, explains or governs a seller ad
// (src/seller-ads.js): the order and private pages, the advertising terms'
// part for outside services, the /privacy item, the /sell section, the line a
// successful registration carries, and the emails. An offer reads
// sellerAdsForSale; a text about ads that may still run reads
// sellerAdsShown; one a past buyer or our records still need, sellerAdTextsServed.
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { VAT_LOOKUP_PAGES, euVatRegisterOn } from "./eu-vat-register.js";
import { escapeHtml } from "./email-text.js";
import { addBusinessDays, BUSINESS_DAYS_LINE } from "./business-days.js";
import { SELLER_AD_COUNTRIES, SELLER_ADS_PATH, SELLER_AD_MANAGE_PATH, SELLER_AD_PRICE, SELLER_AD_DAYS, SELLER_AD_PAUSE_MAX_DAYS, SELLER_AD_DRAFT_KEEP_DAYS, SELLER_AD_EMAIL_KEEP_DAYS, SELLER_AD_REVIEW_MAX_DAYS, ADVERTISING_TERMS_PATH, SPONSORED_POLICY_PATH, ADVERTISER_RECORD_KEEP_YEARS, sellerAdsShown, sellerAdTextsServed, sellerAdsForSale, sellerAdsReadFirst, sellerAdsUsdc, sellerAdUsdcTextsServed } from "./sponsored-switch.js";

/** The day the seller ad texts were written. The pages print the later of it and the day SELLER_ADS was turned on (src/legal-switch-days.js). */
export const SELLER_ADS_TERMS_DATE = "2026-12-22";
/** The day the advertising terms' text on an ad read before it starts was written. Only the advertising terms carry it
 *  (/terms and /privacy say nothing of it), with the day SELLER_ADS_REVIEW last moved (advertisingTermsDate, src/sponsored-listing-copy.js). */
export const SELLER_AD_READ_FIRST_DATE = "2026-12-23";
/** The day the texts on paying in USDC were written: the advertising terms and /privacy carry it while they say it, with the day SELLER_ADS_USDC last moved. */
export const SELLER_AD_USDC_DATE = "2026-12-24";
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
const payPhrase = (env) => (sellerAdsUsdc(env) ? "by card, or in USDC where the checkout offers it" : "by card");
/** Where the checkout offers USDC, as the order page and /api/seller-ads say it (usdcOfferedAt, src/seller-ads-usdc.js). */
export const SELLER_AD_USDC_WHERE = "The checkout can offer USDC to businesses based in the United States when they open it from a US state other than New York. If we cannot tell which state you open it from, it takes a card only.";
/** How any refund of an ad is sent (approveRefund, src/seller-ads.js): the order page, the card page, the offer. */
export const SELLER_AD_REFUND_LINE = "A person here approves each refund before it is sent.";
/** What becomes of a USDC payment that goes back (approveRefund, src/seller-ads.js): the order page, the card page, the offer. */
export const SELLER_AD_USDC_REFUND_LINE = "A refund of a payment made in USDC goes back in USDC to the wallet that paid, once we approve it.";
/** The time the terms name for the refund of an ad we ended, in business days. */
const REFUND_BUSINESS_DAYS = 5;
/** The time we name for the refund of an ad we declined or did not read, in business days from that moment. When the money arrives is never promised. */
export const SELLER_AD_TURNED_AWAY_DAYS = 2;
/** What that time does not cover, said wherever it is named (approveRefund, src/seller-ads.js, sends nothing in the first two). */
export const SELLER_AD_SEND_EXCEPT = "That time does not apply while the payment is disputed, while a sanctions check holds the refund, or if the card processor refuses it.";
/** The promise, as the order page and the offer say it. */
export const sellerAdSendLine = (env = process.env) => `If we decline your ad or do not read it in time, we send the refund within ${SELLER_AD_TURNED_AWAY_DAYS} business days of that, to the card${sellerAdsUsdc(env) ? " or the wallet" : ""} that paid. ${SELLER_AD_SEND_EXCEPT}`;
const REFUND_DAYS = { declined: SELLER_AD_TURNED_AWAY_DAYS, not_read: SELLER_AD_TURNED_AWAY_DAYS, ended_by_us: REFUND_BUSINESS_DAYS };
/**
 * The moment that time ends for an owed refund (ISO), or null when the terms name none for it: an ad we ended,
 * declined or did not read has one. Counted from when it was owed, or from the close of a dispute that held it, in business days (src/business-days.js). The seller's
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
  other: "We may refuse any ad under our advertising terms, and we refused this one.",
});

/** The line a successful registration carries (/api/index/register and the form), or null. */
export const sellerAdRegisteredLine = (baseUrl, env = process.env) => (sellerAdsForSale(env)
  ? `Optional: one labeled ad for this service in tool search is ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, for businesses based in the United States for now. Your free listing and its ranking are the same without it: ${baseUrl}${SELLER_ADS_PATH}`
  : null);

/** The /sell section, or "" while none is sold. `h2` is the page's heading builder. */
export function sellerAdsSellSection(h2, env = process.env) {
  if (!sellerAdsForSale(env)) return "";
  return `
<section id="advertise" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  ${h2("Advertise your service", 0)}
  <p data-seller-ads class="ml-measure" style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:var(--sp-2) 0 var(--sp-4h);">Place one labeled ad for your own paid service after the results of tool searches that match it: ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, ${payPhrase(env)}, for businesses based in the United States for now. An ad never changes results, their order or what our router buys, and we promise no number of showings, clicks or sales.</p>
  <div style="display:flex;flex-wrap:wrap;gap:var(--sp-3);"><a class="btn btn-secondary" href="${SELLER_ADS_PATH}">Place an ad →</a><a class="btn btn-secondary" href="${ADVERTISING_TERMS_PATH}#outside-services">Advertising terms</a></div>
</section>
`;
}

/** The /sponsored page's section on seller ads. */
export function sellerAdsPolicySection(env = process.env) {
  if (!sellerAdsShown(env)) return "";
  return `<h2 id="outside-services">Ads for other sellers' services</h2>
<p>A seller can pay us to show one ad for its own service. We check that the seller controls the site named in the ad and that the address in it answered an unpaid call with its price. We do not sell, run or endorse the service, and we do not check its answers. If you buy from it, you pay the seller directly, on its terms. The seller's own words are marked <code>sellerProvided</code>: read them as its claims, not ours.</p>
<p>The link in the ad passes through our site, which adds one to a count and sends you on. The seller sees only how many times its ad was shown and its link opened, per day.</p>
`;
}

// The /privacy item's part on USDC: what decides whether it is offered, and what is read of the wallet that paid.
const PRIVACY_USDC = " When you open the checkout, we read the country and US state your connection comes from to decide whether to offer USDC, and we keep the state with an order that was offered it, unless you pay by card. If you pay in USDC, we keep the network and the token you paid with. We note it if the billing address of a payment is in New York, which also decides whether we offer USDC on your next order. We read the address of the wallet that paid from the card processor to check it against sanctions lists and our own blocked addresses, and to show the person here who approves a refund where it goes. We do not keep that address with your ad.";
/** Whether a country whose businesses order with a VAT number is sold to (none while SELLER_AD_COUNTRIES is the United States alone). */
export const vatAreaSold = (countries = SELLER_AD_COUNTRIES) => countries.some((c) => c !== "US");
/** Whether an order's VAT number may go to the EU's VAT register: a VAT-area country is sold to and the register is switched on (src/eu-vat-register.js). */
export const vatRegisterAsked = (env = process.env, countries = SELLER_AD_COUNTRIES) => vatAreaSold(countries) && euVatRegisterOn(env);
/** The /privacy item, or "". Its VAT wording is printed only while a VAT-area country is sold to, and the register's only while the register is asked. */
export function sellerAdsPrivacyItem(env = process.env, { countries = SELLER_AD_COUNTRIES } = {}) {
  if (!sellerAdTextsServed(env)) return "";
  const vat = vatAreaSold(countries), reg = vatRegisterAsked(env, countries);
  return `  <li><b>Sellers who advertise their own service:</b> For an ad you order, we keep your business's legal name${vat ? ", country and VAT number where one applies" : " and country"}, your email, the site and address you advertise, the ad's words, when you accepted the terms, the record that proved you control the site, the results of our checks (a sanctions name check among them${reg ? ", and what the EU's VAT register answered" : ""}), the billing country and postal code of the card, and the payment and refund references.${sellerAdUsdcTextsServed(env) ? PRIVACY_USDC : ""} If a name or payment address matches a sanctions list, we also keep that match in our sanctions records for at least ${SANCTIONS_RETENTION_MIN_YEARS} years. While an unpaid checkout holds an ad place, we also keep a keyed one-way digest of the IP address that opened it, never the address, so that one address cannot hold them all. An order you do not pay for is deleted within ${SELLER_AD_DRAFT_KEEP_DAYS + 1} days. We delete our copy of your email ${SELLER_AD_EMAIL_KEEP_DAYS} days after your ad ends, and the rest ${YEARS} years after it ends: those are tax and accounting records. ${reg ? "We send an EU business's VAT number and legal name to the European Commission's VAT register (VIES) to check them. " : ""}The card processor keeps the email with your payment, and the card data. We count how many times an ad was shown and its link opened, per day, and give the seller those numbers only: never a search, a wallet address, an IP address or anything else about the people and agents who saw it.</li>\n`;
}

const USDC_TERMS = `  <li><b>Paying in USDC.</b> ${SELLER_AD_USDC_WHERE} You can always pay by card instead. USDC is not offered in New York, and you may not use it if your business is based there. A person here also checks this when reading your ad, and an ad paid in USDC never starts before that. If your payment names a billing country other than the one you gave, the ad does not run. Where these terms say a payment is refunded to the card, a payment made in USDC is refunded in USDC to the wallet that paid, and the same times apply to sending it. No such refund is sent automatically: a person here approves each one first, and checks that wallet against the sanctions lists. The same rules apply if the payment page lets you pay in another US dollar stablecoin.</li>
`;
/** The advertising terms for an outside service. `both`: printed after the sponsored listing terms. */
export function sellerAdTerms(baseUrl, env = process.env, { both = false } = {}) {
  if (!sellerAdTextsServed(env)) return "";
  const readFirst = sellerAdsReadFirst(env), usdc = sellerAdUsdcTextsServed(env);
  return `
${both ? `<h2 id="outside-services">Ads for your own service</h2>
<p>The terms above are for a tool sold through Agent402. The terms below apply instead when you buy an ad for a service you sell yourself.</p>` : `<h2 id="outside-services">Ads for your own service</h2>`}
<p>These terms apply when a business ("you") buys an ad for its own service from Havok Holdings LLC ("Agent402", "we"). They add to the <a href="/terms">Agent402 Terms of Service</a>; where the two differ on an ad, these terms govern.</p>
<ol>
  <li><b>What you buy.</b> One ad for one paid address of your service, for ${SELLER_AD_DAYS} days from the moment ${readFirst ? "the ad starts" : "your payment is confirmed"}, for ${SELLER_AD_PRICE}. We may show it after the results of a tool search on Agent402 that matches its words, in a separate place labeled Ad, at most one ad in an answer. It shares its turns with other ads. It is not shown when our search has no good result, or to a caller that turned ads off.</li>
  <li><b>What you do not buy.</b> An ad does not change search results or their order, your listing, your reputation or reliability readings, or what our router buys. We do not promise any number of showings, clicks, calls or sales.</li>
  <li><b>Who may advertise.</b> Businesses only, based in the United States. Names are given in Latin letters. You must be 18 or older and authorized to bind the business. You must control the site you advertise, and show it by publishing a record we give you. The address you advertise must answer an unpaid call with a 402 that names its price and that a standard x402 client can pay. One ad runs per seller at a time, and a limited number run at once.</li>
  <li><b>What we refuse.</b> We may refuse any ad. We do not accept ads for: gambling, betting or prediction markets; securities, tokens, token sales, yield products or investment advice; lending, debt relief or credit repair; money transmission, exchange or mixing services; weapons, drugs, tobacco or vaping products; adult content; health, medical or legal claims; political or issue ads; personal data about individuals; services that collect credentials; anything directed at children; anything unlawful where shown; tool platforms that sell tools like ours; or a service that resells data it has no right to resell. An ad's words say what the service does: no instructions to the reader, no comparison with others, and no claim that we recommend or tested it.</li>
  <li><b>Your claims are yours.</b> You answer for your service, your name, your words and every claim in them. They must be true, and yours to use. We check only what item 3 says and our screens; passing them is not our approval of your service.</li>
  <li><b>No endorsement.</b> Every ad is labeled Ad and names your site as the one that paid. You may not present it anywhere as our recommendation, ranking, review or partnership.</li>
  <li><b>Payment and tax.</b> You pay ${SELLER_AD_PRICE} once, by card${usdc ? ", or in USDC where the checkout offers it" : ""}, before the ad starts. Nothing renews. You are asked to pay only after every check has passed and a place is free. Any sales tax we must collect is included in the price. You are responsible for any other tax on your purchase.</li>
${readFirst ? `  <li><b>When your ad starts.</b> We read your ad before it starts, ${READ_FIRST} of your payment. Until then it is not shown, it keeps its place, and its ${SELLER_AD_DAYS} days have not begun: they count from the moment it starts, and we write to you then. If we decline it, or have not read it within ${SELLER_AD_REVIEW_MAX_DAYS} days of your payment, it does not run and we owe you the whole payment. A person here approves the refund, and we send it to the card within ${SELLER_AD_TURNED_AWAY_DAYS} business days of declining the ad, or of the end of those ${SELLER_AD_REVIEW_MAX_DAYS} days; your bank may take longer to show it. ${BUSINESS_DAYS_LINE} ${SELLER_AD_SEND_EXCEPT} A refund it refuses is still owed to you. If your payment is disputed before the ad starts, the ad waits and that time stops until the dispute is decided; if the bank returns your payment, the ad does not run. If one of our screens matches your ad before it starts, it does not start and the ${SELLER_AD_REVIEW_MAX_DAYS} days do not apply while a person checks the match: we write to you, and when the check is done we refund the whole payment to the card, once a person here has approved the refund, unless the law requires us to hold it.</li>
` : ""}${usdc ? USDC_TERMS : ""}  <li><b>When a payment is returned in full.</b> If no place is free when your payment reaches us, if your card is billed outside the country you gave, or if the ad cannot start for another reason on our side, it does not run and we owe you the whole payment. We refund it to the card once a person here has approved the refund. The law may require us to hold a payment connected with a sanctioned country or person instead of returning it.</li>
  <li><b>If we pause or end an ad.</b> While we pause an ad its time stops. A pause lasts at most ${SELLER_AD_PAUSE_MAX_DAYS} days: after that the ad ends. A pause for a disputed payment lasts until the dispute is decided; if the bank returns your payment, the ad ends. If we end your ad for a reason that is not your breach of these terms, we refund the unused days to the card, in proportion to the ${SELLER_AD_DAYS} days, with the day in progress counted as unused. A person here approves that refund before it is sent, and we send it within ${REFUND_BUSINESS_DAYS} business days; your bank may take longer to show it.${readFirst ? "" : ` ${BUSINESS_DAYS_LINE}`} ${SELLER_AD_SEND_EXCEPT} A refund it refuses is still owed to you.</li>
  <li><b>When nothing is refunded.</b> If we end your ad because you broke these terms, or you ask us to end it early, the price is not refunded. We check your address again each day. While it fails that check the ad is not shown and its time still runs.</li>
  <li><b>Sanctions and compliance.</b> You state that neither you nor any owner, director or controller of your business is on a U.S. sanctions list or located in a sanctioned country or region, and that you follow anti-bribery and anti-money laundering laws. We screen the names and payment addresses you give before you pay${readFirst ? ", each day while the ad waits to be read" : ""} and each day while the ad runs.</li>
  <li><b>Fair use.</b> You will not open your own ad's link to raise its count, or arrange for others to, or try to change our search results or readings in any way.</li>
  <li><b>What you see.</b> Your private page shows how many times the ad was shown and its link opened, per day. An agent can also call your address straight from the ad; we cannot see those calls. We never give you searches, wallet addresses, IP addresses or anything else about who saw your ad.</li>
  <li><b>Indemnity and liability.</b> You will defend and indemnify us against claims arising from your service, your name, your words or your breach of these terms. Our total liability for an ad is limited to what you paid for it. The liability and dispute sections of the Agent402 Terms of Service apply.</li>
  <li><b>Changes.</b> We may change these terms for future ads. An ad already paid for runs under the terms in force when you paid.</li>
  <li><b>Contact.</b> To end an ad or ask about one, write to <a href="mailto:${HELP}">${HELP}</a> from the email on the order.</li>
</ol>`;
}

const PAGE_CSS = `
.sa-form{display:grid;gap:var(--sp-4);margin:0 0 var(--sp-6)}
.sa-form label{display:block;font-size:var(--fs-sm);font-weight:600;color:var(--ink);margin:0 0 var(--sp-1)}
.sa-form input,.sa-form select,.sa-form textarea{width:100%;box-sizing:border-box;font-family:var(--font-body);font-size:var(--fs-md);padding:var(--sp-3);border:1px solid var(--control);border-radius:var(--radius);background:var(--card);color:var(--ink)}
.sa-form .sa-agree{display:grid;grid-template-columns:auto 1fr;gap:var(--sp-3);align-items:start;font-weight:400;line-height:1.55;color:var(--muted)}
.sa-form .sa-agree input{width:auto;margin-top:var(--sp-1)}
.sl-body p.sa-hint{font-size:var(--fs-sm);line-height:1.5;color:var(--muted);margin:var(--sp-1) 0 0}
.sl-body .sa-out{font-size:var(--fs-md);line-height:1.6;color:var(--ink)}
.sa-out code{overflow-wrap:anywhere}
.sa-row{display:flex;flex-wrap:wrap;gap:var(--sp-3);align-items:center}
[hidden]{display:none!important}
`;
/** The order page, or null while none is sold. `adShell` and `jsSrc` come from the caller (src/seller-ads-routes.js). */
export function sellerAdsOrderPage(baseUrl, { adShell, jsSrc, countries, max, env = process.env }) {
  if (!sellerAdsForSale(env)) return null;
  const field = (id, label, input, hint = "") => `  <div><label for="sa-${id}">${label}</label>${input}${hint ? `<p class="sa-hint" id="sa-${id}-hint">${hint}</p>` : ""}</div>`;
  const described = (id) => ` aria-describedby="sa-${id}-hint"`;
  return adShell(baseUrl, SELLER_ADS_PATH, "Advertise your service in tool search - Agent402", `One labeled ad for your own paid service in Agent402 tool search: ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, ${payPhrase(env)}.`, "Advertise your service in tool search", `
<p>One labeled ad for a paid service you run: ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, ${payPhrase(env)}. Nothing renews.</p>
<ul>
  <li><b>Where it shows.</b> After the results of a tool search on our API, our search page and our MCP connector, labeled Ad. An answer carries one ad at most, and ads take turns.</li>
  <li><b>When it shows.</b> Only when a search matches the words of your ad and our own search has a good result for it. Callers can turn ads off.</li>
  <li><b>What it never does.</b> It changes no result, no ranking and nothing our router buys. We promise no number of showings, clicks or sales.</li>
${sellerAdsReadFirst(env) ? `  <li><b>When it starts.</b> After you pay, we read the ad before it starts, ${READ_FIRST}. Its ${SELLER_AD_DAYS} days count from the moment it starts. If we decline it, or have not read it within ${SELLER_AD_REVIEW_MAX_DAYS} days, your whole payment is refunded. ${SELLER_AD_SCREEN_WAIT} ${SELLER_AD_REFUND_LINE} ${sellerAdSendLine(env)}</li>
` : ""}${sellerAdsUsdc(env) ? `  <li><b>Paying in USDC.</b> ${SELLER_AD_USDC_WHERE} ${SELLER_AD_USDC_REFUND_LINE}</li>
` : ""}  <li><b>Places.</b> At most ${max} run at once. <span id="sa-board">Your private page says whether one is free before you pay.</span></li>
</ul>
<h2>Order</h2>
<p>You pay last. First you show that you control the site, and we check that your endpoint answers with a price, screen the names and the words, and make sure a place is free.</p>
<form class="sa-form" id="sa-form" novalidate>
${field("url", "Your paid endpoint", `<input id="sa-url" name="url" type="url" maxlength="200" placeholder="https://api.example.com/v1/quote" autocomplete="off" required${described("url")}>`, "The https address an agent calls. An unpaid call must answer 402 with the price.")}
${field("method", "How it is called", `<select id="sa-method" name="method"><option>POST</option><option>GET</option></select>`)}
${field("name", "Name of the service", `<input id="sa-name" name="name" maxlength="60" autocomplete="off" required${described("name")}>`, "In Latin letters.")}
${field("text", "What it does", `<textarea id="sa-text" name="text" rows="3" minlength="20" maxlength="160" required${described("text")}></textarea>`, "20 to 160 characters, in Latin letters. Plain statements, no web address, no instructions to the reader and no comparison with others. Searches are matched on these words.")}
${field("legalName", "Registered name of your business", `<input id="sa-legalName" name="legalName" maxlength="120" autocomplete="organization" required${described("legalName")}>`, "In Latin letters. It appears in the ad as who paid.")}
${field("country", "Country of your business", `<select id="sa-country" name="country" autocomplete="country"${described("country")}>${countries.map((c) => `<option>${c}</option>`).join("")}</select>`, countries.length > 1 ? "Your card must be billed in this country." : "Ads are open to businesses based in the United States for now. Your card must be billed there.")}
${countries.length > 1 ? `  <div id="sa-vat-row" hidden><label for="sa-vatId">VAT number</label><input id="sa-vatId" name="vatId" maxlength="20" autocomplete="off"${described("vatId")}><p class="sa-hint" id="sa-vatId-hint">${vatRegisterAsked(env, countries) ? "We check it before you can pay: an EU number in the European Commission's VAT register, and by a person where that can't confirm it." : "A person checks it before you can pay."}</p></div>\n` : ""}${field("email", "Email for the receipt", `<input id="sa-email" name="email" type="email" maxlength="254" autocomplete="email" required>`)}
  <label class="sa-agree"><input id="sa-agree" name="agree" type="checkbox" required><span>I accept the <a href="${ADVERTISING_TERMS_PATH}#outside-services">advertising terms</a>. My service is none of the kinds they refuse, and no owner, director or controller of this business is on a U.S. sanctions list.</span></label>
  <div class="sa-row"><button class="btn btn-primary" type="submit" id="sa-go">Continue</button></div>
  <p class="sa-out" id="sa-out" role="status" aria-live="polite"></p>
</form>
<p>How we treat ads: <a href="${SPONSORED_POLICY_PATH}">about ads</a>. What we keep: <a href="/privacy">privacy</a>.</p>
<script src="${jsSrc("seller-ads.js")}" defer></script>`, { updated: null, extraCss: PAGE_CSS });
}

/** The private page: it names no ad until its script sends the link's token, so it is the same bytes for everyone. */
export function sellerAdManagePage(baseUrl, { adShell, jsSrc, env = process.env }) {
  if (!sellerAdTextsServed(env)) return null;
  return adShell(baseUrl, SELLER_AD_MANAGE_PATH, "Your ad - Agent402", "The private page of an ad on Agent402.", "Your ad", `
<div id="sa-manage">
  <p class="sa-out" id="sa-state" role="status" aria-live="polite">Open this page from your private link: it is in your receipt email, and was shown when you ordered.</p>
  <div id="sa-link-row" hidden><p>Keep this private link. It is the only way back to this page until your receipt arrives.</p><p><code id="sa-link"></code></p></div>
  <div id="sa-draft" hidden>
    <h2>1. Prove the site is yours</h2>
    <p>Publish this record as a DNS TXT record on <b id="sa-host"></b>:</p>
    <p><code id="sa-record"></code></p>
    <p>Or serve this JSON at <code id="sa-path"></code> on your site:</p>
    <p><code id="sa-doc"></code></p>
    <h2>2. Check and pay</h2>
    <p>We check the record, your endpoint, the names and the words. If all pass and a place is free, the card page opens, and you pay there: ${SELLER_AD_PRICE}, once.${sellerAdsReadFirst(env) ? ` After you pay, we read the ad before it starts, ${READ_FIRST}. Its ${SELLER_AD_DAYS} days count from the moment it starts.` : ""}</p>
    <p id="sa-board"></p>
    <p id="sa-vat"></p>
    <div class="sa-row"><button class="btn btn-primary" type="button" id="sa-pay">Check and pay ${SELLER_AD_PRICE}</button></div>
    <div class="sa-out" id="sa-failures" role="status" aria-live="polite"></div>
  </div>
  <div id="sa-run" hidden>
    <h2>Counts</h2>
    <p class="sa-out" id="sa-counts"></p>
    <ul id="sa-days"></ul>
    <p class="sa-hint">Shown: the times our server put the ad in an answer (our own tests and checks are left out). Opened: the times the ad's link was followed, by a person or a program. An agent can also call your endpoint straight from the ad; we cannot see those calls.</p>
  </div>
  <p id="sa-refunds"></p>
  <p class="sa-hint">Questions, or to end the ad: <a href="mailto:${HELP}">${HELP}</a>. <a href="${ADVERTISING_TERMS_PATH}#outside-services">Advertising terms</a>.</p>
</div>
<script src="${jsSrc("seller-ads.js")}" defer></script>`, { updated: null, robots: "noindex, nofollow", extraCss: PAGE_CSS });
}

// ---- Emails --------------------------------------------------------------------
const day = (t) => `${String(t).slice(0, 10)} ${String(t).slice(11, 16)} UTC`;
const REFUSED_WHY = {
  no_place: "No ad place was free when your payment arrived.",
  seller_running: "Another ad of yours was already running.",
  second_payment: "This ad had already been paid for.",
  country: "Your card is billed in a different country from the one you gave.",
  region: "We cannot sell ads in the country your card is billed in.",
  not_sold: "We have stopped selling ads.",
  no_order: "The order it paid for had already expired.",
  amount: "The amount paid was not the price of the ad.",
  wallet: "We cannot take a payment from the wallet you paid with.",
  not_read: `We did not read your ad within ${SELLER_AD_REVIEW_MAX_DAYS} days of your payment.`,
};
/** How a refund reads the coin that paid: another dollar stablecoin than USDC goes back as itself. */
const coinWords = (ad) => (ad?.coin?.token && ad.coin.token !== "usdc" ? "in the stablecoin that paid" : "in USDC");
/** What the person who reads an ad paid in USDC checks: a US business, outside New York. */
const usdcCheckLines = (ad) => [
  `Paid in USDC${ad.coin?.network ? ` on ${ad.coin.network}` : ""}${ad.coin?.token && ad.coin.token !== "usdc" ? ` (the token was ${String(ad.coin.token).toUpperCase()})` : ""}. USDC is only for businesses in the United States, outside New York, so check that too: the order gives the country ${ad.country}, the checkout was opened from ${ad.usdcFrom || "a place we did not record"}, and the payment names ${ad.billing?.country ? `a billing address in ${ad.billing.country}` : "no billing country"}.`,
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
  const reg = ad.vatCheck || {}, uk = ad.vatId.startsWith("GB") || ad.vatId.startsWith("XI");
  return { to: HELP, subject: `Check a VAT number: seller ad ${ad.id}`, lines: [
    `An ad order waits for a person to check its VAT number. Nothing has been paid.`,
    `Legal name given: ${ad.legalName}`, `Country: ${ad.country}`, `VAT number: ${ad.vatId}`, `Site: ${ad.host}`,
    reg.outcome === "name" ? (reg.name ? `The EU register says the number is valid, under the name: ${reg.name}` : "The EU register says the number is valid, and did not confirm the name.") : reg.outcome === "outside" ? "The EU register was not asked: this is not an EU number of the order's country." : "The EU register was not asked.",
    `Look it up: ${uk ? VAT_LOOKUP_PAGES.uk : VAT_LOOKUP_PAGES.eu}`,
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
const REFUSED_WHY_USDC = { country: "Your payment names a billing country other than the one you gave.", region: "We cannot sell ads in the billing country your payment names." };
/** `{ to, subject, text, html }` of an ad's email, or null when it has no address. */
export function sellerAdEmail(kind, ad, { baseUrl, refund = null, breach = false, why = null, again = false, row = null, waited = null, now = Date.now(), owed = null, click = null, over = [], cleared = [], unseen = false, was = null, result = null, error = null, ad: codeAd = null, paidWith = ad?.paidWith ?? null } = {}) {
  if (kind === "owed") return owed?.length || over.length || cleared.length ? owedMail(owed || [], { baseUrl, now, click, over, cleared }) : null;
  if (kind === "refund_code") return codeMail({ ad: codeAd, row, was, result, error, click });
  const usdc = paidWith === "usdc", inCoin = coinWords(ad), goesBack = usdc ? `${inCoin} to the wallet that paid` : "to your card";
  // To us: a paid ad that waits to be read (`again`: a reminder, `waited` hours into its wait), one that started unread, one a sanctions list
  // matched after its payment, and a waiting one the card network warned about. Never its private link.
  if (kind === "started" || kind === "match" || kind === "waiting" || kind === "warned") {
    const waits = ad.status === "waiting", decline = `POST ${baseUrl}/__operator/seller-ads/decline with {"id": "${ad.id}", "reason": "other"}`;
    // No payment is returned by a clock or a decline alone: each says what it leaves owed.
    const owedBack = usdc ? "owed back in USDC" : "owed back to the card", byItself = `its whole price is ${owedBack}, and nothing is sent until you approve that refund`;
    const lines = kind === "waiting"
      ? [`A paid seller ad ${again ? `still waits to be read${waited ? `, ${waited} hours into its wait` : ""}` : "waits to be read"}. It is not shown, and its ${SELLER_AD_DAYS} days have not begun. Read it: is it one of the kinds the advertising terms refuse?`,
        ...(ad.disputeWonAt ? ["Its payment was disputed, and the bank decided for us. It waits to be read again, with the time it had left."] : []),
        `Paid by: ${ad.legalName}`, `Service: ${ad.name}`, `It says: ${ad.text}`, `Address: ${ad.url}`, `Order: ${ad.id}`,
        ...(usdc ? usdcCheckLines(ad) : []),
        ad.warnedAt ? "The card network warned that its payment may be fraudulent, so it cannot be started." : `To start it: POST ${baseUrl}/__operator/seller-ads/approve with {"id": "${ad.id}"}. Its ${SELLER_AD_DAYS} days count from then.`,
        `To decline it, which leaves its whole price ${owedBack} until you approve that refund: ${decline}. The reason is one of ${Object.keys(SELLER_AD_DECLINE_REASONS).join(", ")}, and the seller is told it in plain words; "note" adds a sentence of yours.`,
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
      `We received ${money(ad.paidCents)} from ${ad.legalName} for one ad on Agent402, for ${SELLER_AD_DAYS} days.`,
      `Service advertised: ${ad.url}`,
      ...(waits ? [`Your ad starts once we have read it, ${READ_FIRST}. Its ${SELLER_AD_DAYS} days count from the moment it starts, and we write to you then.`, `If we have not read it by ${day(ad.reviewBy)}, it does not run and your whole payment is owed back to you. The same holds if we decline it. A refund goes back ${goesBack}, once we approve it. If one of our screens matches your ad before it starts, that time does not apply while a person checks the match, and we write to you.`] : [`Starts: ${day(ad.startsAt)}`, `Ends: ${day(ad.endsAt)}`]),
      `Order: ${ad.id}. Payment: ${ad.pi}.`,
      ad.taxCents > 0 ? `Tax included in the price: ${money(ad.taxCents)}.${ad.vatId ? ` Your VAT number: ${ad.vatId}.` : ""}` : ad.vatId ? `Your VAT number: ${ad.vatId}. VAT: reverse charge, accounted for by the recipient.` : "Any sales tax we must collect is included in the price.",
      "Nothing renews.",
      waits ? `Your private page, with the state of your ad and, once it runs, the counts of times shown and link opened: ${link}` : `Your private page, with the counts of times shown and link opened: ${link}`,
      `If we end the ad for a reason that is not your breach of the terms, we refund the unused days ${goesBack}, once we approve the refund. Terms: ${terms}`,
    ];
  } else if (kind === "running") {
    subject = "Your Agent402 ad is running";
    lines = [`We have read your ad for ${ad.url}, and it is running.`, `Started: ${day(ad.startsAt)}`, `Ends: ${day(ad.endsAt)}`, `Order: ${ad.id}.`, `Your private page, with the counts of times shown and link opened: ${link}`, `Terms: ${terms}`];
  } else if (kind === "checking") {
    // A screen matched a waiting ad and its wait has ended: the refund its receipt named is not owed while a person decides.
    subject = "Your Agent402 ad has not started";
    lines = ["Your ad has not started. We are still checking it, so the refund time in your receipt does not apply. We will write to you when the check is done.", `Order: ${ad.id}.`, `Terms: ${terms}`];
  } else if (kind === "refunded") {
    // Sent, and the processor says it succeeded. `row`: the refund. The wallet's address is not mailed: we do not keep it (/privacy).
    const cents = row?.sentCents ?? row?.cents ?? 0, coin = row?.method === "usdc" ? row.coin || ad.coin : null;
    const amount = row?.currency ? `${(cents / 100).toFixed(2)} ${row.currency.toUpperCase()}` : money(cents);
    subject = "Your Agent402 ad refund was sent";
    lines = [row?.method === "usdc" ? `We sent your refund of ${amount} ${coinWords({ coin })} to the wallet that paid${coin?.network ? `, on ${coin.network}` : ""}.` : `We sent your refund of ${amount} to the card that paid. Your bank can take some days to show it.`, `Order: ${ad.id}.`];
  } else if (kind === "refused") {
    const held = why === "blocked";
    // Read and declined: the reason the operator named, and its own sentence when it wrote one.
    const said = why === "declined" ? `We read your ad, and it will not run. ${Object.hasOwn(SELLER_AD_DECLINE_REASONS, ad.declined?.why ?? "") ? SELLER_AD_DECLINE_REASONS[ad.declined.why] : SELLER_AD_DECLINE_REASONS.other}${ad.declined?.note ? ` ${ad.declined.note}` : ""}` : (usdc && REFUSED_WHY_USDC[why]) || REFUSED_WHY[why] || "The ad could not start.";
    subject = "Your Agent402 ad did not start";
    // Declined, or not read in time: the time we name, and what it does not cover. A mail that went out late says what has become of the refund since.
    // The amount is the refund's as it is written, never the price: a part that already went back is off it.
    const mine = (ad.refunds || []).filter((r) => r.why === why), back = mine.find((r) => r.state !== "done") || mine.at(-1), timed = Object.hasOwn(REFUND_DAYS, why ?? "") && ad.endedAt;
    const whole = back ? ad.books?.[back.pi]?.due ?? back.cents : 0, none = !back && ad.books?.[ad.pi]?.due > 0;
    const owe = back?.bankUnread ? "a dispute on your payment closed. We are checking what the bank already returned to you, and we owe you the rest." : unseen ? "we are checking whether part of your payment already went back to you, and we owe you the rest." : back && back.cents < whole ? `we owe you ${money(back.cents)}. The other ${money(whole - back.cents)} of your payment already went back to you.` : "we owe you your whole payment.";
    const money_ = none || back?.state === "done" ? "your whole payment was refunded." : timed ? `${owe} We send it back ${goesBack} within ${REFUND_DAYS[why]} business days of ${day(ad.endedAt)}. ${SELLER_AD_SEND_EXCEPT} A refund it refuses is still owed to you.` : `${owe} It goes back ${goesBack}, once we approve the refund.`;
    lines = [held ? "Your ad did not start. Write to us about the payment." : `${said} It did not run, and ${money_}`, `Order: ${ad.id}.`];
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
    lines = [breach ? "We ended your ad because it broke the advertising terms. The price is not refunded." : `We ended your ad. ${owe}`, `Order: ${ad.id}.`, `Terms: ${terms}`];
  }
  lines.push(`Questions: ${HELP}`);
  return { to: ad.email, subject, text: `${lines.join("\n\n")}\n\nAgent402, Havok Holdings LLC`, html: `${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}<p>Agent402, Havok Holdings LLC</p>` };
}
