// Privacy policy — a stable URL is required for listing the remote MCP
// connector in Anthropic's directory, and it should be true: this service
// has no accounts, so there is genuinely little to say.
import { PAIR_EXCLUDE_MS } from "./router-people-delivery.js";
import { xReplyWatchPrivacyItem, withXReplyWatchDate } from "./x-reply-watch.js";
import { freePreviewPrivacyItem, withFreePreviewDate } from "./seller-free-preview-legal.js";
import { walletPayPrivacySentence, withWalletPayDate } from "./wallet-pay.js";
import { lastAnswerPrivacySentence, withLastAnswerDate } from "./credits-last-answer.js";
import { a2aPrivacyItem, withA2aDate } from "./a2a-legal.js";
import { receiptLogPrivacyItem, withReceiptLogDate } from "./receipt-log-legal.js";
import { PAYMENT_REFUSAL_RETENTION_DAYS } from "./payment-refusals.js";
import { keepDaysOf as routerCallKeepDays } from "./router-calls.js";
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";
import { legalSummaryBox, legalJumpList, LEGAL_SUMMARY_CSS } from "./legal-summary.js";
import { COMPANY_MAILBOXES } from "./company.js";
import { cdnRumOn } from "./cdn-rum.js";
import { scorecardPublishesTx } from "./scorecard.js";

import { REPO_URL, repoUrl } from "./repo-link.js";
import { DEFAULTS as TRAFFIC_DEFAULTS } from "./traffic-classifier.js";
import { backupKeepDays } from "./backup.js";
import { KEEP_DAYS as DISCOVERY_REFUSALS_KEEP_DAYS } from "./discovery-refusals.js";
import { OPERATOR_ACCESS_KEEP_DAYS } from "./operator-access-record.js";
import { SIGN_IN_RECORD_KEEP_DAYS } from "./sign-in-record.js";
import { WISH_STALE_DAYS, wishRetentionDays } from "./wish.js";
import { DAY_KEY_GONE_MINUTES } from "./wish-day-key.js";
import { demandBoardNotice } from "./demand-text-notice.js";
import { textDateInWords, textDateRecorded, withDemandTextDate } from "./demand-notices.js";
import { auditRetentionDays, AUDIT_SWEEP_MS } from "./memory-retention.js";
import { RECEIPT_STORE_DAYS, RECEIPT_FETCH_DAYS } from "./receipt-store.js";
import { SUBSCRIPTION_RECEIPTS_KEPT } from "./receipt-signing.js";
import { ADDRESS_MAX_AGE_MS, MAX_SEND_FAILURES, RECORD_KEEP_MS } from "./followups.js";
import { creditsPurchasePrivacySentence } from "./credits-purchase-copy.js";
import { withCreditsPurchaseDate, creditsPersonalUsOn, creditsPersonalAllOn, creditsSalesEnabled, creditsHoldersServed, withCreditsSalesDate, withConnectorDate, mcpOAuthSwitch, creditsConnectorOn, CONNECTED_APP_KEEP_DAYS, refusedSetIsProgramOnly, creditsCryptoOn } from "./credits-sales.js";
import { starterPrivacyText } from "./credits-starter.js";
import { signInLifeWords, sessionIdleWords, sessionMaxWords, lowBalanceRuleWords, revealKeepWords, revealCookieWords } from "./credits-figures.js";
import { IDEM_TTL_MS } from "./idempotency-store.js";
import { BROWSER_SESSION_LIMITS } from "./tools/browser-session.js";
import { WINDOW_MS as LATE_SETTLE_WINDOW_MS, MAX_AGE_MS as LATE_SETTLE_MAX_AGE_MS } from "./late-settlements.js";
import { WINDOW_MS as SETTLE_FAILURE_WINDOW_MS } from "./gateway-settle-breaker.js";
import { settledHoldText, settledValidityHoldText, CONSUMED_VALIDITY_MARGIN_MS } from "./replay-guard.js";
import { gatewayOfferPublic } from "./gateway-nanopayments.js";
import { SHARE_TTL_DAYS, TOMBSTONE_DAYS, answerShareEnabled, sharePagesMayBeLive } from "./answer-share.js";
import { firstCallAllowanceEnabled } from "./first-call-allowance.js";
import { linkIdentityPerkEnabled } from "./link-identity.js";
import { returningWalletEnabled, returningWalletDataHandling, WALLET_HINT_HEADER } from "./returning-wallet.js";
import { upstreamKeyPrivacyItem, withUpstreamKeyDate } from "./upstream-key.js";
import { requestBoardPrivacyItem, withRequestBoardDate } from "./request-board-legal.js";
import { sponsoredPrivacyItem, withSponsoredDate } from "./sponsored-listing-copy.js";
import { sellerAdsShown } from "./sponsored-switch.js";
import { PAGE_VIEW_COUNT_PRIVACY } from "./ad-audience-copy.js";
import { activityOn } from "./listing-activity.js";
import { ACTIVITY_PRIVACY } from "./listing-activity-copy.js";
import { weeklyNotePrivacyItem, weeklyNoteRetentionSentence, weeklyNoteSearchersSentence, firstSaleBuyersSentence, searchCountsAppearIn, withWeeklyNoteDate } from "./seller-weekly-note-legal.js";
import { newsletterPrivacyItem, newsletterCounterWords, newsletterRetentionSentence, addressFormsWords, newsletterMailProviderWords, newsletterConsentWords, withNewsletterDate } from "./newsletter-copy.js";
import { formInboxPrivacyItem, formInboxRetentionSentence, withFormInboxDate } from "./form-inbox-copy.js";
import { blockingDomainsPrivacyItem, withBlockingDomainsDate } from "./blocking-domains-copy.js";
import { lifetimeMs as priceWebhookLifetimeMs } from "./price-webhooks.js";
import { onrampConfig } from "./onramp-session.js";
import { COIN_ALERT_DAYS } from "./coin-alert-switch.js";
import { POLICY_ALERT_DAYS } from "./policy-alerts.js";
import { directUpstreamPrivacyText, directUpstreamThirdPartyText, directUpstreamLocationText, withDirectUpstreamDate } from "./gateway-direct-upstream.js";
import { taskRetentionPublic } from "./mcp-tasks.js";
import { solanaActivityStoreEnabled, solanaActivityMaxWallets, SOLANA_ACTIVITY_KEEP_DAYS } from "./solana-activity-store.js";
import { evmActivityStoreEnabled, evmActivityMaxWallets, EVM_ACTIVITY_KEEP_DAYS } from "./evm-activity-store.js";
import { oneHopPublicBounds } from "./sanctions-screen.js";
import { companiesHouseEnabled } from "./companies-house-switch.js";
import { sanctionsGeoBlockEnabled, recordedAddedCountries } from "./sanctioned-regions.js";
import { providerRegionsEnabled } from "./provider-regions.js";
import { lightningAnyEnabled } from "./lightning-config.js";
import { endedRecordRetentionPublic, offerRetentionPublic } from "./mpp-subscription-retention.js";
import { representativesText, withRepresentativesDate } from "./privacy-representatives.js";
import { BREACH_NOTICE_SENTENCE } from "./breach-notice.js";
import { publicIndexPrivacyText, publicIndexNoSaleText, withPublicIndexDate, PUBLIC_INDEX_ANCHOR } from "./facilitator-public-index.js";
import { referralOffered } from "./referral-gate.js";
import { LEGAL_ENTITY_NAME, FORMER_LEGAL_NAME } from "./legal-entity.js";
import { walletSignInEnabled } from "./wallet-sign-in.js";
import { STATEMENT_WALLET_HEADER, STATEMENT_PROOF_HEADER } from "./spend-statement-names.js";
import { webBotAuthEnabled } from "./web-bot-auth.js";
import { awsMarketplaceOffered, RECENT_BUYERS_MAX } from "./aws-marketplace-gate.js";
import { AWS_UNANSWERED_KEEP_DAYS } from "./aws-unanswered.js";
import { aiEventsEnabled, exceptionEventsEnabled } from "./posthog-observability.js";
import { GOOD_READ_MAX_MS, SETTLED_MARK_MS, COVER_WALLETS_MAX, sharedWindowMs } from "./inflight-cover.js";
import { buyerOriginOn } from "./buyer-origin.js";

// How long a kept balance read is used, and how long a wallet's settled mark
// lasts in the shared store (src/inflight-cover.js).
const COVER_KEEP_MINUTES = Math.round(GOOD_READ_MAX_MS / 60_000);
const COVER_IDLE_MINUTES = Math.round(GOOD_READ_MAX_MS / 60_000);
// A stopped server's reservation is pruned once it is older than the shared
// window, at the next write or read of that wallet's window; with none, the
// window's key expires one window after its last write, which can renew it
// while the reservation is inside the window: twice the window at most.
const COVER_RESERVATION_MAX_MINUTES = Math.round((2 * sharedWindowMs()) / 60_000);
const COVER_SETTLED_MARK_MINUTES = Math.round(SETTLED_MARK_MS / 60_000);
const DAYS = (ms) => Math.round(ms / 86_400_000);
// The region block's country set (src/sanctioned-regions.js). By default every
// refused country is under a comprehensive US sanctions program, and the
// sentences here say so. With a country outside those programs on the
// operator's list (SANCTIONS_GEO_COUNTRIES) the personal-use sentences say
// "we do not serve", as /terms does, and a country whose paid refusals are
// recorded as a program country's are (recordedAddedCountries) is named
// beside the sanctions record: no sentence calls an added country sanctioned.
const refusedRegionsWords = () => (refusedSetIsProgramOnly() ? "under U.S. sanctions" : "we do not serve");
const recordedAddedNames = () => {
  const name = (c) => { try { return new Intl.DisplayNames(["en"], { type: "region" }).of(c) || c; } catch { return c; } };
  const a = recordedAddedCountries().map(name).sort();
  return a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`;
};
// Where personal-use credits read the visitor's country (src/credits-sales.js):
// only while they are sold, and as each switch sells them.
const personalWhereClause = () => (creditsPersonalAllOn()
  ? `to offer credits for personal use outside the regions ${refusedRegionsWords()} and, kept with the checkout that offers it, as evidence of where a buyer is for tax, `
  : creditsPersonalUsOn() ? "to offer credits for personal use only in the US (kept with the checkout that offers it), " : "");
// While the USDC method is on offer the same locations also decide whether a
// checkout offers it (cryptoLocationSentence), so the sentence drops "only".
const personalDecideSentence = () => (creditsPersonalAllOn()
  ? ` The country you connect from and the billing country are kept as the evidence of where you are for tax, and decide ${creditsCryptoOn() ? "" : "only "}that personal-use credits are not sold in a region ${refusedRegionsWords()}.`
  : creditsPersonalUsOn() ? " The country you connect from, the billing country and, when a card pays, the country that issued it decide whether you can buy for personal use." : "");
// Where the credits checkouts read location to decide a payment method
// (src/credits-crypto-region.js). The visitor's region is read for the
// checkout and not kept (cryptoWhereClause, in the sentence about the
// network's location headers), and the billing locations on record are read
// beside it: both only while CREDITS_CRYPTO offers the method. A top-up
// billed in New York leaves that state's code on the balance's record
// whatever that switch reads (src/credits.js topUp), so its sentence prints
// while credits are on sale; the record a key is reduced to drops the code
// (reducedCreditRecord). This text carries CREDITS_SALES_TERMS_DATE.
const cryptoWhereClause = () => (creditsCryptoOn() ? "to decide whether payment in USDC is offered at a credits checkout, " : "");
const cryptoLocationSentence = () => (creditsSalesEnabled()
  ? `${creditsCryptoOn() ? " Whether payment in USDC is offered at a credits checkout follows where you connect from and the billing state or ZIP code on record for your account's balances." : ""} A top-up billed in New York leaves that state's code on the balance's record, kept until that record is reduced as Retention describes, because the payment methods a checkout offers can depend on the billing locations on record for an account.`
  : "");

// The page-speed beacon's sentence (src/cdn-rum.js), printed only while
// CF_WEB_ANALYTICS_TOKEN holds a site token. What Cloudflare collects and keeps
// is said as Cloudflare's own Web Analytics pages state it.
const PAGE_SPEED_TEXT = `If you open one of our pages from outside the European Union, the European Economic Area, the United Kingdom and Switzerland, the page also loads Cloudflare Web Analytics, which Cloudflare runs for us to measure how fast our pages load. It records the page you opened, the page that linked to it, your country, your device type, browser and operating system, and the page's load and performance timings. Cloudflare states that it collects these without cookies or any other storage in your browser and does not use your IP address, your browser's user agent or any other data to fingerprint you for its analytics, and that it keeps the full measurements for seven days and then a sample of about a tenth of them, which we can read for six months. It does not load for a visitor in those regions, when your browser's time zone is in Europe or Cloudflare cannot tell your country, when your browser sends the Global Privacy Control signal or you chose "No thanks" under "analytics choices", on a page whose address is a private link or can carry one, or when the address of the page or of the page that linked to it has a query string or a fragment. If you choose "No thanks" on a page where it has already loaded, that page sends Cloudflare nothing more.`;

export function privacyPage(baseUrl) {
  const title = "Privacy - Agent402";
  // While credits are sold they are managed by an email sign-in, so "no
  // accounts" is scoped to paying from a wallet (the page body says the same).
  const description = `Agent402's privacy policy: no accounts${creditsHoldersServed() ? " to pay from a wallet" : ""}, Google Analytics (advertising features off), an analytics cookie choice you can change. What we process, why, how long we keep it, and how to have it erased.`;
  const canonical = `${baseUrl}/privacy`;
  // The recorded moment from which the paid demand report may show request text, or null.
  const demandTextSince = textDateRecorded();
  // The Circle Gateway batched option, read from the live offer every other
  // surface reads (src/gateway-nanopayments.js): its sentence and the scoping
  // of the on-chain sentences appear only while it is offered.
  const gatewayBatched = !!gatewayOfferPublic();
  // Sales through a referral network's links (src/referral-gate.js): the
  // sentences about that channel appear only while this server has it.
  const referralOn = referralOffered();
  // A monitor subscription's kept period receipts (src/receipt-signing.js
  // appendPeriodReceipt): the same words on the card and the MPP record.
  const periodReceipts = `the signed receipts of its ${SUBSCRIPTION_RECEIPTS_KEPT} most recent paid periods (each a record of SHA-256 digests, the amount and the payment reference, kept with the period's statement, which names the subject and the period)`;
  const walletSignInOn = walletSignInEnabled();
  // The UK company register tools (src/companies-house-switch.js): the
  // sentences naming Companies House appear only while the tools are offered.
  const companiesHouseOn = companiesHouseEnabled();
  // PostHog model-call and error events (src/posthog-observability.js): each
  // sentence renders only while its switch is on.
  const aiEventsOn = aiEventsEnabled();
  const exceptionEventsOn = exceptionEventsEnabled();
  const webBotAuthOn = webBotAuthEnabled();
  // The AWS Marketplace front door (src/aws-marketplace-gate.js): its sentence
  // renders only while the gate is configured.
  const awsOn = awsMarketplaceOffered();
  // The region block (src/sanctioned-regions.js): the location sentences
  // follow the same switch /terms reads.
  const geoBlockOn = sanctionsGeoBlockEnabled();
  // Countries the operator added whose paid refusals are recorded (none by
  // default): named in the two sentences that say what a refusal keeps.
  const addedRecorded = geoBlockOn ? recordedAddedNames() : "";
  // The places OpenAI or Anthropic does not serve (src/provider-regions.js).
  const modelRegions = providerRegionsEnabled();
  // Job and task results, and the funding screen's bounds, as the server runs
  // them (src/mcp-tasks.js, src/sanctions-screen.js).
  const jobs = taskRetentionPublic();
  const oneHop = oneHopPublicBounds();
  // An ended MPP subscription's reduced record, as the engine keeps it
  // (src/mpp-subscription-retention.js).
  const mppSub = endedRecordRetentionPublic();
  const mppOffer = offerRetentionPublic();
  // Shared answers and the first-call allowance each ship behind a switch:
  // their lines appear only while the switch is on. The shared-answer line
  // also stays, in the past tense, while pages made under the switch may
  // still be served after it is turned off.
  const sharesOn = sharePagesMayBeLive();
  const sharesOffered = answerShareEnabled();
  const allowanceOn = firstCallAllowanceEnabled();
  // The Link attestation clause rides the allowance's line, only while both
  // switches are on (src/link-identity.js).
  const linkPerkOn = allowanceOn && linkIdentityPerkEnabled();
  // The returning-wallet price (src/returning-wallet.js) ships behind a
  // switch: the wallet header's clause appears only while it is on, in the
  // words the service manifest's data handling prints.
  const walletHint = returningWalletEnabled() ? returningWalletDataHandling() : null;
  // A facilitator that publishes the settlements it relays, on the chains
  // FACILITATOR_PUBLIC_INDEX_CHAINS lists: disclosed only while it applies,
  // and the no-sale line is then scoped to this list. While it renders, the
  // printed date is the later of the page's own and the disclosure's
  // (FACILITATOR_PUBLIC_INDEX_SINCE, withPublicIndexDate).
  const publicIndex = publicIndexPrivacyText();
  // The direct inference upstream (src/gateway-direct-upstream.js): its
  // sentence, its Third parties item (DIRECT_UPSTREAM_NAME and
  // DIRECT_UPSTREAM_POLICY_URL, escaped) and the location sentence's
  // exception render only while it is configured, and the printed date then
  // moves to DIRECT_UPSTREAM_SINCE once reached (withDirectUpstreamDate).
  const directUpstream = directUpstreamPrivacyText();
  const directUpstreamParty = directUpstreamThirdPartyText();
  const directUpstreamWhere = directUpstreamLocationText();
  // Our EU and UK representatives (src/privacy-representatives.js): each
  // sentence renders only while its setting is set, never a placeholder, and
  // the printed date then moves to its "since" once reached.
  const representatives = representativesText();

  const extraCss = `
.pv-wrap{max-width:760px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.pv-updated{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);margin:0 0 var(--sp-6)}
.pv-body p,.pv-body li{font-size:var(--fs-prose);line-height:1.6;color:var(--muted)}
.pv-body p{margin:0 0 var(--sp-3h)}
.pv-body ul{margin:0 0 var(--sp-4h);padding:0 0 0 var(--sp-5)}
.pv-body li{margin-bottom:var(--sp-2)}
.pv-body h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:var(--sp-7) 0 var(--sp-3h);color:var(--ink)}
.pv-body a{color:var(--accent);text-decoration:none}
.pv-body a:hover{text-decoration:underline}
.pv-body b,.pv-body strong{color:var(--ink);font-weight:600}
.pv-body i{font-style:italic}
.pv-body code{font-family:var(--font-mono);font-size:var(--fs-sm);background:var(--panel);color:var(--on-panel);padding:var(--sp-0h) var(--sp-2);border:1px solid var(--hairline)}
`;

  const body = `
<div class="pv-wrap ml-col">
<section>
<h1 class="ml-h1-display pv-h1">Privacy policy</h1>
<p class="pv-updated">Agent402 (agent402.tools), last updated 2027-01-01.</p>
<!--lg-top-->
</section>

<section>
<div class="pv-body">
<p>Agent402 has no accounts${creditsHoldersServed() ? ` (a prepaid credits balance is managed by signing in with the email it was bought with, <a href="#credits-sign-in">described below</a>)` : ""}. Pages run a first-party page counter
(PostHog, served from our own domain). It records page views, page leaves (time on the page and how far
you scrolled) and page load timings (web vitals), with your browser, user agent string, operating system,
device type, screen and window size, browser language and time zone, the page address with any query
string cut to its <code>utm_*</code> campaign parameters, and the address of the page that linked you here,
cut the same way. On the home page it also notes which pay door you open (card, wallet or local install), by
that name only. When that page belongs to an AI assistant on a fixed list of sites, the counters (this one and
Google Analytics below) also note the assistant's name. It keeps nothing in your browser (no cookie, no storage, not even a per-visit id), so each
page view stands alone; our server relays the
events and forwards only their body and content type, so your IP address is not passed on to the
analytics provider.${sellerAdsShown() ? ` ${PAGE_VIEW_COUNT_PRIVACY}` : ""}${activityOn() ? ` ${ACTIVITY_PRIVACY}` : ""} Our page counter keeps no session replay and does not record what you type or what a page shows you, beyond the titles of public pages. Besides the pay doors above, it notes when you press a button to buy a report, start a monitor or sign up for an alert, and which kind. If a script fails on a public page, it also sends us the error message, where in the code it happened and the page's address, cut the same way. Pages also run
<b>Google Analytics</b> (advertising features off) to count visits, see how people find the site and count clicks that start a report or monitor checkout (the product name only, never what you type), and count the steps of the phone setup on /start (that a step was shown or a copy button was used, never what was copied). It sets two measurement cookies
(<code>_ga</code> and <code>_ga_&lt;id&gt;</code>, the second named for our measurement id) and Google receives your IP address and browser details under
<a href="https://policies.google.com/privacy" rel="noopener">Google's privacy policy</a>. Advertising
features, ad personalization and Google signals are off; Google Analytics keeps its event and user data for 2 months. If you
are in the European Union, the European Economic Area, the United Kingdom or Switzerland, neither Google Analytics nor the page counter loads until you choose "Allow" in the strip at the bottom of the
page: nothing is sent to Google and nothing is counted before that. We tell from your browser's time zone, or,
when that is not European, from the country our network provider reports for the request, which we read once
for that answer and do not keep. Your choice is kept in your browser. Wherever you are, you can make or
change that choice at any time with "analytics choices" at the foot of the page, unless your browser sends the Global Privacy Control signal:
then neither counter loads and you are not asked. We do not read the older Do Not Track setting, which has no agreed meaning; Global Privacy Control is the signal we honor. Pages whose address is itself a private
link (a paid report, a receipt, a shared answer, a signed alert or manage link) do not load Google Analytics. ${addressFormsWords()}; a card purchase gives us the email you enter at checkout. Everything we
keep, and for how long, is listed below, including the backups of it. The providers that receive it and how
the stores are protected are summarized at <a href="/trust">/trust</a>. A business that sends personal data
through the service can ask for our Data Processing Addendum at <a href="mailto:${esc(COMPANY_MAILBOXES.operator)}">${esc(COMPANY_MAILBOXES.operator)}</a>. The entire server is <a href="${REPO_URL}" rel="noopener">open source</a>,
so every claim below is verifiable in code.</p>

<h2 id="what-we-process">What we process, and why</h2>
<ul>
  <li><b>Tool inputs.</b> The data you send to a tool (text to hash, a URL to render, …) is processed
  in memory to compute the response. It is not stored, except in these cases:
  <ul>
    <li>the <code>/api/memory</code> tools, whose purpose <i>is</i> storage (see below);</li>
    <li id="browser-sessions">a <code>browser-session</code> keeps, in memory only, the open page with the site's own cookies and storage, any text you
    typed into it and its history, tied to a hash of the paying wallet (never the address), until the session ends: when
    you close it, after ${Math.round(BROWSER_SESSION_LIMITS.idleMs / 60000)} minutes without a step, or at ${Math.round(BROWSER_SESSION_LIMITS.lifetimeMs / 60000)} minutes at most; the page and all of it are then
    discarded. An ended session leaves a record of the wallet hash and why it ended for ${Math.round(BROWSER_SESSION_LIMITS.tombstoneMs / 60000)} minutes, so
    its next step can say so. Typed text is never logged or echoed (an answer gives only its length). A step's answer,
    a screenshot included, is kept like any paid answer (below);</li>
    <li>when a tool fetches a URL you name, the host name in it (never the path, the query or who asked)
    is counted per minute, so we can answer a site that asks how often we called it; the counts are
    deleted after two days;</li>
    <li>some tools that read public data cache their answer for between one minute and one day, keyed
    by the input that produced it (a domain, a place name, a URL), so a repeat call is faster;
    identical repeat calls to the AI gateway, identical retries carrying an
    <code>Idempotency-Key</code> (or the x402 payment-identifier), and the JSON answer of a call paid
    with a signed EVM x402 payment (keyed by that payment's nonce, so a re-sent copy is answered without
    a second settlement; not on identity-bound routes such as memory, on routes with a lasting effect,
    or for streamed calls) are cached for up to ${Math.round(IDEM_TTL_MS / 60000)} minutes. The details of a settled payment may be public on its network. Until that answer is deleted, anyone who sends the same payment again with the same input can get it. If the call was sent with an <code>Idempotency-Key</code>, sending the payment again without that key does not get the kept answer. A kept answer over 1 MB may also be stored as an encrypted copy in object storage at our hosting provider, so it can be sent again if our server restarts. The key to a copy is kept apart from it, in our shared store, and expires when the answer does; without the key the copy cannot be read. The copy is then deleted within minutes, or at the latest by the storage's retention rule within two days of being stored;</li>
    <li id="page-runs">when you run a tool from one of our pages with your credits, we keep the answer for up to 10 minutes (a file
    for about three), so the same run can show it again. For 24 hours we also keep a one-way hash of the run, with the time,
    what it cost and whether its answer was sent;</li>
    <li>a search on <code>/api/find</code>, <code>/.well-known/search</code> or the connector's <code>catalog.find</code> that finds no
    matching tool, a step of a longer search that no tool here matches well (in your words), the name of a part of a task no tool here does when a search asks for it (in our words, never yours),
    and a request sent to <code>/api/wish</code>, is kept as text on our demand board, with any context you add. We never keep your IP address with it.
    To count separate callers we keep a code made from the address and a random key that is new each day. We delete the
    key within ${DAY_KEY_GONE_MINUTES} minutes of the end of that day (UTC), or when our server next starts if it is down then, and after that
    the code can't be traced back to the address. We delete the text, context and code ${wishRetentionDays()} days after the
    request was sent. After that we keep only its counts, under a keyed hash of the text (never the text)${demandTextSince === null ? `;
    an entry leaves the board after ${WISH_STALE_DAYS} days without a repeat;` : `. ${demandBoardNotice({ since: textDateInWords(demandTextSince), staleDays: WISH_STALE_DAYS, help: COMPANY_MAILBOXES.operator })}`}</li>
    <li>for a search on <code>/api/find</code>, <code>/.well-known/search</code> or the connector's <code>catalog.find</code>, we add one to
    that day's count for its topic, from a fixed list in our own words, and for whether a tool matched. We keep only those
    numbers, never your words or anything about who searched, and they can appear in ${searchCountsAppearIn()}.${weeklyNoteSearchersSentence()} Add <code>record=false</code> to such a search (<code>record: false</code> on the connector) and we do not put its words on our demand board, count its topic or add to a seller's total. We still count it in our overall totals and request limits, and may hold its answer for a minute to speed up repeats. It does not apply to <code>/api/wish</code>. We delete each day's numbers after ${wishRetentionDays()} days;</li>
    <li>a call sent with <code>Prefer: respond-async</code>, and a long call the MCP connector runs as a
    task or answers with a link, keeps its result (up to ${jobs.maxSize}, or ${jobs.mediaMaxSize} for a generated video or image) under the job or task id so you can fetch it, and a random key
    for the run that the sales ledger also books on the sale made for it, so a run a restart cut off can be checked
    against its own sale; the record is deleted ${jobs.keptFor} after the job was created, and until then anyone who has a result's link can open it. It is stored in the state database, so a nightly backup
    made inside that time copies it (see Backups below);</li>${a2aPrivacyItem()}${receiptLogPrivacyItem()}
    <li>a job or task you start with a job-done notice keeps what the notice needs in the server's memory only,
    never in the job record, the state database or a backup: a notify URL (the <code>X-Agent402-Notify-Url</code>
    header, or the connector's <code>org.agent402/notify-url</code>), or, for a job paid with a card-credits key
    that asks for one (<code>notifyEmail</code> or the <code>X-Agent402-Notify-Email</code> header), the email
    address that balance's card purchase gave us, where its receipts already go; a notice is never sent to any other
    address, so no new address is collected for it. Both are optional and used only to send that one notice. Each is
    deleted once its notice is sent or given up, the job is canceled, or the job's record expires (${jobs.keptFor}
    after it was created), whichever comes first. The notice names the job's id and final status (and, for an email,
    the link to a completed result), never the result itself or who asked. An email notice is sent through the same
    transactional email provider as our other mail (ZeptoMail, with Resend as a fallback); to keep it from reaching
    an inbox that did not ask, the server counts recent notices per address and per client address under a keyed
    hash (never the address itself) for one day. The provider keeps its own delivery log of each message, the address
    included, under its own retention: ZeptoMail states it stores email logs for 60 days, and Resend that it retains
    email data for 30 days. Each notice email carries a link to a page whose button stops all job-done email to that
    address (opening the link alone changes nothing); pressing it, or a mail app's one-click unsubscribe, stores a
    keyed hash of the address (never the address) on a stop list, kept for as long as job-done notices are offered so
    the stop lasts, and checked before every notice email; a nightly backup made in that time copies the list (see
    Backups below);</li>
    <li id="payee-screen">an address sent to <code>/api/payee-screen</code> (the sanctions check our local install
    makes before it pays another seller from your wallet) is read against the OFAC SDN list and not kept; the
    answer is only whether it is listed, and nothing about who asked is stored beyond the in-memory rate limit;</li>
    <li id="install-id">our local install (the <code>agent402-mcp</code> package) makes a random install id on your
    computer, tied to no wallet, key, email or address, and sends it only to us, only with the seller checks it
    makes before paying another seller. We never store the id itself: each check is counted in
    our product analytics (PostHog) with the kind of check and a one-way digest of the id, never the seller looked
    up, so we can tell whether an install is used on more than one day. Setting <code>AGENT402_TELEMETRY=off</code>
    means the id is never made or sent. The record of payments that install makes stays on your computer;</li>
${onrampConfig() !== null ? `<li id="onramp-session">a request for a one-time link to buy USDC, sent to <code>/api/onramp-session</code> by you,
    your agent or our local install (a payment refused because its wallet holds too little, and our pages, offer it),
    carries one wallet's public address and its network. A link is made only for a wallet that proves it holds the
    address: the request is answered with a one-time message naming that address, and the wallet signs it and sends it
    back. We pass that address, the network and the asset (USDC) to
    Coinbase only to make the link, and send Coinbase nothing else about you, not your IP address. We do not keep the
    address, the signed message or the signature: they are not logged, counted or stored. To refuse a signed message
    sent twice, we keep a one-way digest of its one-time code, which names no wallet, until the message expires (at most
    six minutes). A refused payment's answer that offers the link repeats the paying
    wallet's address to the caller that sent the payment and is not kept either. Coinbase asks you to sign in to a
    Coinbase account, or to create one; that account and what you enter on Coinbase's page are covered by Coinbase's
    own privacy policy;</li>` : ""}
    <li id="local-card">card payments you turn on in our local install run through your own Link account on your
    computer, and no card or Link account detail reaches us;</li>
    <li>for a decision bought on <code>/api/decide</code>, we keep the task you describe, the plan we
    returned, the paying wallet and any feedback you report on its steps, for 30 days;</li>
    <li>a registration on <code>/api/price-webhook</code> keeps the URL you register, the tools it watches
    and a keyed digest of the registrant (the paying wallet or key, or the client address on a server that
    takes no payment; never the wallet or the address itself), and nothing else about the caller in that
    record, until the subscription ends (${Math.round(priceWebhookLifetimeMs() / 86_400_000)} days after the registration or its last renewal) or is
    removed, an ended one being deleted the next time the server takes a registration or restarts; a delivery sends your
    receiver the price changes and the subscription's id, never who registered it;</li>
    <li>a coin price alert made on <code>/api/coin-alert</code> keeps the URL you register, the coin, the level,
    whether the price was above it and the same keyed digest of the registrant, until the alert is delivered, its
    delivery is given up, you cancel it or ${COIN_ALERT_DAYS} days pass (up to seven days more for a delivery still
    being tried), an ended one being deleted the next time alerts are checked or made;</li>
    <li>a policy change alert made on <code>/api/policy-alert</code> keeps the URL you register, the site, the
    topics, the policy values last read from the site's pages and the same keyed digest of the registrant, until you
    cancel it or ${POLICY_ALERT_DAYS} days pass, an ended one being deleted, with any delivery still being tried, the next
    time alerts are checked or made; a delivery sends your receiver the changed values and the alert's id, never who
    registered it. A data request by wallet erases these subscriptions (and the price and coin ones) by that digest;</li>
    <li>for a paid call, the sales ledger keeps the tool's name and a SHA-256 hash of the response we
    served, so a receipt can prove what was delivered; the response itself is not kept. It also keeps
    how the call arrived: through our hosted MCP connector, from one of our client packages (its name
    and version, the first word of the User-Agent it sends), from a client whose User-Agent names the
    Bazaar discovery service, or as any other HTTP request${buyerOriginOn() ? `; and, for a call paid from a wallet or with
    credits, a short name of our own for the site or client it came from when its Referer or Origin host
    or its User-Agent matches one we list, else "checker" when its User-Agent says it checks services,
    else "direct" (never the header itself), a recurring
    subscription's every payment keeping the name its first payment got` : ""}. Beside it we count, per day and per those
    same arrival paths, the requests to paid tools that carried no payment, the payment requests we
    answered, the payments tried and settled and the refusal reason of each one refused, together
    with the kind of client the User-Agent names (for example curl or a browser), the kind of page
    the Referer names (for example a search engine; never the page or its host) and which of our
    discovery documents (llms.txt, openapi.json and the like) the same caller read before. That last
    link is held in memory for six hours under a keyed hash of the caller's address, never the address,
    and is never written anywhere; the rest are counts only, kept with the daily traffic statistics;</li>
    <li>when a paid call paid from an EVM wallet or over Tempo carries a signed receipt, we keep that
    receipt (the tool, its route, the price, the rail, chain and transaction, the paying wallet, and
    SHA-256 hashes of the request and the response, never their content) so the paying wallet can
    export it in its <code>/api/audit-report</code>. Three things open that wallet's calls: a payment
    from the wallet to <code>/api/audit-report</code>; or, at <code>/api/spend-statement</code>,
    a one-time EVM wallet signature over that request, with the wallet named in the
    <code>${STATEMENT_WALLET_HEADER}</code> header and the signature in
    <code>${STATEMENT_PROOF_HEADER}</code>, or a wallet session where wallet sign-in is on. <code>/api/spend-statement</code> takes no payment. A credits key opens only its own charges
    there, to whoever presents it. A used signature is remembered as its wallet, our host name and its
    time, in this server's memory (at most 20,000 at once) and, as a one-way hash of those three, in our
    shared Redis store, each until its five-minute window closes, so it cannot be used twice on any of our
    servers. To bound how often one account's statement is read, the statements read for a wallet or a
    credits key are counted per minute and per hour in the same store under a one-way hash of the wallet
    or the key's id (never the wallet or the key), each count deleted when its hour ends.
    Each kept receipt is deleted ${RECEIPT_STORE_DAYS} days after it was issued;</li>
    <li>when a paid answer is streamed, we keep its signed receipt (the same fields) under a random
    token that only that answer's response head names, never under its settlement (a transaction is
    public), so it can be fetched at <code>/api/receipt/</code> only with that token; it is deleted
    ${RECEIPT_FETCH_DAYS} days after it was issued;</li>
    <li>to count how many separate operators pay us, we look up public records about a paying wallet:
    its primary name on Ethereum or Base when the name's own address record is that wallet, or the
    seller whose own payment offer names it as the receiving address. The result is held in memory for
    up to seven days and only counts of operators leave it;</li>
    <li>for each call to route-and-execute or one of its tiers, we keep a private record of the time, the
    tier, the HTTP status, the price, rail and network when the call was charged, the paying wallet address
    the payment names or, for a call paid with prepaid credits, the credits key's id (kept whether or not the
    call was charged), and what the run did: which of our tools served it, or the host of the outside seller
    bought from, the chain, and whether it delivered or its answer was withheld; never the request, the task text or the seller's answer.
    Only the operator sees it, and each record is deleted ${routerCallKeepDays()} days after the call (see
    Backups below)${firstSaleBuyersSentence() || ";"}</li>
    <li>when the router withholds an outside seller's answer because it appears to hold personal data about an
    individual, we keep a private record of the seller's host, the time and a keyed hash that stands for whoever
    made the call: the wallet, the credits key's id or, when the call shows us neither, the IP address (this record
    never holds any of these themselves). For up to ${Math.round(PAIR_EXCLUDE_MS / 86_400_000)} days the router does not buy from that seller for that
    payer, and the record may count toward whether the router stops buying from the seller. It never holds the request
    or the answer, and it is deleted after ${Math.round(PAIR_EXCLUDE_MS / 86_400_000)} days (see Backups below). A separate note of the seller's
    host and route, the network, the time and the kind of match, with no payer, is kept for our operator. When the router sends a seller a payment and
    the call delivers nothing, the amount is counted against that seller under the same keyed hash while we check
    whether the payment was taken and, when we count it as taken, for 24 hours, to limit how far one buyer's calls
    can stop the router buying from it for everyone;</li>
    <li>a verdict you leave on a paid call through <code>/api/feedback</code>, including the reason
    you write, is kept with that call's transaction id and is never published; the reason is kept in that
    record only, never copied into our logs;</li>
    <li>if you ask for an attestation on <code>/api/attest</code> (the request itself is the choice; nothing
    is attested unless you ask), we write a permanent, public record on the Base blockchain naming your
    wallet, the tool, the SHA-256 digest of the answer, the settlement transaction, the time and the price.
    A blockchain record cannot be changed or deleted, by us or anyone, so an erasure request cannot reach it;</li>${allowanceOn ? `
    <li>the first-call allowance (a wallet's first paid call on an eligible tool served without
    charge, so each wallet gets one free first call) keeps the address of each wallet granted one,
    without expiry, so the same wallet is never granted twice, and a daily count of grants per client
    address, kept under a keyed hash of the address (never the address itself) and deleted after two days${linkPerkOn ? `.
    A Link agent attestation token sent with such a call (<code>Authorization: PrivateToken</code>) is checked
    against Link's public keys and used once: we keep only its SHA-256 digest, for up to 400 days, so it is
    never counted twice; the token does not say who sent it, and the token itself is not stored or logged` : ""};</li>` : ""}${sharesOn ? `
    <li>a call to <code>/api/answer</code> (web.answer) made with <code>share=true</code>${sharesOffered ? `, and only
    such a call, publishes its question, its answer and the cited sources (URL and snippet) as a page at an
    unguessable address under <code>/answers/</code>, with a preview image. Sharing is off unless the
    caller asks for it, and the page is written only after the call is paid.` : ` while sharing was
    offered, and only such a call, published its question, its answer and the cited sources (URL and
    snippet) as a page at an unguessable address under <code>/answers/</code>, with a preview image,
    written only after the call was paid. No new pages are made now; each page already made stays at
    its address until it expires.`} We keep those fields and
    the dates it was made and expires, never the paying wallet, IP address or any other detail of the
    request. Anyone with the link can read the page; it asks search engines not to index it. It is
    deleted ${SHARE_TTL_DAYS} days after it was made, and its address then answers that it has expired
    for ${TOMBSTONE_DAYS} days, and after that as an unknown address. We may remove a page sooner; its
    address then answers that it was removed.</li>` : ""}
  </ul></li>
  <li><b>IP addresses.</b> Used for rate limiting and in standard operational logs (request path, status
  code) for abuse prevention and debugging. The log line written for a refused payment, and the timing
  line written for each paid call, also hold the payment's network, the route and the first characters of
  the paying address. Other payment log lines name a paying address by its first characters too, except a
  line written when a payment that may be owed back could not be recorded anywhere else: that line holds
  the full address so the payment can be returned. When the onchain data service cannot answer an
  <code>onchain-sql</code> query, the text of that query is written to the same operational log so the
  failure can be reproduced; it is kept with the log and not used for anything else. Most rate-limit counters are kept in process memory for up
  to one hour. The free trial's counters (the <code>?trial=1</code> allowance on the pure-CPU tools, see the
  <a href="/terms">terms</a>) are kept in our Redis store, with the address (for IPv6, its
  /64 prefix) in the counter's key, for one hour, or 24 hours for the per-client daily allowance. We also
  keep keyed hashes of addresses, never the addresses themselves: in daily traffic statistics (request
  classes, paths and User-Agent product names; each day is deleted after ${TRAFFIC_DEFAULTS.retentionDays} days), in a daily count of the
  searches our free search routes turned away under their limits and whether that client was served or
  completed a call later the same day (with the User-Agent's product name; each day is deleted after ${DISCOVERY_REFUSALS_KEEP_DAYS} days), in the record that limits how often a dropped
  connection is excused from payment (24 hours), in the record that an address paid recently, which
  raises its limit on unpaid price quotes (one hour at most), and in the
  record of the use of our own operator console and operator credentials: a sign-in, a sign-out, a read or a change made
  with an operator credential, a passkey added or removed, and a wrong or refused operator credential or passkey (the day,
  the kind of event, a count, the first and last time it happened, where known which credential it was (the name we gave
  it, or that it was the shared one or a passkey) and, for a change, the method and path of the request; and, to spot
  an operator credential used from somewhere new, the countries and a keyed hash of the networks each accepted credential
  was used from; never the
  credential itself; each row is deleted after at most ${OPERATOR_ACCESS_KEEP_DAYS} days), and in the <span id="sign-in-record">record of
  buyer sign-ins</span>: a sign-in code asked for, a sign-in made or refused and a sign-out, on the credits balance page, through
  the connector sign-in and with a wallet, where each is offered, an app connected or disconnected, a credits key
  revoked and an account's sign-ins ended by us
  (the day, the kind of event, whether it succeeded, a count, the first and last time it happened, a keyed hash
  of the account it names (an email, a key's id, a wallet or a connected app; never the account itself) and, where one
  applies, a short reason such as why an app was disconnected; never a code, a token or a session id; each row is
  deleted after ${SIGN_IN_RECORD_KEEP_DAYS} days).
  Requests reach our server through Cloudflare, which adds headers locating the visitor from the IP address
  (country, region, city and approximate coordinates); we read only ${geoBlockOn ? `the country and the region, to
  refuse requests from the countries and regions we do not serve (see the terms)${modelRegions ? ", to leave out an AI model its provider does not offer there or refuse a call that needs it (counted by country, in memory only)" : ""}, ${personalWhereClause()}${cryptoWhereClause()}for the tax record each
  sale keeps (see On-chain payments) and, for the analytics choice above, the country. Apart from that tax record${lightningAnyEnabled() ? " and the record of a bitcoin payment over Lightning" : ""} we do not store or log any of them, with one exception: a request refused from a region
  under U.S. sanctions that carried a payment keeps the country or region code as the reason it was refused, in an
  hourly count, or, when it named a transfer already sent whose sender the chain shows, with that sender (see
  Retention).${addedRecorded ? ` We keep the same for a request refused from ${addedRecorded} that carried a payment.` : ""}` : modelRegions ? `the country and the region, to leave out an AI model its provider does not offer there or refuse a call that needs it (counted by country, in memory only), ${personalWhereClause()}${cryptoWhereClause()}for the tax record each sale keeps (see On-chain payments) and, for the analytics choice above, the country. Apart from that tax record${lightningAnyEnabled() ? " and the record of a bitcoin payment over Lightning" : ""} we do not store or log them.` : `the country and the region, ${personalWhereClause()}${cryptoWhereClause()}for the tax record each sale keeps (see On-chain payments) and, for the analytics choice above, the country. Apart from that tax record${lightningAnyEnabled() ? " and the record of a bitcoin payment over Lightning" : ""} we do not store or log them.`}
  The tollbooth waitlist form is closed, and every record it collected has been deleted from our
  database; those records were never part of our offsite backups.</li>
  <li><b>AI gateway inputs.</b> Prompts and inputs sent to the <code>/v1</code> endpoints (chat in the
  OpenAI, Anthropic and Gemini wire formats, embeddings, images, speech and transcription, including the
  audio you upload) and other AI-proxy tools are <b>forwarded to the upstream model
  provider</b> (OpenAI, or the model operator serving the request via OpenRouter) to generate the
  response, subject to that provider's own privacy terms. We don't store gateway inputs or outputs
  beyond short-lived caches (minutes) that make repeated identical calls cheaper${referralOn ? ", and the answer to a call bought through a referral link, kept with its payment for up to " + Math.round(IDEM_TTL_MS / 60000) + " minutes (see referral links below)" : ""}. For requests served
  via OpenRouter, our account keeps its optional prompt and completion logging off, routes only to
  endpoints that do not train on or publish request data, and does not let OpenRouter use inputs or
  outputs to improve its product. Request metadata such as the model, token counts and cost is still
  recorded for billing and monitoring, without the prompt or completion text. Each request sent
  via OpenRouter, and each image request sent to OpenAI, also carries a one-way keyed digest that stands for the buyer: it holds no wallet address, client
  address or other identity and cannot be turned back into one, and it lets abuse limits apply to one buyer and
  repeated prompts be served from the provider's cache.${directUpstream}</li>
  <li><b>On-chain payments.</b> A per-call x402 or MPP payment carries no card number, name or email.
  A monitor subscription paid over MPP is different: its record holds the paying wallet together with the
  subject you asked us to watch, the email you give for delivery (optional), and a signing key our server
  made for that subscription. Once a period is paid, the record also keeps ${periodReceipts}. A subscription you ask for and do not pay keeps the email, the subject and the key
  while its offer can be paid (${mppOffer.payableMinutes} minutes), and a check that runs every ${mppOffer.sweepMinutes} minutes deletes all three within ${mppOffer.deletedWithin} of your request (a nightly backup made before then holds a copy until that backup is deleted, see Backups below). Your signed authorization lets that key send one payment per period from your
  account, in one token, to our address, up to the subscription price, until the expiry you signed. The
  key is kept only while a later payment can still be taken: it is deleted from our records when you cancel,
  when the expiry you signed passes, or when the subscription ends for any other reason (a nightly backup
  made before then holds a copy until that backup is deleted, see Backups below). When the subscription
  ends, its record is reduced to the subscription's id and product, how it was paid (the payment rail and
  wire), whether it was one of our own test subscriptions, the paying wallet, the key's public
  address, the chain and token, the amount and billing period, the dates, the final state and the reason it
  ended, the last payment's transaction and a marker for a payment whose outcome was never confirmed;
  the email and the subject you asked us to watch are removed, and so are the signed period receipts. A check that runs every ${mppSub.sweepMinutes} minutes
  does this for a subscription that ends on a date, and deletes the reduced record ${mppSub.keepDays} days after the subscription ends.
  Payments settle in USDC on the public Base blockchain (or the other chains listed at <a href="/pricing">/pricing</a>,
  USDG on Robinhood Chain, or MPP on Base, Celo or Tempo) via the x402 or MPP protocol; ${gatewayBatched ? "for a payment settled on chain, " : ""}wallet addresses, amounts, and
  timestamps are public on-chain by the protocol's design, not collected by us. ${gatewayBatched ? "Circle Gateway batched payments are verified and settled by Circle Gateway off chain; the sales ledger keeps Gateway's transfer id for them. " : ""}Payment verification ${gatewayBatched ? "for every other payment " : ""}is
  performed by the payment facilitators (Coinbase CDP and per-chain facilitators, or Tempo's relay). <span id="facilitator-data">A facilitator receives the signed payment and the address of the route it pays for, and it may use what it settles (the paying wallet, the amount, the route and the time) in its own analytics and data products, under its own terms.</span> We
  keep a sales ledger of settled payments (wallet address, amount, chain, transaction id) for accounting
  and for refunding a call that was charged but failed. If we took your payment before the call ran and it then failed, we keep a record for 24 hours after the last try, so the same payment can run the same call again. It holds the transaction, chain, payment receipt (which can name your wallet), how the call ended, the time, and one-way codes of your signature, input and any retry key. It never holds the input or answer. For tax records each sale in that ledger also keeps the
  buyer's country and first-level region (such as a US state): for a wallet payment, as the network that carries our
  traffic reports them for the request; for a card or credits sale, from the billing country and, in the US, the state its
  ZIP code is in. Never the IP address, city or postal code.${walletPayPrivacySentence()}${String(process.env.TEMPO_SESSION_OPERATOR_KEY || "").trim() ? " When you pay from a deposit (an MPP session), we keep the channel's record with our accounting records: the paying wallet, the deposit, the payments you signed and what was used." : ""}${lightningAnyEnabled() ? " For a Lightning payment we keep with our accounting records the invoice, its amount and times, the route it paid for, the country the request came from, a hash of the request and, if you claim a refund, the invoice you give for it." : ""}  The public <a href="/scorecard">buyer scorecard</a> is computed from that ledger and publishes monthly
  counts only (paying wallets, returning wallets, settled payments and amounts by chain), never a wallet
  address; a count under 3 reads <span style="white-space:nowrap">"&lt;3"</span>, and a month with fewer than 3 wallets is withheld.${scorecardPublishesTx() ? " It also links a few sample settlement transactions on public block explorers, which show the paying wallet on chain." : ""}</li>${solanaActivityStoreEnabled() ? `
  <li><b>Solana wallet activity.</b> To draw a Solana wallet's 30-day activity on its chain page, we read the payments that
  wallet received from the public Solana chain, and keep, for up to ${solanaActivityMaxWallets()} wallets, the time, amount and
  sending wallet address of each payment, in our state database, for ${SOLANA_ACTIVITY_KEEP_DAYS} days after it was last written
  (a nightly backup made inside that time copies it, see Backups below). These are public on-chain records, read again
  on the next view once they are deleted.</li>` : ""}${evmActivityStoreEnabled() ? `
  <li><b>EVM wallet activity.</b> To draw a wallet's 30-day activity on an EVM chain page, we read the payments that
  wallet received from that public chain, and keep, for up to ${evmActivityMaxWallets()} wallets across those chains, the block number, time, amount and
  sending wallet address of each payment, whether that sending wallet is one of ours, and the transaction id of payments in the newest and oldest blocks read,
  in our state database (or in a file on the server when it runs without one), for ${EVM_ACTIVITY_KEEP_DAYS} days after it was last written
  (a nightly backup made inside that time copies it, see Backups below). These are public on-chain records, read again
  on the next view once they are deleted.</li>` : ""}
  <li><b>Card purchases (reports, monitors and prepaid credits).</b> Card details are entered on Stripe's
  hosted checkout and processed by <a href="https://stripe.com/privacy" rel="noopener">Stripe</a>; we never see card
  numbers. Stripe gives us the email address you entered, a customer and session id, and the payment
  status. Every card checkout asks for the least location tax needs, your billing country and, where the tax needs it, your
  postal code, never a street address, and lets a business enter its tax ID; Stripe keeps them with the payment (with a
  customer record for a monitor or a credits purchase, and for a report while tax is computed at checkout, so the tax
  authority can confirm a business's tax ID), and we use them for tax records and to treat a business buyer as one. A delivered report is private to its link unless you choose "Make public" on it, which gives it a second, unguessable address that anyone can read and search engines may index (you can make it private again any time, and the report never contains your name or email). We use the email to deliver what you bought and, after a one-off report, for at most two follow-up emails about that purchase (the monitor for the same subject two days later, other reports a week later); you can turn them off at checkout ("No follow-up emails"), and each carries a link that stops them; if a report fails we email you about the refund. The report link, monitor reports and alerts are
  sent through a transactional email provider (ZeptoMail, with Resend as a fallback). Stripe keeps the
  email address with your payment; the report record on our server holds the session id, your input, the
  finished report and the signed receipt we issued for it at delivery (SHA-256 digests of the request and of
  the report, the price and Stripe's payment id), not the email. When the link that brought you here names the site, or the page of ours, it came from
  (a <code>utm_source</code> tag), a card checkout you start carries that name: Stripe's record of the checkout and our sales ledger keep it with
  the sale, so we can count card sales by source (a credits sign-in started from such a link holds the name with the sign-in until it ends, so a purchase made after the emailed link is counted the same way). It is the name of a site we list or of one of our own surfaces (/llms.txt, a 402 answer or /pricing), never anything about you, and nothing is kept in your browser
  for it: the page's links to the report, monitor and credits storefronts carry the tag in their address. The email is kept in the follow-up and monitor records described here,
  and a report that failed on its input (an unknown ticker or company, or an input that is not valid) is counted against a keyed hash of the address (never the address) for 24 hours so
  repeated failures for one buyer stop further charges; a report that failed on our side or at a data source is not counted. Prepaid credits ${creditsSalesEnabled() ? "are sold at /credits, by card or another payment method Stripe offers at checkout" : "are not currently sold"}; for each key
  we keep a hash of the key (never the key), its balance and the calls it paid for, and from its purchase the email, the
  billing country, the postal code when the checkout asked for it and, in the US, the state that ZIP code is in, any business tax ID you enter, your answers to the checkout's ${creditsPersonalUsOn() ? "use (business or personal)" : "business-use"} and
  terms questions, and a keyed hash of Stripe's fingerprint of the card (never the card number or the fingerprint itself), or, for a payment in stablecoins, a keyed digest of the paying
  wallet's address in its place. When a promotion code is applied at checkout, the purchase record also keeps Stripe's id for that code, the amount paid
  and the credits loaded. We use the billing location to
  apply sales tax and VAT, the tax ID to treat a business in the EU or the UK as one once the tax authority confirms it, and keyed hashes of the email and of the card (or the wallet digest) to enforce the
  daily purchase limit.${creditsPurchasePrivacySentence()} The email itself is kept to send the receipts and messages described here${creditsHoldersServed() ? ", as the address you sign in with to manage a balance (described below)" : ""}, and, when an unspent balance is presumed abandoned and reported to North Carolina's unclaimed property program where the law requires it, as the owner's detail in that report and remittance (a balance under the state's aggregate threshold is reported without owner detail).${personalDecideSentence()}${cryptoLocationSentence()}${creditsHoldersServed() ? ` When you ask for a key's unspent balance back, the key's record also keeps the amount refunded, when you asked, and Stripe's id for the refund, so the refund is sent once and can be traced. <span id="credits-sign-in">The purchase email is also how you buy and manage a balance: at <a href="/credits/account">/credits/account</a> you ask for a sign-in code and we send it, with a sign-in link, to the address you enter (a purchase is made signed in, so a first purchase starts the same way, and the answer is the same for every address). The code and the link each work once, for ${signInLifeWords()}; we keep a keyed hash of the code with the address until it is used or expires, and a record that the link was used until it would have expired. Asking for a code sets one cookie, <code>a402_acct_code</code>, limited to /credits/account: it holds a random id that ties the code to this browser, scripts cannot read it, and it lasts as long as the code (${signInLifeWords()}) and is cleared when you sign in. Signing in sets one cookie, <code>a402_acct</code>, limited to /credits/account${creditsSalesEnabled() && mcpOAuthSwitch() ? " and to /oauth (the connector sign-in described below)" : ""}: it holds a random session id and scripts cannot read it. On our server we keep a hash of that id with your email and the time you signed in (a new key is issued only within ten minutes of it), and the session ends after ${sessionIdleWords()} without use, after ${sessionMaxWords()} at most, or when you sign out. Starting a purchase sets one more cookie, <code>a402_reveal</code>, limited to the /credits pages: it holds a random value scripts cannot read, the checkout keeps only its hash, and it lets the thanks page show your new key once to this browser; it lasts ${revealCookieWords()} from the last purchase you started. When our payment notice creates the key before the thanks page loads, we keep the key encrypted for at most ${revealKeepWords()} and delete it as soon as it is shown. A nightly backup made in that time keeps the encrypted copy until that backup is deleted (see Backups below). A key's record also keeps its history (each charge with the tool and the amount, top-ups with the payment that made them, refunds, and when a new key was issued), shown only to you on that page and as a CSV you download, and to whoever presents the key itself at <a href="/credits/spend">/credits/spend</a> (its balance, today's spend against its limits, its latest activity and each connected app's day), the spending limits you set on it, whether you revoked its key, whether you turned off the low-balance email, and, when a payment that loaded it is disputed or reported as possibly fraudulent, that state, the card network's reference for it and what became of the balance. If you set an "Ask me above" amount, each call that waits for you is kept with that balance: the tool, the price, the times, your answer, a short summary of the call's input with values that look like secrets hidden, and a fingerprint of the request. We email you the tool and the price, not the input. A request ends after 15 minutes, or 10 minutes after you approve it, and is then deleted, normally within a day. To protect purchases we keep short-lived counts under keyed digests of purchase details, and pass Stripe digests with each payment, never the details themselves. We email a receipt for each purchase and top-up, a note when you ask for a refund, a notice once each time a balance drops under ${lowBalanceRuleWords()}, and a notice when a call is refused by a daily spending limit you set (at most once a day); both notices can be turned off with the link in them or on the page.${lastAnswerPrivacySentence()}</span>` : ""}${creditsSalesEnabled() && mcpOAuthSwitch() ? ` <span id="connected-apps">When you connect an app to your credits (the connector sign-in), we email a six-digit code to the address you give (a purchase made there is made signed in, as on the balance page); we keep an HMAC of the code until it is used or expires, and a cookie, <code>a402_oauth</code>, limited to /oauth, ties the sign-in to your browser until it ends. While you are signed in on the balance page, its cookie <code>a402_acct</code> is also sent to /oauth, where we read it for one purpose: to tell that the browser asking for a code is already signed in to that address, so that requests from other people cannot use up the address's daily allowance of codes. For each app you connect we keep the name the app gave, a keyed hash of the email in its place, the balance's key id, the daily cap you set, when you connected it, when it was last used and the first two parts of the network address it was last used from, and hashes of its tokens. The page lists them. A connected app's record is kept while it stays connected; disconnecting it ends its tokens at once, and its record is deleted ${CONNECTED_APP_KEEP_DAYS} days later.${starterPrivacyText() ? ` ${starterPrivacyText()}` : ""}</span>` : ""} For a monitor
  we also keep the subject you asked us to watch (a domain, ticker, fund, token or query), your email,
  the most recent 12 reports we generated and ${periodReceipts}, for the life of the subscription; the email is deleted when the subscription is canceled. We use that email for the monitor's reports and alerts and for notices about the subscription itself (a reminder once a year of what renews, at what price and how to cancel, and a notice when the terms that cover it change), and the record keeps when each notice was sent, so it is sent once. The input you give a report (a ticker, a
  domain, a research question) is stored with the paid session so the report can be generated once and
  served back to you; the finished report is served at an unguessable link and is not published.</li>
  <li><b>Operational telemetry.</b> The server records service events (tool called, payment settled,
  errors) with metadata: tool name, HTTP status, price, settlement chain, a keyed hash of the paying wallet
  in place of its address (events sent before the version of this policy dated 2026-11-25 named the address, and we delete those on request) and, on a settled payment, the first word of the caller's
  User-Agent; a call to a retired route carries the first word of the User-Agent, the host name of the
  Referer (no path or query) and which kind of payment header was present (not its value); a count of the
  price quotes we answered, including those that refused a payment, says whether the User-Agent looks like an uptime, health
  or trust checker's (yes or no, never the header). These events are kept in a
  server-side analytics tool (PostHog). This is used to run
  the service: reliability, abuse prevention, and knowing what sells. A card credits purchase adds one event per step
  (checkout started or refused, where it started, paid, a balance's first paid call) with the pack and its price
  only: no email, key or address.${creditsSalesEnabled() ? " On the credits pages we count, per day, in our own database, for 400 days, which of the example buttons was pressed; the count names no account, key, address or time of day." : ""} These events do not include tool inputs,
  prompts, outputs, cookies, or browser fingerprints, with these exceptions: a tool call can carry a keyed
  hash of one declared input field (for example the ticker), so repeat use is countable without the value;
  a refused payment carries the resource URL the payment names and a coarse balance bucket for the paying
  wallet; and an error event carries our error message (at most 200 characters), which can name the input
  value that was refused.${aiEventsOn ? ` A call to a model-backed tier also records the model, the tier, the token counts,
  the status and how long it took, never the prompt or the answer.` : ""}${exceptionEventsOn ? ` An unexpected server error records its
  type, its message with any quoted text, address, link, email, long token or long number removed, and the
  places in our code it passed through; it carries no request body, header value or wallet address.` : ""}</li>
${walletSignInOn ? `  <li id="wallet-sign-in"><b>Wallet sign-in.</b> You can sign a one-time message with an Ethereum wallet so that
  routes that read what is keyed to a wallet (your usage, your receipts, your memory) answer for that wallet on a call
  paid another way. The session only reads: a write still takes a payment signed by that wallet.
  We keep each one-time code for at most five minutes and until it is used, and we give you a signed session token that
  names the wallet address and chain and lasts at most an hour; we do not store the token. When you sign out we keep
  a random id of the token until it would have expired, so it is refused. The signed message is checked and not kept.
  Each sign-in, refused sign-in and sign-out is counted in the <a href="#sign-in-record">record of buyer sign-ins</a>, with a keyed hash of the
  wallet a sign-in proved, never the address.</li>
` : ""}${webBotAuthOn ? `  <li id="signed-agents"><b>Signed agents.</b> When a request carries an HTTP message signature for automated
  agents, we read the address of the agent's published key list from the request, fetch that list from the agent's
  own site and check the signature. We count requests by the agent address when the signature checks out, and as
  unverified otherwise, without the address; we keep a signature's one-time value until the signature expires so it
  is accepted once, and the agent's public keys for up to an hour. For an agent using Visa CLI, whose signature names
  a key id instead, we look that key id up in Visa's public agent key registry, keep the key for up to a minute, and
  count the request as a Visa CLI agent when the signature checks out. A signature is never needed to use the service.</li>
` : ""}${referralOn ? `  <li id="referral-links"><b>Referral links.</b> Some tools can also be bought through a referral link issued by a
  referral network. On those routes the payment is made to the network's payment contract on Base, which pays
  our share to our wallet and pays the reviewer whose link was used; the split is public on chain. When a
  request arrives through a referral link we read two more fields: the referral token the link carries, which
  identifies the reviewer, and the buyer agent id when one is sent. We return both in the payment request and
  send them, with the paying wallet address and the signed payment, to the referral network's payment service
  so that it can verify and settle the payment. The referral network is a separate company. It decides for
  itself how it uses the data it receives and publishes its own privacy notice.
  For a referral payment we keep the paying wallet address, the payment's nonce, amount, tool and settlement
  transaction in our settlement record until the payment is confirmed delivered or resolved; a payment that
  needs a person to resolve it (for example one the chain does not confirm as ours) stays in that record until
  an operator closes it, with no fixed time limit, and a short operator record of a payment that was retired,
  closed or resolved by hand is kept after that (the most recent few hundred). A mark that a payment's sale was
  recorded (the paying wallet, the tool and the transaction) is kept for one hour. We keep the signed payment
  together with the tool's answer for up to ${Math.round(IDEM_TTL_MS / 60000)} minutes, so that a re-sent payment gets its answer without
  running or charging twice, and then delete them. For each proven referral payment we also keep, with our sales
  records, what its settlement transaction shows: the amount, how the network's contract split it, and the wallet
  address each share was paid to, the reviewer's included; all of it is public on chain. A sale, and a refund we owe,
  are recorded as for any other payment.</li>
` : ""}${awsOn ? `  <li id="aws-marketplace"><b>AWS Marketplace.</b> A call bought through AWS Marketplace is paid with a token AWS
  issues; AWS processes your AWS account and billing data under its own privacy notice. We write no AWS buyer id to
  any store or log: a digest of it, held in memory for one minute, limits request rates, and the ids of the last
  ${RECENT_BUYERS_MAX} sales stay in this server's memory, until later sales replace them or it restarts, for our own
  review. We keep, for ${AWS_UNANSWERED_KEEP_DAYS} days, each AWS
  payment that bought no answer (the payment id, the tool, the times, the status, the attempts left and the list
  price), so it can be reviewed and adjusted through AWS.</li>
` : ""}${upstreamKeyPrivacyItem()}${sponsoredPrivacyItem()}${formInboxPrivacyItem()}${requestBoardPrivacyItem()}${blockingDomainsPrivacyItem()}  <li><b>Payment metadata.</b> Beyond what the payment protocol needs to verify and settle a payment, our
  code reads these fields of a payment: the signed payer wallet address (already public on-chain), the
  scheme and network it settles on, the optional <code>payment-identifier</code> (used as an idempotency key
  and kept with the cached answer for up to ${Math.round(IDEM_TTL_MS / 60000)} minutes),${walletHint ? ` the wallet address a request names in the
  <code>${WALLET_HINT_HEADER}</code> header (${walletHint.read}; ${walletHint.kept}),` : ""} the payment's nonce and network (as an
  idempotency key for a re-sent payment, held with the cached answer for up to ${Math.round(IDEM_TTL_MS / 60000)} minutes), a digest of the payment's
  network, signed payer and nonce as a replay mark (kept about ${settledHoldText()} after a settled call, or until the
  authorization's own validBefore plus ${Math.round(CONSUMED_VALIDITY_MARGIN_MS / 60000)} minutes when that is later; for a grant
  that was not settled, a forgiven hang-up${allowanceOn ? " or a served first-call allowance" : ""}, whose authorization is still live
  on chain, until the authorization's own validBefore plus ${Math.round(CONSUMED_VALIDITY_MARGIN_MS / 60000)} minutes, which can be long when the client
  signs a long validity window), the paying wallet of a Solana payment (the transfer's authority) or its signers (stored only
  as a keyed hash), the source address of a Tempo credential, a Tempo pull credential answered 402 after its
  broadcast failed (kept with its route, amount and payer until the check for a late landing ends: minutes,
  at most 24 hours while the chain cannot be read, so a transfer that lands after the 402 is booked as owed),
  an EIP-3009 authorization on an EVM chain whose settlement was answered unconfirmed (its payer, nonce,
  route, amount and validBefore, kept until the check for a late landing ends: at least ${Math.round(LATE_SETTLE_WINDOW_MS / 60000)} minutes, and
  never before its validBefore has passed; one still open after ${Math.round(LATE_SETTLE_MAX_AGE_MS / 3600000)} hours, because the chain cannot be read
  or the authorization is still valid, is kept until it closes or we resolve it by hand; past a per-wallet bound on open
  records it waits in our journal until it fits; a transfer that lands is booked as owed), the 402 answer
  and settle receipt of any x402 payment whose settlement was answered unconfirmed${gatewayBatched ? " (other than a batched payment)" : ""}, or answered as already booked owed (its transfer landed after an earlier unconfirmed answer),
  kept under a digest of the payment's identity (network, signed payer and nonce on an EVM chain,
  the transaction its chain consumes on any other) with a digest of the payer's signature (on Solana,
  Stellar and Algorand, of the signed transaction), until the authorization's validBefore plus one minute (at
  least one minute, at most ${settledValidityHoldText()}), or a day for a payment off an EVM chain or one that names no validBefore, so the same payment
  sent again gets that answer back, the expiry a payment names (an EVM authorization's validBefore or a Permit2
  deadline, an Algorand transaction's lastValid round, the expiration ledger of a Stellar payer's signed
  authorization entries), read when its settlement is answered unconfirmed so the answer can say when a new
  payment is safe,
  the payer the settlement receipt names,${referralOn ? " on a referral link the referral token and the buyer agent id (see referral links above)," : ""} and,
  on a refused payment, the resource URL it names (see telemetry above). When a served call's settlement
  fails, we count it per signed authorization (its payer, network and nonce) in our shared store for
  ${Math.round(SETTLE_FAILURE_WINDOW_MS / 60000)} minutes, and while payments from many wallets are failing to settle, we keep a list of the
  failing payer wallets for the same ${Math.round(SETTLE_FAILURE_WINDOW_MS / 60000)} minutes; to decide whether such a wallet is held for a while, we
  read our sales ledger for whether that wallet has ever paid. The optional description and
  <code>reason</code> annotation fields are not read, logged or retained. The machine-readable list is in
  <a href="/.well-known/x402">/.well-known/x402</a> under <code>payment.dataHandling</code>: <code>readsOnly</code>
  names the fields read, and <code>readsAnnotationFields: false</code> states that the annotations are not.</li>
  <li><b>Balance checks.</b> Before a paid call runs, we read the paying wallet's public balance of the paying token
  from a node of its chain${gatewayBatched ? " (for a batched payment, from the payment network's balance service)" : ""}, which receives the
  wallet address, to check that the balance covers every paid call the wallet has in flight. A reservation for each
  of those calls (the wallet address and the amount) is kept in our shared store for the life of the call, and at
  most ${COVER_RESERVATION_MAX_MINUTES} minutes when a server stops mid-call, with a mark of when the wallet's last paid call settled, kept
  there for ${COVER_SETTLED_MARK_MINUTES} minutes. The last balance read for the wallet is held in the server's memory and used for at most
  ${COVER_KEEP_MINUTES} minutes. It is kept while the wallet goes on making paid calls, including while its balance cannot be read,
  and dropped when the wallet has been idle ${COVER_IDLE_MINUTES} minutes (with no paid call in flight), at a later paid call to
  the server, which clears the longest idle wallets a few at a time; sooner when the server holds ${COVER_WALLETS_MAX.toLocaleString("en-US")}
  wallets (the longest idle first); or on restart.</li>
  <li><b>Sanctions screening.</b> The paying address of an x402 payment or of an MPP evm payment, each address
  party to a Tempo per-call payment our server settles itself, the paying wallet of a Tempo payment settled through
  Tempo's relay (and the sender the relay settled on), and the paying wallet of an MPP monitor subscription (before its
  first payment and before each renewal) are checked against the US Treasury OFAC SDN list, which we download and
  hold on our server. For a Tempo per-call payment our server settles itself and for a subscription payment we also read the paying wallet's recent
  inbound transfers (up to ${oneHop.maxTransfers}, from the last ${oneHop.lookbackDays} days) from Tempo's transfer data feed, which
  receives the wallet address, and check their senders against the same list. The result for that wallet
  (clean, flagged or listed) is kept under the wallet address for ${oneHop.ttlDays} days, then read again on its next payment.</li>
  <li><b>Memory tools.</b> Data written via <code>/api/memory</code> is stored on our server keyed to the
  paying wallet, readable only by that wallet (or wallets it explicitly grants), until the owner deletes
  it or its TTL expires. A tamper-evident audit log of accesses is kept for the namespace owner: each entry
  records the paying wallet, the key name and the action, and for counters and compare-and-set the values
  involved. Each entry is deleted ${auditRetentionDays()} days after it is written. Within ${Math.round(AUDIT_SWEEP_MS / 60000)} minutes of a key
  or document being deleted or expiring, the entries that name it lose the key name and values (the wallet,
  action and time stay, so the log still verifies), and a namespace with no keys, documents or grants left
  loses its whole log.</li>
  <li><b>Free email alerts.</b> If you enter an email on a free report page to be told when a company, fund, domain or product changes, we store that address, the subject you chose and the dates we checked and emailed, and we send you a confirmation link first: nothing is watched and nothing else is sent until you click it. Alert emails go out at most once a day, only when something changed, through the same transactional provider, and every one carries an unsubscribe link to a page whose button ends the alert and stops all email (opening the link alone changes nothing), and the one-click unsubscribe a mail app offers does the same. We do not use the address for anything else and do not share it.</li>${newsletterPrivacyItem()}${weeklyNotePrivacyItem()}
</ul>

<h2 id="third-parties">Third parties</h2>
<ul>
  <li>Tools that fetch external URLs (<code>extract</code>, <code>render</code>, <code>screenshot</code>, …)
  contact those sites from our server with the URL you provided. Tools that read a third-party data
  source send it what the lookup needs (a ticker, a token or wallet address, a domain, a query).</li>
  <li><code>asn-info</code> looks an IP address up in Team Cymru's IP-to-ASN DNS zone, so the DNS
  query carries that IP address. When our own resolver cannot answer it, or has not answered within one
  second, the same query also goes to a public resolver: 8.8.8.8 (Google Public DNS) first, then 9.9.9.9 (Quad9) and then 1.1.1.1
  (Cloudflare), each only if the one before it does not answer. A resolver that is asked sees the
  query and our server's address, not yours.</li>
  <li><code>/api/search</code> and the other web search tools forward the query to the Brave Search API to produce results;
  <code>/api/search-suggest</code> sends the partial query to Wikipedia's search suggestions instead.
  The <code>/api/x-*</code> tools send the handle, post id or query to the X API.
  Report products and <code>/v1</code> calls that search the web send their search queries to Exa, through OpenRouter's web search.</li>
  <li><code>/api/route</code>, <code>/api/route/execute</code> and <code>/api/decide</code> may send the
  task text you give them to a judgment model operated by TypeSafe to choose among candidate tools;
  the <code>judge</code> tool sends it the content you ask about, and <code>/v1/decisions</code> may;
  <code>/api/decide</code> also sends it to AI models via OpenRouter and to an OpenAI embedding model to
  build the plan. That task text, and the text of a search or request recorded on the demand board
  (a search that found nothing, or a <code>demand.request</code>), which we review to tell missing tools
  from misranked ones and requests from advertisements, can also go to judgment models via OpenRouter,
  sent without retention where the model's provider offers it. TypeSafe also receives what you send to
  <code>loop-gate</code> and, when we review the demand board, its text. TypeSafe may process any of this outside the
  United States. When route-and-execute or a decision's execution buys from an outside seller to resell
  the result to you, that seller receives the request it needs to answer, sent and paid for by us.
  A candidate seller may receive a request's inputs unpaid before we pay it, sometimes more than once:
  to check that it can serve the request and to read its price.</li>
  <li>Some tools return public information about people, such as posts on X${companiesHouseOn ? ", or the officers and persons with significant control on the UK Companies House register (as the register publishes them, with a month and year of birth and never a day). The <code>uk-company</code> tools send the company number or search text to the Companies House API" : ""}. We keep those answers only in the short caches described above. If
  you appear in one and want to object, write to <a href="mailto:help@agent402.tools">help@agent402.tools</a>.</li>${xReplyWatchPrivacyItem()}${freePreviewPrivacyItem()}
  <li>Card payments and subscriptions are processed by Stripe; transactional email (report links,
  monitor and free alerts) is sent through ZeptoMail, with Resend as a fallback.${newsletterMailProviderWords()} Report products read public sources named in each
  report (for example SEC EDGAR, openFDA, DNS and certificate-transparency logs, public blockchain
  explorers, and web search) and are synthesized by third-party AI models via OpenRouter, which receive
  the report's inputs and source material, not your email. When the optional Stripe ledger mirror is on,
  settled on-chain payments (wallet address, transaction id, amount) are recorded in Stripe for
  bookkeeping; no email or card data is involved in that mirror.</li>
  <li>Hosting is on Railway. The nightly backups described below and the encrypted copies of large kept answers described above are stored in its object storage.
  Requests to the site pass through Cloudflare, which sees each request and its answer, with the
  caller's IP address and request headers, on the way to and from our server.
  Email you send us, including a data or rights request, is received and kept in our mailbox at Zoho Mail.
  On-chain settlement is on Base (Coinbase CDP facilitator) and the other
  per-chain facilitators${gatewayBatched ? "; Circle Gateway batched payments settle off chain at Circle Gateway" : ""}.</li>${cdnRumOn() ? `
  <li id="page-speed">${PAGE_SPEED_TEXT}</li>` : ""}${directUpstreamParty ? `
  <li id="direct-inference">${directUpstreamParty}</li>` : ""}${publicIndex ? `
  <li id="${PUBLIC_INDEX_ANCHOR}">${publicIndex}</li>` : ""}
  <li>${publicIndexNoSaleText()}</li>
</ul>

<h2 id="mcp-connector">The MCP connector (${baseUrl}/mcp)</h2>
<p>The hosted connector takes no account${creditsConnectorOn() ? ` to pay from a wallet (connecting an app to a credits balance signs in by email, <a href="#connected-apps">described above</a>)` : ""}. An unpaid call carries no identity beyond the connecting IP,
which is used for rate limiting and the hashed records described above. A paid call (over x402 or MPP)
also carries the paying wallet's address, which is recorded as it is for any paid call to the HTTP API.
Tool calls made through it are processed exactly like the HTTP API.</p>

<h2 id="retention">Retention</h2>
<p>Operational logs are kept by our hosting provider for 30 days. Rate-limit counters
expire with their window (one hour, or 24 hours for the free trial's daily allowance${newsletterCounterWords()}). Memory-tool data
persists until deleted by its owner or TTL expiry.${formInboxRetentionSentence()} Card-purchase records (session id, input, the
finished report and its signed receipt) are kept for seven years after the purchase, the period our accounting records must cover,
and then deleted (a record whose refund is still owed is kept until it is repaid).
A prepaid credits key's record (the purchase details listed above and the calls it paid for) is kept while
the key holds a balance or a refund or dispute on it is open, and for three years after its last use, the period sales tax records must be kept.
It is then reduced to the amounts, the dates, the billing country and state and the tax status (no email, hash, postal code,
tax ID or history), which is deleted seven years after the last use, the period our accounting records must cover (for
a balance reported to North Carolina as unclaimed property, the record is neither reduced nor deleted sooner than five years after that report). Within
the first period a deletion request removes what tax records do not need.${creditsHoldersServed() ? ` A balance page session is deleted when it ends (${sessionIdleWords()} without use, ${sessionMaxWords()} at most, or when you sign out), a sign-in code when it is used or expires, and the record of a used sign-in link when the link would have expired (${signInLifeWords()}).` : ""}
Free-alert records keep your email until you unsubscribe, when the address is
removed; an unconfirmed signup is deleted after three days.${newsletterRetentionSentence()}${weeklyNoteRetentionSentence()} Follow-up email records delete the address
as soon as the last follow-up is sent, when you stop them or buy again, or after ${MAX_SEND_FAILURES} failed deliveries
in a row, and in any case ${DAYS(ADDRESS_MAX_AGE_MS)} days after the purchase; the rest of the record (the
product and the subject you asked about) is deleted ${DAYS(RECORD_KEEP_MS)} days after the purchase. Memory audit-log
entries are deleted ${auditRetentionDays()} days after they are written, and demand-board request text
${wishRetentionDays()} days after it was sent. A kept signed receipt is deleted ${RECEIPT_STORE_DAYS} days after it was issued. A streamed answer's kept receipt is deleted ${RECEIPT_FETCH_DAYS} days after it was issued. Decisions bought on <code>/api/decide</code> are deleted after 30 days. An async job's or MCP task's result
is deleted ${jobs.keptFor} after the job was created, and a wallet's funding-screen result after ${oneHop.ttlDays} days. An MPP
monitor subscription's signing key is deleted when the subscription is canceled or ends, and its reduced
record ${mppSub.keepDays} days after it ends. You can ask
us at the address below to delete your email from our alert, follow-up and subscription
records; the card processor's copy is deleted through Stripe. The sales ledger keeps wallet addresses and transaction ids, which are already public
on-chain${gatewayBatched ? " (for a Circle Gateway batched payment, it keeps Gateway's transfer id instead)" : ""}. The sales and refund
ledgers (wallet address, amount, chain, transaction id, tool, response digest${referralOn ? ", and for a referral payment the split its transaction shows" : ""}) are kept for seven years after
the sale, the period our accounting and tax records must cover, or, for an amount reported to North Carolina as unclaimed property,
five years after that report. A record of a payment refused or held under sanctions
screening${geoBlockOn ? ", or refused because it came from a region under U.S. sanctions" : ""} (the address, rail, network, amount, route, time, the IP
address the request came from, the list entry, the number of attempts within a day${geoBlockOn ? ", and for a refusal by location the sanctioned country or region code" : ""}), and an
hourly count of refusals made before a payment was verified, or that name an address other than the verified payer${geoBlockOn ? ", and of refusals by location past the per-caller and hourly bounds" : ""} (no address is kept with it${geoBlockOn ? "; a count of refusals by location keeps the country or region code" : ""}), are
kept privately for ten years, as US sanctions rules require.${addedRecorded ? ` A payment refused because it came from ${addedRecorded}, which we also do not serve, is recorded with the same fields and kept as long.` : ""} A record of each payment we refuse on a paid
route (the day, the first and last time, the tool, the payment rail and network, the refusal's reason code,
the HTTP status, the price quoted, how many times it repeated that day, for a payment header we could not read
a one-word description of its format and a band for its length, and for one we could not read, or refused for its version or its transaction's encoding, the names of the fields it was built of, its x402 version, scheme and network (never the header itself, a signature, an amount or any other value in it), and the
paying wallet only when its payment verified on that request; no IP address, request body or signature) is kept privately for
${PAYMENT_REFUSAL_RETENTION_DAYS} days, so we can tell why a payment did not go through after our logs expire. A route-and-execute call's record (the payer's wallet address or credits key id, the outcome and the seller host) is kept privately for ${routerCallKeepDays()} days. The record of buyer sign-ins (described under IP addresses above) is kept privately for ${SIGN_IN_RECORD_KEEP_DAYS} days. The consent a card checkout records (that you accepted
the terms, asked us to start at once and, for a monitor, agreed to the automatic renewal at the price shown, with the
time and the checkout session id) is kept with the purchase or subscription record for as long as that record is kept. A feedback verdict and its reason are kept with the sale they rate${awsOn ? `; an AWS payment that bought no answer is kept ${AWS_UNANSWERED_KEEP_DAYS} days` : ""}.
Server events in our analytics tool (PostHog) are kept for one year, and Google Analytics event and user data for 2 months. Aggregate, non-personal counters (total calls served per tool) are kept for the public
<a href="/api/stats">/api/stats</a> page.</p>
<p><b>Backups.</b> Each night we copy the stored records above (the state database, including the
email, memory and ledger records) to separate object storage, and each copy, including any further copy
we keep of it, is deleted by the storage's retention rule after ${backupKeepDays()} days. Our hosting provider also takes a snapshot of the database's disk each day and deletes each one within a week. A deletion you ask for therefore reaches the last backup or snapshot that still holds
the record within ${backupKeepDays()} days.</p>

<h2 id="your-rights">Your rights (EU, UK and Switzerland)</h2>
<p>If you are in the European Economic Area, the United Kingdom or Switzerland, the controller of the data described
on this page is <strong>${LEGAL_ENTITY_NAME}</strong> (formerly ${FORMER_LEGAL_NAME})
(see <a href="/company">/company</a>).${representatives ? ` ${representatives}` : ""} Our legal bases are: the contract you enter by paying, for a paid
call or a purchase, a receipt and a refund; our legitimate interest in running and protecting the service, for the operational logs, the record of refused payments, the record of withheld answers, the record of buyer sign-ins,
rate limiting, abuse control and, outside the regions above, the page counters; our legitimate interest in giving access to
public information, for the public posts${companiesHouseOn ? " and public register entries" : ""} about people that some tools return, which come from public sources and which
anyone named in them can object to; our legal obligations and our
legitimate interest in not dealing with sanctioned parties, for sanctions screening and the records it keeps;
our legitimate interest in learning and reporting which tools are missing, for the demand board and the paid report, which you can object to;
and your consent, for the analytics counters and ${newsletterConsentWords().what},
which you can withdraw at any time ("analytics choices" at the foot of the page, or the unsubscribe link
${newsletterConsentWords().where}). In the regions above neither counter loads before you choose; elsewhere they run until
you say no, and the choice is yours to make either way. A payment from an address on the US sanctions
list is refused automatically; if you think that is wrong, write to us and a person will review it. You have the right to ask for access to your data, to have it corrected or erased, to
receive it in a portable form, to object to processing based on our legitimate interest, to withdraw
consent, and to complain to your supervisory authority (in Switzerland, the Federal Data Protection and
Information Commissioner, under the Federal Act on Data Protection). To exercise a right, email
<a href="mailto:help@agent402.tools">help@agent402.tools</a>; we answer within one month. For data kept
under a wallet address (memory, receipts, feedback, decisions, a first-call grant, refused payment records), send the request text we
give you signed by that wallet (an Ethereum signed message, or an Ed25519 signature for a Solana or Stellar
account), so we know the wallet is yours; we then export or delete that data, except the sales and refund
ledgers and sanctions records, which the law requires us to keep and whose payments are public on chain
anyway. Wherever you live, including in any US state, you can ask what we hold about you and ask us to
delete it the same way. The service is
operated from the United States, and the data described here is processed and stored there${directUpstreamWhere}${directUpstreamWhere ? ", and" : ", except"} AI model requests,
which the model operator serving the call may process in another country (the model provider's listing names
each operator).</p>

<h2 id="breach">If your data is breached</h2>
<p>${BREACH_NOTICE_SENTENCE} We write to the email you gave us; a buyer who pays only from a wallet gives us no
contact address.</p>

<h2 id="children">Children</h2>
<p>The service is for people 18 and older (see the <a href="/terms">terms</a>) and is not directed at
children. We do not knowingly collect anything from anyone under 13; if you believe a child has sent us
an email address or other information, write to the address below and we will delete it.</p>

<h2 id="abuse">Abuse and legal requests</h2>
<p>Wallet addresses associated with <a href="/terms">terms</a> violations may be blocked and retained
on a blocklist for as long as needed to enforce the block. We disclose information and preserve
records in response to valid legal process, and report content where the law requires it. We act on abuse
reports, including reports from the model providers we use. When a model
provider refuses an image or video request in a category about minors, or someone reports such content to
us, we keep a private record for a person to review: the route, the paying wallet or key, the network
address the request came from, the time, the settlement transaction if any, and the request's text and any
link it named (no image or other media is kept). The record is kept for one year, or one year from a report
we make, or longer while a legal hold applies, and the wallet on a reported record is blocked. Requests
and abuse reports: <a href="mailto:help@agent402.tools">help@agent402.tools</a>. Report child sexual exploitation to
<a href="mailto:safety@agent402.tools">safety@agent402.tools</a>. A report is most useful with the time of the request, the paying wallet or transaction, and the route it used. Never send a wallet key, a password, or a copy of an image or file showing child sexual exploitation: describe it and tell us where you saw it.</p>

<h2 id="contact">Operator and contact</h2>
<p>Agent402.Tools is operated by <strong><a href="https://havok.holdings" rel="noopener">${LEGAL_ENTITY_NAME}</a></strong> (formerly ${FORMER_LEGAL_NAME}). Contact: <a href="mailto:help@agent402.tools">help@agent402.tools</a>,
<a href="${repoUrl("issues")}" rel="noopener">GitHub issues</a>,
or <a href="https://x.com/Agent402Tools" rel="noopener">@Agent402Tools on X</a>.</p>
</div>
</section>
</div>
${ledgerFooterCompact()}`;

  // The short version, each sentence said in full in the section it names,
  // and the jump list read from the sections themselves.
  const summary = legalSummaryBox([
    "Calling a tool needs no account.",
    "Data you send to a tool is processed in memory and not stored, except in the cases listed under What we process.",
    "Neither the page counter nor Google Analytics loads in the EU, the EEA, the UK or Switzerland until you choose Allow, and the Global Privacy Control signal keeps both off.",
    "A paid call records the paying wallet's address.",
    "Tools that read an outside source send it what the lookup needs; the providers are listed under Third parties.",
    "Everything we keep, and for how long, is listed under Retention.",
    `In the EEA, the UK and Switzerland you can ask for access, correction or erasure at <a href="mailto:help@agent402.tools">help@agent402.tools</a>; we answer within one month.`,
    "The service is for people 18 and older.",
    "This summary does not replace the full text below, which governs.",
  ]);
  const page = body.replace("<!--lg-top-->", `${summary}\n${legalJumpList(body)}`);

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/privacy", extraCss: extraCss + LEGAL_SUMMARY_CSS, body: withReceiptLogDate(withRequestBoardDate(withFreePreviewDate(withWeeklyNoteDate(withA2aDate(withNewsletterDate(withDemandTextDate(withCreditsPurchaseDate(withWalletPayDate(withLastAnswerDate(withXReplyWatchDate(withBlockingDomainsDate(withFormInboxDate(withSponsoredDate(withRepresentativesDate(withUpstreamKeyDate(withDirectUpstreamDate(withPublicIndexDate(withConnectorDate(withCreditsSalesDate(page))))))))))) ))))), { records: true })), { page: "privacy" })) });
}
